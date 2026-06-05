// ====================================================================
//  McpServer.gs — MCP (Model Context Protocol) server hosted in Apps
//  Script, on top of the SAME Vapi gateway. Exposes outbound calling
//  to external agents (Claude, Gemini, any MCP client).
// ====================================================================
//
//  WHAT IT IS
//  ----------
//  A stateless "Streamable HTTP" JSON-RPC 2.0 endpoint reachable at:
//
//      {WEBAPP_API_URL}?action=mcp&token={AGENT_API_TOKEN}
//
//  The agent registers it as a remote MCP server. The exposed tools drive
//  the calling functions already present in Vapi.gs (startOutboundCall,
//  sendSay, sendBackgroundMessage, sendHangup) plus a status reader.
//
//  AUTH
//  ----
//  Handled in the Vapi.gs router (AGENT tier): params.token must equal
//  secret('AGENT_API_TOKEN'). It is a DEDICATED, least-privilege token:
//  it enables ONLY these tools, not the Vapi webhooks nor the calendar.
//  Apps Script does not expose HTTP headers to Web Apps, so the token
//  travels in the URL query string.
//
//  TRANSPORT
//  ---------
//  Stateless: each JSON-RPC request is a single POST and the response is
//  a single application/json object. No SSE, no persistent session.
//  Conforms to the "stateless" profile of Streamable HTTP. Notifications
//  (e.g. notifications/initialized) get an empty ack.
// ====================================================================

// --------------------------------------------------------------------
//  TOOL SPEC (announced in tools/list)
// --------------------------------------------------------------------
const MCP_TOOLS = [
  {
    name: 'vapi_start_call',
    description:
      'Avvia una telefonata in uscita in cui un agente vocale AI parla in ' +
      'prima persona come il titolare. Restituisce un call_id da usare per ' +
      'monitorare e intervenire. Il system_prompt deve contenere TUTTI i dati ' +
      'della chiamata (chi chiama, perche, dati raccolti, come gestire le ' +
      'risposte, quando chiudere) e la data odierna; l\'agente parla in ' +
      'italiano, non chiede mai l\'anno, dice solo giorno e mese.',
    inputSchema: {
      type: 'object',
      properties: {
        to_number: {
          type: 'string',
          description: 'Numero da chiamare in formato E.164, es. +39333xxxxxxx'
        },
        first_message: {
          type: 'string',
          description: 'Prima frase che l\'agente pronuncia quando rispondono.'
        },
        system_prompt: {
          type: 'string',
          description: 'Istruzioni complete per l\'agente vocale (vedi description della tool).'
        }
      },
      required: ['to_number', 'first_message', 'system_prompt']
    }
  },
  {
    name: 'vapi_call_status',
    description:
      'Ritorna lo stato corrente di una chiamata: status, motivo di chiusura, ' +
      'riassunto, transcript finale e la conversazione live (turni man mano ' +
      'che arrivano). Usalo in polling per seguire la chiamata in chat.',
    inputSchema: {
      type: 'object',
      properties: {
        call_id: { type: 'string', description: 'L\'id restituito da vapi_start_call.' }
      },
      required: ['call_id']
    }
  },
  {
    name: 'vapi_say',
    description:
      'Fa pronunciare all\'agente, durante una chiamata ATTIVA, una frase ' +
      'esatta (parola per parola). Usalo per metterci bocca direttamente.',
    inputSchema: {
      type: 'object',
      properties: {
        call_id: { type: 'string' },
        message: { type: 'string', description: 'La frase da far dire, testuale.' }
      },
      required: ['call_id', 'message']
    }
  },
  {
    name: 'vapi_instruct',
    description:
      'Invia all\'agente, durante una chiamata ATTIVA, un\'istruzione ' +
      'silenziosa ad alta priorita (l\'interlocutore non la sente): l\'agente ' +
      'la eseguira nella prossima risposta. Es: "chiedi anche se c\'e parcheggio".',
    inputSchema: {
      type: 'object',
      properties: {
        call_id: { type: 'string' },
        content: { type: 'string', description: 'L\'istruzione per l\'agente.' }
      },
      required: ['call_id', 'content']
    }
  },
  {
    name: 'vapi_hangup',
    description: 'Chiude immediatamente una chiamata attiva.',
    inputSchema: {
      type: 'object',
      properties: {
        call_id: { type: 'string' }
      },
      required: ['call_id']
    }
  }
];

// --------------------------------------------------------------------
//  JSON-RPC ROUTER
// --------------------------------------------------------------------
//  Called by handleRequest (Vapi.gs) for action='mcp', after auth.
//  `body` is the already-parsed JSON of the POST. Supports both a single
//  request and a batch (array).
function handleMcp(params, body) {
  if (Array.isArray(body)) {
    const out = [];
    for (const r of body) {
      const res = mcpDispatch(r);
      if (res !== null) out.push(res);   // notifications produce no response
    }
    return mcpRaw(out.length ? out : { ok: true });
  }
  const res = mcpDispatch(body || {});
  return mcpRaw(res === null ? { ok: true } : res);
}

// Handles a single JSON-RPC message. Returns the response object, or null
// if it was a notification (no id => no response owed).
function mcpDispatch(req) {
  const id = (req && req.id !== undefined) ? req.id : null;
  const method = (req && req.method) || '';

  // Notifications (no id): ack only, no response body.
  if (id === null) return null;

  try {
    switch (method) {
      case 'initialize':
        return mcpResultObj(id, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION }
        });
      case 'ping':
        return mcpResultObj(id, {});
      case 'tools/list':
        return mcpResultObj(id, { tools: MCP_TOOLS });
      case 'tools/call':
        return mcpToolsCall(id, (req && req.params) || {});
      default:
        return mcpErrorObj(id, -32601, 'Method not found: ' + method);
    }
  } catch (err) {
    return mcpErrorObj(id, -32603, 'Internal error: ' + err);
  }
}

// --------------------------------------------------------------------
//  tools/call — runs a tool by reusing the Vapi.gs functions
// --------------------------------------------------------------------
function mcpToolsCall(id, params) {
  const name = params.name || '';
  const args = params.arguments || {};

  let resultObj;
  try {
    switch (name) {
      case 'vapi_start_call':
        if (!args.to_number || !args.first_message || !args.system_prompt) {
          return mcpToolText(id, 'Mancano to_number, first_message o system_prompt.', true);
        }
        resultObj = parseGsJson(startOutboundCall({}, {
          to_number: args.to_number,
          first_message: args.first_message,
          system_prompt: args.system_prompt
        }));
        break;

      case 'vapi_call_status':
        if (!args.call_id) return mcpToolText(id, 'Manca call_id.', true);
        resultObj = agentCallStatus(args.call_id);
        break;

      case 'vapi_say':
        if (!args.call_id || !args.message) return mcpToolText(id, 'Mancano call_id o message.', true);
        resultObj = parseGsJson(sendSay({}, { callId: args.call_id, message: args.message }));
        break;

      case 'vapi_instruct':
        if (!args.call_id || !args.content) return mcpToolText(id, 'Mancano call_id o content.', true);
        resultObj = parseGsJson(sendBackgroundMessage({}, { callId: args.call_id, content: args.content }));
        break;

      case 'vapi_hangup':
        if (!args.call_id) return mcpToolText(id, 'Manca call_id.', true);
        resultObj = parseGsJson(sendHangup({}, { callId: args.call_id }));
        break;

      default:
        return mcpErrorObj(id, -32602, 'Tool sconosciuta: ' + name);
    }
  } catch (err) {
    return mcpToolText(id, 'Errore esecuzione tool ' + name + ': ' + err, true);
  }

  const isErr = !!(resultObj && (resultObj.error || resultObj.ok === false));
  return mcpToolText(id, JSON.stringify(resultObj, null, 2), isErr);
}

// --------------------------------------------------------------------
//  Call status for the agent: status + summary + transcript + live turns
// --------------------------------------------------------------------
function agentCallStatus(callId) {
  const resp = UrlFetchApp.fetch(VAPI_API + '/call/' + encodeURIComponent(callId), {
    method: 'GET',
    headers: { 'Authorization': 'Bearer ' + secret('VAPI_PRIVATE_KEY') },
    muteHttpExceptions: true
  });
  const code = resp.getResponseCode();
  if (code !== 200) {
    return { error: 'vapi_get_call_failed', code: code, body: resp.getContentText().substring(0, 300) };
  }
  const call = JSON.parse(resp.getContentText());

  let transcript = '';
  if (typeof call.transcript === 'string' && call.transcript.trim()) {
    transcript = call.transcript;
  } else if (call.artifact && typeof call.artifact.transcript === 'string') {
    transcript = call.artifact.transcript;
  }

  const liveRaw = CacheService.getScriptCache().get('conv:' + callId);

  return {
    call_id: callId,
    status: call.status || '',
    ended_reason: call.endedReason || '',
    summary: (call.analysis && call.analysis.summary) || '',
    transcript: transcript,
    live_conversation: liveRaw ? JSON.parse(liveRaw) : [],
    started_at: call.startedAt || call.createdAt || '',
    ended_at: call.endedAt || ''
  };
}

// --------------------------------------------------------------------
//  JSON-RPC / output HELPERS
// --------------------------------------------------------------------
//  Note: we do NOT use jsonOut() here because it adds a _status field
//  that would pollute the JSON-RPC envelope. mcpRaw() emits clean JSON.
function mcpRaw(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
function mcpResultObj(id, result) {
  return { jsonrpc: '2.0', id: id, result: result };
}
function mcpErrorObj(id, code, message) {
  return { jsonrpc: '2.0', id: id, error: { code: code, message: message } };
}
// tools/call response: result.content[] with a single text block. isError=true
// tells the agent the tool failed at the application level.
function mcpToolText(id, text, isError) {
  return {
    jsonrpc: '2.0',
    id: id,
    result: {
      content: [{ type: 'text', text: String(text) }],
      isError: !!isError
    }
  };
}
// Vapi.gs functions return a ContentService output (via jsonOut): here we
// extract its JSON object (dropping the internal _status field).
function parseGsJson(contentServiceOutput) {
  const obj = JSON.parse(contentServiceOutput.getContent());
  if (obj && obj._status !== undefined) delete obj._status;
  return obj;
}

// ====================================================================
//  TESTS (runnable from the Apps Script editor)
// ====================================================================
function testMcpInitialize() {
  const fake = {
    parameter: { action: 'mcp', token: secret('AGENT_API_TOKEN') },
    postData: { contents: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) }
  };
  console.log(doPost(fake).getContent());
}

function testMcpToolsList() {
  const fake = {
    parameter: { action: 'mcp', token: secret('AGENT_API_TOKEN') },
    postData: { contents: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) }
  };
  console.log(doPost(fake).getContent());
}

// Actually places a test call via MCP (put your own number below).
function testMcpStartCall() {
  const oggi = Utilities.formatDate(new Date(), TIMEZONE, 'd/MM/yyyy');
  const fake = {
    parameter: { action: 'mcp', token: secret('AGENT_API_TOKEN') },
    postData: { contents: JSON.stringify({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: {
        name: 'vapi_start_call',
        arguments: {
          to_number: '+39XXXXXXXXXX',
          first_message: 'Buongiorno, la chiamo per una breve prova tecnica della linea. Mi sente bene?',
          system_prompt: 'Chiamata di PROVA per conto di Andrea. Parla solo italiano, frasi brevi. ' +
                         'Oggi e\' il ' + oggi + '. Saluta, chiedi se ti sentono bene, ringrazia e chiudi. ' +
                         'Tieni la chiamata sotto i 30 secondi.'
        }
      }
    }) }
  };
  console.log(doPost(fake).getContent());
}

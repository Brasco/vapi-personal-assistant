# Endpoint MCP per agenti (Claude, Gemini)

Espone le chiamate in uscita del gateway ad agenti AI esterni tramite un server
**MCP** ospitato sullo stesso Apps Script. Niente processi locali da avviare: il
server MCP **è** il tuo Web App.

Un agente (Claude, Gemini, qualsiasi client MCP) può così, dentro un flusso più
ampio (es. organizzare un viaggio), chiamare alberghi/ristoranti per conto tuo,
sempre su tua autorizzazione, e seguire/gestire la chiamata dalla chat.

## Architettura

```
  Agente (Claude / Gemini)
        │  MCP over HTTP (JSON-RPC, stateless)
        ▼
  {WEBAPP_API_URL}?action=mcp&token={AGENT_API_TOKEN}
        │  (tier auth AGENT — token dedicato, privilegi minimi)
        ▼
  Apps Script: McpServer.gs → funzioni di Vapi.gs (start/say/instruct/hangup/status)
        ▼
  Vapi → telefonata reale
```

Il token dell'agente è **distinto dal master** e abilita **solo** le tool di
chiamata MCP: non i webhook Vapi né il calendario. La chiave privata Vapi non
lascia mai il gateway.

## Setup (una volta)

1. **Genera il token dedicato:**

   ```bash
   openssl rand -hex 32
   ```

2. **Salvalo in Script Properties** (Apps Script → Project Settings → Script
   Properties → Add): chiave `AGENT_API_TOKEN`, valore = il token generato.

3. **Aggiungi i due file** `McpServer.gs` e le modifiche a `Vapi.gs`/`Config.gs`
   (già nel repo) al progetto Apps Script, poi **ridistribuisci in place**
   (Deploy → Manage deployments → edit → New version). L'URL `/exec` resta lo
   stesso (`WEBAPP_API_URL`).

4. **URL del server MCP** (è il deployment API, accesso "Anyone"):

   ```
   {WEBAPP_API_URL}?action=mcp&token={AGENT_API_TOKEN}
   ```

   > Nota: il token sta nell'URL perché Apps Script **non espone gli header HTTP**
   > alle Web App. Tratta l'URL come un segreto.

5. **Verifica dall'editor Apps Script:** esegui `testMcpInitialize` e
   `testMcpToolsList` (in `McpServer.gs`) e controlla l'output nei log. Per una
   chiamata reale, metti il tuo numero in `testMcpStartCall` ed eseguila.

## Collegare Claude (connector MCP remoto)

Nelle impostazioni di Claude → Connettori → aggiungi un connettore MCP remoto
(custom), tipo **HTTP / Streamable HTTP**, con URL:

```
https://script.google.com/.../exec?action=mcp&token=IL_TUO_AGENT_API_TOKEN
```

Nessun OAuth: l'auth è il token in query string. Una volta connesso compaiono le
tool `vapi_start_call`, `vapi_call_status`, `vapi_say`, `vapi_instruct`,
`vapi_hangup`. In Cowork, la skill `clients/cowork-skill/voice-call` orchestra il
flusso (brief → autorizzazione → chiamata → polling → intervento).

## Collegare Gemini CLI

In `~/.gemini/settings.json`:

```json
{
  "mcpServers": {
    "vapi-voice-gateway": {
      "httpUrl": "https://script.google.com/.../exec?action=mcp&token=IL_TUO_AGENT_API_TOKEN",
      "timeout": 30000
    }
  }
}
```

> Gemini CLI supporterebbe anche `headers.Authorization`, ma qui l'auth è nella
> query string perché Apps Script non legge gli header. Verifica con
> `/mcp list` in Gemini CLI che le tool compaiano.

## Le tool

| Tool | Argomenti | Effetto |
|------|-----------|---------|
| `vapi_start_call` | `to_number`, `first_message`, `system_prompt` | Avvia la chiamata, ritorna `callId`. |
| `vapi_call_status` | `call_id` | `status`, `summary`, `transcript`, `live_conversation`. Polling per seguire in chat. |
| `vapi_say` | `call_id`, `message` | Fa dire all'agente una frase testuale (chiamata attiva). |
| `vapi_instruct` | `call_id`, `content` | Istruzione silenziosa ad alta priorità all'agente. |
| `vapi_hangup` | `call_id` | Chiude la chiamata. |

Il `system_prompt` deve contenere tutti i dati della chiamata e la data odierna;
l'agente parla in italiano in prima persona, non chiede mai l'anno, dice solo
giorno e mese. (La skill Cowork costruisce il brief con queste regole.)

## Sicurezza

- `AGENT_API_TOKEN` è separato dal master e a privilegi minimi. Se trapela,
  rigeneralo e aggiorna la Script Property + gli URL nei client.
- L'URL del server MCP contiene il token: trattalo come una password.
- Vale il modello del progetto: appuntamenti sempre *tentativi*, nessun dato di
  pagamento, registrazione disattivata di default.

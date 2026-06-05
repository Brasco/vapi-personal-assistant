# MCP endpoint for agents (Claude, Gemini)

Exposes the gateway's outbound calling to external AI agents through an **MCP**
server hosted on the same Apps Script project. No local process to run: the MCP
server **is** your Web App.

An agent (Claude, Gemini, any MCP client) can then, inside a larger flow (e.g.
planning a trip), call hotels/restaurants on your behalf — always with your
authorization — and follow/steer the call from chat.

## Architecture

```
  Agent (Claude / Gemini)
        │  MCP over HTTP (JSON-RPC, stateless)
        ▼
  {WEBAPP_API_URL}?action=mcp&token={AGENT_API_TOKEN}
        │  (AGENT auth tier — dedicated, least-privilege token)
        ▼
  Apps Script: McpServer.gs → Vapi.gs functions (start/say/instruct/hangup/status)
        ▼
  Vapi → real phone call
```

The agent token is **separate from the master** and enables **only** the MCP
call tools — not the Vapi webhooks or the calendar. The Vapi private key never
leaves the gateway.

## Setup (once)

1. **Generate the dedicated token:**

   ```bash
   openssl rand -hex 32
   ```

2. **Store it in Script Properties** (Apps Script → Project Settings → Script
   Properties → Add): key `AGENT_API_TOKEN`, value = the generated token.

3. **Add** `McpServer.gs` plus the `Vapi.gs`/`Config.gs` changes (already in the
   repo) to the Apps Script project, then **redeploy in place** (Deploy → Manage
   deployments → edit → New version). The `/exec` URL stays the same
   (`WEBAPP_API_URL`).

4. **MCP server URL** (the API deployment, access "Anyone"):

   ```
   {WEBAPP_API_URL}?action=mcp&token={AGENT_API_TOKEN}
   ```

   > Note: the token lives in the URL because Apps Script **does not expose HTTP
   > headers** to Web Apps. Treat the URL as a secret.

5. **Verify from the Apps Script editor:** run `testMcpInitialize` and
   `testMcpToolsList` (in `McpServer.gs`) and check the logs. For a real call,
   put your number in `testMcpStartCall` and run it.

## Connecting Claude (remote MCP connector)

In Claude → Connectors → add a custom remote MCP connector, type **HTTP /
Streamable HTTP**, with URL:

```
https://script.google.com/.../exec?action=mcp&token=YOUR_AGENT_API_TOKEN
```

No OAuth: auth is the query-string token. Once connected the tools
`vapi_start_call`, `vapi_call_status`, `vapi_say`, `vapi_instruct`,
`vapi_hangup` appear. In Cowork, the `clients/cowork-skill/voice-call` skill
orchestrates the flow (brief → authorization → call → polling → steering).

## Connecting Gemini CLI

In `~/.gemini/settings.json`:

```json
{
  "mcpServers": {
    "vapi-voice-gateway": {
      "httpUrl": "https://script.google.com/.../exec?action=mcp&token=YOUR_AGENT_API_TOKEN",
      "timeout": 30000
    }
  }
}
```

> Gemini CLI also supports `headers.Authorization`, but here auth is in the query
> string because Apps Script can't read headers. Check with `/mcp list` in
> Gemini CLI that the tools show up.

## The tools

| Tool | Arguments | Effect |
|------|-----------|--------|
| `vapi_start_call` | `to_number`, `first_message`, `system_prompt` | Starts the call, returns `callId`. |
| `vapi_call_status` | `call_id` | `status`, `summary`, `transcript`, `live_conversation`. Poll to follow in chat. |
| `vapi_say` | `call_id`, `message` | Makes the agent say a verbatim line (active call). |
| `vapi_instruct` | `call_id`, `content` | Silent high-priority instruction to the agent. |
| `vapi_hangup` | `call_id` | Ends the call. |

The `system_prompt` must contain all call data plus today's date; the agent
speaks Italian in the first person, never asks for the year, says only day and
month. (The Cowork skill builds the brief with these rules.)

## Security

- `AGENT_API_TOKEN` is separate from the master and least-privilege. If leaked,
  rotate it and update the Script Property + the client URLs.
- The MCP server URL embeds the token: treat it like a password.
- Project model still applies: appointments are always *tentative*, no payment
  data, recording off by default.

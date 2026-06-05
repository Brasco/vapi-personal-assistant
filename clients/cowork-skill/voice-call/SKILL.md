---
name: voice-call
description: >
  Makes outbound phone calls on Andrea's behalf via his Vapi gateway (MCP server
  "vapi-voice-gateway"). Triggers when a real call must be placed, e.g.:
  "chiama [posto] e [obiettivo]", "prenota un tavolo/una visita/un albergo
  telefonando", "telefona a...", "call [place] and...", "book by phone", or
  inside larger flows (planning a trip) where hotels/restaurants/suppliers must
  be phoned to book or check availability. Handles: brief preparation, explicit
  authorization, call start, live monitoring in chat (transcript), and steering
  (say a line, silent instruction, hang up).
---

# Voice call — outbound calls on Andrea's behalf

This skill orchestrates real phone calls using the MCP tools of the
`vapi-voice-gateway` server (remote MCP server hosted on Andrea's Apps Script).
A voice AI agent speaks Italian, in the first person as Andrea.

## MCP tools

- `vapi_start_call(to_number, first_message, system_prompt)` → `{ ok, callId }`
- `vapi_call_status(call_id)` → `{ status, ended_reason, summary, transcript, live_conversation, ... }`
- `vapi_say(call_id, message)` — make the agent say a verbatim line (active call)
- `vapi_instruct(call_id, content)` — silent, high-priority instruction (the other party doesn't hear it)
- `vapi_hangup(call_id)` — end the call

If these tools are missing, the MCP server isn't configured: point Andrea to
`docs/en/mcp-agent.md` (or `docs/it/mcp-agent.md`) in the `open-vapi-personal-assistant` repo.

## Flow

1. **Gather what's needed.** For a typical booking: day, time, party size, name
   for the reservation, constraints/preferences, what to do if there's no spot.
   Extract everything Andrea already said; ask in **a single message** only what's
   truly missing. You always need the **number to call**: if you don't have it,
   look it up (e.g. web) or ask.

2. **Prepare the brief** (you build it yourself, no external LLM needed):
   - `first_message`: natural first line the agent says when answered.
   - `system_prompt`: complete instructions. Mandatory rules to include:
     - The agent speaks **Italian only**, in the **first person as Andrea Braschi**, short natural sentences.
     - If asked whether it's an assistant/voicemail/automated system, it **does not deny it**; in sensitive contexts (medical, healthcare, bank, public administration) it introduces itself as "assistente di Andrea".
     - It **never provides payment data**.
     - **Dates**: always include **today's date** in the prompt. The agent never asks for the year; dates are in the current year, if already past it means next year (the agent computes it); when saying a date it states **only day and month** (e.g. "sabato 24 maggio").
     - Put ALL gathered data, how to handle the other party's answers, and **when to end** the call.

3. **Authorization (mandatory).** Before calling, show Andrea `to_number`,
   `first_message` and a summary of `system_prompt`, and ask for explicit
   confirmation with `AskUserQuestion` (e.g. "Start the call?" → Yes / Edit the
   brief / Cancel). **Never call without the OK.**

4. **Start** with `vapi_start_call`. Save the `callId`. Andrea also gets the push
   notification and can open the live view as usual.

5. **Follow in chat.** Poll `vapi_call_status(call_id)` every ~5-8s. Show new
   turns from `live_conversation` as they arrive. Stop when `status` = `ended`:
   report `summary` and outcome.

6. **Steer if needed / if Andrea asks:**
   - `vapi_say` to make it say an exact line.
   - `vapi_instruct` for a silent instruction (e.g. "also ask about parking").
   - `vapi_hangup` to end.

## Inside larger flows (e.g. a trip)

When multiple calls serve one goal (planning a trip): prepare the list of places
to call, ask for **one** cumulative authorization or one per call (ask Andrea's
preference), then run them in sequence, collecting outcomes and summarizing at the
end. Don't chain calls without reporting each outcome.

## Notes

- All gateway dates/times are `Europe/Rome`.
- One active call per `callId` at a time; `say/instruct/hangup` only work while
  `status` is `in-progress`.
- If `vapi_start_call` returns `ok:false`, show `vapi_response` to Andrea
  (Vapi-side issue: number, credit, phoneNumberId).

---

# Voice call — chiamate in uscita per conto di Andrea (IT)

Questa skill orchestra chiamate telefoniche reali usando le tool MCP del server
`vapi-voice-gateway` (server MCP remoto ospitato sull'Apps Script di Andrea).
Un agente vocale AI parla in italiano, in prima persona come Andrea.

## Tool MCP

- `vapi_start_call(to_number, first_message, system_prompt)` → `{ ok, callId }`
- `vapi_call_status(call_id)` → `{ status, ended_reason, summary, transcript, live_conversation, ... }`
- `vapi_say(call_id, message)` — fa dire all'agente una frase testuale (chiamata attiva)
- `vapi_instruct(call_id, content)` — istruzione silenziosa ad alta priorità (l'interlocutore non la sente)
- `vapi_hangup(call_id)` — chiude la chiamata

Se queste tool non sono presenti, il server MCP non è configurato: indica ad
Andrea `docs/it/mcp-agent.md` del repo `open-vapi-personal-assistant`.

## Flusso

1. **Raccogli il necessario.** Per una prenotazione tipo: giorno, ora, numero di
   persone, nome per la prenotazione, vincoli/preferenze, cosa fare se non c'è
   posto. Estrai tutto da quanto Andrea ha già detto; chiedi in **un solo
   messaggio** solo cio che davvero manca. Serve sempre il **numero da chiamare**:
   se non ce l'hai, cercalo (es. web) o chiedilo.

2. **Prepara il brief** (lo costruisci tu, non serve un LLM esterno):
   - `first_message`: prima frase naturale che l'agente dice quando rispondono.
   - `system_prompt`: istruzioni complete. Regole obbligatorie da includere:
     - L'agente parla **solo italiano**, in **prima persona come Andrea Braschi**, frasi brevi e naturali.
     - Se gli chiedono se è un assistente/segreteria/sistema automatico, **non lo nega**; in contesti sensibili (medico, sanità, banca, PA) si presenta come "assistente di Andrea".
     - **Non fornisce mai dati di pagamento.**
     - **Date**: includi sempre la **data odierna** nel prompt. L'agente non chiede mai l'anno; le date sono nell'anno corrente, se già passate si intende l'anno successivo (lo calcola l'agente); quando pronuncia una data dice **solo giorno e mese** (es. "sabato 24 maggio").
     - Metti TUTTI i dati raccolti, come gestire le risposte dell'interlocutore, e **quando concludere** la chiamata.

3. **Autorizzazione (obbligatoria).** Prima di chiamare, mostra ad Andrea
   `to_number`, `first_message` e un riassunto del `system_prompt`, e chiedi
   conferma esplicita con `AskUserQuestion` (es. "Avvio la chiamata?" →
   Sì / Modifica il brief / Annulla). **Non chiamare mai senza l'OK.**

4. **Avvia** con `vapi_start_call`. Salva il `callId`. Andrea ricevera anche la
   notifica push e potra aprire la live view come al solito.

5. **Segui in chat.** Fai polling con `vapi_call_status(call_id)` ogni ~5-8s.
   Mostra i nuovi turni di `live_conversation` man mano. Fermati quando
   `status` = `ended`: riporta `summary` ed esito.

6. **Intervieni se serve / se Andrea lo chiede:**
   - `vapi_say` per fargli dire una frase esatta.
   - `vapi_instruct` per un'istruzione silenziosa (es. "chiedi anche il parcheggio").
   - `vapi_hangup` per chiudere.

## Dentro flussi più ampi (es. viaggio)

Quando più chiamate fanno parte di un obiettivo (organizzare un viaggio): prepara
la lista dei posti da chiamare, chiedi **una sola** autorizzazione cumulativa o
una per chiamata (chiedi ad Andrea la preferenza), poi esegui in sequenza,
raccogliendo gli esiti e riassumendoli alla fine. Non incatenare chiamate senza
riportare l'esito di ciascuna.

## Note

- Tutte le date/orari del gateway sono `Europe/Rome`.
- Una sola chiamata attiva alla volta per `callId`; `say/instruct/hangup`
  funzionano solo mentre `status` è `in-progress`.
- Se `vapi_start_call` ritorna `ok:false`, mostra `vapi_response` ad Andrea
  (problema lato Vapi: numero, credito, phoneNumberId).

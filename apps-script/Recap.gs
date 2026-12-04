// =====================================================================
//  RECAPS — Apps Script + Gemini 2.5 Flash
//  Sei run al giorno (orari sotto). Ogni run guarda le email arrivate
//  dal run precedente, mette la label "To Reply" a quelle che chiedono
//  una risposta e crea le bozze per quelle standardizzabili.
//  Mail + push partono SOLO:
//   - al run del mattino: agenda di oggi + email della notte, sempre;
//   - ai run diurni, se hanno creato almeno una bozza.
//  Il run delle 3 lavora in silenzio: email e bozze della notte finiscono
//  nel recap del mattino (niente push nel cuore della notte).
//  Le bozze vedono il thread, il tuo stile con quel mittente e la tua
//  disponibilita' (solo orari, mai i titoli degli impegni). Quando rispondi
//  a un thread "To Reply" la label sparisce e la bozza inutilizzata pure.
//  I thread risposti altrove o da ignorare si chiudono dalla dashboard
//  (RecapDashboard.gs, link nel recap del mattino).
//  Configurazione: vedi Config.gs e Script Properties.
// =====================================================================

const RECAP_NIGHT_HOUR = 3;
const RECAP_MORNING_HOUR = 6;
const RECAP_DAY_HOURS = [10, 14, 18, 21];
// Cambia questo valore quando cambi gli orari: al run successivo i trigger
// si reinstallano da soli (ensureRecapTriggers).
const RECAP_SCHEDULE_VERSION = '2';

const RECAP_PROP_LAST_RUN = 'RECAP_LAST_RUN';
const RECAP_PROP_PROCESSED = 'RECAP_PROCESSED_IDS';
const RECAP_PROP_CARRY = 'RECAP_CARRY_TO_MORNING';
const RECAP_PROP_SCHEDULE = 'RECAP_SCHEDULE_VERSION';
const RECAP_PROP_DRAFTS = 'RECAP_DRAFTS';   // bozze create dal recap (per ripulirle)
const RECAP_MAX_DRAFTS_TRACKED = 60;
const RECAP_PENDING_DAYS = 2;               // "To Reply" fermi da piu' di N giorni → recap mattino
const RECAP_PENDING_MAX_DAYS = 14;          // ...ma non oltre: i piu' vecchi si chiudono dalla dashboard
const RECAP_TRAVEL_MODE = 'driving';        // Maps: driving | walking | bicycling | transit
const RECAP_TRAVEL_MARGIN_MIN = 10;         // margine sui tempi di viaggio
const RECAP_MAX_PROCESSED = 300;   // ~6KB nella property (limite 9KB)
const RECAP_MAX_CARRY = 40;
const RECAP_HANDLERS = ['runNightRecap', 'runMorningRecap', 'runDaytimeRecap',
                        'runAfternoonRecap', 'runEveningRecap'];

// =====================================================================
//  ENTRY POINTS (trigger time-based)
// =====================================================================

function runNightRecap()   { ensureRecapTriggers(); runRecap('night'); }
function runMorningRecap() { ensureRecapTriggers(); runRecap('morning'); }
function runDaytimeRecap() { ensureRecapTriggers(); runRecap('day'); }

// Handler dello schema a tre recap (14:00 / 21:00). Restano per i trigger
// gia' installati: al primo giro reinstallano il nuovo schema e poi fanno
// un run diurno normale.
function runAfternoonRecap() { runDaytimeRecap(); }
function runEveningRecap()   { runDaytimeRecap(); }

// Cancella tutti i trigger dei recap (vecchi e nuovi) e installa lo schema
// attuale. Si puo' lanciare a mano dall'editor.
function installRecapTriggers() {
  ScriptApp.getProjectTriggers()
    .filter(t => RECAP_HANDLERS.indexOf(t.getHandlerFunction()) > -1)
    .forEach(t => ScriptApp.deleteTrigger(t));
  const daily = (fn, h) => ScriptApp.newTrigger(fn).timeBased()
    .atHour(h).everyDays(1).inTimezone(TIMEZONE).create();
  daily('runNightRecap', RECAP_NIGHT_HOUR);
  daily('runMorningRecap', RECAP_MORNING_HOUR);
  RECAP_DAY_HOURS.forEach(h => daily('runDaytimeRecap', h));
  PropertiesService.getScriptProperties().setProperty(RECAP_PROP_SCHEDULE, RECAP_SCHEDULE_VERSION);
  console.log('Trigger recap installati: notte ' + RECAP_NIGHT_HOUR + ', mattino ' +
              RECAP_MORNING_HOUR + ', giorno ' + RECAP_DAY_HOURS.join('/'));
}

function ensureRecapTriggers() {
  const props = PropertiesService.getScriptProperties();
  if (props.getProperty(RECAP_PROP_SCHEDULE) === RECAP_SCHEDULE_VERSION) return;
  try { installRecapTriggers(); }
  catch (e) { console.error('installRecapTriggers fallito: ' + e); }
}

// =====================================================================
//  CORE FLOW
// =====================================================================

function runRecap(type) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30 * 1000)) { console.warn('Un recap e\' gia\' in corso: salto.'); return; }
  try { _runRecapLocked(type); }
  finally { lock.releaseLock(); }
}

function _runRecapLocked(type) {
  const props = PropertiesService.getScriptProperties();
  const startedAt = Date.now();
  console.log('=== Recap ' + type + ' — ' + new Date(startedAt).toISOString() + ' ===');

  // Prima la pulizia: label tolte e bozze superate per i thread a cui hai
  // gia' risposto. Cosi' il recap non ti ricorda cose fatte.
  let pending = [];
  try { pending = maintainReplyThreads(props); }
  catch (e) { console.error('Manutenzione "' + REPLY_LABEL_NAME + '" fallita: ' + e); }

  // Finestra: dall'ultimo run riuscito (15' di margine), mai oltre 24h.
  // I duplicati del margine li scarta l'elenco dei messaggi gia' visti.
  const lastRun = Number(props.getProperty(RECAP_PROP_LAST_RUN)) || 0;
  const from = lastRun ? lastRun - 15 * 60 * 1000 : startedAt - 7 * 3600 * 1000;
  const cutoff = new Date(Math.max(from, startedAt - 24 * 3600 * 1000));

  const processed = _loadJSONProp(props, RECAP_PROP_PROCESSED, []);
  const candidates = fetchCandidateEmails(cutoff)
    .filter(e => processed.indexOf(e.messageId) === -1);
  const important = classifyEmailsBatch(candidates);
  const classifyFailed = important === null;

  let newItems = [];
  if (classifyFailed) {
    // Non avanzo la finestra: il prossimo run riprova le stesse email.
    console.error('Classificazione Gemini fallita su ' + candidates.length + ' email: riprovo al prossimo run.');
  } else {
    newItems = handleImportantEmails(important, props);
    const ids = processed.concat(candidates.map(e => e.messageId)).slice(-RECAP_MAX_PROCESSED);
    props.setProperty(RECAP_PROP_PROCESSED, JSON.stringify(ids));
    props.setProperty(RECAP_PROP_LAST_RUN, String(startedAt));
  }
  const newDrafts = newItems.filter(i => i.hasDraft).length;

  if (type === 'night') {
    const carry = _loadJSONProp(props, RECAP_PROP_CARRY, []).concat(newItems).slice(-RECAP_MAX_CARRY);
    props.setProperty(RECAP_PROP_CARRY, JSON.stringify(carry));
    console.log('Notte: ' + newItems.length + ' email importanti, ' + newDrafts + ' bozze, tenute per il mattino.');
    return;
  }

  if (type === 'morning') {
    const items = _loadJSONProp(props, RECAP_PROP_CARRY, []).concat(newItems);
    const today00 = new Date(); today00.setHours(0, 0, 0, 0);
    const today2359 = new Date(); today2359.setHours(23, 59, 59, 999);
    const events = fetchCalendarEvents(today00, today2359);
    // Le email arrivate stanotte sono gia' nella sezione "Email dalla sera".
    const stale = pending.filter(p => !items.some(i => i.threadId === p.threadId));
    sendMorningRecap(items, events, stale, classifyFailed);
    props.deleteProperty(RECAP_PROP_CARRY);
    console.log('Mattino: ' + items.length + ' email importanti, ' + events.length + ' eventi, ' +
                stale.length + ' in sospeso.');
    return;
  }

  // Run diurno: parla solo se ha preparato qualche bozza.
  if (newDrafts > 0) sendDraftsNotice(newItems);
  console.log('Giorno: ' + newItems.length + ' email importanti, ' + newDrafts + ' bozze' +
              (newDrafts ? ' (notificate).' : ' (nessuna notifica).'));
}

// Label "To Reply" + bozza dove possibile. Ritorna gli item serializzabili
// (finiscono anche nella property del recap del mattino).
function handleImportantEmails(important, props) {
  const replyLabel = GmailApp.getUserLabelByName(REPLY_LABEL_NAME);
  if (!replyLabel) console.warn('Label "' + REPLY_LABEL_NAME + '" non trovata in Gmail.');
  // Thread che hanno gia' una bozza (di un run precedente o scritta a mano):
  // non ne creo un'altra.
  let draftThreads = [];
  if (important.some(e => e._decision.canDraftStandard)) {
    try { draftThreads = GmailApp.getDrafts().map(d => d.getMessage().getThread().getId()); }
    catch (e) { console.warn('Lettura bozze esistenti fallita: ' + e); }
  }
  const ours = _loadJSONProp(props, RECAP_PROP_DRAFTS, {});
  const ctx = {};   // disponibilita' calcolata una volta sola, alla prima bozza

  const items = important.map(email => {
    const item = {
      threadId: email.threadId,
      from: cleanFrom(email.from).substring(0, 80),
      subject: String(email.subject || '(senza oggetto)').substring(0, 120),
      needsReply: email._decision.needsReply,
      hasDraft: false
    };
    if (!item.needsReply) return item;
    if (replyLabel) {
      try { GmailApp.getThreadById(email.threadId).addLabel(replyLabel); }
      catch (e) { console.error('Errore label per ' + email.subject + ': ' + e); }
    }
    if (email._decision.canDraftStandard && draftThreads.indexOf(email.threadId) > -1) {
      console.log('Bozza gia\' presente per ' + email.subject + ': salto.');
    } else if (email._decision.canDraftStandard) {
      try {
        const body = generateDraftBody(email, ctx);
        if (body) {
          const draft = createReplyDraft(email, body);
          item.hasDraft = true;
          try { ours[email.threadId] = { d: draft.getId(), t: Date.now() }; } catch (e) { /* id non disponibile */ }
        } else {
          console.log('Bozza saltata (serve una decisione di Andrea): ' + email.subject);
        }
      } catch (e) {
        console.error('Errore bozza per ' + email.subject + ': ' + e);
      }
    }
    return item;
  });
  _saveDraftsMap(props, ours);
  return items;
}

function _loadJSONProp(props, key, fallback) {
  const raw = props.getProperty(key);
  if (!raw) return fallback;
  try { return JSON.parse(raw); } catch (e) { return fallback; }
}

// Bozze create dal recap: { threadId: { d: draftId, t: creata(ms) } }.
// Tengo solo le ultime RECAP_MAX_DRAFTS_TRACKED e quelle sotto i 14 giorni.
function _saveDraftsMap(props, map) {
  const minT = Date.now() - 14 * 24 * 3600 * 1000;
  const keep = Object.keys(map).filter(k => map[k].t >= minT)
    .sort((a, b) => map[b].t - map[a].t).slice(0, RECAP_MAX_DRAFTS_TRACKED);
  const out = {};
  keep.forEach(k => { out[k] = map[k]; });
  props.setProperty(RECAP_PROP_DRAFTS, JSON.stringify(out));
}

// =====================================================================
//  THREAD "TO REPLY": PULIZIA E PROMEMORIA
// =====================================================================

// Per ogni thread con la label:
//  - se l'ultimo messaggio e' tuo (hai risposto): tolgo la label e, se la
//    bozza creata dal recap e' ancora li' inutilizzata, la cancello;
//  - se il mittente e' tra quelli ignorati dalla dashboard: idem;
//  - altrimenti, se aspetta da RECAP_PENDING_DAYS a RECAP_PENDING_MAX_DAYS
//    giorni, finisce nell'elenco "in sospeso" del recap del mattino. Oltre
//    non lo segnalo piu': resta in Gmail e nella dashboard.
// Le bozze scritte a mano non vengono mai toccate.
function maintainReplyThreads(props) {
  const label = GmailApp.getUserLabelByName(REPLY_LABEL_NAME);
  if (!label) return [];
  const ours = _loadJSONProp(props, RECAP_PROP_DRAFTS, {});
  const threads = label.getThreads(0, 100);
  const pending = [];
  const ignored = loadIgnoredSenders(props);
  let cleaned = 0, deleted = 0;

  for (const th of threads) {
    const messages = th.getMessages();
    const last = messages[messages.length - 1];
    const id = th.getId();
    if (isFromMe(last.getFrom()) || isIgnoredSender(last.getFrom(), ignored)) {
      th.removeLabel(label);
      cleaned++;
      if (ours[id]) {
        try { GmailApp.getDraft(ours[id].d).deleteDraft(); deleted++; }
        catch (e) { /* inviata o gia' cancellata: niente da fare */ }
        delete ours[id];
      }
      continue;
    }
    const days = Math.floor((Date.now() - last.getDate().getTime()) / (24 * 3600 * 1000));
    if (days >= RECAP_PENDING_DAYS && days <= RECAP_PENDING_MAX_DAYS) {
      pending.push({
        threadId: id,
        from: cleanFrom(last.getFrom()).substring(0, 80),
        subject: String(last.getSubject() || '(senza oggetto)').substring(0, 120),
        days: days,
        hasDraft: !!ours[id]
      });
    }
  }
  if (cleaned) _saveDraftsMap(props, ours);
  if (cleaned) console.log('"' + REPLY_LABEL_NAME + '": ' + cleaned + ' thread chiusi (risposti o mittente ignorato), ' + deleted + ' bozze superate cancellate.');
  return pending.sort((a, b) => b.days - a.days).slice(0, 10);
}

// =====================================================================
//  FETCH + CLASSIFY EMAIL
// =====================================================================

let _myAddressesCache = null;
function myAddresses() {
  if (!_myAddressesCache) {
    let aliases = [];
    try { aliases = GmailApp.getAliases(); } catch (e) { console.warn('getAliases: ' + e); }
    _myAddressesCache = [OWNER_EMAIL].concat(aliases).map(a => String(a).toLowerCase());
  }
  return _myAddressesCache;
}

function emailAddress(from) {
  const m = String(from || '').match(/<([^>]+)>/);
  return (m ? m[1] : String(from || '')).trim().toLowerCase();
}

function isFromMe(from) {
  return myAddresses().indexOf(emailAddress(from)) > -1;
}

// Thread in Inbox il cui ultimo messaggio non e' tuo, letti o no: una mail
// aperta sul telefono e lasciata li' conta ancora. Se l'hai archiviata,
// l'hai gestita.
function fetchCandidateEmails(cutoff) {
  const days = Math.max(1, Math.ceil((Date.now() - cutoff.getTime()) / (24 * 3600 * 1000)));
  const query = 'in:inbox newer_than:' + days + 'd ' +
                '-category:promotions -category:social -category:updates -category:forums';
  const threads = GmailApp.search(query, 0, 50);
  const ignored = loadIgnoredSenders();
  const result = [];
  for (const th of threads) {
    const messages = th.getMessages();
    const last = messages[messages.length - 1];
    if (last.getDate() < cutoff) continue;
    if (isFromMe(last.getFrom())) continue;
    if (isIgnoredSender(last.getFrom(), ignored)) continue;
    result.push({
      threadId: th.getId(),
      messageId: last.getId(),
      from: last.getFrom(),
      subject: last.getSubject(),
      snippet: stripQuoted(last.getPlainBody()).substring(0, 600),
      date: last.getDate().toISOString()
    });
  }
  return result;
}

// Ritorna le email importanti con la decisione allegata, oppure null se
// Gemini non ha risposto (per non perdere le email: il run successivo riprova).
function classifyEmailsBatch(emails) {
  if (emails.length === 0) return [];
  const list = emails.map((e, i) => (i+1) + '. From: ' + e.from + '\n   Subject: ' + e.subject + '\n   Snippet: ' + e.snippet.substring(0, 400).replace(/\n/g, ' ')).join('\n\n');
  const prompt =
    'Sei un assistente che classifica email per Andrea Braschi, ingegnere informatico italiano.\n\n' +
    'Per CIASCUNA email decidi 3 flag booleani:\n\n' +
    '- "important": l\'email è rilevante per Andrea? TRUE per email da persone reali, comunicazioni operative (lavoro, fatture, scadenze, appuntamenti), contatti noti. FALSE per newsletter, marketing, notifiche automatiche di sistemi (GitHub, Calendar, social), conferme di acquisto.\n\n' +
    '- "needsReply": Andrea deve RISPONDERE personalmente? TRUE per domande dirette, richieste, conferme attese, "fammi sapere", proposte che richiedono accettazione/rifiuto. FALSE per email puramente informative ("FYI", "ti aggiorno"), notifiche, ringraziamenti generici, conferme automatiche, comunicazioni di sola lettura.\n\n' +
    '- "canDraftStandard": SOLO se needsReply=true, la risposta sarebbe breve e prevedibile? TRUE per: ringraziamenti, conferme ricezione, conferme appuntamento già fissato, disponibilità per data semplice, saluti cortesi. FALSE per: analisi tecniche, opinioni, decisioni, conflitti, negoziazioni, richieste cliente complesse, dubbio. Se needsReply=false, metti canDraftStandard=false.\n\n' +
    'NEL DUBBIO: meglio sottostimare (FALSE) che sovrastimare.\n\n' +
    'EMAIL:\n\n' + list + '\n\n' +
    'Rispondi SOLO con un array JSON di oggetti, uno per email IN ORDINE, formato esatto: [{"important":true,"needsReply":true,"canDraftStandard":false}, ...]. Niente testo extra.';

  const resp = callGemini(prompt, 2048, { noThinking: true, json: true });
  const decisions = parseJSONArray(resp, null);
  if (!Array.isArray(decisions)) return null;
  const result = [];
  for (let i = 0; i < emails.length; i++) {
    const d = decisions[i] || {};
    if (d.important) {
      result.push(Object.assign({}, emails[i], { _decision: {
        needsReply: !!d.needsReply,
        canDraftStandard: !!d.needsReply && !!d.canDraftStandard
      }}));
    }
  }
  return result;
}

// =====================================================================
//  GENERAZIONE BOZZA DI RISPOSTA STANDARD
// =====================================================================

// Ritorna il testo della bozza, oppure '' se per rispondere serve una
// decisione di Andrea (o se Gemini non risponde): in quel caso niente bozza.
function generateDraftBody(email, ctx) {
  if (ctx.availability === undefined) {
    try { ctx.availability = buildAvailabilityContext(10); }
    catch (e) { console.warn('Disponibilita\' non calcolata: ' + e); ctx.availability = ''; }
  }
  const thread = threadContext(email.threadId);
  const style = styleExamples(emailAddress(email.from));
  const today = Utilities.formatDate(new Date(), TIMEZONE, 'EEEE dd/MM/yyyy');

  const prompt =
    'Scrivi una BREVE risposta (max 2-3 frasi) all\'ultimo messaggio del thread qui sotto, come la scriverebbe Andrea Braschi.\n' +
    'Stile asciutto e diretto: NIENTE preamboli "Carissimo", NIENTE chiusure lunghe "Cordiali saluti". Di default: "Ciao [nome], [risposta]. A presto, Andrea." oppure "[Risposta]. Andrea." ' +
    'Se ci sono esempi di come Andrea scrive a questa persona, imitane tono, saluto e firma (tu/lei compreso).\n' +
    'Rispondi nella lingua del messaggio.\n\n' +
    'DATE E ORARI. Oggi è ' + today + '. Sotto trovi la disponibilità di Andrea: gli intervalli "occupato" vengono dal suo calendario, ' +
    'le "fasce libere" sono gli orari in cui di solito accetta impegni, già al netto del calendario.\n' +
    '- Conferma un giorno/orario SOLO se cade dentro una fascia libera.\n' +
    '- Se è occupato, proponi 2 alternative prese dalle fasce libere.\n' +
    '- Se non è occupato ma è fuori dalle fasce libere, oppure non c\'è la disponibilità, non decidere tu: rispondi SKIP.\n\n' +
    'Se per rispondere serve una decisione di Andrea, un\'informazione che non hai o un\'opinione, rispondi esattamente SKIP.\n\n' +
    (ctx.availability ? 'DISPONIBILITÀ:\n' + ctx.availability + '\n\n' : '') +
    (style ? 'ESEMPI DI COME ANDREA SCRIVE A QUESTA PERSONA:\n' + style + '\n\n' : '') +
    'OGGETTO: ' + email.subject + '\n' +
    'THREAD (dal più vecchio, l\'ultimo è quello a cui rispondere):\n' + thread + '\n\n' +
    'Restituisci SOLO il testo della risposta (oppure SKIP), niente commenti.';

  const out = String(callGemini(prompt, 1024, { noThinking: true }) || '').trim();
  if (!out || /^SKIP\b/i.test(out)) return '';
  return out;
}

function createReplyDraft(email, body) {
  const msg = GmailApp.getMessageById(email.messageId);
  return msg.createDraftReply(body);
}

// Ultimi 4 messaggi del thread, senza le citazioni.
function threadContext(threadId) {
  const messages = GmailApp.getThreadById(threadId).getMessages().slice(-4);
  return messages.map(m =>
    'From: ' + (isFromMe(m.getFrom()) ? 'Andrea' : m.getFrom()) +
    ' — ' + Utilities.formatDate(m.getDate(), TIMEZONE, 'dd/MM HH:mm') + '\n' +
    stripQuoted(m.getPlainBody()).substring(0, 800)
  ).join('\n---\n');
}

// Fino a 2 risposte recenti di Andrea allo stesso indirizzo.
function styleExamples(address) {
  if (!address || address.indexOf('@') === -1) return '';
  const out = [];
  let threads = [];
  try { threads = GmailApp.search('in:sent to:' + address + ' newer_than:1y', 0, 3); }
  catch (e) { return ''; }
  for (const th of threads) {
    const mine = th.getMessages().filter(m => isFromMe(m.getFrom()));
    if (!mine.length) continue;
    const text = stripQuoted(mine[mine.length - 1].getPlainBody()).substring(0, 400);
    if (text) out.push('«' + text + '»');
    if (out.length >= 2) break;
  }
  return out.join('\n');
}

// Taglia citazioni e firma: tiene solo il testo nuovo del messaggio.
function stripQuoted(text) {
  const lines = String(text || '').split(/\r?\n/);
  const outLines = [];
  for (const line of lines) {
    if (/^\s*>/.test(line)) break;
    if (/^(Il giorno .+ ha scritto:?|On .+ wrote:?|-{2,}\s*(Original Message|Messaggio originale)|Da: .+|From: .+)\s*$/i.test(line.trim())) break;
    if (line.trim() === '--') break;
    outLines.push(line);
  }
  return outLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// =====================================================================
//  CALENDAR
// =====================================================================

const _GIORNI_IT = ['dom', 'lun', 'mar', 'mer', 'gio', 'ven', 'sab'];

// Disponibilita' dei prossimi N giorni, per le bozze. A Gemini vanno solo
// gli orari, MAI i titoli degli impegni. Fasce libere = CARTABIANCA_WINDOWS
// (le stesse del receptionist) meno gli eventi bloccanti (isBlockingEvent).
function buildAvailabilityContext(days) {
  const from = new Date(); from.setHours(0, 0, 0, 0);
  const to = new Date(from); to.setDate(to.getDate() + days);
  const busy = CalendarApp.getCalendarById(CALENDAR_ID).getEvents(from, to)
    .filter(ev => isBlockingEvent(ev))
    .map(ev => ({ s: ev.getStartTime(), e: ev.getEndTime() }));
  const hm = d => Utilities.formatDate(d, TIMEZONE, 'HH:mm');
  const now = new Date();
  const lines = [];

  for (let i = 0; i < days; i++) {
    const day = new Date(from); day.setDate(day.getDate() + i);
    const dayEnd = new Date(day); dayEnd.setDate(dayEnd.getDate() + 1);
    const busyToday = [];
    busy.filter(b => b.s < dayEnd && b.e > day).sort((a, b) => a.s - b.s).forEach(b => {
      const lastB = busyToday[busyToday.length - 1];
      if (lastB && b.s <= lastB.e) { if (b.e > lastB.e) lastB.e = b.e; }
      else busyToday.push({ s: b.s, e: b.e });
    });

    let free = [];
    CARTABIANCA_WINDOWS.filter(w => w.day === day.getDay()).forEach(w => {
      const ws = new Date(day); ws.setHours(w.startHour, w.startMin, 0, 0);
      const we = new Date(day); we.setHours(w.endHour, w.endMin, 0, 0);
      free.push({ s: ws < now ? now : ws, e: we });
    });
    for (const b of busyToday) {
      free = free.flatMap(f => {
        if (b.e <= f.s || b.s >= f.e) return [f];
        const parts = [];
        if (b.s > f.s) parts.push({ s: f.s, e: b.s });
        if (b.e < f.e) parts.push({ s: b.e, e: f.e });
        return parts;
      });
    }
    free = free.filter(f => f.e - f.s >= 30 * 60 * 1000).sort((a, b) => a.s - b.s);

    const label = _GIORNI_IT[day.getDay()] + ' ' + Utilities.formatDate(day, TIMEZONE, 'dd/MM');
    const busyStr = busyToday.length ? busyToday.map(b => hm(b.s < day ? day : b.s) + '–' + hm(b.e > dayEnd ? dayEnd : b.e)).join(', ') : 'niente';
    const freeStr = free.length ? free.map(f => hm(f.s) + '–' + hm(f.e)).join(', ') : 'nessuna';
    lines.push(label + ' — occupato: ' + busyStr + '; fasce libere: ' + freeStr);
  }
  return lines.join('\n');
}

function fetchCalendarEvents(from, to) {
  const events = CalendarApp.getDefaultCalendar().getEvents(from, to);
  return events.map(e => {
    let declined = false;
    try { declined = e.getMyStatus() === CalendarApp.GuestStatus.NO; } catch (err) { /* non invitato */ }
    return {
      start: e.getStartTime(),
      end: e.getEndTime(),
      title: e.getTitle(),
      location: e.getLocation() || '',
      allDay: e.isAllDayEvent(),
      declined: declined
    };
  });
}

// Coppie di impegni (non giornata intera, non rifiutati) che si accavallano.
function findOverlaps(events) {
  const timed = events.filter(e => !e.allDay && !e.declined).sort((a, b) => a.start - b.start);
  const out = [];
  for (let i = 0; i < timed.length; i++) {
    for (let j = i + 1; j < timed.length && timed[j].start < timed[i].end; j++) {
      out.push([timed[i], timed[j]]);
    }
  }
  return out;
}

function isPhysicalLocation(loc) {
  return !!loc && loc.trim().length > 3 &&
         !/https?:|meet\.google|zoom|teams|skype|webex|online/i.test(loc);
}

// Tempi di viaggio tra gli impegni con un indirizzo. Il primo parte da casa
// se c'e' la Script Property HOME_ADDRESS (resta fuori dal repo). Ritorna
// righe di testo; in caso di errore Maps restituisce quello che ha.
function travelNotes(events) {
  const home = PropertiesService.getScriptProperties().getProperty('HOME_ADDRESS');
  const timed = events.filter(e => !e.allDay && !e.declined && isPhysicalLocation(e.location))
    .sort((a, b) => a.start - b.start);
  const notes = [];
  let prev = home ? { place: home, end: null, title: 'casa' } : null;
  const hm = d => Utilities.formatDate(d, TIMEZONE, 'HH:mm');

  for (const ev of timed) {
    if (prev && prev.place !== ev.location) {
      const depart = prev.end && prev.end > new Date() ? prev.end : null;
      const sec = travelSeconds(prev.place, ev.location, depart);
      if (sec !== null) {
        const min = Math.round(sec / 60);
        if (!prev.end) {
          const leave = new Date(ev.start.getTime() - sec * 1000 - RECAP_TRAVEL_MARGIN_MIN * 60000);
          notes.push(ev.title + ' (' + hm(ev.start) + '): ~' + min + ' min da casa, parti entro le ' + hm(leave) + '.');
        } else {
          const gapMin = Math.round((ev.start - prev.end) / 60000);
          if (gapMin < min + RECAP_TRAVEL_MARGIN_MIN) {
            notes.push('⚠ Da "' + prev.title + '" a "' + ev.title + '" hai ' + gapMin + ' min, ma servono ~' + min + ' min di viaggio.');
          } else {
            notes.push(ev.title + ' (' + hm(ev.start) + '): ~' + min + ' min da "' + prev.title + '".');
          }
        }
      }
    }
    prev = { place: ev.location, end: ev.end, title: ev.title };
  }
  return notes;
}

function travelSeconds(origin, destination, depart) {
  try {
    const finder = Maps.newDirectionFinder()
      .setOrigin(origin).setDestination(destination)
      .setMode(RECAP_TRAVEL_MODE);
    if (depart) finder.setDepart(depart);
    const leg = finder.getDirections().routes[0].legs[0];
    return (leg.duration_in_traffic || leg.duration).value;
  } catch (e) {
    console.warn('Maps: percorso non calcolato (' + e + ')');
    return null;
  }
}

// =====================================================================
//  NOTIFICHE: RECAP DEL MATTINO E AVVISO BOZZE (markdown leggero)
// =====================================================================

function sendMorningRecap(items, events, pending, classifyFailed) {
  const lines = ['# Recap mattina — ' + formatDateIT(new Date()), ''];

  lines.push('## Agenda di oggi (' + events.length + (events.length === 1 ? ' evento)' : ' eventi)'));
  if (events.length === 0) lines.push('Agenda libera.');
  for (const ev of events) lines.push('- ' + _formatEvent(ev) + (ev.declined ? ' [rifiutato]' : ''));
  const overlaps = findOverlaps(events);
  for (const pair of overlaps) {
    lines.push('- ⚠ Sovrapposizione: ' + _formatEvent(pair[0]).replace(/\*\*/g, '') +
               ' ↔ ' + _formatEvent(pair[1]).replace(/\*\*/g, ''));
  }
  let travel = [];
  try { travel = travelNotes(events); } catch (e) { console.warn('Tempi di viaggio: ' + e); }
  for (const t of travel) lines.push('- ' + t);
  lines.push('');

  lines.push('## Email dalla sera (' + items.length + ')');
  if (classifyFailed) lines.push('Classificazione non riuscita stamattina: le email recenti verranno riprese al prossimo run.');
  if (items.length === 0 && !classifyFailed) lines.push('Nessuna email importante da segnalare.');
  _pushEmailLines(lines, items);
  lines.push('');

  const drafts = items.filter(i => i.hasDraft);
  if (drafts.length > 0) {
    lines.push('## Bozze di risposta pronte (' + drafts.length + ')');
    _pushDraftLines(lines, drafts);
    lines.push('');
  }

  if (pending.length > 0) {
    lines.push('## In attesa di risposta (' + pending.length + ')');
    for (const p of pending) {
      lines.push('- **' + p.from + '** — ' + p.subject + ' [' + p.days + ' giorni' + (p.hasDraft ? ' · bozza pronta' : '') + ']');
    }
    lines.push('');
  }

  const summary = morningSummary(items, events, overlaps.length, travel, pending.length);
  lines.push('## In sintesi', summary);
  if (pending.length > 0 || items.some(i => i.needsReply)) {
    lines.push('', '=> ' + recapDashboardUrl() + ' | Gestisci i thread "To Reply"');
  }

  _sendRecapMail('Recap mattina — ' + formatDateIT(new Date()), lines.join('\n'));
  const click = drafts.length ? ['https://mail.google.com/mail/u/0/#drafts', 'Apri le bozze']
              : pending.length ? [recapDashboardUrl(), 'Gestisci i thread']
              : ['https://mail.google.com/mail/u/0/#inbox', 'Apri Gmail'];
  sendPush(summary + '\n\nDettagli nella mail in Inbox.', 'Recap mattina', { click: click[0], clickTitle: click[1] });
}

function sendDraftsNotice(items) {
  const drafts = items.filter(i => i.hasDraft);
  const others = items.filter(i => !i.hasDraft);
  const when = Utilities.formatDate(new Date(), TIMEZONE, 'dd/MM HH:mm');
  const title = drafts.length === 1 ? '1 bozza di risposta pronta' : drafts.length + ' bozze di risposta pronte';

  const lines = ['# ' + title + ' — ' + when, ''];
  lines.push('## Da rivedere e inviare');
  _pushDraftLines(lines, drafts);
  if (others.length > 0) {
    lines.push('', '## Altre email importanti arrivate (' + others.length + ')');
    _pushEmailLines(lines, others);
  }
  lines.push('', '=> ' + recapDashboardUrl() + ' | Gestisci i thread "To Reply"');
  _sendRecapMail(title + ' — ' + when, lines.join('\n'));

  const pushLines = drafts.slice(0, 5).map(d => '• ' + d.subject + ' → ' + d.from);
  if (drafts.length > 5) pushLines.push('…e altre ' + (drafts.length - 5));
  sendPush(pushLines.join('\n'), title, {
    click: 'https://mail.google.com/mail/u/0/#drafts',
    clickTitle: 'Apri le bozze'
  });
}

function morningSummary(items, events, overlapCount, travel, pendingCount) {
  const parts = [];
  if (events.length === 0) parts.push('agenda libera');
  else {
    // "il primo" e' il primo con un orario: le ricorrenze di tutto il giorno non contano.
    const first = events.filter(ev => !ev.allDay && !ev.declined)[0];
    parts.push(events.length + (events.length === 1 ? ' impegno' : ' impegni') +
               (first ? ' (il primo: ' + _formatEvent(first).replace(/\*\*/g, '') + ')' : ''));
  }
  const leave = (travel || []).map(t => t.match(/~(\d+) min da casa, parti entro le (\d\d:\d\d)/)).filter(Boolean)[0];
  if (leave) parts.push('esci entro le ' + leave[2] + ' (~' + leave[1] + ' min di viaggio)');
  if (overlapCount) parts.push(overlapCount === 1 ? '⚠ 1 sovrapposizione' : '⚠ ' + overlapCount + ' sovrapposizioni');
  const tight = (travel || []).filter(t => t.charAt(0) === '⚠').length;
  if (tight) parts.push('⚠ ' + tight + (tight === 1 ? ' spostamento stretto' : ' spostamenti stretti'));
  if (items.length === 0) parts.push('nessuna email da gestire');
  else {
    const toReply = items.filter(i => i.needsReply).length;
    const drafts = items.filter(i => i.hasDraft).length;
    let s = items.length + (items.length === 1 ? ' email importante' : ' email importanti');
    if (toReply > 0) s += ' (' + toReply + ' da rispondere, ' + drafts + (drafts === 1 ? ' bozza pronta)' : ' bozze pronte)');
    parts.push(s);
  }
  if (pendingCount) parts.push(pendingCount + (pendingCount === 1 ? ' thread aspetta' : ' thread aspettano') + ' una tua risposta');
  const text = parts.join(', ') + '.';
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function _formatEvent(ev) {
  const loc = ev.location ? ' (' + ev.location + ')' : '';
  const allDay = ev.end - ev.start >= 24 * 3600 * 1000 &&
                 Utilities.formatDate(ev.start, TIMEZONE, 'HH:mm') === '00:00';
  const when = allDay ? 'tutto il giorno' :
    Utilities.formatDate(ev.start, TIMEZONE, 'HH:mm') + '–' + Utilities.formatDate(ev.end, TIMEZONE, 'HH:mm');
  return '**' + when + '** — ' + ev.title + loc;
}

function _pushEmailLines(lines, items) {
  for (const e of items) {
    const tags = [];
    if (e.needsReply) tags.push('To Reply');
    if (e.hasDraft) tags.push('bozza pronta');
    lines.push('- **' + e.from + '** — ' + e.subject + (tags.length ? ' [' + tags.join(' · ') + ']' : ''));
  }
}

function _pushDraftLines(lines, drafts) {
  for (const d of drafts) lines.push('- Re: ' + d.subject + ' → ' + d.from);
}

function _sendRecapMail(subject, bodyText) {
  GmailApp.sendEmail(OWNER_EMAIL, subject, bodyText, {
    htmlBody: markdownLightToHtml(bodyText),
    name: 'Assistente personale'
  });
}

// Markdown leggero → HTML basico. escapeHtml è definita in Vapi.gs.
// Il testo (oggetti, mittenti) arriva dalle email: si fa sempre l'escape
// prima di applicare il grassetto.
function markdownLightToHtml(md) {
  return md
    .split('\n')
    .map(line => {
      if (line.startsWith('# ')) return '<h2 style="margin:8px 0">' + escapeHtml(line.substring(2)) + '</h2>';
      if (line.startsWith('## ')) return '<h3 style="margin:8px 0">' + escapeHtml(line.substring(3)) + '</h3>';
      if (line.startsWith('- ')) {
        const content = escapeHtml(line.substring(2)).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
        return '<div style="margin:2px 0 2px 16px">• ' + content + '</div>';
      }
      if (line.startsWith('=> ')) {   // riga link, solo testo nostro: "=> url | etichetta"
        const m = line.substring(3).match(/^(https:\/\/\S+)\s*\|\s*(.+)$/);
        if (m) return '<div style="margin:10px 0"><a href="' + escapeHtml(m[1]) + '" style="display:inline-block;padding:8px 14px;' +
                      'border-radius:6px;background:#1f6f50;color:#fff;text-decoration:none">' + escapeHtml(m[2]) + '</a></div>';
      }
      if (line.trim() === '') return '<br>';
      return '<div>' + escapeHtml(line) + '</div>';
    }).join('');
}

// =====================================================================
//  PUSH NOTIFICATIONS — Pushover
// =====================================================================

// Mappa le priorità in stile ntfy a quelle Pushover (-2..2).
function _pushoverPriority(p) {
  switch (String(p || 'default')) {
    case 'min': return -2;
    case 'low': return -1;
    case 'high': return 1;
    case 'urgent': return 1;   // Pushover 2 (emergency) richiede retry/expire: teniamo 1
    default: return 0;
  }
}

function sendPush(message, title, options) {
  const opts = options || {};
  const payload = {
    token: secret('PUSHOVER_TOKEN'),
    user: secret('PUSHOVER_USER'),
    message: String(message || '').substring(0, 1024),
    priority: String(_pushoverPriority(opts.priority))   // Pushover vuole la priority come stringa
  };
  if (title) payload.title = String(title).substring(0, 250);
  // Il link "vero" di Pushover e' UNO solo e appare come pulsante in fondo al
  // messaggio: l'etichetta deve dire cosa fa, non un generico "Apri".
  if (opts.click) { payload.url = opts.click; payload.url_title = String(opts.clickTitle || 'Apri').substring(0, 100); }
  // html=1: il corpo puo' contenere <a href>, <b>, <i>. Chi lo usa DEVE fare
  // l'escape del testo libero (escapeHtml in Vapi.gs).
  if (opts.html) payload.html = '1';
  // opts.tags (emoji ntfy) non ha equivalente in Pushover: ignorato.

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const resp = UrlFetchApp.fetch('https://api.pushover.net/1/messages.json', {
        method: 'post',
        payload: payload,
        muteHttpExceptions: true
      });
      const code = resp.getResponseCode();
      if (code === 200) return;
      if (code >= 400 && code < 500) {  // token/user errati: inutile ritentare
        console.error('Pushover HTTP ' + code + ': ' + resp.getContentText().substring(0, 200));
        return;
      }
      console.warn('Pushover try ' + attempt + ': HTTP ' + code);
    } catch (e) {
      console.warn('Pushover try ' + attempt + ' exception: ' + e);
    }
  }
  console.error('Pushover: invio fallito');
}

// =====================================================================
//  HELPERS
// =====================================================================

// opts.noThinking: niente "ragionamento" (su 2.5 Flash i token di thinking
// stanno dentro maxOutputTokens e possono troncare la risposta).
// opts.json: chiede a Gemini JSON puro.
function callGemini(prompt, maxTokens, options) {
  const o = options || {};
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + GEMINI_MODEL + ':generateContent?key=' + secret('GEMINI_API_KEY');
  const generationConfig = { temperature: 0.3, maxOutputTokens: maxTokens || 1024 };
  if (o.noThinking) generationConfig.thinkingConfig = { thinkingBudget: 0 };
  if (o.json) generationConfig.responseMimeType = 'application/json';
  const payload = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: generationConfig
  };
  const opts = {
    method: 'POST',
    contentType: 'application/json',
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  };

  const MAX_RETRIES = 4;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const resp = UrlFetchApp.fetch(url, opts);
    const code = resp.getResponseCode();
    if (code === 200) {
      try {
        return JSON.parse(resp.getContentText()).candidates[0].content.parts[0].text || '';
      } catch (e) {
        console.error('Gemini parse error: ' + e);
        return '';
      }
    }
    if ((code === 503 || code === 429) && attempt < MAX_RETRIES) {
      const waitMs = attempt * 1500;
      console.warn('Gemini HTTP ' + code + ' — tentativo ' + attempt + '/' + MAX_RETRIES + ', retry tra ' + waitMs + 'ms');
      Utilities.sleep(waitMs);
      continue;
    }
    console.error('Gemini HTTP ' + code + ': ' + resp.getContentText().substring(0, 300));
    return '';
  }
  return '';
}

function parseJSONArray(text, fallback) {
  if (!text) return fallback;
  const cleaned = text.replace(/```json\s*/g, '').replace(/```\s*/g, '').trim();
  try { return JSON.parse(cleaned); } catch (e) {
    const m = cleaned.match(/\[[\s\S]*\]/);
    if (m) { try { return JSON.parse(m[0]); } catch (e2) {} }
    console.warn('parseJSONArray fallback: ' + cleaned.substring(0, 200));
    return fallback;
  }
}

function cleanFrom(from) {
  const m = from.match(/^(.+?)\s*<.+>$/);
  if (m) return m[1].replace(/"/g, '');
  return from;
}

function formatDateIT(d) {
  return Utilities.formatDate(d, TIMEZONE, 'dd/MM/yyyy');
}

// =====================================================================
//  TEST FUNCTIONS (eseguibili dall'editor)
// =====================================================================

// Attenzione: sono run veri (bozze, label, mail, push) e avanzano la finestra.
function testRunMorningRecap() { runRecap('morning'); }
function testRunDaytimeRecap() { runRecap('day'); }

// Anteprima della disponibilita' che vedono le bozze (solo log, nessun invio).
function previewAvailability() { console.log(buildAvailabilityContext(10)); }

// Anteprima dei tempi di viaggio di oggi (solo log, nessun invio).
function previewTravel() {
  const a = new Date(); a.setHours(0, 0, 0, 0);
  const b = new Date(); b.setHours(23, 59, 59, 999);
  console.log(travelNotes(fetchCalendarEvents(a, b)).join('\n') || 'Nessun impegno con indirizzo oggi.');
}

// Azzera finestra, messaggi gia' visti e coda della notte.
function resetRecapState() {
  const props = PropertiesService.getScriptProperties();
  [RECAP_PROP_LAST_RUN, RECAP_PROP_PROCESSED, RECAP_PROP_CARRY].forEach(k => props.deleteProperty(k));
  console.log('Stato recap azzerato.');
}

function testGemini() {
  const out = callGemini('Rispondi con la parola "ok" e basta.');
  console.log('Risposta Gemini: ' + out);
}

function testPush() {
  sendPush('Test push da Recap.gs', 'Test Pushover', { priority: 'high' });
}

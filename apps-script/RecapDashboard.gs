// =====================================================================
//  DASHBOARD "TO REPLY" — chiudere a mano i thread che il recap segue
// =====================================================================
//  Pagina: ?action=recap_dashboard (login Google del titolare, come la
//  live view). Elenca i thread con la label "To Reply" e per ognuno offre:
//   - "Fatto": risposto altrove o non serve. Tolgo la label e la bozza del
//     recap, se c'e'. Il thread torna solo se arriva un messaggio nuovo.
//   - "Ignora mittente": come "Fatto", e in piu' le email di quel mittente
//     non verranno piu' classificate dal recap (riattivabile dalla pagina).
//  Le fetch della pagina usano il token UI a vita breve (AJAX_ACTIONS in
//  Vapi.gs): recap_list, recap_mark, recap_unignore.
// =====================================================================

const RECAP_PROP_IGNORED_SENDERS = 'RECAP_IGNORED_SENDERS';
const RECAP_MAX_IGNORED_SENDERS = 100;

function recapDashboardUrl() {
  return WEBAPP_UI_URL + '?action=recap_dashboard';
}

function recapDashboardPage(params) {
  const t = HtmlService.createTemplateFromFile('RecapDashboardPage');
  t.uiToken = mintUiToken();
  t.apiUrl = WEBAPP_API_URL;
  return t.evaluate()
    .setTitle('Da rispondere')
    .setSandboxMode(HtmlService.SandboxMode.IFRAME)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

// Indirizzi (minuscoli) che il recap non deve piu' considerare.
function loadIgnoredSenders(props) {
  const list = _loadJSONProp(props || PropertiesService.getScriptProperties(), RECAP_PROP_IGNORED_SENDERS, []);
  return Array.isArray(list) ? list : [];
}

function isIgnoredSender(from, ignored) {
  return ignored.length > 0 && ignored.indexOf(emailAddress(from)) > -1;
}

// Thread con la label, dal piu' recente. Solo per la pagina del titolare.
function listReplyThreads() {
  const props = PropertiesService.getScriptProperties();
  const label = GmailApp.getUserLabelByName(REPLY_LABEL_NAME);
  if (!label) return [];
  const ours = _loadJSONProp(props, RECAP_PROP_DRAFTS, {});
  const now = Date.now();
  return label.getThreads(0, 100).map(th => {
    const messages = th.getMessages();
    const last = messages[messages.length - 1];
    const id = th.getId();
    const lastIncoming = messages.filter(m => !isFromMe(m.getFrom())).pop() || last;
    return {
      threadId: id,
      from: cleanFrom(lastIncoming.getFrom()).substring(0, 80),
      address: emailAddress(lastIncoming.getFrom()),
      subject: String(th.getFirstMessageSubject() || '(senza oggetto)').substring(0, 140),
      snippet: _dashboardSnippet(lastIncoming.getPlainBody()),
      days: Math.floor((now - last.getDate().getTime()) / (24 * 3600 * 1000)),
      messages: messages.length,
      hasDraft: !!ours[id],
      url: 'https://mail.google.com/mail/u/0/#all/' + id
    };
  }).sort((a, b) => a.days - b.days);
}

// Anteprima leggibile: niente citazioni, intestazioni di inoltro, firme
// automatiche ("Inviato da...") e link nudi.
function _dashboardSnippet(body) {
  let text = String(body || '');
  const fwd = text.match(/^-{3,}\s*(Forwarded message|Messaggio inoltrato)\s*-{3,}\s*$/im);
  if (fwd) {
    // Inoltro: il contenuto utile e' dopo il blocco di intestazioni.
    const after = text.substring(fwd.index + fwd[0].length).split(/\r?\n/);
    let i = 0;
    while (i < after.length && (after[i].trim() === '' ||
           /^(Da|From|Date|Data|Subject|Oggetto|To|A|Cc):/i.test(after[i].trim()))) i++;
    const own = stripQuoted(text.substring(0, fwd.index));
    text = (own ? own + '\n' : '') + after.slice(i).join('\n');
  }
  return stripQuoted(text).split('\n').filter(l => !/^(Inviato da|Sent from)\s/i.test(l.trim())).join(' ')
    .replace(/<https?:\/\/[^>]+>/g, '').replace(/_{5,}/g, '').replace(/\s+/g, ' ').trim().substring(0, 220);
}

// Chiude i thread indicati. mode: 'done' | 'sender'.
function dismissReplyThreads(threadIds, mode) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20 * 1000)) throw new Error('Un recap e\' in corso, riprova tra poco.');
  try {
    const props = PropertiesService.getScriptProperties();
    const label = GmailApp.getUserLabelByName(REPLY_LABEL_NAME);
    const ours = _loadJSONProp(props, RECAP_PROP_DRAFTS, {});
    const processed = _loadJSONProp(props, RECAP_PROP_PROCESSED, []);
    const ignored = loadIgnoredSenders(props);
    let closed = 0, draftsDeleted = 0;
    const newlyIgnored = [];

    for (const id of threadIds) {
      let th = null;
      try { th = GmailApp.getThreadById(id); } catch (e) { th = null; }
      if (!th) continue;
      if (label) th.removeLabel(label);
      if (ours[id]) {
        try { GmailApp.getDraft(ours[id].d).deleteDraft(); draftsDeleted++; }
        catch (e) { /* inviata o gia' cancellata */ }
        delete ours[id];
      }
      const messages = th.getMessages();
      // L'ultimo messaggio non va riproposto dal prossimo run.
      const lastId = messages[messages.length - 1].getId();
      if (processed.indexOf(lastId) === -1) processed.push(lastId);
      if (mode === 'sender') {
        const incoming = messages.filter(m => !isFromMe(m.getFrom())).pop();
        const addr = incoming ? emailAddress(incoming.getFrom()) : '';
        if (addr && ignored.indexOf(addr) === -1) { ignored.push(addr); newlyIgnored.push(addr); }
      }
      closed++;
    }

    _saveDraftsMap(props, ours);
    props.setProperty(RECAP_PROP_PROCESSED, JSON.stringify(processed.slice(-RECAP_MAX_PROCESSED)));
    if (newlyIgnored.length) {
      props.setProperty(RECAP_PROP_IGNORED_SENDERS, JSON.stringify(ignored.slice(-RECAP_MAX_IGNORED_SENDERS)));
    }
    console.log('Dashboard: ' + closed + ' thread chiusi, ' + draftsDeleted + ' bozze del recap cancellate' +
                (newlyIgnored.length ? ', ' + newlyIgnored.length + ' mittenti ignorati.' : '.'));
    return { closed: closed, draftsDeleted: draftsDeleted, ignored: newlyIgnored };
  } finally {
    lock.releaseLock();
  }
}

function unignoreSender(address) {
  const props = PropertiesService.getScriptProperties();
  const addr = String(address || '').toLowerCase().trim();
  const list = loadIgnoredSenders(props).filter(a => a !== addr);
  props.setProperty(RECAP_PROP_IGNORED_SENDERS, JSON.stringify(list));
  return list;
}

// --- endpoint AJAX (auth: token UI, vedi router in Vapi.gs) ---

function recapListEndpoint() {
  return jsonOut({ ok: true, threads: listReplyThreads(), ignored: loadIgnoredSenders(),
                   staleAfterDays: RECAP_PENDING_MAX_DAYS }, 200);
}

function recapMarkEndpoint(params, body) {
  const ids = (body && Array.isArray(body.threadIds)) ? body.threadIds.map(String).slice(0, 100) : [];
  const mode = body && body.mode === 'sender' ? 'sender' : 'done';
  if (ids.length === 0) return jsonOut({ ok: false, error: 'threadIds mancanti' }, 400);
  try {
    return jsonOut(Object.assign({ ok: true }, dismissReplyThreads(ids, mode)), 200);
  } catch (e) {
    return jsonOut({ ok: false, error: String(e.message || e) }, 409);
  }
}

function recapUnignoreEndpoint(params, body) {
  const addr = (body && body.address) || params.address || '';
  if (!addr) return jsonOut({ ok: false, error: 'address mancante' }, 400);
  return jsonOut({ ok: true, ignored: unignoreSender(addr) }, 200);
}

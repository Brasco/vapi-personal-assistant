// ====================================================================
//  WHITELIST SYNC: Google Contacts → PropertiesService
//  Sincronizza i numeri della rubrica Google in una whitelist locale,
//  usata da Vapi.gs (statusUpdate) per far passare all'assistente solo
//  i chiamanti noti. Trigger consigliato: ogni notte alle 03:00.
//
//  Prerequisito: abilitare il servizio avanzato "People API" nel
//  progetto Apps Script (Services + → People API).
// ====================================================================

const WHITELIST_PROP_COUNT = 'whitelist_count';
const WHITELIST_PROP_PREFIX = 'whitelist_';
// Rubrica numero -> nome, salvata a fianco della whitelist dallo stesso sync.
// Serve a dire all'agente CHI sta chiamando (Vapi.gs, injectKnownCallerContext).
const RUBRICA_PROP_COUNT  = 'rubrica_count';
const RUBRICA_PROP_PREFIX = 'rubrica_';
const RUBRICA_CACHE_KEY   = 'rubrica_all';   // CacheService, 6h

function syncContactsToWhitelist() {
  const contatti = fetchContacts();
  console.log('Whitelist: ' + contatti.numbers.length + ' numeri unici, ' +
    Object.keys(contatti.directory).length + ' con nome');
  saveWhitelistChunks(contatti.numbers);
  saveRubricaChunks(contatti.directory);
  console.log('Salvate in PropertiesService.');
}

// Una sola passata sui Contatti: numeri (whitelist) e nomi (rubrica).
// Se piu' contatti condividono un numero, vince il primo.
function fetchContacts() {
  const allNumbers = [];
  const directory = {};
  let pageToken = null;
  do {
    const resp = People.People.Connections.list('people/me', {
      personFields: 'names,phoneNumbers',
      pageSize: 1000,
      pageToken: pageToken
    });
    if (resp.connections) {
      for (const person of resp.connections) {
        if (!person.phoneNumbers) continue;
        const nome = (person.names && person.names[0] && person.names[0].displayName) || '';
        for (const p of person.phoneNumbers) {
          const e164 = normalizeToE164(p.value);
          if (!e164) continue;
          allNumbers.push(e164);
          if (nome && !directory[e164]) directory[e164] = nome;
        }
      }
    }
    pageToken = resp.nextPageToken;
  } while (pageToken);
  return { numbers: [...new Set(allNumbers)], directory: directory };
}

function saveWhitelistChunks(arr) {
  const props = PropertiesService.getScriptProperties();
  // Cancella i vecchi chunk
  const oldCount = parseInt(props.getProperty(WHITELIST_PROP_COUNT) || '0', 10);
  for (let i = 0; i < oldCount; i++) {
    props.deleteProperty(WHITELIST_PROP_PREFIX + i);
  }
  // Apps Script ha un limite di ~9KB per property. Chunk da 200 numeri ~3-4KB
  const CHUNK_SIZE = 200;
  const chunks = [];
  for (let i = 0; i < arr.length; i += CHUNK_SIZE) {
    chunks.push(JSON.stringify(arr.slice(i, i + CHUNK_SIZE)));
  }
  chunks.forEach((c, i) => props.setProperty(WHITELIST_PROP_PREFIX + i, c));
  props.setProperty(WHITELIST_PROP_COUNT, String(chunks.length));
}

function loadWhitelist() {
  const props = PropertiesService.getScriptProperties();
  const count = parseInt(props.getProperty(WHITELIST_PROP_COUNT) || '0', 10);
  let result = [];
  for (let i = 0; i < count; i++) {
    const raw = props.getProperty(WHITELIST_PROP_PREFIX + i);
    if (raw) result = result.concat(JSON.parse(raw));
  }
  return new Set(result);
}

function isInWhitelist(phone) {
  const e164 = normalizeToE164(phone);
  if (!e164) return false;
  return loadWhitelist().has(e164);
}

// ---------------------------------------------------------------------
//  RUBRICA numero -> nome
// ---------------------------------------------------------------------
function saveRubricaChunks(directory) {
  const props = PropertiesService.getScriptProperties();
  const oldCount = parseInt(props.getProperty(RUBRICA_PROP_COUNT) || '0', 10);
  const entries = Object.keys(directory).map(k => [k, directory[k]]);
  const CHUNK = 150;   // ~150 voci ~ 5-6 KB, sotto il limite di ~9 KB per property
  const chunks = [];
  for (let i = 0; i < entries.length; i += CHUNK) {
    const obj = {};
    entries.slice(i, i + CHUNK).forEach(e => obj[e[0]] = e[1]);
    chunks.push(JSON.stringify(obj));
  }
  // prima i nuovi chunk e il contatore, poi la pulizia dei vecchi
  chunks.forEach((c, i) => props.setProperty(RUBRICA_PROP_PREFIX + i, c));
  props.setProperty(RUBRICA_PROP_COUNT, String(chunks.length));
  for (let i = chunks.length; i < oldCount; i++) props.deleteProperty(RUBRICA_PROP_PREFIX + i);
  try { CacheService.getScriptCache().remove(RUBRICA_CACHE_KEY); } catch (e) {}
}

function loadRubrica() {
  const cache = CacheService.getScriptCache();
  try {
    const hit = cache.get(RUBRICA_CACHE_KEY);
    if (hit) return JSON.parse(hit);
  } catch (e) {}
  const props = PropertiesService.getScriptProperties();
  const count = parseInt(props.getProperty(RUBRICA_PROP_COUNT) || '0', 10);
  const out = {};
  for (let i = 0; i < count; i++) {
    const raw = props.getProperty(RUBRICA_PROP_PREFIX + i);
    if (raw) Object.assign(out, JSON.parse(raw));
  }
  try {
    const ser = JSON.stringify(out);
    if (ser.length < 95000) cache.put(RUBRICA_CACHE_KEY, ser, 21600);
  } catch (e) {}
  return out;
}

// Nome del contatto per un numero (qualsiasi formato), o null.
function contactName(raw) {
  const e164 = normalizeToE164(raw);
  if (!e164) return null;
  return loadRubrica()[e164] || null;
}

// Normalizza un numero in formato E.164. ATTENZIONE: i numeri senza
// prefisso internazionale vengono assunti italiani (+39). Adatta questa
// funzione al tuo paese se necessario.
function normalizeToE164(raw) {
  if (!raw) return null;
  let s = String(raw).replace(/[\s().\-]/g, '');
  if (s.startsWith('00')) s = '+' + s.substring(2);
  if (s.startsWith('+')) return s;
  // numero senza prefisso: assume IT (+39)
  if (s.length === 10 && (s.startsWith('3') || s.startsWith('0'))) {
    return '+39' + s;
  }
  return null;
}

// === TEST: esegui manualmente per popolare la whitelist e verificare ===

function testWhitelistFromContacts() {
  syncContactsToWhitelist();
  const wl = loadWhitelist();
  console.log('Caricati: ' + wl.size + ' numeri.');
  console.log('Esempio (primi 10):');
  let i = 0;
  for (const n of wl) {
    if (i++ >= 10) break;
    console.log('  ' + n);
  }
}

function testIsInWhitelist(phone) {
  // Esempio: testIsInWhitelist('+393331234567')
  console.log(phone + ' in whitelist: ' + isInWhitelist(phone));
}

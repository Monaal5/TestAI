// src/utils/resolution_cache.js
// Resolution Cache — Three-Scope Caching Architecture
//
// Scope A: Session Cache  — in-memory, no TTL, lives for entire process run
// Scope B: URL Cache      — disk-persisted JSON per URL, 7-day TTL per entry
// Scope C: Domain Cache   — disk-persisted JSON per hostname, fingerprint-based
//
// Lookup strategy (in order):
//   1. Exact canonical match (session → URL-disk)
//   2. Jaccard similarity ≥ 0.60 (session → URL-disk)
//   3. Token-subset match (all query tokens contained in cached key)
//   4. Domain fingerprint structural match
//
// Canonical key generation:
//   - Strip typed value
//   - Expand all synonyms FIRST, then strip stopwords
//   - Normalize ordinals → __ORD__, colours → __CLR__, directions → __DIR__
//   - Result: dense, intent-only token string

import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { fileURLToPath } from 'url';

// ── Config ────────────────────────────────────────────────────────────────────
const DISK_TTL_MS      = parseInt(process.env.CACHE_DISK_TTL_MS    ?? String(7 * 24 * 60 * 60 * 1000), 10); // 7 days
const MEM_FAIL_TTL_MS  = parseInt(process.env.CACHE_FAIL_TTL_MS    ?? '120000', 10);                        // 2 min
const JACCARD_THRESHOLD = parseFloat(process.env.JACCARD_THRESHOLD ?? '0.60');

// ── Cache directory ───────────────────────────────────────────────────────────
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CACHE_DIR = path.resolve(__dirname, '../../cache');
if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });

// ── 60 Synonym groups ─────────────────────────────────────────────────────────
// Each array: first element is the canonical form. All synonyms map → canonical.
const SYNONYM_GROUPS = [
  // Authentication
  ['login','sign in','signin','log in','logon','log on','authenticate','auth'],
  ['logout','sign out','signout','log out','logoff','log off','deauth'],
  // Form submission
  ['submit','confirm','send','save','done','finish','complete','apply','proceed','continue','ok','yes','go','execute','run'],
  ['cancel','close','dismiss','discard','abort','exit','back','no','x','×','✕','quit','escape'],
  // CRUD
  ['delete','remove','trash','erase','eliminate','wipe','purge','clear item'],
  ['edit','modify','change','update','rename','alter','configure','adjust','manage'],
  ['add','create','new','plus','insert','append','attach','include','invite'],
  // Navigation
  ['next','forward','advance','continue','proceed','→','>'],
  ['back','previous','prev','return','←','<'],
  ['home','dashboard','main','overview','start','landing'],
  ['search','find','query','look up','lookup','filter','seek'],
  // Data operations
  ['upload','attach','browse','import','load','pick file'],
  ['download','export','save as','get','pull','fetch'],
  ['copy','duplicate','clone'],
  ['move','drag','transfer','relocate'],
  ['sort','order','arrange','reorder'],
  ['refresh','reload','update page','sync'],
  // UI controls
  ['expand','open','show','reveal','unfold','toggle open','accordion open'],
  ['collapse','hide','close panel','fold','toggle close','accordion close'],
  ['select','choose','pick','set','switch','opt'],
  ['check','tick','mark','enable','activate'],
  ['uncheck','untick','unmark','disable','deactivate'],
  // Element types (action-target normalization)
  ['button','btn','control'],
  ['link','anchor','href'],
  ['input','field','box','textbox','text input','entry'],
  ['dropdown','select','combobox','picker','menu select'],
  ['checkbox','check box','tick box'],
  ['radio','radio button','option button'],
  ['modal','dialog','popup','pop-up','overlay'],
  ['table','grid','data table'],
  ['list','listbox','items'],
  // Common fields
  ['username','user name','login id','user id','handle','account name'],
  ['password','passcode','pass','secret','pin','passphrase'],
  ['email','e-mail','mail address','email address'],
  ['phone','mobile','telephone','tel','cell','cellphone'],
  ['address','street','location'],
  ['name','full name','display name','your name'],
  ['first name','given name','firstname'],
  ['last name','surname','family name','lastname'],
  ['date','birthday','birth date','dob','date of birth'],
  ['url','website','web address','site','link url'],
  ['number','quantity','qty','amount','count','num'],
  ['message','comment','description','bio','note','body','content'],
  // Actions (verb normalisation)
  ['type','enter','write','fill','input','put','paste','insert','key in'],
  ['click','press','tap','hit','open link','follow link','activate','trigger'],
  ['scroll','swipe','wheel'],
  ['hover','mouseover','move over'],
  // UI sections
  ['header','navbar','navigation','nav','top bar','site header'],
  ['footer','bottom bar','site footer'],
  ['sidebar','side panel','side menu','left panel','right panel'],
  ['settings','preferences','config','configuration','options','prefs'],
  ['profile','account','my account','user profile','avatar','user menu'],
  ['help','support','faq','documentation','docs','contact','contact us'],
  ['notification','alert','bell','notice'],
  ['cart','basket','shopping cart','bag','trolley'],
];

// Build flat map: every synonym phrase → canonical
const _synonymMap = new Map();
for (const group of SYNONYM_GROUPS) {
  const canonical = group[0];
  for (const phrase of group) {
    _synonymMap.set(phrase.toLowerCase(), canonical);
  }
}

// ── Normalisation tokens ──────────────────────────────────────────────────────
const ORDINAL_WORDS = new Set(['first','second','third','fourth','fifth','sixth','seventh','eighth','last','top','bottom','1st','2nd','3rd','4th']);
const COLOUR_WORDS  = new Set(['red','green','blue','yellow','orange','purple','pink','white','black','grey','gray','dark','light','bright','primary','secondary']);
const DIR_WORDS     = new Set(['left','right','center','centre','middle','upper','lower','inner','outer','above','below','beside','between','next to','near','nearby']);

const STOP_WORDS = new Set([
  'in','the','on','at','for','a','an','to','into','from','of','that','this',
  'it','and','or','my','by','with','its','is','are','was','be','do','does',
  'did','their','our','your','his','her','please','now','here','there','then',
  'just','also','even','so','if','when','where','which','what','how','me','us',
]);

// ── Canonical key generation ──────────────────────────────────────────────────

function stripTypedValue(instruction) {
  const lower = instruction.toLowerCase().trim();
  const typeVerbs = ['type','fill','enter','write','input','put','paste','insert','key'];
  const firstWord = lower.split(/\s+/)[0];
  if (!typeVerbs.includes(firstWord)) return instruction;
  // Remove quoted value
  const qm = instruction.match(/^(\w+)\s+(?:"[^"]*"|'[^']*')\s+(.*)/i);
  if (qm) return `${qm[1]} ${qm[2]}`;
  // Remove unquoted value up to preposition
  const um = instruction.match(/^(\w+)\s+(.+?)\s+(in(?:to)?|on|at|the)\s+(.*)/i);
  if (um) return `${um[1]} ${um[3]} ${um[4]}`;
  return instruction;
}

function applyMultiWordSynonyms(text) {
  // Apply longest-match first to avoid partial replacements
  const sorted = [..._synonymMap.entries()]
    .filter(([p]) => p.includes(' '))
    .sort((a, b) => b[0].length - a[0].length);
  let result = text;
  for (const [phrase, canonical] of sorted) {
    if (result.includes(phrase)) {
      result = result.split(phrase).join(canonical);
    }
  }
  return result;
}

/**
 * Generate a dense canonical key from an instruction.
 * All instructions that share the same INTENT on the same element type
 * must produce the same key.
 */
export function canonicalize(instruction) {
  let text = stripTypedValue(instruction).toLowerCase().trim();
  // 1. Apply multi-word synonyms
  text = applyMultiWordSynonyms(text);
  // 2. Tokenize
  const tokens = text.split(/[\s,.\-_/\\()\[\]{}:;!?]+/).filter(Boolean);
  const result = [];
  for (const raw of tokens) {
    // Normalise ordinals
    if (ORDINAL_WORDS.has(raw)) { result.push('__ORD__'); continue; }
    // Normalise colours
    if (COLOUR_WORDS.has(raw))  { result.push('__CLR__'); continue; }
    // Normalise directions
    if (DIR_WORDS.has(raw))     { result.push('__DIR__'); continue; }
    // Skip stopwords
    if (STOP_WORDS.has(raw))    { continue; }
    // Apply single-word synonym
    const canonical = _synonymMap.get(raw) ?? raw;
    if (canonical.length > 1)   result.push(canonical);
  }
  // De-duplicate adjacent identical tokens
  const deduped = result.filter((t, i) => i === 0 || t !== result[i - 1]);
  return deduped.join(' ');
}

function tokenSet(key) {
  return new Set(key.split(/\s+/).filter(Boolean));
}

// ── Jaccard similarity ────────────────────────────────────────────────────────
function jaccard(setA, setB) {
  if (setA.size === 0 && setB.size === 0) return 1.0;
  let inter = 0;
  for (const t of setA) if (setB.has(t)) inter++;
  const union = new Set([...setA, ...setB]).size;
  return union === 0 ? 1.0 : inter / union;
}

// ── Token-subset match ────────────────────────────────────────────────────────
// Returns true ONLY if query has ≥2 tokens, covers ≥60% of cached tokens, and all query tokens exist in cachedSet
function isSubset(querySet, cachedSet) {
  if (querySet.size < 2 || cachedSet.size === 0) return false;
  if (querySet.size / cachedSet.size < 0.6) return false;
  for (const t of querySet) if (!cachedSet.has(t)) return false;
  return true;
}

// ── Disk helpers ──────────────────────────────────────────────────────────────
function urlToFilename(url) {
  const hash = createHash('sha1').update(url).digest('hex').slice(0, 12);
  try {
    const u = new URL(url);
    const safe = u.hostname.replace(/[^a-z0-9.-]/gi, '_').slice(0, 30);
    return `url_${safe}_${hash}.json`;
  } catch {
    return `url_${hash}.json`;
  }
}

function domainFromUrl(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return 'unknown'; }
}

function domainFilename(hostname) {
  const safe = hostname.replace(/[^a-z0-9.-]/gi, '_').slice(0, 40);
  return `domain_${safe}.json`;
}

function readJson(filepath) {
  try {
    const raw = fs.readFileSync(filepath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function writeJson(filepath, data) {
  try {
    fs.writeFileSync(filepath + '.tmp', JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(filepath + '.tmp', filepath);
  } catch (e) {
    // Non-fatal — disk write failures degrade gracefully to memory-only caching
  }
}

function pruneExpired(entries, nowMs, ttlMs) {
  return entries.filter(e => (nowMs - (e.timestamp ?? 0)) < ttlMs);
}

// ──────────────────────────────────────────────────────────────────────────────
// SCOPE A — Session Cache (in-memory, no TTL)
// Map<canonicalKey, { uid, confidence, action, source, prewarmed? }>
// ──────────────────────────────────────────────────────────────────────────────
const _session = new Map();

// ──────────────────────────────────────────────────────────────────────────────
// SCOPE B — URL Cache (disk JSON, 7-day TTL)
// File: cache/url_<hostname>_<hash>.json
// Structure: Array<{ canonical, tokens, uid, confidence, action, timestamp }>
// ──────────────────────────────────────────────────────────────────────────────
const _urlFileCache = new Map(); // url → { entries[], filepath, dirty }

function loadUrlCache(url) {
  if (_urlFileCache.has(url)) return _urlFileCache.get(url);
  const filepath = path.join(CACHE_DIR, urlToFilename(url));
  const data = readJson(filepath);
  const entries = Array.isArray(data?.entries) ? data.entries : [];
  const now = Date.now();
  const valid = pruneExpired(entries, now, DISK_TTL_MS);
  const rec = { entries: valid, filepath, dirty: false };
  _urlFileCache.set(url, rec);
  return rec;
}

function flushUrlCache(url) {
  const rec = _urlFileCache.get(url);
  if (!rec || !rec.dirty) return;
  writeJson(rec.filepath, { url, entries: rec.entries, savedAt: Date.now() });
  rec.dirty = false;
}

// ──────────────────────────────────────────────────────────────────────────────
// SCOPE C — Domain Cache (disk JSON, fingerprint-based)
// File: cache/domain_<hostname>.json
// Structure: Array<{ canonical, fingerprint, timestamp }>
// ──────────────────────────────────────────────────────────────────────────────
const _domainFileCache = new Map(); // hostname → { entries[], filepath }

function loadDomainCache(url) {
  const host = domainFromUrl(url);
  if (_domainFileCache.has(host)) return _domainFileCache.get(host);
  const filepath = path.join(CACHE_DIR, domainFilename(host));
  const data = readJson(filepath);
  const entries = Array.isArray(data?.entries) ? data.entries : [];
  const now = Date.now();
  const valid = pruneExpired(entries, now, DISK_TTL_MS);
  const rec = { entries: valid, filepath, host, dirty: false };
  _domainFileCache.set(host, rec);
  return rec;
}

function flushDomainCache(url) {
  const host = domainFromUrl(url);
  const rec = _domainFileCache.get(host);
  if (!rec || !rec.dirty) return;
  writeJson(rec.filepath, { host, entries: rec.entries, savedAt: Date.now() });
  rec.dirty = false;
}

// ── Failure cache (session-scoped per URL) ───────────────────────────────────
const _failures = new Map(); // `${url}::${canonical}` → timestamp

export function cacheFailure(instruction, url = '') {
  _failures.set(`${url}::${canonicalize(instruction)}`, Date.now());
}

export function isKnownFailure(instruction, url = '') {
  const key = `${url}::${canonicalize(instruction)}`;
  const ts  = _failures.get(key);
  if (!ts) return false;
  if (Date.now() - ts > MEM_FAIL_TTL_MS) { _failures.delete(key); return false; }
  return true;
}

// ─────────────────────────────────────────────────────────────────────────────
// LOOKUP — three-strategy matching
// ─────────────────────────────────────────────────────────────────────────────

function tryMatchEntries(entries, queryCanonical, queryTokens, elementUids) {
  const now = Date.now();

  let bestJaccard = 0;
  let bestEntry   = null;

  for (const entry of entries) {
    // Skip if TTL expired (already pruned at load, but may have aged)
    if (entry.timestamp && (now - entry.timestamp) > DISK_TTL_MS) continue;

    // Strategy 1: Exact canonical match
    if (entry.canonical === queryCanonical) {
      if (!elementUids || elementUids.has(entry.uid)) {
        return { uid: entry.uid, confidence: entry.confidence, action: entry.action, matchType: 'exact', source: entry.source ?? 'cache' };
      }
    }

    const entryTokens = entry.tokens ? new Set(entry.tokens) : tokenSet(entry.canonical ?? '');

    // Strategy 3: Token-subset match (all query tokens in cached set)
    if (queryTokens.size >= 2 && isSubset(queryTokens, entryTokens)) {
      if (!elementUids || elementUids.has(entry.uid)) {
        const adj = +(entry.confidence * 0.97).toFixed(2); // tiny penalty
        return { uid: entry.uid, confidence: adj, action: entry.action, matchType: 'subset', source: entry.source ?? 'cache' };
      }
    }

    // Strategy 2: Jaccard similarity
    const sim = jaccard(queryTokens, entryTokens);
    if (sim > bestJaccard) { bestJaccard = sim; bestEntry = entry; }
  }

  if (bestJaccard >= JACCARD_THRESHOLD && bestEntry) {
    if (!elementUids || elementUids.has(bestEntry.uid)) {
      const adj = +(bestEntry.confidence * bestJaccard).toFixed(2);
      return { uid: bestEntry.uid, confidence: adj, action: bestEntry.action, matchType: 'fuzzy', similarity: +bestJaccard.toFixed(2), source: bestEntry.source ?? 'cache' };
    }
  }

  return null;
}

/**
 * Look up a resolution across all in-memory and disk-backed caches.
 *
 * @param {string}   url         - Current page URL
 * @param {string}   instruction - Natural language instruction
 * @param {string[]} [currentUids] - UIDs present on the current page (for validation)
 * @returns {{ uid, confidence, matchType, source } | null}
 */
export function lookupResolution(url, instruction, currentUids = null) {
  const qCanonical = canonicalize(instruction);
  const qTokens    = tokenSet(qCanonical);
  const uidSet     = currentUids ? new Set(currentUids) : null;
  const sessionPrefix = `${url}::`;

  // ── Scope A: Session cache (scoped per URL) ────────────────────────────────
  {
    const hit = _session.get(sessionPrefix + qCanonical);
    if (hit && (!uidSet || uidSet.has(hit.uid))) {
      return { ...hit, matchType: 'session-exact', source: hit.prewarmed ? 'prewarm' : 'session' };
    }
    // Fuzzy over session entries for this URL only
    let bestSim = 0, bestHit = null;
    for (const [fullKey, cached] of _session) {
      if (!fullKey.startsWith(sessionPrefix)) continue;
      if (uidSet && !uidSet.has(cached.uid)) continue;
      const cachedKey = fullKey.slice(sessionPrefix.length);
      const cTokens = tokenSet(cachedKey);
      if (isSubset(qTokens, cTokens)) {
        const adj = +(cached.confidence * 0.97).toFixed(2);
        return { uid: cached.uid, confidence: adj, action: cached.action, matchType: 'session-subset', source: 'session' };
      }
      const sim = jaccard(qTokens, cTokens);
      if (sim > bestSim) { bestSim = sim; bestHit = cached; }
    }
    if (bestSim >= JACCARD_THRESHOLD && bestHit) {
      const adj = +(bestHit.confidence * bestSim).toFixed(2);
      return { uid: bestHit.uid, confidence: adj, action: bestHit.action, matchType: 'session-fuzzy', similarity: +bestSim.toFixed(2), source: 'session' };
    }
  }

  // ── Scope B: URL disk cache ────────────────────────────────────────────────
  {
    const rec = loadUrlCache(url);
    if (rec.entries.length > 0) {
      const hit = tryMatchEntries(rec.entries, qCanonical, qTokens, uidSet);
      if (hit) {
        // Refresh TTL on hit
        const entry = rec.entries.find(e => e.uid === hit.uid);
        if (entry) { entry.timestamp = Date.now(); rec.dirty = true; }
        flushUrlCache(url);
        return { ...hit, source: `url-disk-${hit.matchType}` };
      }
    }
  }

  return null;
}

/**
 * Store a successful resolution across all applicable cache scopes.
 *
 * @param {string} url
 * @param {string} instruction
 * @param {string} uid
 * @param {number} confidence
 * @param {string} [action]
 * @param {{ prewarmed?: boolean }} [opts]
 */
export function cacheResolution(url, instruction, uid, confidence, action = 'click', opts = {}) {
  const canonical = canonicalize(instruction);
  const tokens    = [...tokenSet(canonical)];
  const now       = Date.now();
  const entry     = { canonical, tokens, uid, confidence, action, timestamp: now, source: opts.prewarmed ? 'prewarm' : 'llm' };

  // ── Scope A: Session cache ─────────────────────────────────────────────────
  _session.set(`${url}::${canonical}`, { uid, confidence, action, prewarmed: opts.prewarmed ?? false });

  // ── Scope B: URL disk cache ────────────────────────────────────────────────
  const urlRec = loadUrlCache(url);
  const existing = urlRec.entries.findIndex(e => e.canonical === canonical);
  if (existing >= 0) {
    urlRec.entries[existing] = entry; // Update + refresh TTL
  } else {
    urlRec.entries.push(entry);
    // Cap at 500 entries per URL (evict oldest)
    if (urlRec.entries.length > 500) {
      urlRec.entries.sort((a, b) => b.timestamp - a.timestamp);
      urlRec.entries = urlRec.entries.slice(0, 500);
    }
  }
  urlRec.dirty = true;
  flushUrlCache(url);
}

/**
 * Store a domain-level fingerprint for cross-URL matching.
 * Called with a fingerprint object (from pattern_library).
 */
export function cacheDomainFingerprint(url, instruction, fingerprint) {
  const host = domainFromUrl(url);
  const rec  = loadDomainCache(url);
  const canonical = canonicalize(instruction);
  const existing  = rec.entries.findIndex(e => e.canonical === canonical);
  const entry = { canonical, tokens: [...tokenSet(canonical)], fingerprint, timestamp: Date.now() };
  if (existing >= 0) { rec.entries[existing] = entry; }
  else { rec.entries.push(entry); if (rec.entries.length > 1000) rec.entries.shift(); }
  rec.dirty = true;
  flushDomainCache(url);
}

/**
 * Look up domain fingerprints for an instruction.
 * Returns an array of stored fingerprints that match.
 */
export function lookupDomainFingerprints(url, instruction) {
  const rec = loadDomainCache(url);
  if (!rec.entries.length) return [];
  const qCanonical = canonicalize(instruction);
  const qTokens    = tokenSet(qCanonical);
  const results = [];
  for (const entry of rec.entries) {
    const eTokens = new Set(entry.tokens ?? []);
    if (entry.canonical === qCanonical || isSubset(qTokens, eTokens) || jaccard(qTokens, eTokens) >= JACCARD_THRESHOLD) {
      results.push(entry.fingerprint);
    }
  }
  return results;
}

/**
 * Pre-warm the session cache with a pending entry (from spatial pre-warmer).
 * Marked with prewarmed=true so metrics can track hit rate.
 */
export function prewarmSession(url, instruction, uid, confidence) {
  const canonical = canonicalize(instruction);
  const sKey = `${url}::${canonical}`;
  // Only write if no better entry already exists
  if (!_session.has(sKey)) {
    _session.set(sKey, { uid, confidence, action: 'unknown', prewarmed: true });
  }
  // Also write to URL disk cache with prewarm flag
  cacheResolution(url, instruction, uid, confidence, 'unknown', { prewarmed: true });
}

/**
 * Invalidate URL cache (called on navigation).
 * Does NOT clear session cache — same page revisited should still get session hits.
 */
export function invalidateResolutionCache(url) {
  const rec = _urlFileCache.get(url);
  if (rec) { rec.entries = []; rec.dirty = true; flushUrlCache(url); }
}

/**
 * Flush all dirty caches to disk (call on graceful shutdown).
 */
export function flushAllCaches() {
  for (const url of _urlFileCache.keys())    flushUrlCache(url);
  for (const url of _domainFileCache.keys()) { /* flush via domain key */
    const host = url; // domain map key IS hostname
    const rec  = _domainFileCache.get(host);
    if (rec?.dirty) {
      writeJson(rec.filepath, { host, entries: rec.entries, savedAt: Date.now() });
      rec.dirty = false;
    }
  }
}

export { canonicalize as normalizeInstruction };

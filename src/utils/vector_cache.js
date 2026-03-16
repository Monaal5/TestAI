// src/utils/vector_cache.js
// Layer 4 — Vector Semantic Cache
//
// Provides semantic similarity matching using TF-IDF character-trigram vectors.
// Pure JavaScript — zero external dependencies, zero network calls.
// Embedding time: < 2ms per instruction on any modern CPU.
//
// Two sub-indexes:
//   A. Instruction index: canonicalInstruction → { vector, uid, fingerprint }
//   B. Element label index: url+uid → { vector, uid }  (per-page element labels)
//
// Lookup thresholds:
//   Instruction-to-instruction similarity ≥ 0.87 → direct UID hit
//   Instruction-to-element-label similarity ≥ 0.80 (unique winner, gap > 0.15) → direct hit
//
// Persistence: cache/vector_index.json
//   - Pruned on load: entries older than 30 days removed
//   - Capped at 10,000 entries (LRU eviction)

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { canonicalize } from './resolution_cache.js';

const __dirname    = path.dirname(fileURLToPath(import.meta.url));
const CACHE_DIR    = path.resolve(__dirname, '../../cache');
const VEC_FILE     = path.join(CACHE_DIR, 'vector_index.json');

const MAX_ENTRIES       = parseInt(process.env.VECTOR_MAX_ENTRIES    ?? '10000', 10);
const INSTR_THRESHOLD   = parseFloat(process.env.VECTOR_INSTR_SIM    ?? '0.87');
const LABEL_THRESHOLD   = parseFloat(process.env.VECTOR_LABEL_SIM    ?? '0.80');
const LABEL_GAP         = parseFloat(process.env.VECTOR_LABEL_GAP    ?? '0.15');
const PRUNE_AGE_MS      = parseInt(process.env.VECTOR_PRUNE_AGE_MS   ?? String(30 * 24 * 60 * 60 * 1000), 10);

if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });

// ── TF-IDF Character Trigram Embedder ─────────────────────────────────────────
// Represents text as a sparse Map<trigram, tf-idf-weight>.
// Cosine similarity between two such maps gives robust semantic matching.

const _idfVocab = new Map(); // trigram → document frequency count
let   _docCount  = 0;

function trigrams(text) {
  const t = ` ${text.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').trim()} `;
  const result = [];
  for (let i = 0; i < t.length - 2; i++) {
    result.push(t.slice(i, i + 3));
  }
  return result;
}

function termFreq(tgs) {
  const tf = new Map();
  for (const tg of tgs) tf.set(tg, (tf.get(tg) ?? 0) + 1);
  const max = tgs.length || 1;
  for (const [k, v] of tf) tf.set(k, v / max);
  return tf;
}

function embed(text) {
  const tgs = trigrams(canonicalize(text));
  const tf  = termFreq(tgs);
  const vec = new Map();
  for (const [tg, freq] of tf) {
    const df  = _idfVocab.get(tg) ?? 1;
    const idf = Math.log((_docCount + 1) / (df + 1)) + 1;
    vec.set(tg, freq * idf);
  }
  return vec;
}

function updateVocab(text) {
  const tgs = new Set(trigrams(canonicalize(text)));
  for (const tg of tgs) _idfVocab.set(tg, (_idfVocab.get(tg) ?? 0) + 1);
  _docCount++;
}

function cosineSim(mapA, mapB) {
  let dot = 0, normA = 0, normB = 0;
  for (const [k, a] of mapA) {
    normA += a * a;
    const b = mapB.get(k) ?? 0;
    dot += a * b;
  }
  for (const [, b] of mapB) normB += b * b;
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

// Serialize sparse map to compact array pair
function serializeVec(map) {
  return { k: [...map.keys()], v: [...map.values()] };
}
function deserializeVec(obj) {
  if (!obj?.k) return new Map();
  const m = new Map();
  for (let i = 0; i < obj.k.length; i++) m.set(obj.k[i], obj.v[i]);
  return m;
}

// ── In-memory indexes ─────────────────────────────────────────────────────────
// instrIndex: Map<canonical, { vec: Map, uid, fingerprint, url, timestamp, lastUsed }>
// labelIndex: Map<url+uid, { vec: Map, uid, timestamp }>
let _instrIndex = new Map();
let _labelIndex = new Map();
let _dirty      = false;

// ── Disk persistence ──────────────────────────────────────────────────────────

function _load() {
  try {
    const raw  = JSON.parse(fs.readFileSync(VEC_FILE, 'utf8'));
    const now  = Date.now();

    // Rebuild IDF vocab from all entries
    if (raw.instrIndex) {
      for (const [key, ent] of Object.entries(raw.instrIndex)) {
        if (now - (ent.timestamp ?? 0) > PRUNE_AGE_MS) continue; // prune old
        ent.vec = deserializeVec(ent.vec);
        _instrIndex.set(key, ent);
        updateVocab(key);
      }
    }
    if (raw.labelIndex) {
      for (const [key, ent] of Object.entries(raw.labelIndex)) {
        if (now - (ent.timestamp ?? 0) > PRUNE_AGE_MS) continue;
        ent.vec = deserializeVec(ent.vec);
        _labelIndex.set(key, ent);
      }
    }
  } catch { /* fresh start */ }
}
_load();

function _flush() {
  if (!_dirty) return;
  try {
    const instrObj = {}, labelObj = {};
    for (const [k, v] of _instrIndex) instrObj[k] = { ...v, vec: serializeVec(v.vec) };
    for (const [k, v] of _labelIndex) labelObj[k] = { ...v, vec: serializeVec(v.vec) };
    const out = { savedAt: Date.now(), instrIndex: instrObj, labelIndex: labelObj };
    fs.writeFileSync(VEC_FILE + '.tmp', JSON.stringify(out), 'utf8');
    fs.renameSync(VEC_FILE + '.tmp', VEC_FILE);
    _dirty = false;
  } catch { /* non-fatal */ }
}

function _evictIfNeeded() {
  if (_instrIndex.size <= MAX_ENTRIES) return;
  // LRU: sort by lastUsed, drop oldest
  const sorted = [..._instrIndex.entries()].sort((a, b) => (a[1].lastUsed ?? 0) - (b[1].lastUsed ?? 0));
  const toDelete = sorted.slice(0, _instrIndex.size - MAX_ENTRIES);
  for (const [k] of toDelete) _instrIndex.delete(k);
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Index a resolved instruction.
 * @param {string} instruction
 * @param {string} uid         - Resolved UID
 * @param {Object} [fingerprint] - Optional element fingerprint for cross-page use
 * @param {string} [url]
 */
export function indexInstruction(instruction, uid, fingerprint = null, url = '') {
  const canonical = canonicalize(instruction);
  updateVocab(canonical);
  const vec = embed(canonical);
  const now = Date.now();
  _instrIndex.set(canonical, { vec, uid, fingerprint, url, timestamp: now, lastUsed: now });
  _evictIfNeeded();
  _dirty = true;
  // Async flush — never block
  setImmediate(_flush);
}

/**
 * Index element labels for the current page.
 * Call once per page load after DOM extraction.
 * @param {string}   url
 * @param {Object[]} elements
 */
export function indexPageElements(url, elements) {
  const now = Date.now();
  for (const el of elements) {
    const label = [el.aria_label, el.placeholder, el.text, el.title, el.role]
      .filter(Boolean).join(' ').trim();
    if (!label || label.length < 2) continue;
    const key = `${url}::${el.uid}`;
    updateVocab(label);
    const vec = embed(label);
    _labelIndex.set(key, { vec, uid: el.uid, timestamp: now });
  }
  _dirty = true;
}

/**
 * Look up an instruction against the instruction vector index.
 * Returns { uid, similarity, fingerprint } or null.
 * @param {string}   instruction
 * @param {string[]} [currentUids] - If provided, only match against these UIDs
 */
export function lookupVectorInstruction(instruction, currentUids = null) {
  const canonical = canonicalize(instruction);
  const qVec      = embed(canonical);
  const uidSet    = currentUids ? new Set(currentUids) : null;

  let bestSim  = 0;
  let bestEntry = null;

  for (const [, entry] of _instrIndex) {
    if (uidSet && entry.uid && !uidSet.has(entry.uid)) continue;
    const sim = cosineSim(qVec, entry.vec);
    if (sim > bestSim) { bestSim = sim; bestEntry = entry; }
  }

  if (bestSim >= INSTR_THRESHOLD && bestEntry) {
    bestEntry.lastUsed = Date.now();
    _dirty = true;
    return { uid: bestEntry.uid, similarity: +bestSim.toFixed(3), fingerprint: bestEntry.fingerprint };
  }
  return null;
}

/**
 * Look up an instruction against page element label embeddings.
 * Returns { uid, similarity } or null if no unique winner.
 * @param {string} instruction
 * @param {string} url
 */
export function lookupVectorLabel(instruction, url) {
  const canonical = canonicalize(instruction);
  const qVec      = embed(canonical);

  // Only match labels indexed for this URL
  const prefix = `${url}::`;
  const candidates = [];

  for (const [key, entry] of _labelIndex) {
    if (!key.startsWith(prefix)) continue;
    const sim = cosineSim(qVec, entry.vec);
    candidates.push({ uid: entry.uid, sim });
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.sim - a.sim);

  const top = candidates[0];
  if (top.sim < LABEL_THRESHOLD) return null;

  // Unique winner check: second-best must be at least GAP below
  if (candidates.length > 1 && top.sim - candidates[1].sim < LABEL_GAP) return null;

  return { uid: top.uid, similarity: +top.sim.toFixed(3) };
}

export function flushVectorIndex() { _dirty = true; _flush(); }

export function vectorStats() {
  return { instructionEntries: _instrIndex.size, labelEntries: _labelIndex.size, docCount: _docCount };
}

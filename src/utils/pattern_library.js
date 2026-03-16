// src/utils/pattern_library.js
// Cross-URL Element Fingerprint Library
//
// Stores structural fingerprints of successfully resolved elements.
// Fingerprints are URL-agnostic — they match elements by structure, not UID.
// Confidence floor: 0.82 (down from 0.92 — catches moderately complex resolutions).
//
// Fingerprint fields:
//   tag, inputType, role, ariaWords, labelWords, textWords, parentWords,
//   positionZone (tl|tc|tr|ml|mc|mr|bl|bc|br), originConfidence
//
// Negative fingerprints: elements rejected for an instruction are stored
// to prevent the same wrong candidate being proposed cross-site.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { canonicalize } from './resolution_cache.js';

const __dirname  = path.dirname(fileURLToPath(import.meta.url));
const CACHE_DIR  = path.resolve(__dirname, '../../cache');
const PAT_FILE   = path.join(CACHE_DIR, 'patterns.json');

const CONFIDENCE_FLOOR = parseFloat(process.env.PATTERN_CONFIDENCE_FLOOR ?? '0.82');
const VIEWPORT_W = parseInt(process.env.VIEWPORT_WIDTH  ?? '1280', 10);
const VIEWPORT_H = parseInt(process.env.VIEWPORT_HEIGHT ?? '800',  10);

if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });

// ── In-memory store ───────────────────────────────────────────────────────────
// key: canonical instruction → { positive: Fingerprint, negatives: NegativeSignal[] }
let _patterns = new Map();
let _dirty    = false;

// ── Disk load ─────────────────────────────────────────────────────────────────
function _load() {
  try {
    const raw = fs.readFileSync(PAT_FILE, 'utf8');
    const data = JSON.parse(raw);
    if (data?.patterns && typeof data.patterns === 'object') {
      for (const [key, val] of Object.entries(data.patterns)) {
        _patterns.set(key, val);
      }
    }
  } catch {
    // Fresh start — no existing patterns
  }
}
_load();

function _flush() {
  if (!_dirty) return;
  try {
    const out = { savedAt: Date.now(), patterns: Object.fromEntries(_patterns) };
    fs.writeFileSync(PAT_FILE + '.tmp', JSON.stringify(out, null, 2), 'utf8');
    fs.renameSync(PAT_FILE + '.tmp', PAT_FILE);
    _dirty = false;
  } catch { /* non-fatal */ }
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function words(str) {
  if (!str) return new Set();
  return new Set(
    str.toLowerCase()
      .split(/[\s\-_,.:;()/\\]+/)
      .filter(w => w.length > 1)
  );
}

/** Classify position zone using 3×3 grid */
function positionZone(el) {
  const x = el.position_x ?? 0;
  const y = el.position_y ?? 0;
  const col = x < VIEWPORT_W * 0.33 ? 'l' : x < VIEWPORT_W * 0.67 ? 'c' : 'r';
  const row = y < VIEWPORT_H * 0.15 ? 't' : y < VIEWPORT_H * 0.85 ? 'm' : 'b';
  return `${row}${col}`; // e.g. 'tl', 'mc', 'br'
}

function buildFingerprint(el, confidence) {
  return {
    tag:           el.tag,
    inputType:     el.type     ?? null,
    role:          el.role     ?? null,
    ariaWords:     [...words(el.aria_label)],
    labelWords:    [...words(el.placeholder)],
    textWords:     [...words(el.text)],
    parentWords:   [...words(el.inside_label)],
    positionZone:  positionZone(el),
    originConf:    confidence,
  };
}

function fingerprintScore(fp, el) {
  // Hard disqualifiers
  if (fp.tag !== el.tag)                                  return 0;
  if (fp.inputType && fp.inputType !== (el.type ?? null)) return 0;

  let score = 1.0; // base: tag matches

  const ariaEl  = words(el.aria_label);
  const labelEl = words(el.placeholder);
  const textEl  = words(el.text);
  const parEl   = words(el.inside_label);

  const ariaO  = fp.ariaWords.filter(w   => ariaEl.has(w)).length;
  const labelO = fp.labelWords.filter(w  => labelEl.has(w)).length;
  const textO  = fp.textWords.filter(w   => textEl.has(w)).length;
  const parO   = fp.parentWords.filter(w => parEl.has(w)).length;

  const totalO = ariaO + labelO + textO + parO;
  const totalS = fp.ariaWords.length + fp.labelWords.length + fp.textWords.length + fp.parentWords.length;

  if (totalS > 0)   score += (totalO / totalS) * 1.5;
  if (fp.role && fp.role === el.role) score += 0.2;

  // Position zone match (same zone = small bonus)
  const zone = positionZone(el);
  if (fp.positionZone === zone)                            score += 0.15;
  else if (fp.positionZone?.[0] === zone?.[0])            score += 0.05; // same row

  return score;
}

function isNegativeMatch(negatives, el) {
  if (!negatives?.length) return false;
  for (const neg of negatives) {
    if (neg.tag !== el.tag) continue;
    if (neg.inputType && neg.inputType !== (el.type ?? null)) continue;
    const ariaEl = words(el.aria_label);
    const match  = neg.ariaWords.filter(w => ariaEl.has(w)).length;
    if (match >= 2 || (neg.ariaWords.length > 0 && match / neg.ariaWords.length > 0.7)) {
      return true; // Too similar to a known-wrong element
    }
  }
  return false;
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Store a positive fingerprint for a resolved element.
 * @param {string} instruction
 * @param {Object} element        - Resolved element object
 * @param {number} confidence     - Must be ≥ CONFIDENCE_FLOOR
 */
export function storePattern(instruction, element, confidence = 1.0) {
  if (confidence < CONFIDENCE_FLOOR) return;
  const key = canonicalize(instruction);
  if (!key || key.length < 2) return;

  const existing = _patterns.get(key);
  const fp = buildFingerprint(element, confidence);

  if (existing) {
    // Only upgrade if new confidence is higher
    if (confidence > (existing.positive?.originConf ?? 0)) {
      existing.positive = fp;
      _patterns.set(key, existing);
      _dirty = true;
    }
  } else {
    _patterns.set(key, { positive: fp, negatives: [] });
    _dirty = true;
  }
  _flush();
}

/**
 * Store negative signals — elements that were considered but rejected.
 * @param {string}   instruction
 * @param {Object[]} rejectedElements
 */
export function storeNegatives(instruction, rejectedElements) {
  if (!rejectedElements?.length) return;
  const key = canonicalize(instruction);
  if (!key) return;

  const rec = _patterns.get(key) ?? { positive: null, negatives: [] };
  for (const el of rejectedElements) {
    const neg = {
      tag:       el.tag,
      inputType: el.type     ?? null,
      ariaWords: [...words(el.aria_label)],
      textWords: [...words(el.text)],
    };
    // Avoid duplicate negatives
    const isDup = rec.negatives.some(n =>
      n.tag === neg.tag &&
      n.ariaWords.join() === neg.ariaWords.join()
    );
    if (!isDup) rec.negatives.push(neg);
  }
  // Cap at 10 negatives per instruction
  if (rec.negatives.length > 10) rec.negatives = rec.negatives.slice(-10);
  _patterns.set(key, rec);
  _dirty = true;
  _flush();
}

/**
 * Find the best element on the current page matching a stored fingerprint.
 * Returns { element, score } or null.
 */
export function lookupPattern(instruction, elements) {
  const key = canonicalize(instruction);
  const rec = _patterns.get(key);
  if (!rec?.positive) return null;

  const fp = rec.positive;
  if ((fp.originConf ?? 0) < CONFIDENCE_FLOOR) return null;

  const visible = elements.filter(e => e.visible !== false && e.enabled !== false);
  const scored  = visible
    .filter(el => !isNegativeMatch(rec.negatives, el))
    .map(el    => ({ element: el, score: fingerprintScore(fp, el) }))
    .filter(r  => r.score >= 1.5)
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0) return null;
  if (scored.length === 1) return scored[0];
  // Clear winner: gap of 0.5 or more
  if (scored[0].score - scored[1].score >= 0.5) return scored[0];
  return null;
}

export function patternCount() { return _patterns.size; }

export function flushPatterns() { _dirty = true; _flush(); }

// src/utils/spatial_prewarm.js
// Layer 3 — Nearby Spatial Pre-Warming Cache
//
// After every successful resolution, analyses the spatially-neighbouring elements
// (nearby, above, below) and pre-populates the session cache + URL disk cache
// with plausible instruction variants for those elements.
//
// Pre-warmed entries are:
//   - Generated immediately within the same tick
//   - Stored asynchronously (never adds latency to the current step)
//   - Expire from session cache after PREWARM_TTL_MS (default 60 s)
//   - Marked with prewarmed=true for metrics tracking
//
// Pattern generation:
//   input[password]  → "type password", "enter password", "fill password field", ...
//   button "Sign In" → "click sign in", "press sign in", "hit sign in button", ...

import { prewarmSession, canonicalize } from './resolution_cache.js';
import { logger } from './logger.js';

const PREWARM_TTL_MS = parseInt(process.env.PREWARM_TTL_MS ?? '60000', 10);
const PREWARM_CONF   = 0.82;

// Track prewarm expiry so stale entries aren't used
const _prewarmExpiry = new Map(); // canonical → expiresAt

/** Check if a prewarm entry is still live */
export function isPrewarmLive(canonical) {
  const exp = _prewarmExpiry.get(canonical);
  if (!exp) return false;
  return Date.now() < exp;
}

// ── Pattern generators ────────────────────────────────────────────────────────

function typePatterns(el) {
  const name = el.placeholder ?? el.aria_label ?? el.title ?? '';
  const t    = el.type ?? '';
  const patterns = [];

  if (!name && !t) return patterns;

  const label = (name || t).toLowerCase().trim();

  // Use HTML type as fallback label
  const typeLabels = {
    password: 'password', email: 'email', text: 'text', search: 'search',
    tel: 'phone', url: 'url', number: 'number', date: 'date',
  };
  const displayLabel = name || typeLabels[t] || t;
  if (!displayLabel) return patterns;

  const dl = displayLabel.toLowerCase();
  patterns.push(
    `type ${dl}`,
    `enter ${dl}`,
    `fill ${dl}`,
    `type in ${dl}`,
    `enter the ${dl}`,
    `fill in ${dl}`,
    `input ${dl}`,
    `type ${dl} field`,
    `type in the ${dl} field`,
    `write ${dl}`,
  );
  return patterns;
}

function clickPatterns(el) {
  const label = el.text ?? el.aria_label ?? el.value ?? el.title ?? '';
  if (!label) return [];
  const ll = label.toLowerCase().trim();
  if (ll.length < 2 || ll.length > 50) return [];

  return [
    `click ${ll}`,
    `press ${ll}`,
    `tap ${ll}`,
    `hit ${ll}`,
    `click the ${ll}`,
    `click ${ll} button`,
    `press the ${ll} button`,
    `submit ${ll}`,
  ];
}

function generatePatterns(el) {
  const tag  = el.tag ?? '';
  const type = el.type ?? '';
  const role = el.role ?? '';

  if (tag === 'input' || tag === 'textarea' || role === 'textbox' || role === 'searchbox') {
    return typePatterns(el);
  }
  if (tag === 'button' || tag === 'a' || type === 'submit' || type === 'button' || role === 'button' || role === 'link') {
    return clickPatterns(el);
  }
  if (tag === 'select' || role === 'combobox' || role === 'listbox') {
    const label = el.aria_label ?? el.title ?? '';
    if (label) return [`select ${label.toLowerCase()}`, `choose from ${label.toLowerCase()}`];
  }
  return [];
}

// ── Main export ───────────────────────────────────────────────────────────────

/**
 * Pre-warm the cache for neighbours of a successfully resolved element.
 * Non-blocking — schedules work via setImmediate / setTimeout so current step is unaffected.
 *
 * @param {string}   url         - Current page URL
 * @param {Object}   resolvedEl  - The element just resolved
 * @param {Object[]} allElements - Full element store for UID lookup
 */
export function prewarmNeighbours(url, resolvedEl, allElements) {
  if (!resolvedEl || !allElements?.length) return;

  // Collect neighbour UIDs
  const neighbourUids = new Set([
    ...(resolvedEl.nearby   ?? []),
    resolvedEl.above         ?? null,
    resolvedEl.below         ?? null,
    resolvedEl.left_of       ?? null,
    resolvedEl.right_of      ?? null,
  ].filter(Boolean));

  if (neighbourUids.size === 0) return;

  // Run asynchronously — never block current step
  setImmediate(() => {
    const uidMap = new Map(allElements.map(e => [e.uid, e]));
    let count = 0;

    for (const uid of neighbourUids) {
      const el = uidMap.get(uid);
      if (!el || el.visible === false || el.enabled === false) continue;

      const patterns = generatePatterns(el);
      for (const pattern of patterns) {
        try {
          const canonical = canonicalize(pattern);
          prewarmSession(url, pattern, uid, PREWARM_CONF);
          const expiresAt = Date.now() + PREWARM_TTL_MS;
          _prewarmExpiry.set(canonical, expiresAt);
          count++;
        } catch { /* non-fatal */ }
      }
    }

    if (count > 0) {
      logger.debug(`Spatial pre-warm: stored ${count} patterns for ${neighbourUids.size} neighbours`, null, 'PW');
    }
  });
}

// src/utils/metrics.js
// Session Metrics Tracker
//
// Tracks per-session resolution counts, latencies, and cache hit rates.
// All data is in-memory only — logged to console on session end.
//
// Resolution sources tracked:
//   session-cache     — Scope A session cache (in-memory)
//   url-disk-cache    — Scope B URL disk cache
//   domain-cache      — Scope C domain fingerprint cache
//   pattern-library   — Cross-URL fingerprint library
//   vector-instr      — Vector instruction index
//   vector-label      — Vector element label index
//   fp0-semantic      — FP-0 HTML semantic type
//   fp-text-match     — FP-3 exact text/button match
//   fp-single         — FP-4 single candidate
//   fp-score-gap      — FP-5 score gap
//   fp-ordinal        — FP-6 ordinal positional
//   fp-label-coverage — FP-7 label coverage
//   llm               — Azure LLM call (Stage 6)
//   prewarm           — Pre-warmed cache entry used
//   global-action     — Global action (scroll, press enter, etc.)
//   failure-cache     — Known failure — skipped LLM
//   ask-user          — Could not resolve

import { logger } from './logger.js';

const _counters = new Map();
const _latencies = new Map(); // source → []
let _totalInstructions = 0;
let _sessionStart      = Date.now();

function bump(source) {
  _counters.set(source, (_counters.get(source) ?? 0) + 1);
}

function addLatency(source, ms) {
  if (!_latencies.has(source)) _latencies.set(source, []);
  _latencies.get(source).push(ms);
}

/**
 * Record a resolved instruction.
 * @param {string} source   - One of the resolution source constants above
 * @param {number} latencyMs
 */
export function recordResolution(source, latencyMs) {
  _totalInstructions++;
  bump(source);
  addLatency(source, latencyMs);
}

/**
 * Return the current session summary as a plain object.
 */
export function getSessionSummary() {
  const summary = {
    total:      _totalInstructions,
    durationMs: Date.now() - _sessionStart,
    bySource:   {},
    avgLatency: {},
    llmCallRate: '0.0%',
    prewarmHitRate: '0.0%',
  };

  for (const [source, count] of _counters) {
    summary.bySource[source] = count;
    const lats = _latencies.get(source) ?? [];
    summary.avgLatency[source] = lats.length
      ? Math.round(lats.reduce((a, b) => a + b, 0) / lats.length)
      : 0;
  }

  const llmCount = _counters.get('llm') ?? 0;
  const prewarmCount = _counters.get('prewarm') ?? 0;
  if (_totalInstructions > 0) {
    summary.llmCallRate    = ((llmCount / _totalInstructions) * 100).toFixed(1) + '%';
    summary.prewarmHitRate = ((prewarmCount / _totalInstructions) * 100).toFixed(1) + '%';
  }

  return summary;
}

/**
 * Log the session summary to the QABY logger.
 */
export function logSessionSummary() {
  if (_totalInstructions === 0) return;
  const s = getSessionSummary();

  logger.info('═══════════════════════ SESSION METRICS ═══════════════════════', null);
  logger.info(`Total instructions : ${s.total}`, null);
  logger.info(`Session duration   : ${(s.durationMs / 1000).toFixed(1)}s`, null);
  logger.info(`LLM call rate      : ${s.llmCallRate} (${s.bySource.llm ?? 0} calls)`, null);
  logger.info(`Pre-warm hit rate  : ${s.prewarmHitRate}`, null);
  logger.info('── By resolution source ─────────────────────────────────────', null);
  for (const [src, count] of [..._counters.entries()].sort((a, b) => b[1] - a[1])) {
    const avg = s.avgLatency[src] ?? 0;
    logger.info(`  ${src.padEnd(22)} ${String(count).padStart(4)} calls  avg ${avg}ms`, null);
  }
  logger.info('═══════════════════════════════════════════════════════════════', null);
}

/**
 * Reset all counters (useful for tests or between test runs).
 */
export function resetMetrics() {
  _counters.clear();
  _latencies.clear();
  _totalInstructions = 0;
  _sessionStart = Date.now();
}

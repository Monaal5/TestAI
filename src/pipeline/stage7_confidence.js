// src/pipeline/stage7_confidence.js
// Stage 7 — Confidence Gate + Retry Logic
// Decides whether to execute, retry with expanded candidates, or ask the user.
//
// Thresholds (from spec, configurable via .env):
//   ≥ 0.90  → EXECUTE — pass to Stage 8
//   0.70–0.89 → RETRY   — re-run Stage 5 with relaxed filter, then Stage 6 again
//   < 0.70  → ASK_USER — surface CASE B / CASE C to the user

import { logger } from '../utils/logger.js';
import { filterCandidates } from './stage5_filter.js';

const THRESHOLD_EXECUTE = parseFloat(process.env.CONFIDENCE_EXECUTE ?? '0.90');
const THRESHOLD_RETRY   = parseFloat(process.env.CONFIDENCE_RETRY   ?? '0.70');

export const GATE_DECISION = Object.freeze({
  EXECUTE:  'execute',
  RETRY:    'retry',
  ASK_USER: 'ask_user',
});

/**
 * Evaluate a resolver result and return a gate decision + metadata.
 *
 * @param {Object} resolution - Output from stage6_resolver.resolveElement()
 * @param {number} attemptNumber - Which attempt this is (1 = first, 2 = retry)
 * @param {Object[]} candidates - Candidates passed to Stage 6
 * @param {Object[]} elementStore - Full DOM extracted array
 * @param {Object} sessionContext - Session memory for disambiguation
 * @param {string} instruction - Original instruction
 * @returns {Object} decision block
 */
export function evaluateConfidence(
  resolution, attemptNumber = 1, candidates = [], elementStore = [], sessionContext = null, instruction = ''
) {
  const { match, confidence, target_uid } = resolution;

  // ── CASE C: No match found ──────────────────────────────────────────────
  if (match === 'none') {
    const isRetryable = attemptNumber < 2;
    const decision = isRetryable ? GATE_DECISION.RETRY : GATE_DECISION.ASK_USER;
    const message = isRetryable
      ? `No match found — retrying with expanded candidate set`
      : `No match found after retry — asking user. Reason: ${resolution.reason}`;
    logger.stage(7, `CASE C → ${decision.toUpperCase()}: ${message}`);
    return { decision, resolution, message };
  }

  // ── CASE B: Multiple plausible matches ─────────────────────────────────
  if (match === 'multiple') {
    const topScore = Math.max(...(resolution.candidates ?? []).map(c => c.confidence ?? 0));
    const isRetryable = attemptNumber < 2 && topScore >= THRESHOLD_RETRY;
    const decision = isRetryable ? GATE_DECISION.RETRY : GATE_DECISION.ASK_USER;
    const message = isRetryable
      ? `Ambiguous result (top confidence ${topScore.toFixed(2)}) — retrying with expanded candidates`
      : `Ambiguous — ${resolution.disambiguation_hint}`;
    logger.stage(7, `CASE B → ${decision.toUpperCase()}: ${message}`);
    return { decision, resolution, message };
  }

  // ── CASE A: Single match — apply threshold ──────────────────────────────
  if (confidence >= THRESHOLD_EXECUTE) {
    logger.stage(7, `CASE A → EXECUTE: ${target_uid} @ confidence ${confidence.toFixed(2)} (≥${THRESHOLD_EXECUTE})`);
    return {
      decision: GATE_DECISION.EXECUTE,
      resolution,
      message: `High confidence match: ${target_uid} (${(confidence * 100).toFixed(0)}%)`,
    };
  }

  if (confidence < THRESHOLD_RETRY || attemptNumber >= 2) {
    const thresholdLog = attemptNumber >= 2 ? `<${THRESHOLD_EXECUTE} on retry` : `<${THRESHOLD_RETRY}`;
    logger.stage(7, `CASE A → ASK_USER: ${target_uid} @ confidence ${confidence.toFixed(2)} (${thresholdLog})`);
    return {
      decision: GATE_DECISION.ASK_USER,
      resolution,
      message: `Low confidence (${(confidence * 100).toFixed(0)}%) — cannot safely execute. Reason: ${resolution.reason}`,
    };
  }

  // IMPROVEMENT 7 — Smarter Retry Diagnostic
  return runRetryDiagnostics(resolution, candidates, elementStore, sessionContext, instruction);
}

// IMPROVEMENT 7: Smarter Retry Diagnostic specific functions
function checkContainerDisambiguation(topCandidates, sessionContext) {
  if (!sessionContext || !sessionContext.lastContainerLabel) return null;
  const [c1, c2] = topCandidates;
  if (!c1 || !c2) return null;
  if (c1.inside_label !== c2.inside_label) {
    if (c1.inside_label === sessionContext.lastContainerLabel) return c1;
    if (c2.inside_label === sessionContext.lastContainerLabel) return c2;
  }
  return null;
}

function checkIdenticalDuplicates(topCandidates) {
  const [c1, c2] = topCandidates;
  if (!c1 || !c2) return null;
  if (c1.tag === c2.tag && c1.text === c2.text && c1.aria_label === c2.aria_label) {
    return [c1.uid, c2.uid];
  }
  return null;
}

function checkIconButtonLabelInjection(topCandidate, allElements) {
  if (!topCandidate.text && !topCandidate.aria_label && !topCandidate.placeholder) {
    if (topCandidate.nearby && topCandidate.nearby.length > 0) {
      for (const nearbyUid of topCandidate.nearby) {
        const nEl = allElements.find(e => e.uid === nearbyUid);
        if (nEl && (nEl.text || nEl.aria_label)) {
          return nEl.text || nEl.aria_label;
        }
      }
    }
  }
  return null;
}

function runRetryDiagnostics(resolution, candidates, elementStore, sessionContext, instruction) {
  const topCandidates = (resolution.candidates || [])
    .sort((a,b) => b.confidence - a.confidence)
    .map(c => elementStore.find(e => e.uid === c.uid))
    .filter(Boolean);

  if (topCandidates.length === 0 && candidates.length > 0) {
    topCandidates.push(candidates[0]); // fallback if LLM omitted array
  }

  // CHECK 1 — Container disambiguation using session memory
  const disambiguated = checkContainerDisambiguation(topCandidates, sessionContext);
  if (disambiguated) {
    logger.stage(7, "Retry resolved by session container memory");
    return {
      decision: GATE_DECISION.EXECUTE,
      resolution: { ...resolution, confidence: 0.85, target_uid: disambiguated.uid },
      message: `Resolved via session memory: ${disambiguated.uid} (85%)`
    };
  }

  // CHECK 2 — Identical label duplicate detection
  const duplicates = checkIdenticalDuplicates(topCandidates);
  if (duplicates) {
    logger.stage(7, "Retry short-circuited: identical duplicates detected");
    return {
      decision: GATE_DECISION.ASK_USER,
      resolution: { ...resolution, target_uid: null, match: 'multiple', disambiguation_hint: "Multiple identical elements found. Please specify which section or position you mean." },
      message: "Multiple identical elements found. Please specify which section or position you mean."
    };
  }

  // CHECK 3 — Icon-only button label injection
  if (topCandidates.length > 0) {
    const injectedLabel = checkIconButtonLabelInjection(topCandidates[0], elementStore);
    if (injectedLabel) {
      topCandidates[0].aria_label = injectedLabel;
      logger.stage(7, `Icon button label injected from nearby element: [${injectedLabel}]`);
      
      const enrichedCandidates = filterCandidates(elementStore, instruction, 1, sessionContext);
      if (enrichedCandidates.length > 0) {
         return {
           decision: GATE_DECISION.EXECUTE,
           resolution: { ...resolution, confidence: 0.85, target_uid: enrichedCandidates[0].uid },
           message: `Resolved via label injection: ${enrichedCandidates[0].uid} (85%)`
         };
      }
    }
  }

  // CHECK 4 — Default LLM retry (only if model was "close but uncertain")
  // If confidence < 0.50, the model had no idea — expanding candidates won't help.
  // Only retry if confidence was in the 0.50–0.84 band (FIX 4)
  if (resolution.confidence < 0.50) {
    logger.stage(7, `Low confidence ${resolution.confidence.toFixed(2)} < 0.50 — skipping retry, asking user directly`);
    return {
      decision: GATE_DECISION.ASK_USER,
      resolution,
      message: `Confidence too low (${(resolution.confidence * 100).toFixed(0)}%) to retry safely. Please rephrase or be more specific.`,
    };
  }

  logger.stage(7, 'Retry escalated to LLM with expanded candidates');
  return {
    decision: GATE_DECISION.RETRY,
    resolution,
    message: `Moderate confidence ${resolution.confidence.toFixed(2)} — retrying with expanded candidates`,
  };
}

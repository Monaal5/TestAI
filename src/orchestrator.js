// src/orchestrator.js
// Main Pipeline Coordinator — Caching-First Architecture
//
// Resolution priority order (LLM is LAST RESORT):
//   L0. Global action fast-path (scroll, press enter, etc.)
//   L1. Failure cache — skip Azure for known unresolvable instructions
//   L0B. FP-0 HTML semantic type (deterministic, no math)
//   L1A. Session cache (exact → Jaccard → subset)
//   L1B. URL disk cache (exact → Jaccard → subset)
//   L2A. Cross-URL pattern library fingerprint match
//   L2B. Domain cache fingerprint match
//   L3.  Spatial pre-warm hits (already in session cache — covered by L1A)
//   L4A. Vector instruction index (cosine ≥ 0.87)
//   L4B. Vector element label index (cosine ≥ 0.80, unique winner)
//   L5.  DOM snapshot reuse via MutationObserver structural count
//   L6.  Stage 5 heuristic fast-paths (FP-1..FP-7 score math)
//   L7.  LLM call (Stage 6) → propagate result to ALL cache layers
//
// After every LLM resolution, the result is stored in:
//   session cache, URL disk cache, domain disk cache,
//   pattern library, vector instruction index, vector element labels

import 'dotenv/config';
import { loadPage, navigatePage, getActivePage, closeBrowser } from './pipeline/stage1_browser.js';
export { getActivePage };
import { extractDom }             from './pipeline/stage2_dom_extractor.js';
import { buildSpatialGraph }      from './pipeline/stage3_graph_builder.js';
import { buildHierarchyTree, buildCandidateTree } from './pipeline/stage4_tree_builder.js';
import { filterCandidates }       from './pipeline/stage5_filter.js';
import { resolveElement }         from './pipeline/stage6_resolver.js';
import { planInstructionSteps }   from './pipeline/step_planner.js';
import { evaluateConfidence, GATE_DECISION } from './pipeline/stage7_confidence.js';
import { validateBeforeExecution } from './pipeline/stage8_validator.js';
import { executeAction }          from './pipeline/stage9_executor.js';
import {
  startMutationObserver,
  stopMutationObserver,
  structuralMutationCount,
  resetStructuralCount,
} from './background/mutation_observer.js';
import { logger } from './utils/logger.js';
import {
  cacheResolution,
  lookupResolution,
  invalidateResolutionCache,
  cacheFailure,
  isKnownFailure,
  cacheDomainFingerprint,
  lookupDomainFingerprints,
  flushAllCaches,
} from './utils/resolution_cache.js';
import { storePattern, lookupPattern, storeNegatives } from './utils/pattern_library.js';
import { prewarmNeighbours } from './utils/spatial_prewarm.js';
import {
  indexInstruction,
  indexPageElements,
  lookupVectorInstruction,
  lookupVectorLabel,
  flushVectorIndex,
} from './utils/vector_cache.js';
import { recordResolution, logSessionSummary, resetMetrics } from './utils/metrics.js';

// ── Constants ──────────────────────────────────────────────────────────────────
// FP-5: New reduced thresholds (top ≥ 0.50, gap ≥ 0.30)
const FP5_TOP_FLOOR = parseFloat(process.env.FP5_TOP_FLOOR ?? '0.50');
const FP5_GAP       = parseFloat(process.env.FP5_GAP       ?? '0.30');

const ORDINAL_MAP = { first:0, second:1, third:2, fourth:3, last:-1, top:0, bottom:-1 };

// ── Session context (spatial memory) ──────────────────────────────────────────
const sessionContext = {
  lastContainerUID:   null,
  lastContainerLabel: null,
  lastPositionY:      null,
  lastActionType:     null,
  lastInteractedUID:  null,
};

// ── Shared element store (MutationObserver patches this in-place) ──────────────
const elementStore = { elements: [] };

// ── DOM snapshot (Layer 5) ─────────────────────────────────────────────────────
// Invalidated ONLY when structuralMutationCount() > 0 or explicit navigation
let _domSnapshot    = null; // { elements, tree, url }
let _domSnapshotUrl = null;

function clearDOMSnapshot(url) {
  if (!url || _domSnapshotUrl === url) {
    _domSnapshot    = null;
    _domSnapshotUrl = null;
  }
}

export function clearDOMCache(url) { clearDOMSnapshot(url); }

// ── Propagate LLM resolution to ALL cache layers ───────────────────────────────
function propagateToAllCaches(url, instruction, resolvedEl, resolution, action, allCandidates) {
  const uid  = resolution.target_uid;
  const conf = resolution.confidence;

  // L1: Session + URL disk cache
  cacheResolution(url, instruction, uid, conf, action);

  // L2A: Pattern library fingerprint
  storePattern(instruction, resolvedEl, conf);

  // L2B: Domain cache fingerprint (via the same fingerprint object)
  cacheDomainFingerprint(url, instruction, {
    tag:        resolvedEl.tag,
    inputType:  resolvedEl.type   ?? null,
    role:       resolvedEl.role   ?? null,
    ariaWords:  (resolvedEl.aria_label ?? '').toLowerCase().split(/\s+/).filter(w => w.length > 1),
    labelWords: (resolvedEl.placeholder ?? '').toLowerCase().split(/\s+/).filter(w => w.length > 1),
    textWords:  (resolvedEl.text ?? '').toLowerCase().split(/\s+/).filter(w => w.length > 1),
  });

  // L4A: Vector instruction index
  indexInstruction(instruction, uid, { tag: resolvedEl.tag, inputType: resolvedEl.type }, url);

  // Negative fingerprints for rejected candidates
  if (resolution.rejected_uids?.length && allCandidates?.length) {
    const rejected = allCandidates.filter(c => resolution.rejected_uids.includes(c.uid));
    if (rejected.length) storeNegatives(instruction, rejected);
  }
}

// ── Semantic type fast-path (FP-0) ─────────────────────────────────────────────
const SEMANTIC_TYPES = [
  { keywords: ['verification code','otp','one-time','passcode','6-digit','6 digit'], isOtp: true },
  { keywords: ['password','passcode','pass ','secret',' pin '],              htmlType: 'password' },
  { keywords: ['email','e-mail'],                                             htmlType: 'email'    },
  { keywords: ['search'],                                                     htmlType: 'search', role: 'searchbox' },
  { keywords: ['phone','mobile','telephone'],                                 htmlType: 'tel'      },
  { keywords: ['url ','website','web address'],                               htmlType: 'url'      },
  { keywords: ['date','birthday','birth date','dob','date of birth'],         htmlType: 'date'     },
  { keywords: ['number','quantity','qty','amount','count'],                   htmlType: 'number'   },
  { keywords: ['username','user name','login id','login name'],               htmlType: 'text', ariaHints: ['username','user','login'] },
  { keywords: ['message','comment','description','bio','note','feedback','review'], tag: 'textarea' },
];

function inferIntendedAction(instrLower) {
  const trimmed = instrLower.trim();
  const first = trimmed.split(/\s+/)[0];
  if (first === 'add' && (/\d{3,}|@|["']/.test(trimmed) || /\b(phone|mobile|email|password|otp|code|pin|name|age|city|username)\b/.test(trimmed))) {
    return 'type';
  }
  if (/^(type|tupe|tyep|typ|types|enter|write|wrtie|fill|fil|input|put|paste|insert)\b/.test(trimmed)) return 'type';
  if (/^(select|choose|pick)\s+.+\s+from\b/.test(trimmed)) return 'select';
  return 'click';
}

function isElementCompatibleWithAction(el, intendedAction) {
  if (!el || !el.visible || !el.enabled) return false;
  if (intendedAction === 'type') {
    return el.tag === 'input' || el.tag === 'textarea' || el.role === 'textbox' || el.role === 'searchbox';
  }
  if (intendedAction === 'click') {
    // Do not let cache map a click command onto a text/tel/email/password/number input
    if (el.tag === 'textarea') return false;
    if (el.tag === 'input' && !['submit','button','checkbox','radio','reset'].includes(el.type ?? '')) return false;
    return true;
  }
  return true;
}

function trySemanticType(elements, instrLower) {
  const intendedAction = inferIntendedAction(instrLower);
  // Never match a click action (e.g. "click send code") to an <input> via FP-0!
  if (intendedAction === 'click' && /^(click|press|tap|hit|submit)\b/.test(instrLower.trim())) {
    return null;
  }

  // Direct numeric OTP fast-path: e.g. "type 123456" when an OTP/numeric input is visible
  if (intendedAction === 'type' && /\b\d{4,8}\b/.test(instrLower)) {
    const otpInputs = elements.filter(e =>
      e.visible && e.enabled && e.tag === 'input' &&
      (e.autocomplete === 'one-time-code' || e.inputmode === 'numeric' || e.maxLength === 6 ||
       /verification|otp|code/i.test(e.aria_label ?? '') || /otp|code/i.test(e.placeholder ?? ''))
    );
    if (otpInputs.length === 1) return { el: otpInputs[0], reason: 'Semantic type (otp)' };
  }

  for (const { keywords, htmlType, role, tag, ariaHints, isOtp } of SEMANTIC_TYPES) {
    if (!keywords.some(k => instrLower.includes(k))) continue;
    let matching;
    if (isOtp) {
      matching = elements.filter(e =>
        e.visible && e.enabled && e.tag === 'input' &&
        (e.autocomplete === 'one-time-code' || e.inputmode === 'numeric' ||
         /verification|otp|code/i.test(e.aria_label ?? '') || /otp|code/i.test(e.placeholder ?? ''))
      );
    } else if (tag) {
      matching = elements.filter(e => e.visible && e.enabled && e.tag === tag);
    } else if (ariaHints) {
      matching = elements.filter(e =>
        e.visible && e.enabled && e.type === htmlType &&
        ariaHints.some(h => (e.aria_label ?? '').toLowerCase().includes(h) || (e.placeholder ?? '').toLowerCase().includes(h))
      );
    } else {
      matching = elements.filter(e =>
        e.visible && e.enabled && (e.type === htmlType || (role && e.role === role))
      );
    }
    if (matching.length === 1) return { el: matching[0], reason: `Semantic type (${isOtp ? 'otp' : (tag ?? htmlType)})` };
  }
  return null;
}

// ── Domain fingerprint match ───────────────────────────────────────────────────
function tryDomainFingerprint(url, instruction, elements) {
  const fingerprints = lookupDomainFingerprints(url, instruction);
  if (!fingerprints.length) return null;

  for (const fp of fingerprints) {
    const visible = elements.filter(e => e.visible && e.enabled);
    const scored  = visible.map(el => {
      if (fp.tag && fp.tag !== el.tag) return null;
      if (fp.inputType && fp.inputType !== (el.type ?? null)) return null;
      // Word overlap scoring
      const ariaWords  = (el.aria_label ?? '').toLowerCase().split(/\s+/).filter(w => w.length > 1);
      const labelWords = (el.placeholder ?? '').toLowerCase().split(/\s+/).filter(w => w.length > 1);
      const textWords  = (el.text ?? '').toLowerCase().split(/\s+/).filter(w => w.length > 1);
      const ariaO  = fp.ariaWords?.filter(w  => ariaWords.includes(w)).length  ?? 0;
      const labelO = fp.labelWords?.filter(w => labelWords.includes(w)).length ?? 0;
      const textO  = fp.textWords?.filter(w  => textWords.includes(w)).length  ?? 0;
      const total  = ariaO + labelO + textO;
      const stored = (fp.ariaWords?.length ?? 0) + (fp.labelWords?.length ?? 0) + (fp.textWords?.length ?? 0);
      const score  = stored > 0 ? 1 + (total / stored) * 1.5 : 1;
      if (score < 1.5) return null;
      return { el, score };
    }).filter(Boolean).sort((a, b) => b.score - a.score);

    if (scored.length === 1) return scored[0].el;
    if (scored.length >= 2 && scored[0].score - scored[1].score >= 0.5) return scored[0].el;
  }
  return null;
}

// ── Global action handler ──────────────────────────────────────────────────────
async function handleGlobalAction(page, instruction, execute) {
  const lower      = instruction.toLowerCase().trim();
  const currentURL = page.url();

  if (/go\s*back|navigate\s*back|previous\s*page/i.test(lower)) {
    if (execute) await page.goBack();
    clearDOMSnapshot(currentURL);
    return { action: 'goBack', skippedPipeline: true };
  }
  if (/go\s*forward|next\s*page/i.test(lower)) {
    if (execute) await page.goForward();
    clearDOMSnapshot(currentURL);
    return { action: 'goForward', skippedPipeline: true };
  }
  if (/refresh|reload|f5/i.test(lower)) {
    if (execute) await page.reload({ waitUntil: 'networkidle' });
    clearDOMSnapshot(currentURL);
    return { action: 'reload', skippedPipeline: true };
  }
  if (/scroll\s*to\s*top|back\s*to\s*top/i.test(lower)) {
    if (execute) await page.evaluate(() => window.scrollTo(0, 0));
    return { action: 'scrollTop', skippedPipeline: true };
  }
  if (/scroll\s*to\s*bottom|scroll\s*down\s*all\s*the\s*way/i.test(lower)) {
    if (execute) await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    return { action: 'scrollBottom', skippedPipeline: true };
  }
  if (/scroll\s*down/i.test(lower)) {
    if (execute) await page.evaluate(() => window.scrollBy(0, 500));
    return { action: 'scrollDown', skippedPipeline: true };
  }
  if (/scroll\s*up/i.test(lower)) {
    if (execute) await page.evaluate(() => window.scrollBy(0, -500));
    return { action: 'scrollUp', skippedPipeline: true };
  }
  if (/^(hit|press|type)\s+(enter|return)$/i.test(lower) || /press\s*enter|hit\s*enter/i.test(lower)) {
    if (execute) await page.keyboard.press('Enter');
    clearDOMSnapshot(currentURL);
    return { action: 'pressEnter', skippedPipeline: true };
  }
  if (/press\s*escape|hit\s*escape|press\s*esc/i.test(lower)) {
    if (execute) await page.keyboard.press('Escape');
    return { action: 'pressEscape', skippedPipeline: true };
  }
  if (/press\s*tab/i.test(lower)) {
    if (execute) await page.keyboard.press('Tab');
    return { action: 'pressTab', skippedPipeline: true };
  }
  if (/press\s*space/i.test(lower)) {
    if (execute) await page.keyboard.press('Space');
    return { action: 'pressSpace', skippedPipeline: true };
  }
  const waitMatch = lower.match(/wait\s+(\d+)\s*(second|sec|ms|millisecond)?/i);
  if (waitMatch) {
    let ms = parseInt(waitMatch[1], 10);
    if (!((waitMatch[2] ?? '').startsWith('m'))) ms *= 1000;
    if (ms > 10000) ms = 10000;
    if (execute) await page.waitForTimeout(ms);
    return { action: 'wait', duration: ms, skippedPipeline: true };
  }
  if (/take\s*screenshot|capture\s*screen/i.test(lower)) {
    if (execute) {
      const fs = await import('fs');
      const buf = await page.screenshot({ fullPage: false });
      const fname = 'screenshot_' + Date.now() + '.png';
      fs.writeFileSync(fname, buf);
      return { action: 'screenshot', file: fname, skippedPipeline: true };
    }
    return { action: 'screenshot', skippedPipeline: true };
  }
  if (/^(scroll|page)\s+(down|up|above|below|top|bottom)$/i.test(lower)) {
    if (execute) {
      if (lower.includes('top'))    await page.evaluate(() => window.scrollTo(0, 0));
      else if (lower.includes('bottom')) await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      else {
        const dir = lower.includes('up') || lower.includes('above') ? -600 : 600;
        await page.mouse.wheel(0, dir);
        await page.waitForTimeout(300);
      }
    }
    return { action: 'scroll', value: lower };
  }
  return null;
}

// ── DOM snapshot management (Layer 5) ─────────────────────────────────────────
async function ensureDomSnapshot(page) {
  const url = page.url();

  // Reuse snapshot if structural mutation count is zero
  if (_domSnapshot && _domSnapshot.url === url && structuralMutationCount() === 0) {
    logger.debug('DOM snapshot reused (no structural mutations)', null, 2);
    elementStore.elements = _domSnapshot.elements;
    return _domSnapshot.tree;
  }

  // Fresh extraction
  const rawElements = await extractDom(page);
  elementStore.elements = rawElements;

  await startMutationObserver(page, elementStore).catch(err => {
    logger.warn(`MutationObserver setup failed: ${err.message}`, null, 'BG');
  });

  const [, treeText] = await Promise.all([
    Promise.resolve(buildSpatialGraph(elementStore.elements)),
    Promise.resolve(buildHierarchyTree(elementStore.elements)),
  ]);

  // Store snapshot + reset mutation counter
  _domSnapshot    = { elements: elementStore.elements, tree: treeText, url };
  _domSnapshotUrl = url;
  resetStructuralCount();

  // Index element labels for vector cache (async, non-blocking)
  setImmediate(() => indexPageElements(url, elementStore.elements));

  return treeText;
}

// ── Core resolution — tries every layer before calling LLM ────────────────────
async function resolveInstruction(page, instruction, treeText) {
  const pageUrl    = page.url();
  const instrLower = instruction.toLowerCase();
  const intendedAction = inferIntendedAction(instrLower);
  const elements   = elementStore.elements;
  const currentUids = elements.filter(e => e.visible && e.enabled).map(e => e.uid);

  let resolution = null;
  let gateResult = null;

  // ── L1: Failure cache ─────────────────────────────────────────────────────
  if (isKnownFailure(instruction, pageUrl)) {
    logger.stage(6, '⚡ Failure cache — instruction previously failed, skipping LLM');
    return { resolution: null, gateResult: null, source: 'failure-cache', candidates: [] };
  }

  // ── FP-0: HTML semantic type (deterministic) ──────────────────────────────
  const semHit = trySemanticType(elements, instrLower);
  if (semHit) {
    const el = semHit.el;
    logger.stage(6, `⚡ FP-0 Semantic-type → ${el.uid} — Stage 6 skipped`);
    resolution  = { match: 'single', target_uid: el.uid, confidence: 0.96, reason: semHit.reason };
    gateResult  = evaluateConfidence(resolution, 1, [el], elements, sessionContext, instruction);
    if (gateResult.decision !== GATE_DECISION.ASK_USER) {
      return { resolution, gateResult, source: 'fp0-semantic', candidates: [el] };
    }
  }

  // ── L1A/L1B: Resolution cache (session + URL disk) ───────────────────────
  if (!resolution) {
    const cacheHit = lookupResolution(pageUrl, instruction, currentUids);
    if (cacheHit) {
      const resolvedEl = elements.find(e => e.uid === cacheHit.uid);
      if (resolvedEl && isElementCompatibleWithAction(resolvedEl, intendedAction)) {
        const src = cacheHit.source ?? 'cache';
        logger.stage(6, `⚡ Cache [${src}] → ${cacheHit.uid} @ conf ${cacheHit.confidence}`);
        resolution = { match: 'single', target_uid: cacheHit.uid, confidence: cacheHit.confidence, reason: `Cache hit (${src})` };
        gateResult = evaluateConfidence(resolution, 1, [resolvedEl], elements, sessionContext, instruction);
        if (gateResult.decision !== GATE_DECISION.ASK_USER) {
          const isPrewarm = src.includes('prewarm');
          return { resolution, gateResult, source: isPrewarm ? 'prewarm' : (src.includes('url-disk') ? 'url-disk-cache' : 'session-cache'), candidates: [resolvedEl] };
        }
        resolution = null;
      }
    }
  }

  // ── L2A: Cross-URL pattern library ───────────────────────────────────────
  if (!resolution) {
    const patMatch = lookupPattern(instruction, elements);
    if (patMatch && isElementCompatibleWithAction(patMatch.element, intendedAction)) {
      logger.stage(6, `⚡ Pattern-library → ${patMatch.element.uid} (score=${patMatch.score.toFixed(2)})`);
      resolution = { match: 'single', target_uid: patMatch.element.uid, confidence: Math.min(0.92, 0.80 + patMatch.score * 0.04), reason: `Pattern (score=${patMatch.score.toFixed(2)})` };
      gateResult = evaluateConfidence(resolution, 1, [patMatch.element], elements, sessionContext, instruction);
      if (gateResult.decision !== GATE_DECISION.ASK_USER) {
        return { resolution, gateResult, source: 'pattern-library', candidates: [patMatch.element] };
      }
      resolution = null;
    }
  }

  // ── L2B: Domain cache fingerprint ────────────────────────────────────────
  if (!resolution) {
    const domEl = tryDomainFingerprint(pageUrl, instruction, elements);
    if (domEl && isElementCompatibleWithAction(domEl, intendedAction)) {
      logger.stage(6, `⚡ Domain-fingerprint → ${domEl.uid}`);
      resolution = { match: 'single', target_uid: domEl.uid, confidence: 0.85, reason: 'Domain fingerprint match' };
      gateResult = evaluateConfidence(resolution, 1, [domEl], elements, sessionContext, instruction);
      if (gateResult.decision !== GATE_DECISION.ASK_USER) {
        return { resolution, gateResult, source: 'domain-cache', candidates: [domEl] };
      }
      resolution = null;
    }
  }

  // ── L4A: Vector instruction index ────────────────────────────────────────
  if (!resolution) {
    const vecHit = lookupVectorInstruction(instruction, currentUids);
    if (vecHit) {
      const el = elements.find(e => e.uid === vecHit.uid);
      if (el && isElementCompatibleWithAction(el, intendedAction)) {
        logger.stage(6, `⚡ Vector-instruction → ${vecHit.uid} (sim=${vecHit.similarity})`);
        resolution = { match: 'single', target_uid: vecHit.uid, confidence: +Math.min(0.91, 0.78 + vecHit.similarity * 0.15).toFixed(2), reason: `Vector instruction match (sim=${vecHit.similarity})` };
        gateResult = evaluateConfidence(resolution, 1, [el], elements, sessionContext, instruction);
        if (gateResult.decision !== GATE_DECISION.ASK_USER) {
          return { resolution, gateResult, source: 'vector-instr', candidates: [el] };
        }
        resolution = null;
      }
    }
  }

  // ── L4B: Vector element label index ──────────────────────────────────────
  if (!resolution) {
    const vecLabel = lookupVectorLabel(instruction, pageUrl);
    if (vecLabel) {
      const el = elements.find(e => e.uid === vecLabel.uid);
      if (el && isElementCompatibleWithAction(el, intendedAction)) {
        logger.stage(6, `⚡ Vector-label → ${vecLabel.uid} (sim=${vecLabel.similarity})`);
        resolution = { match: 'single', target_uid: vecLabel.uid, confidence: +Math.min(0.87, 0.72 + vecLabel.similarity * 0.18).toFixed(2), reason: `Vector label match (sim=${vecLabel.similarity})` };
        gateResult = evaluateConfidence(resolution, 1, [el], elements, sessionContext, instruction);
        if (gateResult.decision !== GATE_DECISION.ASK_USER) {
          return { resolution, gateResult, source: 'vector-label', candidates: [el] };
        }
        resolution = null;
      }
    }
  }

  // ── Stage 5 + heuristic fast-paths (FP-1..FP-7) ──────────────────────────
  let candidates = filterCandidates(elements, instruction, 1, sessionContext);

  // FP-3: Exact text/button match
  if (!resolution) {
    const txtMatch = instrLower.match(/^(?:click|press|tap|hit)\s+(?:the\s+)?["']?(.+?)["']?\s*(?:button|btn|link|tab)?\s*$/i);
    if (txtMatch) {
      const target = txtMatch[1].toLowerCase().trim();
      if (target.length >= 2 && target.length <= 35) {
        const textMatches = elements.filter(e =>
          e.visible && e.enabled &&
          (e.tag === 'button' || e.tag === 'a' || e.role === 'button' || e.type === 'submit') &&
          ((e.text ?? '').toLowerCase() === target || (e.aria_label ?? '').toLowerCase() === target ||
           (e.value ?? '').toLowerCase() === target || (e.text ?? '').toLowerCase().trim().startsWith(target))
        );
        if (textMatches.length === 1) {
          const el = textMatches[0];
          logger.stage(6, `⚡ FP-3 Text-match ["${target}"] → ${el.uid}`);
          resolution = { match: 'single', target_uid: el.uid, confidence: 0.95, reason: `Text match ("${target}")` };
          gateResult = evaluateConfidence(resolution, 1, [el], elements, sessionContext, instruction);
          if (gateResult.decision !== GATE_DECISION.ASK_USER) {
            return { resolution, gateResult, source: 'fp-text-match', candidates: [el] };
          }
        }
      }
    }
  }

  // FP-4: Single candidate
  if (!resolution && candidates.length === 1) {
    const solo = candidates[0];
    logger.stage(6, `⚡ FP-4 Single-candidate → ${solo.uid}`);
    resolution = { match: 'single', target_uid: solo.uid, confidence: Math.min(0.88, 0.75 + (solo._score ?? 0.5) * 0.1), reason: 'Single candidate' };
    gateResult = evaluateConfidence(resolution, 1, candidates, elements, sessionContext, instruction);
    if (gateResult.decision !== GATE_DECISION.ASK_USER) {
      return { resolution, gateResult, source: 'fp-single', candidates };
    }
  }

  // FP-5: Score gap (new thresholds: top ≥ 0.50, gap ≥ 0.30)
  if (!resolution && candidates.length >= 2) {
    const topScore = candidates[0]._score ?? 0;
    const gap      = topScore - (candidates[1]._score ?? 0);
    if (topScore >= FP5_TOP_FLOOR && gap >= FP5_GAP) {
      const top = candidates[0];
      logger.stage(6, `⚡ FP-5 Score-gap → ${top.uid} (top=${topScore.toFixed(2)}, gap=${gap.toFixed(2)})`);
      resolution = { match: 'single', target_uid: top.uid, confidence: Math.min(0.90, 0.80 + gap * 0.05), reason: `Score-gap (Δ=${gap.toFixed(2)})` };
      gateResult = evaluateConfidence(resolution, 1, candidates, elements, sessionContext, instruction);
      if (gateResult.decision !== GATE_DECISION.ASK_USER) {
        return { resolution, gateResult, source: 'fp-score-gap', candidates };
      }
    }
  }

  // FP-6: Ordinal/positional
  if (!resolution) {
    const ordEntry = Object.entries(ORDINAL_MAP).find(([w]) => instrLower.includes(w));
    if (ordEntry) {
      const [ordWord, ordIndex] = ordEntry;
      const typeKeywords = { button:'button', link:'a', input:'input', field:'input', tab:'tab', option:'option' };
      const typeEntry = Object.entries(typeKeywords).find(([k]) => instrLower.includes(k));
      const tagFilter = typeEntry?.[1];
      let pool = candidates.filter(e => e.visible && e.enabled);
      if (tagFilter) pool = pool.filter(e => e.tag === tagFilter || e.role === tagFilter);
      if (pool.length === 0) pool = candidates;
      const sorted = [...pool].sort((a, b) => a.position_y - b.position_y);
      const picked = ordIndex === -1 ? sorted[sorted.length - 1] : sorted[ordIndex];
      if (picked && sorted.length >= (ordIndex === -1 ? 1 : ordIndex + 1)) {
        logger.stage(6, `⚡ FP-6 Ordinal ["${ordWord}"] → ${picked.uid}`);
        resolution = { match: 'single', target_uid: picked.uid, confidence: 0.87, reason: `Ordinal ("${ordWord}")` };
        gateResult = evaluateConfidence(resolution, 1, candidates, elements, sessionContext, instruction);
        if (gateResult.decision !== GATE_DECISION.ASK_USER) {
          return { resolution, gateResult, source: 'fp-ordinal', candidates };
        }
      }
    }
  }

  // FP-7: Label coverage
  if (!resolution && candidates.length >= 1) {
    const top = candidates[0];
    const label = [top.aria_label, top.placeholder, top.text, top.title, top.alt, top.value].filter(Boolean).join(' ').toLowerCase();
    if (label.length > 0) {
      const stopVerbs = new Set(['type','click','press','tap','enter','fill','the','in','on','at','a','an','to','into','by','with','and','or']);
      const instrWords = instrLower.split(/\s+/).filter(w => !stopVerbs.has(w) && w.length > 2);
      const matched    = instrWords.filter(w => label.includes(w));
      const coverage   = instrWords.length > 0 ? matched.length / instrWords.length : 0;
      if (coverage >= 0.50 && (top._score ?? 0) >= 0.40) {
        logger.stage(6, `⚡ FP-7 Label-coverage=${(coverage*100).toFixed(0)}% → ${top.uid}`);
        resolution = { match: 'single', target_uid: top.uid, confidence: Math.min(0.90, 0.75 + coverage * 0.15), reason: `Label coverage (${(coverage*100).toFixed(0)}%)` };
        gateResult = evaluateConfidence(resolution, 1, candidates, elements, sessionContext, instruction);
        if (gateResult.decision !== GATE_DECISION.ASK_USER) {
          return { resolution, gateResult, source: 'fp-label-coverage', candidates };
        }
      }
    }
  }

  // ── LLM fallback (last resort) ────────────────────────────────────────────
  let attempt = 0;
  resolution  = null;
  gateResult  = null;

  while (attempt < 2) {
    attempt++;
    if (attempt > 1) candidates = filterCandidates(elements, instruction, attempt, sessionContext);
    if (candidates.length === 0) {
      resolution = { match: 'none', reason: 'No candidates', confidence: 0.0, rejected_uids: [] };
      gateResult = evaluateConfidence(resolution, attempt, candidates, elements, sessionContext, instruction);
      break;
    }
    const candidateTree = buildCandidateTree(elements, candidates);
    resolution  = await resolveElement(instruction, candidates, candidateTree, elements);
    gateResult  = evaluateConfidence(resolution, attempt, candidates, elements, sessionContext, instruction);
    if (gateResult.decision !== GATE_DECISION.RETRY) break;
    logger.stage(7, `Retry ${attempt}/2 → expanding candidates...`);
  }

  return { resolution, gateResult, source: 'llm', candidates };
}

// ─────────────────────────────────────────────────────────────────────────────
// runAtomicStep — executes a single normalized atomic instruction
// ─────────────────────────────────────────────────────────────────────────────
async function runAtomicStep(instruction, options = {}) {
  const { execute = true } = options;
  const startTime = Date.now();
  logger.info('───────────────────────────────────────────────────────', null);
  logger.info(`Step: "${instruction}"`, null);

  // Support inline URL navigation ("go to https://...", "open https://...") even before a page is open
  const navMatch = instruction.trim().match(/^(?:go\s+to|navigate\s+to|open|visit)\s+(https?:\/\/\S+|[a-z0-9.-]+\.[a-z]{2,}\S*)$/i);
  if (navMatch) {
    let targetUrl = navMatch[1].trim();
    if (!/^https?:\/\//i.test(targetUrl)) targetUrl = 'https://' + targetUrl;
    try {
      if (execute) {
        await openUrl(targetUrl, { headless: process.env.HEADLESS !== 'false' });
      }
      const elapsed = Date.now() - startTime;
      recordResolution('global-action', elapsed);
      return {
        outcome: execute ? 'success' : 'dry_run',
        resolution: { match: 'single', target_uid: 'browser_url', confidence: 1.0, reason: `Navigated to ${targetUrl}` },
        execution: { success: true, action: 'navigate', value: targetUrl },
        elapsed,
      };
    } catch (err) {
      return { outcome: 'error', message: `Navigation failed: ${err.message}`, elapsed: Date.now() - startTime };
    }
  }

  const page = getActivePage();
  if (!page) {
    return {
      outcome: 'error',
      message: 'No browser page open. Enter a URL in the top bar or start with "open https://...".',
      elapsed: Date.now() - startTime,
    };
  }

  try {
    // Global actions bypass all caching
    const globalAction = await handleGlobalAction(page, instruction, execute);
    if (globalAction) {
      const elapsed = Date.now() - startTime;
      logger.info(`Step done (GLOBAL ACTION) in ${elapsed}ms`, null);
      recordResolution('global-action', elapsed);
      return {
        outcome: execute ? 'success' : 'dry_run',
        resolution: { match: 'global', target_uid: 'window', confidence: 1.0, reason: `Global action (${globalAction.action})` },
        execution: globalAction,
        elapsed,
      };
    }

    // Layer 5: Ensure DOM snapshot (reuse if no structural mutations)
    let treeText = await ensureDomSnapshot(page);
    let pageUrl  = page.url();

    // Try all cache layers + fast-paths + LLM
    let { resolution, gateResult, source, candidates } = await resolveInstruction(page, instruction, treeText);

    // Failure cache hit
    if (source === 'failure-cache') {
      const elapsed = Date.now() - startTime;
      recordResolution('failure-cache', elapsed);
      return { outcome: 'ask_user', message: 'Previously failed on this page — please rephrase.', candidates: [], elapsed };
    }

    // Ask user / unresolvable
    if (!gateResult || gateResult.decision === GATE_DECISION.ASK_USER) {
      cacheFailure(instruction, pageUrl);
      const elapsed = Date.now() - startTime;
      recordResolution('ask-user', elapsed);
      return { outcome: 'ask_user', resolution, message: gateResult?.message ?? 'Could not resolve element', candidates, elapsed };
    }

    let resolvedUid = resolution.target_uid;
    let resolvedEl  = elementStore.elements.find(e => e.uid === resolvedUid);
    let validation  = resolvedEl ? await validateBeforeExecution(page, resolvedEl) : { valid: false, reason: `Resolved UID ${resolvedUid} missing from DOM` };

    // Self-heal once if DOM snapshot or cache was stale (e.g. SPA transition just completed)
    if (!validation.valid) {
      logger.warn(`Stale DOM/cache detected (${validation.reason}) — refreshing DOM snapshot and retrying once...`, null, 8);
      clearDOMSnapshot(pageUrl);
      clearDOMSnapshot(page.url());
      invalidateResolutionCache(pageUrl);
      await page.waitForTimeout(300).catch(() => null);

      treeText = await ensureDomSnapshot(page);
      pageUrl  = page.url();
      ({ resolution, gateResult, source, candidates } = await resolveInstruction(page, instruction, treeText));

      if (!gateResult || gateResult.decision === GATE_DECISION.ASK_USER || !resolution?.target_uid) {
        return { outcome: 'ask_user', resolution, message: gateResult?.message ?? validation.reason, candidates, elapsed: Date.now() - startTime };
      }
      resolvedUid = resolution.target_uid;
      resolvedEl  = elementStore.elements.find(e => e.uid === resolvedUid);
      if (!resolvedEl) {
        return { outcome: 'error', message: `Resolved UID ${resolvedUid} missing from refreshed DOM`, elapsed: Date.now() - startTime };
      }
      validation = await validateBeforeExecution(page, resolvedEl);
      if (!validation.valid) {
        return { outcome: 'validation_failed', resolution, message: validation.reason, elapsed: Date.now() - startTime };
      }
    }

    if (!execute) {
      return { outcome: 'dry_run', resolution, message: `Would execute on ${resolvedUid}`, elapsed: Date.now() - startTime };
    }

    const execResult = await executeAction(page, resolvedEl, instruction);
    const elapsed    = Date.now() - startTime;

    if (execResult.success) {
      sessionContext.lastContainerUID   = resolvedEl.inside       || null;
      sessionContext.lastContainerLabel = resolvedEl.inside_label || null;
      sessionContext.lastPositionY      = resolvedEl.position_y   || null;
      sessionContext.lastActionType     = execResult.action       || null;
      sessionContext.lastInteractedUID  = resolvedUid;

      if (source === 'llm') {
        propagateToAllCaches(pageUrl, instruction, resolvedEl, resolution, execResult.action, candidates);
      } else {
        cacheResolution(pageUrl, instruction, resolvedUid, resolution.confidence, execResult.action);
        indexInstruction(instruction, resolvedUid, { tag: resolvedEl.tag, inputType: resolvedEl.type }, pageUrl);
        storePattern(instruction, resolvedEl, resolution.confidence);
      }

      prewarmNeighbours(pageUrl, resolvedEl, elementStore.elements);

      if (execResult.action === 'click') {
        await new Promise(r => setTimeout(r, 250));
        const newUrl = page.url();
        const likelyNavigates =
          newUrl !== pageUrl ||
          (resolvedEl.tag === 'a' && resolvedEl.href) ||
          resolvedEl.type === 'submit' ||
          /\b(login|log in|sign in|signup|register|submit|checkout|next|continue|proceed|get started|send code|verify)\b/i.test(instruction);
        if (likelyNavigates) {
          clearDOMSnapshot(pageUrl);
          clearDOMSnapshot(newUrl);
          if (newUrl !== pageUrl) invalidateResolutionCache(pageUrl);
        } else if (structuralMutationCount() > 0) {
          clearDOMSnapshot(pageUrl);
        }
      } else if (execResult.action === 'type') {
        // Typing can enable previously disabled submit buttons (e.g. Send code / Verify) — refresh snapshot state!
        clearDOMSnapshot(pageUrl);
      }
    }

    recordResolution(source, elapsed);
    logger.info(`Step done (${execResult.success ? 'SUCCESS' : 'FAILED'}) in ${elapsed}ms [${source}]`, null);
    return {
      outcome: execResult.success ? 'success' : 'error',
      resolution,
      execution: execResult,
      message: execResult.success ? undefined : (execResult.error ?? 'Execution failed'),
      elapsed,
      source,
    };

  } catch (err) {
    logger.error(`Step error: ${err.message}`, null);
    return { outcome: 'error', message: err.message, elapsed: Date.now() - startTime };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// runBatch — decomposes layman/multi-command input and executes ALL steps,
//            collecting per-step results and errors without aborting mid-flow
// ─────────────────────────────────────────────────────────────────────────────
export async function runBatch(rawInstruction, options = {}) {
  const {
    execute = true,
    stopOnError = false,
    onPlan = null,
    onStepStart = null,
    onStepDone = null,
  } = options;

  const batchStart = Date.now();
  const { steps, source: plannerSource } = await planInstructionSteps(rawInstruction);

  if (steps.length === 0) {
    return { steps: [], plannerSource, results: [], passedCount: 0, failedCount: 0, elapsed: 0 };
  }

  if (onPlan) await onPlan({ steps, plannerSource });

  const results = [];
  let passedCount = 0;
  let failedCount = 0;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (onStepStart) await onStepStart({ index: i, total: steps.length, step });

    const result = await runAtomicStep(step, { execute });
    results.push({ step, result });

    if (result.outcome === 'success' || result.outcome === 'dry_run') {
      passedCount++;
    } else {
      failedCount++;
    }

    if (onStepDone) await onStepDone({ index: i, total: steps.length, step, result });

    if (stopOnError && result.outcome !== 'success' && result.outcome !== 'dry_run') {
      break;
    }

    const page = getActivePage();
    if (execute && page && i < steps.length - 1) {
      await page.waitForTimeout(350).catch(() => null);
    }
  }

  return {
    steps,
    plannerSource,
    results,
    passedCount,
    failedCount,
    elapsed: Date.now() - batchStart,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// runStep — backwards-compatible API (runs single or multi-command batch)
// ─────────────────────────────────────────────────────────────────────────────
export async function runStep(instruction, options = {}) {
  const { execute = true, stopOnError = false } = options;
  const batch = await runBatch(instruction, { execute, stopOnError });

  if (batch.results.length === 0) {
    return { outcome: 'error', message: 'Empty instruction', elapsed: 0 };
  }
  if (batch.results.length === 1) {
    return batch.results[0].result;
  }

  const last = batch.results[batch.results.length - 1].result;
  const stepSummaries = batch.results.map(({ step, result }, idx) =>
    `[${idx + 1}] ${step} → ${result.outcome}`
  );
  const errors = batch.results
    .map(({ step, result }, idx) =>
      (result.outcome !== 'success' && result.outcome !== 'dry_run')
        ? `Step ${idx + 1} ("${step}"): ${result.message ?? result.outcome}`
        : null
    )
    .filter(Boolean);

  return {
    outcome: batch.failedCount === 0 ? (execute ? 'success' : 'dry_run') : (batch.passedCount > 0 ? 'partial' : last.outcome),
    resolution: {
      match: 'single',
      target_uid: last.resolution?.target_uid ?? 'batch',
      confidence: last.resolution?.confidence ?? 0.95,
      reason: `${batch.passedCount}/${batch.steps.length} passed: ${stepSummaries.join(' | ')}`,
    },
    execution: last.execution,
    message: errors.length > 0 ? errors.join(' ; ') : undefined,
    batch,
    elapsed: batch.elapsed,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// runPipeline — single-URL one-shot API
// ─────────────────────────────────────────────────────────────────────────────
export async function runPipeline(url, instruction, options = {}) {
  const { headless = true, execute = true, keepBrowser = false } = options;
  const startTime = Date.now();
  logger.info('═══════════════════════════════════════════════════════', null);
  logger.info(`Pipeline START: "${instruction}"  URL: ${url}`, null);

  let page;
  try {
    page = await loadPage(url, { headless });
    return await runStep(instruction, { execute });
  } finally {
    if (!keepBrowser) {
      if (page) await stopMutationObserver(page);
      flushAllCaches();
      flushVectorIndex();
      logSessionSummary();
      await closeBrowser();
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// openUrl — navigate to a new URL in the shared session
// ─────────────────────────────────────────────────────────────────────────────
export async function openUrl(url, options = {}) {
  clearDOMSnapshot(url);
  await navigatePage(url, options);
  const page = getActivePage();
  await startMutationObserver(page, elementStore).catch(() => null);
}

// ─────────────────────────────────────────────────────────────────────────────
// shutdown — flush all caches and log metrics
// ─────────────────────────────────────────────────────────────────────────────
export async function shutdown() {
  flushAllCaches();
  flushVectorIndex();
  logSessionSummary();
  const page = getActivePage();
  if (page) await stopMutationObserver(page).catch(() => null);
  await closeBrowser();
}

export { closeBrowser, resetMetrics };

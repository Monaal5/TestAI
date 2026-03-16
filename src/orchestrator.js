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

function trySemanticType(elements, instrLower) {
  for (const { keywords, htmlType, role, tag, ariaHints } of SEMANTIC_TYPES) {
    if (!keywords.some(k => instrLower.includes(k))) continue;
    let matching;
    if (tag) {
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
    if (matching.length === 1) return { el: matching[0], reason: `Semantic type (${tag ?? htmlType})` };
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
  const elements   = elementStore.elements;
  const currentUids = elements.map(e => e.uid);

  let resolution = null;
  let gateResult = null;

  // ── L1: Failure cache ─────────────────────────────────────────────────────
  if (isKnownFailure(instruction)) {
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
      if (resolvedEl) {
        const src = cacheHit.source ?? 'cache';
        logger.stage(6, `⚡ Cache [${src}] → ${cacheHit.uid} @ conf ${cacheHit.confidence}`);
        resolution = { match: 'single', target_uid: cacheHit.uid, confidence: cacheHit.confidence, reason: `Cache hit (${src})` };
        gateResult = evaluateConfidence(resolution, 1, [resolvedEl], elements, sessionContext, instruction);
        if (gateResult.decision !== GATE_DECISION.ASK_USER) {
          const isPrewarm = src.includes('prewarm');
          return { resolution, gateResult, source: isPrewarm ? 'prewarm' : (src.includes('url-disk') ? 'url-disk-cache' : 'session-cache'), candidates: [resolvedEl] };
        }
      }
    }
  }

  // ── L2A: Cross-URL pattern library ───────────────────────────────────────
  if (!resolution) {
    const patMatch = lookupPattern(instruction, elements);
    if (patMatch) {
      logger.stage(6, `⚡ Pattern-library → ${patMatch.element.uid} (score=${patMatch.score.toFixed(2)})`);
      resolution = { match: 'single', target_uid: patMatch.element.uid, confidence: Math.min(0.92, 0.80 + patMatch.score * 0.04), reason: `Pattern (score=${patMatch.score.toFixed(2)})` };
      gateResult = evaluateConfidence(resolution, 1, [patMatch.element], elements, sessionContext, instruction);
      if (gateResult.decision !== GATE_DECISION.ASK_USER) {
        return { resolution, gateResult, source: 'pattern-library', candidates: [patMatch.element] };
      }
    }
  }

  // ── L2B: Domain cache fingerprint ────────────────────────────────────────
  if (!resolution) {
    const domEl = tryDomainFingerprint(pageUrl, instruction, elements);
    if (domEl) {
      logger.stage(6, `⚡ Domain-fingerprint → ${domEl.uid}`);
      resolution = { match: 'single', target_uid: domEl.uid, confidence: 0.85, reason: 'Domain fingerprint match' };
      gateResult = evaluateConfidence(resolution, 1, [domEl], elements, sessionContext, instruction);
      if (gateResult.decision !== GATE_DECISION.ASK_USER) {
        return { resolution, gateResult, source: 'domain-cache', candidates: [domEl] };
      }
    }
  }

  // ── L4A: Vector instruction index ────────────────────────────────────────
  if (!resolution) {
    const vecHit = lookupVectorInstruction(instruction, currentUids);
    if (vecHit) {
      const el = elements.find(e => e.uid === vecHit.uid);
      if (el) {
        logger.stage(6, `⚡ Vector-instruction → ${vecHit.uid} (sim=${vecHit.similarity})`);
        resolution = { match: 'single', target_uid: vecHit.uid, confidence: +Math.min(0.91, 0.78 + vecHit.similarity * 0.15).toFixed(2), reason: `Vector instruction match (sim=${vecHit.similarity})` };
        gateResult = evaluateConfidence(resolution, 1, [el], elements, sessionContext, instruction);
        if (gateResult.decision !== GATE_DECISION.ASK_USER) {
          return { resolution, gateResult, source: 'vector-instr', candidates: [el] };
        }
      }
    }
  }

  // ── L4B: Vector element label index ──────────────────────────────────────
  if (!resolution) {
    const vecLabel = lookupVectorLabel(instruction, pageUrl);
    if (vecLabel) {
      const el = elements.find(e => e.uid === vecLabel.uid);
      if (el) {
        logger.stage(6, `⚡ Vector-label → ${vecLabel.uid} (sim=${vecLabel.similarity})`);
        resolution = { match: 'single', target_uid: vecLabel.uid, confidence: +Math.min(0.87, 0.72 + vecLabel.similarity * 0.18).toFixed(2), reason: `Vector label match (sim=${vecLabel.similarity})` };
        gateResult = evaluateConfidence(resolution, 1, [el], elements, sessionContext, instruction);
        if (gateResult.decision !== GATE_DECISION.ASK_USER) {
          return { resolution, gateResult, source: 'vector-label', candidates: [el] };
        }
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
// runStep — primary multi-step API (uses shared browser session)
// ─────────────────────────────────────────────────────────────────────────────
export async function runStep(instruction, options = {}) {
  const { execute = true } = options;
  const page = getActivePage();
  if (!page) throw new Error('No browser page open. Call openUrl() first.');

  const startTime = Date.now();
  logger.info('───────────────────────────────────────────────────────', null);
  logger.info(`Step: "${instruction}"`, null);

  try {
    // Global actions bypass all caching
    const globalAction = await handleGlobalAction(page, instruction, execute);
    if (globalAction) {
      const elapsed = Date.now() - startTime;
      logger.info(`Step done (GLOBAL ACTION) in ${elapsed}ms`, null);
      recordResolution('global-action', elapsed);
      return { outcome: 'success', resolution: { match: 'global', confidence: 1 }, execution: globalAction, elapsed };
    }

    // Layer 5: Ensure DOM snapshot (reuse if no structural mutations)
    const treeText = await ensureDomSnapshot(page);
    const pageUrl  = page.url();

    // Try all cache layers + fast-paths + LLM
    const { resolution, gateResult, source, candidates } = await resolveInstruction(page, instruction, treeText);

    // Failure cache hit
    if (source === 'failure-cache') {
      const elapsed = Date.now() - startTime;
      recordResolution('failure-cache', elapsed);
      return { outcome: 'ask_user', message: 'Previously failed — please rephrase.', candidates: [], elapsed };
    }

    // Ask user
    if (!gateResult || gateResult.decision === GATE_DECISION.ASK_USER) {
      cacheFailure(instruction);
      const elapsed = Date.now() - startTime;
      recordResolution('ask-user', elapsed);
      return { outcome: 'ask_user', resolution, message: gateResult?.message ?? 'Could not resolve', candidates, elapsed };
    }

    const resolvedUid = resolution.target_uid;
    const resolvedEl  = elementStore.elements.find(e => e.uid === resolvedUid);
    if (!resolvedEl) {
      return { outcome: 'error', message: `Resolved UID ${resolvedUid} missing from DOM`, elapsed: Date.now() - startTime };
    }

    const validation = await validateBeforeExecution(page, resolvedEl);
    if (!validation.valid) {
      return { outcome: 'validation_failed', resolution, message: validation.reason, elapsed: Date.now() - startTime };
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

      // Store to all caches (LLM results get full propagation; fast-paths get partial)
      if (source === 'llm') {
        propagateToAllCaches(pageUrl, instruction, resolvedEl, resolution, execResult.action, candidates);
      } else {
        // Even fast-path results: ensure session + URL disk are populated for next visit
        cacheResolution(pageUrl, instruction, resolvedUid, resolution.confidence, execResult.action);
        // Index into vector cache for future semantic matching
        indexInstruction(instruction, resolvedUid, { tag: resolvedEl.tag, inputType: resolvedEl.type }, pageUrl);
        // Grow pattern library if confidence qualifies
        storePattern(instruction, resolvedEl, resolution.confidence);
      }

      // Layer 3: Spatial pre-warming (non-blocking)
      prewarmNeighbours(pageUrl, resolvedEl, elementStore.elements);

      // Layer 5: DOM invalidation after click
      if (execResult.action === 'click') {
        const likelyNavigates =
          (resolvedEl.tag === 'a' && resolvedEl.href) ||
          resolvedEl.type === 'submit' ||
          /\b(login|log in|sign in|signup|register|submit|checkout|next|continue|proceed)\b/i.test(instruction);
        if (likelyNavigates) {
          clearDOMSnapshot(pageUrl);
          invalidateResolutionCache(pageUrl);
        } else {
          // Wait briefly for MutationObserver to detect structural changes
          await new Promise(r => setTimeout(r, 250));
          if (structuralMutationCount() > 0) {
            clearDOMSnapshot(pageUrl);
          }
          // else: keep snapshot — DOM didn't change structurally
        }
      }
      // Type actions: NEVER clear DOM snapshot
    }

    recordResolution(source, elapsed);
    logger.info(`Step done (${execResult.success ? 'SUCCESS' : 'FAILED'}) in ${elapsed}ms [${source}]`, null);
    return { outcome: execResult.success ? 'success' : 'error', resolution, execution: execResult, elapsed, source };

  } catch (err) {
    logger.error(`Step error: ${err.message}`, null);
    return { outcome: 'error', message: err.message, elapsed: Date.now() - startTime };
  }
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

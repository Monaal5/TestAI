// src/background/mutation_observer.js
// Background Service — MutationObserver DOM Watcher
//
// Watches for DOM changes and signals the orchestrator when the snapshot is stale.
//
// Key behaviour (Layer 5 — DOM snapshot freeze):
//   - Tracks STRUCTURAL mutations separately from attribute-only mutations
//   - Structural = additions/removals of interactive elements (input, button, a, select, textarea)
//   - Attribute-only changes (class, style, aria-*) do NOT count as structural
//   - Exposes structuralMutationCount so orchestrator can decide whether to re-extract
//   - resetStructuralCount() must be called whenever a fresh DOM snapshot is taken

import { logger } from '../utils/logger.js';
import { patchGraph } from '../pipeline/stage3_graph_builder.js';
import { getUid } from '../utils/uid_generator.js';

const INTERACTIVE_TAGS = new Set(['input','button','a','select','textarea','form','label','summary','datalist']);

let _pollingInterval      = null;
let _isRunning            = false;
let _structuralCount      = 0;   // count of structural DOM mutations since last reset
let _attributeCount       = 0;   // attribute-only mutation count (informational)

/** Number of structural mutations detected since last reset */
export function structuralMutationCount() { return _structuralCount; }

/** Reset the structural mutation counter — call after taking a fresh DOM snapshot */
export function resetStructuralCount()    { _structuralCount = 0; _attributeCount = 0; }

/**
 * Start the background MutationObserver service.
 * @param {import('playwright').Page} page
 * @param {Object}                    elementStore
 * @param {Object}                    [options]
 * @param {number}                    [options.debounceMs=200]
 */
export async function startMutationObserver(page, elementStore, options = {}) {
  if (_isRunning) {
    logger.debug('MutationObserver already running — skipping start', null, 'BG');
    return;
  }
  _isRunning        = true;
  _structuralCount  = 0;
  _attributeCount   = 0;

  const debounceMs = options.debounceMs ?? 200;
  logger.info('MutationObserver background service starting', null, 'BG');

  // Expose callback: called by browser when DOM mutations fire
  await page.exposeFunction('__qaby_onMutation', async (payload) => {
    if (!payload) return;

    const { structural = [], attributes = [], added = [], removed = [] } = payload;

    // Update counters
    if (structural.length > 0 || added.length > 0 || removed.length > 0) {
      _structuralCount += structural.length + added.length + removed.length;
      logger.debug(`Structural mutations: +${structural.length + added.length + removed.length} (total=${_structuralCount})`, null, 'BG');
    }
    if (attributes.length > 0) {
      _attributeCount += attributes.length;
    }

    // Patch spatial graph for changed UIDs (best-effort)
    const allKeys = [...structural, ...attributes];
    if (allKeys.length > 0) {
      const changedUids = allKeys.map(key => getUid(key)).filter(Boolean);
      if (changedUids.length > 0) {
        patchGraph(elementStore.elements, changedUids);
      }
    }
  }).catch(() => { /* already exposed — safe to ignore */ });

  // Inject the MutationObserver into the browser page
  await page.evaluate((debounce) => {
    const INTERACTIVE = new Set(['INPUT','BUTTON','A','SELECT','TEXTAREA','FORM','LABEL','SUMMARY','DATALIST']);

    let timer = null;
    const pendingStructural  = new Set();
    const pendingAttributes  = new Set();
    const pendingAdded       = new Set();
    const pendingRemoved     = new Set();

    function stableKey(el) {
      const rect = el.getBoundingClientRect?.() ?? { left: 0, top: 0 };
      const text = (el.textContent ?? '').trim().slice(0, 20);
      return `${el.tagName?.toLowerCase()}_${Math.round(rect.left)}_${Math.round(rect.top)}_${text}`;
    }

    const observer = new MutationObserver((mutations) => {
      for (const mut of mutations) {
        if (mut.type === 'childList') {
          for (const node of mut.addedNodes) {
            if (node.nodeType !== 1) continue;
            if (INTERACTIVE.has(node.tagName)) {
              pendingAdded.add(stableKey(node));
            }
            // Check subtree for interactive elements
            node.querySelectorAll?.([...INTERACTIVE].join(','))
              .forEach(el => pendingAdded.add(stableKey(el)));
          }
          for (const node of mut.removedNodes) {
            if (node.nodeType !== 1) continue;
            if (INTERACTIVE.has(node.tagName)) pendingRemoved.add(stableKey(node));
          }
        } else if (mut.type === 'attributes') {
          // Attribute-only — NOT structural
          if (mut.target?.nodeType === 1) {
            pendingAttributes.add(stableKey(mut.target));
          }
        }
      }

      clearTimeout(timer);
      timer = setTimeout(() => {
        const payload = {
          structural:  [...pendingStructural],
          attributes:  [...pendingAttributes],
          added:       [...pendingAdded],
          removed:     [...pendingRemoved],
        };
        pendingStructural.clear();
        pendingAttributes.clear();
        pendingAdded.clear();
        pendingRemoved.clear();
        window.__qaby_onMutation(payload);
      }, debounce);
    });

    observer.observe(document.body, {
      childList:       true,
      subtree:         true,
      attributes:      true,
      attributeFilter: ['aria-hidden', 'aria-disabled', 'disabled', 'class', 'style', 'hidden'],
    });

    window.__qaby_observer = observer;
  }, debounceMs);

  logger.info('MutationObserver active — watching for DOM changes', null, 'BG');
}

/**
 * Stop the MutationObserver.
 * @param {import('playwright').Page} page
 */
export async function stopMutationObserver(page) {
  if (!_isRunning) return;
  _isRunning = false;

  try {
    await page.evaluate(() => {
      window.__qaby_observer?.disconnect();
      delete window.__qaby_observer;
    });
    logger.info('MutationObserver stopped', null, 'BG');
  } catch { /* page may be closed */ }

  if (_pollingInterval) { clearInterval(_pollingInterval); _pollingInterval = null; }
}

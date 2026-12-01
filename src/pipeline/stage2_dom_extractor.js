// src/pipeline/stage2_dom_extractor.js
// Stage 2 — DOM extraction with bounding boxes and full metadata
// Runs inside the page context via Playwright's page.evaluate()

import { logger } from '../utils/logger.js';
import { generateUID, resetUIDRegistry, getAllUids } from '../utils/uid_generator.js';

// These tags are structurally non-interactive and always excluded
const EXCLUDED_TAGS = new Set([
  'script', 'style', 'meta', 'head', 'html', 'body',
  'noscript', 'br', 'hr', 'link', 'title', 'base',
]);

// Tags that can be interactive
const INTERACTIVE_TAGS = new Set([
  'a', 'button', 'input', 'textarea', 'select', 'details',
  'summary', 'label', 'form', 'nav', 'dialog', 'li',
]);

// Tags that act as containers / semantic sections
const CONTAINER_TAGS = new Set([
  'form', 'nav', 'section', 'article', 'aside', 'header',
  'footer', 'main', 'dialog', 'ul', 'ol', 'fieldset', 'details',
]);

/**
 * Extract all meaningful DOM elements from the current page.
 * Returns an array of raw element objects with full metadata.
 *
 * @param {import('playwright').Page} page
 * @returns {Promise<Object[]>} Raw element array
 */
export async function extractDom(page) {
  logger.stage(2, 'Extracting DOM elements...');

  // IMPROVEMENT 1: Hash-Based Stable UIDs
  resetUIDRegistry();

  // Run extraction entirely inside the browser context
  const rawElements = await page.evaluate(() => {
    /**
     * Get the best human-readable label for an element
     */
    function getBestLabel(el) {
      return (
        el.getAttribute('aria-label')?.trim() ||
        el.getAttribute('aria-labelledby')
          ? (() => {
              const id = el.getAttribute('aria-labelledby');
              return id ? document.getElementById(id)?.textContent?.trim() : null;
            })()
          : null ||
        el.getAttribute('placeholder')?.trim() ||
        el.textContent?.trim().substring(0, 80) ||
        el.getAttribute('title')?.trim() ||
        el.getAttribute('alt')?.trim() ||
        null
      );
    }

    /**
     * Get the nearest meaningful container with a label
     */
    function getNearestContainer(el) {
      const CONTAINER_SELECTORS = [
        'form', 'nav', 'section', 'article', 'aside',
        'header', 'footer', 'main', 'dialog', '[role="dialog"]',
        '[role="navigation"]', '[role="main"]', '[role="complementary"]',
        'ul', 'ol', 'fieldset', 'details', '[role="tabpanel"]',
        '[role="group"]', '[role="region"]',
      ];
      let node = el.parentElement;
      while (node && node !== document.body) {
        const tagName = node.tagName.toLowerCase();
        const role = node.getAttribute('role');
        const isContainer = CONTAINER_SELECTORS.some(s => {
          if (s.startsWith('[')) {
            const attr = s.slice(1, -1).split('=');
            return node.getAttribute(attr[0]) === attr[1]?.replace(/"/g, '');
          }
          return tagName === s;
        });
        if (isContainer) {
          const label =
            node.getAttribute('aria-label')?.trim() ||
            node.getAttribute('aria-labelledby')
              ? (() => {
                  const id = node.getAttribute('aria-labelledby');
                  return id ? document.getElementById(id)?.textContent?.trim() : null;
                })()
              : null ||
            node.getAttribute('name')?.trim() ||
            node.id?.trim() ||
            node.querySelector('h1,h2,h3,h4,h5,legend')?.textContent?.trim() ||
            tagName;
          return { tag: tagName, label: label?.substring(0, 60) || tagName };
        }
        node = node.parentElement;
      }
      return null;
    }

    /**
     * Check if element is visible in the viewport
     */
    function isVisible(el) {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) return false;
      return true;
    }

    /**
     * Check if element is enabled
     */
    function isEnabled(el) {
      if (el.disabled) return false;
      if (el.getAttribute('aria-disabled') === 'true') return false;
      return true;
    }

    /**
     * Check if element is clickable (nothing covering it)
     */
    function getClickableInfo(el) {
      const rect = el.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const topEl = document.elementFromPoint(cx, cy);
      if (!topEl || topEl === el || el.contains(topEl)) {
        return { clickable: true, covered_by: null };
      }
      return { clickable: false, covered_by: topEl.tagName.toLowerCase() };
    }

    // ── Main extraction loop ──────────────────────────────────────────────
    const QUERY = [
      'button', 'a[href]', 'input:not([type=hidden])', 'textarea',
      'select', '[role=button]', '[role=link]', '[role=textbox]',
      '[role=checkbox]', '[role=radio]', '[role=combobox]', '[role=listbox]',
      '[role=tab]', '[role=menuitem]', '[role=switch]', '[role=option]',
      '[role=searchbox]', '[role=spinbutton]', '[role=slider]',
      '[contenteditable=true]', 'summary', 'label',
    ].join(', ');

    const elements = Array.from(document.querySelectorAll(QUERY));
    const results = [];

    for (const el of elements) {
      const tag  = el.tagName.toLowerCase();
      const rect = el.getBoundingClientRect();

      // Skip elements with no visual presence
      if (!isVisible(el)) {
        results.push({ _stableKey: el.dataset.__uid || Math.random().toString(36), visible: false, tag, _rect: null });
        continue;
      }

      const container = getNearestContainer(el);
      const { clickable, covered_by } = getClickableInfo(el);

      // Inherit aria-label or nearby field label for unlabeled inputs (e.g. OTP / React Native Web)
      let inferredAria = el.getAttribute('aria-label')?.trim() || null;
      if (!inferredAria && (tag === 'input' || tag === 'textarea')) {
        let p = el.parentElement;
        for (let hop = 0; hop < 3 && p && p !== document.body; hop++, p = p.parentElement) {
          const pAria = p.getAttribute('aria-label')?.trim();
          if (pAria) { inferredAria = pAria; break; }
          const prev = p.previousElementSibling;
          if (prev && !prev.querySelector('input, textarea, select, button')) {
            const lbl = (prev.innerText || prev.textContent || '').trim();
            if (lbl && lbl.length >= 2 && lbl.length <= 45) { inferredAria = lbl; break; }
          }
        }
      }

      const obj = {
        _stableKey:       `${tag}_${Math.round(rect.left)}_${Math.round(rect.top)}_${(inferredAria || el.placeholder || el.textContent || '').trim().substring(0, 20)}`,
        tag,
        type:             el.getAttribute('type') || el.type || null,
        inputmode:        el.getAttribute('inputmode') || null,
        autocomplete:     el.getAttribute('autocomplete') || null,
        maxLength:        el.maxLength > 0 && el.maxLength < 500 ? el.maxLength : null,
        role:             el.getAttribute('role') || null,
        aria_label:       inferredAria,
        aria_description: el.getAttribute('aria-describedby')
                            ? document.getElementById(el.getAttribute('aria-describedby'))?.textContent?.trim() || null
                            : null,
        text:             el.textContent?.trim().substring(0, 120) || null,
        placeholder:      typeof el.placeholder === 'string' ? el.placeholder.trim() : null,
        title:            typeof el.title === 'string' ? el.title.trim() : null,
        value:            typeof el.value === 'string' ? el.value.trim() : null,
        alt:              typeof el.alt === 'string' ? el.alt.trim() : null,

        visible:          true,
        enabled:          isEnabled(el),
        clickable,
        covered_by,

        aria_expanded:    el.getAttribute('aria-expanded'),
        aria_checked:     el.getAttribute('aria-checked'),
        aria_selected:    el.getAttribute('aria-selected'),

        depth:            0, // computed after
        inside:           null, // computed after (needs UIDs)
        inside_label:     container?.label || null,
        inside_tag:       container?.tag   || null,

        position_x:       rect.left + rect.width / 2,
        position_y:       rect.top + rect.height / 2,
        width:            rect.width,
        height:           rect.height,
        _rect:            { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
      };

      // Compute depth
      let depth = 0;
      let node = el.parentElement;
      while (node) { depth++; node = node.parentElement; }
      obj.depth = depth;

      // Save stable key inside DOM to quickly map UID back
      el.setAttribute('data-qaby-stable', obj._stableKey);

      results.push(obj);
    }

    return results;
  });

  // Assign UIDs (done outside browser context for stable ordering)
  const elements = [];
  for (const raw of rawElements) {
    // IMPROVEMENT 1: Hash-Based Stable UIDs
    const uid = generateUID(raw);
    delete raw._stableKey;
    elements.push({ uid, ...raw });
  }

  // Push UIDs back into the live DOM so validators/executors can find elements flawlessly
  await page.evaluate((uids) => {
    for (const [stableKey, uid] of Object.entries(uids)) {
      // CSS selectors require escaped characters for complex strings, but we can use attribute selectors
      const els = document.querySelectorAll(`[data-qaby-stable]`);
      for (const el of els) {
        if (el.getAttribute('data-qaby-stable') === stableKey) {
          el.setAttribute('data-qaby-uid', uid);
          el.removeAttribute('data-qaby-stable');
        }
      }
    }
  }, getAllUids());

  logger.stage(2, `Extracted ${elements.length} elements from DOM`);
  return elements;
}

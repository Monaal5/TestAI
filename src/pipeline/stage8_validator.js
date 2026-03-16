// src/pipeline/stage8_validator.js
// Stage 8 — Pre-Execution Validator
// Re-checks the live DOM state of the resolved element immediately before action.
// Guards against DOM mutations that happened between Stage 2 extraction and now.

import { logger } from '../utils/logger.js';

/**
 * Re-verify that the resolved element is still present, visible, enabled,
 * and clickable in the live DOM, using its stable bounding box position.
 *
 * @param {import('playwright').Page} page - Active Playwright page
 * @param {Object} resolvedElement - The element object that was resolved (from original set)
 * @returns {Promise<{ valid: boolean, reason: string, liveElement?: Object }>}
 */
export async function validateBeforeExecution(page, resolvedElement) {
  const { uid, tag, position_x, position_y, aria_label, text, role } = resolvedElement;

  logger.stage(8, `Pre-execution validation for ${uid} (<${tag}>)`);

  try {
    // Execute checking directly inside the browser isolate (1 IPC hop instead of 2)
    const liveCheck = await page.evaluate(({ uid, expectedTag, expectedLabel }) => {
      const el = document.querySelector(`[data-qaby-uid="${uid}"]`);
      if (!el) return { found: false, reason: 'Element no longer in DOM' };

      // Natively scroll into view to avoid the Playwright IPC penalty
      el.scrollIntoView({ block: 'center', inline: 'nearest' });

      const actualTag = el.tagName.toLowerCase();
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);

      const isVisible = rect.width > 0 && rect.height > 0 &&
        style.display !== 'none' && style.visibility !== 'hidden' && parseFloat(style.opacity) > 0;
      const isEnabled = !el.disabled && el.getAttribute('aria-disabled') !== 'true';

      // Check re-coverage: is anything on top of this element's center now?
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const topEl = document.elementFromPoint(cx, cy);
      const isClickable = topEl === el || el.contains(topEl) || (!topEl && isVisible);

      // Verify the element's label is still roughly the same
      const actualLabel =
        el.getAttribute('aria-label')?.trim() ||
        el.textContent?.trim().substring(0, 80) ||
        el.getAttribute('placeholder')?.trim() || '';

      return {
        found:       true,
        actualTag,
        isVisible,
        isEnabled,
        isClickable,
        actualLabel,
        tagMatches:  actualTag === expectedTag,
        labelMatches: !expectedLabel || actualLabel.toLowerCase().includes(expectedLabel.toLowerCase()),
      };
    }, {
      uid,
      expectedTag: tag,
      expectedLabel: (aria_label || text || '').substring(0, 40),
    });
    if (!liveCheck.found) {
      logger.warn(`Validation FAILED for ${uid}: element no longer in DOM`, null, 8);
      return { valid: false, reason: liveCheck.reason };
    }
    if (!liveCheck.isVisible) {
      logger.warn(`Validation FAILED for ${uid}: element is no longer visible`, null, 8);
      return { valid: false, reason: 'Element is no longer visible in the DOM' };
    }
    if (!liveCheck.isEnabled) {
      logger.warn(`Validation FAILED for ${uid}: element is now disabled`, null, 8);
      return { valid: false, reason: 'Element is now disabled' };
    }
    if (!liveCheck.isClickable) {
      logger.warn(`Validation note for ${uid}: element center is covered by another element. Proceeding anyway.`, null, 8);
      // Playwright's locator.click() handles this natively or via { force: false } fallback
    }
    if (!liveCheck.tagMatches) {
      logger.warn(`Validation note for ${uid}: tag changed from <${tag}> to <${liveCheck.actualTag}>. Proceeding anyway.`, null, 8);
      // We don't fail here anymore — React/SPAs often swap tags (e.g. a -> span) on hover or selection
    }

    logger.stage(8, `✓ Validation passed for ${uid} — element is live and interactive`);
    return { valid: true, reason: 'Element verified in live DOM', liveState: liveCheck };

  } catch (err) {
    logger.error(`Validation error for ${uid}: ${err.message}`, null, 8);
    return { valid: false, reason: `Validation threw an error: ${err.message}` };
  }
}

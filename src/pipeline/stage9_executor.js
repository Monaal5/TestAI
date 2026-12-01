// src/pipeline/stage9_executor.js
// Stage 9 — Action Executor
// Performs the actual browser interaction (click, type, select, hover, focus)
// using the validated element's position and the instruction's action type.

import { logger } from '../utils/logger.js';

// Action keyword sets (mirrors Stage 5 filter for consistency)
const CLICK_KEYWORDS  = new Set(['click','press','tap','hit','select','choose','open','close','expand','collapse','toggle','submit','dismiss','confirm','go','follow','activate','enable','disable','check','uncheck','navigate']);
const TYPE_KEYWORDS   = new Set(['type','tupe','tyep','typ','types','enter','write','wrtie','fill','fil','input','put','search','paste','clear','replace','insert','key','keys']);
const SELECT_KEYWORDS = new Set(['select','choose','pick','set','change','switch']);
const HOVER_KEYWORDS  = new Set(['hover']); // 'mouse over' handled differently

/**
 * Detect action type from instruction
 * @param {string} instruction
 * @returns {'click'|'type'|'select'|'hover'|'focus'}
 */
function detectAction(instruction) {
  const lower = instruction.toLowerCase().trim();
  const firstWord = lower.split(/\s+/)[0];

  if (firstWord === 'add' && (/\d{3,}|@|["']/.test(lower) || /\b(phone|mobile|email|password|otp|code|pin|name|age|city|username)\b/.test(lower))) {
    return 'type';
  }
  if (TYPE_KEYWORDS.has(firstWord))   return 'type';
  if (SELECT_KEYWORDS.has(firstWord)) return 'select';
  if (CLICK_KEYWORDS.has(firstWord))  return 'click';
  if (HOVER_KEYWORDS.has(firstWord))  return 'hover';

  const words = lower.split(/\s+/);
  for (const word of words) {
    if (TYPE_KEYWORDS.has(word))   return 'type';
    if (SELECT_KEYWORDS.has(word)) return 'select';
    if (HOVER_KEYWORDS.has(word))  return 'hover';
    if (CLICK_KEYWORDS.has(word))  return 'click';
  }
  if (lower.includes('focus') || lower.includes('go to field') || lower.includes('mouse over') || lower.includes('point to') || lower.includes('move to')) return 'focus';
  return 'click';
}

const BARE_FIELD_NAMES = /^(?:the\s+|my\s+|your\s+)?(?:phone(?:\s+number)?|mobile(?:\s+number)?|telephone|otp(?:\s+code)?|verification\s+code|code|pin|email(?:\s+address)?|username|user\s+name|password|passcode|name|full\s+name|first\s+name|last\s+name|age|city|address|search(?:\s+box|\s+field)?)(?:\s+(?:field|box|input))?$/i;

/**
 * Extract value/text to type or select from instruction.
 * Looks for quoted strings first, then explicit prepositions, then "<verb> <field> <value>".
 *
 * @param {string} instruction
 * @param {Object} [element]
 * @returns {string|null}
 */
function extractValue(instruction, element = null) {
  // 1. Quoted string (e.g., type "hello world")
  const quoted = instruction.match(/["']([^"']+)["']/);
  if (quoted) return quoted[1];

  // 2. Explicit preposition: "type X into the Y field" / "enter X in email"
  const prepMatch = instruction.match(/^(?:type|tupe|tyep|typ|types|enter|write|wrtie|fill(?:\s+in)?|fil|input|put|paste|insert|add)\s+(.+?)\s+(?:in|into|to|on|at)\s+(?:the\s+|my\s+|a\s+)?[a-z]/i);
  if (prepMatch) {
    const candidate = prepMatch[1].trim();
    if (!BARE_FIELD_NAMES.test(candidate)) return normalizeForElement(candidate, element);
  }

  // 3. "<verb> <field label> <value>" without preposition (e.g., "add phone number 9805926090", "type otp 123456")
  const fieldPrefixMatch = instruction.match(
    /^(?:type|tupe|tyep|typ|types|enter|write|wrtie|fill(?:\s+in)?|fil|input|put|paste|insert|add)\s+(?:the\s+|my\s+|your\s+)?(?:phone(?:\s+number)?|mobile(?:\s+number)?|telephone|otp(?:\s+code)?|verification\s+code|code|pin|email(?:\s+address)?|username|user\s+name|password|passcode|full\s+name|first\s+name|last\s+name|name|age|city)\s*(?::|=|-)?\s+(.+)$/i
  );
  if (fieldPrefixMatch) {
    const candidate = fieldPrefixMatch[1].trim();
    if (candidate && !BARE_FIELD_NAMES.test(candidate)) {
      return normalizeForElement(candidate, element);
    }
  }

  // 4. General "<verb> <value>" (e.g., "type 9805926090", "type 123456", "search dentist")
  const patterns = [
    /^(?:type|tupe|tyep|typ|types|enter|write|wrtie|fill(?:\s+in)?|fil|input|put|paste|insert|add)\s+(.+)$/i,
    /^(?:search for|search)\s+(.+?)(?:\s+in\s+.*|$)/i,
  ];
  for (const pattern of patterns) {
    const match = instruction.trim().match(pattern);
    if (match) {
      const candidate = match[1].trim();
      // Guard against "type phone number" / "type email" with no actual value
      if (BARE_FIELD_NAMES.test(candidate)) return null;
      return normalizeForElement(candidate, element);
    }
  }

  return null;
}

function normalizeForElement(value, element) {
  if (!value || !element) return value;
  const maxLen = element.maxLength;
  // If tel/10-digit input already provides a static country code UI (maxLength 10 or 11), strip leading +91
  if ((element.type === 'tel' || maxLen === 10 || maxLen === 11) && /^\+91[\s-]*(\d{10})$/.test(value)) {
    if (!maxLen || value.length > maxLen) {
      return value.replace(/^\+91[\s-]*/, '');
    }
  }
  return value;
}

/**
 * Extract option value for SELECT actions.
 * "select Monthly from the billing dropdown" → "Monthly"
 *
 * @param {string} instruction
 * @returns {string|null}
 */
function extractSelectValue(instruction) {
  const match = instruction.match(/(?:select|choose|pick|set to|change to|switch to)\s+(.+?)\s+from\s+/i);
  return match ? match[1].trim() : null;
}

/**
 * Main Stage 9 executor.
 * Performs the browser interaction on the resolved element.
 *
 * @param {import('playwright').Page} page         - Active Playwright page
 * @param {Object}                    element       - Resolved element with position/tag
 * @param {string}                    instruction   - Original natural language instruction
 * @param {Object}                    [options]
 * @param {string}                    [options.typeValue] - Override value to type (from user input in retry)
 * @returns {Promise<{ success: boolean, action: string, value?: string, error?: string }>}
 */
// IMPROVEMENT 8: Action Verification After Execution
async function captureSnapshot(page) {
  return await page.evaluate(() => ({
    url: window.location.href,
    elementCount: document.querySelectorAll('*').length,
    bodyTextHash: btoa(document.body.innerText.slice(0, 500)).slice(0, 20)
  })).catch(() => null);
}

export async function executeAction(page, element, instruction, options = {}) {
  const actionType = detectAction(instruction);
  const { position_x, position_y, uid, tag, type } = element;

  logger.stage(9, `Executing: ${actionType.toUpperCase()} on ${uid} (<${tag}${type ? `[${type}]` : ''}>)`);

  // IMPROVEMENT 8: Action Verification After Execution
  const preSnapshot = await captureSnapshot(page);
  let resultObj;

  try {
    resultObj = await (async () => {
      switch (actionType) {

      // ── CLICK ─────────────────────────────────────────────────────────────
      case 'click': {
        const locator = page.locator(`[data-qaby-uid="${uid}"]`).first();
        // Amazon's frontend requires a standard event dispatch (mousedown, mouseup, click)
        // to bubble correctly through their form interceptors. force: true bypasses this!
        await locator.click({ timeout: 2000 }).catch(async () => {
          // Playwright sometimes refuses to click if a 'span' perfectly covers an 'input' submit button (like Amazon)
          // Fallback physically executes the click in the browser DOM space
          await page.evaluate((u) => {
            const el = document.querySelector(`[data-qaby-uid="${u}"]`);
            if (el) el.click();
          }, uid).catch(() => null);
        });
        logger.stage(9, `✓ Clicked on ${uid}`);
        return { success: true, action: 'click' };
      }

      // ── TYPE ─────────────────────────────────────────────────────────────
      case 'type': {
        const value = options.typeValue ?? extractValue(instruction, element);
        const locator = page.locator(`[data-qaby-uid="${uid}"]`).first();
        if (!value) {
          logger.warn(`TYPE action but no value found in instruction: "${instruction}"`, null, 9);
          await locator.click({ force: true, timeout: 1000, noWaitAfter: true }).catch(() => null);
          return { success: true, action: 'focus', warning: 'No value to type — field focused only' };
        }

        // Fast native fill (actionability bypassed for speed)
        await locator.fill(value, { force: true, timeout: 2000, noWaitAfter: true }).catch(async () => {
          // Fallback to rapid sequential typing
          await locator.click({ force: true, timeout: 1000, noWaitAfter: true }).catch(() => null);
          await locator.press('Control+A').catch(() => null);
          await page.keyboard.type(value, { delay: 5 });
        });

        // TYPE-specific verification: check the input's .value directly (DOM mutation check is wrong for TYPE)
        const verified = await page.evaluate(({ u, expected }) => {
          const el = document.querySelector(`[data-qaby-uid="${u}"]`);
          if (!el) return false;
          return (el.value ?? '').includes(expected) || el.textContent?.includes(expected);
        }, { u: uid, expected: value }).catch(() => true); // default true on error

        logger.stage(9, `✓ Typed "${value}" into ${uid}`);
        return { success: true, action: 'type', value, verified };
      }

      // ── SELECT ────────────────────────────────────────────────────────────
      case 'select': {
        const optionValue = options.selectValue ?? extractSelectValue(instruction);
        const locator = page.locator(`[data-qaby-uid="${uid}"]`).first();
        if (!optionValue) {
          logger.warn('SELECT action but could not extract option value from instruction', null, 9);
          await locator.click({ force: true, timeout: 1000, noWaitAfter: true }).catch(() => null);
          return { success: true, action: 'open_select', warning: 'Could not determine option — select opened only' };
        }
        // Use Playwright's selectOption for <select> elements
        if (tag === 'select') {
          // Try by label first, then by value
          await locator.selectOption({ label: optionValue })
            .catch(() =>
              locator.selectOption(optionValue)
            )
            .catch(async () => {
              // Fallback: click the element and find matching option
              await locator.click().catch(() => null);
              await page.getByRole('option', { name: optionValue }).click().catch(() => null);
            });
        } else {
          // Combobox: click to open, then click the option
          await locator.click().catch(() => null);
          await page.waitForTimeout(300);
          await page.getByRole('option', { name: optionValue }).first().click().catch(async () => {
            // Last resort: type the option
            await page.keyboard.type(optionValue);
            await page.keyboard.press('Enter');
          });
        }
        logger.stage(9, `✓ Selected "${optionValue}" in ${uid}`);
        return { success: true, action: 'select', value: optionValue };
      }

      // ── HOVER ─────────────────────────────────────────────────────────────
      case 'hover': {
        const locator = page.locator(`[data-qaby-uid="${uid}"]`).first();
        await locator.hover({ timeout: 3000 }).catch(() => null);
        await page.waitForTimeout(500);
        logger.stage(9, `✓ Hovered over ${uid}`);
        return { success: true, action: 'hover' };
      }

      // ── FOCUS ─────────────────────────────────────────────────────────────
      case 'focus': {
        const locator = page.locator(`[data-qaby-uid="${uid}"]`).first();
        await locator.click({ timeout: 3000 }).catch(() => null);
        logger.stage(9, `✓ Focused ${uid}`);
        return { success: true, action: 'focus' };
      }

      default: {
        logger.warn(`Unknown action type: ${actionType}`, null, 9);
        return { success: false, action: actionType, error: `Unknown action type: ${actionType}` };
      }
    }
    })(); // end of IIFE

    // Post-execution verification
    if (resultObj && resultObj.success && preSnapshot) {
      // TYPE actions self-verify via input.value check — skip global DOM spinlock
      if (resultObj.action === 'type') {
        if (resultObj.verified === false) {
          logger.warn(`⚠ Typed value not found in element — possible typing failure`, null, 9);
        } else {
          logger.debug(`✓ Type verified via input.value`, null, 9);
        }
      } else {
        // CLICK / SELECT / HOVER: use DOM mutation spinlock
        const postSnapshot = await page.evaluate(async (pre) => {
          return new Promise(resolve => {
            let attempts = 0;
            const check = () => {
              const current = {
                url: window.location.href,
                elementCount: document.querySelectorAll('*').length,
                bodyTextHash: btoa(document.body.innerText.slice(0, 500)).slice(0, 20)
              };
              if (current.url !== pre.url || current.elementCount !== pre.elementCount || current.bodyTextHash !== pre.bodyTextHash) {
                return resolve(current); // Fast-resolve immediately on mutation
              }
              if (++attempts > 24) return resolve(current); // Max ~1200ms wait for heavy sites like Amazon
              setTimeout(check, 50);
            };
            setTimeout(check, 0);
          });
        }, preSnapshot).catch(() => null);

        if (postSnapshot) {
          const changed = (
            preSnapshot.url !== postSnapshot.url ||
            preSnapshot.elementCount !== postSnapshot.elementCount ||
            preSnapshot.bodyTextHash !== postSnapshot.bodyTextHash
          );
          // FIX 9: Enter fallback applies to CLICK actions only.
          // Never press Enter after type (would prematurely submit form),
          // select, hover, or focus actions.
          if (!changed && resultObj.action === 'click') {
            logger.warn(`⚠ Click produced no DOM change — trying Enter as fallback`, null, 9);
            await page.keyboard.press('Enter').catch(() => null);
            await page.waitForTimeout(800).catch(() => null);
            resultObj.verified = false;
          } else if (changed) {
            resultObj.verified = true;
          }
        }
      }
    }

    return resultObj;

  } catch (err) {
    logger.error(`Execution failed for ${uid}: ${err.message}`, null, 9);
    return { success: false, action: actionType, error: err.message };
  }
}

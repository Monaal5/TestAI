// src/pipeline/stage1_browser.js
// Stage 1 — Playwright browser lifecycle management

import { chromium } from 'playwright';
import { logger } from '../utils/logger.js';

let _browser = null;
let _context = null;
let _page    = null;

/**
 * Launch (or reuse) the browser and navigate to a URL.
 * Returns the active Playwright Page object.
 *
 * @param {string} url - URL to navigate to
 * @param {Object} options
 * @param {boolean} options.headless - Run in headless mode (default: true)
 * @param {number}  options.timeout  - Navigation timeout in ms (default: 30000)
 * @returns {Promise<import('playwright').Page>}
 */
export async function loadPage(url, options = {}) {
  const headless = options.headless ?? (process.env.HEADLESS !== 'false');
  const timeout  = options.timeout  ?? 30_000;

  logger.stage(1, `Loading page: ${url}`);

  // Launch browser if not already running
  if (!_browser) {
    logger.debug('Launching Chromium browser', null, 1);
    _browser = await chromium.launch({ headless });
    _context = await _browser.newContext({
      viewport: { width: 1280, height: 800 },
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
    });
    _page = await _context.newPage();
  }

  try {
    await _page.goto(url, { waitUntil: 'domcontentloaded', timeout });
    // Let dynamic SPAs initialize, but cap it at 1000ms instead of 5000ms to prevent hanging on trackers (black screen)
    await _page.waitForLoadState('networkidle', { timeout: 1000 }).catch(() => null);
    logger.stage(1, `Page loaded: ${_page.title ? await _page.title() : url}`);
  } catch (err) {
    logger.error(`Failed to load page: ${err.message}`, null, 1);
    throw err;
  }

  return _page;
}

/**
 * Get the currently active page (null if not loaded)
 */
export function getActivePage() {
  return _page;
}

/**
 * Navigate the existing page to a new URL without relaunching the browser.
 * Falls back to loadPage() if no browser is open yet.
 *
 * @param {string} url
 * @param {Object} options  - same as loadPage options
 * @returns {Promise<import('playwright').Page>}
 */
export async function navigatePage(url, options = {}) {
  if (!_page) return loadPage(url, options);
  const timeout = options.timeout ?? 30_000;
  logger.stage(1, `Navigating to: ${url}`);
  await _page.goto(url, { waitUntil: 'domcontentloaded', timeout });
  await _page.waitForLoadState('networkidle', { timeout: 1000 }).catch(() => null);
  logger.stage(1, `Page loaded: ${await _page.title()}`);
  return _page;
}

/**
 * Close the browser and clean up all resources
 */
export async function closeBrowser() {
  if (_browser) {
    logger.debug('Closing browser', null, 1);
    await _browser.close();
    _browser = null;
    _context = null;
    _page    = null;
  }
}

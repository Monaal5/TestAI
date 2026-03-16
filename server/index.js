// server/index.js
// WebSocket + Express server for the UI Engine web interface.
// Streams Playwright screenshots to the browser and runs NLP pipeline steps.

import 'dotenv/config';
import express     from 'express';
import { WebSocketServer } from 'ws';
import { createServer }   from 'http';
import { fileURLToPath }  from 'url';
import { dirname, join }  from 'path';
import { openUrl, runStep, closeBrowser, getActivePage } from '../src/orchestrator.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT      = parseInt(process.env.UI_PORT ?? '3000', 10);

const app    = express();
const server = createServer(app);
const wss    = new WebSocketServer({ server });

// Serve the public folder
app.use(express.static(join(__dirname, '../public')));

// ── Helpers ──────────────────────────────────────────────────────────────────

function send(ws, data) {
  if (ws.readyState === 1 /* OPEN */) {
    ws.send(JSON.stringify(data));
  }
}

async function pushScreenshot(ws) {
  const page = getActivePage();
  if (!page) return;
  try {
    const buf = await page.screenshot({ type: 'jpeg', quality: 78, fullPage: false });
    send(ws, { type: 'screenshot', data: buf.toString('base64') });
    send(ws, { type: 'url_update', url: page.url() });
  } catch { /* page may have closed */ }
}

function formatResult(result, instruction) {
  if (result.outcome === 'success') {
    return {
      status:     'success',
      instruction,
      element:    result.resolution?.target_uid,
      confidence: result.resolution?.confidence,
      reason:     result.resolution?.reason,
      action:     result.execution?.action,
      value:      result.execution?.value,
      elapsed:    result.elapsed,
    };
  }
  if (result.outcome === 'dry_run') {
    return { status: 'dry_run', instruction, element: result.resolution?.target_uid,
      confidence: result.resolution?.confidence, reason: result.resolution?.reason, elapsed: result.elapsed };
  }
  if (result.outcome === 'ask_user') {
    return { status: 'ask_user', instruction, message: result.message,
      hint: result.resolution?.disambiguation_hint, elapsed: result.elapsed };
  }
  return { status: result.outcome, instruction, message: result.message, elapsed: result.elapsed };
}

// ── WebSocket handler ─────────────────────────────────────────────────────────

wss.on('connection', (ws) => {
  console.log('[WS] Client connected');
  send(ws, { type: 'ready', message: 'Connected to UI Engine. Enter a URL to begin.' });

  ws.on('message', async (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    // ── OPEN URL ──────────────────────────────────────────────────────────────
    if (msg.type === 'open') {
      let url = msg.url.trim();
      if (!/^https?:\/\//i.test(url)) url = 'https://' + url;

      send(ws, { type: 'loading', loading: true });
      send(ws, { type: 'log', level: 'info', message: `Opening: ${url}` });

      try {
        await openUrl(url, { headless: true });
        await pushScreenshot(ws);
        send(ws, { type: 'opened', url });
        send(ws, { type: 'log', level: 'success', message: `Page loaded: ${url}` });
      } catch (err) {
        send(ws, { type: 'log', level: 'error', message: `Failed to open URL: ${err.message}` });
      }
      send(ws, { type: 'loading', loading: false });
    }

    // ── RUN STEP ──────────────────────────────────────────────────────────────
    if (msg.type === 'step') {
      const page = getActivePage();
      if (!page) {
        send(ws, { type: 'log', level: 'error', message: 'No page open. Enter a URL first.' });
        return;
      }

      send(ws, { type: 'loading', loading: true });
      send(ws, { type: 'log', level: 'info', message: `Running: "${msg.instruction}"` });

      // Poll screenshots while pipeline runs
      const poll = setInterval(() => pushScreenshot(ws), 700);

      try {
        const result = await runStep(msg.instruction, { execute: !msg.dryRun });
        clearInterval(poll);
        await pushScreenshot(ws);
        send(ws, { type: 'result', result: formatResult(result, msg.instruction) });
      } catch (err) {
        clearInterval(poll);
        send(ws, { type: 'result', result: { status: 'error', instruction: msg.instruction, message: err.message } });
      }
      send(ws, { type: 'loading', loading: false });
    }

    // ── REFRESH PAGE ──────────────────────────────────────────────────────────
    if (msg.type === 'refresh') {
      const page = getActivePage();
      if (!page) return;
      
      const url = page.url();
      send(ws, { type: 'loading', loading: true });
      send(ws, { type: 'log', level: 'info', message: `Refreshing: ${url}` });

      try {
        await openUrl(url, { headless: true });
        await pushScreenshot(ws);
        send(ws, { type: 'log', level: 'success', message: `Page refreshed` });
      } catch (err) {
        send(ws, { type: 'log', level: 'error', message: `Failed to refresh: ${err.message}` });
      }
      send(ws, { type: 'loading', loading: false });
    }

    // ── CLOSE BROWSER ─────────────────────────────────────────────────────────
    if (msg.type === 'close') {
      await closeBrowser().catch(() => null);
      send(ws, { type: 'log', level: 'info', message: 'Browser closed.' });
      send(ws, { type: 'closed' });
    }

    // ── SCREENSHOT REQUEST ────────────────────────────────────────────────────
    if (msg.type === 'screenshot') {
      await pushScreenshot(ws);
    }
  });

  ws.on('close', async () => {
    console.log('[WS] Client disconnected');
    await closeBrowser().catch(() => null);
  });
});

server.listen(PORT, () => {
  console.log(`\n  🚀  UI Engine running at  http://localhost:${PORT}\n`);
});

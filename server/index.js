// server/index.js
// WebSocket + Express server for the TestPilotAI web interface.
// Streams Playwright screenshots, multi-command layman plans, per-step results, and error summaries.

import 'dotenv/config';
import express     from 'express';
import { WebSocketServer } from 'ws';
import { createServer }   from 'http';
import { fileURLToPath }  from 'url';
import { dirname, join }  from 'path';
import { openUrl, runBatch, closeBrowser, getActivePage } from '../src/orchestrator.js';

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

function formatResult(result, instruction, stepIndex = null, totalSteps = null) {
  const base = {
    instruction,
    stepIndex,
    totalSteps,
    elapsed: result.elapsed,
  };

  if (result.outcome === 'success') {
    return {
      ...base,
      status:     'success',
      element:    result.resolution?.target_uid,
      confidence: result.resolution?.confidence,
      reason:     result.resolution?.reason,
      action:     result.execution?.action,
      value:      result.execution?.value,
      warning:    result.execution?.warning,
    };
  }
  if (result.outcome === 'dry_run') {
    return {
      ...base,
      status:     'dry_run',
      element:    result.resolution?.target_uid,
      confidence: result.resolution?.confidence,
      reason:     result.resolution?.reason,
    };
  }
  if (result.outcome === 'ask_user') {
    return {
      ...base,
      status:  'ask_user',
      message: result.message,
      reason:  result.resolution?.reason,
      hint:    result.resolution?.disambiguation_hint,
    };
  }
  return {
    ...base,
    status:  result.outcome ?? 'error',
    element: result.resolution?.target_uid,
    reason:  result.resolution?.reason,
    message: result.message ?? result.execution?.error ?? 'Step failed',
  };
}

// ── WebSocket handler ─────────────────────────────────────────────────────────

wss.on('connection', (ws) => {
  console.log('[WS] Client connected');
  send(ws, { type: 'ready', message: 'Connected to TestPilotAI. Enter a URL above or include "open https://..." in your commands.' });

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

    // ── RUN SINGLE OR MULTI-COMMAND LAYMAN BATCH ──────────────────────────────
    if (msg.type === 'step') {
      send(ws, { type: 'loading', loading: true });

      const poll = setInterval(() => pushScreenshot(ws), 700);

      try {
        const batch = await runBatch(msg.instruction, {
          execute: !msg.dryRun,
          stopOnError: false,
          onPlan: ({ steps, plannerSource }) => {
            if (steps.length > 1) {
              send(ws, { type: 'plan', steps, plannerSource });
            }
          },
          onStepStart: ({ index, total, step }) => {
            const prefix = total > 1 ? `[Step ${index + 1}/${total}] ` : '';
            send(ws, { type: 'log', level: 'info', message: `${prefix}Running: "${step}"` });
          },
          onStepDone: async ({ index, total, step, result }) => {
            if (result.execution?.action === 'navigate' && getActivePage()) {
              send(ws, { type: 'opened', url: getActivePage().url() });
            }
            await pushScreenshot(ws);
            send(ws, {
              type: 'result',
              result: formatResult(result, step, total > 1 ? index + 1 : null, total > 1 ? total : null),
            });
          },
        });

        clearInterval(poll);
        await pushScreenshot(ws);

        if (batch.steps.length > 1) {
          send(ws, {
            type: 'batch_summary',
            summary: {
              total:   batch.steps.length,
              passed:  batch.passedCount,
              failed:  batch.failedCount,
              elapsed: batch.elapsed,
              items:   batch.results.map(({ step, result }, idx) => ({
                index:   idx + 1,
                step,
                status:  result.outcome,
                action:  result.execution?.action ?? null,
                value:   result.execution?.value ?? null,
                message: result.outcome === 'success' || result.outcome === 'dry_run'
                  ? (result.resolution?.reason ?? 'OK')
                  : (result.message ?? result.resolution?.reason ?? 'Failed'),
                elapsed: result.elapsed,
              })),
            },
          });
        }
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
  console.log(`\n  🚀  TestPilotAI running at  http://localhost:${PORT}\n`);
});

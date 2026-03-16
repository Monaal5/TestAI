// demo/run_demo.js
// Interactive demo runner for the UI Element Identification Engine
// Usage: node demo/run_demo.js
// Prompts for a URL and instruction, then runs the full pipeline.

import 'dotenv/config';
import { createInterface } from 'node:readline';
import chalk from 'chalk';
import { runPipeline } from '../src/orchestrator.js';

const rl = createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise(resolve => rl.question(q, resolve));

// ── Preset demos for quick testing (no API key needed for dry-run) ────────────
const PRESETS = [
  { label: 'GitHub login page — click Sign in',    url: 'https://github.com/login',       instruction: 'click the sign in button' },
  { label: 'Google — search for something',         url: 'https://www.google.com',         instruction: 'type hello world into the search field' },
  { label: 'Wikipedia — click the search button',   url: 'https://www.wikipedia.org',      instruction: 'click the search button' },
  { label: 'Custom URL + instruction',              url: null,                             instruction: null },
];

function printHeader() {
  console.log('\n' + chalk.bold.cyan('╔══════════════════════════════════════════════════════════════╗'));
  console.log(chalk.bold.cyan('║') + chalk.bold.white('     UI Element Identification Engine — Interactive Demo     ') + chalk.bold.cyan('║'));
  console.log(chalk.bold.cyan('╚══════════════════════════════════════════════════════════════╝'));
  console.log(chalk.gray('  9-stage pipeline · GPT-4o Mini · Playwright Chromium\n'));
}

function printResult(result) {
  console.log('\n' + chalk.bold('─── Pipeline Result ─────────────────────────────────────────'));

  const outcomeColor = {
    success:           chalk.green,
    ask_user:          chalk.yellow,
    validation_failed: chalk.red,
    dry_run:           chalk.blue,
    error:             chalk.red,
  }[result.outcome] ?? chalk.white;

  console.log(chalk.bold('Outcome:     ') + outcomeColor(result.outcome.toUpperCase()));
  console.log(chalk.bold('Elapsed:     ') + chalk.gray(`${result.elapsed}ms`));

  if (result.resolution) {
    const { match } = result.resolution;
    console.log(chalk.bold('Match type:  ') + chalk.white(match));

    if (match === 'single') {
      console.log(chalk.bold('Element UID: ') + chalk.greenBright(result.resolution.target_uid));
      console.log(chalk.bold('Confidence:  ') + chalk.white(`${(result.resolution.confidence * 100).toFixed(0)}%`));
      console.log(chalk.bold('Reason:      ') + chalk.gray(result.resolution.reason));
    } else if (match === 'multiple') {
      console.log(chalk.bold('Candidates:'));
      for (const c of result.resolution.candidates) {
        console.log(`  ${chalk.yellow(c.target_uid)} (${(c.confidence * 100).toFixed(0)}%) — ${chalk.gray(c.reason)}`);
      }
      console.log(chalk.bold('Hint:        ') + chalk.yellow(result.resolution.disambiguation_hint));
    } else {
      console.log(chalk.bold('Reason:      ') + chalk.red(result.resolution.reason));
    }
  }

  if (result.execution) {
    console.log(chalk.bold('Action:      ') + chalk.white(result.execution.action));
    if (result.execution.value) console.log(chalk.bold('Value:       ') + chalk.white(result.execution.value));
    if (result.execution.warning) console.log(chalk.bold('Warning:     ') + chalk.yellow(result.execution.warning));
  }

  if (result.message && result.outcome !== 'success') {
    console.log(chalk.bold('Message:     ') + chalk.gray(result.message));
  }

  console.log(chalk.bold('─────────────────────────────────────────────────────────────\n'));
}

async function main() {
  printHeader();

  // Check for API key
  if (!process.env.OPENAI_API_KEY || process.env.OPENAI_API_KEY.startsWith('sk-...')) {
    console.log(chalk.yellow('⚠  OPENAI_API_KEY not set — running in DRY RUN mode (Stage 6 will be skipped)\n'));
  }

  // Show preset menu
  console.log(chalk.bold('Select a preset or enter custom URL:\n'));
  PRESETS.forEach((p, i) => {
    console.log(`  ${chalk.cyan(i + 1)}. ${p.label}`);
  });
  console.log();

  const choice = parseInt(await ask(chalk.bold('Enter choice (1–4): ')), 10) - 1;
  const preset = PRESETS[Math.min(Math.max(choice, 0), PRESETS.length - 1)];

  const url         = preset.url         ?? await ask(chalk.bold('Enter URL: '));
  const instruction = preset.instruction ?? await ask(chalk.bold('Enter instruction: '));
  const headlessAns = await ask(chalk.bold('Run headless? (Y/n): '));
  const dryRunAns   = await ask(chalk.bold('Dry run (no action executed)? (y/N): '));

  const headless = headlessAns.trim().toLowerCase() !== 'n';
  const dryRun   = dryRunAns.trim().toLowerCase()   === 'y';

  console.log('\n' + chalk.bold.cyan('Starting pipeline...'));
  console.log(chalk.gray(`  URL:         ${url}`));
  console.log(chalk.gray(`  Instruction: ${instruction}`));
  console.log(chalk.gray(`  Headless:    ${headless}`));
  console.log(chalk.gray(`  Dry run:     ${dryRun}\n`));

  try {
    const result = await runPipeline(url, instruction, { headless, execute: !dryRun });
    printResult(result);

    // If ask_user, offer to disambiguate
    if (result.outcome === 'ask_user' && result.resolution?.match === 'multiple') {
      const refined = await ask(chalk.bold('Refine your instruction to disambiguate (or press Enter to skip): '));
      if (refined.trim()) {
        console.log(chalk.cyan('\nRe-running with refined instruction...\n'));
        const result2 = await runPipeline(url, refined.trim(), { headless, execute: !dryRun });
        printResult(result2);
      }
    }
  } catch (err) {
    console.error(chalk.red('\n✗ Pipeline error: ' + err.message));
    if (process.env.LOG_LEVEL === 'debug') console.error(err);
  }

  rl.close();
  process.exit(0);
}

main();

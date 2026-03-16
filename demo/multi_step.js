// demo/multi_step.js
// Multi-step interactive runner — type one NLP command at a time on a live page.
// Usage: node demo/multi_step.js
//
// Example session:
//   URL: https://github.com/login
//   > type myuser@email.com in the username field
//   > type mypassword in the password field
//   > click the sign in button

import 'dotenv/config';
import { createInterface } from 'node:readline';
import chalk from 'chalk';
import { openUrl, runStep, closeBrowser } from '../src/orchestrator.js';

const rl = createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise(resolve => rl.question(q, resolve));

// ── Helpers ───────────────────────────────────────────────────────────────────

function printBanner() {
  console.log('\n' + chalk.bold.magenta('╔══════════════════════════════════════════════════════════════╗'));
  console.log(chalk.bold.magenta('║') + chalk.bold.white('        UI Engine — Multi-Step Interactive Mode             ') + chalk.bold.magenta('║'));
  console.log(chalk.bold.magenta('╚══════════════════════════════════════════════════════════════╝'));
  console.log(chalk.gray('  Type NLP commands one at a time. Browser stays open between steps.\n'));
  console.log(chalk.cyan('  Commands:'));
  console.log(chalk.gray('    > type hello in the username field'));
  console.log(chalk.gray('    > type secret123 in the password field'));
  console.log(chalk.gray('    > click the login button'));
  console.log(chalk.gray('    > go to https://example.com        ← navigate to a new URL'));
  console.log(chalk.gray('    > quit / exit                      ← close browser and exit\n'));
}

function printStepResult(result, instruction) {
  const icons = {
    success:           chalk.green('✓'),
    dry_run:           chalk.blue('◎'),
    ask_user:          chalk.yellow('?'),
    validation_failed: chalk.red('✗'),
    error:             chalk.red('✗'),
  };
  const icon = icons[result.outcome] ?? chalk.white('·');

  const outcomeColors = {
    success:           chalk.bold.green,
    dry_run:           chalk.bold.blue,
    ask_user:          chalk.bold.yellow,
    validation_failed: chalk.bold.red,
    error:             chalk.bold.red,
  };
  const colorFn = outcomeColors[result.outcome] ?? chalk.white;

  console.log('\n' + chalk.bold('  ┌─ Result ─────────────────────────────────────────────────'));
  console.log(`  │  ${icon}  Outcome:    ${colorFn(result.outcome.toUpperCase())}`);
  console.log(`  │     Elapsed:    ${chalk.gray(result.elapsed + 'ms')}`);

  if (result.resolution?.match === 'single') {
    console.log(`  │     Element:    ${chalk.greenBright(result.resolution.target_uid)}`);
    console.log(`  │     Confidence: ${chalk.white((result.resolution.confidence * 100).toFixed(0) + '%')}`);
    console.log(`  │     Reason:     ${chalk.gray(result.resolution.reason)}`);
  }

  if (result.execution) {
    console.log(`  │     Action:     ${chalk.white(result.execution.action ?? '')}`);
    if (result.execution.value) console.log(`  │     Value:      ${chalk.white(result.execution.value)}`);
    if (result.execution.warning) console.log(`  │     Warning:    ${chalk.yellow(result.execution.warning)}`);
  }

  if (result.outcome === 'ask_user') {
    console.log(`  │  ${chalk.yellow('⚠')}  ${chalk.yellow(result.message)}`);
    if (result.resolution?.match === 'multiple') {
      console.log(`  │     Hint: ${chalk.yellow(result.resolution.disambiguation_hint)}`);
    }
  }

  if (['error', 'validation_failed'].includes(result.outcome) && result.message) {
    console.log(`  │  ${chalk.red('✗')}  ${chalk.red(result.message)}`);
  }

  console.log('  └───────────────────────────────────────────────────────────\n');
}

// ── Main REPL loop ─────────────────────────────────────────────────────────────

async function main() {
  printBanner();

  // ── Step 1: Get URL ──────────────────────────────────────────────────────────
  const urlInput = await ask(chalk.bold('  Enter URL to open: '));
  const url = urlInput.trim();
  if (!url) {
    console.log(chalk.red('  No URL provided. Exiting.'));
    rl.close();
    return;
  }

  const headlessAns = await ask(chalk.bold('  Show browser window? (Y/n): '));
  const headless = headlessAns.trim().toLowerCase() === 'n' ? false : false; // always visible in multi-step

  const dryRunAns = await ask(chalk.bold('  Dry run mode? (y/N): '));
  const dryRun = dryRunAns.trim().toLowerCase() === 'y';

  console.log('\n' + chalk.cyan('  Opening browser...'));
  try {
    await openUrl(url, { headless });
    console.log(chalk.green(`  ✓ Browser open at: ${url}\n`));
  } catch (err) {
    console.error(chalk.red(`  ✗ Failed to open URL: ${err.message}`));
    rl.close();
    await closeBrowser();
    return;
  }

  if (dryRun) {
    console.log(chalk.blue('  ◎ Dry run mode ON — actions will be identified but NOT executed.\n'));
  }

  // ── Step 2: REPL loop ────────────────────────────────────────────────────────
  console.log(chalk.bold.white('  Browser is open. Type your instructions below.\n'));

  const history = [];
  let stepNum = 1;

  while (true) {
    const raw = await ask(chalk.bold.magenta(`  [Step ${stepNum}] > `));
    const input = raw.trim();

    if (!input) continue;

    // ── Special commands ──────────────────────────────────────────────────────
    if (['quit', 'exit', 'q'].includes(input.toLowerCase())) {
      console.log(chalk.gray('\n  Closing browser...'));
      break;
    }

    if (input.toLowerCase().startsWith('go to ') || input.toLowerCase().startsWith('navigate to ')) {
      const newUrl = input.replace(/^(go to|navigate to)\s+/i, '').trim();
      console.log(chalk.cyan(`\n  Navigating to: ${newUrl}`));
      try {
        await openUrl(newUrl, { headless });
        console.log(chalk.green(`  ✓ Now at: ${newUrl}\n`));
      } catch (err) {
        console.log(chalk.red(`  ✗ Navigation failed: ${err.message}\n`));
      }
      continue;
    }

    if (input.toLowerCase() === 'history') {
      console.log(chalk.bold('\n  Step history:'));
      history.forEach((h, i) => {
        const icon = h.outcome === 'success' ? chalk.green('✓') : chalk.red('✗');
        console.log(`  ${icon} [${i + 1}] ${chalk.gray(h.instruction)} → ${h.outcome}`);
      });
      console.log();
      continue;
    }

    if (input.toLowerCase() === 'help') {
      console.log(chalk.cyan('\n  Available commands:'));
      console.log(chalk.gray('    type <text> in the <field>   — fill a form field'));
      console.log(chalk.gray('    click the <element>          — click a button/link'));
      console.log(chalk.gray('    go to <url>                  — navigate to a new page'));
      console.log(chalk.gray('    history                      — show completed steps'));
      console.log(chalk.gray('    quit / exit                  — close and exit\n'));
      continue;
    }

    // ── Run the NLP step ──────────────────────────────────────────────────────
    console.log(chalk.gray(`\n  Running: "${input}"...`));
    try {
      const result = await runStep(input, { execute: !dryRun });
      printStepResult(result, input);
      history.push({ stepNum, instruction: input, outcome: result.outcome });

      if (result.outcome === 'success') stepNum++;
      else if (result.outcome === 'dry_run') stepNum++;
      // On failure/ask_user, keep same step number so user can retry with better wording
    } catch (err) {
      console.error(chalk.red(`\n  ✗ Error: ${err.message}\n`));
    }
  }

  // ── Wrap up ───────────────────────────────────────────────────────────────
  console.log(chalk.bold('\n  ═══ Session Summary ═══'));
  if (history.length === 0) {
    console.log(chalk.gray('  No steps were run.'));
  } else {
    history.forEach((h) => {
      const icon = h.outcome === 'success' || h.outcome === 'dry_run' ? chalk.green('✓') : chalk.red('✗');
      console.log(`  ${icon} Step ${h.stepNum}: ${chalk.white(h.instruction)} → ${chalk.gray(h.outcome)}`);
    });
  }
  console.log();

  rl.close();
  await closeBrowser();
  process.exit(0);
}

main().catch(err => {
  console.error(chalk.red('Fatal error: ' + err.message));
  process.exit(1);
});

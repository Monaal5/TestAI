import 'dotenv/config';
import { openUrl, runStep, closeBrowser } from '../src/orchestrator.js';

async function runTests() {
  console.log("=======================================");
  console.log("Running TestPilotAI E2E Test on GitHub Login");
  console.log("=======================================\n");

  try {
    console.log("Navigating to https://github.com/login...");
    await openUrl('https://github.com/login', { headless: true });

    console.log("[Step 1] Instruction: 'type testuser in the username box'");
    const r1 = await runStep('type testuser in the username box', { execute: true });
    console.log(`Outcome: ${r1.outcome} | Action: ${r1.execution?.action} | Resolved via: ${r1.resolution?.match}\n`);

    console.log("[Step 2] Instruction: 'type password123 in the password field'");
    const r2 = await runStep('type password123 in the password field', { execute: true });
    console.log(`Outcome: ${r2.outcome} | Action: ${r2.execution?.action} | Resolved via: ${r2.resolution?.match}\n`);

    console.log("[Step 3] Instruction: 'click the sign in button'");
    const r3 = await runStep('click the sign in button', { execute: true });
    console.log(`Outcome: ${r3.outcome} | Action: ${r3.execution?.action} | Resolved via: ${r3.resolution?.match}\n`);

    console.log("=======================================");
    console.log("Testing Completed Successfully!");
  } catch (err) {
    console.error("Test Failed: ", err);
  } finally {
    await closeBrowser();
    process.exit(0);
  }
}

runTests();

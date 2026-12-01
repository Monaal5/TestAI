// src/pipeline/step_planner.js
// Layman-Language Multi-Command Planner
//
// Converts arbitrary layman-language, multi-line, or compound prompts into an
// ordered list of clean, atomic TestPilotAI browser automation instructions.
// - Fast-paths single unambiguous commands in 0ms.
// - Uses Gemini Interactions API for natural/layman multi-step instructions.
// - Falls back deterministically if LLM is offline or unconfigured.

import { invokeGeminiRaw } from './stage6_resolver.js';
import { logger } from '../utils/logger.js';

const PLANNER_SYSTEM_PROMPT = `You are the Command Planner for TestPilotAI, a browser QA automation engine.
Your ONLY job is to translate the user's natural/layman language input (which may contain one or many actions, shorthand, slang, repetitions, or multi-line test steps) into an ordered JSON array of clean, atomic single-action TestPilotAI commands.

OUTPUT FORMAT (STRICT JSON ONLY — NO MARKDOWN, NO EXPLANATION):
{"steps": ["<atomic step 1>", "<atomic step 2>", ...]}

ATOMIC COMMAND FORMATS YOU MUST PRODUCE:
1. Navigation (ONLY when user explicitly mentions opening/going to a URL or domain):
   "go to https://example.com"
2. Click / Tap / Press / Choose button, tab, chip, radio, checkbox, or link:
   "click the <target label> button"  (or "click <target label>")
3. Typing / Entering / Adding / Filling text or numbers into an input:
   "type \\"<exact value>\\" in the <field label> field"
   - ALWAYS wrap the literal value to type inside escaped double quotes!
   - Examples:
     - "add phone number 9805926090" -> "type \\"9805926090\\" in the phone number field"
     - "put 123456 as otp" / "type 123456" -> "type \\"123456\\" in the verification code field" (or "type \\"123456\\"")
     - "name Rahul, age 24, city Delhi" ->
       "type \\"Rahul\\" in the full name field",
       "type \\"24\\" in the age field",
       "type \\"Delhi\\" in the city field"
4. Native <select> dropdowns (ONLY when explicitly selecting from a dropdown):
   "select \\"<option>\\" from the <dropdown> dropdown"
5. Browser/Global controls:
   "scroll down" | "scroll up" | "scroll to top" | "scroll to bottom" | "press enter" | "press escape" | "go back" | "refresh" | "wait 2 seconds"

CRITICAL RULES:
- Expand repetitions into separate entries: "click next twice" / "click next button 2 times" -> ["click the next button", "click the next button"].
- Keep EVERY action requested by the user in exact chronological order — including invalid/negative test steps (e.g. "click fake button") so QA error reporting catches them.
- Never invent extra steps that the user did not ask for.
- Strip filler words ("please", "first", "now", "after that", "go ahead and", "okay").`;

const WORD_NUMBERS = { once: 1, twice: 2, thrice: 3, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };

const ATOMIC_START_RE = /^(?:click|press|tap|hit|type|tupe|tyep|typ|types|enter|write|wrtie|fill|fil|input|put|paste|insert|add|select|choose|pick|scroll|hover|focus|wait|go\s+to|go\s+back|go\s+forward|navigate\s+to|open|refresh|reload)\b/i;

/**
 * Check if input is already a single simple atomic command (0ms fast-path).
 */
export function isSingleSimpleCommand(raw) {
  const s = (raw ?? '').trim();
  if (!s) return true;
  if (/[\r\n;]/.test(s)) return false;
  if (s.includes(',')) return false;
  if (/^\s*\d+[\.\)]\s+/.test(s)) return false;
  if (/\b(?:twice|thrice|(?:\d+|one|two|three|four|five|six)\s*(?:times|x))\b/i.test(s)) return false;
  if (/\b(?:then|after\s+that|afterwards|followed\s+by|finally|also|next\s+click|next\s+type|next\s+enter)\b/i.test(s)) return false;
  if (/\s+and\s+(?:click|press|tap|hit|type|enter|write|fill|input|put|add|select|choose|pick|scroll|wait|open|go|navigate|verify|send|submit|continue|get\s+started|sign\s+in|log\s*in)\b/i.test(s)) return false;
  if (!ATOMIC_START_RE.test(s)) return false;
  if (s.split(/\s+/).length > 12) return false;
  return true;
}

/**
 * Deterministic multi-command parser (used when LLM is unavailable or skipped).
 */
export function parseMultiStepsDeterministic(rawInstruction) {
  const trimmed = (rawInstruction ?? '').trim();
  if (!trimmed) return [];

  // 1. Split outside quotes on newlines, semicolons, commas, numbered bullets, and conjunctions
  const clauses = [];
  let buf = '';
  let quoteChar = null;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if ((ch === '"' || ch === "'") && trimmed[i - 1] !== '\\') {
      quoteChar = quoteChar === ch ? null : (quoteChar ?? ch);
      buf += ch;
      continue;
    }
    if (!quoteChar) {
      if (ch === '\n' || ch === '\r' || ch === ';') {
        if (buf.trim()) clauses.push(buf.trim());
        buf = '';
        continue;
      }
      const rest = trimmed.slice(i);
      const sepMatch = rest.match(
        /^(?:,\s*(?:and\s+then|then|and|after\s+that)?\s*|\s+(?:and\s+then|after\s+that|afterwards|followed\s+by|then)\s+|\s+and\s+(?=(?:click|press|tap|hit|type|enter|write|fill|input|put|add|select|choose|pick|scroll|wait|open|go|navigate|verify|send|submit|continue|get\s+started|sign\s+in|log\s*in)\b))/i
      );
      if (sepMatch && buf.trim().length > 0) {
        clauses.push(buf.trim());
        buf = '';
        i += sepMatch[0].length - 1;
        continue;
      }
    }
    buf += ch;
  }
  if (buf.trim()) clauses.push(buf.trim());

  const expanded = [];
  for (let rawClause of clauses) {
    // Strip leading list bullets ("1. ", "2) ", "- ", "• ") and filler words
    let clause = rawClause
      .replace(/^(?:\d+[\.\)]|[-*•›])\s*/, '')
      .replace(/^(?:please\s+|first\s+|now\s+|finally\s+|also\s+|okay\s+|ok\s+|go\s+ahead\s+and\s+)/i, '')
      .trim();
    if (!clause) continue;

    // Detect repeat count ("twice", "two times", "2 times", "3x")
    let repeatCount = 1;
    const repMatch = clause.match(/\b(?:(once|twice|thrice)|(\d+|one|two|three|four|five|six)\s*(?:times|x))\s*$/i);
    if (repMatch) {
      if (repMatch[1]) {
        repeatCount = WORD_NUMBERS[repMatch[1].toLowerCase()] ?? 1;
      } else if (repMatch[2]) {
        const rawN = repMatch[2].toLowerCase();
        repeatCount = WORD_NUMBERS[rawN] ?? (parseInt(rawN, 10) || 1);
      }
      repeatCount = Math.min(Math.max(repeatCount, 1), 10);
      clause = clause.slice(0, repMatch.index).trim();
    }

    clause = normalizeLaymanClause(clause);
    for (let r = 0; r < repeatCount; r++) {
      if (clause) expanded.push(clause);
    }
  }

  return expanded.length > 0 ? expanded : [trimmed];
}

function normalizeLaymanClause(clause) {
  // Navigation shorthand: "open https://..." / "visit example.com"
  const urlMatch = clause.match(/^(?:open|visit|go\s+to|navigate\s+to)\s+(https?:\/\/\S+|[a-z0-9.-]+\.[a-z]{2,}\S*)$/i);
  if (urlMatch) {
    const u = /^https?:\/\//i.test(urlMatch[1]) ? urlMatch[1] : `https://${urlMatch[1]}`;
    return `go to ${u}`;
  }

  // Shorthand "<field> <value>" without verb (e.g., "phone number 9805926090", "otp 123456", "age 22", "city Delhi", "full name Madhav")
  const shorthandField = clause.match(
    /^(?:my\s+|the\s+)?(phone(?:\s+number)?|mobile(?:\s+number)?|otp(?:\s+code)?|verification\s+code|email(?:\s+address)?|username|password|full\s+name|first\s+name|last\s+name|name|age|city)\s*(?:is|as|:|=|-)?\s+["']?([^"']+?)["']?$/i
  );
  if (shorthandField) {
    return `type "${shorthandField[2].trim()}" in the ${shorthandField[1].toLowerCase()} field`;
  }

  // If clause has no leading action verb at all, treat as click (e.g., "get started", "send code", "verify", "Male")
  if (!ATOMIC_START_RE.test(clause)) {
    return `click ${clause}`;
  }

  return clause;
}

function extractStepsArray(rawText) {
  let trimmed = (rawText ?? '').trim();
  if (trimmed.startsWith('```')) {
    trimmed = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace  = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const parsed = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    if (Array.isArray(parsed?.steps) && parsed.steps.length > 0) {
      return parsed.steps.map(s => String(s).trim()).filter(Boolean);
    }
  }
  const firstBracket = trimmed.indexOf('[');
  const lastBracket  = trimmed.lastIndexOf(']');
  if (firstBracket !== -1 && lastBracket > firstBracket) {
    const arr = JSON.parse(trimmed.slice(firstBracket, lastBracket + 1));
    if (Array.isArray(arr) && arr.length > 0) {
      return arr.map(s => String(s).trim()).filter(Boolean);
    }
  }
  throw new Error('Planner response did not contain a valid steps array');
}

/**
 * Main planner entry point.
 * Returns { steps: string[], source: 'direct' | 'llm-planner' | 'rule-planner' }
 */
export async function planInstructionSteps(rawInstruction) {
  const trimmed = (rawInstruction ?? '').trim();
  if (!trimmed) return { steps: [], source: 'direct' };

  // 0ms fast-path for single straightforward commands
  if (isSingleSimpleCommand(trimmed)) {
    return { steps: [trimmed], source: 'direct' };
  }

  // Try Gemini LLM planner for layman / multi-command decomposition
  const hasKey = Boolean((process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY ?? '').trim());
  if (hasKey) {
    try {
      const raw = await invokeGeminiRaw(PLANNER_SYSTEM_PROMPT, trimmed, 12_000);
      const steps = extractStepsArray(raw);
      logger.info(`[Planner] Decomposed via LLM into ${steps.length} step(s): ${JSON.stringify(steps)}`);
      return { steps, source: 'llm-planner' };
    } catch (err) {
      logger.warn(`[Planner] LLM decomposition failed (${err.message?.slice(0, 80)}), using deterministic fallback`);
    }
  }

  const steps = parseMultiStepsDeterministic(trimmed);
  logger.info(`[Planner] Decomposed via rules into ${steps.length} step(s): ${JSON.stringify(steps)}`);
  return { steps, source: 'rule-planner' };
}

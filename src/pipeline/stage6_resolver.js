// src/pipeline/stage6_resolver.js
// Stage 6 — LLM Semantic Resolution via Gemini Interactions API (@google/genai)
//
// Called ONLY after all cache layers, fast-paths, and Stage 5 heuristics fail.
// Uses ai.interactions.create({ model: "gemini-4-hydrogen", ... }) as primary,
// with automatic failover across sibling Gemini models on temporary 503/429 spikes.

import { GoogleGenAI } from '@google/genai';
import { SYSTEM_PROMPT } from '../prompts/system_prompt.js';
import { serializeCandidates } from '../utils/element_serializer.js';
import { logger } from '../utils/logger.js';

const PRIMARY_MODEL = process.env.GEMINI_MODEL ?? 'gemini-4-hydrogen';
const TEMPERATURE   = parseFloat(process.env.GEMINI_TEMPERATURE ?? '0');

const FALLBACK_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.7-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash',
];

let _client = null;
let _cachedKey = null;
const _cooldownUntil = new Map(); // model -> timestamp ms

function getClient() {
  const apiKey = (process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY ?? '').trim();
  if (!apiKey) throw new Error('GEMINI_API_KEY is not set in .env.');

  if (!_client || _cachedKey !== apiKey) {
    _client = new GoogleGenAI({ apiKey });
    _cachedKey = apiKey;
  }
  return _client;
}

function getOrderedModels() {
  const all = [PRIMARY_MODEL, ...FALLBACK_MODELS.filter(m => m !== PRIMARY_MODEL)];
  const now = Date.now();
  const ready = all.filter(m => (_cooldownUntil.get(m) ?? 0) <= now);
  const cooling = all.filter(m => (_cooldownUntil.get(m) ?? 0) > now);
  return [...ready, ...cooling];
}

function buildUserMessage(instruction, candidates, treeText) {
  return `INSTRUCTION: ${instruction}

CANDIDATES:
${serializeCandidates(candidates)}

TREE:
${treeText}`;
}

function extractJsonObject(raw) {
  let trimmed = (raw ?? '').trim();
  if (trimmed.startsWith('```')) {
    trimmed = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace  = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

export async function invokeGeminiRaw(systemInstruction, userMessage, timeoutMs = 15_000) {
  const ai = getClient();
  const models = getOrderedModels();
  let lastErr = null;

  for (const model of models) {
    try {
      const interaction = await ai.interactions.create(
        {
          model,
          system_instruction: systemInstruction,
          input: userMessage,
          generation_config: {
            temperature: TEMPERATURE,
          },
        },
        { timeout: timeoutMs, maxRetries: 0 }
      );
      if (model !== PRIMARY_MODEL) {
        logger.info(`[LLM] Resolved via fallback model "${model}" (${PRIMARY_MODEL} busy)`);
      }
      return interaction.output_text ?? '';
    } catch (err) {
      lastErr = err;
      const msg = err?.message ?? String(err);
      const isTransientOrUnsupported = /503|429|404|high demand|UNAVAILABLE|RESOURCE_EXHAUSTED|NOT_FOUND|timed out|abort/i.test(msg);
      if (isTransientOrUnsupported) {
        _cooldownUntil.set(model, Date.now() + 300_000);
        logger.warn(`Model "${model}" unavailable (${msg.slice(0, 80)}), trying next fallback...`, null, 6);
        continue;
      }
      throw err;
    }
  }

  throw lastErr ?? new Error('All Gemini models failed.');
}

async function invokeGeminiWithFallback(userMessage) {
  const raw = await invokeGeminiRaw(SYSTEM_PROMPT, userMessage, 15_000);
  return extractJsonObject(raw);
}

function validateResponse(parsed) {
  if (!parsed || typeof parsed !== 'object') throw new Error('Response is not a JSON object');
  const { match } = parsed;
  if (!['single','multiple','none'].includes(match)) throw new Error(`Invalid match type: "${match}"`);
  if (match === 'single') {
    if (!parsed.target_uid || typeof parsed.target_uid !== 'string') throw new Error('CASE A missing target_uid');
    if (typeof parsed.confidence !== 'number') throw new Error('CASE A missing confidence');
    if (!parsed.reason) throw new Error('CASE A missing reason');
  } else if (match === 'multiple') {
    if (!Array.isArray(parsed.candidates) || parsed.candidates.length < 2) throw new Error('CASE B needs ≥2 candidates');
    if (!parsed.disambiguation_hint) throw new Error('CASE B missing disambiguation_hint');
  } else if (match === 'none') {
    if (!parsed.reason) throw new Error('CASE C missing reason');
  }
  return parsed;
}

/**
 * Main Stage 6 resolver — calls Gemini Interactions API.
 * Returns parsed resolution plus rejected_uids[] for negative fingerprinting.
 */
export async function resolveElement(instruction, candidates, treeText, allElements = []) {
  logger.stage(6, `Resolving: "${instruction}" against ${candidates.length} candidates`);

  if (candidates.length === 0) {
    return { match: 'none', reason: 'No candidates provided.', confidence: 0.0 };
  }

  const userMessage = buildUserMessage(instruction, candidates, treeText);
  logger.debug('Calling Gemini Interactions API (Stage 6)', { model: PRIMARY_MODEL, candidates: candidates.length }, 6);

  let responseText;
  try {
    responseText = await invokeGeminiWithFallback(userMessage);
    logger.debug(`Raw Gemini response: ${responseText}`, null, 6);
  } catch (err) {
    logger.error(`LLM API call failed: ${err.message}`, null, 6);
    return { match: 'none', reason: `LLM API error: ${err.message}`, confidence: 0.0, rejected_uids: [] };
  }

  let parsed;
  try {
    parsed = JSON.parse(responseText);
    parsed = validateResponse(parsed);
  } catch (e) {
    logger.error(`Malformed LLM response: ${e.message}`, { responseText }, 6);
    return { match: 'none', reason: `Bad JSON: ${e.message}`, confidence: 0.0, rejected_uids: [] };
  }

  // Collect rejected UIDs: all candidates except the chosen one
  if (parsed.match === 'single') {
    const knownUids = new Set(candidates.map(c => c.uid));
    if (!knownUids.has(parsed.target_uid)) {
      const fallback = allElements.find(e => e.uid === parsed.target_uid);
      if (fallback) {
        parsed.confidence = Math.min(parsed.confidence ?? 0.82, 0.83);
        logger.warn(`UID ${parsed.target_uid} via tree-fallback — confidence capped at 0.83`, null, 6);
      } else {
        logger.error(`Unknown UID returned: ${parsed.target_uid}`, null, 6);
        return { match: 'none', reason: `Unknown UID: ${parsed.target_uid}`, confidence: 0.0, rejected_uids: candidates.map(c => c.uid) };
      }
    }
    // All non-chosen candidates are rejected
    parsed.rejected_uids = candidates.map(c => c.uid).filter(uid => uid !== parsed.target_uid);
    logger.stage(6, `✓ Resolved → ${parsed.target_uid} (confidence: ${parsed.confidence.toFixed(2)})`);
  } else if (parsed.match === 'multiple') {
    logger.stage(6, `⚠ Ambiguous — ${parsed.candidates.length} candidates. Hint: ${parsed.disambiguation_hint}`);
    parsed.rejected_uids = [];
  } else {
    logger.stage(6, `✗ No match — ${parsed.reason}`);
    parsed.rejected_uids = candidates.map(c => c.uid);
  }

  return parsed;
}

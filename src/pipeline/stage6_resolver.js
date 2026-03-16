// src/pipeline/stage6_resolver.js
// Stage 6 — LLM Semantic Resolution (LAST RESORT only)
//
// Called ONLY after all cache layers, fast-paths, and Stage 5 heuristics fail.
// Now explicitly requests:
//   1. rejected_uids[] — elements considered but rejected (for negative fingerprinting)
//   2. The LLM is instructed that confidence < 0.70 → return CASE C, not a guess

import { AzureChatOpenAI } from '@langchain/openai';
import { SYSTEM_PROMPT }    from '../prompts/system_prompt.js';
import { serializeCandidates } from '../utils/element_serializer.js';
import { logger } from '../utils/logger.js';

const MODEL       = process.env.OPENAI_MODEL       ?? 'gpt-4.1';
const TEMPERATURE = parseFloat(process.env.OPENAI_TEMPERATURE ?? '0');
const MAX_TOKENS  = parseInt(process.env.OPENAI_MAX_TOKENS    ?? '300', 10);

let _client = null;
function getClient() {
  if (!_client) {
    const apiKey = process.env.AZURE_OPENAI_GPT41_API_KEY;
    if (!apiKey) throw new Error('AZURE_OPENAI_GPT41_API_KEY is not set.');
    _client = new AzureChatOpenAI({
      modelName: MODEL, temperature: TEMPERATURE, topP: 1,
      frequencyPenalty: 0, presencePenalty: 0, timeout: 20000, maxRetries: 3,
      useResponsesApi: true,
      azureOpenAIApiInstanceName:   'qaby',
      azureOpenAIApiDeploymentName: 'gpt-4.1',
      azureOpenAIApiVersion:        'preview',
      azureOpenAIApiKey:             apiKey,
      azureOpenAIEndpoint: 'https://qaby.openai.azure.com/openai/v1/responses?api-version=preview',
    });
  }
  return _client;
}

function buildUserMessage(instruction, candidates, treeText) {
  return `INSTRUCTION: ${instruction}

CANDIDATES:
${serializeCandidates(candidates)}

TREE:
${treeText}`;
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
 * Main Stage 6 resolver — calls the LLM.
 * Returns parsed resolution plus rejected_uids[] for negative fingerprinting.
 */
export async function resolveElement(instruction, candidates, treeText, allElements = []) {
  logger.stage(6, `Resolving: "${instruction}" against ${candidates.length} candidates`);

  if (candidates.length === 0) {
    return { match: 'none', reason: 'No candidates provided.', confidence: 0.0 };
  }

  const userMessage = buildUserMessage(instruction, candidates, treeText);
  logger.debug('Calling Azure LLM (LLM call)', { model: MODEL, candidates: candidates.length }, 6);

  let responseText;
  try {
    const response = await getClient().invoke(
      [['system', SYSTEM_PROMPT], ['user', userMessage]],
      { response_format: { type: 'json_object' } }
    );
    responseText = typeof response.content === 'string'
      ? response.content
      : Array.isArray(response.content) && response.content[0]?.text
        ? response.content[0].text
        : JSON.stringify(response.content);
    logger.debug(`Raw LLM response: ${responseText}`, null, 6);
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

// src/pipeline/stage4_tree_builder.js
// Stage 4 — Element Hierarchy Tree serialization
// Produces the compact "PAGE └─ [uid] <tag>" text used by Stage 6 (GPT-4o Mini)

import { buildTreeText } from '../utils/element_serializer.js';
import { logger } from '../utils/logger.js';

/**
 * Build the compact text tree from the full element set.
 * The tree communicates container relationships to GPT-4o Mini.
 *
 * @param {Object[]} elements - All elements (from Stage 3)
 * @param {string}   rootLabel - Label for the root (default: 'PAGE')
 * @returns {string} Multi-line text tree
 */
export function buildHierarchyTree(elements, rootLabel = 'PAGE') {
  logger.stage(4, `Building hierarchy tree from ${elements.length} elements`);

  // Only include visible elements in the tree (hidden ones would confuse the LLM)
  const visible = elements.filter(e => e.visible !== false);
  const treeText = buildTreeText(visible, rootLabel);

  logger.debug('Hierarchy tree preview', { preview: treeText.substring(0, 400) }, 4);
  logger.stage(4, `Tree built: ${treeText.split('\n').length} lines`);

  return treeText;
}

/**
 * Build a TRIMMED tree containing only the candidates and their direct parents.
 * Reduces token usage sent to Stage 6 by ~80% vs the full tree.
 *
 * @param {Object[]} allElements   - Full element set
 * @param {Object[]} candidates    - The ≤15 candidate elements from Stage 5
 * @param {string}   rootLabel     - Label for the root
 * @returns {string} Compact trimmed tree text
 */
export function buildCandidateTree(allElements, candidates, rootLabel = 'PAGE') {
  const candidateUids = new Set(candidates.map(c => c.uid));

  // Collect the candidates + their direct parent UIDs
  const relevantUids = new Set(candidateUids);
  for (const c of candidates) {
    if (c.inside) relevantUids.add(c.inside);
  }

  // Trim: only keep elements whose uid is relevant
  const trimmed = allElements.filter(e => relevantUids.has(e.uid) && e.visible !== false);
  const treeText = buildTreeText(trimmed, rootLabel);
  const lines = treeText.split('\n').length;
  logger.debug(`[Tree Trim] Reduced from ${allElements.length} → ${trimmed.length} elements (${lines} lines)`, null, 4);
  return treeText;
}

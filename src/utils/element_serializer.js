// src/utils/element_serializer.js
// Converts raw extracted elements into compact JSON for Stage 6/7
// Fields with null/default values are OMITTED to save tokens (per spec)

/**
 * Serialize a raw element into a compact candidate object.
 * Only include fields that carry information — omit nulls and defaults.
 *
 * @param {Object} el - Raw element from Stage 2/3
 * @returns {Object} Compact candidate object
 */
// IMPROVEMENT 3: Tighter Candidate Serializer
export function serializeElement(el) {
  const out = {};

  // ALWAYS include
  out.uid = el.uid;
  out.tag = el.tag;

  // INCLUDE only if non-null and non-empty string
  if (el.aria_label && el.aria_label.trim() !== '') {
    out.aria_label = el.aria_label;
  } else if (el.text && el.text.trim() !== '') {
    out.text = el.text;
  }

  if (el.tag === 'input' && el.type && el.type.trim() !== '') out.type = el.type;
  if (el.inside_label && el.inside_label.trim() !== '') out.inside_label = el.inside_label;

  if (el.above) out.above = Array.isArray(el.above) ? el.above[0] : el.above;
  if (el.below) out.below = Array.isArray(el.below) ? el.below[0] : el.below;

  // INCLUDE only if value is FALSE
  if (el.visible === false) out.visible = false;
  if (el.enabled === false) out.enabled = false;
  if (el.clickable === false) out.clickable = false;

  return out;
}

/**
 * Serialize an array of elements to compact JSON string
 */
export function serializeCandidates(elements) {
  return JSON.stringify(elements.map(serializeElement), null, 2);
}

/**
 * Build a compact text tree from the element hierarchy
 * Format: PAGE\n└─ [uid] <tag> "label" [flags]
 */
export function buildTreeText(elements, rootLabel = 'PAGE') {
  if (!elements || elements.length === 0) return `${rootLabel}\n(empty)`;

  // Group by parent
  const byParent = new Map();
  byParent.set(null, []);
  for (const el of elements) {
    const parent = el.inside ?? null;
    if (!byParent.has(parent)) byParent.set(parent, []);
    byParent.get(parent).push(el);
  }

  const lines = [rootLabel];

  function renderNode(el, prefix = '', isLast = true) {
    const connector = isLast ? '└─' : '├─';
    const label = el.aria_label || el.text || el.placeholder || el.alt || '';
    const displayLabel = label ? `"${label.substring(0, 40)}"` : '(no label)';

    const flags = [];
    if (el.type) flags.push(`type:${el.type}`);
    if (el.role && el.role !== el.tag) flags.push(`role:${el.role}`);
    if (el.visible === false) flags.push('hidden');
    if (el.enabled === false) flags.push('disabled');
    if (el.aria_expanded !== undefined) flags.push(`aria-expanded:${el.aria_expanded}`);
    if (el.aria_checked  !== undefined) flags.push(`aria-checked:${el.aria_checked}`);
    if (el.aria_selected !== undefined) flags.push(`aria-selected:${el.aria_selected}`);
    const flagStr = flags.length > 0 ? ` [${flags.join(', ')}]` : '';

    lines.push(`${prefix}${connector} [${el.uid}] <${el.tag}> ${displayLabel}${flagStr}`);

    const children = byParent.get(el.uid) ?? [];
    const childPrefix = prefix + (isLast ? '   ' : '│  ');
    children.forEach((child, i) => renderNode(child, childPrefix, i === children.length - 1));
  }

  const roots = byParent.get(null) ?? [];
  roots.forEach((el, i) => renderNode(el, '', i === roots.length - 1));

  return lines.join('\n');
}

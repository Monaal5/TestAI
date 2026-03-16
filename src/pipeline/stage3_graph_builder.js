// src/pipeline/stage3_graph_builder.js
// Stage 3 — Spatial relationship graph computation
// Computes above/below/left_of/right_of/nearby for every extracted element

import { logger } from '../utils/logger.js';

const SPATIAL_RADIUS  = parseInt(process.env.SPATIAL_RADIUS_PX  ?? '150', 10);
const SPATIAL_ALIGN   = parseInt(process.env.SPATIAL_ALIGN_PX   ?? '200', 10);

/**
 * For each visible element, compute its spatial relationships to all others.
 * Mutates elements in-place, adding: above, below, left_of, right_of, nearby
 *
 * @param {Object[]} elements - Raw elements from Stage 2 (with position fields)
 * @returns {Object[]} Same array, mutated with spatial fields
 */
export function buildSpatialGraph(elements) {
  logger.stage(3, `Building spatial graph for ${elements.length} elements`);

  const visible = elements.filter(e => e.visible !== false);

  for (const el of visible) {
    el.above    = null;
    el.below    = null;
    el.left_of  = null;
    el.right_of = null;
    el.nearby   = [];

    let closestAbove    = { dist: Infinity, uid: null };
    let closestBelow    = { dist: Infinity, uid: null };
    let closestLeft     = { dist: Infinity, uid: null };
    let closestRight    = { dist: Infinity, uid: null };

    for (const other of visible) {
      if (other.uid === el.uid) continue;

      const dx = other.position_x - el.position_x;
      const dy = other.position_y - el.position_y;
      const dist = Math.sqrt(dx * dx + dy * dy);

      // ── Nearby (within SPATIAL_RADIUS) ─────────────────────────────────
      if (dist <= SPATIAL_RADIUS) {
        el.nearby.push(other.uid);
      }

      // ── Vertical alignment (dx within SPATIAL_ALIGN) ───────────────────
      if (Math.abs(dx) <= SPATIAL_ALIGN) {
        if (dy < 0 && Math.abs(dy) < closestAbove.dist) {
          // other is ABOVE el (other.y < el.y → dy is negative)
          closestAbove = { dist: Math.abs(dy), uid: other.uid };
        } else if (dy > 0 && dy < closestBelow.dist) {
          // other is BELOW el
          closestBelow = { dist: dy, uid: other.uid };
        }
      }

      // ── Horizontal alignment (dy within SPATIAL_ALIGN) ─────────────────
      if (Math.abs(dy) <= SPATIAL_ALIGN) {
        if (dx < 0 && Math.abs(dx) < closestLeft.dist) {
          // other is to the LEFT of el
          closestLeft = { dist: Math.abs(dx), uid: other.uid };
        } else if (dx > 0 && dx < closestRight.dist) {
          // other is to the RIGHT of el
          closestRight = { dist: dx, uid: other.uid };
        }
      }
    }

    if (closestAbove.uid)  el.above    = closestAbove.uid;
    if (closestBelow.uid)  el.below    = closestBelow.uid;
    if (closestLeft.uid)   el.left_of  = closestLeft.uid;
    if (closestRight.uid)  el.right_of = closestRight.uid;
  }

  logger.stage(3, 'Spatial graph built');
  return elements;
}

/**
 * Patch the graph with a diff of changed elements (used by MutationObserver)
 * Only recomputes spatial relationships for affected elements + their neighbors.
 *
 * @param {Object[]} allElements  - Current full element array (mutated)
 * @param {string[]} changedUids  - UIDs of elements that changed
 */
export function patchGraph(allElements, changedUids) {
  if (!changedUids || changedUids.length === 0) return;
  logger.debug(`Patching graph for ${changedUids.length} changed UIDs`, null, 3);

  const changedSet = new Set(changedUids);
  const visible = allElements.filter(e => e.visible !== false);

  // For changed elements + their prior neighbors, re-run spatial computation
  const toRecompute = visible.filter(e =>
    changedSet.has(e.uid) ||
    (e.nearby && e.nearby.some(uid => changedSet.has(uid))) ||
    changedSet.has(e.above) || changedSet.has(e.below) ||
    changedSet.has(e.left_of) || changedSet.has(e.right_of)
  );

  for (const el of toRecompute) {
    el.above   = null; el.below   = null;
    el.left_of = null; el.right_of = null;
    el.nearby  = [];
    for (const other of visible) {
      if (other.uid === el.uid) continue;
      const dx = other.position_x - el.position_x;
      const dy = other.position_y - el.position_y;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist <= SPATIAL_RADIUS) el.nearby.push(other.uid);
      if (Math.abs(dx) <= SPATIAL_ALIGN) {
        if (dy < 0 && Math.abs(dy) < (el._aD ?? Infinity)) { el.above   = other.uid; el._aD = Math.abs(dy); }
        if (dy > 0 && dy           < (el._bD ?? Infinity)) { el.below   = other.uid; el._bD = dy; }
      }
      if (Math.abs(dy) <= SPATIAL_ALIGN) {
        if (dx < 0 && Math.abs(dx) < (el._lD ?? Infinity)) { el.left_of  = other.uid; el._lD = Math.abs(dx); }
        if (dx > 0 && dx           < (el._rD ?? Infinity)) { el.right_of = other.uid; el._rD = dx; }
      }
    }
    delete el._aD; delete el._bD; delete el._lD; delete el._rD;
  }
}

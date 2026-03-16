// src/utils/uid_generator.js
// Generates stable, hash-scoped UIDs in "el_XXXX" format

import { createHash } from 'crypto';

const collisionMap = new Map();
const backingMap = new Map(); // stableKey -> uid

// IMPROVEMENT 1: Hash-Based Stable UIDs
export function resetUIDRegistry() {
  collisionMap.clear();
  backingMap.clear();
}

// IMPROVEMENT 1: Hash-Based Stable UIDs
export function generateUID(element) {
  const tag = element.tag || '';
  const ariaLabel = element.aria_label || '';
  const posX = Math.round((element.position_x || 0) / 50);
  const posY = Math.round((element.position_y || 0) / 50);
  const insideLabel = element.inside_label || '';

  const inputStr = `${tag}${ariaLabel}${posX}${posY}${insideLabel}`;
  const hash = createHash('md5').update(inputStr).digest('hex').substring(0, 8);
  
  let uid = `el_${hash}`;
  if (collisionMap.has(uid)) {
    const count = collisionMap.get(uid) + 1;
    collisionMap.set(uid, count);
    uid = `${uid}_${count}`;
  } else {
    collisionMap.set(uid, 1);
  }

  if (element._stableKey) {
    backingMap.set(element._stableKey, uid);
  }

  return uid;
}

/** Get a UID by stable key (for background mutation observer compat) */
export function getUid(stableKey) {
  return backingMap.get(stableKey) || null;
}

/** Get a UID by stable key (returns null if not seen yet) */
export function lookupUid(stableKey) {
  return backingMap.get(stableKey) ?? null;
}

/** Get all uid->key pairs for reference */
export function getAllUids() {
  return Object.fromEntries(backingMap);
}

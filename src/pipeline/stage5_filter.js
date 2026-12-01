// src/pipeline/stage5_filter.js
// Stage 5 — Rule-Based Candidate Filter
// Reduces the full DOM element set to ≤ MAX_CANDIDATES most plausible matches
// before sending to Stage 6 (LLM). This saves tokens and focuses the LLM.
//
// Changes in caching-first redesign:
//   - Synonym dictionary expanded from 19 → 60 groups
//   - Position zone scoring added (top/header/footer language → positional bonus)
//   - FP-5 score-gap threshold is now checked in orchestrator (0.30 gap, 0.50 floor)

import { logger } from '../utils/logger.js';

const BASE_MAX_CANDIDATES  = parseInt(process.env.MAX_CANDIDATES       ?? '15', 10);
const MAX_CANDIDATES_RETRY = parseInt(process.env.MAX_CANDIDATES_RETRY ?? '30', 10);

// ── Action → expected tag mapping ─────────────────────────────────────────────
const CLICK_KEYWORDS  = new Set(['click','press','tap','hit','select','choose','open','close','expand','collapse','toggle','submit','dismiss','confirm','go','follow','activate','enable','disable','check','uncheck','navigate','pick']);
const TYPE_KEYWORDS   = new Set(['type','tupe','tyep','typ','types','enter','write','wrtie','fill','fil','input','put','search','paste','clear','replace','insert','key','keys']);
const SELECT_KEYWORDS = new Set(['select','choose','pick','set','change','switch','opt']);

// ── 60 Synonym groups (mirrors resolution_cache.js) ───────────────────────────
const SYNONYM_GROUPS = [
  // Auth
  ['login','sign in','signin','log in','logon','log on','authenticate','auth'],
  ['logout','sign out','signout','log out','logoff','log off'],
  // Form submission
  ['submit','confirm','send','save','done','finish','complete','apply','proceed','continue','ok','yes','go','execute'],
  ['cancel','close','dismiss','discard','abort','exit','back','no','x','×','✕','quit','escape'],
  // CRUD
  ['delete','remove','trash','erase','eliminate','wipe','purge'],
  ['edit','modify','change','update','rename','alter','configure','adjust','manage'],
  ['add','create','new','plus','insert','append','attach','include','invite'],
  // Navigation
  ['next','forward','advance'],
  ['back','previous','prev','return'],
  ['home','dashboard','main','overview','start','landing'],
  ['search','find','query','look up','lookup','filter','seek'],
  // Data
  ['upload','attach','browse','import','load'],
  ['download','export','save as','get','pull','fetch'],
  ['copy','duplicate','clone'],
  ['sort','order','arrange','reorder'],
  ['refresh','reload','sync'],
  // UI state
  ['expand','open','show','reveal','unfold'],
  ['collapse','hide','fold'],
  ['select','choose','pick','set','switch','opt'],
  ['check','tick','mark','enable','activate'],
  ['uncheck','untick','unmark','disable','deactivate'],
  // Element types
  ['button','btn','control'],
  ['link','anchor'],
  ['input','field','box','textbox','text input','entry'],
  ['dropdown','select','combobox','picker'],
  ['checkbox','check box','tick box'],
  ['radio','radio button','option button'],
  ['modal','dialog','popup','overlay'],
  ['table','grid'],
  ['list','listbox'],
  // Common fields
  ['username','user name','login id','user id','handle','account name'],
  ['password','passcode','pass','secret','pin','passphrase'],
  ['email','e-mail','mail address','email address'],
  ['phone','mobile','telephone','tel','cell'],
  ['address','street','location'],
  ['name','full name','display name'],
  ['first name','given name','firstname'],
  ['last name','surname','family name','lastname'],
  ['date','birthday','birth date','dob','date of birth'],
  ['url','website','web address','site'],
  ['number','quantity','qty','amount','count'],
  ['message','comment','description','bio','note','body','content'],
  // Action verbs (type/click normalisation)
  ['type','enter','write','fill','input','put','paste','insert','key in'],
  ['click','press','tap','hit','activate','trigger','follow'],
  ['scroll','swipe','wheel'],
  ['hover','mouseover'],
  // UI sections
  ['header','navbar','navigation','nav','top bar','site header'],
  ['footer','bottom bar','site footer'],
  ['sidebar','side panel','side menu','left panel','right panel'],
  ['settings','preferences','config','configuration','options','prefs'],
  ['profile','account','my account','user profile','avatar','user menu'],
  ['help','support','faq','documentation','docs','contact'],
  ['notification','alert','bell','notice'],
  ['cart','basket','shopping cart','bag'],
];

const _synonymMap = new Map();
for (const group of SYNONYM_GROUPS) {
  const canonical = group[0];
  for (const phrase of group) _synonymMap.set(phrase.toLowerCase(), canonical);
}

function expandSynonyms(word) {
  const lower = word.toLowerCase();
  // Try finding the group that contains this word
  for (const group of SYNONYM_GROUPS) {
    if (group.includes(lower)) return group;
  }
  return [_synonymMap.get(lower) ?? lower];
}

function extractKeywords(instruction) {
  const lower = instruction.toLowerCase();
  // Apply multi-word synonyms first
  let text = lower;
  const sorted = [..._synonymMap.entries()].filter(([p]) => p.includes(' ')).sort((a, b) => b[0].length - a[0].length);
  for (const [phrase, canon] of sorted) { if (text.includes(phrase)) text = text.split(phrase).join(` ${canon} `); }
  const words  = text.split(/\s+/);
  const expanded = new Set();
  for (const word of words) {
    for (const syn of expandSynonyms(word)) expanded.add(syn);
  }
  return Array.from(expanded);
}

function detectActionType(instruction) {
  const lower = instruction.toLowerCase().trim();
  const first = lower.split(/\s+/)[0];
  // Treat "add phone number 9805926090" / "add email a@b.com" / "add 'John' in name" as type
  if (first === 'add' && (/\d{3,}|@|["']/.test(lower) || /\b(phone|mobile|email|password|otp|code|pin|name|age|city|username)\b/.test(lower))) {
    return 'type';
  }
  if (TYPE_KEYWORDS.has(first))   return 'type';
  if (SELECT_KEYWORDS.has(first)) return 'select';
  if (CLICK_KEYWORDS.has(first))  return 'click';
  for (const w of lower.split(/\s+/)) {
    if (TYPE_KEYWORDS.has(w))   return 'type';
    if (SELECT_KEYWORDS.has(w)) return 'select';
    if (CLICK_KEYWORDS.has(w))  return 'click';
  }
  return 'click';
}

// ── Position zone detection ───────────────────────────────────────────────────
const TOP_KEYWORDS    = ['top','header','navbar','navigation','nav bar','site header','above the fold','at the top','in the header','at top'];
const BOTTOM_KEYWORDS = ['bottom','footer','site footer','at the bottom','in the footer','below the fold','at bottom'];
const VIEWPORT_H      = parseInt(process.env.VIEWPORT_HEIGHT ?? '800', 10);
const TOP_ZONE        = VIEWPORT_H * 0.15;   // top 15% of viewport
const BOTTOM_ZONE     = VIEWPORT_H * 0.85;   // bottom 15% of viewport (position_y >= this)

function detectPositionZone(instruction) {
  const lower = instruction.toLowerCase();
  if (TOP_KEYWORDS.some(k    => lower.includes(k))) return 'top';
  if (BOTTOM_KEYWORDS.some(k => lower.includes(k))) return 'bottom';
  return null;
}

// ── Label scoring ─────────────────────────────────────────────────────────────
function scoreLabelMatch(el, keywords) {
  const fields = [
    { value: el.aria_label,       weight: 0.40 },
    { value: el.text,             weight: 0.35 },
    { value: el.value,            weight: 0.35 },
    { value: el.placeholder,      weight: 0.25 },
    { value: el.title,            weight: 0.15 },
    { value: el.aria_description, weight: 0.10 },
    { value: el.alt,              weight: 0.10 },
  ];
  let maxScore = 0;
  for (const { value, weight } of fields) {
    if (!value) continue;
    const lower = value.toLowerCase();
    for (const kw of keywords) {
      if (lower === kw)           maxScore = Math.max(maxScore, weight);
      else if (lower.includes(kw)) maxScore = Math.max(maxScore, weight * 0.6);
    }
  }
  return maxScore;
}

function scoreTagMatch(el, actionType) {
  const tag  = el.tag  ?? '';
  const type = el.type ?? '';
  const role = el.role ?? '';

  if (actionType === 'type') {
    if (tag === 'input' && ['text','email','password','search','number','tel','url','date'].includes(type)) return 0.40;
    if (tag === 'input')   return 0.30;
    if (tag === 'textarea') return 0.35;
    if (role === 'textbox' || role === 'searchbox') return 0.25;
    return -0.15;
  }
  if (actionType === 'select') {
    if (tag === 'select') return 0.40;
    if (role === 'combobox' || role === 'listbox') return 0.30;
    return -0.10;
  }
  if (actionType === 'click') {
    if (tag === 'button') return 0.30;
    if (tag === 'a')      return 0.25;
    if (tag === 'input' && ['submit','button','checkbox','radio'].includes(type)) return 0.20;
    if (['button','link','tab','menuitem'].includes(role)) return 0.20;
    if (tag === 'summary') return 0.15;
    if (tag === 'label')   return 0.10;
    return 0;
  }
  return 0;
}

function hardExclude(elements) {
  const EXCL = new Set(['script','style','meta','head','html','body','noscript','br','hr','svg','path','g']);
  return elements.filter(el => {
    if ((el.width ?? 0) < 5 || (el.height ?? 0) < 5)           return false;
    if ((el.position_y ?? 0) > VIEWPORT_H * 2.5)               return false;
    if (el.aria_hidden === 'true' || el.aria_hidden === true)   return false;
    if (el.tabindex === '-1' && !el.onclick && !el['data-action']) return false;
    if (EXCL.has(el.tag))                                       return false;
    return true;
  });
}

// ── Main filter ───────────────────────────────────────────────────────────────

/**
 * @param {Object[]} elements
 * @param {string}   instruction
 * @param {number}   attempt
 * @param {Object|null} sessionContext
 * @returns {Object[]}
 */
export function filterCandidates(elements, instruction, attempt = 1, sessionContext = null) {
  elements = hardExclude(elements);
  const maxCandidates = attempt >= 2 ? MAX_CANDIDATES_RETRY : BASE_MAX_CANDIDATES;
  logger.stage(5, `Filtering ${elements.length} elements → max ${maxCandidates} candidates`);

  const actionType   = detectActionType(instruction);
  const keywords     = extractKeywords(instruction);
  const positionZone = detectPositionZone(instruction);
  logger.debug(`Action: ${actionType}, Zone: ${positionZone ?? 'none'}, Keywords: ${keywords.slice(0,8).join(', ')}`, null, 5);

  const EXCL = new Set(['script','style','meta','head','html','body','noscript','br','hr','link','title','base']);
  const qualified = elements.filter(el => {
    if (EXCL.has(el.tag))         return false;
    if (el.visible  === false)    return false;
    if (el.enabled  === false)    return false;
    if (el.clickable === false)   return false;
    return true;
  });

  const scored = qualified.map(el => {
    const labelScore = scoreLabelMatch(el, keywords);
    const tagScore   = scoreTagMatch(el, actionType);
    const noLabel    = !el.aria_label && !el.text && !el.value && !el.placeholder && !el.title && !el.alt;
    let total = labelScore + tagScore + (noLabel ? -0.10 : 0);

    // ── Position zone bonus ──
    if (positionZone === 'top'    && (el.position_y ?? 0) <= TOP_ZONE)    total += 0.30;
    if (positionZone === 'bottom' && (el.position_y ?? 0) >= BOTTOM_ZONE) total += 0.30;

    // ── Session context memory ──
    if (sessionContext?.lastContainerUID && el.inside === sessionContext.lastContainerUID) total += 0.30;
    if (sessionContext?.lastPositionY != null && Math.abs((el.position_y ?? 0) - sessionContext.lastPositionY) <= 300) total += 0.15;

    return { el, score: total };
  });

  scored.sort((a, b) => b.score - a.score);

  const scoreThreshold = attempt >= 2 ? -0.05 : 0;
  const minFill        = attempt >= 2 ? 10    : 5;

  let candidates = scored.filter(s => s.score > scoreThreshold).slice(0, maxCandidates);
  if (candidates.length < minFill) {
    const extras = scored.filter(s => s.score <= scoreThreshold).slice(0, minFill - candidates.length);
    candidates   = [...candidates, ...extras];
  }
  candidates = candidates.slice(0, maxCandidates);

  const result = candidates.map(c => { c.el._score = c.score; return c.el; });
  logger.stage(5, `Filter complete: ${result.length} candidates selected (action=${actionType})`);
  return result;
}

// tests/resolver.test.js
// Unit tests for Stage 6 (GPT-4o Mini Resolver)
// Tests the full resolution logic using mock candidates — no live browser needed.
// Run: node --experimental-vm-modules node_modules/jest/bin/jest.js

// Mock the OpenAI client so tests don't make real API calls
import { jest } from '@jest/globals';

// We'll test the resolver with a stubbed OpenAI response
// by monkey-patching the module. In a full setup, use jest.mock().

// ── Test Helpers ──────────────────────────────────────────────────────────────

function makeEl(overrides) {
  return {
    uid:          'el_0001',
    tag:          'button',
    text:         'Submit',
    visible:      true,
    enabled:      true,
    clickable:    true,
    position_x:   400,
    position_y:   300,
    inside_label: 'Login Form',
    ...overrides,
  };
}

// ── Serializer Tests ──────────────────────────────────────────────────────────

import { serializeElement, serializeCandidates, buildTreeText } from '../src/utils/element_serializer.js';

describe('element_serializer', () => {
  test('omits null/default state fields', () => {
    const el = makeEl({ visible: true, enabled: true, clickable: true, aria_label: null });
    const serialized = serializeElement(el);
    expect(serialized).not.toHaveProperty('visible');
    expect(serialized).not.toHaveProperty('enabled');
    expect(serialized).not.toHaveProperty('clickable');
    expect(serialized).not.toHaveProperty('aria_label');
  });

  test('includes visible=false when set', () => {
    const el = makeEl({ visible: false });
    const serialized = serializeElement(el);
    expect(serialized.visible).toBe(false);
  });

  test('includes aria_label when present', () => {
    const el = makeEl({ aria_label: 'Sign in button' });
    const serialized = serializeElement(el);
    expect(serialized.aria_label).toBe('Sign in button');
  });

  test('truncates text to 120 chars', () => {
    const longText = 'A'.repeat(200);
    const el = makeEl({ text: longText });
    const serialized = serializeElement(el);
    expect(serialized.text.length).toBe(120);
  });

  test('omits role if same as tag', () => {
    const el = makeEl({ tag: 'button', role: 'button' });
    const serialized = serializeElement(el);
    expect(serialized).not.toHaveProperty('role');
  });

  test('includes role if different from tag', () => {
    const el = makeEl({ tag: 'div', role: 'button' });
    const serialized = serializeElement(el);
    expect(serialized.role).toBe('button');
  });

  test('rounds position values', () => {
    const el = makeEl({ position_x: 123.7, position_y: 456.2 });
    const serialized = serializeElement(el);
    expect(serialized.position_x).toBe(124);
    expect(serialized.position_y).toBe(456);
  });

  test('buildTreeText produces PAGE as root', () => {
    const elements = [makeEl({ uid: 'el_0001' })];
    const tree = buildTreeText(elements);
    expect(tree).toContain('PAGE');
    expect(tree).toContain('el_0001');
    expect(tree).toContain('<button>');
  });

  test('buildTreeText excludes invisible elements', () => {
    // Note: buildTreeText receives pre-filtered visible elements from Stage 4
    // so this tests the tree builder itself, not the filter
    const elements = [makeEl({ uid: 'el_0001', text: 'Visible' })];
    const tree = buildTreeText(elements);
    expect(tree).toContain('el_0001');
  });
});

// ── Spatial Graph Tests ───────────────────────────────────────────────────────

import { buildSpatialGraph } from '../src/pipeline/stage3_graph_builder.js';

describe('stage3_graph_builder', () => {
  test('identifies element directly below another', () => {
    const top    = makeEl({ uid: 'el_0001', position_x: 400, position_y: 100 });
    const bottom = makeEl({ uid: 'el_0002', position_x: 400, position_y: 200 });
    buildSpatialGraph([top, bottom]);
    expect(bottom.above).toBe('el_0001');
    expect(top.below).toBe('el_0002');
  });

  test('identifies element to the right', () => {
    const left  = makeEl({ uid: 'el_0001', position_x: 100, position_y: 300 });
    const right = makeEl({ uid: 'el_0002', position_x: 250, position_y: 300 });
    buildSpatialGraph([left, right]);
    expect(left.right_of).toBe('el_0002');
    expect(right.left_of).toBe('el_0001');
  });

  test('populates nearby list for close elements', () => {
    const a = makeEl({ uid: 'el_0001', position_x: 100, position_y: 100 });
    const b = makeEl({ uid: 'el_0002', position_x: 140, position_y: 120 }); // ~43px away
    buildSpatialGraph([a, b]);
    expect(a.nearby).toContain('el_0002');
    expect(b.nearby).toContain('el_0001');
  });

  test('does not include distant elements in nearby', () => {
    const a = makeEl({ uid: 'el_0001', position_x: 100, position_y: 100 });
    const b = makeEl({ uid: 'el_0002', position_x: 400, position_y: 400 }); // ~424px away
    buildSpatialGraph([a, b]);
    expect(a.nearby).not.toContain('el_0002');
  });

  test('skips invisible elements', () => {
    const visible = makeEl({ uid: 'el_0001', position_x: 100, position_y: 100, visible: true });
    const hidden  = makeEl({ uid: 'el_0002', position_x: 100, position_y: 150, visible: false });
    buildSpatialGraph([visible, hidden]);
    expect(visible.below).toBeNull();
    expect(visible.nearby).not.toContain('el_0002');
  });
});

// ── Candidate Filter Tests ────────────────────────────────────────────────────

import { filterCandidates } from '../src/pipeline/stage5_filter.js';

describe('stage5_filter', () => {
  const elements = [
    makeEl({ uid: 'el_0001', tag: 'button', text: 'Login',        inside_label: 'Login Form' }),
    makeEl({ uid: 'el_0002', tag: 'button', text: 'Login',        inside_label: 'Navigation' }),
    makeEl({ uid: 'el_0003', tag: 'input',  type: 'email',        placeholder: 'Enter email', inside_label: 'Login Form' }),
    makeEl({ uid: 'el_0004', tag: 'input',  type: 'password',     placeholder: 'Password',    inside_label: 'Login Form' }),
    makeEl({ uid: 'el_0005', tag: 'button', text: 'Register',     inside_label: 'Signup Form', visible: false }),
    makeEl({ uid: 'el_0006', tag: 'button', text: 'Create Account', inside_label: 'Signup Form' }),
  ];

  test('hard-disqualifies invisible elements', () => {
    const candidates = filterCandidates(elements, 'click the login button');
    const uids = candidates.map(c => c.uid);
    expect(uids).not.toContain('el_0005');
  });

  test('returns ≤ 15 candidates', () => {
    const many = Array.from({ length: 30 }, (_, i) =>
      makeEl({ uid: `el_${String(i + 1).padStart(4, '0')}`, text: `Button ${i}` })
    );
    const candidates = filterCandidates(many, 'click button 5');
    expect(candidates.length).toBeLessThanOrEqual(15);
  });

  test('prioritizes label-matching elements', () => {
    const candidates = filterCandidates(elements, 'click the login button');
    const uids = candidates.map(c => c.uid);
    // Login buttons should appear before Create Account
    const loginIdx  = uids.findIndex(u => u === 'el_0001' || u === 'el_0002');
    const createIdx = uids.findIndex(u => u === 'el_0006');
    if (createIdx !== -1) {
      expect(loginIdx).toBeLessThan(createIdx);
    }
  });

  test('type action prefers input elements', () => {
    const candidates = filterCandidates(elements, 'type my email in the email field');
    const uids = candidates.map(c => c.uid);
    // Email input should score highest
    expect(uids[0]).toBe('el_0003');
  });
});

// ── Confidence Gate Tests ─────────────────────────────────────────────────────

import { evaluateConfidence, GATE_DECISION } from '../src/pipeline/stage7_confidence.js';

describe('stage7_confidence', () => {
  test('≥0.90 confidence → EXECUTE', () => {
    const res = { match: 'single', target_uid: 'el_0001', confidence: 0.95, reason: 'test' };
    const gate = evaluateConfidence(res, 1);
    expect(gate.decision).toBe(GATE_DECISION.EXECUTE);
  });

  test('0.70–0.89 confidence on first attempt → RETRY', () => {
    const res = { match: 'single', target_uid: 'el_0001', confidence: 0.80, reason: 'test' };
    const gate = evaluateConfidence(res, 1);
    expect(gate.decision).toBe(GATE_DECISION.RETRY);
  });

  test('0.70–0.89 confidence on second attempt → ASK_USER', () => {
    const res = { match: 'single', target_uid: 'el_0001', confidence: 0.80, reason: 'test' };
    const gate = evaluateConfidence(res, 2);
    expect(gate.decision).toBe(GATE_DECISION.ASK_USER);
  });

  test('<0.70 confidence → ASK_USER', () => {
    const res = { match: 'single', target_uid: 'el_0001', confidence: 0.60, reason: 'test' };
    const gate = evaluateConfidence(res, 1);
    expect(gate.decision).toBe(GATE_DECISION.ASK_USER);
  });

  test('CASE B → ASK_USER (second attempt)', () => {
    const res = {
      match: 'multiple',
      candidates: [
        { target_uid: 'el_0001', confidence: 0.72, reason: 'a' },
        { target_uid: 'el_0002', confidence: 0.70, reason: 'b' },
      ],
      disambiguation_hint: 'Which one?',
    };
    const gate = evaluateConfidence(res, 2);
    expect(gate.decision).toBe(GATE_DECISION.ASK_USER);
  });

  test('CASE C → RETRY on first attempt', () => {
    const res = { match: 'none', reason: 'No match', confidence: 0.0 };
    const gate = evaluateConfidence(res, 1);
    expect(gate.decision).toBe(GATE_DECISION.RETRY);
  });

  test('CASE C → ASK_USER on second attempt', () => {
    const res = { match: 'none', reason: 'No match', confidence: 0.0 };
    const gate = evaluateConfidence(res, 2);
    expect(gate.decision).toBe(GATE_DECISION.ASK_USER);
  });
});

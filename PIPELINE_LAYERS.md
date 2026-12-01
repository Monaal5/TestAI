# TestPilotAI — Pipeline Layers Explained

> **A trace-level walkthrough of every layer that runs on each instruction.**
> Cross-referenced with real log output so you can see exactly what fires and why.

---

## Table of Contents

1. [How a Step Begins — WebSocket + Orchestrator Entry](#0-how-a-step-begins)
2. [Global Action Fast-Path](#L0-global-action-fast-path)
3. [Background Service — MutationObserver](#SBG-background-service)
4. [Stage 1 — Browser Control](#S1-browser-control)
5. [Stage 2 — DOM Extraction](#S2-dom-extraction)
6. [Stage 3 — Spatial Graph Builder](#S3-spatial-graph)
7. [Stage 4 — Hierarchy Tree Builder](#S4-hierarchy-tree)
8. [Stage 5 — Candidate Filter](#S5-candidate-filter)
9. [Stage 6 — Resolution Engine (13-Level Hierarchy)](#S6-resolution-engine)
10. [Stage 7 — Confidence Gating](#S7-confidence-gating)
11. [Stage 8 — Pre-Execution Validator](#S8-pre-execution-validator)
12. [Stage 9 — Action Executor](#S9-action-executor)
13. [Post-Execution — Cache Propagation & Spatial Pre-Warming](#post-execution)
14. [Resolution Source Tags in Log Output](#resolution-source-tags)
15. [Step Timing Breakdown (from real logs)](#timing-breakdown)

---

## ⚡ Quick Decision Flow (Per Step)

> Read this first. Every instruction follows this exact path — top to bottom, first hit wins.

```
Every step
    │
    ▼
 Global action? (hit enter / scroll / go back / …)
    │ YES → execute immediately, skip everything below
    │ NO
    ▼
 MutationObserver: structuralMutationCount == 0?
    │                              │
    │ YES (DOM unchanged)          │ NO (DOM changed)
    │ REUSE cached snapshot        │ Run S2 → S3 → S4 fresh
    │                              │
    └──────────────┬───────────────┘
                   ▼
        Resolution chain (first hit wins, rest skipped):
        ──────────────────────────────────────────────
        L1    → Failure cache           (known bad instruction → skip LLM)
        FP-0  → HTML semantic type      (password/email/search keyword match)
        L1A   → Session cache           (in-memory, current run)
        L1B   → URL disk cache          (persisted, past runs on same URL)
        L2A   → Cross-URL pattern lib   (fingerprint match, any URL)
        L2B   → Domain fingerprint      (fingerprint match, same domain)
        L4A   → Vector instruction idx  (cosine ≥ 0.87, paraphrase match)
        L4B   → Vector element label    (cosine ≥ 0.80, unique winner)
        FP-3  → Exact text/button match
        FP-4  → Single candidate
        FP-5  → Score gap heuristic     (top ≥ 0.50, gap ≥ 0.30)
        FP-6  → Ordinal / positional    (first/last/second …)
        FP-7  → Label word coverage     (≥ 50% words match)
        L7    → LLM (Azure GPT-4o Mini) ← last resort only
                   ▼
            S7 Confidence Gate
           (EXECUTE / RETRY / ASK_USER)
                   ▼ EXECUTE
            S8 Live DOM validation
                   ▼ passed
            S9 Action execution
                   ▼
            Post-execution cache write-back + spatial pre-warm
```

> **Key rule:** S2–S4 only run when the DOM has structurally changed. The L/FP layers are tried in strict order — the first one that gets a confident hit short-circuits everything below it.

---

## 0 — How a Step Begins

```
[WS] Client connected
```

Every automation session starts with a WebSocket connection from the client.
`server/` receives the connection and drives `runStep()` from `src/orchestrator.js`
for each instruction the client sends.

**What the orchestrator does first:**

```
18:44:33.403 [INF] ──────────────────────────────────────────────────────
18:44:33.404 [INF] Step: "type xyz in username"
```

1. Prints a visual separator + the raw instruction string.
2. Records `startTime = Date.now()`.
3. Checks that a browser page is currently open (throws if not).
4. Runs the **Global Action fast-path** before touching the DOM at all.

---

## L0 — Global Action Fast-Path

**File:** `src/orchestrator.js → handleGlobalAction()`

Some instructions require no element — they operate on the whole page.
These are matched with regex before any DOM work and bypass all 9 stages.

| Pattern matched | Action dispatched |
|---|---|
| `hit enter`, `press enter`, `press return` | `page.keyboard.press('Enter')` |
| `scroll down / up` | `page.evaluate(() => window.scrollBy(...))` |
| `scroll to top / bottom` | `page.evaluate(() => window.scrollTo(...))` |
| `go back`, `navigate back` | `page.goBack()` |
| `go forward` | `page.goForward()` |
| `refresh`, `reload`, `f5` | `page.reload({ waitUntil: 'networkidle' })` |
| `wait N seconds` | `page.waitForTimeout(ms)` |
| `take screenshot` | `page.screenshot(...)` |
| `press escape`, `press tab`, `press space` | `page.keyboard.press(key)` |

**From logs:**

```
18:47:57.196 [INF] Step: "hit enter"
18:47:57.331 [INF] Step done (GLOBAL ACTION) in 136ms
```

All 9 stages are **completely skipped**. The step completes in ~136 ms (just keyboard latency).

> **DOM snapshot is cleared** after `goBack`, `goForward`, `reload`, and `pressEnter`
> because those actions may trigger full page navigations.

---

## SBG — Background Service (MutationObserver)

**File:** `src/background/mutation_observer.js`

```
18:44:16.837 [INF] [SBG]  MutationObserver background service starting
18:44:16.868 [INF] [SBG]  MutationObserver active — watching for DOM changes
```

This service runs independently in the browser context, injected once per page load.
It is **not part of the 9-stage pipeline** — it runs in the background between steps.

**What it does:**

- Observes `document.body` for `childList` and `subtree` mutations.
- Counts **structural mutations** (nodes added/removed) as `structuralMutationCount`.
- The orchestrator reads this counter to decide if the DOM snapshot is still valid.

**Why it matters (DOM snapshot reuse — Layer 5):**

```
structuralMutationCount() === 0  →  reuse cached snapshot (skip S2–S4)
structuralMutationCount()  > 0  →  re-extract DOM fresh
```

This is the Layer 5 optimization. Without it, every step would pay the full cost of DOM extraction, spatial graph building, and tree building even when the page hasn't changed.

---

## S1 — Browser Control

**File:** `src/pipeline/stage1_browser.js`

Manages the Playwright browser instance, pages, and navigation.

```
18:44:05.971 [INF] [S1]  Loading page: http://github.com/login
18:44:16.835 [INF] [S1]  Page loaded: Sign in to GitHub · GitHub
```

```
18:47:13.793 [INF] [S1]  Navigating to: http://youtube.com
18:47:18.062 [INF] [S1]  Page loaded: YouTube
```

**Responsibilities:**

| Function | What it does |
|---|---|
| `loadPage(url)` | Launches Chromium, creates a page, navigates, waits for `networkidle` |
| `navigatePage(url)` | Reuses existing browser for multi-step sessions, calls `page.goto()` |
| `getActivePage()` | Returns the current Playwright `Page` reference |
| `closeBrowser()` | Gracefully closes the browser after `shutdown()` |

> **S1 fires on navigation events only**, not on every step.
> Once a page is loaded, S1 is idle until an explicit navigation is required.

---

## S2 — DOM Extraction

**File:** `src/pipeline/stage2_dom_extractor.js`

```
18:44:33.407 [INF] [S2]  Extracting DOM elements...
18:44:33.465 [INF] [S2]  Extracted 27 elements from DOM
```

```
18:47:47.703 [INF] [S2]  Extracting DOM elements...
18:47:47.809 [INF] [S2]  Extracted 78 elements from DOM
```

S2 runs `extractDom(page)`, which uses Playwright's `page.evaluate()` to walk the live DOM and serialize every **interactive element** into a structured JSON array.

**What gets extracted per element:**

| Field | Description |
|---|---|
| `uid` | Stable hash identifier (`el_xxxxxxxx`) |
| `tag` | HTML tag name (`input`, `button`, `textarea`, `a`, `select`, …) |
| `type` | `input[type]` value (`text`, `password`, `email`, `search`, …) |
| `role` | ARIA role if present |
| `aria_label` | `aria-label` attribute |
| `placeholder` | `placeholder` attribute |
| `text` | Visible text content |
| `value` | Current value |
| `position_x/y` | Absolute pixel coordinates |
| `visible` | Whether element is in the viewport |
| `enabled` | Whether element is not disabled |
| `inside` / `inside_label` | Parent container context |

**Skipped when:**

The orchestrator wraps S2–S4 in `ensureDomSnapshot()`. If `structuralMutationCount() === 0`
and a snapshot for the current URL already exists, S2 is **not called** — the cached
snapshot is returned directly.

---

## S3 — Spatial Graph Builder

**File:** `src/pipeline/stage3_graph_builder.js`

```
18:44:33.468 [INF] [S3]  Building spatial graph for 27 elements
18:44:33.470 [INF] [S3]  Spatial graph built
```

S3 takes the flat element array from S2 and encodes **spatial relationships** between elements using their `position_x` / `position_y` coordinates.

**What it builds:**

- For each element, finds its **neighbours** within a proximity threshold.
- Assigns directional context: `above`, `below`, `left`, `right`.
- Builds a weighted adjacency structure used later by Stage 5 scoring and the spatial pre-warms cache.

**Why it matters:**

Spatial context disambiguates visually identical elements.
Example: two "Search" inputs on the same page — the one spatially closest to the element most recently interacted with wins.

---

## S4 — Hierarchy Tree Builder

**File:** `src/pipeline/stage4_tree_builder.js`

```
18:44:33.470 [INF] [S4]  Building hierarchy tree from 27 elements
18:44:33.472 [INF] [S4]  Tree built: 18 lines
```

```
18:47:47.812 [INF] [S4]  Building hierarchy tree from 78 elements
18:47:47.813 [INF] [S4]  Tree built: 13 lines
```

S4 converts the flat element array into a **compact text tree** — a readable, indented representation of the DOM that is fed directly to the LLM (Stage 6) as context.

**Two tree variants:**

| Function | Used when |
|---|---|
| `buildHierarchyTree(elements)` | Full page snapshot — gives LLM the full DOM structure |
| `buildCandidateTree(elements, candidates)` | LLM fallback — contains only filtered candidates + context |

**Example output:**

```
form[login]
  input[text] · placeholder="Username or email address" · uid=el_e8264d2b
  input[password] · placeholder="Password" · uid=el_af794b18
  button[submit] · text="Sign in" · uid=el_b3019f11
```

The tree is intentionally compact (not the raw HTML) to minimize LLM token usage.

---

## S5 — Candidate Filter

**File:** `src/pipeline/stage5_filter.js`

```
18:47:47.820 [INF] [S5]  Filtering 12 elements → max 15 candidates
18:47:47.825 [INF] [S5]  Filter complete: 5 candidates selected (action=type)
```

S5 narrows the full element list down to a small set of plausible candidates
**before** expensive resolution. It runs only when needed (skipped on fast-path hits).

**Filtering logic:**

1. **Action type inference** — infers the intended action from the instruction
   (`type`, `click`, `select`, `scroll`, …) and pre-filters by tag/type accordingly.
   - `type` → prefers `input`, `textarea`, `[contenteditable]`
   - `click` → prefers `button`, `a`, `[role=button]`, `input[submit]`

2. **Visibility + enabled checks** — disabled or hidden elements are excluded.

3. **Scoring** — each surviving element is scored against the instruction using
   weighted signals: aria-label overlap, placeholder overlap, text overlap,
   tag match, role match, proximity to last interaction.

4. **Top-K truncation** — returns at most 15 candidates sorted by score descending.

**S5 is skipped for:**

- FP-0 (semantic type fast-path) — only needs the raw element list.
- Cache hits (L1A, L1B, L2A, L2B, L4A, L4B) — UID is already known.

---

## S6 — Resolution Engine (13-Level Cache Hierarchy)

**File:** `src/orchestrator.js → resolveInstruction()`  
**LLM call file:** `src/pipeline/stage6_resolver.js`

This is the most complex layer. Before ever calling the LLM,
the orchestrator tries **13 ordered resolution strategies**.

### Resolution Priority Order

```
L0  → Global action fast-path         (bypasses S2–S9 entirely)
L1  → Failure cache                   (skip if previously unresolvable)
FP-0 → HTML semantic type             (deterministic, no scoring)
L1A → Session cache (exact/Jaccard/subset)
L1B → URL disk cache (exact/Jaccard/subset)
L2A → Cross-URL pattern library
L2B → Domain fingerprint cache
L4A → Vector instruction index        (cosine ≥ 0.87)
L4B → Vector element label index      (cosine ≥ 0.80, unique winner)
FP-3 → Exact text/button match
FP-4 → Single candidate
FP-5 → Score gap heuristic            (top ≥ 0.50, gap ≥ 0.30)
FP-6 → Ordinal/positional
FP-7 → Label coverage                 (≥ 50% word match)
L7  → LLM call (last resort)
```

### Layer-by-Layer Detail

---

#### L1 — Failure Cache

```js
if (isKnownFailure(instruction)) { /* skip LLM */ }
```

If an instruction previously caused the LLM to fail or produce ASK_USER,
it is stored in the failure cache. On subsequent calls, the LLM is never
invoked — the step immediately returns `ask_user`.

**Log signature:** `⚡ Failure cache — instruction previously failed, skipping LLM`

---

#### FP-0 — HTML Semantic Type Fast-Path

**Trigger:** Instruction contains a semantically unambiguous keyword.  
**Evidence from logs:**

```
18:45:20.223 [INF] [S6]  ⚡ FP-0 Semantic-type → el_af794b18 — Stage 6 skipped
```

The orchestrator matches the instruction against a keyword table:

| Keywords in instruction | Matches element with |
|---|---|
| `password`, `passcode`, `pin`, `secret` | `input[type=password]` |
| `email`, `e-mail` | `input[type=email]` |
| `search` | `input[type=search]` or `role=searchbox` |
| `phone`, `mobile`, `telephone` | `input[type=tel]` |
| `username`, `user name`, `login id` | `input[type=text]` with aria hint |
| `message`, `comment`, `bio`, `feedback` | `textarea` |

If exactly **one** visible, enabled element matches → resolved immediately at confidence **0.96**.
S3–S6 (LLM) are skipped entirely.

**Step time for password field:** `57ms` — almost entirely network/IO.

---

#### L1A/L1B — Resolution Cache (Session + URL Disk)

**Evidence from logs:**

```
18:44:33.487 [INF] [S6]  ⚡ Cache [url-disk-subset] → el_e8264d2b @ conf 0.88
```

The cache lookup is performed by `lookupResolution(pageUrl, instruction, currentUids)`.

Three matching strategies are tried in order:

| Strategy | Description |
|---|---|
| **Exact** | Instruction string matches exactly |
| **Jaccard** | Word-level similarity ≥ threshold |
| **Subset** | All key words from cached instruction appear in current instruction |

Two storage scopes:

| Scope | Lifetime | Key |
|---|---|---|
| **Session cache** (L1A) | In-memory, current process | `url + instruction` |
| **URL disk cache** (L1B) | Persisted to `cache/` directory | `url + instruction` |

If the cached UID is still present in the current DOM (`currentUids` check),
the resolution is returned immediately. Stage 6 LLM is skipped.

---

#### L2A — Cross-URL Pattern Library

```js
const patMatch = lookupPattern(instruction, elements);
```

**File:** `src/utils/pattern_library.js`

The pattern library stores **element fingerprints** from successful resolutions
and matches them against the current page's elements regardless of URL.

A fingerprint encodes: tag, input type, role, aria-label words, placeholder words, text words.

Useful when the same type of element (e.g., a search box) appears across different domains.

**Log signature:** `⚡ Pattern-library → el_xxxxxx (score=X.XX)`

---

#### L2B — Domain Fingerprint Cache

```js
const domEl = tryDomainFingerprint(pageUrl, instruction, elements);
```

Similar to L2A but scoped to the **same domain**. Stores per-domain fingerprints
of resolved elements. Uses word-overlap scoring across aria, placeholder, and text attributes.
A unique winner is required (or a score gap ≥ 0.5 between top two).

---

#### L4A — Vector Instruction Index

```js
const vecHit = lookupVectorInstruction(instruction, currentUids);
```

**File:** `src/utils/vector_cache.js`

Past instructions are embedded as TF-IDF-weighted keyword vectors.
The current instruction is matched against the index using **cosine similarity ≥ 0.87**.

Handles paraphrase — e.g., `"type hello in search field"` can match a cached
`"enter hello into search"` entry if they are similar enough.

**Log signature:** `⚡ Vector-instruction → el_xxxxxx (sim=0.XX)`

---

#### L4B — Vector Element Label Index

```js
const vecLabel = lookupVectorLabel(instruction, pageUrl);
```

Element labels (aria-label, placeholder, text) are indexed per URL when a fresh
DOM snapshot is taken (non-blocking, via `setImmediate`).

The current instruction is matched against these labels using cosine similarity ≥ 0.80.
A unique winner is required.

**Log signature:** `⚡ Vector-label → el_xxxxxx (sim=0.XX)`

---

#### FP-3 — Exact Text/Button Match

Matches patterns like `"click Sign In"` or `"press Submit button"` by extracting
the target label and doing a direct equality check against `element.text` / `element.aria_label` / `element.value`.

Requires exactly one match. Confidence: **0.95**.

**Log signature:** `⚡ FP-3 Text-match ["<text>"] → el_xxxxxx`

---

#### FP-4 — Single Candidate

If Stage 5 filtering returns exactly **one** candidate, it's automatically resolved.
Confidence: `min(0.88, 0.75 + score × 0.1)`.

**Log signature:** `⚡ FP-4 Single-candidate → el_xxxxxx`

---

#### FP-5 — Score Gap

**Evidence from logs:**

```
18:47:47.826 [INF] [S6]  ⚡ FP-5 Score-gap → el_73a6eea5 (top=0.80, gap=0.40)
```

If the top candidate's score ≥ **0.50** AND the gap to the second candidate ≥ **0.30**,
the top candidate wins without an LLM call.

Confidence: `min(0.90, 0.80 + gap × 0.05)`.

```
top=0.80, gap=0.40  →  confidence = min(0.90, 0.80 + 0.02) = 0.82
```

**Log note:** The log shows `FP-5`, but the step summary says `[fp-score-gap]`.
`FP-5` in the orchestrator code is the score-gap fast-path.

---

#### FP-6 — Ordinal / Positional

Handles instructions like `"click the first button"`, `"click the last link"`.
Parses ordinal keywords (`first`, `second`, `third`, `last`, `top`, `bottom`),
optionally filters by element type, then picks by position_y order.

Confidence: **0.87**.

**Log signature:** `⚡ FP-6 Ordinal ["first"] → el_xxxxxx`

---

#### FP-7 — Label Coverage

If the top-scored candidate's label (all text attributes concatenated) contains
≥ 50% of the meaningful words from the instruction AND the element score ≥ 0.40 → resolved.
Stop words (`type`, `click`, `the`, `in`, `on`, etc.) are excluded from word count.

Confidence: `min(0.90, 0.75 + coverage × 0.15)`.

**Log signature:** `⚡ FP-7 Label-coverage=XX% → el_xxxxxx`

---

#### L7 — LLM Fallback (Last Resort)

**File:** `src/pipeline/stage6_resolver.js`  
**Evidence from logs:**

```
18:48:36.384 [INF] ────────────────────────────────────────
18:48:36.386 [INF] Step: "type aru sharma"
...
18:48:39.296 [INF] [S6]  ✓ Resolved → el_063a3505 (confidence: 0.95)
18:48:39.433 [INF] Step done (SUCCESS) in 3032ms [llm]
```

Only reached if all 13 fast-paths and cache layers above produce no hit.

1. `buildCandidateTree(elements, candidates)` — produces a compact tree of candidates only.
2. `resolveElement(instruction, candidates, candidateTree, elements)` — sends the instruction
   + tree to **Azure OpenAI (GPT-4o Mini)** with a structured resolution prompt.
3. LLM returns a JSON object: `{ target_uid, confidence, reason, rejected_uids }`.

**Step time when LLM fires:** ~3000–3600 ms (network RTT to Azure).

---

## S7 — Confidence Gating

**File:** `src/pipeline/stage7_confidence.js`

```
18:44:33.489 [INF] [S7]  CASE A → EXECUTE: el_e8264d2b @ confidence 0.88 (≥0.85)
```

```
18:47:47.827 [INF] [S7]  Retry escalated to LLM with expanded candidates
```

S7 evaluates the resolution from S6 and makes a **gate decision**.

### Decision Cases

| Decision | Condition | Action |
|---|---|---|
| **CASE A — EXECUTE** | confidence ≥ 0.85 | Proceed to S8 + S9 |
| **RETRY** | confidence < 0.85, attempt 1 | Re-run S5 with expanded candidate set, re-call LLM |
| **ASK_USER** | confidence < 0.85 after 2 attempts, or match=`none` | Return `ask_user` outcome to client |

### What goes into the confidence decision?

Beyond the raw confidence number, S7 also considers:

- **Session context** — was the last interacted element nearby? Same container?
- **Candidate count** — single candidates are treated more leniently.
- **Match type** — `single` vs `none` vs `multiple`.

When `RETRY` fires:

```
18:47:47.827 [INF] [S7]  Retry escalated to LLM with expanded candidates
```

S5 is re-run with `attempt=2`, which relaxes the filter (more candidates),
and the LLM is called again with the larger set.

---

## S8 — Pre-Execution Validator

**File:** `src/pipeline/stage8_validator.js`

```
18:44:33.489 [INF] [S8]  Pre-execution validation for el_e8264d2b (<input>)
18:44:33.505 [INF] [S8]  ✓ Validation passed for el_e8264d2b — element is live and interactive
```

Even after a high-confidence resolution, S8 runs a **live DOM check** immediately
before touching the element. This handles the race condition where elements
become stale between resolution and execution (e.g., SPAs that re-render).

**Checks performed:**

| Check | How |
|---|---|
| Element is still in DOM | Re-query by UID via `page.evaluate()` |
| Element is visible | `element.isVisible()` via Playwright |
| Element is enabled | `!element.isDisabled()` via Playwright |
| Correct tag/type | Cross-check against saved `resolvedEl.tag` |

If any check fails → `outcome: 'validation_failed'` is returned without executing.

---

## S9 — Action Executor

**File:** `src/pipeline/stage9_executor.js`

```
18:44:33.506 [INF] [S9]  Executing: TYPE on el_e8264d2b (<input[text]>)
18:44:33.621 [INF] [S9]  ✓ Typed "xyz" into el_e8264d2b
```

S9 translates the resolved element + instruction into a concrete browser action.

### Action Types

| Action | Dispatch method |
|---|---|
| `type` | `element.fill(value)` or `element.type(value)` |
| `click` | `element.click()` |
| `select` | `element.selectOption(value)` |
| `check` / `uncheck` | `element.check()` / `element.uncheck()` |
| `hover` | `element.hover()` |
| `focus` | `element.focus()` |
| `clear` | `element.fill('')` |
| `submit` | `element.press('Enter')` |

**Value extraction:** S9 parses the instruction to isolate the value to type.
- `"type xyz in username"` → extracts `"xyz"`
- `"type code with harry in search box"` → extracts `"code with harry"`

---

## Post-Execution — Cache Propagation & Spatial Pre-Warming

**File:** `src/orchestrator.js → propagateToAllCaches()` + `src/utils/spatial_prewarm.js`

After every **successful** step, the resolution is written back to the cache ecosystem:

### If source was LLM (`source === 'llm'`)

All 5 cache layers are populated:

```
L1  → Session cache + URL disk cache     (cacheResolution)
L2A → Pattern library fingerprint        (storePattern)
L2B → Domain fingerprint                 (cacheDomainFingerprint)
L4A → Vector instruction index           (indexInstruction)
     → Negative fingerprints stored      (storeNegatives)
```

### If source was any fast-path

Partial propagation:

```
L1  → Session + URL disk cache           (cacheResolution)
L4A → Vector instruction index           (indexInstruction)
L2A → Pattern library (if conf ≥ threshold)  (storePattern)
```

### Spatial Pre-Warming

```js
prewarmNeighbours(pageUrl, resolvedEl, elementStore.elements);
```

After resolving element `X`, the system pre-populates the session cache
with UID mappings for all spatially nearby elements (neighbours from the S3 graph).

This means the **next instruction targeting a nearby element** can be resolved
from cache (L1A) in < 5 ms instead of going through S5–S6.

---

## Resolution Source Tags

The final log line for each step includes a `[source]` tag:

```
Step done (SUCCESS) in 220ms [url-disk-cache]
Step done (SUCCESS) in 57ms  [fp0-semantic]
Step done (SUCCESS) in 238ms [fp-score-gap]
Step done (GLOBAL ACTION) in 136ms
Step done (SUCCESS) in 3032ms [llm]
Step done (SUCCESS) in 3576ms [llm]
```

| Tag | What resolved the step |
|---|---|
| `url-disk-cache` | L1B — URL-scoped disk cache (exact/Jaccard/subset) |
| `session-cache` | L1A — In-memory session cache |
| `fp0-semantic` | FP-0 — HTML semantic type deterministic match |
| `fp-score-gap` | FP-5 — Score gap heuristic |
| `fp-single` | FP-4 — Single surviving candidate |
| `fp-text-match` | FP-3 — Exact text/button label match |
| `fp-label-coverage` | FP-7 — Label word coverage |
| `fp-ordinal` | FP-6 — Ordinal/positional |
| `pattern-library` | L2A — Cross-URL pattern library |
| `domain-cache` | L2B — Domain fingerprint cache |
| `vector-instr` | L4A — Vector instruction cosine match |
| `vector-label` | L4B — Vector element label cosine match |
| `prewarm` | L3 — Spatial pre-warm (stored via L1A) |
| `llm` | L7 — Azure OpenAI GPT-4o Mini (last resort) |
| `failure-cache` | L1 — Known failure, LLM skipped |

---

## Timing Breakdown

From the real log session provided:

| Step | Source | Elapsed | Notes |
|---|---|---|---|
| `type xyz in username` | `url-disk-cache` | **220 ms** | S2–S4 ran (fresh page), cache hit at S6 |
| `type password in password` | `fp0-semantic` | **57 ms** | FP-0 fired — only 1 `input[password]` on page |
| `type code with harry in search box` | `fp-score-gap` | **238 ms** | S2–S4 ran (new page), FP-5 fired at S6 |
| `hit enter` | `global-action` | **136 ms** | All stages bypassed |
| `type aru sharma` | `llm` | **3,032 ms** | All fast-paths missed; Azure RTT ~2.8s |
| `type hello in search field` | `llm` | **3,576 ms** | Same page, same element — different instruction phrasing |

> **Note:** The two `[llm]` steps resolve to the **same element** (`el_063a3505`).
> After the second LLM step, that instruction will be cached so future references
> to "search field" on google.com will resolve in < 5 ms.

---

## Summary Flow Diagram

```
Client WebSocket
       │
       ▼
  orchestrator.runStep(instruction)
       │
       ├── Global action? ──────────────────────────────────→ S9 (keyboard/scroll)
       │    (hit enter, scroll, go back, …)
       │
       ├── [SBG] MutationObserver: structuralMutationCount == 0?
       │         │                          │
       │       REUSE snapshot           FRESH extraction
       │                                   │
       │                              [S2] DOM Extraction
       │                              [S3] Spatial Graph
       │                              [S4] Hierarchy Tree
       │
       └── resolveInstruction()
              │
              ├── L1   Failure cache → ask_user
              ├── FP-0 Semantic type → S7 gate
              ├── L1A  Session cache → S7 gate
              ├── L1B  URL disk cache → S7 gate
              ├── L2A  Pattern library → S7 gate
              ├── L2B  Domain fingerprint → S7 gate
              ├── L4A  Vector instruction → S7 gate
              ├── L4B  Vector label → S7 gate
              ├── [S5] Filter candidates
              ├── FP-3 Text match → S7 gate
              ├── FP-4 Single candidate → S7 gate
              ├── FP-5 Score gap → S7 gate
              ├── FP-6 Ordinal → S7 gate
              ├── FP-7 Label coverage → S7 gate
              └── L7   LLM (Azure GPT-4o Mini) → S7 gate
                             │
                        [S7] Confidence Gate
                             │
                    ┌────────┼────────┐
                  EXECUTE  RETRY  ASK_USER
                    │       │
                    │    expand candidates → re-call LLM
                    │
               [S8] Pre-execution validation (live DOM check)
                    │
               [S9] Execute action (type / click / select / …)
                    │
               Post-execution:
                 • propagate to all cache layers
                 • spatial pre-warm neighbours
                 • DOM snapshot invalidation (if click/navigate)
```

---

*Generated from: `src/orchestrator.js`, `src/pipeline/stage*.js`, `src/utils/*.js`, `src/background/mutation_observer.js`*

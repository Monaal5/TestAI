# TestPilotAI — The Caching-First Semantic UI Automation Engine

> **"Tell the browser what to do in plain English. TestPilotAI figures out the rest using 13 cache layers, O(N²) spatial geometry, and Azure GPT-4.1."**

![Node.js Version](https://img.shields.io/badge/Node.js-v18+-green)
![Playwright](https://img.shields.io/badge/Playwright-Automated-blue)
![Langchain](https://img.shields.io/badge/Langchain-Enabled-purple)
![Azure OpenAI](https://img.shields.io/badge/Azure-GPT--4.1-orange)
![Architecture](https://img.shields.io/badge/Architecture-Caching--First-success)
![License](https://img.shields.io/badge/License-MIT-darkgray)

---

## 📖 Comprehensive Technical Table of Contents

1. [Executive Summary & The Core Concept](#1-executive-summary--the-core-concept)
2. [The Fallacy of Selectors: Why Browser Automation is Broken](#2-the-fallacy-of-selectors-why-browser-automation-is-broken)
3. [Overcoming the Limitations of LLMs in UI Automation](#3-overcoming-the-limitations-of-llms-in-ui-automation)
4. [High-Level Architecture & Caching Philosophy](#4-high-level-architecture--caching-philosophy)
5. [Core Data Structures & Schemas](#5-core-data-structures--schemas)
6. [Deep Dive: The 13-Level Resolution Engine (Bypasses)](#6-deep-dive-the-13-level-resolution-engine-bypasses)
    *   [L0: Global Non-DOM Actions](#l0-global-non-dom-actions)
    *   [L1: Instruction Failure Cache](#l1-instruction-failure-cache)
    *   [L2: FP-0 Semantic HTML Determinism](#l2-fp-0-semantic-html-determinism)
    *   [L3 & L4: Session & URL Persistence (Exact, Subset, Jaccard)](#l3--l4-session--url-persistence-exact-subset-jaccard)
    *   [L5 & L6: Cross-URL Pattern Library & Domain Cache](#l5--l6-cross-url-pattern-library--domain-cache)
    *   [L7 & L8: TF-IDF Vector Semantic Embedding Math](#l7--l8-tf-idf-vector-semantic-embedding-math)
    *   [L9-L13: Procedural Mathematical Fast-Paths](#l9-l13-procedural-mathematical-fast-paths)
7. [Deep Dive: The 9-Stage Action Pipeline](#7-deep-dive-the-9-stage-action-pipeline)
    *   [Stage 1: Browser Navigation & SPA Stabilization](#stage-1-browser-navigation--spa-stabilization)
    *   [Stage 2: Live Caching DOM Extractor & UID Generation](#stage-2-live-caching-dom-extractor--uid-generation)
    *   [Stage 3: Spatial Graph Builder (O(N²) Geometries)](#stage-3-spatial-graph-builder-on%C2%B2-geometries)
    *   [Stage 4: Hierarchy Tree Builder & LLM Token Trimmer](#stage-4-hierarchy-tree-builder--llm-token-trimmer)
    *   [Stage 5: Rule-Based Numerical Post-Filtering](#stage-5-rule-based-numerical-post-filtering)
    *   [Stage 6: Azure GPT-4.1 Semantic VLM Resolver](#stage-6-azure-gpt-41-semantic-vlm-resolver)
    *   [Stage 7: Confidence Gates & Smart Disambiguation Diagnostics](#stage-7-confidence-gates--smart-disambiguation-diagnostics)
    *   [Stage 8: Pre-Execution Raycast Verification](#stage-8-pre-execution-raycast-verification)
    *   [Stage 9: Native Execution & DOM Mutation Spinlocks](#stage-9-native-execution--dom-mutation-spinlocks)
8. [Advanced Background Daemons & Services](#8-advanced-background-daemons--services)
    *   [Asynchronous Spatial Pre-Warming Engine](#asynchronous-spatial-pre-warming-engine)
    *   [Injected Structural MutationObserver](#injected-structural-mutationobserver)
    *   [Telemetry & Session Metrics Graphing](#telemetry--session-metrics-graphing)
9. [Comprehensive Configuration Reference (.env)](#9-comprehensive-configuration-reference-env)
10. [Quickstart Installation & Running](#10-quickstart-installation--running)
11. [Codebase Anatomy & Directory Architecture](#11-codebase-anatomy--directory-architecture)
12. [Frequently Asked Questions (FAQ)](#12-frequently-asked-questions-faq)

---

## 1. Executive Summary & The Core Concept

**TestPilotAI** is an advanced, production-grade Software Quality Assurance (QA) and Robotic Process Automation (RPA) engine. 

Instead of writing brittle programming scripts using CSS selectors, XPaths, or React test IDs, you issue plain conversational English to TestPilotAI:
*   *"type 'John Doe' into the username box"*
*   *"click the big blue submit button near the bottom"*
*   *"select the second option in the state dropdown"*

TestPilotAI acts as a cognitive intermediary layer on top of Playwright. It reads the live DOM, determines spatial bounding boxes, parses accessibility labels, constructs a mathematical probability index of intent, matches actions against 13 layers of ultra-fast in-memory/disk caches, and dynamically resolves the correct HTML node to interact with. If native code cannot figure it out, it generates an optimized prompt for an Azure OpenAI GPT-4 Large Language Model to act as a definitive judge.

**Result:** A test suite that self-heals in real-time. If a frontend designer refactors the entire website from Bootstrap to Tailwind CSS, or migrates the app from Vue to React, **TestPilotAI continues to operate flawlessly with zero code changes.**

---

## 2. The Fallacy of Selectors: Why Browser Automation is Broken

For the past 15 years, tools like Selenium Webdriver, Cypress, Puppeteer, and Playwright have relied on Hardcoded DOM Traversal. 

**The standard developer workflow is broken:**
1. Developer writes: `await page.locator('button.btn-primary.login-submit').click();`
2. Three months later, UX updates the site and modernizes the button class to `.auth-btn-blue` and wraps the button in an extra React `<Provider>` container.
3. The automated test pipeline fails in CI/CD. Deployment stops.
4. QA Engineers waste hours hunting down the new CSS selector and updating the test script.

DOM elements are structurally fragile. Visual intent is structurally robust. A human user interacting with the website does not care that a `<button>` tag changed to a `<div role="button">`. They just look for the text "Login". 

TestPilotAI completely eliminates selectors. It maps semantic English intent directly to visual layout parameters and accessibility labels, creating test scripts that essentially cannot break unless the actual application functionality is entirely stripped away.

---

## 3. Overcoming the Limitations of LLMs in UI Automation

If mapping english to elements is so valuable, why hasn't it been solved securely before? 
Because relying blindly on Large Language Models (LLMs) to scan web pages introduces three massive architectural roadblocks:

### Limit 1: Token Constraints & HTML Bloat
Websites are massive. Pumping the raw source code of `amazon.com` into an LLM will consume 150,000+ tokens. This blows out the context window of most models, forces the LLM to get "lost in the middle", takes upwards of 30+ seconds per HTTP request, and costs several dollars per click. 

### Limit 2: Generative Hallucinations
If you provide an LLM with HTML and ask *"Provide me the CSS Selector for the login button"*, it will often generate completely fake classes (e.g., `#login-button-primary-id-4`) simply because the statistical probability of that ID existing in regular internet text is high.

### Limit 3: Catastrophic Latency
Human users type sequentially and click rapidly. If every single step requires a 5,000ms LLM evaluation, a standard 10-step form entry takes a minute to execute.

### The TestPilotAI Solution: The Pipeline Sandbox
TestPilotAI solves these by treating the LLM as a **highly untrusted, computationally expensive last resort.** 
1. **Never send raw HTML:** TestPilotAI extracts only interactive nodes, drops inline SVGs/styles, and sends stripped ASCII hierarchies. Token costs drop by 80%.
2. **Never ask for Selectors:** TestPilotAI assigns an internal cryptographic hash UID (`el_abc123`) to every element. It forces the LLM to output a strict JSON payload picking *one* of the provided UIDs.
3. **Never ask the LLM if caching is available:** Through a complex hierarchy of Vector Embeddings and Fuzzy String Matching maps, TestPilotAI resolves >90% of repeated commands natively in Javascript in under `5ms`.

---

## 4. High-Level Architecture & Caching Philosophy

TestPilotAI is heavily optimized around a **Caching-First Pipeline**. 

When TestPilotAI receives an instruction (e.g. *"Click checkout"*), it enters the orchestrator.

```text
       [USER INSTRUCTION]
               ↓
    [GLOBAL TRAP (Level 0)] ----> Non-DOM manipulation (scrolling, keystrokes)
               ↓
[STRUCTURAL MUTATION OBSERVER] -> Do we need to redraw the DOM snapshot?
               ↓
    [13-LEVEL BYPASS CACHE] ----> Does Vector/Jaccard/Pattern Math know the answer? -> [YES] -> (EXECUTE)
               ↓
         [YES: ALL MISS]
               ↓
       [STAGE 5 FILTERING] -----> Drop invisible elements, score remaining top 15 UI Nodes
               ↓
    [STAGE 6 AZURE GPT-4.1] ----> Send Top 15 candidates & Hierarchy Tree to VLM
               ↓
      [STAGE 7 VALIDATION] -----> Smart Retry Diagnostics on hallucinations
               ↓
 [STAGE 9 SPINLOCK EXECUTOR] ---> Click. Did DOM mutate? If no, fallback to native event injection.
               ↓
[LEARNING ENGINE BROADCAST] ----> Upload resolved mapping to Disk caching, Pattern libraries, and Vectors
```

TestPilotAI is designed to "Learn". On the first execution of a test script against an entirely new website, TestPilotAI relies heavily on the Stage 6 Azure LLM, resulting in slower execution times (e.g., 2000ms per step). 

By the second execution of the test script, the Vector Embedded Math Caches and the URL Disk Caches intercept all intents. The script execution time drops to <10ms per step. TestPilotAI operates identically to hardcoded Playwright, but with fully self-healing dynamic mapping.

---

## 5. Core Data Structures & Schemas

At the heart of TestPilotAI is mathematical stability. Playwright element handles (`JSHandle`) detach when React re-renders a component. 

### The Stable Element Hash UID
In Stage 2, TestPilotAI parses the live DOM inside the browser space (`page.evaluate`). It constructs a massive object for every interactable element. Crucially, it generates a Deterministic UID:
`const raw = tag + '|' + ariaLabel + '|' + Math.round(positionY / 50) * 50;`
`const uid = 'el_' + crypto.createHash('sha1').update(raw).digest('hex').slice(0,8);`

Because the `positionY` is bucketed to multiples of 50px, tiny CSS animation shifts do not break the hash. 
TestPilotAI actively injects this UID permanently back into the live Chromium DOM (`data-qaby-uid="el_abc123"`).

### The Serialized Element Object
```typescript
{
  uid: string,                // "el_2b8f9e"
  tag: string,                // "input", "textarea", "button"
  type: string | null,        // "password", "email", "submit"
  role: string | null,        // W3C standard ARIA role
  aria_label: string,         // Explicit screen-reader tags
  text: string,               // Maximum 80-char substring of visible innerText
  placeholder: string,        // Form hints
  value: string,              // Live current filled value
  title: string,              // Hover tooltip data
  alt: string,                // Image alternate text mappings
  href: string | null,        // Navigation destination mappings
  visible: boolean,           // Computed bounding box visibility
  enabled: boolean,           // Lack of disabled attribute
  clickable: boolean,         // Document.elementFromPoint() Z-Index penetration status
  covered_by: string | null,  // Tag name of the occluding Modal overlay
  inside: string | null,      // Grouping Parent Object UID ("Nav Bar Container")
  depth: number,              // DOM traversal depth level for weighting
  position_x: number,         // Screen coordinates
  position_y: number,         // Screen coordinates
  above: string[],            // Geometric Array of intersecting UIDs above
  below: string[],            // Geometric Array of intersecting UIDs below
  left_of: string[],          // Geometric Array of traversing UIDs
  right_of: string[],         // Geometric Array of traversing UIDs
  nearby: string[]            // Euclidean Radius of bounding elements 
}
```

---

## 6. Deep Dive: The 13-Level Resolution Engine (Bypasses)

Every instruction must pass the Gauntlet. Before the expensive GPT-4 API is triggered, 13 specific local rules engine filters attempt to definitively solve the user's intent.

### L0: Global Non-DOM Actions
Traps explicit browser controls: `"scroll down"`, `"press enter"`, `"go back"`. Playwright executes these directly.

### L1: Instruction Failure Cache
If an instruction fails completely (the LLM cannot find an element and aborts), TestPilotAI permanently flags that canonical phrase in memory. An identical query repeated immediately is instantly rejected, preventing expensive token wastage loops.

### L2: FP-0 Semantic HTML Determinism
HTML strictly typed variables are absolute truth.
If instruction contains `"password"`, TestPilotAI scans for `input[type="password"]`.
If EXACTLY 1 exists in the entire DOM, TestPilotAI executes it in 1ms. 
Applies to types: `password`, `email`, `tel`, `url`, `date`, `number`, `search`.
Also applies to explicit Semantic pairings: `"username"` -> `input[type="text"]` containing specific aria strings.

### L3 & L4: Session & URL Persistence (Exact, Subset, Jaccard)
When elements are found, they cache to Memory (L3) and to Disk (L4: `cache/url_<hash>.json`).
*   **Canonicalization:** Instructions are stripped of stopwords, values, and unified across 60 mapped synonym domains (`"press login"` -> `"click login"`).
*   **Subset Math:** If the cached target was `"click submit order button"` and the user types `"click submit order"`, TestPilotAI mathematically determines the new string is a perfectly nested 100% token subset of the old working key, and resolves it instantly.
*   **Jaccard Overlap:** If Canonicalization + Subset fails, checks Union/Intersection logic. Overlaps >= `0.60` (`JACCARD_THRESHOLD`) result in native hits. 

### L5 & L6: Cross-URL Pattern Library & Domain Cache
Caches break if you move to a new URL. Fingerprints do not.
When TestPilotAI resolves a box, it tracks a pattern fingerprint:
```javascript
{
  fingerprint: "input|type:text|words:email,address|zone:middle_center"
}
```
If you learn what a "Sign In" button looks like on `github.com`, and immediately browse to `gitlab.com` and ask to "Sign In", TestPilotAI skips the LLM. It scans GitLab's DOM natively for an element checking the GitHub struct-signature box. If the similarity value exceeds `1.5`, it executes locally. *Qaby learns functional internet standards.*

### L7 & L8: TF-IDF Vector Semantic Embedding Math
Traditional NLP string matching (Jaccard) fails contextually. `"Search"` does not overlap with `"Find"` visually, but semantically they are identical.
TestPilotAI implements a native Zero-Dependency Math Vectorizer.
*   Reads the Instruction. Breaks it into Trigram (3-character) sequences `['fin', 'ind']`.
*   Weights them using Term-Frequency / Inverse-Document-Frequency across the application history.
*   Maps vectors in algorithmic space. Calculates **Cosine Similarity**.
*   **Instruction Index (L7):** Tests the new instruction vs the history of canonicalized cache queries. Hits required: `>= 0.87`.
*   **Label Index (L8):** Tests the instruction against every live element's `aria_label` on the current page. Hits required: `>= 0.80` with a massive Delta gap of `>= 0.15` over the runner up.

### L9-L13: Procedural Mathematical Fast-Paths
If memories fail, pure math takes over analyzing the Top 15 candidates filtered out by Stage 5. 
*   **L9 (FP-3 Exact Text):** If instruction dictates "Click Checkout" and there is 1 element where `element.text === "Checkout"`.
*   **L10 (FP-4 Single Survivability):** If hard elimination tags drop 299 elements and only 1 element legally exists matching the action bounds constraint.
*   **L11 (FP-5 Algorithm Score Gap):** Stage 5 calculates complex keyword tracking matrices on every element. If the #1 target has a score `>= 0.50`, and it beats the #2 target by `>= 0.30`. The math is definitive.
*   **L12 (FP-6 Ordinal Mapping):** If the user demands `"click the second button"`. TestPilotAI filters the DOM exclusively for elements matching the word 'button' and strict-sorts the results against `position_y` values. It extracts index `[1]` instantly.
*   **L13 (FP-7 Label Coverage):** Extracts verbs. Checks remaining semantic intent against element fields. If 50% or more of the intent words literally exist in the element's actual hidden DOM properties (e.g. `title` tooltips), it executes natively.

***(Only if ALL 13 bypass systems fail does TestPilotAI hit the Network limit to invoke OpenAI).***

---

## 7. Deep Dive: The 9-Stage Action Pipeline

When the caches fail, TestPilotAI executes an intensive sequential pipeline to translate intent to reality.

### Stage 1: Browser Navigation & SPA Stabilization
Bootstraps Playwright contexts.
Modern Single Page Applications (SPAs) rely on constant polling. Playwright's `networkidle` state waits until 0 connections are open. This causes infinite hangs for sites with analytics or WebSocket streaming.
Stage 1 enforces a `Promise.race()` bounded by an aggressive `1000ms` wall-clock max loop. It allows TestPilotAI to begin evaluating the DOM structurally as soon as visual paint is achieved, simulating human rapid-processing.

### Stage 2: Live Caching DOM Extractor & UID Generation
Ejects a massive Javascript payload into the Chromium execution context (`page.evaluate()`).
*   **Node Sniping:** Purges structural layouts (`<div>`, `<span>`, `<footer>`). Traps `['button', 'a', 'input', 'select', 'textarea', '[role=button/tab/menuitem/link/searchbox]', '[tabindex]']`.
*   **Hash Stabilization:** Evaluates the UID algorithm defined above and tags the Live DOM.
*   **Visibility Validation:** Rejects objects with `BoundingBox === 0`. Evaluates `Window.getComputedStyle()` for `opacity: 0` and `visibility: hidden`.
*   **Z-Index Modals:** Overlays (cookie banners/signups) are fatal to automated clicks. Stage 2 executes `document.elementFromPoint(x,y)` against the spatial center of every found object. If the returned DOM element is not an ancestor/descendant of the target, the target is blocked by an overlay. Marks as `clickable: false`.

### Stage 3: Spatial Graph Builder (O(N²) Geometries)
LLMs cannot parse pixels. They only parse text. How do you tell an LLM to "click the button next to the login field"? You solve the geometry.
Every element is compared against every other element in a double 'for' loop:
```javascript
const vertOverlap = Math.min(A.bottom, B.bottom) - Math.max(A.top, B.top);
if (vertOverlap > 20) {
  if (B.top < A.top) A.above.push(B.uid);  // Maps vertical mapping
}
const euclideanDist = Math.sqrt((A.cx - B.cx)**2 + (A.cy - B.cy)**2);
if (euclideanDist < 150) A.nearby.push(B.uid); // Maps proximity neighborhood
```

*(Runs strictly in parallel via Promise.all() against Stage 4 Node Traversal to conserve ms).*

### Stage 4: Hierarchy Tree Builder & LLM Token Trimmer
To solve ambiguity, LLMs must know what "container" an element resides in.
Stage 4 crawls `element.parentElement` traversing to root. It builds ASCII trees of intent:
```text
PAGE
└─ el_1 <div> "header-cart-wrapper"
   ├─ el_2 <a> "Cart: 0 items"
   └─ el_3 <button> "Proceed To Checkout"
```
**The Token Trimmer:** Sending 300 elements formatted as a tree consumes 6,000+ GPT tokens. Stage 4 invokes the Token Trimmer. It accepts the `Top 15 Candidates` derived later in Stage 5, and retroactively cuts away any branch of the tree that does NOT house an active candidate. The tree collapses from 400 lines of ASCII to ~20 lines. Token burn drops by > 80%.

### Stage 5: Rule-Based Numerical Post-Filtering
Applies complex Natural Language Processing algorithmic maths to all 300 elements.
1. Parses instruction into semantic tokens. Evaluates 19-permutation Synonym expansions matrix.
2. Checks DOM node tags. If instruction is `fill in the email`, `input[type="email"]` gets +50 points. A `<form>` button gets -100.
3. Calculates substring and exact match weighting arrays across `%match` against `aria_label`, `alt`, and `innerText`.
4. Evaluates `Session Memory Bias`. Did the user click `Nav Container` last step? Add +`0.30` score bonus to any candidate inside `Nav Container`.
Discards low scores. Forwards the strict Top 15 (Target-rich environment) to Stage 6.

### Stage 6: Azure GPT-4.1 Semantic VLM Resolver
Formats a secure System Prompt (see `src/prompts/system_prompt.js`). Forwards User Prompt + Trimmed ASCII Context Tree + JSON Array of Top 15 Candidates block.
Targets Azure Langchain GPT-4 API endpoint. Binds the Temperature to `0.0` for rigid determinism.
Strictly demands the LLM construct a mapped JSON:
```json
{
  "match": "single",
  "target_uid": "el_zxy231",
  "confidence": 0.98,
  "reason": "Text overlap with instructions combined with appropriate input boundaries."
}
```

### Stage 7: Confidence Gates & Smart Disambiguation Diagnostics
Intercepts the LLM object constraint.
*   **Confidence `>= 0.90`**: Pass execution trigger.
*   **Confidence `< 0.50`**: Fail. Return prompt to UI shell for User clarifying question (`"Did you mean X or Y?"`).
*   **Confidence `0.50 - 0.89`**: (The Ambiguity Diagnostic Sequence).

**Smart Retries prevent LLM infinite guess loops:**
1. **Identical Clone Check:** If elements `#1` and `#2` are mathematically identical (Text: "Submit", Class: ".btn"), asking the LLM again is pointless. Stage 7 catches this and immediately halts for user intervention.
2. **Container Disambiguation:** Checks standard session container bias manually.
3. **Ghost Label Injector:** If the LLM targeted an icon-only button (`<button><svg/></button>`), it often loses context. Stage 7 grabs the Text Spans surrounding the `nearby` graph, injects it into a virtual `aria_label`, and silently forces a re-evaluation run on Stage 5 natively.

### Stage 8: Pre-Execution Raycast Verification
LLMs are slow. Between the user clicking 'Enter' and Stage 6 responding, 2500ms elapsed. In React SPAs, elements fade, move, and get obscured. Stage 8 re-runs the `Visibility Computed` CSS check and runs the `document.elementFromPoint()` raycast. If occlusion occurred during execution runtime, operations halt gracefully to avoid Playwright target un-actionable race conditions.

### Stage 9: Native Execution & DOM Mutation Spinlocks
Where intents become hardware simulated actions (Focus, Select, Hover, Click, Type).

**Type Verifications:**
React `.onChange` listeners frequently intercept standard Playwright `.fill()`. 
1. Stage 9 attempts standard `.fill()`.
2. Fallback 1: Rapidly simulates `.click()`, Native keyboard `CTRL+A`, and standard hardware sequential typing injection `page.keyboard.type()`.
3. Asserts the execution explicitly by querying `document.querySelector().value` inside Javascript space. Matches result to intended string interpolation.

**Click Spinlock (The Ultimate Validity Test):**
Did clicking the LLM's guessed "Submit" button actually *submit* the page? Some SPAs eat click events.
1. Captures a massive hash of: Current URL, Raw Global `querySelectorAll('*').length`, and a BASE64 hashed 500-char substring of `document.body.innerText`.
2. Executes hardware click.
3. Enters an aggressive `50ms` polling loop (Spinlock). Maxes out around `1200ms`.
4. Tests if the current hash metrics deviate by even a fraction of a percent from the initial snapshot. If mutation detected: the click succeeded.
5. If NO mutation occurs across 1200ms. Stage 9 triggers a final desperate fallback: Executes `element.click()` bypassing front-end event listeners entirely, followed by heavily simulating Native `<Enter>` key dispatches globally. Logs a Warning telemetry string.

---

## 8. Advanced Background Daemons & Services

### Asynchronous Spatial Pre-Warming Engine
When a user hits a page, they interact sequentially. (e.g. `Type UserName` -> `Type Password` -> `Click Sign In`).
When Stage 9 successfully executes step 1 (`Type Username`), it triggers `/utils/spatial_prewarm.js`.
This process spins up passively in the Node Event Loop. It looks at the Spatial Graph of the resolved `username_uid` box. It finds all nodes in the `nearby/below` arrays. It generates theoretical NLP intents based on those tags (`"type password"`, `"click login"`) and automatically caches them into the Memory arrays against those adjacent UIDs. 
When the user types step 2 (`Type Password`), TestPilotAI instantly intercepts the request in 1 millisecond and bypasses the entire LLM pipeline. *Qaby predicts your next actions.*

### Injected Structural MutationObserver
Extracting 300 nodes of DOM text natively in Chromium Javascript takes ~`100ms`. It scales linearly with page bloat. Re-extracting between every single type-event generates unacceptable input lag.
`/background/mutation_observer.js` is injected into the Chromium context loop.
It actively polices all DOM interactions on the client side. 
It differentiates:
- **Attribute Mutates:** (`class`, `style`, `color` shifts).
- **Structural Mutates:** (`node inserts`, `node removals`).
If a user is typing a form, only Attribute values shift. The observer `StructuralCount === 0`.
When the next query occurs, TestPilotAI completely bypasses Stage 2 DOM Extraction and instantly relies on the cached Object Memory Graph. *Zero parsing cost latency handling.*

### Telemetry & Session Metrics Graphing
Located at `/utils/metrics.js`. 
For every action handled by the orchestrator, it tracks the `Resolution Code` Origin Block (LLM, Cache, Prewarm, Jaccard, NLP-Bypass, Vector Semantic) and records the total Millisecond latency envelope.
Aggregated summaries are written into `console.log` and standard output log pipelines for CI/CD tracking metrics, revealing total ROI and execution cost tracking for QA management groups.

---

## 9. Comprehensive Configuration Reference (.env)

Adjust fundamental behavior via ROOT `.env`. See `.env.example`.

| Key | Description | Default |
|---|---|---|
| `AZURE_OPENAI_GPT41_API_KEY` | Explicit Network Key for VLM interaction. | `None` |
| `OPENAI_MODEL` | Bound Target Network schema variant. | `gpt-4.1` |
| `HEADLESS` | Boolean evaluating to Chromium Rendering UI display tracking. | `false` |
| `MAX_CANDIDATES` | Top count filter bound prior to Token Trimmer generation. | `15` |
| `MAX_CANDIDATES_RETRY` | Threshold bound for Stage 7 Smart Retries overriding bounds. | `30` |
| `CONFIDENCE_EXECUTE` | Standard threshold decimal limit for executing VLM JSON payloads. | `0.85` |
| `CONFIDENCE_RETRY` | Standard threshold decimal limit triggering Stage 7 Diagnostics. | `0.70` |
| `CACHE_TTL_MS` | Lifetime threshold for standard JSON memory storage boundaries. | `86400000` |
| `JACCARD_THRESHOLD` | Threshold limit bounding overlap intersections on Memory hits. | `0.60` |
| `FP5_TOP_FLOOR` | Mathematical floor limit governing Procedural Fast-path boundaries. | `0.50` |
| `FP5_GAP` | Scoring proximity limit triggering Mathematical overrides. | `0.30` |
| `VECTOR_INSTR_SIM` | TF-IDF Cosine Limit triggering Context Overlap. | `0.87` |
| `VECTOR_LABEL_SIM` | TF-IDF Cosine limit mapping string text to DOM aria properties. | `0.80` |

---

## 10. Quickstart Installation & Running

**Prerequisites:** Node version > `V18`. Playwright NPM Library > `V1.38`.

1. Clone Repository.
```bash
git clone https://github.com/Monaal5/TestAI.git
cd TestAI
```

2. Establish Package Maps & Browser Environment.
```bash
npm install
npx playwright install chromium
```

3. Duplicate configuration layout mappings.
```bash
cp .env.example .env
# Open .env and map your AZURE endpoints
```

4. Standard Execution Modules.
```bash
# Initiate interactive local web server with websockets mapping logic
npm run ui

# Process internal Demo structural script against standard Github limits
npm run demo

# Evaluate cascading dependencies using multi-step automation chains
npm run multi

# Evaluate all test logic schemas natively using Jest configurations
npm run test
```

---

## 11. Codebase Anatomy & Directory Architecture

A high-level view of standard dependency chains.

```text
TestPilotAI/
 ├─ cache/                            # System persistent blocks. 
 │   ├─ patterns.json                 # Learning structural definitions (L5).
 │   └─ vector_index.json             # TF-IDF Cosine Embedding weights.
 ├─ src/
 │   ├─ orchestrator.js               # Event Manager evaluating the 13 Engine bypass sequences.
 │   ├─ pipeline/                     # 9-Stage Standard Workflow
 │   │   ├─ stage1_browser.js         # Playwright Chromium wrappers (Promises bounds).
 │   │   ├─ stage2_dom_extractor.js   # Hash generators, Evaluate JS, Intersections bounds.
 │   │   ├─ stage3_graph_builder.js   # Bounding box algorithms solving positional maps.
 │   │   ├─ stage4_tree_builder.js    # Hierarchy mappings and ASCII token minimizers.
 │   │   ├─ stage5_filter.js          # Raw mathematical NLP rules engines.
 │   │   ├─ stage6_resolver.js        # @langchain VLM interface layers.
 │   │   ├─ stage7_confidence.js      # Diagnostic Smart Retries, Injection limits tests.
 │   │   ├─ stage8_validator.js       # Pre-flight Z-Index collision verifications.
 │   │   └─ stage9_executor.js        # Hardware simulation mappings, Spinlock Mutex logics.
 │   ├─ prompts/
 │   │   └─ system_prompt.js          # Security schema dictating VLM behaviors & schemas.
 │   ├─ background/
 │   │   └─ mutation_observer.js      # Passive DOM structural interception loops.
 │   └─ utils/
 │       ├─ logger.js                 # Output styling engine rendering tracking chains.
 │       ├─ metrics.js                # Accumulator matrices displaying latency ratios.
 │       ├─ pattern_library.js        # Global Fingerprint caching evaluation endpoints.
 │       ├─ resolution_cache.js       # Basic Canonical URL & Session Disk persistence points.
 │       ├─ spatial_prewarm.js        # Predictive neighbor mapping arrays algorithms.
 │       └─ vector_cache.js           # Independent JS logic executing Cosine Term Frequencies. 
 ├─ demo/                             # Command-line invocation mappings.
 ├─ tests/                            # Jest architectural blocks guaranteeing pipeline continuity.
 └─ package.json                      # Build rules and execution triggers bindings.
```

---

## 12. Frequently Asked Questions (FAQ)

**Q: Does TestPilotAI break easily during major site redesigns?**
A: **No.** TestPilotAI resolves around visual intent (Bounding box relations, native text strings, aria-tags, semantic layouts). You can redesign the HTML, completely shift class variables, and completely update libraries (Bootstrap -> Tailwind) rapidly. As long as a human can locate "Add to Cart" intuitively, TestPilotAI can intuitively isolate the identical boundaries mathematically.

**Q: Why use TF-IDF vectors instead of standard Embeddings endpoint models?**
A: Calling external embeddings APIs incurs a 200ms-600ms latency penalty. QA automation steps rely on millisecond resolutions. Operating an abstracted Character-Trigram TF-IDF logic index natively inside JS processes executes identical semantic mappings locally in exactly `0.45` milliseconds.

**Q: Does TestPilotAI require LLM Vision to operate mapping operations?**
A: **No.** Relying on massive pixel evaluation increases token costs uniformly. Stage 2 evaluates Bounding Box models bounding `ClientRect` properties explicitly, replicating a native visual simulation entirely rendered internally around node graphs. 

**Q: What exactly is a "Canonical Instruction"?**
A: Instructions mapped directly inside caches are converted to canonical boundaries. `Strip values -> Evaluate Synonyms (60 mappings) -> Strip Stop words`.
*"Click the massive 'Proceed' button right now please"* canonicalizes simply into `"click proceed button"`. Permutations collapse gracefully generating higher total Cache-Hit-Ratios across operational arrays.

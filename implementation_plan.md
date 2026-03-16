# UI Element Identification Engine — Implementation Plan

## Architecture Overview

A 9-stage Node.js + Playwright pipeline (plus a MutationObserver background service) with GPT-4o Mini as the semantic resolution core (Stage 6).

```mermaid
flowchart TD
    A[Stage 1: Playwright Browser Load] --> B[Stage 2: DOM Extractor]
    B --> C[Stage 3: UI Graph Builder]
    B -.->|starts after S2| M[[MutationObserver\nBackground Service]]
    M -.->|patches live graph| C
    C --> D[Stage 4: Element Hierarchy Tree]
    D --> E[Stage 5: Rule-Based Candidate Filter ≤15 elements]
    E --> F[Stage 6: GPT-4o Mini Semantic Resolution ⭐]
    F --> G[Stage 7: Confidence Gate]
    G --> H[Stage 8: Pre-Execution Validator]
    H --> I[Stage 9: Action Executor]
```

> **Note:** MutationObserver is a **background service**, not a linear pipeline stage. It starts after Stage 2, continuously monitors DOM changes (for SPAs/dynamic pages), and patches the Stage 3 graph in-place without blocking the main flow.

## File Structure

```
d:\qaby.ai\
├── package.json
├── .env.example
├── README.md
├── src/
│   ├── pipeline/
│   │   ├── stage1_browser.js        # Playwright browser management
│   │   ├── stage2_dom_extractor.js  # DOM scraping + bounding boxes
│   │   ├── stage3_graph_builder.js  # Spatial relationship computation
│   │   ├── stage4_tree_builder.js   # Hierarchy tree serialization
│   │   ├── stage5_filter.js         # Rule-based candidate filter (≤15 elements)
│   │   ├── stage6_resolver.js       # GPT-4o Mini semantic resolver ⭐
│   │   ├── stage7_confidence.js     # Confidence gate + retry logic
│   │   ├── stage8_validator.js      # Pre-execution DOM re-check
│   │   └── stage9_executor.js       # Action executor (click/type/select)
│   ├── background/
│   │   └── mutation_observer.js     # Background DOM watcher for SPAs (not a pipeline stage)
│   ├── prompts/
│   │   └── system_prompt.js         # GPT-4o Mini system prompt (imported by stage6_resolver.js)
│   ├── orchestrator.js              # Main pipeline coordinator
│   └── utils/
│       ├── uid_generator.js         # Stable UID generation
│       ├── logger.js                # Structured logging
│       └── element_serializer.js    # Compact JSON serialization
├── demo/
│   └── run_demo.js                  # Interactive demo runner
└── tests/
    └── resolver.test.js             # Unit tests for Stage 6 (resolver)
```

## Key Design Decisions

1. **Stage 6 calls OpenAI API** with temperature=0, max_tokens=250, response_format={type:"json_object"}
2. **System prompt** lives in [src/prompts/system_prompt.js](file:///d:/qaby.ai/src/prompts/system_prompt.js) — imported by `stage6_resolver.js`, editable independently
3. **Spatial graph** computed from DOM bounding boxes — above/below/left_of/right_of/nearby
4. **UID format**: `el_XXXX` (4-digit zero-padded, stable per-session)
5. **Candidate filter** (Stage 5): max 15 elements, scored by tag + text proximity to instruction
6. **Confidence gate** (Stage 7): **≥0.90 → execute**, **0.70–0.89 → retry** with expanded candidates, **<0.70 → ask user**
7. **MutationObserver**: background service that starts after Stage 2, patches Stage 3 graph on DOM changes (SPA/dynamic pages) — NOT a linear pipeline step

## Implementation Phases

### Phase 1: Core Infrastructure (package.json, env, utils)
### Phase 2: Stages 1–4 (browser + DOM extraction + spatial graph + tree)
### Phase 3: Stage 5 (rule-based candidate filter)
### Phase 4: Stage 6 (GPT-4o Mini resolver — the core brain) + system_prompt.js
### Phase 5: Stages 7–9 (confidence gate + pre-execution validator + action executor)
### Phase 6: Background service (MutationObserver) + Orchestrator + Demo + Tests

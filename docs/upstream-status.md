# Upstream Status Ledger

This document tracks local reliability patches against upstream DeepSeek Harness and related dependencies.

---

## 1. Subagent Live Model Inheritance

- **Local Commit:** `2746cd7151`
- **Scope:** `packages/subagent/subagent/src/child-agent.ts`, `packages/subagent/subagent/src/continuation.ts`
- **Upstream Status:** Not yet merged in upstream `deepseek-ai/deepseek-harness` (base: `b150a551b8`).
- **PR Candidate Branch:** `fix/subagent-live-model-inheritance`
- **Maintenance Action:** Keep local patch until merged upstream.

---

## 2. Transient Pi-Ai Error Classification

- **Local Commit:** `2746cd7151`
- **Scope:** `packages/llm/llm-pi-ai/src/stream.ts`
- **Upstream Status:** Not yet merged in upstream `deepseek-ai/deepseek-harness` (base: `b150a551b8`).
- **PR Candidate Branch:** `fix/pi-ai-transient-error-classification`
- **Maintenance Action:** Keep local patch until merged upstream.

---

## 3. 9Router OpenCode Model Discovery

- **Scope:** Local configuration / 9Router daemon
- **Status:** 9Router-specific behavior (OpenCode Free models not listed in `GET /v1/models`). Not a generic DSH bug.
- **Maintenance Action:** Keep explicit model entries in `~/.dsh/settings.yaml`.

---

## 4. Retry-After HTTP Metadata

- **Scope:** `@earendil-works/pi-ai`
- **Status:** Upstream pi-ai limitation (error normalization discards raw HTTP response headers).
- **Maintenance Action:** DSH bounded exponential backoff provides transient recovery; server-directed `Retry-After` remains unavailable until lower-level pi-ai preserves headers.

---

## 5. Thinking-Only Workflow Output

- **Scope:** Workflow engine & LLM provider output behavior
- **Status:** Expected operational behavior when reasoning models emit no text blocks on tool turn completion. Handled via structured schemas (`schema: { type: 'object', ... }`).
- **Maintenance Action:** No generic DSH patch required; enforce output schemas in workflow scripts.

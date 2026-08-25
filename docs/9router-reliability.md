# DeepSeek Harness + 9Router Reliability and Subagent Recovery

## Original Symptoms

1. **Subagent Model Split-Brain:** Newly spawned child agents inherited stale creation-time models (`parent.options.model`) instead of the parent's live switched model, causing `UNKNOWN_MODEL` errors when subagents attempted routes removed or changed in the parent session.
2. **Pi-Ai Error Classifier Fallthrough:** Common transient network/stream error strings (e.g. `network_error`, `stream_read_error`, `server_error`, `connection_reset`, `socket_error`, `fetch_error`) failed regex word boundaries in `classifyPiAiError` and fell through to non-retryable `PI_AI_ERROR`.
3. **9Router Model Catalog Omission:** Free OpenCode models (such as `oc/x-preview-f-free` and suffix variants) did not appear in `GET /v1/models`, requiring explicit entries in `settings.yaml`.
4. **Upstream Ox Free Route Instability:** Occasional upstream socket drops or 503 errors on the free Ox route caused session interruptions unless bounded backoff retry was configured.
5. **Reasoning-Only Workflow Output:** Gemini 3.7 Flash models occasionally emitted thinking tokens without final text content blocks on tool turn completion, resulting in empty string outputs in unstructured workflow `agent()` calls.

---

## Verified Root Causes

### Generic DSH Bug 1: Child Model Inheritance
`resolveChildAgentOptions` in `@deepseek-ai/dsh-subagent` read `parent.options` (the immutable session creation snapshot) rather than `parent.session.requestHeader()?.config` (the active effective route). When a parent switched models in the Web GUI or API Proxy, the session request header updated, but subsequent default child agents were spawned using the obsolete creation snapshot.

### Generic DSH Bug 2: Pi-Ai Error Classifier Fallthrough
`classifyPiAiError` in `@deepseek-ai/dsh-llm-pi-ai` used word boundary matching (`\bnetwork\b`, `\bserver\b`) that failed on common snake_case, kebab-case, and compound error phrases, incorrectly marking retryable transport/server errors as generic `PI_AI_ERROR`.

---

## Verified Source Changes

- `packages/subagent/subagent/src/child-agent.ts`: Updated `resolveChildAgentOptions` to inherit `parent.session.requestHeader()?.config` with fallback to `parent.options`.
- `packages/subagent/subagent/src/continuation.ts`: Updated descriptor snapshotting in `SubagentContinuationManager` to resolve parent effective provider and model.
- `packages/llm/llm-pi-ai/src/stream.ts`: Expanded `classifyPiAiError` regex to normalize `network_error`, `stream_read_error`, `connection_reset`, `socket_error`, `fetch_error` to `TRANSPORT` and `server_error` to `SERVER`.
- **Regression Test Suites:**
  - `packages/subagent/subagent/tests/parent-model-switch.spec.ts`
  - `packages/subagent/subagent/tests/continuable-cold-resume.spec.ts`
  - `packages/subagent/subagent/tests/continuation-inheritance.spec.ts`
  - `packages/subagent/subagent-in-process-driver/tests/inheritance.spec.ts`
  - `packages/llm/llm-retry/tests/e2e-recovery-matrix.spec.ts`
  - `packages/workflow/workflow-worker-thread/tests/reasoning-and-structured.spec.ts`
  - `packages/llm/llm-pi-ai/tests/convert.spec.ts`

---

## Verification Evidence

- **Repository Test Suite:** 1213/1213 tests passed across 60 test files.
- **Live Gemini 3.7 Flash High:** 20/20 live completions succeeded (100%, avg 1528ms).
- **Live Ox xHigh:** 18/20 direct successes, 20/20 with retry (avg 3338ms). *The upstream Ox route still experiences transient failures, but the DSH integration now recovered from every transient failure observed during this verification run.*
- **Mock Transient Failures:** 100% recovery on attempt 2 across HTTP 500, 502, 503, 504, 429, stream read errors, and socket drops.
- **Permanent Failures:** 401, 403, 400, UNKNOWN_MODEL, and context window overflows terminated immediately on attempt 1 without retry loops.
- **Cancellation:** Abort signal during backoff cleanly aborted turns without orphan retries.
- **Parent Model Switch:** Verified both one-shot and continuable children inherit the parent's switched model.
- **Continuable Worker Cold Resume:** Verified nonresident settlement, cold resume, and follow-up completion.

---

## Operational Recommendations

1. **Ox Worker Concurrency:** Set concurrency to `1` (or max `2`). Higher concurrency increases upstream socket drops.
2. **Retry Policy:** Use bounded normal retry (e.g., 8 retries, 1s initial delay, 60s max delay, 0.2 jitter).
3. **Stream Idle Timeout:** Configure `streamIdleTimeoutMs: 120000` (2 minutes).
4. **Structured Output:** Use explicit JSON schemas (`schema: { type: "object", ... }`) for critical workflow `agent()` calls to guarantee structured output contracts.

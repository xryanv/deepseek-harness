import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'

class ContinuationTrackingAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: `reply ${this.calls.length}` }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: `reply ${this.calls.length}` } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

describe('Continuable Subagent Lifecycle: Settle, Cold Resume & Followup', () => {
  let ctx: Context
  let adapter: ContinuationTrackingAdapter
  const contexts: Context[] = []
  const roots: string[] = []

  beforeEach(async () => {
    ctx = new Context()
    contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx)
    const root = mkdtempSync(join(tmpdir(), 'dsh-continuable-resume-'))
    roots.push(root)
    await ctx.plugin(JsonlSessionPersistence, { root })
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })

    adapter = new ContinuationTrackingAdapter()
    ctx.llm.registerAdapter(['9router'], adapter)
  })

  afterEach(async () => {
    for (const c of contexts.splice(0).reverse()) await c.fiber.dispose()
    for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
  })

  it('spawns continuable, settles nonresident, cold-resumes with followup, and preserves model', async () => {
    const parent = ctx.agentLoop.create(SessionId('parent-session'), {
      provider: '9router',
      model: 'oc/x-preview-f-free(xhigh)',
    })

    // 1. Spawn continuable child
    const started = await ctx.subagents.startContinuable({
      provider: 'spawn',
      label: 'long running worker',
      request: {
        prompt: [{ type: 'text', text: 'initial prompt' }],
        parent,
      },
      signal: new AbortController().signal,
    })

    const childId = started.childId

    // 2. Wait until child settles & becomes nonresident (handle disposed from active agents registry)
    await vi.waitFor(() => {
      expect(ctx.agents.get(childId)).toBeUndefined()
    }, { timeout: 10000 })

    expect(adapter.calls[0]?.model).toBe('oc/x-preview-f-free(xhigh)')

    // Verify persisted session exists on disk
    const loaded1 = await ctx.sessionPersistence.load(childId)
    expect(loaded1.meta.id).toBe(childId)

    // 3. Cold resume by sending a followup message
    await ctx.subagents.followup(
      parent,
      childId,
      [{ type: 'text', text: 'followup step' }],
      { source: { kind: 'user' }, signal: new AbortController().signal },
    )

    // 4. Wait until settled again
    await vi.waitFor(() => {
      expect(ctx.agents.get(childId)).toBeUndefined()
    }, { timeout: 10000 })

    expect(adapter.calls.length).toBeGreaterThanOrEqual(2)
    expect(adapter.calls.at(-1)?.model).toBe('oc/x-preview-f-free(xhigh)')

    const loaded2 = await ctx.sessionPersistence.load(childId)
    const assistantMessages = loaded2.events.filter(e => e.type === 'assistant/message')
    expect(assistantMessages.length).toBeGreaterThanOrEqual(2)
  })
})

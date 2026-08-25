import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as SubagentFork from '@deepseek-ai/dsh-subagent-fork-in-process'

class TrackingAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: `reply from ${options.provider}/${options.model}` }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: `reply from ${options.provider}/${options.model}` } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

describe('Real Parent-Model Switch & Subagent Inheritance', () => {
  let ctx: Context
  let adapter: TrackingAdapter
  const contexts: Context[] = []
  const roots: string[] = []

  beforeEach(async () => {
    ctx = new Context()
    contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx)
    const root = mkdtempSync(join(tmpdir(), 'dsh-parent-switch-'))
    roots.push(root)
    await ctx.plugin(JsonlSessionPersistence, { root })
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
    await ctx.plugin(SubagentFork, { providerName: 'fork' })

    adapter = new TrackingAdapter()
    ctx.llm.registerAdapter(['9router'], adapter)
  })

  afterEach(async () => {
    for (const c of contexts.splice(0).reverse()) await c.fiber.dispose()
    for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
  })

  it('parent switches model and default one-shot + continuable children use the switched model', async () => {
    // 1. Start parent on model A (Gemini)
    const parent = ctx.agentLoop.create(SessionId('parent-session'), {
      provider: '9router',
      model: 'ag/gemini-3.7-flash-high',
    })

    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'turn 1 on model A' }], source: { kind: 'user' } }))
    await parent.whenIdle()

    expect(adapter.calls[0]?.model).toBe('ag/gemini-3.7-flash-high')

    // 2. Spawn Child 1 (One-shot default) -> Should be Model A
    const childRun1 = await ctx.subagents.start('spawn', {
      prompt: [{ type: 'text', text: 'child 1 prompt' }],
      parent,
      signal: new AbortController().signal,
    })
    await childRun1.result
    await childRun1.dispose()

    expect(adapter.calls[1]?.model).toBe('ag/gemini-3.7-flash-high')

    // 3. Switch parent to model B (Ox xHigh) by logging a model change header (simulating Web / API selection switch)
    parent.session.append('request/header', {
      header: {
        config: { provider: '9router', model: 'oc/x-preview-f-free(xhigh)' },
      },
      reason: 'change',
    })

    // Turn 2 on parent -> Uses Model B
    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'turn 2 on model B' }], source: { kind: 'user' } }))
    await parent.whenIdle()

    expect(adapter.calls[2]?.model).toBe('oc/x-preview-f-free(xhigh)')

    // 4. Spawn Child 2 (One-shot default) -> MUST inherit Model B!
    const childRun2 = await ctx.subagents.start('spawn', {
      prompt: [{ type: 'text', text: 'child 2 prompt' }],
      parent,
      signal: new AbortController().signal,
    })
    await childRun2.result
    await childRun2.dispose()

    expect(adapter.calls[3]?.model).toBe('oc/x-preview-f-free(xhigh)')

    // 5. Spawn Child 3 (Continuable default) -> MUST inherit Model B in descriptor and runtime!
    const continuableStart = await ctx.subagents.startContinuable({
      provider: 'spawn',
      label: 'continuable child',
      request: {
        prompt: [{ type: 'text', text: 'continuable child prompt' }],
        parent,
      },
      signal: new AbortController().signal,
    })

    await vi.waitFor(() => {
      expect(ctx.agents.get(continuableStart.childId)).toBeUndefined()
    }, { timeout: 10000 })

    expect(adapter.calls[4]?.model).toBe('oc/x-preview-f-free(xhigh)')

    // Check descriptor persisted on child
    const childSnapshot = await ctx.sessionPersistence.load(continuableStart.childId)
    const descriptor = childSnapshot.events.find(e => e.type === 'subagent/descriptor')
    expect(descriptor?.data).toMatchObject({
      agentProvider: '9router',
      agentModel: 'oc/x-preview-f-free(xhigh)',
    })
  })
})

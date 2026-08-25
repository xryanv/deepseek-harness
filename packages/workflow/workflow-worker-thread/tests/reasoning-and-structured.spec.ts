import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import type { SubagentCapabilities, SubagentProvider, SubagentResult, SubagentRun, SubagentStartRequest } from '@deepseek-ai/dsh-subagent'
import WorkflowWorkerThread from '@deepseek-ai/dsh-workflow-worker-thread'

class StubProvider implements SubagentProvider {
  readonly capabilities: SubagentCapabilities = { outputSchema: true, depthLimit: true, toolFilter: true, persona: false }
  readonly inheritsParentContext = false

  constructor(
    readonly name: string,
    private readonly reply: (request: SubagentStartRequest) => SubagentResult,
  ) {}

  async start(request: SubagentStartRequest): Promise<SubagentRun> {
    const res = this.reply(request)
    return {
      id: SessionId(`stub-child-${Math.random()}`),
      localAgent: undefined,
      result: Promise.resolve(res),
      dispose: () => Promise.resolve(),
    }
  }
}

describe('Reasoning-only and Structured Output Behavior', () => {
  let ctx: Context
  const contexts: Context[] = []

  beforeEach(async () => {
    ctx = new Context()
    contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(WorkflowWorkerThread)
  })

  afterEach(async () => {
    for (const c of contexts.splice(0).reverse()) await c.fiber.dispose()
  })

  it('unstructured agent() returning no text content blocks resolves to empty string (""), not null', async () => {
    const provider = new StubProvider('spawn', () => ({
      output: [], // only reasoning was generated, no text block
      stopReason: 'completed',
    }))
    ctx.subagents.registerProvider(provider)

    const parent = ctx.agentLoop.create(SessionId('parent-session'), { provider: 'mock', model: 'mock' })

    const run = ctx.workflowEngine.start({
      meta: { name: 'test-reasoning', description: 'test' },
      script: `
        const result = await agent("do something");
        return { result };
      `,
      parent,
    })

    const res = await run.result
    expect(res.stopReason).toBe('completed')
    // outputText filters for text blocks; empty output returns ""
    expect(res.value).toEqual({ result: '' })
  })

  it('structured agent() with schema guarantees object result on completion', async () => {
    const provider = new StubProvider('spawn', () => ({
      output: [],
      structured: { status: 'completed', summary: 'all good' },
      stopReason: 'completed',
    }))
    ctx.subagents.registerProvider(provider)

    const parent = ctx.agentLoop.create(SessionId('parent-session'), { provider: 'mock', model: 'mock' })

    const run = ctx.workflowEngine.start({
      meta: { name: 'test-structured', description: 'test' },
      script: `
        const result = await agent("do something", {
          schema: {
            type: "object",
            properties: {
              status: { type: "string" },
              summary: { type: "string" }
            },
            required: ["status", "summary"]
          }
        });
        return { result };
      `,
      parent,
    })

    const res = await run.result
    expect(res.stopReason).toBe('completed')
    expect(res.value).toEqual({
      result: { status: 'completed', summary: 'all good' },
    })
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createServer } from 'node:http'
import type { IncomingMessage, Server } from 'node:http'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import * as LlmRetry from '@deepseek-ai/dsh-llm-retry'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'

interface MockBehavior {
  status?: number
  headers?: Record<string, string>
  body?: string
  events?: string[]
  abruptClose?: boolean
  hang?: boolean
}

class TestMockServer {
  server: Server
  port = 0
  url = ''
  requests: { headers: IncomingMessage['headers']; body: unknown }[] = []
  private script: MockBehavior[] = []

  constructor() {
    this.server = createServer((req, res) => {
      let data = ''
      req.on('data', (chunk: Buffer) => { data += chunk.toString('utf8') })
      req.on('end', () => {
        let parsed: unknown
        try { parsed = JSON.parse(data) } catch { parsed = data }
        this.requests.push({ headers: req.headers, body: parsed })
        const behavior = this.script.shift() ?? { status: 500, body: 'script exhausted' }
        if (behavior.hang) {
          // Do nothing, let it timeout
          return
        }
        if (behavior.abruptClose) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write('data: {"choices":[{"delta":{"content":"start"},"index":0}]}\n\n')
          setTimeout(() => {
            res.destroy()
          }, 10)
          return
        }
        if (behavior.status !== undefined && behavior.status !== 200) {
          res.writeHead(behavior.status, { 'content-type': 'application/json', ...behavior.headers })
          res.end(behavior.body ?? JSON.stringify({ error: { message: `error ${behavior.status}` } }))
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const events = behavior.events ?? [
          '{"choices":[{"delta":{"role":"assistant","content":""},"index":0,"finish_reason":null}]}',
          '{"choices":[{"delta":{"content":"success"},"index":0,"finish_reason":null}]}',
          '{"choices":[{"delta":{},"index":0,"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1}}',
          '[DONE]',
        ]
        for (const ev of events) {
          if (ev === '[DONE]') res.write('data: [DONE]\n\n')
          else res.write(`data: ${ev}\n\n`)
        }
        res.end()
      })
    })
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server.listen(0, '127.0.0.1', () => {
        resolve()
      })
    })
    const addr = this.server.address()
    if (typeof addr === 'object' && addr !== null) {
      this.port = addr.port
      this.url = `http://127.0.0.1:${this.port}/v1`
    }
  }

  setScript(script: MockBehavior[]) {
    this.script = [...script]
  }

  async close(): Promise<void> {
    await new Promise(resolve => this.server.close(resolve))
  }
}

describe('End-to-End Transient Retry & Permanent Error Classification', () => {
  let mock: TestMockServer
  let ctx: Context
  const contexts: Context[] = []

  beforeEach(async () => {
    vi.stubEnv('MOCK_KEY', 'mock-api-key')
    mock = new TestMockServer()
    await mock.start()

    ctx = new Context()
    contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(LlmRetry)
    await ctx.plugin(LlmPiAi, {
      providers: {
        'mock-provider': {
          api: 'openai-completions',
          baseURL: mock.url,
          apiKeyEnv: 'MOCK_KEY',
          streamIdleTimeoutMs: 2000,
          retryPolicy: {
            mode: 'normal',
            maxRetries: 8,
            retryableCodes: ['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'],
            backoff: { initialDelayMs: 20, maxDelayMs: 200, jitterRatio: 0 },
          },
          models: [{ id: 'mock-model', name: 'Mock Model', contextWindow: 32000 }],
        },
      },
    })
    await ctx.plugin(AgentLoop, { agents: [] })
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await mock.close()
    for (const c of contexts.splice(0).reverse()) {
      await c.fiber.dispose()
    }
  })

  async function runTurn(agent: Agent, promptText = 'hi'): Promise<string> {
    agent.followup(createUserMessage({ content: [{ type: 'text', text: promptText }], source: { kind: 'user' } }))
    await agent.whenIdle()
    const msg = agent.session.events.find(e => e.type === 'assistant/message')
    if (!msg || msg.type !== 'assistant/message') return ''
    return msg.data.message.content
      .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
      .map(b => b.text)
      .join('')
  }

  // 1. Transient Failures
  const transientScenarios = [
    {
      name: 'HTTP 500 server error',
      behavior: { status: 500, body: JSON.stringify({ error: { message: 'Internal Server Error' } }) },
      expectedCode: 'SERVER',
    },
    {
      name: 'HTTP 502 Bad Gateway',
      behavior: { status: 502, body: JSON.stringify({ error: { message: 'Bad Gateway' } }) },
      expectedCode: 'SERVER',
    },
    {
      name: 'HTTP 503 Service Unavailable',
      behavior: { status: 503, body: JSON.stringify({ error: { message: 'Service Unavailable' } }) },
      expectedCode: 'SERVER',
    },
    {
      name: 'HTTP 504 Gateway Timeout',
      behavior: { status: 504, body: JSON.stringify({ error: { message: 'Gateway Timeout' } }) },
      expectedCode: 'SERVER',
    },
    {
      name: 'HTTP 429 Rate Limit',
      behavior: { status: 429, body: JSON.stringify({ error: { message: 'Rate limit exceeded' } }) },
      expectedCode: 'RATE_LIMIT',
    },
    {
      name: 'Stream read error / network error in stream event',
      behavior: {
        events: [
          '{"choices":[{"delta":{"content":"err"},"index":0,"finish_reason":"network_error"}]}',
          '[DONE]',
        ],
      },
      expectedCode: 'TRANSPORT',
    },
    {
      name: 'Abrupt stream socket close (connection reset)',
      behavior: { abruptClose: true },
      expectedCode: 'TRANSPORT',
    },
  ]

  for (const scenario of transientScenarios) {
    it(`recovers from ${scenario.name} on attempt 2`, async () => {
      mock.setScript([scenario.behavior, {}])
      const agent = ctx.agentLoop.create(SessionId(`test-${Math.random()}`), {
        provider: 'mock-provider',
        model: 'mock-model',
      })

      const text = await runTurn(agent)
      expect(text).toBe('success')
      expect(mock.requests).toHaveLength(2)

      const retryEvents = agent.session.events.filter(e => e.type === 'llm/retry')
      expect(retryEvents).toHaveLength(1)
      expect(retryEvents[0]?.data).toMatchObject({
        failure: { code: scenario.expectedCode },
        retry: 1,
      })
    })
  }

  // 2. Permanent Failures
  const permanentScenarios = [
    {
      name: 'HTTP 401 Auth',
      behavior: { status: 401, body: JSON.stringify({ error: { message: 'Unauthorized' } }) },
      expectedError: /AUTH|Unauthorized|401/i,
    },
    {
      name: 'HTTP 403 Forbidden',
      behavior: { status: 403, body: JSON.stringify({ error: { message: 'Forbidden' } }) },
      expectedError: /AUTH|Forbidden|403/i,
    },
    {
      name: 'HTTP 400 Invalid Request',
      behavior: { status: 400, body: JSON.stringify({ error: { message: 'invalid_request_error: bad param' } }) },
      expectedError: /INVALID_REQUEST|invalid/i,
    },
    {
      name: 'Context window exceeded (HTTP 400)',
      behavior: { status: 400, body: JSON.stringify({ error: { message: 'context length exceeded: 50000 > 32000' } }) },
      expectedError: /CONTEXT_WINDOW_EXCEEDED|context length/i,
    },
  ]

  for (const scenario of permanentScenarios) {
    it(`fails permanently without retrying for ${scenario.name}`, async () => {
      mock.setScript([scenario.behavior])
      const agent = ctx.agentLoop.create(SessionId(`test-perm-${Math.random()}`), {
        provider: 'mock-provider',
        model: 'mock-model',
      })

      await runTurn(agent)
      // Exactly 1 request made, no retry loop
      expect(mock.requests).toHaveLength(1)

      const retryEvents = agent.session.events.filter(e => e.type === 'llm/retry')
      expect(retryEvents).toHaveLength(0)

      const turnEnd = agent.session.events.find(e => e.type === 'turn/end')
      expect(turnEnd?.data).toMatchObject({
        reason: { kind: 'error' },
      })
    })
  }

  it('fails permanently with UNKNOWN_MODEL before dispatching HTTP request', async () => {
    const agent = ctx.agentLoop.create(SessionId(`test-unknown-${Math.random()}`), {
      provider: 'mock-provider',
      model: 'unconfigured-model',
    })

    await runTurn(agent)
    expect(mock.requests).toHaveLength(0)

    const retryEvents = agent.session.events.filter(e => e.type === 'llm/retry')
    expect(retryEvents).toHaveLength(0)

    const turnEnd = agent.session.events.find(e => e.type === 'turn/end')
    expect(turnEnd?.data).toMatchObject({
      reason: { kind: 'error' },
    })
  })

  // 3. Cancellation during backoff
  it('cancels promptly during retry backoff without starting attempt 2', async () => {
    // Configure longer backoff
    mock.setScript([
      { status: 503, body: JSON.stringify({ error: { message: 'Unavailable' } }) },
      {},
    ])

    const agent = ctx.agentLoop.create(SessionId(`test-cancel-${Math.random()}`), {
      provider: 'mock-provider',
      model: 'mock-model',
    })

    ctx.on('session/event', (session, event) => {
      if (session === agent.session && event.type === 'llm/retry') {
        agent.cancel({ kind: 'user' })
      }
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    // Only attempt 1 reached the server
    expect(mock.requests).toHaveLength(1)

    const turnEnd = agent.session.events.find(e => e.type === 'turn/end')
    expect(turnEnd?.data).toMatchObject({
      reason: { kind: 'aborted' },
    })
  })
})

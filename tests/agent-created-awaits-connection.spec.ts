/**
 * Regression: the `agent/created` listener must AWAIT the main vectr
 * connection's `ready` (bounded, fail-open) before settling.
 *
 * Defect (fix-04, evidence-closed by investigation): the plugin registers its
 * per-session main connection under `serverName: 'vectr'` — the SAME name as
 * the profile-global `mcp-client.vectr` definitions. The host dispatches
 * `agent/created` serially through cordis and AWAITS every listener, and the
 * agent-loop snapshots the tool set in its first `preStep()` AFTER the
 * announce. The old listener fired `startConnection` and returned immediately,
 * so the handshake completed inside the model-inference window and the
 * agent-scoped same-name definitions SHADOWED the snapshot's; dispatch then
 * failed the ToolsService reference-integrity check and the model saw
 * `Error: unknown tool "mcp__vectr__vectr_recall"`.
 *
 * Why this spec is the direct regression point (assertion (a) of the fix
 * plan): the promise returned by the `agent/created` listener must NOT settle
 * before the connection's `ready` resolves. Against the unfixed listener the
 * handler is synchronous and returns `undefined` — there is no promise whose
 * settling could be deferred, so every test below fails at the first
 * `toBeInstanceOf(Promise)` / "does not settle while pending" assertion.
 * The host's shadow symptom (`unknown tool`) is a cross-package runtime
 * interaction this repo's harness cannot reproduce end-to-end; deferring the
 * listener's settle past `ready` is the exact plugin-side invariant that
 * prevents it, and it is the strongest property assertable at this boundary.
 *
 * Scaffolding mirrors connection-failure.spec.ts /
 * qa-decouple-deep-verification.spec.ts: `startConnection` is mocked with a
 * caller-controlled deferred `ready`, the daemon registry is a temp
 * instances.json, and an in-process `/v1/status` server backs the advisory
 * probe. Nothing here asserts on the mock's own behavior — every assertion
 * targets the production listener installed by `apply()`.
 */

import { createServer, type Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi, type Mock } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  startConnection,
  type ConnectionOutcome,
} from '@deepseek-ai/dsh-mcp-client/src/connection.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { apply, AGENT_CREATE_READY_TIMEOUT_MS } from '../src/index.ts'

// Mock startConnection so no real MCP/HTTP connection is attempted; the test
// controls when (and whether) `ready` resolves, which is the exact window the
// defect exploited.
vi.mock('@deepseek-ai/dsh-mcp-client/src/connection.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@deepseek-ai/dsh-mcp-client/src/connection.ts')>()
  return {
    ...actual,
    startConnection: vi.fn(() => ({
      ready: Promise.resolve({} satisfies ConnectionOutcome),
      dispose: vi.fn().mockResolvedValue(undefined),
    })),
  }
})

const startConnectionMock = startConnection as unknown as Mock

function makeMockAgent(id: string, cwd?: string): Agent {
  const agent = {
    id,
    options: {},
    session: { header: { cwd } },
    status: 'idle' as const,
    acceptsNextStep: false,
    followup() {},
    steer() {},
    inject() {},
    send() {},
    updateInbox() { return 'not-found' as const },
    cancel() {},
    whenIdle: () => Promise.resolve(),
    ctx: { inject: vi.fn(() => ({ dispose: vi.fn(async () => {}) })), logger: new Context().logger },
  } as unknown as Agent
  return agent
}

/** In-process daemon stand-in: answers every probe with a healthy status. */
function mockDaemonHandler(_req: unknown, res: { statusCode: number; setHeader: (k: string, v: string) => void; end: (body: string) => void }): void {
  res.statusCode = 200
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify({ fully_ready: true }))
}

async function tick(ms = 30): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

/** Attach settle/reject observers to a promise WITHOUT awaiting it. */
function trackSettle(promise: Promise<unknown>): { isSettled: () => boolean; isRejected: () => boolean } {
  const state = { settled: false, rejected: false }
  void promise.then(
    () => { state.settled = true },
    () => { state.settled = true; state.rejected = true },
  )
  return { isSettled: () => state.settled, isRejected: () => state.rejected }
}

/**
 * Boot the plugin against a temp registry and hand back the production
 * `agent/created` listener captured from `ctx.on`, plus the temp dir.
 */
async function bootPlugin(registry: Record<string, unknown>) {
  const dir = await mkdtemp(join(tmpdir(), 'await-ready-'))
  roots.push(dir)
  const instancesPath = join(dir, 'instances.json')
  await writeFile(instancesPath, JSON.stringify(registry))
  await writeFile(join(dir, 'codebases.json'), JSON.stringify([]))

  const ctx = new Context()
  // apply() seeds already-live agents; none in this spec.
  ;(ctx as any).agents = { list: () => [] }

  let createdHandler: ((payload: { agent: Agent; source?: string }) => unknown) | undefined
  vi.spyOn(ctx, 'on').mockImplementation(((evt: string, fn: any) => {
    if (evt === 'agent/created') createdHandler = fn
  }) as any)
  // Capture-only: keep the real effect from registering teardown work.
  vi.spyOn(ctx, 'effect').mockImplementation((() => undefined) as any)

  apply(ctx, {
    instancesPath,
    modesPath: join(dir, 'vectr-modes.json'),
    codebasesPath: join(dir, 'codebases.json'),
    daemonHttpTimeoutMs: 100,
    daemonTcpTimeoutMs: 50,
    // Sweep off: workspace discovery would read the real DSH workspace list.
    autoStartDaemons: false,
  })

  expect(createdHandler, 'apply() must register an agent/created listener').toBeTypeOf('function')
  return { ctx, dir, fire: (agent: Agent) => createdHandler!({ agent, source: 'test' }) }
}

const roots: string[] = []
let statusServer: Server
let statusPort: number

beforeAll(async () => {
  statusServer = createServer(mockDaemonHandler as never)
  await new Promise<void>((resolve) => statusServer.listen(0, '127.0.0.1', () => resolve()))
  statusPort = (statusServer.address() as AddressInfo).port
})

afterAll(async () => {
  await new Promise<void>((resolve) => statusServer.close(() => resolve()))
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  startConnectionMock.mockClear()
  void Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

function entryFor(workspace: string): Record<string, unknown> {
  return { workspace, port: statusPort, pid: process.pid, started_at: 0, mode: 'full', host: '127.0.0.1' }
}

describe('agent/created awaits the main connection ready (fix-04 race)', () => {
  it('does not settle before the main connection ready resolves, and settles once it does', async () => {
    // A deferred ready is the defect's window: the handshake completes AFTER
    // the listener would have returned, inside the model-inference window.
    let resolveMainReady!: (outcome: ConnectionOutcome) => void
    const mainReady = new Promise<ConnectionOutcome>((resolve) => { resolveMainReady = resolve })
    startConnectionMock.mockImplementation(() => ({
      ready: mainReady,
      dispose: vi.fn().mockResolvedValue(undefined),
    }))

    const ws = join(tmpdir(), 'await-ready-core-ws')
    const { fire } = await bootPlugin({ 'key-1': entryFor(ws) })
    const agent = makeMockAgent('await-ready-core', ws)

    const listenerPromise = fire(agent)

    // RED against the unfixed listener: it was synchronous and returned
    // undefined — there was nothing to defer. This is the defect's shape.
    expect(listenerPromise, 'agent/created listener must be async and return a promise').toBeInstanceOf(Promise)

    const state = trackSettle(listenerPromise as Promise<unknown>)
    await tick(50)
    // The core regression assertion: while ready is pending, the host's
    // serial dispatch must still be blocked on this listener.
    expect(state.isSettled(), 'listener must not settle before the main connection is ready').toBe(false)

    resolveMainReady({})
    await vi.waitFor(() => expect(state.isSettled()).toBe(true), { timeout: 2000, interval: 20 })
    expect(state.isRejected(), 'a successful ready must not reject the listener').toBe(false)
  })

  it('settles immediately when the workspace has no daemon (early-return paths add no wait)', async () => {
    const { fire } = await bootPlugin({
      // An entry for a DIFFERENT workspace: this agent's cwd resolves to nothing.
      'key-other': entryFor(join(tmpdir(), 'someone-else')),
    })
    const agent = makeMockAgent('await-ready-nodaemon', join(tmpdir(), 'this-workspace'))

    const listenerPromise = fire(agent)
    expect(listenerPromise, 'agent/created listener must be async and return a promise').toBeInstanceOf(Promise)

    const state = trackSettle(listenerPromise as Promise<unknown>)
    await tick(50)
    // No connection was started, so there is nothing to await: the listener
    // must settle promptly instead of inventing latency.
    expect(state.isSettled()).toBe(true)
    expect(state.isRejected()).toBe(false)
    expect(startConnectionMock, 'no daemon entry must not start a connection').not.toHaveBeenCalled()
  })

  it('does not re-wait on a second agent/created for an agent that already has the connection', async () => {
    let resolveMainReady!: (outcome: ConnectionOutcome) => void
    const mainReady = new Promise<ConnectionOutcome>((resolve) => { resolveMainReady = resolve })
    startConnectionMock.mockImplementation(() => ({
      ready: mainReady,
      dispose: vi.fn().mockResolvedValue(undefined),
    }))

    const ws = join(tmpdir(), 'await-ready-again')
    const { fire } = await bootPlugin({ 'key-1': entryFor(ws) })
    const agent = makeMockAgent('await-ready-twice', ws)

    // First fire: starts the main connection; listener parks on the pending ready.
    const first = trackSettle(fire(agent) as Promise<unknown>)
    await tick(20)
    expect(first.isSettled(), 'first listener parks on the pending ready').toBe(false)

    // Second fire for the SAME agent: install() early-returns (handles +
    // prompt fibers already present), so this listener must settle even
    // though the first connection is still not ready — no added latency for
    // agents that already have their binding.
    const second = trackSettle(fire(agent) as Promise<unknown>)
    await vi.waitFor(() => expect(second.isSettled()).toBe(true), { timeout: 1000, interval: 20 })
    expect(second.isRejected()).toBe(false)
    expect(first.isSettled(), 'the first listener must still be parked').toBe(false)
    expect(startConnectionMock, 'second fire must not start another connection').toHaveBeenCalledTimes(1)

    resolveMainReady({})
    await vi.waitFor(() => expect(first.isSettled()).toBe(true), { timeout: 2000, interval: 20 })
  })

  it('fails open on the ready timeout: warns, continues, and never rejects the listener', async () => {
    // A wedged daemon: ready never settles. Fake timers exercise the real
    // production bound (AGENT_CREATE_READY_TIMEOUT_MS) without a multi-second
    // wall-clock wait.
    const neverReady = new Promise<ConnectionOutcome>(() => {})
    startConnectionMock.mockImplementation(() => ({
      ready: neverReady,
      dispose: vi.fn().mockResolvedValue(undefined),
    }))

    const ws = join(tmpdir(), 'await-ready-timeout')
    const { ctx, fire } = await bootPlugin({ 'key-1': entryFor(ws) })
    const agent = makeMockAgent('await-ready-timeout', ws)
    const warnSpy = vi.spyOn(ctx.logger, 'warn')

    vi.useFakeTimers()
    const listenerPromise = fire(agent)
    expect(listenerPromise, 'agent/created listener must be async and return a promise').toBeInstanceOf(Promise)
    const state = trackSettle(listenerPromise as Promise<unknown>)

    await vi.advanceTimersByTimeAsync(AGENT_CREATE_READY_TIMEOUT_MS + 200)
    await vi.waitFor(() => expect(state.isSettled()).toBe(true), { timeout: 2000, interval: 20 })

    // Fail-open: the listener settled by itself after the bound, did not
    // reject (throwing here would fail agent creation), and warned with the
    // diagnostic that names the bound.
    expect(state.isRejected()).toBe(false)
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('fail-open'))
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(String(AGENT_CREATE_READY_TIMEOUT_MS)))
  }, 15_000)
})
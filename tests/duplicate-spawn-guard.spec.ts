/**
 * Duplicate-daemon guard (2026-12-24 `two` incident): a live daemon on 8785
 * was duplicated on 8823 because every spawn caller probed at most the
 * recorded port / the hash-keyed `instances.json` record, and
 * `startLocalDaemonCore` itself never re-checked the registry. These specs
 * pin the funnel-level fix: before `vectr start`, every record for the
 * daemon directory is probed; a live one is reused and the metadata port is
 * reconciled to it. Post-start readiness uses the real `/v1/status`
 * `fully_ready` / `reindex_in_progress` fields, not a bare HTTP 200.
 */
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import {
  createCodebase,
  healLocalCodebase,
  loadCodebases,
  saveCodebases,
  startLocalDaemon,
  type CodebaseDeps,
  type CodebaseEntry,
  type DaemonAliveProbe,
  type DaemonReadinessProbe,
  type SpawnHandle,
  type SpawnRunner,
} from '../src/codebases.ts'
import { evaluateReadiness } from '../src/probe.ts'
import { startAllDaemons, type StartAllDeps } from '../src/index.ts'
import type { InstanceEntry, InstancesFile } from '../src/registry.ts'
import type { VectrStatus } from '../src/domain/types.ts'

const WS = '/home/csy/Work/two'
const hashKey = (ws: string): string => createHash('sha256').update(ws).digest('hex').slice(0, 12)

function recordingSpawn(outcome: { code?: number; stdout?: string; stderr?: string; signal?: NodeJS.Signals | null } = {}): { runner: SpawnRunner; calls: string[][] } {
  const calls: string[][] = []
  const runner: SpawnRunner = (_cmd, args) => {
    calls.push([...args])
    const result = {
      code: outcome.code ?? 0,
      stdout: outcome.stdout ?? JSON.stringify({ status: 'ready', port: 8766 }),
      stderr: outcome.stderr ?? '',
      signal: outcome.signal ?? null,
    }
    const handle: SpawnHandle = { promise: Promise.resolve(result), kill() {} }
    return handle
  }
  return { runner, calls }
}

function makeDeps(spawnOutcome?: Parameters<typeof recordingSpawn>[0]): {
  deps: CodebaseDeps; calls: string[][]; warn: ReturnType<typeof vi.fn>
} {
  const { runner, calls } = recordingSpawn(spawnOutcome)
  const warn = vi.fn()
  const deps: CodebaseDeps = {
    spawnRunner: runner,
    sshRunner: () => { throw new Error('ssh must not be used by the local path') },
    credStore: { set: () => {}, get: () => undefined, unset: () => {} },
    warn,
  }
  return { deps, calls, warn }
}

function entry(overrides: Partial<CodebaseEntry> = {}): CodebaseEntry {
  return {
    id: 'two', slug: 'two', type: 'local', path: WS, workspace: WS,
    serverName: 'vectr_two_two', localPort: 8766, status: 'up', ...overrides,
  }
}

let dir: string
let metaPath: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'vectr-dup-guard-')); metaPath = join(dir, 'codebases.json') })
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

describe('startLocalDaemon — pre-spawn live-instance reuse', () => {
  it('reuses a live daemon on an unrecorded port instead of spawning a duplicate', async () => {
    // Dead hash-keyed primary on 8766 (what metadata records) + live record
    // for the same workspace on 8823 under a foreign key — the 13:59 shape.
    const instances: InstancesFile = {
      [hashKey(WS)]: { workspace: WS, port: 8766, pid: 111, host: '127.0.0.1' },
      foreignkey: { workspace: WS, port: 8823, pid: 222, host: '127.0.0.1' },
    }
    const { deps, calls } = makeDeps()
    deps.readInstances = () => instances
    const probe = vi.fn<DaemonAliveProbe>(async ({ port }) => port === 8823)
    deps.postStartProbe = probe
    saveCodebases(metaPath, [entry({ localPort: 8766, status: 'down', error: 'stale' })])

    const outcome = await startLocalDaemon(deps, metaPath, entry({ localPort: 8766, status: 'down', error: 'stale' }))

    expect(calls).toHaveLength(0)
    expect(outcome).toEqual({ slug: 'two', port: 8823, portChanged: true, previousPort: 8766, reused: true })
    const [written] = loadCodebases(metaPath)
    expect(written?.localPort).toBe(8823)
    expect(written?.status).toBe('up')
    expect(written?.error).toBeUndefined()
    expect(probe).toHaveBeenCalledWith({ host: '127.0.0.1', port: 8766, workspace: WS })
    expect(probe).toHaveBeenCalledWith({ host: '127.0.0.1', port: 8823, workspace: WS })
  })

  it('reuses the recorded port when it answers, without rewriting metadata', async () => {
    const instances: InstancesFile = { [hashKey(WS)]: { workspace: WS, port: 8766, pid: 111, host: '127.0.0.1' } }
    const { deps, calls } = makeDeps()
    deps.readInstances = () => instances
    deps.postStartProbe = async () => true

    const outcome = await startLocalDaemon(deps, metaPath, entry())

    expect(calls).toHaveLength(0)
    expect(outcome.reused).toBe(true)
    expect(outcome.portChanged).toBe(false)
    expect(existsSync(metaPath)).toBe(false)
  })

  it('spawns when every registry record for the workspace is dead', async () => {
    const instances: InstancesFile = {
      [hashKey(WS)]: { workspace: WS, port: 8766, pid: 111, host: '127.0.0.1' },
      foreignkey: { workspace: WS, port: 8823, pid: 222, host: '127.0.0.1' },
    }
    const { deps, calls } = makeDeps({ stdout: JSON.stringify({ status: 'ready', port: 8766 }) })
    deps.readInstances = () => instances
    // Pre-spawn probes (both dead records) fail; the post-spawn probe answers.
    let probeCalls = 0
    deps.postStartProbe = async () => { probeCalls += 1; return probeCalls > 2 }

    await startLocalDaemon(deps, metaPath, entry())

    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual(['start', '--path', WS, '--json'])
  })

  it('fails closed (no spawn) when the registry is unreadable', async () => {
    const { deps, calls } = makeDeps()
    deps.readInstances = () => { throw new Error('corrupt instances.json') }
    deps.postStartProbe = async () => true

    await expect(startLocalDaemon(deps, metaPath, entry()))
      .rejects.toThrow(/cannot read daemon registry.*corrupt instances\.json/)
    expect(calls).toHaveLength(0)
    expect(existsSync(metaPath)).toBe(false)
  })

  it('matches registry records despite whitespace / duplicate slashes / trailing slash', async () => {
    const instances: InstancesFile = {
      foreignkey: { workspace: `  ${WS}// `, port: 8823, pid: 222, host: '127.0.0.1' },
    }
    const { deps, calls } = makeDeps()
    deps.readInstances = () => instances
    deps.postStartProbe = async () => true

    const outcome = await startLocalDaemon(deps, metaPath, entry({ path: `${WS}/`, localPort: 8766 }))

    expect(calls).toHaveLength(0)
    expect(outcome.reused).toBe(true)
    expect(outcome.port).toBe(8823)
  })

  it('never reuses a record for a DIFFERENT workspace', async () => {
    const instances: InstancesFile = {
      other: { workspace: '/home/csy/Work/other', port: 8823, pid: 222, host: '127.0.0.1' },
    }
    const { deps, calls } = makeDeps()
    deps.readInstances = () => instances
    // The only registry record is for a DIFFERENT workspace, so it is never
    // probed; the entry.localPort fallback probe (first call) is dead and
    // only the post-spawn probe answers — the start must still happen.
    let probeCalls = 0
    deps.postStartProbe = async () => { probeCalls += 1; return probeCalls > 1 }

    await startLocalDaemon(deps, metaPath, entry())

    expect(calls).toHaveLength(1)
  })
})

describe('healLocalCodebase — live daemon on another port', () => {
  it('reconciles to the live port and reports reconciled (metadata rewritten) without spawning', async () => {
    const instances: InstancesFile = {
      [hashKey(WS)]: { workspace: WS, port: 8766, pid: 111, host: '127.0.0.1' },
      foreignkey: { workspace: WS, port: 8823, pid: 222, host: '127.0.0.1' },
    }
    const { deps, calls } = makeDeps()
    deps.readInstances = () => instances
    deps.postStartProbe = async ({ port }) => port === 8823
    saveCodebases(metaPath, [entry({ localPort: 8766 })])
    // The heal probe (recorded port only) sees the dead primary.
    const probe = vi.fn(async ({ port }: { port: number }) => port === 8823)

    const result = await healLocalCodebase(deps, metaPath, entry({ localPort: 8766 }), probe)

    expect(result).toBe('reconciled')
    expect(calls).toHaveLength(0)
    expect(loadCodebases(metaPath)[0]?.localPort).toBe(8823)
  })
})

describe('post-start readiness — cold warmup is a successful spawn', () => {
  const status = (overrides: Partial<VectrStatus>): VectrStatus => ({
    workspace_root: WS, fully_ready: true, reindex_in_progress: false, ...overrides,
  })

  it('persists up on the first warmup answer (fully_ready=false, reindex=false) without waiting for fully_ready', async () => {
    // Real phase-2 shape: HTTP answers for ~6.5s while fully_ready stays
    // false and reindex_in_progress is still false (index lock not yet
    // taken). The old gate burned its 3×50ms budget and threw 'stalled'.
    const { deps, calls } = makeDeps({ stdout: JSON.stringify({ status: 'ready', port: 8766 }) })
    const probe = vi.fn<DaemonReadinessProbe>(async () => status({ fully_ready: false, reindex_in_progress: false }))
    deps.postStartReadinessProbe = probe
    deps.postStartProbeAttempts = 3
    deps.postStartProbeDelayMs = 50
    saveCodebases(metaPath, [entry({ status: 'down' })])

    const outcome = await startLocalDaemon(deps, metaPath, entry({ status: 'down' }))

    expect(calls).toHaveLength(1)
    expect(probe).toHaveBeenCalledTimes(1)
    expect(outcome).toMatchObject({ port: 8766, readiness: 'starting' })
    const [written] = loadCodebases(metaPath)
    expect(written?.status).toBe('up')
    expect(written?.localPort).toBe(8766)
  })

  it('persists up when answering with reindex_in_progress=true', async () => {
    const { deps } = makeDeps({ stdout: JSON.stringify({ status: 'ready', port: 8766 }) })
    deps.postStartReadinessProbe = async () => status({ fully_ready: false, reindex_in_progress: true })
    deps.postStartProbeAttempts = 3
    deps.postStartProbeDelayMs = 50
    saveCodebases(metaPath, [entry({ status: 'down' })])

    const outcome = await startLocalDaemon(deps, metaPath, entry({ status: 'down' }))

    expect(outcome.readiness).toBe('starting')
    expect(loadCodebases(metaPath)[0]?.status).toBe('up')
  })

  it('persists up on a fully_ready answer and reports ready', async () => {
    const { deps } = makeDeps({ stdout: JSON.stringify({ status: 'ready', port: 8766 }) })
    deps.postStartReadinessProbe = async () => status({})
    deps.postStartProbeAttempts = 3
    deps.postStartProbeDelayMs = 50
    saveCodebases(metaPath, [entry({ status: 'down' })])

    const outcome = await startLocalDaemon(deps, metaPath, entry({ status: 'down' }))

    expect(outcome.readiness).toBe('ready')
    expect(loadCodebases(metaPath)[0]?.status).toBe('up')
  })

  it('throws not-ready and does not persist up only when unreachable after the bounded budget', async () => {
    const { deps } = makeDeps({ stdout: JSON.stringify({ status: 'ready', port: 8766 }) })
    const probe = vi.fn<DaemonReadinessProbe>(async () => undefined)
    deps.postStartReadinessProbe = probe
    deps.postStartProbeAttempts = 2
    deps.postStartProbeDelayMs = 1
    saveCodebases(metaPath, [entry({ status: 'down' })])

    await expect(startLocalDaemon(deps, metaPath, entry({ status: 'down' })))
      .rejects.toThrow(/not ready after 2 attempts \(last: unreachable\)/)
    expect(probe).toHaveBeenCalledTimes(2)
    expect(loadCodebases(metaPath)[0]?.status).toBe('error')
    expect(loadCodebases(metaPath)[0]?.error).toContain('not ready after 2 attempts')
  })

  it('retries a transient no-answer, then succeeds on a warmup answer', async () => {
    const { deps, calls } = makeDeps({ stdout: JSON.stringify({ status: 'ready', port: 8766 }) })
    let n = 0
    deps.postStartReadinessProbe = async () => {
      n += 1
      return n === 1 ? undefined : status({ fully_ready: false, reindex_in_progress: false })
    }
    deps.postStartProbeAttempts = 3
    deps.postStartProbeDelayMs = 1
    saveCodebases(metaPath, [entry({ status: 'down' })])

    const outcome = await startLocalDaemon(deps, metaPath, entry({ status: 'down' }))

    expect(calls).toHaveLength(1)
    expect(outcome.readiness).toBe('starting')
    expect(loadCodebases(metaPath)[0]?.status).toBe('up')
  })

  it('evaluateReadiness: ready / starting for every fully_ready=false shape / unknown', () => {
    expect(evaluateReadiness({ fully_ready: true })).toBe('ready')
    expect(evaluateReadiness({ fully_ready: false, reindex_in_progress: true })).toBe('starting')
    expect(evaluateReadiness({ fully_ready: false, reindex_in_progress: false })).toBe('starting')
    expect(evaluateReadiness({ fully_ready: false })).toBe('starting')
    expect(evaluateReadiness({})).toBe('unknown')
  })
})

describe('startAllDaemons — dead primary, live alternate record', () => {
  it('reports already-running on the live port and never spawns', async () => {
    const registry: InstancesFile = {
      [hashKey(WS)]: { workspace: WS, port: 8766, pid: 111, host: '127.0.0.1' },
      foreignkey: { workspace: WS, port: 8823, pid: 222, host: '127.0.0.1' },
    }
    const starts: unknown[] = []
    const deps: StartAllDeps = {
      readInstances: () => registry,
      probe: async (e: InstanceEntry) => (e.port === 8823 ? { alive: true } : { alive: false, reason: 'PROCESS_DEAD_ESRCH' }),
      start: async (o) => { starts.push(o); return { ok: true } },
      discover: () => [],
    }

    const result = await startAllDaemons(deps, {})

    expect(starts).toHaveLength(0)
    expect(result.alreadyRunning).toBe(1)
    expect(result.started).toBe(0)
    expect(result.failed).toBe(0)
    expect(result.results).toEqual([{ workspace: WS, port: 8823, status: 'already-running' }])
  })

  it('reports already-running when the live record is on the SAME port (transient first probe miss)', async () => {
    const registry: InstancesFile = {
      [hashKey(WS)]: { workspace: WS, port: 8766, pid: 111, host: '127.0.0.1' },
    }
    const starts: unknown[] = []
    let probes = 0
    const deps: StartAllDeps = {
      readInstances: () => registry,
      // First probe (the primary check) transiently misses; the live-instance
      // sweep re-probes the same port and finds the daemon alive.
      probe: async () => { probes += 1; return probes === 1 ? { alive: false, reason: 'HTTP_PROBE_UNREACHABLE' } : { alive: true } },
      start: async (o) => { starts.push(o); return { ok: true } },
      discover: () => [],
    }

    const result = await startAllDaemons(deps, {})

    expect(starts).toHaveLength(0)
    expect(result.results).toEqual([{ workspace: WS, port: 8766, status: 'already-running' }])
  })
})

describe('createCodebase — local create goes through the spawn funnel', () => {
  it('reuses a live daemon instead of spawning, and records the live port', async () => {
    const instances: InstancesFile = {
      foreignkey: { workspace: WS, port: 8823, pid: 222, host: '127.0.0.1' },
    }
    const { deps, calls } = makeDeps()
    deps.readInstances = () => instances
    deps.postStartProbe = async () => true

    const created = await createCodebase(deps, metaPath, { type: 'local', path: WS, slug: 'created-reuse' })

    expect(calls).toHaveLength(0)
    expect(created).toMatchObject({ slug: 'created-reuse', localPort: 8823, status: 'up' })
    expect(loadCodebases(metaPath)[0]?.localPort).toBe(8823)
  })

  it('fails closed when the registry is unreadable', async () => {
    const { deps, calls } = makeDeps()
    deps.readInstances = () => { throw new Error('corrupt instances.json') }

    await expect(createCodebase(deps, metaPath, { type: 'local', path: WS, slug: 'created-failclosed' }))
      .rejects.toThrow(/cannot read daemon registry/)
    expect(calls).toHaveLength(0)
    expect(loadCodebases(metaPath)).toEqual([])
  })
})

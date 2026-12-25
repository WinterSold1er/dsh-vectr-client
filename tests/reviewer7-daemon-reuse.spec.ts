/**
 * Reviewer-7 REJECT of c44c7cd — daemon reuse / fail-closed regressions.
 *
 * Each test pins one numbered defect from the review with a REAL behaviour
 * assertion (spawn counts, argv, persisted metadata, HTTP probe results),
 * never a mock-only tautology:
 *  1 fresh-registry-read failure must fail closed, reusing a snapshot live
 *    alternate when one is known;
 *  2 same-port dead + live records: probing must not stop at the dead one;
 *  3 the pre-spawn check must also probe `entry.localPort`, not just the registry;
 *  4 one normalizeWorkspacePath semantics everywhere (./, .., slashes, empty);
 *  5 a foreign non-Vectr 200 ({"ok":true}, []) is not a daemon answer;
 *  6 startLocalDaemonCore must honour registry mode over the mode store;
 *  7 reuse detection is HTTP/workspace authoritative: a stale pid must not
 *    hide a live daemon;
 *  8 reuse must persist a missing localPort even when status is already up;
 *  9 primary /start must trim + require an absolute workspace;
 * 10 ports must be valid integers 1..65535 before probing;
 * 11 spawn counts / argv are asserted, not marker existence.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type Server } from 'node:http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import {
  Config as ConfigSchema,
  daemonReadinessProbe,
  registerCodebaseRoutes,
  startAllDaemons,
  startDaemonForWorkspace,
  type StartAllDeps,
} from '../src/index.ts'
import {
  instancesForWorkspace,
  loadCodebases,
  saveCodebases,
  startLocalDaemon,
  type CodebaseDeps,
  type CodebaseEntry,
  type SpawnHandle,
  type SpawnRunner,
} from '../src/codebases.ts'
import { normalizeWorkspacePath as normalizeFromCodebases } from '../src/codebases.ts'
import { normalizeWorkspacePath as normalizeFromWorkspaces } from '../src/workspaces.ts'
import { diagnoseDaemon, fetchStatus, normalizeWorkspacePath as normalizeFromProbe, type VectrStatus } from '../src/probe.ts'
import type { InstanceEntry, InstancesFile } from '../src/domain/types.ts'

const WS = '/home/csy/Work/two'

function registryOf(entries: InstanceEntry[]): InstancesFile {
  const out: InstancesFile = {}
  entries.forEach((e, i) => { out[`key-${i}`] = e })
  return out
}

function startAllDeps(readInstances: () => InstancesFile | undefined, probe: (e: InstanceEntry) => { alive: boolean; reason?: string }): {
  deps: StartAllDeps; starts: unknown[]; warns: string[]
} {
  const starts: unknown[] = []
  const warns: string[] = []
  return {
    starts,
    warns,
    deps: {
      readInstances,
      probe: async (e) => probe(e),
      start: async (o) => { starts.push(o); return { ok: true } },
      discover: () => [],
      warn: (m) => { warns.push(m) },
    },
  }
}

// ---------------------------------------------------------------- 1 + 11
describe('reviewer-7 #1 fresh registry read failure is fail-closed', () => {
  it('reuses the snapshot live alternate (8823) and never spawns when the fresh read throws', async () => {
    const snapshot = registryOf([
      { workspace: WS, port: 8766, pid: 111, host: '127.0.0.1' },
      { workspace: WS, port: 8823, pid: 222, host: '127.0.0.1' },
    ])
    let reads = 0
    const { deps, starts } = startAllDeps(() => {
      reads += 1
      if (reads === 2) throw new Error('corrupt instances.json')
      return snapshot
    }, (e) => ({ alive: e.port === 8823 }))

    const result = await startAllDaemons(deps, {})

    expect(starts).toHaveLength(0)
    expect(result).toMatchObject({ ok: true, started: 0, alreadyRunning: 1, failed: 0 })
    expect(result.results).toEqual([{ workspace: WS, port: 8823, status: 'already-running' }])
  })

  it('fails closed with an explicit error and zero spawns when no snapshot record is live', async () => {
    const snapshot = registryOf([{ workspace: WS, port: 8766, pid: 111, host: '127.0.0.1' }])
    let reads = 0
    const { deps, starts } = startAllDeps(() => {
      reads += 1
      if (reads === 2) throw new Error('corrupt instances.json')
      return snapshot
    }, () => ({ alive: false, reason: 'PROCESS_DEAD_ESRCH' }))

    const result = await startAllDaemons(deps, {})

    expect(starts).toHaveLength(0)
    expect(result.failed).toBe(1)
    expect(result.results[0]?.status).toBe('failed')
    expect(result.results[0]?.error).toMatch(/cannot refresh daemon registry/)
    expect(result.results[0]?.error).toMatch(/refusing to spawn/)
  })

  it('discovered-only workspace: fresh read failure fails closed instead of spawning', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'r7-extras-'))
    try {
      let reads = 0
      const { deps, starts } = startAllDeps(() => {
        reads += 1
        if (reads === 2) throw new Error('corrupt instances.json')
        return {}
      }, () => ({ alive: false, reason: 'PORT_CLOSED' }))
      deps.discover = () => [{ workspace: dir }]

      const result = await startAllDaemons(deps, {})

      expect(starts).toHaveLength(0)
      expect(result.failed).toBe(1)
      expect(result.results[0]?.error).toMatch(/cannot refresh daemon registry/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

// ---------------------------------------------------------------- 2
describe('reviewer-7 #2 same port: dead record first, live record second', () => {
  it('startAllDaemons probes every record and reuses the live one on the same port', async () => {
    const registry = registryOf([
      { workspace: WS, port: 8823, pid: 111, host: '127.0.0.1' },
      { workspace: WS, port: 8823, pid: 222, host: '127.0.0.1' },
    ])
    // Reuse detection probes with the pid stripped (HTTP-authoritative), so
    // the dead/live records are distinguished by probe order: the primary
    // check (pid intact) is dead, the first stripped probe (dead record) is
    // dead, the second stripped probe (live record) answers.
    let strippedProbes = 0
    const { deps, starts } = startAllDeps(() => registry, (e) => {
      if (e.pid !== undefined) return { alive: e.pid === 222 }
      strippedProbes += 1
      return { alive: strippedProbes === 2 }
    })

    const result = await startAllDaemons(deps, {})

    expect(starts).toHaveLength(0)
    expect(result.results).toEqual([{ workspace: WS, port: 8823, status: 'already-running' }])
  })

  it('instancesForWorkspace returns both same-port records (no port-only dedupe)', () => {
    const out = instancesForWorkspace(registryOf([
      { workspace: WS, port: 8823, pid: 111, host: '127.0.0.1' },
      { workspace: WS, port: 8823, pid: 222, host: '127.0.0.1' },
    ]), WS)
    expect(out.map(e => e.pid)).toEqual([111, 222])
  })

  it('findLive via startLocalDaemon probes the second same-port record', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'r7-sameport-'))
    const metaPath = join(dir, 'codebases.json')
    try {
      const spawnCalls: string[][] = []
      let probeCalls = 0
      const deps: CodebaseDeps = {
        spawnRunner: (_cmd, args) => { spawnCalls.push([...args]); return { promise: Promise.resolve({ code: 0, stdout: JSON.stringify({ status: 'ready', port: 8766 }), stderr: '', signal: null }), kill() {} } satisfies SpawnHandle },
        sshRunner: () => { throw new Error('ssh must not be used') },
        credStore: { set() {}, get: () => undefined, unset() {} },
        readInstances: () => registryOf([
          { workspace: WS, port: 8823, pid: 111, host: '127.0.0.1' },
          { workspace: WS, port: 8823, pid: 222, host: '127.0.0.1' },
        ]),
        postStartProbe: async () => { probeCalls += 1; return probeCalls === 2 },
      }
      const entry: CodebaseEntry = { id: 'two', slug: 'two', type: 'local', path: WS, workspace: WS, serverName: 'vectr_two_two', localPort: 8823, status: 'up' }
      const outcome = await startLocalDaemon(deps, metaPath, entry)
      expect(spawnCalls).toHaveLength(0)
      expect(outcome).toMatchObject({ port: 8823, reused: true })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

// ---------------------------------------------------------------- 3
describe('reviewer-7 #3 entry.localPort is probed even when the registry is empty', () => {
  let dir: string
  let metaPath: string
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'r7-localport-')); metaPath = join(dir, 'codebases.json') })
  afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

  function entry(localPort: number): CodebaseEntry {
    return { id: 'two', slug: 'two', type: 'local', path: WS, workspace: WS, serverName: 'vectr_two_two', localPort, status: 'down' }
  }

  it('reuses a live daemon on entry.localPort when registry = {} and does not spawn', async () => {
    const spawnCalls: string[][] = []
    const deps: CodebaseDeps = {
      spawnRunner: (_cmd, args) => { spawnCalls.push([...args]); return { promise: Promise.resolve({ code: 0, stdout: JSON.stringify({ status: 'ready', port: 8766 }), stderr: '', signal: null }), kill() {} } satisfies SpawnHandle },
      sshRunner: () => { throw new Error('ssh must not be used') },
      credStore: { set() {}, get: () => undefined, unset() {} },
      readInstances: () => ({}),
      postStartProbe: async ({ port, workspace }) => port === 8785 && workspace === WS,
    }
    const outcome = await startLocalDaemon(deps, metaPath, entry(8785))
    expect(spawnCalls).toHaveLength(0)
    expect(outcome).toMatchObject({ port: 8785, reused: true })
    expect(loadCodebases(metaPath)[0]).toMatchObject({ localPort: 8785, status: 'up' })
  })

  it('does not reuse entry.localPort when the probe says the workspace does not match', async () => {
    const spawnCalls: string[][] = []
    const deps: CodebaseDeps = {
      spawnRunner: (_cmd, args) => { spawnCalls.push([...args]); return { promise: Promise.resolve({ code: 0, stdout: JSON.stringify({ status: 'ready', port: 8766 }), stderr: '', signal: null }), kill() {} } satisfies SpawnHandle },
      sshRunner: () => { throw new Error('ssh must not be used') },
      credStore: { set() {}, get: () => undefined, unset() {} },
      readInstances: () => ({}),
      // 8785 answers but for another workspace (probe false); the freshly
      // spawned 8766 answers for this one.
      postStartProbe: async ({ port }) => port === 8766,
    }
    const outcome = await startLocalDaemon(deps, metaPath, entry(8785))
    expect(spawnCalls).toHaveLength(1)
    expect(outcome.reused).toBeUndefined()
    expect(outcome.port).toBe(8766)
  })
})

// ---------------------------------------------------------------- 4
describe('reviewer-7 #4 one normalizeWorkspacePath semantics', () => {
  const cases: Array<[string, string]> = [
    ['/ws/./two', '/ws/two'],
    ['/ws/two/../two', '/ws/two'],
    ['  /ws//two/  ', '/ws/two'],
    ['/ws\\two', '/ws/two'],
    ['/ws/two/', '/ws/two'],
    ['/', '/'],
    ['///', '/'],
    ['', ''],
    ['   ', ''],
  ]
  for (const [input, expected] of cases) {
    it(`all modules agree on ${JSON.stringify(input)} -> ${JSON.stringify(expected)}`, () => {
      expect(normalizeFromProbe(input)).toBe(expected)
      expect(normalizeFromCodebases(input)).toBe(expected)
      expect(normalizeFromWorkspaces(input)).toBe(expected)
    })
  }
})

// ---------------------------------------------------------------- 5
describe('reviewer-7 #5 foreign 200 JSON is not a Vectr daemon', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('diagnoseDaemon: {"ok":true} is not alive', async () => {
    vi.spyOn(process, 'kill').mockImplementation(() => true)
    const d = await diagnoseDaemon(
      { workspace: WS, port: 8785, pid: 1, host: '127.0.0.1' },
      { httpProbe: async () => ({ ok: true }) as unknown as VectrStatus, httpTimeoutMs: 10, tcpTimeoutMs: 10 },
    )
    expect(d.alive).toBe(false)
    expect(d.reason).toBe('HTTP_PROBE_UNREACHABLE')
  })

  it('diagnoseDaemon: an array payload is not alive', async () => {
    vi.spyOn(process, 'kill').mockImplementation(() => true)
    const d = await diagnoseDaemon(
      { workspace: WS, port: 8785, pid: 1, host: '127.0.0.1' },
      { httpProbe: async () => [] as unknown as VectrStatus, httpTimeoutMs: 10, tcpTimeoutMs: 10 },
    )
    expect(d.alive).toBe(false)
  })

  async function withStatusServer(payload: unknown, fn: (port: number) => Promise<void>): Promise<void> {
    const server: Server = createServer((_req, res) => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(payload))
    })
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
    const addr = server.address() as { port: number }
    try {
      await fn(addr.port)
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  }

  const ctx = { logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } } as unknown as Context
  const cfg = { daemonHttpTimeoutMs: 300 } as never

  it('daemonReadinessProbe rejects foreign / root-less / mismatched answers', async () => {
    const probe = daemonReadinessProbe(ctx, cfg)
    await withStatusServer({ ok: true }, async (port) => {
      expect(await probe({ host: '127.0.0.1', port, workspace: WS })).toBeUndefined()
    })
    await withStatusServer([], async (port) => {
      expect(await probe({ host: '127.0.0.1', port, workspace: WS })).toBeUndefined()
    })
    await withStatusServer({ fully_ready: true }, async (port) => {
      expect(await probe({ host: '127.0.0.1', port, workspace: WS })).toBeUndefined()
    })
    await withStatusServer({ fully_ready: true, workspace_root: '/other' }, async (port) => {
      expect(await probe({ host: '127.0.0.1', port, workspace: WS })).toBeUndefined()
    })
  })

  it('daemonReadinessProbe accepts a warmup answer for the same workspace', async () => {
    const probe = daemonReadinessProbe(ctx, cfg)
    await withStatusServer({ fully_ready: false, workspace_root: WS }, async (port) => {
      const status = await probe({ host: '127.0.0.1', port, workspace: WS })
      expect(status).toMatchObject({ fully_ready: false, workspace_root: WS })
    })
  })
})

// ---------------------------------------------------------------- 6
describe('reviewer-7 #6 registry mode wins over the mode store on the local start funnel', () => {
  it('registry mode=memory_only + store=full spawns with --memory-only', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'r7-mode-'))
    try {
      const spawnCalls: string[][] = []
      let probeCalls = 0
      const deps: CodebaseDeps = {
        spawnRunner: (_cmd, args) => { spawnCalls.push([...args]); return { promise: Promise.resolve({ code: 0, stdout: JSON.stringify({ status: 'ready', port: 8766 }), stderr: '', signal: null }), kill() {} } satisfies SpawnHandle },
        sshRunner: () => { throw new Error('ssh must not be used') },
        credStore: { set() {}, get: () => undefined, unset() {} },
        readInstances: () => registryOf([{ workspace: WS, port: 8766, pid: 111, host: '127.0.0.1', mode: 'memory_only' }]),
        modeLookup: () => 'full',
        postStartProbe: async () => { probeCalls += 1; return probeCalls >= 2 },
      }
      const entry: CodebaseEntry = { id: 'two', slug: 'two', type: 'local', path: WS, workspace: WS, serverName: 'vectr_two_two', status: 'down' }
      await startLocalDaemon(deps, join(dir, 'codebases.json'), entry)
      expect(spawnCalls).toHaveLength(1)
      expect(spawnCalls[0]).toEqual(['start', '--path', WS, '--memory-only', '--json'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

// ---------------------------------------------------------------- 7
describe('reviewer-7 #7 stale pid must not hide a live daemon on reuse detection', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('startDaemonForWorkspace returns 409 (no spawn) when the pid is dead but HTTP answers for the workspace', async () => {
    const ws = await mkdtemp(join(tmpdir(), 'r7-stalepid-'))
    const server: Server = createServer((_req, res) => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ fully_ready: true, workspace_root: ws }))
    })
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
    try {
      const port = (server.address() as { port: number }).port
      const spy = vi.spyOn(process, 'kill').mockImplementation(() => {
        const err = new Error('no such process') as NodeJS.ErrnoException
        err.code = 'ESRCH'
        throw err
      })
      let starts = 0
      const result = await startDaemonForWorkspace({
        readInstances: () => registryOf([{ workspace: ws, port, pid: 999999, host: '127.0.0.1' }]),
        probe: (e) => diagnoseDaemon(e, { httpProbe: fetchStatus, httpTimeoutMs: 500, tcpTimeoutMs: 500 }),
        start: async () => { starts += 1; return { ok: true } },
        discover: () => [],
      }, { workspace: ws })
      spy.mockRestore()
      expect(starts).toBe(0)
      expect(result).toEqual({ status: 409, body: { ok: false, error: `daemon already running for ${ws}`, port } })
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      await rm(ws, { recursive: true, force: true })
    }
  })
})

// ---------------------------------------------------------------- 8
describe('reviewer-7 #8 reuse persists a missing localPort', () => {
  it('writes metadata when entry.localPort is undefined even if status is already up', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'r7-persist-'))
    const metaPath = join(dir, 'codebases.json')
    try {
      const entry: CodebaseEntry = { id: 'two', slug: 'two', type: 'local', path: WS, workspace: WS, serverName: 'vectr_two_two', status: 'up' }
      saveCodebases(metaPath, [entry])
      const deps: CodebaseDeps = {
        spawnRunner: () => { throw new Error('must not spawn') },
        sshRunner: () => { throw new Error('ssh must not be used') },
        credStore: { set() {}, get: () => undefined, unset() {} },
        readInstances: () => registryOf([{ workspace: WS, port: 8823, pid: 222, host: '127.0.0.1' }]),
        postStartProbe: async () => true,
      }
      const outcome = await startLocalDaemon(deps, metaPath, entry)
      expect(outcome).toMatchObject({ port: 8823, reused: true })
      expect(loadCodebases(metaPath)[0]).toMatchObject({ localPort: 8823, status: 'up' })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

// ---------------------------------------------------------------- 9 + 11 (primary route, counted spawns)
describe('reviewer-7 #9/#11 primary /start validation and exact spawn count', () => {
  let tmp: string
  let codebasesPath: string
  let secretsPath: string
  let instancesPath: string
  let modesPath: string
  let status: { port: number; close: () => Promise<void> }
  const originalPath = process.env.PATH

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'r7-primary-'))
    codebasesPath = join(tmp, 'codebases.json')
    secretsPath = join(tmp, 'secrets.json')
    instancesPath = join(tmp, 'instances.json')
    modesPath = join(tmp, 'vectr-modes.json')
    writeFileSync(codebasesPath, '[]')
    writeFileSync(secretsPath, '{}')
    writeFileSync(instancesPath, '{}')
    const server: Server = createServer((_req, res) => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ workspace_root: join(tmp, 'demo'), fully_ready: false, reindex_in_progress: false }))
    })
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
    status = {
      port: (server.address() as { port: number }).port,
      close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
    }
    const bin = join(tmp, 'bin')
    mkdirSync(bin, { recursive: true })
    const countFile = join(tmp, 'spawn-count')
    writeFileSync(join(bin, 'vectr'), `#!/bin/sh\necho x >> "${countFile}"\nprintf '%s' '{"status":"ready","port":${status.port}}'\n`)
    chmodSync(join(bin, 'vectr'), 0o755)
    process.env.PATH = `${bin}:${originalPath ?? ''}`
  })

  afterEach(async () => {
    process.env.PATH = originalPath
    await status.close()
    await rm(tmp, { recursive: true, force: true })
  })

  async function callPrimary(workspaceParam: string): Promise<{ code: number; body: string }> {
    const registrations: Array<{ kind: string; path: string; handler: (req: unknown, res: unknown) => Promise<void> }> = []
    const ctx = {
      get: (s: string) => (s === 'webServer' ? { register: (r: (typeof registrations)[number]) => { registrations.push(r); return () => {} } } : undefined),
      effect: (fn: () => unknown) => fn(),
      logger: { warn() {}, info() {}, error() {} },
    } as unknown as Context
    registerCodebaseRoutes(ctx, codebasesPath, secretsPath, instancesPath, {
      modesPath, daemonHttpTimeoutMs: 300, daemonTcpTimeoutMs: 100, cliTimeoutMs: 5_000,
    })
    const prefix = registrations.find(r => r.kind === 'prefix')!
    let code = -1
    let body = ''
    await prefix.handler({ method: 'POST', url: `http://localhost/api/vectr/codebases/primary/start?workspace=${encodeURIComponent(workspaceParam)}` }, {
      writeHead(c: number) { code = c },
      end(payload: string) { body = payload },
    })
    return { code, body }
  }

  function spawnCount(): number {
    const f = join(tmp, 'spawn-count')
    return existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).length : 0
  }

  it('rejects a blank workspace with 400 and spawns zero times', async () => {
    const res = await callPrimary('   ')
    expect(res.code).toBe(400)
    expect(spawnCount()).toBe(0)
  })

  it('rejects a relative workspace with 400 and spawns zero times', async () => {
    const res = await callPrimary('relative/path')
    expect(res.code).toBe(400)
    expect(spawnCount()).toBe(0)
  })

  it('spawns exactly once for a valid absolute workspace', async () => {
    const ws = join(tmp, 'demo')
    mkdirSync(ws)
    const res = await callPrimary(ws)
    expect(res.code).toBe(200)
    expect(JSON.parse(res.body)).toMatchObject({ ok: true, slug: 'primary', localPort: status.port })
    expect(spawnCount()).toBe(1)
  })
})

// ---------------------------------------------------------------- 10
describe('reviewer-7 #10 port validation before probing', () => {
  it('instancesForWorkspace keeps only integer ports in 1..65535', () => {
    const out = instancesForWorkspace(registryOf([
      { workspace: WS, port: 0 },
      { workspace: WS, port: 65536 },
      { workspace: WS, port: 1.5 },
      { workspace: WS, port: Number.NaN },
      { workspace: WS, port: 8785 },
    ]), WS)
    expect(out.map(e => e.port)).toEqual([8785])
  })

  it('instancesForWorkspace matches nothing for an empty workspace', () => {
    expect(instancesForWorkspace(registryOf([{ workspace: '', port: 8785 }]), '')).toEqual([])
  })

  it('diagnoseDaemon never probes an out-of-range port', async () => {
    const httpProbe = vi.fn(async () => ({ fully_ready: true }) as VectrStatus)
    const d = await diagnoseDaemon(
      { workspace: WS, port: 99999, pid: 1, host: '127.0.0.1' },
      { httpProbe, httpTimeoutMs: 10, tcpTimeoutMs: 10 },
    )
    expect(d.alive).toBe(false)
    expect(httpProbe).not.toHaveBeenCalled()
  })

  it('normalizeWorkspacePath: empty is empty everywhere (never "/" or cwd)', () => {
    expect(normalizeFromProbe('')).toBe('')
    expect(normalizeFromCodebases('')).toBe('')
    expect(normalizeFromWorkspaces('')).toBe('')
    expect(normalizeFromWorkspaces('   ')).toBe('')
  })
})

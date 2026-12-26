/**
 * Registered-daemon recovery (task-3): the five gaps that let a registered
 * workspace silently lose its daemon while `vectr-codebases.json` kept lying.
 *
 *  1. startupHeal phase 1: missing/non-directory -> no spawn, status:'error'.
 *  2. startLocalDaemonCore: spawn/probe failure persists status:'error'.
 *  3. startAllDaemons: registered-only (no instances.json record) entries are
 *     started, and the metadata is updated to the real outcome.
 *  4. scanWorkspaces: registered-only local entries appear as rows.
 *  5. startupHeal remote: tunnel up but daemon down -> startRemoteDaemon;
 *     a failed remote start persists status:'error'.
 *
 * Fakes are injected at the runner/probe seams; the metadata files are real
 * temp files written through the production load/save paths.
 */
import { createServer, type Server } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import {
  _resetStartupHealCooldownForTests,
  startAllDaemons,
  startupHeal,
  type Config,
  type StartAllDeps,
} from '../src/index.ts'
import {
  findFreePort,
  loadCodebases,
  saveCodebases,
  startLocalDaemon,
  type CodebaseDeps,
  type CodebaseEntry,
  type SpawnRunner,
  type SshRunner,
} from '../src/codebases.ts'
import { scanWorkspaces } from '../src/workspaces.ts'
import type { InstanceEntry, StartResult, VectrStartOptions } from '../src/domain/index.ts'
import type { AliveDiagnosis } from '../src/probe.ts'

function makeCtx() {
  return { logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } } as unknown as Context
}
function makeConfig(instancesPath: string, codebasesPath: string): Required<Config> {
  return {
    instancesPath, serverName: 'vectr', toolCallTimeoutMs: 10000, reconnect: { enabled: true, initialDelayMs: 1, maxDelayMs: 10, maxAttempts: 1 },
    codebasesPath, secretsPath: join(dir, 'secrets.json'), modesPath: join(dir, 'modes.json'),
    daemonHttpTimeoutMs: 500, daemonTcpTimeoutMs: 200, cliPath: '', cliTimeoutMs: 5000,
    recallTimeoutMs: 1000, upgradeTimeoutMs: 1000, autoStartDaemons: true, bootRecallTimeoutMs: 100, promptRecallTimeoutMs: 100,
    toolRecallTimeoutMs: 100, promptRecallLimit: 1, perTurnTokenCap: 10, perSessionTokenCap: 10, maxInjectionChars: 10, injectCompactionSnapshot: false,
  } as unknown as Required<Config>
}

let dir: string
let codebasesPath: string
let instancesPath: string
let servers: Server[] = []
beforeEach(() => {
  _resetStartupHealCooldownForTests()
  dir = mkdtempSync(join(tmpdir(), 'vectr-registered-recovery-'))
  codebasesPath = join(dir, 'codebases.json')
  instancesPath = join(dir, 'instances.json')
})
afterEach(async () => {
  for (const s of servers) await new Promise<void>((r) => s.close(() => r()))
  servers = []
  rmSync(dir, { recursive: true, force: true })
})

function spawnDeps(outcome: { code?: number, stdout?: string, stderr?: string, signal?: NodeJS.Signals | null } = {}): { deps: CodebaseDeps, calls: string[][] } {
  const calls: string[][] = []
  const spawnRunner: SpawnRunner = (_cmd, args) => {
    calls.push(args)
    return {
      promise: Promise.resolve({
        code: outcome.code ?? 0,
        stdout: outcome.stdout ?? JSON.stringify({ status: 'ready', port: 8999 }),
        stderr: outcome.stderr ?? '',
        signal: outcome.signal ?? null,
      }),
      kill() {},
    }
  }
  return {
    deps: {
      spawnRunner,
      sshRunner: () => { throw new Error('ssh unused') },
      credStore: { set: () => {}, get: () => undefined, unset: () => {} },
      warn: vi.fn(),
    },
    calls,
  }
}

function localEntry(overrides: Partial<CodebaseEntry> = {}): CodebaseEntry {
  return {
    id: 'reg', slug: 'reg', type: 'local',
    path: join(dir, 'ws'), workspace: join(dir, 'ws'),
    serverName: 'vectr_reg', localPort: 8825, status: 'up',
    ...overrides,
  }
}

describe('startupHeal phase 1: missing directory', () => {
  it('does not spawn for a missing directory and persists status:error', async () => {
    const missing = join(dir, 'libtlv')
    saveCodebases(codebasesPath, [localEntry({ path: missing, workspace: missing })])
    writeFileSync(instancesPath, JSON.stringify({}))
    const { deps, calls } = spawnDeps()
    const ctx = makeCtx()
    await startupHeal(deps, codebasesPath, instancesPath, ctx, makeConfig(instancesPath, codebasesPath))
    expect(calls).toHaveLength(0)
    const [written] = loadCodebases(codebasesPath)
    expect(written?.status).toBe('error')
    expect(written?.error).toBe(`no such workspace directory: ${missing}`)
    expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining(`no such workspace directory: ${missing}`))
  })

  it('does not spawn when the path exists but is a file, not a directory', async () => {
    const filePath = join(dir, 'a-file')
    writeFileSync(filePath, 'not a directory')
    saveCodebases(codebasesPath, [localEntry({ path: filePath, workspace: filePath })])
    writeFileSync(instancesPath, JSON.stringify({}))
    const { deps, calls } = spawnDeps()
    await startupHeal(deps, codebasesPath, instancesPath, makeCtx(), makeConfig(instancesPath, codebasesPath))
    expect(calls).toHaveLength(0)
    expect(loadCodebases(codebasesPath)[0]?.status).toBe('error')
  })

  it('retries a failed local heal within the cooldown window (cooldown only on success)', async () => {
    const ws = join(dir, 'flaky')
    mkdirSync(ws)
    saveCodebases(codebasesPath, [localEntry({ path: ws, workspace: ws, status: 'down' })])
    writeFileSync(instancesPath, JSON.stringify({}))
    const { deps, calls } = spawnDeps({ code: 2, stderr: 'vectr: boom' })
    const config = makeConfig(instancesPath, codebasesPath)
    await startupHeal(deps, codebasesPath, instancesPath, makeCtx(), config)
    await startupHeal(deps, codebasesPath, instancesPath, makeCtx(), config)
    // Failure never set the cooldown, so the second sweep attempts again;
    // and each failure persisted the error instead of leaving 'down'.
    expect(calls).toHaveLength(2)
    expect(loadCodebases(codebasesPath)[0]?.status).toBe('error')
    expect(loadCodebases(codebasesPath)[0]?.error).toContain('vectr: boom')
  })

  it('sets the cooldown after a successful heal (no second spawn)', async () => {
    const ws = join(dir, 'ok')
    mkdirSync(ws)
    saveCodebases(codebasesPath, [localEntry({ path: ws, workspace: ws, status: 'down', localPort: 1 })])
    writeFileSync(instancesPath, JSON.stringify({}))
    const { deps, calls } = spawnDeps()
    const config = makeConfig(instancesPath, codebasesPath)
    await startupHeal(deps, codebasesPath, instancesPath, makeCtx(), config)
    await startupHeal(deps, codebasesPath, instancesPath, makeCtx(), config)
    expect(calls).toHaveLength(1)
    expect(loadCodebases(codebasesPath)[0]?.status).toBe('up')
  })
})

describe('startLocalDaemon failure persistence', () => {
  it('persists status:error when the readiness probe never answers', async () => {
    const ws = join(dir, 'ready-fail')
    mkdirSync(ws)
    const entry = localEntry({ path: ws, workspace: ws, status: 'down' })
    saveCodebases(codebasesPath, [entry])
    const { deps } = spawnDeps()
    deps.postStartReadinessProbe = vi.fn(async () => undefined)
    deps.postStartProbeAttempts = 1
    deps.postStartProbeDelayMs = 0
    await expect(startLocalDaemon(deps, codebasesPath, entry)).rejects.toThrow(/daemon not ready/)
    const [written] = loadCodebases(codebasesPath)
    expect(written?.status).toBe('error')
    expect(written?.error).toContain('daemon not ready')
  })
})

describe('startAllDaemons: registered-only entries', () => {
  it('starts a registered-only workspace, fails a missing one without spawning, and updates metadata', async () => {
    const existing = join(dir, 'registered-only')
    mkdirSync(existing)
    const missing = join(dir, 'gone')
    const covered = join(dir, 'covered')
    mkdirSync(covered)
    saveCodebases(codebasesPath, [
      localEntry({ id: 'reg-only', slug: 'reg-only', path: existing, workspace: existing, localPort: 5401, status: 'down' }),
      localEntry({ id: 'gone', slug: 'gone', path: missing, workspace: missing, localPort: 5402, status: 'up' }),
      localEntry({ id: 'cov', slug: 'cov', path: covered, workspace: covered, localPort: 5400, status: 'up' }),
    ])
    const registry: Record<string, InstanceEntry> = {
      cov: { workspace: covered, port: 5400, host: '127.0.0.1' },
    }
    const alive = new Set<string>([covered])
    const starts: VectrStartOptions[] = []
    const deps: StartAllDeps = {
      readInstances: () => registry,
      probe: async (e) => ({ alive: alive.has(e.workspace), reason: 'PORT_CLOSED' }) satisfies AliveDiagnosis,
      start: async (o) => {
        starts.push(o)
        registry[o.workspace] = { workspace: o.workspace, port: 5403, host: '127.0.0.1' }
        alive.add(o.workspace)
        return { ok: true } satisfies StartResult
      },
      discover: () => [],
      codebasesPath,
      warn: vi.fn(),
    }
    const result = await startAllDaemons(deps, {})
    expect(starts.map(s => s.workspace)).toEqual([existing])
    const byWs = new Map(result.results.map(r => [r.workspace, r]))
    expect(byWs.get(existing)).toEqual({ workspace: existing, port: 5403, status: 'started' })
    expect(byWs.get(covered)).toEqual({ workspace: covered, port: 5400, status: 'already-running' })
    expect(byWs.get(missing)).toEqual({
      workspace: missing, port: null, status: 'failed',
      error: `no such workspace directory: ${missing}`,
    })
    const bySlug = new Map(loadCodebases(codebasesPath).map(e => [e.slug, e]))
    expect(bySlug.get('reg-only')).toMatchObject({ status: 'up', localPort: 5403 })
    expect(bySlug.get('reg-only')?.error).toBeUndefined()
    expect(bySlug.get('gone')).toMatchObject({
      status: 'error', error: `no such workspace directory: ${missing}`,
    })
    expect(result.started).toBe(1)
    expect(result.failed).toBe(1)
  })

  it('records a start failure in the registered metadata instead of leaving it up', async () => {
    const existing = join(dir, 'will-fail')
    mkdirSync(existing)
    saveCodebases(codebasesPath, [
      localEntry({ id: 'wf', slug: 'wf', path: existing, workspace: existing, localPort: 5410, status: 'up' }),
    ])
    const deps: StartAllDeps = {
      readInstances: () => ({}),
      probe: async () => ({ alive: false, reason: 'PORT_CLOSED' }) satisfies AliveDiagnosis,
      start: async () => ({ ok: false, error: 'vectr start: port in use' }) satisfies StartResult,
      discover: () => [],
      codebasesPath,
      warn: vi.fn(),
    }
    const result = await startAllDaemons(deps, {})
    expect(result.results).toEqual([{
      workspace: existing, port: null, status: 'failed', error: 'vectr start: port in use',
    }])
    const [written] = loadCodebases(codebasesPath)
    expect(written?.status).toBe('error')
    expect(written?.error).toBe('vectr start: port in use')
  })
})

describe('scanWorkspaces: registered-only rows', () => {
  it('lists registered-only local entries, explains missing directories, and dedupes against the registry', async () => {
    const existing = join(dir, 'scan-reg')
    mkdirSync(existing)
    const missing = join(dir, 'scan-gone')
    const covered = join(dir, 'scan-covered')
    mkdirSync(covered)
    saveCodebases(codebasesPath, [
      localEntry({ id: 'sr', slug: 'sr', path: existing, workspace: existing, localPort: 5501, status: 'down' }),
      localEntry({ id: 'sg', slug: 'sg', path: missing, workspace: missing, localPort: 5502, status: 'error', error: 'old failure' }),
      localEntry({ id: 'sc', slug: 'sc', path: covered, workspace: covered, localPort: 5500, status: 'up' }),
      { id: 'remote', slug: 'remote', type: 'remote', path: '/remote/path', host: 'conan', serverName: 'vectr_remote', localPort: 8902, status: 'up' },
    ])
    writeFileSync(instancesPath, JSON.stringify({ c: { workspace: covered, port: 1, host: '127.0.0.1' } }))
    const views = await scanWorkspaces(makeCtx(), instancesPath, { codebasesPath })
    expect(views).toHaveLength(3)
    const byWs = new Map(views.map(v => [v.workspace, v]))
    expect(byWs.get(covered)).toMatchObject({ live: false, registered: true, port: 1 })
    expect(byWs.get(existing)).toEqual({
      workspace: existing, port: 5501, live: false, registered: true,
      reason: 'not started', error: 'daemon not started',
    })
    expect(byWs.get(missing)).toEqual({
      workspace: missing, port: 5502, live: false, registered: true,
      reason: 'not started', error: `no such workspace directory: ${missing}`,
    })
    expect(byWs.has('/remote/path')).toBe(false)
  })
})

describe('startupHeal remote: tunnel up, daemon down', () => {
  async function remoteFixture(opts: { daemonUp: boolean }) {
    const port = await findFreePort(8900, 8999)
    expect(port).toBeGreaterThanOrEqual(8900)
    let daemonUp = opts.daemonUp
    const server = createServer((_req, res) => {
      if (!daemonUp) {
        res.statusCode = 500
        res.end('down')
        return
      }
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ fully_ready: true, workspace_root: join(dir, 'remote-ws') }))
    })
    servers.push(server)
    await new Promise<void>((r) => server.listen(port!, '127.0.0.1', () => r()))
    const entry: CodebaseEntry = {
      id: 'vnm', slug: 'vnm', type: 'remote', path: join(dir, 'remote-ws'),
      workspace: join(dir, 'remote-ws'), host: 'conan', serverName: 'vectr_vnm',
      localPort: port!, remotePort: 8767, tunnelCtl: join(dir, 'vnm.sock'), status: 'up',
    }
    saveCodebases(codebasesPath, [entry])
    writeFileSync(instancesPath, JSON.stringify({}))
    const sshCalls: string[][] = []
    const sshRunner: SshRunner = (args) => {
      sshCalls.push(args)
      if (args.includes('-O') && args.includes('check')) {
        return { promise: Promise.resolve({ code: 0, stdout: 'Master running (pid=123)', stderr: '', signal: null }), kill() {} }
      }
      if (args.includes('vectr') && args.includes('start')) {
        if (opts.daemonUp) return { promise: Promise.resolve({ code: 0, stdout: '', stderr: '', signal: null }), kill() {} }
        daemonUp = true
        return { promise: Promise.resolve({ code: 0, stdout: JSON.stringify({ port: 8767 }), stderr: '', signal: null }), kill() {} }
      }
      // remote instances.json cat: no match, fall back to stdout port scrape.
      return { promise: Promise.resolve({ code: 1, stdout: '', stderr: '', signal: null }), kill() {} }
    }
    const localCalls: string[][] = []
    const deps: CodebaseDeps = {
      spawnRunner: (_cmd, args) => {
        localCalls.push(args)
        return { promise: Promise.resolve({ code: 0, stdout: '', stderr: '', signal: null }), kill() {} }
      },
      sshRunner,
      credStore: { set: () => {}, get: () => undefined, unset: () => {} },
      warn: vi.fn(),
    }
    return { deps, entry, sshCalls, localCalls, setDaemonUp: (v: boolean) => { daemonUp = v } }
  }

  it('does not restart the remote daemon when it answers through the tunnel', async () => {
    const { deps, entry, sshCalls, localCalls } = await remoteFixture({ daemonUp: true })
    await startupHeal(deps, codebasesPath, instancesPath, makeCtx(), makeConfig(instancesPath, codebasesPath))
    expect(sshCalls.some(c => c.includes('vectr') && c.includes('start'))).toBe(false)
    expect(localCalls).toHaveLength(0)
    expect(loadCodebases(codebasesPath)[0]?.status).toBe('up')
    expect(entry.localPort).toBeDefined()
  })

  it('starts the remote daemon when the tunnel is up but /v1/status is down', async () => {
    const { deps, sshCalls } = await remoteFixture({ daemonUp: false })
    await startupHeal(deps, codebasesPath, instancesPath, makeCtx(), makeConfig(instancesPath, codebasesPath))
    expect(sshCalls.filter(c => c.includes('vectr') && c.includes('start'))).toHaveLength(1)
    const [written] = loadCodebases(codebasesPath)
    expect(written?.status).toBe('up')
    expect(written?.error).toBeUndefined()
    expect(written?.remotePort).toBe(8767)
  })

  it('persists status:error when the remote start itself fails', async () => {
    const port = await findFreePort(8900, 8999)
    const server = createServer((_req, res) => { res.statusCode = 500; res.end('down') })
    servers.push(server)
    await new Promise<void>((r) => server.listen(port!, '127.0.0.1', () => r()))
    saveCodebases(codebasesPath, [{
      id: 'vnm', slug: 'vnm', type: 'remote', path: join(dir, 'remote-ws'),
      workspace: join(dir, 'remote-ws'), host: 'conan', serverName: 'vectr_vnm',
      localPort: port!, remotePort: 8767, tunnelCtl: join(dir, 'vnm.sock'), status: 'up',
    }])
    writeFileSync(instancesPath, JSON.stringify({}))
    const deps: CodebaseDeps = {
      spawnRunner: () => { throw new Error('local spawn must not run for remote') },
      sshRunner: (args) => {
        if (args.includes('-O') && args.includes('check')) {
          return { promise: Promise.resolve({ code: 0, stdout: 'Master running (pid=123)', stderr: '', signal: null }), kill() {} }
        }
        if (args.includes('vectr') && args.includes('start')) {
          return { promise: Promise.resolve({ code: 1, stdout: '', stderr: 'remote boom', signal: null }), kill() {} }
        }
        return { promise: Promise.resolve({ code: 1, stdout: '', stderr: '', signal: null }), kill() {} }
      },
      credStore: { set: () => {}, get: () => undefined, unset: () => {} },
      warn: vi.fn(),
    }
    const ctx = makeCtx()
    await startupHeal(deps, codebasesPath, instancesPath, ctx, makeConfig(instancesPath, codebasesPath))
    const [written] = loadCodebases(codebasesPath)
    expect(written?.status).toBe('error')
    expect(written?.error).toContain('remote boom')
    expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining('vnm'))
  })
})

describe('remote heal failure must not overwrite newer persisted fields (defect 1)', () => {
  it('preserves the remotePort resolved by startRemoteDaemon when its status probe fails', async () => {
    const port = await findFreePort(8900, 8999)
    const server = createServer((_req, res) => { res.statusCode = 500; res.end('down') })
    servers.push(server)
    await new Promise<void>((r) => server.listen(port!, '127.0.0.1', () => r()))
    saveCodebases(codebasesPath, [{
      id: 'vnm', slug: 'vnm', type: 'remote', path: join(dir, 'remote-ws'),
      workspace: join(dir, 'remote-ws'), host: 'conan', serverName: 'vectr_vnm',
      localPort: port!, remotePort: 8767, tunnelCtl: join(dir, 'vnm.sock'), status: 'up',
    }])
    writeFileSync(instancesPath, JSON.stringify({}))
    const deps: CodebaseDeps = {
      spawnRunner: () => { throw new Error('local spawn must not run for remote') },
      sshRunner: (args) => {
        if (args.includes('-O') && args.includes('check')) {
          return { promise: Promise.resolve({ code: 0, stdout: 'Master running (pid=123)', stderr: '', signal: null }), kill() {} }
        }
        if (args.includes('vectr') && args.includes('start')) {
          // Remote daemon rebound to a NEW port; startRemoteDaemon resolves it
          // and downgrades with it before the status probe fails.
          return { promise: Promise.resolve({ code: 0, stdout: JSON.stringify({ port: 8770 }), stderr: '', signal: null }), kill() {} }
        }
        return { promise: Promise.resolve({ code: 1, stdout: '', stderr: '', signal: null }), kill() {} }
      },
      credStore: { set: () => {}, get: () => undefined, unset: () => {} },
      warn: vi.fn(),
    }
    await startupHeal(deps, codebasesPath, instancesPath, makeCtx(), makeConfig(instancesPath, codebasesPath))
    const [written] = loadCodebases(codebasesPath)
    expect(written?.status).toBe('error')
    expect(written?.error).toContain('remote daemon status check')
    expect(written?.remotePort).toBe(8770)
    expect(written?.localPort).toBe(port)
  })

  it('preserves the localPort/tunnelPid/tunnelCtl reallocated by ensureTunnelUp when the remote start then fails', async () => {
    const oldPort = await findFreePort(8900, 8999)
    expect(oldPort).toBeGreaterThanOrEqual(8900)
    // The recorded localPort is occupied by a stale holder, so ensureTunnelUp
    // must allocate a fresh one.
    const stale = createServer((_req, res) => { res.statusCode = 500; res.end('stale') })
    servers.push(stale)
    await new Promise<void>((r) => stale.listen(oldPort!, '127.0.0.1', () => r()))
    saveCodebases(codebasesPath, [{
      id: 'vnm', slug: 'vnm', type: 'remote', path: join(dir, 'remote-ws'),
      workspace: join(dir, 'remote-ws'), host: 'conan', serverName: 'vectr_vnm',
      localPort: oldPort!, remotePort: 8767, status: 'up',
    }])
    writeFileSync(instancesPath, JSON.stringify({}))
    let newPort: number | undefined
    const deps: CodebaseDeps = {
      spawnRunner: () => { throw new Error('local spawn must not run for remote') },
      sshRunner: (args) => {
        if (args.includes('-f')) {
          const lArg = args[args.indexOf('-L') + 1] ?? ''
          const bound = Number(/127\.0\.0\.1:(\d+):/.exec(lArg)?.[1])
          return {
            promise: (async () => {
              const srv = createServer((_req, res) => { res.statusCode = 500; res.end('down') })
              servers.push(srv)
              await new Promise<void>((r) => srv.listen(bound, '127.0.0.1', () => r()))
              newPort = bound
              return { code: 0, stdout: '', stderr: '', signal: null }
            })(),
            kill() {},
          }
        }
        if (args.includes('-O') && args.includes('check')) {
          return { promise: Promise.resolve({ code: 0, stdout: 'Master running (pid=4242)', stderr: '', signal: null }), kill() {} }
        }
        if (args.includes('vectr') && args.includes('start')) {
          return { promise: Promise.resolve({ code: 1, stdout: '', stderr: 'remote boom', signal: null }), kill() {} }
        }
        return { promise: Promise.resolve({ code: 1, stdout: '', stderr: '', signal: null }), kill() {} }
      },
      credStore: { set: () => {}, get: () => undefined, unset: () => {} },
      warn: vi.fn(),
    }
    await startupHeal(deps, codebasesPath, instancesPath, makeCtx(), makeConfig(instancesPath, codebasesPath))
    expect(newPort).toBeDefined()
    expect(newPort).not.toBe(oldPort)
    const [written] = loadCodebases(codebasesPath)
    expect(written?.status).toBe('error')
    expect(written?.error).toContain('remote boom')
    expect(written?.localPort).toBe(newPort)
    expect(written?.tunnelPid).toBe(4242)
    expect(written?.tunnelCtl).toContain(`vectr-tunnel-vnm-${process.pid}.sock`)
    expect(written?.remotePort).toBe(8767)
  })
})

describe('startLocalDaemonCore pre-spawn failures persist status:error (defect 2)', () => {
  it('persists status:error when the pre-spawn registry read throws', async () => {
    const ws = join(dir, 'corrupt-registry')
    mkdirSync(ws)
    const entry = localEntry({ path: ws, workspace: ws, status: 'up', localPort: 8825 })
    saveCodebases(codebasesPath, [entry])
    const { deps, calls } = spawnDeps()
    deps.readInstances = () => { throw new Error('corrupt instances.json') }
    await expect(startLocalDaemon(deps, codebasesPath, entry))
      .rejects.toThrow(/cannot read daemon registry for pre-spawn reuse check/)
    expect(calls).toHaveLength(0)
    const [written] = loadCodebases(codebasesPath)
    expect(written?.status).toBe('error')
    expect(written?.error).toContain('cannot read daemon registry for pre-spawn reuse check')
    expect(written?.localPort).toBe(8825)
  })

  it('persists status:error when the mode-check registry read throws after a clean reuse check', async () => {
    const ws = join(dir, 'mode-check-throws')
    mkdirSync(ws)
    const entry = localEntry({ path: ws, workspace: ws, status: 'up' })
    saveCodebases(codebasesPath, [entry])
    const { deps, calls } = spawnDeps()
    let reads = 0
    deps.readInstances = () => {
      reads += 1
      if (reads === 1) return {}
      throw new Error('registry vanished')
    }
    await expect(startLocalDaemon(deps, codebasesPath, entry))
      .rejects.toThrow(/cannot read daemon registry for mode check/)
    expect(calls).toHaveLength(0)
    const [written] = loadCodebases(codebasesPath)
    expect(written?.status).toBe('error')
    expect(written?.error).toContain('cannot read daemon registry for mode check')
  })

  it('persists status:error for a missing path instead of leaving status:up', async () => {
    const ws = join(dir, 'no-path')
    mkdirSync(ws)
    const entry = localEntry({ path: '', workspace: ws, status: 'up', localPort: 8825 })
    saveCodebases(codebasesPath, [entry])
    const { deps, calls } = spawnDeps()
    await expect(startLocalDaemon(deps, codebasesPath, entry)).rejects.toThrow(/has no path/)
    expect(calls).toHaveLength(0)
    const [written] = loadCodebases(codebasesPath)
    expect(written?.status).toBe('error')
    expect(written?.error).toContain('has no path')
    expect(written?.localPort).toBe(8825)
  })

  it('startupHeal persists status:error (not stale up) when instances.json is corrupt', async () => {
    const ws = join(dir, 'heal-corrupt')
    mkdirSync(ws)
    saveCodebases(codebasesPath, [localEntry({ path: ws, workspace: ws, status: 'up', localPort: 8825 })])
    writeFileSync(instancesPath, '{ not json')
    const { deps, calls } = spawnDeps()
    deps.readInstances = () => { throw new Error('corrupt instances.json') }
    await startupHeal(deps, codebasesPath, instancesPath, makeCtx(), makeConfig(instancesPath, codebasesPath))
    expect(calls).toHaveLength(0)
    const [written] = loadCodebases(codebasesPath)
    expect(written?.status).toBe('error')
    expect(written?.error).toContain('cannot read daemon registry for pre-spawn reuse check')
  })
})

describe('startAllDaemons registered-only: probe before stat (defect 3)', () => {
  it('reports already-running and persists up when the recorded port answers but the directory is gone', async () => {
    const missing = join(dir, 'gone-but-live')
    saveCodebases(codebasesPath, [
      localEntry({ id: 'gone-live', slug: 'gone-live', path: missing, workspace: missing, localPort: 5601, status: 'error', error: 'stale failure' }),
    ])
    const starts: VectrStartOptions[] = []
    const deps: StartAllDeps = {
      readInstances: () => ({}),
      probe: async (e) => ({ alive: e.port === 5601, reason: 'PORT_CLOSED' }) satisfies AliveDiagnosis,
      start: async (o) => { starts.push(o); return { ok: true } satisfies StartResult },
      discover: () => [],
      codebasesPath,
      warn: vi.fn(),
    }
    const result = await startAllDaemons(deps, {})
    expect(starts).toHaveLength(0)
    expect(result.results).toEqual([{ workspace: missing, port: 5601, status: 'already-running' }])
    expect(result.alreadyRunning).toBe(1)
    expect(result.failed).toBe(0)
    const [written] = loadCodebases(codebasesPath)
    expect(written?.status).toBe('up')
    expect(written?.localPort).toBe(5601)
    expect(written?.error).toBeUndefined()
  })
})


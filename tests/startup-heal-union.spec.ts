/**
 * startupHeal union coverage (bilibili-tv): registered codebases ∪ local
 * instances.json entries ∪ DSH-discovered workspaces. Unregistered starts must
 * NOT write vectr-codebases.json (persist() is slug-keyed and would silently
 * register them).
 */
import { createServer, type Server } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { _resetStartupHealCooldownForTests, startupHeal, type Config } from '../src/index.ts'
import { saveCodebases, type CodebaseDeps, type SpawnRunner } from '../src/codebases.ts'
import type { Context } from '@deepseek-ai/cordis'

function makeCtx() {
  return { logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } } as unknown as Context
}
function makeConfig(instancesPath: string, codebasesPath: string): Required<Config> {
  return {
    instancesPath, serverName: 'vectr', toolCallTimeoutMs: 10000, reconnect: { enabled: true, initialDelayMs: 1, maxDelayMs: 10, maxAttempts: 1 },
    codebasesPath, secretsPath: '/tmp/secrets.json', modesPath: '/tmp/modes.json',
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
  dir = mkdtempSync(join(tmpdir(), 'vectr-heal-union-'))
  codebasesPath = join(dir, 'codebases.json')
  instancesPath = join(dir, 'instances.json')
})
afterEach(() => {
  for (const s of servers) s.close()
  servers = []
  rmSync(dir, { recursive: true, force: true })
})

function spawnDeps(portFor: (args: string[]) => number): { deps: CodebaseDeps; calls: string[][] } {
  const calls: string[][] = []
  const spawnRunner: SpawnRunner = (_cmd, args) => {
    calls.push(args)
    return { promise: Promise.resolve({ code: 0, stdout: JSON.stringify({ status: 'ready', port: portFor(args) }), stderr: '', signal: null }), kill() {} }
  }
  return { deps: { spawnRunner, sshRunner: () => { throw new Error('ssh unused') }, credStore: { set: () => {}, get: () => undefined, unset: () => {} }, warn: vi.fn() }, calls }
}

describe('startupHeal union', () => {
  it('heals a local instance-only workspace (bilibili-tv) without registering it', async () => {
    const ws = join(dir, 'bilibili-tv')
    mkdirSync(ws)
    writeFileSync(instancesPath, JSON.stringify({ dead: { workspace: ws, port: 1, mode: 'full', host: '127.0.0.1' } }))
    const { deps, calls } = spawnDeps(() => 8999)
    await startupHeal(deps, codebasesPath, instancesPath, makeCtx(), makeConfig(instancesPath, codebasesPath))
    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual(['start', '--path', ws, '--json'])
    expect(existsSync(codebasesPath)).toBe(false)
  })

  it('does not restart an instance-only daemon that already answers', async () => {
    const ws = join(dir, 'live-one')
    mkdirSync(ws)
    const server = createServer((_req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ fully_ready: true, workspace_root: ws })) })
    servers.push(server)
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const port = (server.address() as AddressInfo).port
    writeFileSync(instancesPath, JSON.stringify({ live: { workspace: ws, port, pid: process.pid, mode: 'full', host: '127.0.0.1' } }))
    const { deps, calls } = spawnDeps(() => port)
    await startupHeal(deps, codebasesPath, instancesPath, makeCtx(), makeConfig(instancesPath, codebasesPath))
    expect(calls).toHaveLength(0)
  })

  it('heals a discovered-only workspace and skips missing / duplicate paths without registering', async () => {
    const ws = join(dir, 'discovered')
    mkdirSync(ws)
    writeFileSync(instancesPath, JSON.stringify({}))
    const { deps, calls } = spawnDeps(() => 8998)
    const ctx = makeCtx()
    await startupHeal(deps, codebasesPath, instancesPath, ctx, makeConfig(instancesPath, codebasesPath), {
      discover: () => [{ workspace: ws }, { workspace: `${ws}/` }, { workspace: join(dir, 'missing') }],
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual(['start', '--path', ws, '--json'])
    expect(existsSync(codebasesPath)).toBe(false)
    expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining('missing'))
  })

  it('dedupes an instance already covered by a registered codebase (one start only)', async () => {
    const ws = join(dir, 'registered-one')
    mkdirSync(ws)
    saveCodebases(codebasesPath, [{ id: 'reg', slug: 'reg', type: 'local', path: ws, workspace: ws, serverName: 'vectr_reg', localPort: 1, status: 'down' }])
    writeFileSync(instancesPath, JSON.stringify({ reg: { workspace: ws, port: 1, mode: 'full', host: '127.0.0.1' } }))
    const { deps, calls } = spawnDeps(() => 8997)
    await startupHeal(deps, codebasesPath, instancesPath, makeCtx(), makeConfig(instancesPath, codebasesPath), { discover: () => [{ workspace: ws }] })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.[2]).toBe(ws)
  })

  it('still heals a dead instances record for the owning workspace of a registered entry', async () => {
    // Counterexample to covering `entry.workspace`: the registered daemon
    // serves `daemonDir` (its instances.json key), while `owner` is only
    // the owning workspace. A dead instances record for `owner` is a
    // distinct daemon and must be healed (`start --path owner`), not
    // suppressed by the registered entry.
    const daemonDir = join(dir, 'daemon-dir')
    const owner = join(dir, 'owner')
    mkdirSync(daemonDir)
    mkdirSync(owner)
    saveCodebases(codebasesPath, [{ id: 'reg', slug: 'reg', type: 'local', path: daemonDir, workspace: owner, serverName: 'vectr_reg', localPort: 1, status: 'down' }])
    writeFileSync(instancesPath, JSON.stringify({ dead: { workspace: owner, port: 8807, mode: 'full', host: '127.0.0.1' } }))
    const { deps, calls } = spawnDeps(() => 8997)
    await startupHeal(deps, codebasesPath, instancesPath, makeCtx(), makeConfig(instancesPath, codebasesPath))
    expect(calls).toHaveLength(2)
    expect(calls[0]).toEqual(['start', '--path', daemonDir, '--json'])
    expect(calls[1]).toEqual(['start', '--path', owner, '--json'])
  })

  it('does not spawn for a discovered workspace whose daemon appeared mid-sweep', async () => {
    // The initial snapshot says the discovered workspace is dead (port 1).
    // While the registered entry heals, its spawn records a LIVE daemon for
    // the discovered workspace. The instances phase re-reads the registry
    // before probing, so it sees the live record and skips the workspace
    // (marking it covered) before the discovery phase ever runs; the
    // discovery phase's own fresh probe is a second guard on the same
    // mid-sweep race.
    const regWs = join(dir, 'reg-one')
    const discoveredWs = join(dir, 'appeared')
    mkdirSync(regWs)
    mkdirSync(discoveredWs)
    const server = createServer((_req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ fully_ready: true, workspace_root: discoveredWs })) })
    servers.push(server)
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const livePort = (server.address() as AddressInfo).port
    saveCodebases(codebasesPath, [{ id: 'reg', slug: 'reg', type: 'local', path: regWs, workspace: regWs, serverName: 'vectr_reg', localPort: 1, status: 'down' }])
    writeFileSync(instancesPath, JSON.stringify({ dead: { workspace: discoveredWs, port: 1, mode: 'full', host: '127.0.0.1' } }))
    const calls: string[][] = []
    const deps: CodebaseDeps = {
      spawnRunner: (_cmd, args) => {
        calls.push(args)
        writeFileSync(instancesPath, JSON.stringify({ live: { workspace: discoveredWs, port: livePort, pid: process.pid, mode: 'full', host: '127.0.0.1' } }))
        return { promise: Promise.resolve({ code: 0, stdout: JSON.stringify({ status: 'ready', port: 8996 }), stderr: '', signal: null }), kill() {} }
      },
      sshRunner: () => { throw new Error('ssh unused') },
      credStore: { set: () => {}, get: () => undefined, unset: () => {} },
      warn: vi.fn(),
    }
    await startupHeal(deps, codebasesPath, instancesPath, makeCtx(), makeConfig(instancesPath, codebasesPath), { discover: () => [{ workspace: discoveredWs }] })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual(['start', '--path', regWs, '--json'])
  })

  it('skips a non-loopback instance entry (remote tunnel territory)', async () => {
    writeFileSync(instancesPath, JSON.stringify({ remote: { workspace: '/home/csy/Work/x', port: 1, host: '192.0.2.1' } }))
    const { deps, calls } = spawnDeps(() => 8996)
    await startupHeal(deps, codebasesPath, instancesPath, makeCtx(), makeConfig(instancesPath, codebasesPath))
    expect(calls).toHaveLength(0)
  })

  it('still heals instances and discovery when the codebases metadata is corrupt', async () => {
    // Break being caught: `loadCodebases` throws on malformed JSON and the
    // uncaught throw used to abort startupHeal before the instances /
    // discovery phases ever ran. The registered phase must degrade to
    // "no registered entries" (with a warn naming the file), not abort.
    const instanceWs = join(dir, 'instance-only')
    const discoveredWs = join(dir, 'discovered-only')
    mkdirSync(instanceWs)
    mkdirSync(discoveredWs)
    writeFileSync(codebasesPath, '{corrupt-json')
    writeFileSync(instancesPath, JSON.stringify({ dead: { workspace: instanceWs, port: 1, mode: 'full', host: '127.0.0.1' } }))
    const { deps, calls } = spawnDeps(() => 8995)
    const ctx = makeCtx()
    await expect(startupHeal(deps, codebasesPath, instancesPath, ctx, makeConfig(instancesPath, codebasesPath), {
      discover: () => [{ workspace: discoveredWs }],
    })).resolves.toBeUndefined()
    expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining(codebasesPath))
    expect(calls).toHaveLength(2)
    expect(calls[0]).toEqual(['start', '--path', instanceWs, '--json'])
    expect(calls[1]).toEqual(['start', '--path', discoveredWs, '--json'])
    // Unregistered starts never rewrite the (corrupt) metadata file.
    expect(readFileSync(codebasesPath, 'utf8')).toBe('{corrupt-json')
  })
})

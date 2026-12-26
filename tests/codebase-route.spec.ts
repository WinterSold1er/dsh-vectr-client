/**
 * 改动3 route tests.
 *
 * - Unit: `slugFromPathname` strips the `/test` (and any deeper) action suffix
 *   so `POST /api/vectr/codebases/:slug/test` resolves the same slug as the bare
 *   `DELETE /api/vectr/codebases/:slug` path. This was the root-cause of the
 *   404: the slug was derived as `demo/test` and never matched a persisted entry.
 * - Integration: drives the REAL `registerCodebaseRoutes` handler (no stub) with
 *   a seeded meta entry and a fake `/v1/status` server, asserting
 *   `POST /:slug/test` → 200 (was 404), `DELETE /:slug` → 200, and a slug-less
 *   request → 400.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type Server } from 'node:http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { registerCodebaseRoutes, slugFromPathname } from '../src/index.ts'

type Registration = { kind: 'exact' | 'prefix'; path: string; handler: (req: unknown, res: unknown) => Promise<void> }

let tmp: string
let codebasesPath: string
let secretsPath: string
// The routes read and prune the daemon registry, so it has to be a scratch file:
// left to the default, these tests rewrite the real ~/.vectr/instances.json.
let instancesPath: string
let modesPath: string

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vectr-route-'))
  codebasesPath = join(tmp, 'codebases.json')
  secretsPath = join(tmp, 'secrets.json')
  instancesPath = join(tmp, 'instances.json')
  modesPath = join(tmp, 'vectr-modes.json')
  await writeFile(codebasesPath, '[]')
  await writeFile(secretsPath, '{}')
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

describe('slugFromPathname', () => {
  it('strips a /test action suffix', () => {
    expect(slugFromPathname('/api/vectr/codebases/demo/test')).toBe('demo')
  })
  it('returns the slug for a bare path', () => {
    expect(slugFromPathname('/api/vectr/codebases/demo')).toBe('demo')
  })
  it('takes only the first segment for deeper paths', () => {
    expect(slugFromPathname('/api/vectr/codebases/demo/extra/deep')).toBe('demo')
  })
  it('returns empty when no slug segment', () => {
    expect(slugFromPathname('/api/vectr/codebases/')).toBe('')
  })
})

function captureRegistrations(): Registration[] {
  const registrations: Registration[] = []
  const fakeWebServer = {
    register: (r: Registration) => {
      registrations.push(r)
      return () => {}
    },
  }
  const ctx = {
    get: (s: string) => (s === 'webServer' ? fakeWebServer : undefined),
    effect: (fn: () => unknown) => fn(),
    logger: { warn() {}, info() {}, error() {} },
  } as unknown as Context
  registerCodebaseRoutes(ctx, codebasesPath, secretsPath, instancesPath, { modesPath })
  return registrations
}

async function startStatusServer(): Promise<{ port: number; close: () => Promise<void> }> {
  const server: Server = createServer((_req, res) => {
    res.statusCode = 200
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ ready: true }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  const port = typeof addr === 'object' && addr !== null ? (addr as { port: number }).port : 0
  return { port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}

describe('codebases /test route (root-cause slug fix)', () => {
  it('POST /:slug/test returns 200, DELETE /:slug returns 200, missing slug 400', async () => {
    const status = await startStatusServer()
    // Seed a local codebase whose localPort is the fake /v1/status server.
    await writeFile(codebasesPath, JSON.stringify([
      { id: 'demo', slug: 'demo', type: 'local', path: '/tmp/demo', serverName: 'vectr_demo', localPort: status.port, status: 'up' },
    ]))
    const registrations = captureRegistrations()
    const prefix = registrations.find(r => r.kind === 'prefix')!
    const call = async (method: string, path: string): Promise<{ code: number; body: string }> => {
      let code = -1
      let body = ''
      const res = {
        writeHead(c: number) { code = c },
        end(payload: string) { body = payload },
      }
      await prefix.handler!({ method, url: `http://localhost${path}` }, res)
      return { code, body }
    }

    const testRes = await call('POST', '/api/vectr/codebases/demo/test')
    expect(testRes.code).toBe(200)
    expect(JSON.parse(testRes.body)).toMatchObject({ ok: true })

    const delRes = await call('DELETE', '/api/vectr/codebases/demo')
    expect(delRes.code).toBe(200)
    expect(JSON.parse(delRes.body)).toMatchObject({ ok: true })

    const missingRes = await call('POST', '/api/vectr/codebases/')
    expect(missingRes.code).toBe(400)
    expect(JSON.parse(missingRes.body)).toMatchObject({ error: 'missing codebase slug' })

    await status.close()
  })
})

describe('codebases routes with empty meta (404 branch)', () => {
  /** Drive the real prefix handler with the (empty) seeded meta. */
  async function call(method: string, path: string): Promise<{ code: number; body: string }> {
    const registrations = captureRegistrations()
    const prefix = registrations.find(r => r.kind === 'prefix')!
    let code = -1
    let body = ''
    const res = {
      writeHead(c: number) { code = c },
      end(payload: string) { body = payload },
    }
    await prefix.handler!({ method, url: `http://localhost${path}` }, res)
    return { code, body }
  }

  it('POST /:slug/test returns 404 (find()===undefined branch)', async () => {
    const res = await call('POST', '/api/vectr/codebases/ghost/test')
    expect(res.code).toBe(404)
    expect(JSON.parse(res.body)).toMatchObject({ ok: false, error: 'no such codebase' })
  })

  it('POST /:slug/start returns 404 (find()===undefined branch)', async () => {
    const res = await call('POST', '/api/vectr/codebases/ghost/start')
    expect(res.code).toBe(404)
    expect(JSON.parse(res.body)).toMatchObject({ ok: false, error: 'no such codebase' })
  })

  it('DELETE /:slug returns 404 (find()===undefined branch)', async () => {
    const res = await call('DELETE', '/api/vectr/codebases/ghost')
    expect(res.code).toBe(404)
    expect(JSON.parse(res.body)).toMatchObject({ ok: false, error: 'no such codebase' })
  })
})

describe('codebases /:slug/start post-start probe (production wiring)', () => {
  // Break being caught: registerCodebaseRoutes built its deps without
  // `postStartProbe`, so a spawn that reported a port (but whose daemon
  // never answered) was persisted as `status: 'up'` and the route returned
  // 200. The production wiring must gate `up` on the real daemon probe.
  // A fake `vectr` on PATH makes the spawn succeed deterministically; the
  // reported port is closed, so the real `daemonAliveProbe` (TCP + HTTP
  // /v1/status) fails — no spawn/probe fakes are substituted.
  const originalPath = process.env.PATH
  afterEach(() => {
    process.env.PATH = originalPath
  })

  function installFakeVectr(scriptBody: string): void {
    const bin = join(tmp, 'bin')
    mkdirSync(bin, { recursive: true })
    const exe = join(bin, 'vectr')
    writeFileSync(exe, `#!/bin/sh\n${scriptBody}\n`)
    chmodSync(exe, 0o755)
    process.env.PATH = `${bin}:${originalPath ?? ''}`
  }

  async function callStart(cliTimeoutMs = 5_000): Promise<{ code: number; body: string }> {
    const registrations: Registration[] = []
    const fakeWebServer = {
      register: (r: Registration) => {
        registrations.push(r)
        return () => {}
      },
    }
    const ctx = {
      get: (s: string) => (s === 'webServer' ? fakeWebServer : undefined),
      effect: (fn: () => unknown) => fn(),
      logger: { warn() {}, info() {}, error() {} },
    } as unknown as Context
    registerCodebaseRoutes(ctx, codebasesPath, secretsPath, instancesPath, {
      modesPath,
      daemonHttpTimeoutMs: 300,
      daemonTcpTimeoutMs: 100,
      cliTimeoutMs,
    })
    const prefix = registrations.find(r => r.kind === 'prefix')!
    let code = -1
    let body = ''
    const res = {
      writeHead(c: number) { code = c },
      end(payload: string) { body = payload },
    }
    await prefix.handler!({ method: 'POST', url: 'http://localhost/api/vectr/codebases/demo/start' }, res)
    return { code, body }
  }

  it('returns 500 and does not write status up when the post-start probe fails', async () => {
    const ws = join(tmp, 'demo')
    mkdirSync(ws)
    await writeFile(codebasesPath, JSON.stringify([
      { id: 'demo', slug: 'demo', type: 'local', path: ws, workspace: ws, serverName: 'vectr_demo', status: 'down' },
    ]))
    installFakeVectr(`printf '%s' '{"status":"ready","port":1}'`)

    const res = await callStart()

    expect(res.code).toBe(500)
    expect(JSON.parse(res.body)).toMatchObject({ ok: false })
    expect(JSON.parse(res.body).error).toContain('daemon not ready')
    const [written] = JSON.parse(readFileSync(codebasesPath, 'utf8')) as Array<{ status: string, error?: string }>
    expect(written?.status).toBe('error')
    expect(written?.error).toContain('daemon not ready')
  })

  it('bounds a hung vectr start by the configured cliTimeoutMs and does not write up', async () => {
    // The route must forward cliTimeoutMs as the spawn timeout: a `vectr`
    // that never exits is killed after 150ms (not after the 30s default),
    // surfaced as a 500, and persisted as status:'error' (never 'up').
    // `sleep` dies on the
    // SIGTERM escalation.
    const ws = join(tmp, 'demo')
    mkdirSync(ws)
    await writeFile(codebasesPath, JSON.stringify([
      { id: 'demo', slug: 'demo', type: 'local', path: ws, workspace: ws, serverName: 'vectr_demo', status: 'down' },
    ]))
    installFakeVectr('exec sleep 30')
    const started = Date.now()
    const res = await callStart(150)
    const elapsed = Date.now() - started

    expect(res.code).toBe(500)
    // A signaled exit is reported as `killed` before the stderr annotation
    // (see startLocalDaemonCore); the proof the 150ms config reached the
    // spawn is the elapsed bound — the 30s default would not return here.
    expect(JSON.parse(res.body).error).toContain('was killed (SIGTERM)')
    expect(elapsed).toBeLessThan(5_000)
    const [written] = JSON.parse(readFileSync(codebasesPath, 'utf8')) as Array<{ status: string, error?: string }>
    expect(written?.status).toBe('error')
    expect(written?.error).toContain('SIGTERM')
  })
})

describe('primary /start route goes through the spawn funnel', () => {
  const originalPath = process.env.PATH
  afterEach(() => {
    process.env.PATH = originalPath
  })

  async function startWarmingStatusServer(ws: string): Promise<{ port: number; close: () => Promise<void> }> {
    const server = createServer((_req, res) => {
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
      // Phase-2 warmup shape: answers HTTP, fully_ready still false.
      res.end(JSON.stringify({ workspace_root: ws, fully_ready: false, reindex_in_progress: false }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address()
    const port = typeof addr === 'object' && addr !== null ? (addr as { port: number }).port : 0
    return { port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
  }

  function installCountingFakeVectr(marker: string, port: number): void {
    const bin = join(tmp, 'bin')
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'vectr'), `#!/bin/sh\ntouch "${marker}"\nprintf '%s' '{"status":"ready","port":${port}}'\n`)
    chmodSync(join(bin, 'vectr'), 0o755)
    process.env.PATH = `${bin}:${originalPath ?? ''}`
  }

  async function callPrimaryStart(ws: string): Promise<{ code: number; body: string }> {
    const registrations: Registration[] = []
    const ctx = {
      get: (s: string) => (s === 'webServer' ? { register: (r: Registration) => { registrations.push(r); return () => {} } } : undefined),
      effect: (fn: () => unknown) => fn(),
      logger: { warn() {}, info() {}, error() {} },
    } as unknown as Context
    registerCodebaseRoutes(ctx, codebasesPath, secretsPath, instancesPath, {
      modesPath,
      daemonHttpTimeoutMs: 300,
      daemonTcpTimeoutMs: 100,
      cliTimeoutMs: 5_000,
    })
    const prefix = registrations.find(r => r.kind === 'prefix')!
    let code = -1
    let body = ''
    await prefix.handler!({ method: 'POST', url: `http://localhost/api/vectr/codebases/primary/start?workspace=${encodeURIComponent(ws)}` }, {
      writeHead(c: number) { code = c },
      end(payload: string) { body = payload },
    })
    return { code, body }
  }

  it('reuses a warming daemon already in the registry without invoking vectr', async () => {
    const ws = join(tmp, 'demo')
    mkdirSync(ws)
    const status = await startWarmingStatusServer(ws)
    const marker = join(tmp, 'vectr-invoked')
    installCountingFakeVectr(marker, status.port)
    await writeFile(instancesPath, JSON.stringify({ somekey: { workspace: ws, port: status.port, host: '127.0.0.1' } }))

    const res = await callPrimaryStart(ws)

    expect(res.code).toBe(200)
    expect(JSON.parse(res.body)).toMatchObject({ ok: true, slug: 'primary', localPort: status.port })
    expect(existsSync(marker)).toBe(false)
    await status.close()
  })

  it('spawns once via the funnel and accepts a warming (fully_ready=false) answer', async () => {
    const ws = join(tmp, 'demo')
    mkdirSync(ws)
    const status = await startWarmingStatusServer(ws)
    const marker = join(tmp, 'vectr-invoked')
    installCountingFakeVectr(marker, status.port)
    await writeFile(instancesPath, '{}')

    const res = await callPrimaryStart(ws)

    expect(res.code).toBe(200)
    expect(JSON.parse(res.body)).toMatchObject({ ok: true, slug: 'primary', localPort: status.port })
    expect(existsSync(marker)).toBe(true)
    await status.close()
  })
})

/**
 * Workspace discovery union (T1).
 *
 * `GET /api/vectr/workspaces` must list every workspace DSH knows about, not
 * only the ones a daemon wrote into `~/.vectr/instances.json`. These tests pin
 * the two halves of that union — {@link discoverWorkspaceRoots} reading DSH's
 * own registry, and {@link scanWorkspaces} merging it in — with a temp fixture
 * standing in for `$HOME` (never the real one).
 */
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import {
  DEFAULT_DSH_WORKSPACE_FILE,
  discoverWorkspaceRoots,
  normalizeWorkspacePath,
  scanWorkspaces,
} from '../src/workspaces.ts'

const ctx = { logger: { info() {}, warn() {}, error() {} } } as unknown as Context

/** A daemon that answers `/v1/status` like a live vectr daemon. */
function startDaemon(): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      if (new URL(req.url ?? '/', 'http://x').pathname === '/v1/status') {
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ fully_ready: true, mode: 'full' }))
        return
      }
      res.statusCode = 404
      res.end()
    })
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: (server.address() as AddressInfo).port })
    })
  })
}

/** DSH unit store: `{ unit, global, tables: { workspaces: { [id]: { path, title } } } }`. */
function dshStore(workspaces: Record<string, { path?: unknown; title?: unknown }>): unknown {
  return { unit: { name: 'workspace', version: 2 }, global: {}, tables: { workspaces } }
}

/**
 * DSH unit v3 store: workspace records carry `defaultEnvironmentId` and no
 * `path`; roots live in `tables.environments[<id>].resources[]`.
 */
function dshV3Store(workspaces: unknown, environments?: unknown): unknown {
  return {
    unit: { name: 'workspace', version: 3 },
    global: {},
    tables: environments === undefined ? { workspaces } : { workspaces, environments },
  }
}

let tmp: string
let registryPath: string
let dshPath: string
let daemon: Server | undefined

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vectr-discovery-'))
  registryPath = join(tmp, 'instances.json')
  dshPath = join(tmp, 'workspace.json')
})

afterEach(async () => {
  if (daemon !== undefined) {
    const closing = daemon
    daemon = undefined
    await new Promise<void>((resolve) => closing.close(() => resolve()))
  }
  await rm(tmp, { recursive: true, force: true })
})

describe('discoverWorkspaceRoots', () => {
  it('degrades to an empty list (and reports once) when the DSH store is missing', () => {
    const errors: unknown[] = []
    const roots = discoverWorkspaceRoots(join(tmp, 'absent.json'), (error) => errors.push(error))
    expect(roots).toEqual([])
    expect(errors).toHaveLength(1)
  })

  it('degrades to an empty list (and reports once) when the DSH store is unparseable', async () => {
    await writeFile(dshPath, '{ this is not json')
    const errors: unknown[] = []
    const roots = discoverWorkspaceRoots(dshPath, (error) => errors.push(error))
    expect(roots).toEqual([])
    expect(errors).toHaveLength(1)
  })

  it('reads path + title, skips unusable records, and dedupes by normalized path', async () => {
    await writeFile(dshPath, JSON.stringify(dshStore({
      a: { path: '/ws/alpha', title: '  Alpha  ' },
      b: { path: '/ws/beta' },
      c: { path: 'relative/nope', title: 'relative is not a workspace' },
      d: { title: 'no path at all' },
      e: { path: 42 },
      f: { path: '/ws/alpha/' },
    })))

    const roots = discoverWorkspaceRoots(dshPath)

    expect(roots).toEqual([
      { workspace: '/ws/alpha', title: 'Alpha' },
      { workspace: '/ws/beta' },
    ])
    // The title key is absent (not empty) when DSH has no title for a workspace.
    expect('title' in roots[1]!).toBe(false)
  })

  it('resolves v3 workspaces through defaultEnvironmentId into environments resources', async () => {
    await writeFile(dshPath, JSON.stringify(dshV3Store(
      {
        'uuid-alpha': { title: '  Strata  ', defaultEnvironmentId: 'env-alpha', sessionIds: ['s1'] },
        'uuid-beta': { defaultEnvironmentId: 'env-beta' },
      },
      {
        // First `dir` resource wins; non-dir and later dir resources are ignored.
        'env-alpha': {
          id: 'env-alpha',
          resources: [
            { kind: 'file', path: '/tmp/not-a-workspace' },
            { kind: 'dir', path: '/ws/strata' },
            { kind: 'dir', path: '/ws/strata-second' },
          ],
        },
        'env-beta': { resources: [{ kind: 'dir', path: '/ws/beta' }] },
      },
    )))

    const errors: unknown[] = []
    const roots = discoverWorkspaceRoots(dshPath, (error) => errors.push(error))

    expect(roots).toEqual([
      { workspace: '/ws/strata', title: 'Strata' },
      { workspace: '/ws/beta' },
    ])
    expect(errors).toEqual([])
    expect('title' in roots[1]!).toBe(false)
  })

  it('supports array-shaped workspaces and environments, looking environments up by id', async () => {
    await writeFile(dshPath, JSON.stringify(dshV3Store(
      [
        { title: 'Array One', defaultEnvironmentId: 'env-1' },
        { title: 'Array Two', defaultEnvironmentId: 'env-2' },
      ],
      // Deliberately reversed: order in the array must not decide the match.
      [
        { id: 'env-2', resources: [{ kind: 'dir', path: '/ws/two' }] },
        { id: 'env-1', resources: [{ kind: 'dir', path: '/ws/one' }] },
      ],
    )))

    expect(discoverWorkspaceRoots(dshPath)).toEqual([
      { workspace: '/ws/one', title: 'Array One' },
      { workspace: '/ws/two', title: 'Array Two' },
    ])
  })

  it('supports array-shaped legacy workspaces with direct paths', async () => {
    await writeFile(dshPath, JSON.stringify(dshV3Store([
      { path: '/ws/legacy-a', title: '  Legacy A  ' },
      { path: 'relative/nope', title: 'relative is not a workspace' },
      { path: '/ws/legacy-b' },
    ])))

    expect(discoverWorkspaceRoots(dshPath)).toEqual([
      { workspace: '/ws/legacy-a', title: 'Legacy A' },
      { workspace: '/ws/legacy-b' },
    ])
  })

  it('skips v3 records with missing env, no dir resource, relative dir path, or missing defaultEnvironmentId', async () => {
    await writeFile(dshPath, JSON.stringify(dshV3Store(
      {
        missing: { title: 'Missing', defaultEnvironmentId: 'env-absent' },
        nodir: { title: 'No dir', defaultEnvironmentId: 'env-nodir' },
        relative: { title: 'Relative', defaultEnvironmentId: 'env-relative' },
        noid: { title: 'No id' },
        good: { title: 'Good', defaultEnvironmentId: 'env-good' },
      },
      {
        'env-nodir': {
          resources: [
            { kind: 'file', path: '/ws/file-only' },
            { kind: 'dir', path: '' },
            { path: '/ws/kindless' },
          ],
        },
        'env-relative': { resources: [{ kind: 'dir', path: 'relative/ws' }] },
        'env-good': { resources: [{ kind: 'dir', path: '/ws/good' }] },
      },
    )))

    const errors: unknown[] = []
    const roots = discoverWorkspaceRoots(dshPath, (error) => errors.push(error))

    expect(roots).toEqual([{ workspace: '/ws/good', title: 'Good' }])
    // Per-record skips are silent: only read/parse failures report via onError.
    expect(errors).toEqual([])
  })

  it('skips all v3 records when environments is missing or malformed, without onError', async () => {
    const workspaces = { a: { title: 'A', defaultEnvironmentId: 'env-a' } }
    const fixtures: unknown[] = [
      dshV3Store(workspaces),
      dshV3Store(workspaces, 'not-a-table'),
      dshV3Store(workspaces, { 'env-a': { resources: 'not-an-array' } }),
      dshV3Store(workspaces, { 'env-a': 'not-an-environment' }),
    ]

    for (const fixture of fixtures) {
      await writeFile(dshPath, JSON.stringify(fixture))
      const errors: unknown[] = []
      expect(discoverWorkspaceRoots(dshPath, (error) => errors.push(error))).toEqual([])
      expect(errors).toEqual([])
    }
  })

  it('dedupes v3 workspaces resolving to the same normalized path and prefers record.path over the environment', async () => {
    await writeFile(dshPath, JSON.stringify(dshV3Store(
      {
        a: { title: 'First', defaultEnvironmentId: 'env-shared' },
        b: { title: 'Second', defaultEnvironmentId: 'env-shared' },
        c: { path: '/ws/direct', title: 'Direct wins', defaultEnvironmentId: 'env-elsewhere' },
        d: { path: '/ws/direct/', title: 'Direct duplicate' },
      },
      {
        'env-shared': { resources: [{ kind: 'dir', path: '/ws/shared' }] },
        'env-elsewhere': { resources: [{ kind: 'dir', path: '/ws/should-not-win' }] },
      },
    )))

    expect(discoverWorkspaceRoots(dshPath)).toEqual([
      { workspace: '/ws/shared', title: 'First' },
      { workspace: '/ws/direct', title: 'Direct wins' },
    ])
  })

  it('treats a store without tables.workspaces as empty, not as an error', async () => {
    await writeFile(dshPath, JSON.stringify({ unit: { name: 'workspace' }, global: {} }))
    expect(discoverWorkspaceRoots(dshPath)).toEqual([])
  })

  it('normalizes equivalent spellings to one dedupe key', () => {
    expect(normalizeWorkspacePath('/ws/a/')).toBe(normalizeWorkspacePath('/ws/a'))
    expect(normalizeWorkspacePath('/ws/./a')).toBe('/ws/a')
  })

  it('points at DSH\'s own storage file by default', () => {
    expect(DEFAULT_DSH_WORKSPACE_FILE.endsWith(join('storages', 'workspace.json'))).toBe(true)
  })
})

describe('scanWorkspaces union', () => {
  it('keeps the registry-only behaviour when no discovery source is injected', async () => {
    const views = await scanWorkspaces(ctx, join(tmp, 'absent-instances.json'), { codebasesPath: join(tmp, 'absent-codebases.json') })
    expect(views).toEqual([])
  })

  it('lists a discovered workspace that has no daemon as not started', async () => {
    const live = await startDaemon()
    daemon = live.server
    await writeFile(registryPath, JSON.stringify({
      aa: { workspace: '/ws/live', port: live.port, pid: process.pid, mode: 'full', host: '127.0.0.1' },
    }))
    await writeFile(dshPath, JSON.stringify(dshStore({
      a: { path: '/ws/live', title: 'live one' },
      b: { path: '/ws/never-started', title: 'never started' },
    })))

    const views = await scanWorkspaces(ctx, registryPath, {
      discover: () => discoverWorkspaceRoots(dshPath),
      // Absent metadata file keeps the badge hermetic: nothing is registered.
      codebasesPath: join(tmp, 'absent-codebases.json'),
    })

    expect(views).toHaveLength(2)
    expect(views[0]).toMatchObject({ workspace: '/ws/live', live: true, title: 'live one' })
    expect(views[1]).toEqual({
      workspace: '/ws/never-started',
      title: 'never started',
      live: false,
      registered: false,
      reason: 'not started',
      error: 'daemon not started',
    })
  })

  it('lists a v3-discovered workspace that has no daemon as not started', async () => {
    await writeFile(dshPath, JSON.stringify(dshV3Store(
      { 'uuid-v3': { title: 'V3 Only', defaultEnvironmentId: 'env-v3', sessionIds: [] } },
      { 'env-v3': { resources: [{ kind: 'dir', path: '/ws/v3-only' }] } },
    )))

    const views = await scanWorkspaces(ctx, join(tmp, 'absent-instances.json'), {
      discover: () => discoverWorkspaceRoots(dshPath),
      codebasesPath: join(tmp, 'absent-codebases.json'),
    })

    expect(views).toEqual([
      { workspace: '/ws/v3-only', title: 'V3 Only', live: false, registered: false, reason: 'not started', error: 'daemon not started' },
    ])
  })

  it('lets a dead instances.json record win over the discovered row for the same path', async () => {
    await writeFile(registryPath, JSON.stringify({
      dead: { workspace: '/ws/dead', port: 1, mode: 'full', host: '127.0.0.1' },
    }))
    await writeFile(dshPath, JSON.stringify(dshStore({
      d: { path: '/ws/dead', title: 'dead workspace' },
    })))

    const views = await scanWorkspaces(ctx, registryPath, {
      discover: () => discoverWorkspaceRoots(dshPath),
      codebasesPath: join(tmp, 'absent-codebases.json'),
    })

    expect(views).toHaveLength(1)
    // The registry row survives with its failure reason and gains the title;
    // it is NOT replaced by a 'not started' row.
    expect(views[0]).toMatchObject({ workspace: '/ws/dead', live: false, title: 'dead workspace' })
    expect(views[0]!.reason).not.toBe('not started')
    expect(views[0]!.port).toBe(1)
  })

  it('dedupes a discovered path spelled with a trailing slash against the registry path', async () => {
    const live = await startDaemon()
    daemon = live.server
    await writeFile(registryPath, JSON.stringify({
      aa: { workspace: '/ws/live', port: live.port, pid: process.pid, mode: 'full', host: '127.0.0.1' },
    }))
    await writeFile(dshPath, JSON.stringify(dshStore({ a: { path: '/ws/live/' } })))

    const views = await scanWorkspaces(ctx, registryPath, {
      discover: () => discoverWorkspaceRoots(dshPath),
      codebasesPath: join(tmp, 'absent-codebases.json'),
    })

    expect(views).toHaveLength(1)
    expect(views[0]).toMatchObject({ workspace: '/ws/live', live: true })
  })

  it('still lists discovered workspaces when no daemon registry exists at all', async () => {
    await writeFile(dshPath, JSON.stringify(dshStore({ b: { path: '/ws/never-started' } })))

    const views = await scanWorkspaces(ctx, join(tmp, 'absent-instances.json'), {
      discover: () => discoverWorkspaceRoots(dshPath),
      codebasesPath: join(tmp, 'absent-codebases.json'),
    })

    expect(views).toEqual([
      { workspace: '/ws/never-started', live: false, registered: false, reason: 'not started', error: 'daemon not started' },
    ])
  })
})

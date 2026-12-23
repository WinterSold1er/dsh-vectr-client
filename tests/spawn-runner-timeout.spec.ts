import { describe, expect, it } from 'vitest'
import { buildCodebaseDeps } from '../src/index.ts'

describe('buildCodebaseDeps spawnRunner timeout', () => {
  it('resolves quickly for a child that exits before the timeout', async () => {
    const deps = buildCodebaseDeps({ get: () => undefined } as never, '/tmp/vectr-secrets.json', undefined, { spawnTimeoutMs: 5_000 })
    const handle = deps.spawnRunner('node', ['-e', "process.stdout.write('ok')"])
    const result = await handle.promise
    expect(result.code).toBe(0)
    expect(result.signal).toBeNull()
    expect(result.stdout).toBe('ok')
  })

  it('escalates SIGTERM -> SIGKILL and annotates stderr when a child hangs', async () => {
    const deps = buildCodebaseDeps({ get: () => undefined } as never, '/tmp/vectr-secrets.json', undefined, { spawnTimeoutMs: 120, spawnKillGraceMs: 60 })
    const started = Date.now()
    const handle = deps.spawnRunner('node', ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"])
    const result = await handle.promise
    const elapsed = Date.now() - started
    expect(result.signal).toBe('SIGKILL')
    expect(result.stderr).toMatch(/spawn timeout after 120ms/)
    expect(elapsed).toBeLessThan(3_000)
    expect(elapsed).toBeGreaterThanOrEqual(120)
  })
})

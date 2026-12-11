/**
 * Contract-first regression tests for the injection session ledger and budgets.
 *
 * EXCEPTION (deliberate, do not "fix" it): text without any `[#N]` marker is
 * NOT block-packed — it takes the legacy clamp-and-charge path and is still
 * injected. This is the daemon's hygiene-nudge channel (e.g. `Memory hygiene:
 * 25 task checkpoint(s) older than 7 days…`), the one signal that survives
 * when the trigger ledger suppresses every note; dropping it would silence
 * the last available reminder. Only completely empty recall output injects
 * nothing. See the `injects prose-only text…` case in the F2b describe.
 *
 * These cover the NEW contract `src/injection.ts` is being migrated to
 * (written test-first; the implementation may lag):
 *
 * F1  An agent created with `source='resume'` or `source='clear'` resets the
 *     session ledger exactly like `'compact'`: `delivered` cleared,
 *     `bootDelivered=false`, `reBootPending=true`, and exactly one
 *     `POST /v1/trigger/reset` with the correct `session_id` (the daemon-side
 *     trigger ledger is reset; note data itself is never wiped — no snapshot
 *     or delete endpoint may be called). `source='startup'` never posts it.
 * F2a Boot (SessionStart) packs are charged only against the per-session
 *     budget, never the per-turn budget; prompt/tool packs still charge
 *     per-turn.
 * F2b Budget packing is per note block (a `[#N]` start line plus its id-less
 *     continuation lines; text before the first block is a header): blocks are
 *     filled in order, packing stops when the next block no longer fits (no
 *     backfill), at least one block is required to return anything, and only
 *     actually-injected blocks are charged / marked delivered — a dropped
 *     block's id stays eligible for a later round. Single over-cap block,
 *     header-only, and empty recall output must not throw.
 *
 * The HTTP boundary is injected (`RecallClient` / `post`) exactly like
 * tests/host-injection.spec.ts, so every assertion is on the real module's
 * observable behaviour. No part of the acceptance algorithm is reimplemented
 * in this file.
 */
import { describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import {
  HostInjector,
  type InjectionConfig,
  type InjectionLogger,
  type PreStepPayload,
  type RecallClient,
} from '../src/injection.ts'

function config(overrides: Partial<InjectionConfig> = {}): InjectionConfig {
  return {
    bootRecallTimeoutMs: 50,
    promptRecallTimeoutMs: 50,
    toolRecallTimeoutMs: 50,
    promptRecallLimit: 3,
    perTurnTokenCap: 500,
    perSessionTokenCap: 8000,
    maxInjectionChars: 4000,
    injectCompactionSnapshot: true,
    ...overrides,
  }
}

function makeAgent(id = 'agent-1'): Agent {
  const session = { id }
  return { id, session } as unknown as Agent
}

function human(text: string): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function step(
  agent: Agent,
  messages: UserMessage[],
  turn = 1,
  stepNumber = 1,
): PreStepPayload {
  return { agent, messages, turn, step: stepNumber, signal: new AbortController().signal }
}

function loggerSpy(): { logger: InjectionLogger; warnings: string[] } {
  const warnings: string[] = []
  return { logger: { warn: (message: string) => { warnings.push(message) } }, warnings }
}

interface RecallCall {
  host: string
  port: number
  options: Record<string, unknown>
  timeoutMs: number
}

function recordingClient(
  notes: string | ((options: Record<string, unknown>) => string),
): { client: RecallClient; calls: RecallCall[] } {
  const calls: RecallCall[] = []
  const client: RecallClient = {
    async recall(host, port, options, timeoutMs) {
      calls.push({ host, port, options: options as unknown as Record<string, unknown>, timeoutMs })
      return { ok: true, notes: typeof notes === 'function' ? notes(options as unknown as Record<string, unknown>) : notes }
    },
  }
  return { client, calls }
}

function enter(messages: UserMessage[] = []): { kind: 'enter'; messages: UserMessage[] } {
  return { kind: 'enter', messages }
}

function injectedText(message: UserMessage | undefined): string {
  if (message === undefined) return ''
  return message.content.map(block => (block.type === 'text' ? block.text : '')).join('')
}

function vectrText(messages: readonly UserMessage[]): string {
  return messages
    .filter(message => message.source.kind === 'vectr')
    .map(injectedText)
    .join('\n')
}

/** One note block: a `[#id] ` start line padded to exactly `chars` characters. */
function noteBlock(id: number, chars: number): string {
  const prefix = `[#${id}] `
  return `${prefix}${'a'.repeat(Math.max(0, chars - prefix.length))}`
}

interface PostedCall {
  path: string
  body: Record<string, unknown>
}

/**
 * Build an injector with a recording `post` seam so trigger/reset calls are
 * observable without touching the network.
 */
function instrumentedInjector(
  agent: Agent,
  overrides: Partial<InjectionConfig>,
  notes: string | ((options: Record<string, unknown>) => string),
): {
  injector: HostInjector
  calls: RecallCall[]
  posted: PostedCall[]
  logger: InjectionLogger
  warnings: string[]
} {
  const { client, calls } = recordingClient(notes)
  const { logger, warnings } = loggerSpy()
  const posted: PostedCall[] = []
  const injector = new HostInjector({
    logger,
    config: config(overrides),
    client,
    post: async (_host, _port, path, body) => { posted.push({ path, body }) },
  })
  injector.bind(agent, { host: '127.0.0.1', port: 4242, hasCode: false })
  return { injector, calls, posted, logger, warnings }
}

describe('F1 resume/clear session reset', () => {
  for (const source of ['resume', 'clear'] as const) {
    it(`${source} resets the ledger like compact: one /v1/trigger/reset, no note-data wipe, boot re-armed`, async () => {
      const agent = makeAgent()
      const { injector, calls, posted } = instrumentedInjector(agent, {}, '[#1] boot directive note')
      injector.prefetchBoot(agent)

      // Turn 1 delivers the boot pack and consumes note #1.
      const first = await injector.onPreStep(step(agent, []), async () => enter())
      if (first.kind !== 'enter') throw new Error('expected enter decision')
      expect(injectedText(first.messages.at(-1))).toContain('[#1] boot directive note')

      posted.length = 0
      injector.markSource(agent, source)

      // Exactly one trigger-ledger reset with the right session id, and
      // nothing that could wipe daemon-side note data (no snapshot/delete).
      expect(posted.map(entry => entry.path)).toEqual(['/v1/trigger/reset'])
      expect(posted[0]?.body.session_id).toBe('agent-1')

      // Next turn: boot is re-armed (bootDelivered=false, reBootPending=true),
      // so the daemon is queried again and note #1 is eligible again
      // (delivered was cleared).
      const second = await injector.onPreStep(step(agent, [human('again')], 2, 1), async () => enter([human('again')]))
      if (second.kind !== 'enter') throw new Error('expected enter decision')
      expect(calls.filter(call => call.options.boot === true)).toHaveLength(2)
      expect(vectrText(second.messages)).toContain('[#1] boot directive note')
    })
  }

  it('startup never posts /v1/trigger/reset and keeps the ledger intact', async () => {
    const agent = makeAgent()
    const { injector, calls, posted } = instrumentedInjector(agent, {}, '[#1] boot directive note')
    injector.prefetchBoot(agent)

    const first = await injector.onPreStep(step(agent, []), async () => enter())
    if (first.kind !== 'enter') throw new Error('expected enter decision')
    expect(injectedText(first.messages.at(-1))).toContain('[#1] boot directive note')

    posted.length = 0
    injector.markSource(agent, 'startup')
    expect(posted).toEqual([])

    // Ledger untouched: no second boot recall, and the already-delivered note
    // is not re-injected (prompt recall for the same text dedupes to nothing).
    const second = await injector.onPreStep(step(agent, [human('again')], 2, 1), async () => enter([human('again')]))
    if (second.kind !== 'enter') throw new Error('expected enter decision')
    expect(calls.filter(call => call.options.boot === true)).toHaveLength(1)
    expect(vectrText(second.messages)).toBe('')
  })
})

describe('F2a boot charges per-session only, prompt still charges per-turn', () => {
  it('injects an over-per-turn boot pack and still injects the prompt in the same turn', async () => {
    const agent = makeAgent()
    // 620-char boot pack ≈ 155 tokens, above the 100-token per-turn cap.
    // Boot must NOT be charged to the per-turn budget (F2a), and the prompt
    // pack must still fit in the untouched per-turn budget afterwards.
    const { injector } = instrumentedInjector(agent, { perTurnTokenCap: 100 }, options =>
      (options.boot === true ? `[#1] boot directive ${'a'.repeat(600)}` : '[#2] prompt note'))
    injector.prefetchBoot(agent)

    const decision = await injector.onPreStep(
      step(agent, [human('hello')], 1, 1),
      async () => enter([human('hello')]),
    )
    if (decision.kind !== 'enter') throw new Error('expected enter decision')
    const text = vectrText(decision.messages)
    expect(text).toContain('[#1] boot directive')
    expect(text).toContain('[#2] prompt note')
  })

  it('still rejects an over-cap prompt pack under a tight per-turn cap', async () => {
    const agent = makeAgent()
    // Prompt pack ≈ 46-char header + note > 80 chars = 20-token per-turn cap.
    // Per-turn must remain binding for prompt packs (no over-loosening).
    const { injector } = instrumentedInjector(agent, { perTurnTokenCap: 20 }, options =>
      (options.boot === true ? '' : `[#5] ${'n'.repeat(60)}`))
    injector.prefetchBoot(agent)

    const decision = await injector.onPreStep(
      step(agent, [human('hello')], 1, 1),
      async () => enter([human('hello')]),
    )
    if (decision.kind !== 'enter') throw new Error('expected enter decision')
    expect(vectrText(decision.messages)).toBe('')
  })
})

describe('F2b per-block budget packing', () => {
  it('does not drop a 5128-char (~1282-token) boot pack wholesale under default config', async () => {
    const agent = makeAgent()
    // Real-world-shaped boot pack: a header line plus 7 note blocks, padded to
    // exactly 5128 chars (5128 / 4 = 1282 tokens — above the default
    // perTurnTokenCap of 500, which is exactly what used to reject the whole
    // package while bootDelivered stayed set and it was never retried).
    const parts = ['Recall results:']
    for (let id = 1; id <= 7; id++) parts.push(noteBlock(id, 700))
    const bootPack = parts.join('\n')
    const deficit = 5128 - bootPack.length
    expect(deficit).toBeGreaterThan(0)
    const pack = `${bootPack.slice(0, -1)}${'a'.repeat(deficit)}${bootPack.slice(-1)}`
    expect(pack.length).toBe(5128)

    const { injector } = instrumentedInjector(agent, {}, options =>
      (options.boot === true ? pack : ''))
    injector.prefetchBoot(agent)

    const decision = await injector.onPreStep(step(agent, []), async () => enter())
    if (decision.kind !== 'enter') throw new Error('expected enter decision')
    const text = vectrText(decision.messages)
    // Several early blocks must be injected, not zero.
    expect(text).toContain('[#1]')
    expect(text).toContain('[#4]')
    expect(text).toContain('[#5]')
    expect(text.length).toBeGreaterThan(1000)
  })

  it('fills blocks in order, stops at the first that does not fit, and keeps dropped ids eligible', async () => {
    const agent = makeAgent()
    // Four 405-char blocks, no header. Session cap 400 tokens (1600 chars):
    // under every plausible accounting (charged-with-header, charged-without,
    // per-block) exactly three blocks fit and the fourth does not.
    const bootPack = [1, 2, 3, 4].map(id => noteBlock(id, 405)).join('\n')
    const { injector } = instrumentedInjector(agent, { perSessionTokenCap: 400 }, options =>
      (options.boot === true ? bootPack : (options.query === 'later' ? '[#4] fourth note later' : '')))
    injector.prefetchBoot(agent)

    const first = await injector.onPreStep(step(agent, []), async () => enter())
    if (first.kind !== 'enter') throw new Error('expected enter decision')
    const firstText = vectrText(first.messages)
    expect(firstText).toContain('[#1]')
    expect(firstText).toContain('[#2]')
    expect(firstText).toContain('[#3]')
    // The block that did not fit must not be in the injection...
    expect(firstText).not.toContain('[#4]')

    // ...and its id must not have entered `delivered`: the next round can
    // still inject it.
    const second = await injector.onPreStep(step(agent, [human('later')], 2, 1), async () => enter([human('later')]))
    if (second.kind !== 'enter') throw new Error('expected enter decision')
    expect(vectrText(second.messages)).toContain('[#4] fourth note later')
  })

  it('returns at least one block when only the first fits', async () => {
    const agent = makeAgent()
    // Session cap 200 tokens (800 chars): block 1 + framing fits, block 2 does
    // not (with-header 241 > 200, without-header 203 > 200). At least one
    // block must still be returned.
    const bootPack = [1, 2].map(id => noteBlock(id, 405)).join('\n')
    const { injector } = instrumentedInjector(agent, { perSessionTokenCap: 200 }, options =>
      (options.boot === true ? bootPack : ''))
    injector.prefetchBoot(agent)

    const decision = await injector.onPreStep(step(agent, []), async () => enter())
    if (decision.kind !== 'enter') throw new Error('expected enter decision')
    const text = vectrText(decision.messages)
    expect(text).toContain('[#1]')
    expect(text).not.toContain('[#2]')
  })

  it('still refuses everything once the per-session budget is spent', async () => {
    const agent = makeAgent()
    // 40 × 1000-char blocks ≈ 10010 tokens: the session cap of 8000 tokens
    // (32000 chars) stops packing after ~31 blocks whatever the per-block
    // rounding, leaving < 300 tokens of headroom — far below the ~1002-token
    // (4005-char) prompt pack below, so the next pack must be refused whole.
    const bootPack = Array.from({ length: 40 }, (_, index) => noteBlock(index + 1, 1000)).join('\n')
    const { injector } = instrumentedInjector(agent, {
      perTurnTokenCap: 100_000,
      perSessionTokenCap: 8000,
      maxInjectionChars: 400_000,
    }, options =>
      (options.boot === true ? bootPack : `[#90] ${'b'.repeat(4000)}`))
    injector.prefetchBoot(agent)

    const first = await injector.onPreStep(step(agent, []), async () => enter())
    if (first.kind !== 'enter') throw new Error('expected enter decision')
    const firstText = vectrText(first.messages)
    // Packing is not all-or-nothing: a large prefix of the pack is injected,
    // and the budget actually stops it around block ~31 (not 40).
    expect(firstText).toContain('[#1]')
    expect(firstText).toContain('[#30]')
    expect(firstText).not.toContain('[#35]')

    // Session budget spent: the next pack must be refused entirely.
    const second = await injector.onPreStep(step(agent, [human('later')], 2, 1), async () => enter([human('later')]))
    if (second.kind !== 'enter') throw new Error('expected enter decision')
    expect(vectrText(second.messages)).toBe('')
  })

  it('a single over-cap block injects nothing and does not throw', async () => {
    const agent = makeAgent()
    const { injector, warnings } = instrumentedInjector(agent, { perSessionTokenCap: 10 }, options =>
      (options.boot === true ? `[#1] ${'a'.repeat(200)}` : ''))
    injector.prefetchBoot(agent)

    const decision = await injector.onPreStep(step(agent, []), async () => enter())
    if (decision.kind !== 'enter') throw new Error('expected enter decision')
    expect(vectrText(decision.messages)).toBe('')
    // No exception escaped: the degrade path would have warned.
    expect(warnings.filter(message => message.includes('degraded'))).toHaveLength(0)
  })

  it('injects prose-only text without throwing (legacy passthrough kept for the hygiene nudge)', async () => {
    const agent = makeAgent()
    // Text without any `[#N]` marker has no block structure and takes the
    // legacy clamp-and-charge path: this is the daemon's hygiene-nudge
    // channel (see the file-header EXCEPTION note) and must still be
    // injected. Only completely empty output injects nothing.
    const prose = 'Memory hygiene: 25 task checkpoint(s) older than 7 days; call vectr_forget to prune them'
    const { injector, warnings } = instrumentedInjector(agent, {}, options =>
      (options.boot === true ? prose : ''))
    injector.prefetchBoot(agent)

    const decision = await injector.onPreStep(step(agent, []), async () => enter())
    if (decision.kind !== 'enter') throw new Error('expected enter decision')
    // The prose is injected (wrapped in the boot header), no exception
    // escaped, and no degraded warning was produced.
    expect(vectrText(decision.messages)).toContain(prose)
    expect(warnings).toHaveLength(0)
  })

  it('empty recall output injects nothing and does not throw', async () => {
    const agent = makeAgent()
    const { injector, warnings } = instrumentedInjector(agent, {}, '')
    injector.prefetchBoot(agent)

    const decision = await injector.onPreStep(step(agent, []), async () => enter())
    if (decision.kind !== 'enter') throw new Error('expected enter decision')
    expect(vectrText(decision.messages)).toBe('')
    expect(warnings.filter(message => message.includes('degraded'))).toHaveLength(0)
  })
})
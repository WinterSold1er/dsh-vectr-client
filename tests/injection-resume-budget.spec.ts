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
 *     `POST /v1/trigger/reset` carrying the OLD generation's session key
 *     `<agent.id>:g1` (the daemon-side trigger ledger is reset; note data
 *     itself is never wiped — no snapshot or delete endpoint may be called),
 *     while the re-armed boot runs on the NEW generation key.
 *     `source='startup'` never posts it.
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
 * F3  Session identity is generational, process-scoped and binding-scoped
 *     (`<agent.id>:<procNonce>:<bindToken>:g<N>`): the process nonce and a
 *     fixed bind token are injected here (`pn` / `bt`) so keys stay
 *     deterministic, every re-arm point (`resume` / `clear` / `compact` and
 *     the `compaction/start` event) bumps N, snapshot/reset calls carry the
 *     OLD key, and every recall of one generation carries the SAME key; tool
 *     recalls intentionally carry no `session_id` (unchanged contract).
 * F4  Cross-host-process: two injector instances (two simulated host
 *     processes) sharing one fake daemon ledger must never collide on a
 *     session key — the second process's boot key differs from every key the
 *     first process used, and its boot pack is not filtered by the daemon's
 *     leftover ledgers. The default (uninjected) nonce is random per injector.
 * F5  Same-process rebind: the same injector, the same procNonce and the
 *     same agent id, but the agent was disposed and rebound (DSH's ACP
 *     disconnect/reconnect: `agent/disposed` → `agent/created`). The fresh
 *     state restarts the generation counter at 1, so without a per-binding
 *     token the rebind would re-derive keys the daemon still has ledgers
 *     for and its boot pack would be filtered to nothing. Every binding
 *     gets a distinct bind token; an idempotent rebind (same agent object)
 *     must NOT rotate it.
 *
 * The HTTP boundary is injected (`RecallClient` / `post`) exactly like
 * tests/host-injection.spec.ts, so every assertion is on the real module's
 * observable behaviour. No part of the acceptance algorithm is reimplemented
 * in this file.
 */
import { describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import {
  HostInjector,
  groupNoteBlocks,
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
 * observable without touching the network. The process nonce and the bind
 * token factory are injected as fixed values so session keys are
 * deterministic; the production defaults (random per injector / random per
 * binding) are covered separately in F4 and F5.
 */
function instrumentedInjector(
  agent: Agent,
  overrides: Partial<InjectionConfig>,
  notes: string | ((options: Record<string, unknown>) => string),
  hasCode = false,
  procNonce = 'pn',
  bindToken: () => string = () => 'bt',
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
    procNonce,
    bindToken,
  })
  injector.bind(agent, { host: '127.0.0.1', port: 4242, hasCode })
  return { injector, calls, posted, logger, warnings }
}

/**
 * Minimal stand-in for the daemon's per-session ledgers: for every
 * `session_id` it remembers which note ids were already delivered and drops
 * repeats from the pack it returns — exactly the filtering that makes a
 * reused session key swallow the boot pack. Shared between injector
 * instances so a "second host process" sees the first process's ledgers.
 */
function fakeDaemonLedger(
  notes: (options: Record<string, unknown>) => string,
): {
  client: RecallClient
  seenCalls: { sessionId: string; boot: boolean }[]
} {
  const ledger = new Map<string, Set<number>>()
  const seenCalls: { sessionId: string; boot: boolean }[] = []
  const client: RecallClient = {
    async recall(_host, _port, options) {
      const sessionId = typeof options.session_id === 'string' ? options.session_id : ''
      const raw = notes(options as Record<string, unknown>)
      seenCalls.push({ sessionId, boot: options.boot === true })
      if (sessionId === '' || raw === '') return { ok: true, notes: raw }
      const committed = ledger.get(sessionId) ?? new Set<number>()
      // groupNoteBlocks adds the ids of kept blocks to the set it mutates;
      // stage a copy of the committed ledger so dropped ids stay uncommitted.
      const staged = new Set(committed)
      const grouped = groupNoteBlocks(raw, staged)
      const kept = [...grouped.pre, ...grouped.blocks.map(block => block.lines.join('\n'))].join('\n')
      for (const id of staged) committed.add(id)
      ledger.set(sessionId, committed)
      return { ok: true, notes: kept }
    },
  }
  return { client, seenCalls }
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

      // Exactly one trigger-ledger reset carrying the OLD generation's key,
      // and nothing that could wipe daemon-side note data (no snapshot/delete).
      expect(posted.map(entry => entry.path)).toEqual(['/v1/trigger/reset'])
      expect(posted[0]?.body.session_id).toBe('agent-1:pn:bt:g1')

      // Next turn: boot is re-armed (bootDelivered=false, reBootPending=true),
      // so the daemon is queried again and note #1 is eligible again
      // (delivered was cleared).
      const second = await injector.onPreStep(step(agent, [human('again')], 2, 1), async () => enter([human('again')]))
      if (second.kind !== 'enter') throw new Error('expected enter decision')
      const bootCalls = calls.filter(call => call.options.boot === true)
      expect(bootCalls).toHaveLength(2)
      // The re-armed boot runs on the NEW generation key, so the daemon's
      // per-session ledgers (trigger + turn) start empty for it.
      expect(bootCalls[1]?.options.session_id).toBe('agent-1:pn:bt:g2')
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

describe('F3 generational session keys', () => {
  it('resume re-arms boot on a new generation key and resets the old one', async () => {
    const agent = makeAgent()
    const { injector, calls, posted } = instrumentedInjector(agent, {}, '[#1] boot directive note')
    injector.prefetchBoot(agent)
    const first = await injector.onPreStep(step(agent, []), async () => enter())
    if (first.kind !== 'enter') throw new Error('expected enter decision')
    const bootBefore = calls.find(call => call.options.boot === true)
    expect(bootBefore?.options.session_id).toBe('agent-1:pn:bt:g1')

    posted.length = 0
    injector.markSource(agent, 'resume')
    // The reset clears the OLD generation's trigger ledger…
    expect(posted.map(entry => entry.path)).toEqual(['/v1/trigger/reset'])
    expect(posted[0]?.body.session_id).toBe('agent-1:pn:bt:g1')

    // …while the re-armed boot addresses a NEW generation the daemon has
    // never seen, so its boot pack is not filtered by leftover ledgers.
    const second = await injector.onPreStep(step(agent, [human('again')], 2, 1), async () => enter([human('again')]))
    if (second.kind !== 'enter') throw new Error('expected enter decision')
    const bootAfter = calls.filter(call => call.options.boot === true).at(-1)
    expect(bootAfter?.options.session_id).toBe('agent-1:pn:bt:g2')
    expect(bootAfter?.options.session_id).not.toBe(bootBefore?.options.session_id)
    expect(vectrText(second.messages)).toContain('[#1] boot directive note')
  })

  it('clear re-arms boot on a new generation key like resume', async () => {
    const agent = makeAgent()
    const { injector, calls, posted } = instrumentedInjector(agent, {}, '[#1] boot note')
    injector.prefetchBoot(agent)
    await injector.onPreStep(step(agent, []), async () => enter())

    posted.length = 0
    injector.markSource(agent, 'clear')
    expect(posted[0]?.body.session_id).toBe('agent-1:pn:bt:g1')

    await injector.onPreStep(step(agent, [human('again')], 2, 1), async () => enter([human('again')]))
    const bootKeys = calls.filter(call => call.options.boot === true).map(call => call.options.session_id)
    expect(bootKeys).toEqual(['agent-1:pn:bt:g1', 'agent-1:pn:bt:g2'])
  })

  it('keeps one session key for every recall of the same generation; tool recalls stay id-less', async () => {
    const agent = makeAgent()
    const { injector, calls } = instrumentedInjector(agent, {}, '[#1] note', true)
    injector.prefetchBoot(agent)
    await injector.onPreStep(step(agent, [human('hello')], 1, 1), async () => enter([human('hello')]))

    // Two tool-anchored recalls in the same generation.
    const edit: ToolExecution = { name: 'edit', arguments: { file_path: 'src/a.ts' }, agent } as unknown as ToolExecution
    const bash: ToolExecution = { name: 'bash', arguments: { command: 'pnpm test' }, agent } as unknown as ToolExecution
    await injector.onPostExecute(edit, async () => ({ kind: 'accept', content: [] }))
    await injector.onPostExecute(bash, async () => ({ kind: 'accept', content: [] }))

    const boot = calls.find(call => call.options.boot === true)
    const prompt = calls.find(call => call.options.hook_event === 'UserPromptSubmit')
    expect(boot?.options.session_id).toBe('agent-1:pn:bt:g1')
    expect(prompt?.options.session_id).toBe('agent-1:pn:bt:g1')
    // Every recall that DOES carry a session_id in this generation agrees.
    for (const call of calls.filter(entry => entry.options.session_id !== undefined)) {
      expect(call.options.session_id).toBe('agent-1:pn:bt:g1')
    }
    // Tool recalls intentionally carry NO session_id (unchanged contract).
    const toolCalls = calls.filter(call => call.options.hook_event === 'PreToolUse')
    expect(toolCalls).toHaveLength(2)
    for (const call of toolCalls) {
      expect(call.options.session_id).toBeUndefined()
    }
  })

  it('increments the generation on every resume: g2 then g3, boot key changes each time', async () => {
    const agent = makeAgent()
    const { injector, calls, posted } = instrumentedInjector(agent, {}, '[#1] boot note')
    injector.prefetchBoot(agent)
    await injector.onPreStep(step(agent, []), async () => enter())

    injector.markSource(agent, 'resume')
    await injector.onPreStep(step(agent, [human('t2')], 2, 1), async () => enter([human('t2')]))
    injector.markSource(agent, 'resume')
    await injector.onPreStep(step(agent, [human('t3')], 3, 1), async () => enter([human('t3')]))

    const bootKeys = calls.filter(call => call.options.boot === true).map(call => call.options.session_id)
    expect(bootKeys).toEqual(['agent-1:pn:bt:g1', 'agent-1:pn:bt:g2', 'agent-1:pn:bt:g3'])
    // Behaviour level: consecutive resumes inside ONE process still produce
    // mutually distinct keys — the generation counter is in effect.
    expect(new Set(bootKeys).size).toBe(bootKeys.length)
    // Each reset clears the generation that was live before it.
    const resetKeys = posted
      .filter(entry => entry.path === '/v1/trigger/reset')
      .map(entry => entry.body.session_id)
    expect(resetKeys).toEqual(['agent-1:pn:bt:g1', 'agent-1:pn:bt:g2'])
  })

  it('compaction bumps the generation: snapshot and reset use the old key, boot the new one', async () => {
    const agent = makeAgent()
    const { injector, calls, posted } = instrumentedInjector(agent, {}, '[#1] boot note')
    injector.prefetchBoot(agent)
    await injector.onPreStep(step(agent, []), async () => enter())

    posted.length = 0
    injector.onSessionEvent(agent.session, { type: 'compaction/start' })
    // Order and keys: snapshot first, then trigger reset — BOTH on the OLD
    // generation (the ledger the daemon currently knows).
    expect(posted.map(entry => entry.path)).toEqual(['/v1/snapshot', '/v1/trigger/reset'])
    expect(posted[0]?.body.session_id).toBe('agent-1:pn:bt:g1')
    expect(posted[1]?.body.session_id).toBe('agent-1:pn:bt:g1')

    injector.onSessionEvent(agent.session, { type: 'compaction/end' })
    injector.prefetchBoot(agent)
    const bootCalls = calls.filter(call => call.options.boot === true)
    expect(bootCalls).toHaveLength(2)
    expect(bootCalls[0]?.options.session_id).toBe('agent-1:pn:bt:g1')
    // The post-compaction boot re-arms on a brand-new generation.
    expect(bootCalls[1]?.options.session_id).toBe('agent-1:pn:bt:g2')
    expect(bootCalls[1]?.options.events).toEqual(['session-start', 'post-compaction'])
  })

  it('markSource(compact) re-arms boot on a new generation without posting a reset', async () => {
    const agent = makeAgent()
    const { injector, calls, posted } = instrumentedInjector(agent, {}, '[#1] boot note')
    injector.prefetchBoot(agent)
    await injector.onPreStep(step(agent, []), async () => enter())

    posted.length = 0
    injector.markSource(agent, 'compact')
    // The compaction/start session event owns snapshot/reset on that path;
    // markSource('compact') only bumps the generation and re-arms.
    expect(posted).toEqual([])

    await injector.onPreStep(step(agent, [human('t2')], 2, 1), async () => enter([human('t2')]))
    const bootKeys = calls.filter(call => call.options.boot === true).map(call => call.options.session_id)
    expect(bootKeys).toEqual(['agent-1:pn:bt:g1', 'agent-1:pn:bt:g2'])
  })

  it('startup keeps generation 1 for the whole session', async () => {
    const agent = makeAgent()
    const { injector, calls } = instrumentedInjector(agent, {}, '[#1] boot note')
    injector.prefetchBoot(agent)
    await injector.onPreStep(step(agent, [human('hello')], 1, 1), async () => enter([human('hello')]))
    await injector.onPreStep(step(agent, [human('again')], 2, 1), async () => enter([human('again')]))

    for (const call of calls) {
      if (call.options.session_id !== undefined) {
        expect(call.options.session_id).toBe('agent-1:pn:bt:g1')
      }
    }
  })
})

describe('F4 cross-host-process session keys', () => {
  const bootNotes = '[#1] boot directive note\n[#2] second boot note'

  it('a second host process never reuses a key the daemon has seen, and its boot is not filtered', async () => {
    // One fake daemon ledger shared by both "host processes".
    const daemon = fakeDaemonLedger(() => bootNotes)

    // ---- Host process P1: injector #1, nonce 'pn-a', startup + one resume.
    const agentP1 = makeAgent()
    const postedP1: PostedCall[] = []
    const injectorP1 = new HostInjector({
      logger: loggerSpy().logger,
      config: config(),
      client: daemon.client,
      post: async (_host, _port, path, body) => { postedP1.push({ path, body }) },
      procNonce: 'pn-a',
    })
    injectorP1.bind(agentP1, { host: '127.0.0.1', port: 4242, hasCode: false })
    injectorP1.prefetchBoot(agentP1)
    const turnP1a = await injectorP1.onPreStep(step(agentP1, []), async () => enter())
    if (turnP1a.kind !== 'enter') throw new Error('expected enter decision')
    expect(vectrText(turnP1a.messages)).toContain('[#1] boot directive note')

    // P1 re-arms once (the resume that used to leave the daemon's g2 ledger
    // behind): reset the old key, re-boot on a new one.
    injectorP1.markSource(agentP1, 'resume')
    expect(postedP1.map(entry => entry.path)).toEqual(['/v1/trigger/reset'])
    const turnP1b = await injectorP1.onPreStep(step(agentP1, [human('again')], 2, 1), async () => enter([human('again')]))
    if (turnP1b.kind !== 'enter') throw new Error('expected enter decision')
    expect(vectrText(turnP1b.messages)).toContain('[#1] boot directive note')

    // Every session_id P1 used: all recall keys the daemon saw, plus every
    // key P1 posted (resets count as "used" even when the daemon never
    // created a ledger for them).
    const keysP1 = new Set<string>(daemon.seenCalls.map(call => call.sessionId))
    for (const entry of postedP1) {
      const key = entry.body.session_id
      if (typeof key === 'string') keysP1.add(key)
    }
    expect(keysP1.size).toBeGreaterThanOrEqual(2)
    const seenAfterP1 = daemon.seenCalls.length

    // ---- Host process P2: fresh injector, fresh nonce, SAME agent id,
    // started with source='resume' — the exact scenario the reviewer
    // counterexample broke: generation alone restarts at 1 in the new
    // process, so without a process nonce the boot would land on a key the
    // daemon already knows and get filtered to nothing.
    const agentP2 = makeAgent()
    const postedP2: PostedCall[] = []
    const injectorP2 = new HostInjector({
      logger: loggerSpy().logger,
      config: config(),
      client: daemon.client,
      post: async (_host, _port, path, body) => { postedP2.push({ path, body }) },
      procNonce: 'pn-b',
    })
    injectorP2.bind(agentP2, { host: '127.0.0.1', port: 4242, hasCode: false })
    injectorP2.markSource(agentP2, 'resume')
    injectorP2.prefetchBoot(agentP2)
    const turnP2 = await injectorP2.onPreStep(step(agentP2, [human('after restart')], 1, 1), async () => enter([human('after restart')]))
    if (turnP2.kind !== 'enter') throw new Error('expected enter decision')

    // Behaviour assertions (no random-value assertions):
    // 1. Every session_id P2 used differs from every key P1 used.
    const keysP2 = new Set<string>(daemon.seenCalls.slice(seenAfterP1).map(call => call.sessionId))
    expect(keysP2.size).toBeGreaterThanOrEqual(1)
    for (const key of keysP2) {
      expect(keysP1.has(key)).toBe(false)
    }
    for (const entry of postedP2) {
      const key = entry.body.session_id
      if (typeof key === 'string') expect(keysP1.has(key)).toBe(false)
    }
    // 2. Under the shared fake ledger the boot is NOT filtered: both notes
    //    come through even though P1 already delivered them (under its own
    //    keys). Had P2 reused a P1 key, the ledger would drop them all.
    const textP2 = vectrText(turnP2.messages)
    expect(textP2).toContain('[#1] boot directive note')
    expect(textP2).toContain('[#2] second boot note')

    // Non-vacuity: the fake ledger really does filter repeats on a key it
    // already delivered to — re-querying P1's first boot key returns nothing.
    const p1BootKey = daemon.seenCalls.find(call => call.boot)?.sessionId ?? ''
    expect(p1BootKey).not.toBe('')
    const repeat = await daemon.client.recall('127.0.0.1', 4242, { boot: true, session_id: p1BootKey }, 50)
    expect(repeat.notes).toBe('')
  })

  it('the default (uninjected) process nonce is random per injector: two instances never share a key', async () => {
    const daemon = fakeDaemonLedger(() => bootNotes)
    for (let index = 0; index < 2; index++) {
      const agent = makeAgent()
      const injector = new HostInjector({
        logger: loggerSpy().logger,
        config: config(),
        client: daemon.client,
        // No procNonce: the production default generates a random one.
      })
      injector.bind(agent, { host: '127.0.0.1', port: 4242, hasCode: false })
      injector.prefetchBoot(agent)
      const decision = await injector.onPreStep(step(agent, []), async () => enter())
      if (decision.kind !== 'enter') throw new Error('expected enter decision')
    }
    const bootKeys = daemon.seenCalls.filter(call => call.boot).map(call => call.sessionId)
    expect(bootKeys).toHaveLength(2)
    // Behaviour level: distinct keys, without asserting any specific value.
    expect(new Set(bootKeys).size).toBe(2)
  })
})

describe('F5 same-process rebind session keys', () => {
  const bootNotes = '[#1] boot directive note\n[#2] second boot note'

  it('dispose → rebind under the same agent id boots on a key the daemon has never seen', async () => {
    // One injector = one host process; the counting token factory keeps the
    // per-binding tokens deterministic AND distinct.
    const daemon = fakeDaemonLedger(() => bootNotes)
    let tokenIndex = 0
    const injector = new HostInjector({
      logger: loggerSpy().logger,
      config: config(),
      client: daemon.client,
      post: async () => {},
      procNonce: 'pn-same',
      bindToken: () => `bt${(tokenIndex += 1)}`,
    })

    // ---- First binding of agent id 'agent-1': boot on g1, then a resume
    // re-arm on g2. The daemon now holds ledgers under both keys.
    const firstBinding = makeAgent()
    injector.bind(firstBinding, { host: '127.0.0.1', port: 4242, hasCode: false })
    injector.prefetchBoot(firstBinding)
    const turnA = await injector.onPreStep(step(firstBinding, []), async () => enter())
    if (turnA.kind !== 'enter') throw new Error('expected enter decision')
    expect(vectrText(turnA.messages)).toContain('[#1] boot directive note')
    injector.markSource(firstBinding, 'resume')
    const turnB = await injector.onPreStep(step(firstBinding, [human('again')], 2, 1), async () => enter([human('again')]))
    if (turnB.kind !== 'enter') throw new Error('expected enter decision')
    expect(vectrText(turnB.messages)).toContain('[#1] boot directive note')
    const seenAfterFirstBinding = daemon.seenCalls.length
    expect(seenAfterFirstBinding).toBeGreaterThanOrEqual(2)
    const firstBindingBootKey = daemon.seenCalls[0]?.sessionId ?? ''
    expect(firstBindingBootKey).not.toBe('')

    // ---- The agent is disposed (DSH ACP disconnect) and a NEW agent object
    // with the SAME id is created and bound (`agent/created`): same
    // injector, same procNonce, same id — the fresh state restarts the
    // generation counter at 1, and the resume bumps it to 2. Without the
    // bind token this lands on `agent-1:pn-same:g2` again: a key the daemon
    // still has a ledger for, so the boot pack would be filtered to nothing.
    injector.dispose(firstBinding)
    const secondBinding = makeAgent() // same id 'agent-1'
    injector.bind(secondBinding, { host: '127.0.0.1', port: 4242, hasCode: false })
    injector.markSource(secondBinding, 'resume')
    injector.prefetchBoot(secondBinding)
    const turnC = await injector.onPreStep(step(secondBinding, [human('reconnected')], 1, 1), async () => enter([human('reconnected')]))
    if (turnC.kind !== 'enter') throw new Error('expected enter decision')

    // 1. The rebind's boot key differs from EVERY key the first binding used
    //    (recall keys the daemon saw, under its own token).
    const keysFirstBinding = new Set<string>(
      daemon.seenCalls.slice(0, seenAfterFirstBinding).map(call => call.sessionId),
    )
    const rebindBootKey = daemon.seenCalls.slice(seenAfterFirstBinding).find(call => call.boot)?.sessionId ?? ''
    expect(rebindBootKey).not.toBe('')
    expect(rebindBootKey).not.toBe(firstBindingBootKey)
    for (const key of keysFirstBinding) {
      expect(key === rebindBootKey).toBe(false)
    }
    // 2. Under the shared fake ledger the rebind's boot is NOT filtered: both
    //    notes come through even though the first binding already delivered
    //    them (under its own token's keys).
    const textC = vectrText(turnC.messages)
    expect(textC).toContain('[#1] boot directive note')
    expect(textC).toContain('[#2] second boot note')

    // Non-vacuity: the fake ledger really does filter repeats — re-querying
    // the first binding's boot key returns nothing.
    const repeat = await daemon.client.recall('127.0.0.1', 4242, { boot: true, session_id: firstBindingBootKey }, 50)
    expect(repeat.notes).toBe('')
  })

  it('an idempotent rebind (same agent object) does not rotate the bind token', async () => {
    // The daemon-restart rebind contract: rebinding the SAME agent object
    // refreshes the endpoint but keeps the session state — one token per
    // binding, not one per bind() call.
    let tokenCalls = 0
    const { client, calls } = recordingClient('[#1] boot note')
    const injector = new HostInjector({
      logger: loggerSpy().logger,
      config: config(),
      client,
      procNonce: 'pn',
      bindToken: () => { tokenCalls += 1; return 'bt-fixed' },
    })
    const agent = makeAgent()
    injector.bind(agent, { host: '127.0.0.1', port: 4242, hasCode: false })
    // Idempotent rebind: same agent object, refreshed endpoint.
    injector.bind(agent, { host: '10.0.0.1', port: 5555, hasCode: true })
    injector.prefetchBoot(agent)
    const decision = await injector.onPreStep(step(agent, []), async () => enter())
    if (decision.kind !== 'enter') throw new Error('expected enter decision')
    const boot = calls.find(call => call.options.boot === true)
    expect(boot?.options.session_id).toBe('agent-1:pn:bt-fixed:g1')
    // The factory ran exactly once: the second bind() reused the state.
    expect(tokenCalls).toBe(1)
  })
})
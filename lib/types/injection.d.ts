/**
 * Host-side working-memory injection for DSH agents.
 *
 * Mirrors the upstream vectr agent contract on this host's seams:
 * - boot recall (session start, and again after compaction) as one injected
 *   user message on the first eligible pre-step;
 * - prompt-anchored recall (`UserPromptSubmit` equivalent) once per turn;
 * - tool-anchored gotcha recall after `edit`/`write`/`bash`, delivered through
 *   `tools/post-execute` `additionalContexts` (the only host seam that can
 *   attach context near a tool call: `tools/pre-execute` is a gate, not a
 *   channel — its `PreToolDecision` has four states, `allow` / `deny` /
 *   `cancel` / `ask`, and none of them carries context to the model);
 * - compaction lifecycle: snapshot + trigger reset, then a boot re-delivery;
 * - session identity is generational, process-scoped and binding-scoped:
 *   every daemon-facing request carries
 *   `<agent.id>:<procNonce>:<bindToken>:g<N>`, where `procNonce` is a random
 *   per-process value, `bindToken` is a random per-binding value (a fresh
 *   one at every `bind()` that creates new state) and N increments at every
 *   re-arm point (`resume` / `clear` / `compact`). The daemon's per-`session_id`
 *   ledgers (trigger-fire and turn-injection) SURVIVE a host restart, so any
 *   reused key would have the re-armed boot pack filtered down to notes
 *   created after the ledger entry. The three components cover every reuse
 *   path: the process nonce separates host processes (even when a later
 *   restart replays the same generation counter), the bind token separates
 *   bindings of the same agent id inside one process (dispose → rebind
 *   restarts the generation counter), and the generation counter separates
 *   successive re-arms within one binding. The local ledger is cleared and
 *   the OLD generation's trigger ledger is reset before the new-generation
 *   boot.
 *
 * Every network call is bounded and degrades to "inject nothing". Failures
 * never reach the host: three consecutive failures open a 60 s breaker, a
 * second strike disables injection for the session.
 *
 * @module dsh-vectr-client/injection
 */
import { type ContextFormed, type UserMessage } from '@deepseek-ai/dsh-llm';
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent';
import type { PostToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools';
import type { RecallOptions } from './domain/types';
declare module '@deepseek-ai/dsh-llm' {
    interface MessageSourceMap {
        /** Context injected by this plugin's host-side working-memory bridge. */
        vectr: {
            kind: 'vectr';
        } & ContextFormed;
    }
}
/** Source kind carried by every message this module injects. */
export declare const INJECTION_SOURCE_KIND = "vectr";
/** Failure count that opens the injection breaker. */
export declare const BREAKER_FAILURE_LIMIT = 3;
/** Open duration of the first breaker strike. */
export declare const BREAKER_OPEN_MS = 60000;
/** Seconds-free knobs resolved by the plugin config; all values are bounded. */
export interface InjectionConfig {
    bootRecallTimeoutMs: number;
    promptRecallTimeoutMs: number;
    toolRecallTimeoutMs: number;
    promptRecallLimit: number;
    perTurnTokenCap: number;
    perSessionTokenCap: number;
    maxInjectionChars: number;
    injectCompactionSnapshot: boolean;
}
export interface InjectionLogger {
    warn(message: string): void;
}
/** HTTP boundary used by tests to assert the exact request shape. */
export interface RecallClient {
    recall(host: string, port: number, options: RecallOptions, timeoutMs: number): Promise<{
        ok: boolean;
        notes?: string | undefined;
        error?: string | undefined;
    }>;
}
export type PostRequest = (host: string, port: number, path: string, body: Record<string, unknown>, timeoutMs: number) => Promise<void>;
export interface HostInjectorDeps {
    logger: InjectionLogger;
    config: InjectionConfig;
    client?: RecallClient | undefined;
    now?: (() => number) | undefined;
    post?: PostRequest | undefined;
    createMessage?: ((text: string, label: string) => UserMessage) | undefined;
    /**
     * Process-unique component of the daemon-facing session key. Generated
     * randomly when omitted (one value per injector, stable for the whole
     * process); tests inject a fixed value to simulate distinct host processes
     * deterministically. Never persisted to disk.
     */
    procNonce?: string | undefined;
    /**
     * Factory for the per-binding component of the daemon-facing session key.
     * Invoked once for every `bind()` that creates NEW session state, so two
     * bindings of the same agent id (dispose → rebind, DSH's ACP
     * disconnect/reconnect path) never collide even inside one process.
     * Random (UUID fragment) when omitted; tests inject a deterministic
     * factory. Never persisted to disk.
     */
    bindToken?: (() => string) | undefined;
}
export interface BindTarget {
    host: string;
    port: number;
    hasCode: boolean;
}
export interface PreStepPayload {
    agent: Agent;
    messages: UserMessage[];
    turn: number;
    step: number;
    signal: AbortSignal;
}
/** Probed key + recall options for one tool call, when the call is injectable. */
export interface ToolProbe {
    key: string;
    options: RecallOptions;
}
/**
 * Filter out note lines whose ids were already delivered this session.
 * Lines without an id are kept as-is (headers, continuation text). Mutates
 * `delivered` with the ids of the lines it keeps.
 * @param text - recall output.
 * @param delivered - session-wide set of note ids already shown to the model.
 * @returns the de-duplicated text; `''` when every note was a repeat.
 */
export declare function dedupeNotes(text: string, delivered: Set<number>): string;
/** One note block: a marker line plus its marker-less continuation lines. */
export interface NoteBlock {
    lines: string[];
    ids: number[];
}
/**
 * Group recall text into the header lines that precede the first note block
 * and the note blocks themselves, de-duplicating on the way. A block starts
 * at a line carrying a `[#N]` marker and absorbs every following marker-less
 * line; continuation lines are never split off from their block. A block
 * whose marker line carries an already-delivered id is dropped whole, its
 * continuation lines included. Ids of kept blocks are added to `delivered`.
 * @param text - recall output.
 * @param delivered - session-wide set of note ids already shown to the model.
 * @returns the header lines and the fresh blocks.
 */
export declare function groupNoteBlocks(text: string, delivered: Set<number>): {
    pre: string[];
    blocks: NoteBlock[];
};
/**
 * Last genuine human message in the claimed step batch. Injected context
 * messages carry a non-`user` source kind, so they never become a recall
 * query.
 * @param messages - messages claimed by the step.
 * @returns the prompt text, or `undefined` when the batch has no human prompt.
 */
export declare function lastHumanPrompt(messages: readonly UserMessage[]): string | undefined;
/**
 * Map one tool call onto upstream's `PreToolUse` payload shape. DSH's built-in
 * `edit`/`write` use `file_path` and `bash` uses `command`, exactly like the
 * upstream payload, so no field renaming is needed.
 * @param name - tool name.
 * @param args - parsed tool arguments.
 * @returns the probe, or `undefined` when the call is not injectable.
 */
export declare function toolProbe(name: string, args: unknown): ToolProbe | undefined;
/**
 * Owns all dynamic working-memory injection for one plugin instance.
 * Agents are keyed weakly; state dies with the agent.
 */
export declare class HostInjector {
    private readonly states;
    private readonly bySession;
    private readonly logger;
    private readonly config;
    private readonly client;
    private readonly now;
    private readonly post;
    private readonly createMessage;
    private readonly procNonce;
    private readonly bindTokenFactory;
    constructor(deps: HostInjectorDeps);
    /**
     * Attach injection state to an agent whose workspace resolved a live daemon.
     * Idempotent: rebinding the SAME agent object refreshes the endpoint but
     * keeps the session state (delivery ledger included) — the bind token is
     * not rotated. A rebind AFTER the agent was disposed (DSH's ACP
     * disconnect/reconnect: `agent/disposed` → `agent/created` with a fresh
     * object carrying the same id) creates new state with a FRESH bind token,
     * so the new binding's keys differ from every key the old binding used
     * even though the process nonce and the generation counter repeat.
     * @param agent - the agent whose turns receive injections.
     * @param target - resolved daemon endpoint and whether an indexed codebase is bound.
     */
    bind(agent: Agent, target: BindTarget): void;
    /**
     * Re-arm the boot recall when the session source says the conversation is
     * starting over: `compact` (compressed), `resume` (host restart) or
     * `clear` (cleared conversation).
     *
     * Every re-arm bumps the session GENERATION, so the re-armed boot (and all
     * later requests of the new generation) carry a key the daemon has never
     * seen: the process nonce (`<agent.id>:<procNonce>:…`) already guarantees
     * that across host restarts, the per-binding token keeps a disposed-then-
     * rebound agent distinct within one process, and the generation counter
     * keeps successive re-arms within one binding distinct too. The daemon
     * buckets its trigger-fire ledger and its turn-injection ledger by
     * `session_id`, and those ledgers SURVIVE both host restarts and
     * same-process rebinds, so a reused id would have the boot pack filtered
     * down to notes created after the ledger entry; a fresh key starts both
     * ledgers empty. `resume`/`clear` additionally reset the OLD generation's trigger
     * ledger — fire-and-forget with the compaction budget: a failure only
     * degrades (one warning), never counts as a recall failure and never blocks
     * the main flow. The increment happens BEFORE the reset so the reset clears
     * the old key while the boot uses the new one. `compact` posts no reset
     * here — the `compaction/start` session event owns the snapshot/reset for
     * that path. `startup` is a fresh ledger and does nothing.
     * @param agent - the agent whose session source changed.
     * @param source - session start source.
     */
    markSource(agent: Agent, source: string): void;
    /**
     * Start the boot recall once for the session (or once after compaction).
     * The promise is stored so the first pre-step awaits it instead of issuing
     * a second request.
     * @param agent - the agent to prefetch for.
     */
    prefetchBoot(agent: Agent): void;
    /**
     * Inject the boot pack on the first step and prompt-relevant notes on the
     * first step of every later turn. The step is never blocked beyond the
     * configured bounds, and any thrown error leaves the decision untouched.
     * @param payload - step payload from the host.
     * @param next - downstream pre-step waterfall.
     * @returns the possibly extended step decision.
     */
    onPreStep(payload: PreStepPayload, next: () => Promise<PreStepDecision>): Promise<PreStepDecision>;
    /**
     * Attach a tool-anchored gotcha pack to the next request. Only `accept`
     * decisions are extended; the tool result itself is passed through by
     * reference (never re-wrapped).
     * @param exec - the tool call that just ran.
     * @param next - downstream post-execute waterfall.
     * @returns the possibly extended post-execute decision.
     */
    onPostExecute(exec: ToolExecution, next: () => Promise<PostToolDecision>): Promise<PostToolDecision>;
    /**
     * Consume compaction lifecycle events: snapshot + reset the trigger ledger
     * before compaction on the OLD generation (the one the daemon currently
     * knows), then bump the generation so the post-compaction boot re-delivers
     * on a brand-new one.
     * @param session - the session that appended the event.
     * @param event - the appended session event.
     */
    onSessionEvent(session: object, event: {
        type: string;
    }): void;
    /**
     * Drop all state for a disposed agent.
     * @param agent - the agent being torn down.
     */
    dispose(agent: Agent): void;
    private fetchNotes;
    /**
     * Derive the daemon-facing session key for the current binding and
     * generation: `<agent.id>:<procNonce>:<bindToken>:g<N>`. The daemon treats
     * `session_id` as an opaque bucket key (per-session ledgers, scope
     * enforcement, budgets — no format assumptions). The three components
     * together make every key one the daemon has never seen, covering all
     * three reuse paths: the process nonce separates host processes (the
     * daemon's ledgers SURVIVE a host restart, so a plain `agent.id:gN`
     * would collide with the previous process's ledgers from the second
     * restart onward), the bind token separates bindings of the same agent id
     * inside one process (dispose → rebind restarts the generation counter),
     * and the generation counter separates successive re-arms within one
     * binding. Nothing is persisted; the total length stays far below any
     * plausible key limit (agent id + 32-char nonce + 12-char token + `:gN`).
     */
    private sessionKey;
    private withTimeout;
    /**
     * De-duplicate on a staged copy, then fill the budget block by block: the
     * first block that does not fit under `maxInjectionChars` or the remaining
     * token budget stops the fill (no skipping ahead to smaller later blocks).
     * At least one block must fit, otherwise nothing is injected. Note ids are
     * committed to the session ledger only for blocks actually packed, so a
     * dropped block leaves no trace and stays eligible for a later turn. Text
     * without any `[#N]` marker has no block structure and takes the legacy
     * clamp-and-charge path.
     * @param state - the session's injection state.
     * @param text - recall output.
     * @param header - channel header prepended to the pack.
     * @param countsTowardTurn - whether to charge the per-turn budget (boot does
     *   not; prompt and tool packs do).
     * @returns the text to inject, or `undefined` when nothing fits.
     */
    private accept;
    /**
     * Cumulative token gate (1 token = 4 chars). The per-turn cap applies only
     * when `countsTowardTurn` is set: the boot pack is exempt (the daemon's own
     * boot branch spends no turn budget), while the per-session cap always
     * applies.
     */
    private spend;
    private clamp;
    private message;
    private isDisabled;
    private noteFailure;
    private degrade;
    private degradeState;
    private warnOnce;
}
//# sourceMappingURL=injection.d.ts.map
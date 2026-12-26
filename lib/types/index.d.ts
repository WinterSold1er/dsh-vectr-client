/**
 * Per-workspace vectr MCP binding plugin: on every `agent/created` (and for
 * already-live agents at startup) it resolves the agent's workspace (session
 * cwd), looks up that workspace's vectr daemon port in
 * `~/.vectr/instances.json`, connects a Streamable HTTP MCP client to
 * `http://localhost:<port>/mcp` through the shared mcp-client supervisor, and
 * registers the vectr tools (`mcp__vectr__*`) scoped to that agent only.
 * `agent/disposed` closes the HTTP connection; the agent scope unwinds the
 * tool registrations on its own.
 *
 * Each workspace directory has its own vectr daemon (and port), so the binding
 * is entirely derived from the agent's workspace — no global MCP config.
 *
 * Namespace plugin (named exports, no default export). Lifecycle is
 * effect-scoped: disposal closes every live connection.
 *
 * @module dsh-vectr-client
 */
import type { Context, Fiber } from '@deepseek-ai/cordis';
import type { IncomingMessage, ServerResponse } from 'node:http';
import z from '@deepseek-ai/schemastery';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { SystemPrompt } from '@deepseek-ai/dsh-system-prompt';
import { type ConnectionHandle, type ConnectionOutcome, type ReconnectConfig } from '@deepseek-ai/dsh-mcp-client/src/connection.ts';
import { type DiscoveredWorkspace } from './workspaces';
import { type CodebaseDeps, type CodebaseEntry, type CredentialStore, type DaemonAliveProbe, type DaemonReadinessProbe, type SpawnRunner, type SshRunner } from './codebases';
import { type InstancesFile } from './registry';
import { type AliveDiagnosis } from './probe';
import type { InstanceEntry, StartResult, VectrStartOptions } from './domain';
import { HostInjector } from './injection';
import { type ModeHarvestResult, type PersistedMode } from './modes';
export * from './domain';
export * from './infra';
export * from './bridge';
export { isDaemonAlive, isPortListening } from './probe';
export { readInstancesFile, resolveInstance, resolveInstanceExact, DEFAULT_INSTANCES_FILE, WORKSPACE_KEY_LENGTH } from './registry';
export type { InstanceEntry, InstancesFile } from './registry';
export { DEFAULT_MODES_FILE, readModes, writeMode, lookupMode, harvestFromInstances, modeStartFlags, resolveStartMode, isPersistedMode, toPersistedMode } from './modes';
export type { PersistedMode, ModeHarvestConflict, ModeHarvestResult } from './modes';
export { ensureTunnelUp, healLocalCodebase, probeTunnel, startLocalDaemon, startUnregisteredLocalDaemon, startRemoteDaemon, startCodebaseDaemon, DEFAULT_TUNNEL_PROBE_MS, withLocalDaemonLock, _resetLocalDaemonLockForTests } from './codebases';
export type { TunnelHealth, EnsureTunnelResult, TestCodebaseOpts, DaemonAliveProbe, LocalDaemonStartOutcome, RemoteDaemonStartOutcome, LocalHealResult, RecordedPortLookup } from './codebases';
/**
 * Local structural view of the host `webServer` service this plugin registers
 * routes on. Declared as a Cordis `Context` augmentation so `ctx.webServer` is
 * typed without taking a build dependency on the webserver package; the running
 * host provides the real implementation. Only the `register` surface used here
 * is shaped.
 */
declare module '@deepseek-ai/cordis' {
    interface Context {
        webServer: WebServerLike;
        /** Provided by `@deepseek-ai/dsh-system-prompt` at host runtime (same
         * optional-augmentation pattern as `webServer` above). Declared here so
         * `agent.ctx.systemPrompt.section(...)` type-checks without a build
         * dependency on the system-prompt package. */
        systemPrompt: SystemPrompt;
    }
}
interface WebServerLike {
    register(route: {
        kind: 'exact' | 'prefix';
        path: string;
        handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
    }): () => void;
}
/** Cordis plugin name used by loader diagnostics. */
export declare const name = "vectr-client";
/** Services required by this plugin. `webServer` is consumed optionally via
 * `ctx.get` (see {@link registerManagementRoutes}) so the plugin also loads in
 * harness compositions that do not boot the web server; the host provides it. */
export declare const inject: string[];
/** Default per-tool-call timeout for vectr MCP calls (ms). */
export declare const DEFAULT_TOOL_CALL_TIMEOUT_MS = 60000;
/** Default local namespace for vectr tools (`mcp__vectr__*`). */
export declare const DEFAULT_SERVER_NAME = "vectr";
/** Default path of the multi-codebase metadata file (feature B). */
export declare const DEFAULT_CODEBASES_FILE: string;
/** Default path of the file-backed secret store (used when no host credentials service). */
export declare const DEFAULT_SECRETS_FILE: string;
/** Plugin configuration validated by {@link Config}. */
export interface Config {
    /** Path of the vectr daemon registry (default `~/.vectr/instances.json`). */
    instancesPath?: string;
    /** Local namespace for the vectr tools (`mcp__<serverName>__*`). */
    serverName?: string;
    /** Per-tool-call timeout in milliseconds (default 60000). */
    toolCallTimeoutMs?: number;
    /** Automatic reconnect policy after a lost connection; default `{ enabled: true }`. */
    reconnect?: ReconnectConfig;
    /** Path of the multi-codebase metadata file (feature B; default `~/.dsh/vectr-codebases.json`). */
    codebasesPath?: string;
    /** Path of the file-backed secret store (feature B; default `~/.dsh/vectr-secrets.json`). */
    secretsPath?: string;
    /**
     * Path of the plugin-side daemon STARTUP MODE store (default
     * `~/.dsh/vectr-modes.json`). The plugin remembers `memory_only` /
     * `search_only` / `full` per workspace here because the daemon registry keeps
     * `mode` only while the daemon is alive.
     */
    modesPath?: string;
    /** HTTP `/v1/status` liveness-probe budget in ms (default 5000); below the known hang window so a hung daemon is judged dead. */
    daemonHttpTimeoutMs?: number;
    /** TCP port-listening probe budget in ms (default 300). */
    daemonTcpTimeoutMs?: number;
    /** Optional custom path to vectr CLI executable (default derived from env or PATH). */
    cliPath?: string;
    /** Vectr CLI execution timeout in ms (default 30000). */
    cliTimeoutMs?: number;
    /** Working memory note recall / resume timeout in ms (default 10000). */
    recallTimeoutMs?: number;
    /** Vectr workspace upgrade timeout in ms (default 15000). */
    upgradeTimeoutMs?: number;
    /** Start the daemon of every known workspace (registry ∪ DSH discovery) once at host boot (default `true`). */
    autoStartDaemons?: boolean;
    /** Boot-recall budget in ms for the first step of a session (default 1500). */
    bootRecallTimeoutMs?: number;
    /** Prompt-anchored recall budget in ms for each user turn (default 6000; see {@link DEFAULT_PROMPT_RECALL_TIMEOUT_MS}). */
    promptRecallTimeoutMs?: number;
    /** Tool-anchored gotcha recall budget in ms (default 300). */
    toolRecallTimeoutMs?: number;
    /** Note limit for the per-turn prompt recall (default 3). */
    promptRecallLimit?: number;
    /** Per-injection token cap, measured as chars/4 (default 500). */
    perTurnTokenCap?: number;
    /** Per-session token cap across every injection (default 8000). */
    perSessionTokenCap?: number;
    /** Hard character cap on one injected message (default 4000). */
    maxInjectionChars?: number;
    /** Snapshot the session and reset the trigger ledger before compaction (default `true`). */
    injectCompactionSnapshot?: boolean;
}
/** Default HTTP `/v1/status` liveness-probe budget (ms); below the known hang window. */
export declare const DEFAULT_DAEMON_HTTP_TIMEOUT_MS = 5000;
export declare const DEFAULT_HTTP_TIMEOUT_MS = 5000;
/** Default TCP port-listening probe budget (ms). */
export declare const DEFAULT_DAEMON_TCP_TIMEOUT_MS = 300;
/** Default Vectr CLI execution timeout in ms (default 30,000). */
export declare const DEFAULT_CLI_TIMEOUT_MS = 30000;
/** Default working memory note recall / resume timeout in ms (default 10,000). */
export declare const DEFAULT_RECALL_TIMEOUT_MS = 10000;
/** Default Vectr workspace upgrade timeout in ms (default 15,000). */
export declare const DEFAULT_UPGRADE_TIMEOUT_MS = 15000;
/**
 * Default per-turn prompt-anchored recall budget in ms (default 6,000).
 *
 * Why 6,000 and not 400: measured `/v1/recall` latency on a live indexed
 * workspace is 1.7–4.7 s — 1 889 / 2 238 / 4 665 / 3 035 / 2 626 / 3 428 /
 * 3 459 ms — every one of them HTTP 200 carrying notes. A 400 ms budget sits
 * below every observed response, so the per-turn recall timed out on *every*
 * prompt. Each timeout is recorded as a recall failure, three failures open
 * the injection breaker (`BREAKER_FAILURE_LIMIT` / `BREAKER_OPEN_MS`,
 * src/injection.ts) and the second strike sets `disabledUntil =
 * Number.POSITIVE_INFINITY`, disabling injection for the rest of the session.
 * 6 000 ms clears the slowest observed recall with ~1.3 s of headroom and is
 * still well under the tool-call timeout. Override it with `promptRecallTimeoutMs`.
 */
export declare const DEFAULT_PROMPT_RECALL_TIMEOUT_MS = 6000;
/** (b) Minimum interval between startup-time heal attempts for the same slug.
 * Prevents a persistently-unreachable host from being hammered on every host
 * restart while still leaving room for transient blips to recover. */
export declare const STARTUP_HEAL_COOLDOWN_MS = 30000;
/** Test seam to reset the startup-heal cooldown map. */
export declare function _resetStartupHealCooldownForTests(): void;
/** (b) Startup-heal scope: which persisted entries get an automatic heal attempt
 * at host startup. `up` keeps its legacy behavior — the daemon/tunnel can die
 * while the host stays up and the meta keeps claiming `up`; `down` and `error`
 * are the previously-deadlocked states that were only surfaced to the user and
 * never automatically recovered. Both shapes are healable now:
 *
 *  - `remote` → {@link ensureTunnelUp} reopens the ssh tunnel, then a
 *    `/v1/status` probe through it; a dead remote daemon is restarted via
 *    {@link startRemoteDaemon}.
 *  - `local`  → {@link healLocalCodebase} restarts the vectr daemon when its
 *    port is dead. A host restart SIGTERMs every daemon inside the service
 *    cgroup, and previously nothing ever started them again.
 */
export declare function startupHealEligible(entry: Pick<CodebaseEntry, 'status'>): boolean;
/**
 * Liveness probe handed to {@link healLocalCodebase} at host startup. Reuses the
 * same process+HTTP diagnosis as the console scan (`diagnoseDaemon`), so a daemon
 * that holds its port but hangs on HTTP counts as dead and gets restarted
 * instead of shadowing a broken endpoint. A probe that throws is reported and
 * treated as dead — the restart path, not silence.
 * @param ctx - plugin context (logger).
 * @param config - resolved plugin configuration (probe budgets).
 * @returns the injected {@link DaemonAliveProbe}.
 */
export declare function daemonAliveProbe(ctx: Context, config: Pick<Required<Config>, 'daemonHttpTimeoutMs' | 'daemonTcpTimeoutMs'>): DaemonAliveProbe;
/**
 * Readiness probe handed to {@link startLocalDaemonCore}'s post-spawn gate:
 * returns the daemon's real `/v1/status` payload, or `undefined` when the
 * endpoint does not answer or answers for a different workspace. The caller
 * classifies it with `evaluateReadiness`: ANY answer — including
 * `starting` during phase-2 warmup (`fully_ready === false`) — counts as a
 * successful spawn; only no answer after the bounded retries fails. This
 * is what makes a cold start persist `up` immediately instead of being
 * thrown away as "not ready" and respawned.
 */
export declare function daemonReadinessProbe(ctx: Context, config: Pick<Required<Config>, 'daemonHttpTimeoutMs'>): DaemonReadinessProbe;
export declare const Config: z<Config>;
/**
 * System-prompt section contributed to each agent when its vectr daemon is
 * verified alive: nudges the agent to prioritize vectr MCP tools for code queries
 * and codebase navigation over grep and blind file reads. Static English text
 * (matches the official prompt style). Order 95 sits after the deployment
 * persona (0) and before the tool-guidance band (100–199); see
 * `@deepseek-ai/dsh-system-prompt`.
 */
export declare const VECTR_GUIDANCE_SECTION_NAME = "vectr:mcp-guidance";
export declare const VECTR_GUIDANCE_SECTION_ORDER = 95;
/**
 * Generate guidance prompt text dynamically adapted to `serverName` (defaults to `vectr`).
 */
export declare function getVectrGuidanceText(serverName?: string): string;
export declare const VECTR_GUIDANCE_SECTION_TEXT: string;
/**
 * Working-memory doctrine section. Always contributed when a vectr daemon is
 * bound, including memory-only workspaces with no indexed codebase: working
 * memory is orthogonal to code retrieval, so this section must NOT inherit the
 * `hasCode` gate that guards the retrieval/grep sections.
 */
export declare const VECTR_MEMORY_SECTION_NAME = "vectr:working-memory";
export declare const VECTR_MEMORY_SECTION_ORDER = 96;
/**
 * Static English text: only the delta that is not already implied by the MCP
 * tool descriptions (which the host passes through verbatim). No tool table.
 */
export declare function getVectrMemoryText(): string;
export declare const VECTR_MEMORY_SECTION_TEXT: string;
/**
 * Scoped prompt section that shadows the global `tool:grep` section for agents
 * in a verified vectr workspace. Instead of directly telling the model to use
 * grep to search file contents, it instructs the model to prioritize vectr tools
 * and only use grep as a fallback if vectr fails.
 */
export declare const VECTR_GREP_SECTION_NAME = "tool:grep";
export declare const VECTR_GREP_SECTION_ORDER = 1500;
/**
 * Generate grep shadow prompt text dynamically adapted to `serverName` (defaults to `vectr`).
 */
export declare function getVectrGrepText(serverName?: string): string;
export declare const VECTR_GREP_SECTION_TEXT: string;
/**
 * Upper bound on how long the `agent/created` listener waits for the MAIN
 * vectr connection to report ready before giving up and letting agent
 * creation continue.
 *
 * The host dispatches `agent/created` serially and awaits every listener
 * (cordis `serial`), and the agent-loop snapshots the tool set in its first
 * `preStep()` AFTER the announce. This plugin's main connection registers
 * under the SAME serverName as the profile-global `mcp-client.vectr`
 * definitions, so a handshake that lands after that snapshot shadows the
 * snapshot's definitions with agent-scoped same-name ones and dispatch then
 * fails the ToolsService reference-integrity check (`unknown tool`).
 * Awaiting readiness inside the listener closes that window.
 *
 * The bound exists because a wedged daemon must NOT be able to stall every
 * new agent: on expiry the listener logs and continues (fail-open, matching
 * `failOnStartupError: false`). Throwing from the listener would fail agent
 * creation outright — strictly worse than a degraded vectr session.
 *
 * Exported so the regression spec can pin the exact bound it waits out.
 */
export declare const AGENT_CREATE_READY_TIMEOUT_MS = 5000;
/**
 * Install the vectr MCP connection for one agent. Re-reads the registry on
 * every call so a daemon restart (new port / new pid) is picked up by the next
 * `agent/created` or seed without a Host reload.
 * @param ctx - plugin context (the loader fiber) providing agents and logger.
 * @param handles - live connection handles keyed by agent.
 * @param promptFibers - live system-prompt injection fibers keyed by agent.
 * @param instancesPath - absolute path of the vectr daemon registry.
 * @param config - resolved plugin configuration.
 * @param agent - the agent whose workspace resolves the daemon port.
 * @returns the MAIN connection's `ready` promise when THIS call started a new
 *   main connection (so `agent/created` can await it, bounded), or `undefined`
 *   on every path that did not — no cwd, no daemon entry, invalid entry,
 *   already-connected agent, or a synchronous startup failure. Callers on the
 *   boot-seed path ignore the value (fire-and-forget); the returned promise
 *   never rejects.
 */
export declare function install(ctx: Context, handles: Map<Agent, ConnectionHandle>, promptFibers: Map<Agent, Fiber>, instancesPath: string, config: Required<Config>, agent: Agent, codebasesPath?: string, 
/** Agents disposed while their liveness probe is still in flight (see P1 in
 * `apply`). When set, the IIFE tears down the freshly-created connection /
 * prompt fiber instead of leaking it to host teardown. Defaults to an empty
 * set so callers that do not seed live agents (unit tests) need not pass it. */
disposed?: WeakSet<Agent>, codebaseBoundAgents?: WeakSet<Agent>, codebaseHandles?: Map<Agent, ConnectionHandle[]>, 
/** Dynamic working-memory injection; omitted by unit tests that only exercise prompt sections. */
injector?: HostInjector): Promise<ConnectionOutcome> | undefined;
/**
 * Identity of a vectr daemon endpoint (`host:port`) as it is actually dialled.
 *
 * The endpoint is what determines the tool schema an MCP registration produces, so it
 * is the dedupe key for bindings. The owning workspace is not: one workspace may own
 * several daemons (that is the multi-codebase feature), while a codebase entry can
 * mirror the very daemon the main connection already serves.
 * @param host - host as recorded for the connection; undefined means DEFAULT_HOST.
 * @param port - TCP port of the daemon endpoint.
 * @returns the normalized `host:port` key.
 */
export declare function mcpEndpointKey(host: string | undefined, port: number): string;
/**
 * Connect the agent to every persisted codebase entry with `status === 'up'`.
 * Each entry exposes a Streamable HTTP MCP endpoint at
 * `http://127.0.0.1:<localPort>/mcp`; registration uses the entry's
 * `serverName` (globally unique). A bind failure only logs a warning and never
 * blocks the main workspace connection.
 * @param ctx - plugin context providing the logger.
 * @param config - resolved plugin configuration.
 * @param agent - the agent to bind the codebase tools to.
 * @param codebasesPath - absolute path of the codebase metadata file.
 * @param mainEndpoint - normalized `host:port` of the daemon the main
 *   `config.serverName` connection is being bound to for this agent; a codebase
 *   entry that resolves to the same endpoint is skipped instead of registering
 *   the same tools a second time. Undefined when no main connection covers it.
 */
export declare function installCodebaseConnections(ctx: Context, config: Required<Config>, agent: Agent, codebasesPath: string, instances?: InstancesFile, cwd?: string, disposed?: WeakSet<Agent>, codebaseHandles?: Map<Agent, ConnectionHandle[]>, mainEndpoint?: string): Promise<void>;
/**
 * What the daemon registry actually says about ONE local codebase entry's port.
 * - `reconcile`          — the registry has a daemon for the directory this entry
 *                          serves and the entry does not point at it: stale metadata.
 * - `own-port-registered` — the entry's own port is one the registry already
 *                          lists for that directory: nothing is stale, the owning
 *                          workspace simply has more than one daemon.
 * - `no-truth`           — no registry view applies (unreadable registry, an entry
 *                          that names no directory, or no record for it).
 */
export type LocalRegistryTruth = {
    readonly kind: 'reconcile';
    readonly port: number;
} | {
    readonly kind: 'own-port-registered';
    readonly port: number;
} | {
    readonly kind: 'no-truth';
};
/**
 * Ports the daemon registry attributes to one directory.
 *
 * A record's stored `workspace` is the directory that daemon serves — the `--path`
 * it was started with — so this asks "which ports serve THIS directory", not "which
 * ports belong to the owning workspace a codebase entry is filed under".
 *
 * `resolveInstanceExact` answers "which daemon serves this workspace" with a
 * SINGLE record, because vectr keys `instances.json` by `sha256(cwd)[:12]`. The
 * file can still describe several daemons of one workspace: records under
 * foreign keys whose stored `workspace` is equal (trailing-slash tolerant) are
 * precisely the shape `resolveInstanceExact`'s own fallback exists to honor.
 * Reconciling against only the first of them would collapse the workspace into
 * one daemon. Matching is the same exact-string rule, never the prefix match of
 * `resolveInstance` (that one hands every record-less codebase the enclosing
 * `/home/csy` daemon's port).
 */
export declare function workspaceDaemonPorts(instances: InstancesFile, workspace: string): number[];
/**
 * Registry truth for ONE local codebase entry, as consumed by
 * {@link healLocalCodebase}'s `recordedPort` parameter.
 *
 * The lookup used to be keyed by workspace alone: `instances[workspace].port`,
 * which is fine while a workspace has one daemon and destructive when it has
 * more. A codebase entry created for a SECOND daemon of that workspace records
 * that daemon's own port, and a workspace-only lookup reports the primary
 * record instead — so heal declared the entry stale, rewrote `localPort` and
 * PERSISTED the rewrite into `vectr-codebases.json`. Several daemons of one
 * workspace silently collapsed into one, with the user's metadata rewritten to
 * match.
 *
 * The lookup is keyed on {@link daemonDirectoryOf} instead — the directory the
 * daemon actually serves, which is what the registry keys its records by — and the
 * entry is declared stale only when its own port is NOT one the registry already
 * lists for that directory. When it is, the entry agrees with the registry about a
 * live daemon and there is nothing to fix: `own-port-registered` is returned, no
 * lookup is handed to heal, and the metadata stays untouched. A stale or dead port
 * (not listed for the directory) still reconciles to the primary record exactly as
 * before, which is the behavior the original defect-fix needed: a recorded port
 * answering for a DIFFERENT directory is a port another daemon is squatting, and a
 * TCP/HTTP probe cannot tell that apart — see the `RecordedPortLookup` contract
 * in `codebases.ts`.
 */
export declare function localRegistryTruth(instances: InstancesFile | undefined, entry: Pick<CodebaseEntry, 'workspace' | 'path' | 'localPort'>): LocalRegistryTruth;
/**
 * Run the startup heal across the UNION of:
 *  1. eligible `vectr-codebases.json` entries (registered codebases),
 *  2. local entries in `instances.json` with no registered codebase
 *     (a daemon DSH already knows about, e.g. bilibili-tv, started by hand
 *     or by a previous sweep but never registered),
 *  3. DSH-discovered local workspaces with neither of the above.
 *
 * Local work is processed strictly sequentially (`for ... of` with `await`),
 * so projects don't all storm the local port allocator concurrently at boot.
 * Remote entries are healed sequentially too: tunnel first, then a
 * `/v1/status` probe through the forward, then `startRemoteDaemon` when the
 * remote daemon itself is down.
 *
 * Unregistered candidates (2)/(3) are started through
 * {@link startUnregisteredLocalDaemon}, which never writes
 * `vectr-codebases.json`: persisting a synthetic entry would silently
 * register a workspace the user never registered. The daemon records itself
 * in `instances.json` on start, so the next scan sees it. Cooldown, the
 * serial `withLocalDaemonLock`, and remote-tunnel handling are unchanged.
 */
export declare function startupHeal(deps: CodebaseDeps, codebasesPath: string, instancesPath: string, ctx: Context, config: Required<Config>, opts?: {
    discover?: () => DiscoveredWorkspace[];
}): Promise<void>;
/**
 * Turn a mode harvest into log output (boot path: {@link apply}). Split out of
 * the boot sequence so the diagnostics — the part an operator actually needs
 * when a remembered mode and the live registry disagree — are testable without
 * booting the plugin, and so a store that could not be written is never
 * indistinguishable from a store that had nothing to write.
 * @param logger - host logger (production: `ctx.logger`).
 * @param modesPath - the store path, named in every message so a warn is actionable.
 * @param harvest - the {@link ModeHarvestResult} from {@link harvestFromInstances}.
 */
export declare function reportModeHarvest(logger: {
    info: (message: string) => void;
    warn: (message: string) => void;
}, modesPath: string, harvest: ModeHarvestResult): void;
/**
 * The vectr-client plugin entry: seed already-live agents, watch
 * `agent/created` / `agent/disposed`, and close every connection on teardown.
 * @param ctx - plugin context whose fiber owns the listeners and handles.
 * @param config - resolved plugin configuration.
 */
export declare function apply(ctx: Context, config?: Config): void;
/**
 * Register the workspace-console HTTP routes on the injected webServer:
 *
 * - `GET /api/vectr/workspaces` → {@link scanWorkspaces} result (JSON array of
 *   {@link WorkspaceView}).
 * - `POST /api/vectr/trigger-index` body `{ "port": number }` (or
 *   `{ "workspace": string }`) → resolve the single matching registry entry and
 *   call {@link triggerIndex}; returns the {@link TriggerResult}.
 * - `POST /api/vectr/daemons/start-all` / `POST /api/vectr/daemons/start` body
 *   `{ "workspace": string }` → start the dead daemons of every registered
 *   workspace / the daemon of one workspace ({@link startDaemonForWorkspace}).
 *
 * Both handlers are Cordis effects (the disposer from `webServer.register`),
 * so they vanish with the plugin fiber. A registry read failure on either
 * route answers 500 with the diagnostic rather than crashing the request.
 *
 * @param ctx - plugin context carrying the webServer service.
 * @param instancesPath - absolute path of `instances.json`.
 * @param config - resolved plugin configuration (supplies `daemonHttpTimeoutMs`).
 */
/** Outcome of one workspace inside a {@link StartAllResponse}. */
export interface StartAllEntryResult {
    /** Absolute workspace path as recorded in `instances.json`. */
    workspace: string;
    /** Daemon port, or `null` when no port could be established. */
    port: number | null;
    /** `started` = spawned and re-probed live; `already-running` = no spawn; `failed`. */
    status: 'started' | 'already-running' | 'failed';
    /** Real failure text; present only when `status === 'failed'`. */
    error?: string;
}
/** Response body of `POST /api/vectr/daemons/start-all`. */
export interface StartAllResponse {
    /** `true` only when no entry failed. */
    ok: boolean;
    started: number;
    alreadyRunning: number;
    failed: number;
    results: StartAllEntryResult[];
}
/**
 * Injected seams for {@link startAllDaemons}. Production wires the real registry
 * reader, probe layer and CLI runner in {@link buildStartAllDeps}; tests inject
 * fakes so the handler runs unmodified with no socket and no child process.
 */
export interface StartAllDeps {
    /** Registry reader (production: {@link readInstancesFile}). */
    readInstances: () => InstancesFile | undefined;
    /** Bounded liveness probe (production: {@link diagnoseDaemon}). */
    probe: (entry: InstanceEntry) => Promise<AliveDiagnosis>;
    /** Daemon spawn (production: {@link VectrCliRunner.start}). */
    start: (options: VectrStartOptions) => Promise<StartResult>;
    /**
     * DSH's own workspace list (production: {@link discoverWorkspaceRoots} over
     * {@link DEFAULT_DSH_WORKSPACE_FILE}). The sweep unions it with the registry
     * so a workspace whose daemon was never started is still started here.
     */
    discover: () => DiscoveredWorkspace[];
    /** Optional warn sink for a non-fatal event (a throwing `discover`); absent in tests. */
    warn?: (message: string) => void;
    /**
     * Mode remembered by the plugin for a workspace path (production: the mode
     * store, src/modes.ts). Absent in tests and for direct use: without it the
     * sweep reads the mode off the registry exactly as before.
     */
    modeLookup?: (workspace: string) => PersistedMode | undefined;
    /**
     * Persist the mode an explicit request chose for a workspace the sweep just
     * started, so the choice survives the next prune + restart. Optional: absent
     * in tests unless the spec is about mode persistence.
     */
    recordMode?: (workspace: string, mode: PersistedMode) => void;
    /**
     * Registered codebases (`vectr-codebases.json`, production:
     * {@link loadCodebases}). The sweep unions local entries with no
     * `instances.json` record, so a registered workspace whose daemon record
     * was pruned is still started. Absent (tests that do not exercise the
     * registered union): no registered-only candidates.
     */
    readCodebases?: () => CodebaseEntry[];
    /** Codebase metadata file; when set, registered entries are read with
     *  {@link loadCodebases} and updated with {@link updateCodebaseEntry}. */
    codebasesPath?: string;
    /** Write the full registered-codebases list (alternative to `codebasesPath`). */
    writeCodebases?: (entries: CodebaseEntry[]) => void;
}
/**
 * Start the vectr daemon for every known workspace — registry entries, local
 * `vectr-codebases.json` entries with no registry record, plus
 * `deps.discover()` entries with neither — strictly one at a time
 * (deterministic order: registry by port ascending then workspace path, then
 * registered-only by path, then discovered-only by path ascending —
 * `instances.json` is keyed by sha256 hash, so its own key order carries no
 * meaning). Registered-only starts update the codebase metadata to the real
 * outcome. Sequential by construction:
 * concurrent `vectr start` runs race on free-port discovery and on the
 * lock-guarded `instances.json` write.
 *
 * A workspace whose daemon already answers the probe is reported
 * `already-running` and is NOT spawned again (a second daemon would fight the
 * first over the same registry port). A spawn is followed by exactly ONE
 * bounded re-probe of the (possibly rewritten) registry record; an endpoint
 * that never answers is reported `failed`, never `started`. A discovered-only
 * workspace whose directory is gone is `failed` (`no such workspace
 * directory:`), never skipped — a known workspace must not read as "nothing to
 * do".
 *
 * A per-workspace failure is recorded in `results[].error`, counted in `failed`,
 * and forces `ok:false` — the sweep never reports success over a failed spawn.
 * A throwing `deps.discover()` is the one exception: it degrades to an empty
 * discovery list (reported through `deps.warn`) and the registry sweep carries
 * on.
 *
 * @param deps - registry/probe/spawn/discovery seams (see {@link StartAllDeps}).
 * @param body - parsed JSON request body; `{ memoryOnly?: boolean }` is honored.
 * @returns the aggregated {@link StartAllResponse}.
 */
export declare function startAllDaemons(deps: StartAllDeps, body: unknown): Promise<StartAllResponse>;
/** Response body of `POST /api/vectr/daemons/start`. */
export interface StartOneResponse {
    ok: boolean;
    /** Registry port of the workspace's daemon; present on success and on a 409 "already running". */
    port?: number;
    pid?: number;
    /** Real failure text; present only when `ok` is false. */
    error?: string;
}
/**
 * Start the vectr daemon of a single workspace (`POST /api/vectr/daemons/start`
 * body `{ workspace }`).
 *
 * Shares the spawn/probe path with {@link startAllDaemons} — same injected
 * {@link StartAllDeps}, no second spawner — and returns HTTP-shaped outcomes so
 * the route stays a thin shell:
 *
 * - `400` — no usable `workspace` in the body, a relative path, or a directory
 *   that does not exist (an unknown workspace is a client error).
 * - `409` — a registry record for the workspace is already alive: no spawn, no
 *   port churn, the body carries the live port.
 * - `200` — spawned and re-probed; `{ ok: true, port, pid? }` from the refreshed
 *   registry record (a successful `vectr start` may pick a different free port).
 * - `500` — the spawn failed, no registry entry was recorded, or the daemon never
 *   answered the post-start probe.
 */
export declare function startDaemonForWorkspace(deps: StartAllDeps, body: unknown): Promise<{
    status: number;
    body: StartOneResponse;
}>;
/**
 * Build the production {@link StartAllDeps}: the shared registry reader, the
 * shared probe layer with the plugin's configured budgets, and the same
 * {@link VectrCliRunner} the session service uses (one CLI path, one timeout).
 *
 * @param ctx - plugin context (registry read diagnostics).
 * @param instancesPath - absolute path of `instances.json`.
 * @param config - resolved plugin configuration (timeouts + CLI path).
 * @returns the assembled {@link StartAllDeps}.
 */
export declare function buildStartAllDeps(ctx: Context, instancesPath: string, config: Required<Config>): StartAllDeps;
export declare function registerManagementRoutes(ctx: Context, instancesPath: string, config: Required<Config>, startAllDeps?: StartAllDeps, 
/**
 * Workspace discovery source for the console table and the start-all sweep
 * (production: DSH's own registry). Injected so tests drive a temp fixture and
 * never read `$HOME`.
 */
discover?: () => DiscoveredWorkspace[]): void;
/**
 * Build the runtime dependencies for the codebase manager from the host
 * environment. `spawnRunner` wraps `node:child_process spawn`; `sshRunner`
 * wraps `spawn('ssh', args)` and, for password-auth codebases, injects the
 * password via `sshpass` (`-o PreferredAuthentications=password`); `credStore` prefers the host `credentials`
 * service (when present) and otherwise falls back to a file-backed store.
 *
 * When the host `credentials` service exists, its async `set`/`unset` are
 * adapted to the sync-friendly {@link CredentialStore} shape by awaiting; `get`
 * resolves via `resolve(ref)`. Ref names follow `VECTR_SSH_<SLUG>`.
 *
 * @param ctx - plugin context (for `credentials` lookup + logger).
 * @param secretsPath - fallback secret file path.
 * @param modesPath - plugin mode store path; when given, every start path in
 *   `codebases.ts` (startup heal, local-daemon restart, codebase create) emits
 *   the mode the user chose. Omitted -> no `modeLookup` -> no mode flag, i.e.
 *   the pre-L2 behaviour, which is what the existing specs assert.
 * @returns the assembled {@link CodebaseDeps}-compatible runners + store.
 */
export declare function buildCodebaseDeps(ctx: Context, secretsPath: string, modesPath?: string, options?: {
    /** Per-spawn timeout (default `DEFAULT_CLI_TIMEOUT_MS`); on expiry SIGTERM, then SIGKILL after `spawnKillGraceMs`. */
    spawnTimeoutMs?: number;
    /** Grace between SIGTERM and SIGKILL on timeout/kill (default 2000ms). */
    spawnKillGraceMs?: number;
    /** Post-start probe wired into `CodebaseDeps.postStartProbe`. */
    postStartProbe?: DaemonAliveProbe;
    /** Post-start readiness probe wired into `CodebaseDeps.postStartReadinessProbe`. */
    postStartReadinessProbe?: DaemonReadinessProbe;
    /** `instances.json` path for the pre-spawn reuse check (`CodebaseDeps.readInstances`). */
    instancesPath?: string;
}): {
    spawnRunner: SpawnRunner;
    sshRunner: SshRunner;
    credStore: CredentialStore;
    warn: (message: string) => void;
    modeLookup?: (dir: string) => PersistedMode | undefined;
    postStartProbe?: DaemonAliveProbe;
    postStartReadinessProbe?: DaemonReadinessProbe;
    readInstances?: () => InstancesFile | undefined;
};
/**
 * Extract the codebase slug from a request pathname. Strips the codebase route
 * prefix and keeps only the first path segment, so `/api/vectr/codebases/demo`
 * and `/api/vectr/codebases/demo/test` both yield `demo` — the `/test` suffix is
 * an action, not part of the slug. This was the root cause of
 * `POST /api/vectr/codebases/:slug/test` returning 404: the slug was derived as
 * `demo/test` and never matched a persisted entry (改动3).
 * @param pathname - request pathname (e.g. `/api/vectr/codebases/demo/test`).
 * @returns the bare slug, or `''` when the pathname carries no slug segment.
 */
export declare function slugFromPathname(pathname: string): string;
/**
 * Register the feature-B codebase management HTTP routes:
 *
 * - `GET  /api/vectr/codebases` → list persisted entries (no secrets).
 * - `POST /api/vectr/codebases` body {@link CodebaseSpec} → create (password
 *   only forwarded to the store; never echoed in the response).
 * - `DELETE /api/vectr/codebases/:slug` → delete.
 * - `POST /api/vectr/codebases/:slug/test` → liveness probe.
 *
 * The routes are Cordis effects so they vanish with the plugin fiber. A host
 * without `webServer` skips them (logged once).
 *
 * @param ctx - plugin context carrying `webServer` + `credentials`.
 * @param codebasesPath - absolute path of the codebase metadata file.
 * @param secretsPath - fallback secret file path.
 * @param instancesPath - instances JSON file path.
 * @param config - optional configuration override (e.g. daemonHttpTimeoutMs).
 */
export declare function registerCodebaseRoutes(ctx: Context, codebasesPath: string, secretsPath: string, instancesPath?: string, config?: {
    daemonHttpTimeoutMs?: number;
    daemonTcpTimeoutMs?: number;
    modesPath?: string;
    /** Per-spawn timeout for `vectr start` (default `DEFAULT_CLI_TIMEOUT_MS`). */
    cliTimeoutMs?: number;
}): void;
//# sourceMappingURL=index.d.ts.map
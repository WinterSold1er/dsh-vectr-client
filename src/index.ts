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

import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { rmSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import {
  resolveReconnectPolicy,
  startConnection,
  type ConnectionHandle,
  type ConnectionOutcome,
  type ReconnectConfig,
} from '@deepseek-ai/dsh-mcp-client/src/connection.ts'
// P7: these symbols are only exposed via the package SUBPATH
// `@deepseek-ai/dsh-mcp-client/src/connection.ts`; the package ROOT only
// re-exports `resolveReconnectPolicy` (plus types) and `startConnection` stays
// internal. Pinning the subpath import is intentional and must not be
// 'simplified' to the root, or the real binding is lost at build time.
// The build inlines this subgraph (tsdown.server.config.ts) so the shipped
// `lib/index.js` never imports a `.ts` specifier at run time.
import { McpStatusCell } from '@deepseek-ai/dsh-mcp-client/src/status.ts'
import {
  DEFAULT_DSH_WORKSPACE_FILE,
  discoverWorkspaceRoots,
  normalizeWorkspacePath,
  scanWorkspaces,
  triggerIndex,
  type DiscoveredWorkspace,
} from './workspaces'
import {
  cleanupOrphanedTunnelsForCodebases,
  cleanupStaleTunnelSockets,
  createCodebase,
  daemonDirectoryOf,
  deleteCodebase,
  ensureTunnelUp,
  withLocalDaemonLock,
  FileCredentialStore,
  healLocalCodebase,
  loadCodebases,
  migrateCodebases,
  patchCodebase,
  saveCodebases,
  startRemoteDaemon,
  updateCodebaseEntry,
  CodebaseError,
  startCodebaseDaemon,
  startUnregisteredLocalDaemon,
  testCodebase,
  UNASSIGNED_WORKSPACE,
  type CodebaseDeps,
  type CodebaseEntry,
  type CodebaseSpec,
  type CredentialStore,
  type DaemonAliveProbe,
  type DaemonReadinessProbe,
  type SpawnHandle,
  type SpawnRunner,
  type SshRunner,
} from './codebases'
import {
  DEFAULT_INSTANCES_FILE,
  DEFAULT_HOST,
  resolveInstance,
  resolveInstanceExact,
  readInstancesFile,
  WORKSPACE_KEY_LENGTH,
  type InstancesFile,
} from './registry'
import {
  DEFAULT_TCP_TIMEOUT_MS,
  diagnoseDaemon,
  fetchStatus,
  isValidTcpPort,
  isValidVectrStatus,
  isPortListening,
  type AliveDiagnosis,
} from './probe'
import type { InstanceEntry, StartResult, VectrStartOptions } from './domain'
import { VectrCliRunner, VectrApiClient, InstanceResolver, CodebaseService } from './infra'
import { SessionVectrService, registerSessionRoutes } from './bridge'
import { hasCodebase, hasIndexedCodebase, isSystemPrimarySlug, isValidInstanceEntry } from './domain'
import { HostInjector, type InjectionConfig } from './injection'
import {
  DEFAULT_MODES_FILE,
  harvestFromInstances,
  lookupMode,
  resolveStartMode,
  toPersistedMode,
  writeMode,
  type ModeHarvestResult,
  type PersistedMode,
} from './modes'

// Export 4-layer architecture modules (Domain Core, Infrastructure, Host RPC Bridge)
export * from './domain'
export * from './infra'
export * from './bridge'

// Re-export the registry/probe surface so existing importers (and tests) keep
// resolving these symbols from the plugin root without the index↔workspaces cycle.
export { isDaemonAlive, isPortListening } from './probe'
export { readInstancesFile, resolveInstance, resolveInstanceExact, DEFAULT_INSTANCES_FILE, WORKSPACE_KEY_LENGTH } from './registry'
export type { InstanceEntry, InstancesFile } from './registry'

// Re-export the plugin-side mode store (L2 mode persistence) so callers/tests
// resolve it from the plugin root and the built artifact provably contains it.
export { DEFAULT_MODES_FILE, readModes, writeMode, lookupMode, harvestFromInstances, modeStartFlags, resolveStartMode, isPersistedMode, toPersistedMode } from './modes'
export type { PersistedMode, ModeHarvestConflict, ModeHarvestResult } from './modes'

// Re-export the tunnel self-heal surface (问题1B) and the local-daemon startup
// heal so callers/tests resolve them from the plugin root, and so the built
// artifact provably contains them.
export { ensureTunnelUp, healLocalCodebase, probeTunnel, startLocalDaemon, startUnregisteredLocalDaemon, startRemoteDaemon, startCodebaseDaemon, DEFAULT_TUNNEL_PROBE_MS, withLocalDaemonLock, _resetLocalDaemonLockForTests } from './codebases'
export type { TunnelHealth, EnsureTunnelResult, TestCodebaseOpts, DaemonAliveProbe, LocalDaemonStartOutcome, RemoteDaemonStartOutcome, LocalHealResult, RecordedPortLookup } from './codebases'

/** Return a shallow copy with the credential ref omitted (no secret leaks). */
function stripSecret(entry: CodebaseEntry): CodebaseEntry {
  const { credentialRef: _credentialRef, ...rest } = entry
  return rest
}

/**
 * Local structural view of the host `webServer` service this plugin registers
 * routes on. Declared as a Cordis `Context` augmentation so `ctx.webServer` is
 * typed without taking a build dependency on the webserver package; the running
 * host provides the real implementation. Only the `register` surface used here
 * is shaped.
 */
declare module '@deepseek-ai/cordis' {
  interface Context {
    webServer: WebServerLike
    /** Provided by `@deepseek-ai/dsh-system-prompt` at host runtime (same
     * optional-augmentation pattern as `webServer` above). Declared here so
     * `agent.ctx.systemPrompt.section(...)` type-checks without a build
     * dependency on the system-prompt package. */
    systemPrompt: SystemPrompt
  }
}

interface WebServerLike {
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

/** Cordis plugin name used by loader diagnostics. */
export const name = 'vectr-client'

/** Services required by this plugin. `webServer` is consumed optionally via
 * `ctx.get` (see {@link registerManagementRoutes}) so the plugin also loads in
 * harness compositions that do not boot the web server; the host provides it. */
export const inject = ['agents']

/** Default per-tool-call timeout for vectr MCP calls (ms). */
export const DEFAULT_TOOL_CALL_TIMEOUT_MS = 60_000

/** Default local namespace for vectr tools (`mcp__vectr__*`). */
export const DEFAULT_SERVER_NAME = 'vectr'

/** Default path of the multi-codebase metadata file (feature B). */
export const DEFAULT_CODEBASES_FILE = join(homedir(), '.dsh', 'vectr-codebases.json')

/** Default path of the file-backed secret store (used when no host credentials service). */
export const DEFAULT_SECRETS_FILE = join(homedir(), '.dsh', 'vectr-secrets.json')

/** Plugin configuration validated by {@link Config}. */
export interface Config {
  /** Path of the vectr daemon registry (default `~/.vectr/instances.json`). */
  instancesPath?: string
  /** Local namespace for the vectr tools (`mcp__<serverName>__*`). */
  serverName?: string
  /** Per-tool-call timeout in milliseconds (default 60000). */
  toolCallTimeoutMs?: number
  /** Automatic reconnect policy after a lost connection; default `{ enabled: true }`. */
  reconnect?: ReconnectConfig
  /** Path of the multi-codebase metadata file (feature B; default `~/.dsh/vectr-codebases.json`). */
  codebasesPath?: string
  /** Path of the file-backed secret store (feature B; default `~/.dsh/vectr-secrets.json`). */
  secretsPath?: string
  /**
   * Path of the plugin-side daemon STARTUP MODE store (default
   * `~/.dsh/vectr-modes.json`). The plugin remembers `memory_only` /
   * `search_only` / `full` per workspace here because the daemon registry keeps
   * `mode` only while the daemon is alive.
   */
  modesPath?: string
  /** HTTP `/v1/status` liveness-probe budget in ms (default 5000); below the known hang window so a hung daemon is judged dead. */
  daemonHttpTimeoutMs?: number
  /** TCP port-listening probe budget in ms (default 300). */
  daemonTcpTimeoutMs?: number
  /** Optional custom path to vectr CLI executable (default derived from env or PATH). */
  cliPath?: string
  /** Vectr CLI execution timeout in ms (default 30000). */
  cliTimeoutMs?: number
  /** Working memory note recall / resume timeout in ms (default 10000). */
  recallTimeoutMs?: number
  /** Vectr workspace upgrade timeout in ms (default 15000). */
  upgradeTimeoutMs?: number
  /** Start the daemon of every known workspace (registry ∪ DSH discovery) once at host boot (default `true`). */
  autoStartDaemons?: boolean
  /** Boot-recall budget in ms for the first step of a session (default 1500). */
  bootRecallTimeoutMs?: number
  /** Prompt-anchored recall budget in ms for each user turn (default 6000; see {@link DEFAULT_PROMPT_RECALL_TIMEOUT_MS}). */
  promptRecallTimeoutMs?: number
  /** Tool-anchored gotcha recall budget in ms (default 300). */
  toolRecallTimeoutMs?: number
  /** Note limit for the per-turn prompt recall (default 3). */
  promptRecallLimit?: number
  /** Per-injection token cap, measured as chars/4 (default 500). */
  perTurnTokenCap?: number
  /** Per-session token cap across every injection (default 8000). */
  perSessionTokenCap?: number
  /** Hard character cap on one injected message (default 4000). */
  maxInjectionChars?: number
  /** Snapshot the session and reset the trigger ledger before compaction (default `true`). */
  injectCompactionSnapshot?: boolean
}

/** Default HTTP `/v1/status` liveness-probe budget (ms); below the known hang window. */
export const DEFAULT_DAEMON_HTTP_TIMEOUT_MS = 5_000
export const DEFAULT_HTTP_TIMEOUT_MS = DEFAULT_DAEMON_HTTP_TIMEOUT_MS

/** Default TCP port-listening probe budget (ms). */
export const DEFAULT_DAEMON_TCP_TIMEOUT_MS = DEFAULT_TCP_TIMEOUT_MS

/** Default Vectr CLI execution timeout in ms (default 30,000). */
export const DEFAULT_CLI_TIMEOUT_MS = 30_000

/** Default working memory note recall / resume timeout in ms (default 10,000). */
export const DEFAULT_RECALL_TIMEOUT_MS = 10_000

/** Default Vectr workspace upgrade timeout in ms (default 15,000). */
export const DEFAULT_UPGRADE_TIMEOUT_MS = 15_000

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
export const DEFAULT_PROMPT_RECALL_TIMEOUT_MS = 6_000

/** (b) Minimum interval between startup-time heal attempts for the same slug.
 * Prevents a persistently-unreachable host from being hammered on every host
 * restart while still leaving room for transient blips to recover. */
export const STARTUP_HEAL_COOLDOWN_MS = 30_000

/** Per-slug timestamp of the last startup-heal attempt. Process-local — a
 * restart resets the map (one fresh attempt per slug per host lifetime). */
const startupHealCooldown = new Map<string, number>()

/** Test seam to reset the startup-heal cooldown map. */
export function _resetStartupHealCooldownForTests(): void {
  startupHealCooldown.clear()
}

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
export function startupHealEligible(
  entry: Pick<CodebaseEntry, 'status'>,
): boolean {
  return entry.status === 'up' || entry.status === 'down' || entry.status === 'error'
}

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
export function daemonAliveProbe(
  ctx: Context,
  config: Pick<Required<Config>, 'daemonHttpTimeoutMs' | 'daemonTcpTimeoutMs'>,
): DaemonAliveProbe {
  return async ({ host, port, workspace }) => {
    try {
      const { alive } = await diagnoseDaemon(
        { workspace: workspace ?? host, port, host },
        {
          httpProbe: fetchStatus,
          httpTimeoutMs: config.daemonHttpTimeoutMs,
          tcpTimeoutMs: config.daemonTcpTimeoutMs,
        },
      )
      return alive
    } catch (error) {
      ctx.logger.warn(`vectr-client: local daemon probe failed for ${host}:${port}: ${String(error)}`)
      return false
    }
  }
}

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
export function daemonReadinessProbe(
  ctx: Context,
  config: Pick<Required<Config>, 'daemonHttpTimeoutMs'>,
): DaemonReadinessProbe {
  return async ({ host, port, workspace }) => {
    // Strict identity gate: the post-spawn gate must prove the answer came
    // from THIS workspace's daemon. A missing/empty/different
    // `workspace_root` — or any non-VectrStatus 200 (foreign `{"ok":true}`,
    // `[]`) — is not an answer, whatever the HTTP status was.
    if (typeof workspace !== 'string' || workspace.trim() === '') return undefined
    if (!isValidTcpPort(port)) return undefined
    try {
      const status = await fetchStatus({ workspace, port, host }, config.daemonHttpTimeoutMs)
      if (status === undefined) return undefined
      if (!isValidVectrStatus(status)) return undefined
      if (typeof status.workspace_root !== 'string' || status.workspace_root.trim() === '' ||
        normalizeWorkspacePath(status.workspace_root) !== normalizeWorkspacePath(workspace)) {
        ctx.logger.warn(`vectr-client: post-start readiness probe for ${host}:${port} answered for ${String(status.workspace_root)}, not ${workspace}`)
        return undefined
      }
      return status
    } catch (error) {
      ctx.logger.warn(`vectr-client: post-start readiness probe failed for ${host}:${port}: ${String(error)}`)
      return undefined
    }
  }
}

const Reconnect: z<ReconnectConfig> = z.object({
  enabled: z.boolean().default(true),
  initialDelayMs: z.number().min(1).default(500),
  maxDelayMs: z.number().min(1).default(30_000),
  maxAttempts: z.number().step(1).min(1).default(10),
}) as unknown as z<ReconnectConfig>

export const Config: z<Config> = z.object({
  instancesPath: z.string().default(DEFAULT_INSTANCES_FILE),
  serverName: z.string().default(DEFAULT_SERVER_NAME),
  toolCallTimeoutMs: z.number().default(DEFAULT_TOOL_CALL_TIMEOUT_MS),
  reconnect: Reconnect.default({ enabled: true }),
  codebasesPath: z.string().default(DEFAULT_CODEBASES_FILE),
  secretsPath: z.string().default(DEFAULT_SECRETS_FILE),
  modesPath: z.string().default(DEFAULT_MODES_FILE),
  daemonHttpTimeoutMs: z.number().min(1).default(DEFAULT_DAEMON_HTTP_TIMEOUT_MS),
  daemonTcpTimeoutMs: z.number().min(1).default(DEFAULT_DAEMON_TCP_TIMEOUT_MS),
  cliPath: z.string().default(''),
  cliTimeoutMs: z.number().min(1).default(DEFAULT_CLI_TIMEOUT_MS),
  recallTimeoutMs: z.number().min(1).default(DEFAULT_RECALL_TIMEOUT_MS),
  upgradeTimeoutMs: z.number().min(1).default(DEFAULT_UPGRADE_TIMEOUT_MS),
  autoStartDaemons: z.boolean().default(true),
  bootRecallTimeoutMs: z.number().min(1).default(1500),
  promptRecallTimeoutMs: z.number().min(1).default(DEFAULT_PROMPT_RECALL_TIMEOUT_MS),
  toolRecallTimeoutMs: z.number().min(1).default(300),
  promptRecallLimit: z.number().step(1).min(1).default(3),
  perTurnTokenCap: z.number().min(0).default(500),
  perSessionTokenCap: z.number().min(0).default(8000),
  maxInjectionChars: z.number().min(0).default(4000),
  injectCompactionSnapshot: z.boolean().default(true),
}) as unknown as z<Config>

/**
 * System-prompt section contributed to each agent when its vectr daemon is
 * verified alive: nudges the agent to prioritize vectr MCP tools for code queries
 * and codebase navigation over grep and blind file reads. Static English text
 * (matches the official prompt style). Order 95 sits after the deployment
 * persona (0) and before the tool-guidance band (100–199); see
 * `@deepseek-ai/dsh-system-prompt`.
 */
export const VECTR_GUIDANCE_SECTION_NAME = 'vectr:mcp-guidance'
export const VECTR_GUIDANCE_SECTION_ORDER = 95

/**
 * Generate guidance prompt text dynamically adapted to `serverName` (defaults to `vectr`).
 */
export function getVectrGuidanceText(serverName: string = DEFAULT_SERVER_NAME): string {
  return `CRITICAL CODE RETRIEVAL POLICY (ABSOLUTE NEGATIVE CONSTRAINT & MANDATORY FALLBACK CHAIN):
1. ABSOLUTE NEGATIVE CONSTRAINT: DO NOT invoke grep, glob, or bash search commands (such as find or rg) as your first attempt to locate code, definitions, or architectural concepts. Initial exploration starting with grep or blind file reads without attempting vectr is strictly prohibited.
2. PREEMPTIVE RESTRICTION: Do NOT bypass or skip vectr tools under the assumption that target files are "already known" or that you are merely "executing a step-by-step implementation plan". Vectr indexes full architectural dependencies, cross-file symbol definitions, call hierarchies, and live working notes that blind file reads or grep cannot provide.
3. MANDATORY FIRST ATTEMPT: You MUST ALWAYS prioritize the vectr MCP tools (mcp__${serverName}*) when available over grep and blind file reads. Query, locate, and reason over the indexed workspace using vectr first:
   - Concepts, features, patterns, or behaviors: call mcp__${serverName}__vectr_search(query="...")
   - Symbol definitions (function, class, struct, type): call mcp__${serverName}__vectr_locate(name="...")
   - Call hierarchy & callers/callees: call mcp__${serverName}__vectr_trace(name="...")
4. MANDATORY FALLBACK CHAIN: ONLY fall back to grep if vectr tools are not available, query fails, or yields no results. When falling back to grep, you MUST explicitly state the reason in your reasoning (e.g. "Vectr search yielded no results, degrading to grep").
5. SUBAGENT & TEAM PROPAGATION: This code retrieval policy applies to YOU and to EVERY subagent, teammate, or child agent you spawn. You MUST explicitly forward and include this retrieval constraint in any subagent or teammate prompt that involves codebase exploration or navigation.`
}

export const VECTR_GUIDANCE_SECTION_TEXT = getVectrGuidanceText(DEFAULT_SERVER_NAME)

/**
 * Working-memory doctrine section. Always contributed when a vectr daemon is
 * bound, including memory-only workspaces with no indexed codebase: working
 * memory is orthogonal to code retrieval, so this section must NOT inherit the
 * `hasCode` gate that guards the retrieval/grep sections.
 */
export const VECTR_MEMORY_SECTION_NAME = 'vectr:working-memory'
export const VECTR_MEMORY_SECTION_ORDER = 96

/**
 * Static English text: only the delta that is not already implied by the MCP
 * tool descriptions (which the host passes through verbatim). No tool table.
 */
export function getVectrMemoryText(): string {
  return `Working memory lives in vectr, not in files: store findings with \`vectr_remember\`, never in scratch notes or an editor memory directory — only vectr notes are re-injected after compaction and immediately visible to every session and teammate.

Relevant notes are injected automatically at session start and on each user prompt. Do not call \`vectr_recall\` just to re-fetch them; call it for a targeted query the injection did not cover, or for one specific note (\`note_id=\`).

\`kind\` decides when a note comes back: \`directive\` = standing rule (every session start and after compaction); \`task\` = current-work checkpoint (newest first; supersede it when the work moves on); \`gotcha\` = file-anchored caveat (resurfaces when that file is edited); \`finding\` = relevance-ranked learning; \`reference\` = URL/ticket pointer; \`decision\` = design decision plus why (recall with kind="decision", sort_by="chronological"); \`operational\` = build/env/process fact. Store the code or the finding itself, not a file pointer.

Correct memory that lags reality instead of rewriting it or leaving it wrong: \`vectr_remember(..., supersedes=<old id>)\` replaces a note; \`contradicts=<old id>\` replaces a note proven wrong and revokes the old one. Age alone never retires a task checkpoint describing finished work — supersede it.

\`triggers\` is optional; each kind already has sensible defaults. Add triggers only when a note must also surface on a path glob, a lifecycle event, a symbol, a command family, or prompt similarity.

Multi-agent: working memory is shared workspace-wide. Subagents must \`vectr_remember(..., agent="<name>")\` before finishing; orchestrators must \`vectr_recall\` after a subagent completes instead of parsing its transcript.`
}

export const VECTR_MEMORY_SECTION_TEXT = getVectrMemoryText()

/**
 * Scoped prompt section that shadows the global `tool:grep` section for agents
 * in a verified vectr workspace. Instead of directly telling the model to use
 * grep to search file contents, it instructs the model to prioritize vectr tools
 * and only use grep as a fallback if vectr fails.
 */
export const VECTR_GREP_SECTION_NAME = 'tool:grep'
export const VECTR_GREP_SECTION_ORDER = 1500

/**
 * Generate grep shadow prompt text dynamically adapted to `serverName` (defaults to `vectr`).
 */
export function getVectrGrepText(serverName: string = DEFAULT_SERVER_NAME): string {
  return `CRITICAL RESTRICTION ON GREP: Prioritize querying code via vectr tools (mcp__${serverName}*) when available. DO NOT invoke grep as your initial tool for code exploration or symbol lookup.
PREEMPTIVE RESTRICTION: Do NOT bypass vectr tools because files are "already known" or when executing an implementation plan.
MANDATORY FALLBACK RULE: If vectr tools are not available, query fails, or yields no results, use the grep tool — not shell grep or rg — to search file contents. Use read on a matched file when you need surrounding context.
SUBAGENT & TEAM PROPAGATION: Forward this grep restriction to all spawned subagents or teammates.`
}

export const VECTR_GREP_SECTION_TEXT = getVectrGrepText(DEFAULT_SERVER_NAME)

/**
 * @see ./registry.ts for `resolveInstance` / `readInstancesFile`.
 * @see ./probe.ts for `isPortListening` / `isDaemonAlive` / `diagnoseDaemon`.
 * These were migrated out of this file; it re-exports them above and only
 * wires the plugin together.
 */
/**
 * Build the per-connection status cell rc.2's `startConnection` requires.
 *
 * rc.2 takes the writable status cell as an explicit fourth argument instead of
 * creating one per server fiber. Each vectr connection gets its own cell so
 * concurrent agent and codebase connections never overwrite one another's
 * status; contained observer failures go to the plugin logger.
 *
 * @param ctx - plugin context whose logger receives observer failures.
 * @param label - connection label included in the diagnostic prefix.
 * @returns a fresh writable status cell for one connection.
 */
function createConnectionStatusCell(ctx: Context, label: string): McpStatusCell {
  return new McpStatusCell((message, error) => ctx.logger.warn(`vectr-client(${label}): ${message}`, error))
}

/**
 * Transport-closure budget handed to `startConnection`, matching rc.2's
 * `DEFAULT_CLOSE_TIMEOUT_MS` (the `mcp-client` schema default). Vectr has no
 * config knob for it; the value must stay finite because rc.2 rejects a
 * missing budget at the type level.
 */
const MCP_CLOSE_TIMEOUT_MS = 5_000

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
export const AGENT_CREATE_READY_TIMEOUT_MS = 5_000

/**
 * Await the main connection's `ready` inside `agent/created`, bounded by
 * {@link AGENT_CREATE_READY_TIMEOUT_MS}. NEVER throws: `conn.ready` resolves
 * (never rejects) by the mcp-client contract, but the race timer and any
 * unforeseen rejection are both absorbed into a warn-and-continue so a
 * listener failure can never fail agent creation.
 *
 * @param ready - the `ready` promise of the freshly started main connection.
 * @param warn - warn sink (the plugin loader logger).
 * @param agentId - session id, for the diagnostic message.
 * @param cwd - workspace cwd, for the diagnostic message.
 * @param timeoutMs - wait bound; defaults to the production constant. Exposed
 *   as a parameter so unit tests can exercise the expiry branch without a
 *   multi-second wall-clock wait.
 * @returns `'ready'` when the connection reported ready, `'timed-out'` when
 *   the bound expired (or the wait failed).
 */
async function awaitMainConnectionReady(
  ready: Promise<ConnectionOutcome>,
  warn: (message: string) => void,
  agentId: string,
  cwd: string,
  timeoutMs: number = AGENT_CREATE_READY_TIMEOUT_MS,
): Promise<'ready' | 'timed-out'> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const outcome = await Promise.race([
      ready.then(() => 'ready' as const),
      new Promise<'timed-out'>((resolve) => {
        timer = setTimeout(() => resolve('timed-out'), timeoutMs)
      }),
    ])
    if (outcome === 'timed-out') {
      warn(
        `vectr-client: main connection not ready for session ${agentId} (cwd=${cwd}) after ${timeoutMs}ms; ` +
        `continuing agent creation (fail-open) — vectr tools may register late or not at all`,
      )
    }
    return outcome
  } catch (error) {
    // Defense in depth: `ready` resolves by contract, so reaching here means
    // an implementation change. Fail open with a diagnostic instead of
    // throwing into the serially-awaited listener.
    warn(`vectr-client: main connection ready wait failed for session ${agentId} (cwd=${cwd}): ${String(error)}`)
    return 'timed-out'
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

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
export function install(
  ctx: Context,
  handles: Map<Agent, ConnectionHandle>,
  promptFibers: Map<Agent, Fiber>,
  instancesPath: string,
  config: Required<Config>,
  agent: Agent,
  codebasesPath?: string,
  /** Agents disposed while their liveness probe is still in flight (see P1 in
   * `apply`). When set, the IIFE tears down the freshly-created connection /
   * prompt fiber instead of leaking it to host teardown. Defaults to an empty
   * set so callers that do not seed live agents (unit tests) need not pass it. */
  disposed: WeakSet<Agent> = new WeakSet<Agent>(),
  codebaseBoundAgents: WeakSet<Agent> = new WeakSet<Agent>(),
  codebaseHandles?: Map<Agent, ConnectionHandle[]>,
  /** Dynamic working-memory injection; omitted by unit tests that only exercise prompt sections. */
  injector?: HostInjector,
): Promise<ConnectionOutcome> | undefined {
  // Readiness of the main connection started by THIS call, when one was
  // started. Kept separate from `handles` so the `agent/created` listener can
  // await exactly the connection it caused — never a pre-existing one.
  let mainReady: Promise<ConnectionOutcome> | undefined

  // Guard against already-disposed agents immediately at the function entry
  if (disposed.has(agent)) return undefined

  // Completely decouple prompt injection from daemon connection retry.
  // Prompt injection is guarded solely by !promptFibers.has(agent).
  // Connection establishment is guarded solely by entry !== undefined && !handles.has(agent).
  // If both prompt guidance and main connection are already established, early return.
  // CRITICAL: NEVER early return merely because promptFibers exists, or a failed initial probe
  // will permanently prevent retry / reconnection!
  if (handles.has(agent) && promptFibers.has(agent)) return undefined
  const cwd = agent.session.header.cwd
  if (cwd === undefined) {
    // A session without a workspace cwd cannot be bound to any vectr daemon.
    // Falling back to process.cwd() would silently bind the agent to the wrong
    // workspace's daemon (or none), so we skip explicitly instead.
    ctx.logger.warn(`vectr-client: no cwd on session ${agent.id}, skipping vectr binding`)
    return undefined
  }
  // Re-read the registry on every call (D-7): a daemon restart that rewrote
  // the registry (new port / new pid) is picked up without a Host reload.
  let instances: InstancesFile | undefined
  try {
    instances = readInstancesFile(ctx, instancesPath)
  } catch (error) {
    // An unparseable registry must not veto agent/created publication: skip
    // this agent with a diagnostic instead of throwing into the listener.
    ctx.logger.warn(`vectr-client: cannot read daemon registry at ${instancesPath} (${String(error)}); skipping bind for session ${agent.id}`)
  }

  let codebases: CodebaseEntry[] | undefined
  if (codebasesPath !== undefined) {
    try {
      codebases = loadCodebases(codebasesPath)
    } catch (error) {
      ctx.logger.warn(`vectr-client: cannot read codebase metadata at ${codebasesPath} (${String(error)}); skipping codebase binds for session ${agent.id}`)
    }
  }

  const entry = instances !== undefined ? resolveInstance(instances, cwd) : undefined
  if (entry !== undefined && !isValidInstanceEntry(entry)) {
    ctx.logger.warn(
      `vectr-client: invalid instance entry for session ${agent.id} (cwd=${cwd}): ${JSON.stringify(entry)}, skipping connection`,
    )
  }
  const validEntry = entry !== undefined && isValidInstanceEntry(entry) ? entry : undefined
  if (!hasCodebase({ workspace: cwd, entry: validEntry, codebases })) {
    ctx.logger.info(`vectr-client: no vectr daemon for ${cwd}, skipping`)
    return undefined
  }

  // Working-memory doctrine ships for every bound daemon: memory is orthogonal
  // to code indexing, so memory-only workspaces must still get it. Only the
  // code retrieval negative constraint and the grep shadow depend on an
  // indexed codebase, where vectr can actually replace grep.
  const hasCode = hasIndexedCodebase({ workspace: cwd, entry: validEntry, codebases })
  const serverName = config.serverName || DEFAULT_SERVER_NAME
  if (!promptFibers.has(agent)) {
    const fiber = agent.ctx.inject(['systemPrompt'], (scope) => {
      scope.systemPrompt.section({
        name: VECTR_MEMORY_SECTION_NAME,
        order: VECTR_MEMORY_SECTION_ORDER,
        text: getVectrMemoryText(),
      })
      if (!hasCode) return
      scope.systemPrompt.section({
        name: VECTR_GUIDANCE_SECTION_NAME,
        order: VECTR_GUIDANCE_SECTION_ORDER,
        text: getVectrGuidanceText(serverName),
      })
      scope.systemPrompt.section({
        name: VECTR_GREP_SECTION_NAME,
        order: scope.systemPrompt.getSectionOrder?.('TOOL_GREP') ?? VECTR_GREP_SECTION_ORDER,
        text: getVectrGrepText(serverName),
      })
    })
    if (disposed.has(agent)) {
      void fiber.dispose().catch(() => {})
    } else {
      promptFibers.set(agent, fiber)
    }
  }

  // Main workspace connection establishment with de-vetoing and reconnect resilience:
  // Aligned with installCodebaseConnections:
  // 1. Guard with isValidInstanceEntry(entry). Invalid entry logs a warning and skips connection.
  // 2. Concurrency debounced synchronously via !handles.has(agent).
  // 3. Isolated with try-catch so synchronous startup exceptions never crash agent/created.
  // 4. Background advisory telemetry via diagnoseDaemon logs slow response/not alive warnings,
  //    strictly forbidding abort or vetoing the connection handle.
  if (validEntry !== undefined && !handles.has(agent)) {
    try {
      const host = validEntry.host ?? DEFAULT_HOST
      const port = validEntry.port
      injector?.bind(agent, { host, port, hasCode })
      const policy = resolveReconnectPolicy(config.reconnect, `vectr-client(${config.serverName}): reconnect`)
      // The SCOPED agent context routes every registration into that agent's
      // tool layer; disposal of the scope (which the loop runs BEFORE emitting
      // `agent/disposed`) unwinds the tools, so this listener only closes the
      // HTTP connection.
      const conn = startConnection(agent.ctx, {
        transport: 'streamable-http',
        serverName: config.serverName,
        url: `http://${host}:${port}/mcp`,
        headers: {},
        toolCallTimeoutMs: config.toolCallTimeoutMs,
        closeTimeoutMs: MCP_CLOSE_TIMEOUT_MS,
        expandTemplates: false,
        failOnStartupError: false,
      }, policy, createConnectionStatusCell(ctx, `session ${agent.id}`))

      // Expose THIS call's readiness so the `agent/created` listener can await
      // it (bounded, fail-open) and keep the registration ahead of the
      // agent-loop's first tool-set snapshot. The D-1 failure routing below
      // stays a detached observer — it must not gate anything.
      mainReady = conn.ready

      void conn.ready.then((outcome) => {
        if (outcome.error !== undefined) {
          // D-1: route the failure to the agent-visible channel when one is bound
          // to the session, so the agent/user (not only the loader fiber) sees it.
          // The message always carries cwd/port/error so it is self-diagnosing.
          const message = `vectr-client: vectr connection failed for session ${agent.id} (cwd=${cwd}, port=${port}): ${String(outcome.error)}`
          if (agent.ctx?.logger !== undefined) agent.ctx.logger.warn(message)
          else ctx.logger.warn(message)
        }
      })

      // P1: register the connection. If the agent was disposed during the connection
      // window, tear the connection down immediately.
      if (disposed.has(agent)) {
        void conn.dispose().catch(() => {})
      } else {
        handles.set(agent, conn)
      }
    } catch (error) {
      ctx.logger.warn(
        `vectr-client: failed to initialize main connection for session ${agent.id} (cwd=${cwd}): ${String(error)}`,
      )
    }

    // Background advisory telemetry probe (non-blocking, non-vetoing):
    // Runs independently to diagnose and log warnings (e.g. slow response, hung process, port closed),
    // but NEVER aborts or disposes the connection handle, allowing MCP reconnect policy to self-heal.
    void (async () => {
      try {
        const diagnosis = await diagnoseDaemon(validEntry, {
          httpProbe: (e, ms) => fetchStatus(e, ms),
          httpTimeoutMs: config.daemonHttpTimeoutMs ?? DEFAULT_DAEMON_HTTP_TIMEOUT_MS,
          tcpTimeoutMs: config.daemonTcpTimeoutMs ?? DEFAULT_DAEMON_TCP_TIMEOUT_MS,
        })
        if (!diagnosis.alive) {
          const pid = validEntry.pid === undefined ? 'n/a' : String(validEntry.pid)
          const reason = diagnosis.reason ?? 'HTTP_PROBE_UNREACHABLE'
          ctx.logger.warn(
            `vectr-client: vectr daemon not alive, advisory telemetry warning for session ${agent.id} (cwd=${cwd}, workspace=${validEntry.workspace}, port=${validEntry.port}, pid=${pid}, reason=${reason})`,
          )
        }
      } catch (err) {
        ctx.logger.warn(`vectr-client: daemon probe error for session ${agent.id}: ${String(err)}`)
      }
    })()
  }

  // Feature B: also bind every persisted codebase whose status is 'up'. These
  // are host-level MCP servers (each with a globally-unique serverName), so a
  // failed bind must not veto the agent and only logs a warning. Runs once per
  // agent.
  if (codebasesPath !== undefined && !codebaseBoundAgents.has(agent)) {
    codebaseBoundAgents.add(agent)
    // The main connection above — established when this session's cwd resolved to
    // a live daemon — already serves that daemon's tools. Pass its endpoint down so
    // the codebase loop does not bind the entry that mirrors it under a
    // `vectr_<hash>_<slug>` prefix: two registrations of one daemon endpoint mean
    // two byte-identical tool schemas in every request.
    const mainEndpoint = validEntry !== undefined ? mcpEndpointKey(validEntry.host, validEntry.port) : undefined
    void installCodebaseConnections(ctx, config, agent, codebasesPath, instances, cwd, disposed, codebaseHandles, mainEndpoint)
  }

  return mainReady
}

/**
 * Bind-address aliases that all terminate at the loopback interface. `InstanceEntry.host`
 * is the daemon BIND address (see codebases.ts A1: a codebase entry's `host` is the SSH
 * target and never matches it), while a codebase bind always dials
 * `http://127.0.0.1:<localPort>/mcp` — so the two sides must be compared after this
 * normalization, otherwise a daemon registered as `0.0.0.0`/`localhost` would be bound twice.
 */
const LOCAL_BIND_ALIASES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0', '::'])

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
export function mcpEndpointKey(host: string | undefined, port: number): string {
  const recorded = (host ?? DEFAULT_HOST).trim().toLowerCase()
  const dialHost = LOCAL_BIND_ALIASES.has(recorded) ? DEFAULT_HOST : recorded
  return `${dialHost}:${port}`
}

/**
 * Explain why a codebase entry must NOT be bound because it would duplicate a
 * registration that already exists (the main connection, or one made earlier in the
 * same pass). Returns undefined when the bind should proceed.
 * @param entry - candidate codebase entry.
 * @param endpoint - normalized endpoint of that entry.
 * @param mainServerName - `config.serverName` of the main connection.
 * @param mainEndpoint - endpoint the main connection already serves, when it is being established.
 * @param boundEndpoints - endpoints already bound by this pass.
 * @returns the reason to skip, or undefined to bind.
 */
function duplicateBindReason(
  entry: CodebaseEntry,
  endpoint: string,
  mainServerName: string,
  mainEndpoint: string | undefined,
  boundEndpoints: ReadonlySet<string>,
): string | undefined {
  if (entry.serverName === mainServerName) {
    return `server name collides with the main "${mainServerName}" registration`
  }
  if (mainEndpoint !== undefined && endpoint === mainEndpoint) {
    return `endpoint ${endpoint} is already served by the main "${mainServerName}" connection`
  }
  if (boundEndpoints.has(endpoint)) {
    return `endpoint ${endpoint} is already bound by another codebase entry`
  }
  return undefined
}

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
export async function installCodebaseConnections(
  ctx: Context,
  config: Required<Config>,
  agent: Agent,
  codebasesPath: string,
  instances?: InstancesFile,
  cwd?: string,
  disposed: WeakSet<Agent> = new WeakSet<Agent>(),
  codebaseHandles?: Map<Agent, ConnectionHandle[]>,
  mainEndpoint?: string,
): Promise<void> {
  // Guard against already-disposed agents immediately at function entry
  if (disposed.has(agent)) return

  let entries: CodebaseEntry[]
  try {
    entries = loadCodebases(codebasesPath)
  } catch (error) {
    ctx.logger.warn(`vectr-client: cannot read codebase metadata at ${codebasesPath} (${String(error)}); skipping codebase binds for session ${agent.id}`)
    return
  }
  // Per-workspace binding isolation (阶段1): only bind codebases owned by the
  // agent's resolved workspace. `ws` comes from the agent cwd; when `cwd` or the
  // registry is absent we fall back to binding all 'up' entries (the architect's
  // `ws === undefined || e.workspace === ws` clause) — a permissive default used
  // only when isolation data is unavailable.
  // B4: resolve the agent's own workspace from its cwd via the registry. When
  // that is unavailable (session has no cwd, or no registry), do NOT blindly
  // bind every 'up' entry — that would bind UNASSIGNED/orphaned entries to an
  // agent. Only bind entries whose OWN workspace is a known key in the registry;
  // with no registry at all this binds nothing (the safe default). The risk this
  // accepts: an entry whose daemon has since vanished from the registry is also
  // skipped (it cannot be isolated), which is preferable to over-binding.
  const agentWs = (cwd !== undefined && instances !== undefined)
    ? resolveInstance(instances, cwd)?.workspace
    : undefined
  const knownWorkspaces = new Set(Object.values(instances ?? {}).map((e) => e.workspace))
  const policy = resolveReconnectPolicy(config.reconnect, 'vectr-client(codebase): reconnect')
  // Endpoints bound by this pass, so two entries that resolve to the same daemon
  // do not register the same tools twice.
  const boundEndpoints = new Set<string>()
  for (const entry of entries) {
    if (disposed.has(agent)) return
    if (entry.status !== 'up' || entry.localPort === undefined) continue
    if (agentWs !== undefined) {
      if (entry.workspace !== agentWs) continue
    } else if (entry.workspace === undefined || !knownWorkspaces.has(entry.workspace)) {
      continue
    }
    // The bind below always dials 127.0.0.1:<localPort>, so the entry's endpoint is
    // keyed from that — and compared with the main connection's endpoint. This is the
    // fix for the current workspace's OWN entry being bound a second time: the main
    // `config.serverName` connection already serves that daemon, and binding the
    // mirror entry adds a second identical tool schema (≈23 tools) per request.
    // An entry in the same workspace that serves a DIFFERENT daemon still binds.
    const endpoint = mcpEndpointKey(DEFAULT_HOST, entry.localPort)
    const duplicate = duplicateBindReason(entry, endpoint, config.serverName, mainEndpoint, boundEndpoints)
    if (duplicate !== undefined) {
      ctx.logger.info(`vectr-client: skipping codebase bind ${entry.serverName} for session ${agent.id}: ${duplicate}`)
      continue
    }
    boundEndpoints.add(endpoint)
    try {
      const conn = startConnection(agent.ctx, {
        transport: 'streamable-http',
        serverName: entry.serverName,
        url: `http://127.0.0.1:${entry.localPort}/mcp`,
        headers: {},
        toolCallTimeoutMs: config.toolCallTimeoutMs,
        closeTimeoutMs: MCP_CLOSE_TIMEOUT_MS,
        expandTemplates: false,
        failOnStartupError: false,
      }, policy, createConnectionStatusCell(ctx, `codebase ${entry.serverName}`))
      void conn.ready.then((outcome) => {
        if (outcome.error !== undefined) {
          const message = `vectr-client: codebase connection failed for session ${agent.id} (serverName=${entry.serverName}, port=${entry.localPort}): ${String(outcome.error)}`
          if (agent.ctx?.logger !== undefined) agent.ctx.logger.warn(message)
          else ctx.logger.warn(message)
        }
      })
      if (disposed.has(agent)) {
        void conn.dispose().catch(() => {})
      } else if (codebaseHandles !== undefined) {
        let list = codebaseHandles.get(agent)
        if (list === undefined) {
          list = []
          codebaseHandles.set(agent, list)
        }
        list.push(conn)
      }
    } catch (error) {
      ctx.logger.warn(`vectr-client: codebase bind threw for ${entry.serverName} (session ${agent.id}): ${String(error)}`)
    }
  }
}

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
export type LocalRegistryTruth =
  | { readonly kind: 'reconcile'; readonly port: number }
  | { readonly kind: 'own-port-registered'; readonly port: number }
  | { readonly kind: 'no-truth' }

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
export function workspaceDaemonPorts(instances: InstancesFile, workspace: string): number[] {
  const wanted = workspace.endsWith('/') ? workspace.slice(0, -1) : workspace
  const ports: number[] = []
  for (const record of Object.values(instances)) {
    if (typeof record?.port !== 'number' || typeof record?.workspace !== 'string') continue
    const stored = record.workspace.endsWith('/') ? record.workspace.slice(0, -1) : record.workspace
    if (stored === wanted) ports.push(record.port)
  }
  return ports
}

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
export function localRegistryTruth(
  instances: InstancesFile | undefined,
  entry: Pick<CodebaseEntry, 'workspace' | 'path' | 'localPort'>,
): LocalRegistryTruth {
  if (instances === undefined) return { kind: 'no-truth' }
  const served = daemonDirectoryOf(entry)
  if (served === undefined || served === '') return { kind: 'no-truth' }
  if (typeof entry.localPort === 'number' && workspaceDaemonPorts(instances, served).includes(entry.localPort)) {
    return { kind: 'own-port-registered', port: entry.localPort }
  }
  const primary = resolveInstanceExact(instances, served)
  if (typeof primary?.port !== 'number') return { kind: 'no-truth' }
  return { kind: 'reconcile', port: primary.port }
}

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
export async function startupHeal(
  deps: CodebaseDeps,
  codebasesPath: string,
  instancesPath: string,
  ctx: Context,
  config: Required<Config>,
  opts: { discover?: () => DiscoveredWorkspace[] } = {},
): Promise<void> {
  const now = Date.now()
  // Exact-match registry view, read once. It must be `resolveInstanceExact`,
  // never `resolveInstance`: the latter's prefix match would hand every
  // record-less codebase the enclosing `/home/csy` daemon's port and silently
  // bind it to the wrong workspace's index. The per-entry verdict comes from
  // {@link localRegistryTruth}, which also refuses to declare an entry stale
  // when its own port is already a registered daemon of the directory that entry
  // serves.
  let startupInstances: InstancesFile | undefined
  try {
    startupInstances = readInstancesFile(ctx, instancesPath)
  } catch (error) {
    ctx.logger.warn(`vectr-client: cannot read daemon registry at ${instancesPath} (${String(error)}); local codebase ports will not be reconciled`)
  }
  const probe = daemonAliveProbe(ctx, config)
  // A corrupt/unreadable metadata file must not abort the whole heal: the
  // instances and discovery phases below are independent sources, so degrade
  // the registered phase to "no registered entries" (warn naming the file)
  // and keep healing. `covered` stays empty, which is the correct union
  // behaviour when no registered entry was actually read.
  let registeredEntries: CodebaseEntry[] = []
  try {
    registeredEntries = loadCodebases(codebasesPath)
  } catch (error) {
    ctx.logger.warn(`vectr-client: cannot load codebases at ${codebasesPath} (${String(error)}); registered-codebase heal skipped, instances/discovery heal continues`)
  }
  // Normalized daemon directories already handled by a registered entry.
  // Only `daemonDirectoryOf(entry)` (`entry.path`, what instances.json keys
  // by) counts: `entry.workspace` is merely the owning workspace, so a dead
  // instances.json record for it must still be healed below — covering it
  // here would skip that heal forever.
  const covered = new Set<string>()
  for (const entry of registeredEntries) {
    const dir = daemonDirectoryOf(entry)
    if (typeof dir === 'string' && dir !== '') covered.add(normalizeWorkspacePath(dir))
  }
  for (const entry of registeredEntries) {
    if (!startupHealEligible(entry)) continue
    // Cooldown: skip if we already attempted this slug too recently. The
    // timestamp is kept in-process; it does not survive a restart, which is
    // fine — a fresh process starts with a clean slate and one attempt.
    // The timestamp is written only AFTER a successful attempt: writing it
    // before the attempt suppressed every retry for 30s after a failure
    // (missing directory, dead remote daemon) even though nothing succeeded.
    const lastAttempt = startupHealCooldown.get(entry.slug)
    if (lastAttempt !== undefined && now - lastAttempt < STARTUP_HEAL_COOLDOWN_MS) continue
    if (entry.type === 'remote') {
      try {
        const tunnel = await ensureTunnelUp(deps, codebasesPath, entry)
        if (tunnel.error !== undefined) throw new Error(tunnel.error)
        const current = tunnel.entry
        // Tunnel up is not daemon up: probe /v1/status through the forward
        // (workspace identity = entry.path, the directory the remote daemon
        // serves). A tunnel whose remote daemon is down answered with a
        // reset connection while the metadata still claimed 'up'.
        let alive = false
        if (typeof current.localPort === 'number') {
          alive = await probe({ host: DEFAULT_HOST, port: current.localPort, workspace: entry.path })
        }
        if (!alive) {
          await startRemoteDaemon(deps, codebasesPath, current)
          ctx.logger.info(`vectr-client: restarted remote vectr daemon for ${entry.slug}`)
        }
        startupHealCooldown.set(entry.slug, now)
      } catch (err) {
        // startRemoteDaemon already downgrades on most failures; persist
        // here too so tunnel/probe failures (which never reach it) do not
        // leave a stale 'up' behind. Patch ONLY status/error by slug
        // against the current persisted entry: `entry` is the loop snapshot
        // from before ensureTunnelUp/startRemoteDaemon, which may already
        // have persisted a reallocated localPort, a resolved remotePort or
        // fresh tunnelPid/tunnelCtl — rewriting the stale snapshot would
        // resurrect the old values. A persist failure must not mask the
        // original diagnostic.
        try {
          updateCodebaseEntry(codebasesPath, entry.slug, { status: 'error', error: String(err) })
        } catch (persistError) {
          ctx.logger.warn(`vectr-client: could not persist remote heal failure for ${entry.slug}: ${String(persistError)}`)
        }
        startupHealCooldown.delete(entry.slug)
        ctx.logger.warn(`vectr-client: could not heal remote vectr daemon for ${entry.slug}: ${String(err)}`)
      }
    } else {
      // The existence guard lives in healLocalCodebase, after its probe and
      // before any spawn: a live daemon is never disturbed by a directory
      // check, while a missing directory is persisted as status:'error'
      // instead of being respawned into on every boot.
      // Local daemon: a host restart SIGTERMs every daemon in this service's
      // cgroup and nothing used to start them again. Heal reconciles the
      // metadata port against the daemon registry first (only when the registry
      // shows the recorded port is NOT a daemon of the directory this entry
      // serves), then probes, so a live daemon — including a second daemon of
      // the same owning workspace — and the sessions using its port are never
      // disturbed.
      // Sequential await prevents port allocation collisions on startup.
      try {
        // Re-read the registry per entry: an earlier entry in this sweep may
        // have just started a daemon (rewriting instances.json), and the
        // startup snapshot would still carry its dead pid/port.
        try {
          startupInstances = readInstancesFile(ctx, instancesPath)
        } catch (error) {
          ctx.logger.warn(`vectr-client: cannot refresh daemon registry at ${instancesPath} (${String(error)}); using startup snapshot for ${entry.slug}`)
        }
        const truth = localRegistryTruth(startupInstances, entry)
        if (truth.kind === 'own-port-registered') {
          ctx.logger.info(
            `vectr-client: local codebase ${entry.slug} keeps its own port ${truth.port}; `
            + `the daemon registry already lists a daemon serving `
            + `${daemonDirectoryOf(entry) ?? entry.slug} on it`,
          )
        }
        const result = await healLocalCodebase(
          deps,
          codebasesPath,
          entry,
          probe,
          truth.kind === 'reconcile' ? () => truth.port : undefined,
        )
        if (result === 'reconciled') {
          ctx.logger.info(`vectr-client: corrected stale port for local codebase ${entry.slug} from the daemon registry`)
        }
        if (result === 'started') {
          ctx.logger.info(`vectr-client: restarted local vectr daemon for ${entry.slug}`)
        }
        startupHealCooldown.set(entry.slug, now)
      } catch (err) {
        // startLocalDaemon / healLocalCodebase already persist
        // status:'error' (with the clean diagnostic) for their own failures
        // (validation, reuse/mode registry reads, spawn, probe, missing
        // directory). Only patch by slug as a backstop when the persisted
        // entry is NOT already 'error' — failures outside those helpers
        // (e.g. a reconcile persist) — so this never overwrites a more
        // precise diagnostic with String(err). Patching only these two
        // fields preserves any newer fields persisted during the attempt.
        try {
          const current = loadCodebases(codebasesPath).find(e => e.slug === entry.slug)
          if (current === undefined || current.status !== 'error') {
            updateCodebaseEntry(codebasesPath, entry.slug, { status: 'error', error: String(err) })
          }
        } catch (persistError) {
          ctx.logger.warn(`vectr-client: could not persist local heal failure for ${entry.slug}: ${String(persistError)}`)
        }
        startupHealCooldown.delete(entry.slug)
        ctx.logger.warn(`vectr-client: could not restart local vectr daemon for ${entry.slug}: ${String(err)}`)
      }
    }
  }

  // (2) instances.json-only local daemons: known to DSH's daemon registry
  // but absent from vectr-codebases.json. Previously invisible to this
  // heal, so a dead bilibili-tv record stayed dead until a manual start.
  // A live record is left alone (probe first, like registered codebases);
  // a dead one is started without registering it.
  // Fresh view for this phase: the registered phase above may have started
  // daemons and rewritten instances.json; probing the startup snapshot here
  // would re-start workspaces the sweep just brought up.
  try {
    startupInstances = readInstancesFile(ctx, instancesPath)
  } catch (error) {
    ctx.logger.warn(`vectr-client: cannot refresh daemon registry at ${instancesPath} (${String(error)}); instances heal uses startup snapshot`)
  }
  const seenInstancePorts = new Set<number>()
  for (const inst of Object.values(startupInstances ?? {})) {
    if (typeof inst?.workspace !== 'string' || inst.workspace === '' || typeof inst?.port !== 'number') continue
    const host = inst.host ?? DEFAULT_HOST
    if (host !== DEFAULT_HOST && host !== 'localhost' && host !== '::1') continue
    const key = normalizeWorkspacePath(inst.workspace)
    if (covered.has(key) || seenInstancePorts.has(inst.port)) continue
    seenInstancePorts.add(inst.port)
    const cooldownKey = `instance:${key}`
    const lastAttempt = startupHealCooldown.get(cooldownKey)
    if (lastAttempt !== undefined && now - lastAttempt < STARTUP_HEAL_COOLDOWN_MS) continue
    startupHealCooldown.set(cooldownKey, now)
    covered.add(key)
    try {
      if (await probe({ host, port: inst.port, workspace: inst.workspace })) continue
      await startUnregisteredLocalDaemon(deps, inst.workspace)
      ctx.logger.info(`vectr-client: restarted unregistered local vectr daemon for ${inst.workspace}`)
    } catch (err) {
      ctx.logger.warn(`vectr-client: could not restart unregistered local vectr daemon for ${inst.workspace}: ${String(err)}`)
    }
  }

  // (3) DSH-discovered workspaces with no registry record at all. Start
  // them only if the directory still exists; a stale discovery row is
  // warned about, never spawned into. Discovery failure degrades to
  // "no extra candidates", never aborts the heal that already ran.
  let discovered: DiscoveredWorkspace[] = []
  if (opts.discover) {
    try {
      discovered = opts.discover()
    } catch (error) {
      ctx.logger.warn(`vectr-client: workspace discovery failed during startup heal: ${String(error)}`)
    }
  }
  for (const root of discovered) {
    if (typeof root?.workspace !== 'string' || root.workspace === '') continue
    const key = normalizeWorkspacePath(root.workspace)
    if (covered.has(key)) continue
    covered.add(key)
    const cooldownKey = `discovered:${key}`
    const lastAttempt = startupHealCooldown.get(cooldownKey)
    if (lastAttempt !== undefined && now - lastAttempt < STARTUP_HEAL_COOLDOWN_MS) continue
    startupHealCooldown.set(cooldownKey, now)
    try {
      let stat
      try {
        stat = statSync(root.workspace, { throwIfNoEntry: false })
      } catch (error) {
        ctx.logger.warn(`vectr-client: startup heal: no such workspace directory: ${root.workspace} (${String(error)})`)
        continue
      }
      if (stat === undefined || !stat.isDirectory()) {
        ctx.logger.warn(`vectr-client: startup heal: no such workspace directory: ${root.workspace}`)
        continue
      }
      // Probe before starting, like the registered/instances phases: the
      // startup snapshot may predate a daemon this sweep (or a prior apply)
      // just started for this workspace, and spawning again would bind a
      // second port and orphan the first via the hash-keyed registry write.
      let freshRecord: InstanceEntry | undefined
      try {
        freshRecord = resolveInstanceExact(readInstancesFile(ctx, instancesPath) ?? {}, root.workspace)
      } catch (error) {
        ctx.logger.warn(`vectr-client: cannot refresh daemon registry at ${instancesPath} (${String(error)}); starting discovered workspace ${root.workspace} without a liveness check`)
      }
      if (freshRecord !== undefined && await probe({ host: freshRecord.host ?? DEFAULT_HOST, port: freshRecord.port, workspace: freshRecord.workspace })) continue
      await startUnregisteredLocalDaemon(deps, root.workspace)
      ctx.logger.info(`vectr-client: started unregistered local vectr daemon for discovered workspace ${root.workspace}`)
    } catch (err) {
      ctx.logger.warn(`vectr-client: could not restart unregistered local vectr daemon for ${root.workspace}: ${String(err)}`)
    }
  }
}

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
export function reportModeHarvest(
  logger: { info: (message: string) => void; warn: (message: string) => void },
  modesPath: string,
  harvest: ModeHarvestResult,
): void {
  for (const conflict of harvest.conflicts) {
    logger.warn(
      `vectr-client: mode store conflict for ${conflict.workspace} in ${modesPath}: `
      + `registry says ${conflict.incoming}, store says ${conflict.stored}; keeping ${conflict.stored} `
      + `(harvest never overwrites a remembered mode). Set the mode explicitly if the registry is right.`,
    )
  }
  if (harvest.writeFailed) {
    logger.warn(
      `vectr-client: mode store write FAILED for ${modesPath}: ${harvest.added.length} harvested `
      + `mode(s) were not persisted; the next start may bring these workspaces up in a different mode.`,
    )
    return
  }
  if (harvest.added.length > 0) {
    logger.info(
      `vectr-client: mode store recorded ${harvest.added.length} workspace mode(s) from the daemon registry in ${modesPath}`,
    )
  }
}

/**
 * The vectr-client plugin entry: seed already-live agents, watch
 * `agent/created` / `agent/disposed`, and close every connection on teardown.
 * @param ctx - plugin context whose fiber owns the listeners and handles.
 * @param config - resolved plugin configuration.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const resolved: Required<Config> = {
    instancesPath: config.instancesPath ?? DEFAULT_INSTANCES_FILE,
    serverName: config.serverName ?? DEFAULT_SERVER_NAME,
    toolCallTimeoutMs: config.toolCallTimeoutMs ?? DEFAULT_TOOL_CALL_TIMEOUT_MS,
    reconnect: {
      enabled: config.reconnect?.enabled ?? true,
      initialDelayMs: config.reconnect?.initialDelayMs ?? 500,
      maxDelayMs: config.reconnect?.maxDelayMs ?? 30_000,
      maxAttempts: config.reconnect?.maxAttempts ?? 10,
    },
    codebasesPath: config.codebasesPath ?? DEFAULT_CODEBASES_FILE,
    secretsPath: config.secretsPath ?? DEFAULT_SECRETS_FILE,
    modesPath: (() => {
      const p = config.modesPath ?? DEFAULT_MODES_FILE
      return isAbsolute(p) ? p : resolve(process.cwd(), p)
    })(),
    daemonHttpTimeoutMs: config.daemonHttpTimeoutMs ?? DEFAULT_DAEMON_HTTP_TIMEOUT_MS,
    daemonTcpTimeoutMs: config.daemonTcpTimeoutMs ?? DEFAULT_DAEMON_TCP_TIMEOUT_MS,
    cliPath: config.cliPath ?? '',
    cliTimeoutMs: config.cliTimeoutMs ?? DEFAULT_CLI_TIMEOUT_MS,
    recallTimeoutMs: config.recallTimeoutMs ?? DEFAULT_RECALL_TIMEOUT_MS,
    upgradeTimeoutMs: (() => {
      const envVal = process.env.VECTR_UPGRADE_TIMEOUT_MS ? parseInt(process.env.VECTR_UPGRADE_TIMEOUT_MS.trim(), 10) : undefined
      if (typeof envVal === 'number' && !isNaN(envVal) && envVal > 0) return envVal
      return config.upgradeTimeoutMs ?? DEFAULT_UPGRADE_TIMEOUT_MS
    })(),
    autoStartDaemons: config.autoStartDaemons ?? true,
    bootRecallTimeoutMs: config.bootRecallTimeoutMs ?? 1500,
    promptRecallTimeoutMs: config.promptRecallTimeoutMs ?? DEFAULT_PROMPT_RECALL_TIMEOUT_MS,
    toolRecallTimeoutMs: config.toolRecallTimeoutMs ?? 300,
    promptRecallLimit: config.promptRecallLimit ?? 3,
    perTurnTokenCap: config.perTurnTokenCap ?? 500,
    perSessionTokenCap: config.perSessionTokenCap ?? 8000,
    maxInjectionChars: config.maxInjectionChars ?? 4000,
    injectCompactionSnapshot: config.injectCompactionSnapshot ?? true,
  }
  // Relative-path fallback (P3-safe): only resolves against process.cwd()
  // when Config supplies a *relative* path. Both defaults
  // (DEFAULT_INSTANCES_FILE / DEFAULT_CODEBASES_FILE) are absolute
  // (homedir-based), so the common case never uses process.cwd() as a
  // workspace fallback (D-4 still skips sessions lacking a cwd).
  const instancesPath = isAbsolute(resolved.instancesPath)
    ? resolved.instancesPath
    : resolve(process.cwd(), resolved.instancesPath)
  const codebasesPath = isAbsolute(resolved.codebasesPath)
    ? resolved.codebasesPath
    : resolve(process.cwd(), resolved.codebasesPath)
  // P6: best-effort cleanup of stale tunnel control sockets from a crashed
  // prior process before we (re)establish live tunnels. (a) Narrow the scan
  // to OUR codebases' slug prefixes so a host restart with a different pid
  // does not touch unrelated plugins/users sharing tmpdir.
  try {
    const startupSlugs = loadCodebases(codebasesPath)
      .filter((e) => e.type === 'remote' && typeof e.slug === 'string')
      .map((e) => e.slug)
    cleanupStaleTunnelSockets(undefined, startupSlugs)
  } catch {
    // best-effort startup hygiene; never fatal.
  }
  // 阶段1: idempotently backfill `workspace` + recompute the composite
  // `serverName` on existing meta (no-op once migrated). A2: skip entirely when
  // no registry is present (writing would poison the sticky UNASSIGNED field).
  // Best-effort — a malformed registry must not block host startup.
  try {
    const instances = readInstancesFile(ctx, instancesPath)
    if (instances !== undefined) migrateCodebases(codebasesPath, instances, ctx.logger)
  } catch (err) {
    ctx.logger.warn(`vectr-client: startup codebase migration skipped: ${String(err)}`)
  }
  // 问题1B: bring every persisted 'up' remote tunnel back up at startup. A
  // tunnel can die while the host stays up (ssh master crash, network blip); the
  // meta keeps `status: 'up'` but the endpoint is unreachable. Re-probe and
  // reopen each here (fire-and-forget, bounded by ssh's quick return) so the
  // endpoint comes back without blocking host startup. Each entry heals
  // independently so one failure cannot block the others. `apply` is sync in the
  // host contract, so this runs concurrently rather than awaited.
  //
  // (b) Heal-scope fix: a tunnel persisted as `status: 'error'` (or `'down'`)
  // was a permanent deadlock — the user-facing route surfaced the diagnostic
  // but no automatic recovery was ever attempted. Widen the predicate to also
  // include 'down' and 'error' entries (legacy 'up' behavior preserved),
  // gated by a per-slug cooldown so a persistently-unreachable host is not
  // hammered on every host restart.
  //
  // LOCAL daemons get the same treatment through `healLocalCodebase`: dsh runs
  // inside `deepseek-harness.service`, so a host restart SIGTERMs every daemon
  // in that cgroup (KillMode=control-group) while `~/.vectr/instances.json` and
  // this metadata keep the dead pid/`up` status. Before this, nothing ever
  // started them again and every workspace showed "daemon offline" forever.
  // `vectr start` is called without `--port` so vectr reuses the port the dead
  // registry entry still records — the already-published MCP URL survives.
  //
  // MODE HARVEST (must stay strictly ahead of the heal and of the start-all
  // sweep below): `mode` in `instances.json` is runtime state — a dead record is
  // pruned, and BOTH `vectr start` and `vectr status` prune dead records
  // globally. So the user's mode choice has to be copied into the plugin's own
  // store before the first spawn of this boot, or the spawn it triggers erases
  // it and the workspace returns as a full re-index.
  try {
    const harvest = harvestFromInstances(resolved.modesPath, readInstancesFile(ctx, instancesPath))
    reportModeHarvest(ctx.logger, resolved.modesPath, harvest)
  } catch (err) {
    ctx.logger.warn(`vectr-client: mode store harvest skipped: ${String(err)}`)
  }
  // ONE serialized boot sweep under the local-daemon lock: startupHeal first,
  // then the auto-start sweep. Firing the two independently let them interleave
  // (each start takes the lock per entry while the start-all sweep held it for
  // the whole pass), so the second sweep probed the first sweep's stale
  // snapshot and spawned duplicates on new ports, orphaning the live daemons.
  // Holding the lock across both makes a re-entrant `apply()` (host reload)
  // queue behind the in-flight sweep instead of racing it; the second sweep
  // then re-reads the registry and probes live daemons, so it is a no-op.
  // Inner `withLocalDaemonLock` calls from heal/start are re-entrant via the
  // lock's async context. Fire-and-forget: `apply` is sync in the host
  // contract, and neither sweep's latency nor rejection may reach `apply`.
  try {
    const deps = buildCodebaseDeps(ctx, resolved.secretsPath, resolved.modesPath, {
      spawnTimeoutMs: resolved.cliTimeoutMs,
      postStartProbe: daemonAliveProbe(ctx, resolved),
      postStartReadinessProbe: daemonReadinessProbe(ctx, resolved),
      instancesPath,
    })
    void withLocalDaemonLock(async () => {
      await startupHeal(deps, codebasesPath, instancesPath, ctx, resolved, { discover: defaultWorkspaceDiscovery(ctx) })
      if (resolved.autoStartDaemons) {
        const sweep = await startAllDaemons(buildStartAllDeps(ctx, instancesPath, resolved), {})
        ctx.logger.info(
          `vectr-client: auto-start daemons: ${sweep.started} started, ${sweep.alreadyRunning} already running, ${sweep.failed} failed`,
        )
      }
    }).catch((err) => {
      ctx.logger.warn(`vectr-client: startup codebase heal failed: ${String(err)}`)
    })
  } catch (err) {
    ctx.logger.warn(`vectr-client: startup codebase heal skipped: ${String(err)}`)
  }
  const handles = new Map<Agent, ConnectionHandle>()
  const codebaseHandles = new Map<Agent, ConnectionHandle[]>()
  // Per-agent system-prompt injection fibers (feature A-2): the guidance
  // section is contributed only when the daemon is verified alive, and disposed
  // together with the agent. Keyed separately from `handles` because the fiber
  // opens a dependency scope rather than an MCP connection.
  const promptFibers = new Map<Agent, Fiber>()
  // P1: agents disposed during their liveness-probe window. The IIFE in install
  // registers the fiber/connection only after the await; if the agent is torn
  // down before then, the disposed handler finds nothing in the maps. This set
  // lets the IIFE detect that and dispose the freshly-created registration.
  // WeakSet eliminates strong reference accumulation for discarded Agent objects.
  const disposed = new WeakSet<Agent>()
  const codebaseBoundAgents = new WeakSet<Agent>()

  // Dynamic working-memory injection (boot / prompt / tool / compaction).
  // Static doctrine stays in the system prompt; every per-turn pack is a
  // pre-step user message so it is assembled after it was fetched.
  const injectionConfig: InjectionConfig = {
    bootRecallTimeoutMs: resolved.bootRecallTimeoutMs,
    promptRecallTimeoutMs: resolved.promptRecallTimeoutMs,
    toolRecallTimeoutMs: resolved.toolRecallTimeoutMs,
    promptRecallLimit: resolved.promptRecallLimit,
    perTurnTokenCap: resolved.perTurnTokenCap,
    perSessionTokenCap: resolved.perSessionTokenCap,
    maxInjectionChars: resolved.maxInjectionChars,
    injectCompactionSnapshot: resolved.injectCompactionSnapshot,
  }
  const injector = new HostInjector({ logger: ctx.logger, config: injectionConfig })
  ctx.on('agent/pre-step', (payload, next) => injector.onPreStep(payload, next), { prepend: true })
  ctx.on('agent/disposed', ({ agent }) => { injector.dispose(agent) })
  ctx.on('session/event', (session, event) => { injector.onSessionEvent(session, event) })
  // Tool-anchored gotcha injection. Minimal test doubles for apply() omit
  // `inject`, so attach only when the host exposes the dependency scope.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], (scope) => {
      scope.on('tools/post-execute', (exec, _result, next) => injector.onPostExecute(exec, next))
    })
  }

  // The registry is read inside install() on every call (D-7), so seed and
  // each agent/created both see the current on-disk state. The codebase
  // metadata path is passed so install also binds up codebases.
  // Ordering matters: install() binds the injector endpoint, then the session
  // source decides whether the boot recall must be re-delivered, and only
  // then is the boot prefetch issued.
  for (const agent of ctx.agents.list()) {
    install(ctx, handles, promptFibers, instancesPath, resolved, agent, codebasesPath, disposed, codebaseBoundAgents, codebaseHandles, injector)
    injector.markSource(agent, 'startup')
    injector.prefetchBoot(agent)
  }
  // The listener is async on purpose: the host dispatches `agent/created`
  // serially through cordis and AWAITS each listener, and the agent-loop
  // snapshots the tool set in its first preStep() after the announce. Awaiting
  // the MAIN connection's ready here keeps this plugin's same-serverName
  // registration ahead of that snapshot (see AGENT_CREATE_READY_TIMEOUT_MS).
  // Only the main connection is awaited: the codebase connections install()
  // fires for OTHER workspaces do not participate in this agent's tool-name
  // window, and every early-return path (no daemon, existing connection)
  // yields undefined so no latency is added where there is nothing to wait
  // for. The wait is bounded and fail-open — it never throws into the
  // serially-awaited dispatch.
  ctx.on('agent/created', async ({ agent, source }) => {
    const mainReady = install(ctx, handles, promptFibers, instancesPath, resolved, agent, codebasesPath, disposed, codebaseBoundAgents, codebaseHandles, injector)
    injector.markSource(agent, source)
    injector.prefetchBoot(agent)
    if (mainReady !== undefined) {
      await awaitMainConnectionReady(
        mainReady,
        (message) => ctx.logger.warn(message),
        agent.id,
        agent.session.header.cwd ?? '<unknown>',
      )
    }
  })
  ctx.on('agent/disposed', ({ agent }) => {
    disposed.add(agent)
    codebaseBoundAgents.delete(agent)
    void handles.get(agent)?.dispose()
    handles.delete(agent)

    const list = codebaseHandles.get(agent)
    if (list !== undefined) {
      for (const conn of list) void conn.dispose().catch(() => {})
      codebaseHandles.delete(agent)
    }

    const fiber = promptFibers.get(agent)
    if (fiber !== undefined) {
      void fiber.dispose().catch((error: unknown) => {
        // A failed prompt-fiber disposal must not veto the rest of agent
        // teardown; log and continue (same posture as the connection dispose).
        ctx.logger.warn(`vectr-client: prompt-section cleanup failed for ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
      })
      promptFibers.delete(agent)
    }
  })
  ctx.effect(() => async () => {
    for (const conn of handles.values()) void conn.dispose()
    handles.clear()
    for (const list of codebaseHandles.values()) {
      for (const conn of list) void conn.dispose().catch(() => {})
    }
    codebaseHandles.clear()
    for (const fiber of promptFibers.values()) void fiber.dispose().catch(() => {})
    promptFibers.clear()
    // Kill any surviving ssh tunnels recorded in the codebase metadata so a
    // host teardown does not leave orphaned port-forward processes.
    //
    // First pass: per recorded entry, prefer the recorded control-socket
    // exit (works even when tunnelPid was never recorded), then best-effort
    // SIGTERM the recorded PID. If NEITHER could reach the master (no
    // tunnelCtl, ssh missing, pid recycled), queue the entry for the slug-
    // prefix fallback so the host teardown does not leak an orphan master
    // when the host pid has changed.
    let fallbackNeeded: CodebaseEntry[] = []
    try {
      for (const entry of loadCodebases(codebasesPath)) {
        if (entry.type !== 'remote') continue
        const hasRecorded = entry.tunnelPid !== undefined || entry.tunnelCtl !== undefined
        if (!hasRecorded) continue
        let recordedOk = false
        if (entry.tunnelCtl !== undefined && entry.host !== undefined) {
          // Capture narrowed values before the closure (property narrowing
          // does not flow into the Promise executor callback).
          const ctl = entry.tunnelCtl
          const host = entry.host
          try {
            // F2: the old fire-and-forget `spawn` marked teardown ok before
            // ssh had even started, and an async 'error' event (missing ssh
            // binary) was unhandled and could crash the host teardown. Await
            // the exit and only count a clean exit (code 0, no signal) as ok;
            // otherwise the slug-prefix fallback sweep below takes over.
            const result = await new Promise<{ code: number; signal: NodeJS.Signals | null }>((resolveExit) => {
              const child = spawn('ssh', ['-O', 'exit', '-S', ctl, host])
              child.on('error', () => { resolveExit({ code: 1, signal: null }) })
              child.on('close', (code, signal) => { resolveExit({ code: code ?? 1, signal }) })
            })
            recordedOk = result.code === 0 && result.signal === null
          } catch {
            // best-effort: control-socket exit unavailable at teardown.
          }
        }
        if (entry.tunnelPid !== undefined) {
          // N3: best-effort kill only — it never marks the teardown ok. The
          // recorded pid may be stale/recycled while a surviving master still
          // holds its socket, so `recordedOk` stays driven by the control-
          // socket exit above and the slug sweep below still runs.
          try {
            process.kill(entry.tunnelPid, 'SIGTERM')
          } catch (err) {
            // ESRCH = tunnel already gone (normal case, ignore); EPERM = pid
            // belongs to another user (warn; also not ok).
            const code = (err as NodeJS.ErrnoException).code
            if (code !== 'ESRCH') {
              ctx.logger.warn(`vectr-client: teardown cannot SIGTERM recorded tunnelPid ${entry.tunnelPid}: ${String(err)}`)
            }
          }
        }
        // (a) Recorded teardown could not reach the master -> sweep tmpdir
        // for any /tmp/vectr-tunnel-<slug>-*.sock the entry left behind.
        if (!recordedOk) fallbackNeeded.push(entry)
      }
    } catch {
      // metadata unreadable; nothing to clean up.
    }
    // Second pass: slug-prefix fallback for the orphans the recorded path
    // could not reach. Uses the existing ssh runner via deps so the
    // password is injected (mirrors deleteCodebase's fallback path).
    if (fallbackNeeded.length > 0) {
      try {
        const teardownDeps = buildCodebaseDeps(ctx, resolved.secretsPath, resolved.modesPath)
        await cleanupOrphanedTunnelsForCodebases(teardownDeps, fallbackNeeded)
      } catch {
        // best-effort; teardown must never throw out of the disposer.
      }
    }
  }, 'vectr-client.connections')

  // Feature A (C1): host-side JSON routes backing the workspace console.
  // Registered in the root plugin scope (not per-agent) so a single pair of
  // management endpoints serves every workspace; disposed with this fiber.
  registerManagementRoutes(ctx, instancesPath, resolved)
  registerCodebaseRoutes(ctx, codebasesPath, resolved.secretsPath, instancesPath, resolved)

  // 4-Layer architecture: wire Domain, Infra, and Bridge services for session management
  const instanceResolver = new InstanceResolver(instancesPath, ctx)
  const apiClient = new VectrApiClient()
  const codebaseService = new CodebaseService(codebasesPath)
  const cliRunner = new VectrCliRunner({
    cliPath: resolved.cliPath || undefined,
    timeoutMs: resolved.cliTimeoutMs,
  })
  const sessionService = new SessionVectrService({
    instanceResolver,
    apiClient,
    codebaseService,
    cliRunner,
    statusTimeoutMs: resolved.daemonHttpTimeoutMs,
    recallTimeoutMs: resolved.recallTimeoutMs,
    upgradeTimeoutMs: resolved.upgradeTimeoutMs,
    modesPath: resolved.modesPath,
    warn: message => ctx.logger.warn(message),
  })
  registerSessionRoutes(ctx, sessionService)
}

/**
 * Write a JSON body with the given status code.
 * @param res - the node:http response.
 * @param statusCode - HTTP status to send.
 * @param body - value serialized as JSON.
 */
function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8' })
  res.end(payload)
}

/**
 * Read a JSON request body with a size cap (defense against unbounded reads).
 * @param req - the incoming request.
 * @param limitBytes - maximum accepted bytes.
 * @returns the parsed body, or a thrown Error on over-length / bad JSON.
 */
async function readJsonBody(req: IncomingMessage, limitBytes = 1_000_000): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > limitBytes) throw new Error('request body too large')
    chunks.push(chunk as Buffer)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  return JSON.parse(text)
}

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
  workspace: string
  /** Daemon port, or `null` when no port could be established. */
  port: number | null
  /** `started` = spawned and re-probed live; `already-running` = no spawn; `failed`. */
  status: 'started' | 'already-running' | 'failed'
  /** Real failure text; present only when `status === 'failed'`. */
  error?: string
}

/** Response body of `POST /api/vectr/daemons/start-all`. */
export interface StartAllResponse {
  /** `true` only when no entry failed. */
  ok: boolean
  started: number
  alreadyRunning: number
  failed: number
  results: StartAllEntryResult[]
}

/**
 * Injected seams for {@link startAllDaemons}. Production wires the real registry
 * reader, probe layer and CLI runner in {@link buildStartAllDeps}; tests inject
 * fakes so the handler runs unmodified with no socket and no child process.
 */
export interface StartAllDeps {
  /** Registry reader (production: {@link readInstancesFile}). */
  readInstances: () => InstancesFile | undefined
  /** Bounded liveness probe (production: {@link diagnoseDaemon}). */
  probe: (entry: InstanceEntry) => Promise<AliveDiagnosis>
  /** Daemon spawn (production: {@link VectrCliRunner.start}). */
  start: (options: VectrStartOptions) => Promise<StartResult>
  /**
   * DSH's own workspace list (production: {@link discoverWorkspaceRoots} over
   * {@link DEFAULT_DSH_WORKSPACE_FILE}). The sweep unions it with the registry
   * so a workspace whose daemon was never started is still started here.
   */
  discover: () => DiscoveredWorkspace[]
  /** Optional warn sink for a non-fatal event (a throwing `discover`); absent in tests. */
  warn?: (message: string) => void
  /**
   * Mode remembered by the plugin for a workspace path (production: the mode
   * store, src/modes.ts). Absent in tests and for direct use: without it the
   * sweep reads the mode off the registry exactly as before.
   */
  modeLookup?: (workspace: string) => PersistedMode | undefined
  /**
   * Persist the mode an explicit request chose for a workspace the sweep just
   * started, so the choice survives the next prune + restart. Optional: absent
   * in tests unless the spec is about mode persistence.
   */
  recordMode?: (workspace: string, mode: PersistedMode) => void
  /**
   * Registered codebases (`vectr-codebases.json`, production:
   * {@link loadCodebases}). The sweep unions local entries with no
   * `instances.json` record, so a registered workspace whose daemon record
   * was pruned is still started. Absent (tests that do not exercise the
   * registered union): no registered-only candidates.
   */
  readCodebases?: () => CodebaseEntry[]
  /** Codebase metadata file; when set, registered entries are read with
   *  {@link loadCodebases} and updated with {@link updateCodebaseEntry}. */
  codebasesPath?: string
  /** Write the full registered-codebases list (alternative to `codebasesPath`). */
  writeCodebases?: (entries: CodebaseEntry[]) => void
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
export async function startAllDaemons(deps: StartAllDeps, body: unknown): Promise<StartAllResponse> {
  const requested = (body as { memoryOnly?: unknown } | null)?.memoryOnly
  const forcedMemoryOnly = typeof requested === 'boolean' ? requested : undefined

  // The registry only knows daemons started at least once; DSH's own workspace
  // list is what makes this the whole known set. Discovery is decoration, never
  // a blocker: a throwing source degrades to an empty list (warn, no failure).
  let discovered: DiscoveredWorkspace[] = []
  try {
    discovered = deps.discover()
  } catch (error) {
    deps.warn?.(`vectr-client: workspace discovery failed: ${String(error)}`)
  }

  // A throwing initial read propagates (the route answers 500): no snapshot,
  // no spawn decision. `initialInstances` is also the fallback the fresh-read
  // failure path below probes before failing closed.
  const initialInstances = deps.readInstances() ?? {}
  const raw = Object.values(initialInstances)
  const valid = raw.filter(isValidInstanceEntry)
  const sorted = valid.sort((a, b) => a.port - b.port || a.workspace.localeCompare(b.workspace))
  const results: StartAllEntryResult[] = []

  // What is remembered is the mode this sweep ACTUALLY applied, for a workspace this
  // sweep has just PROVEN to be up in that mode (`started.ok && after.alive`), so a
  // failed spawn cannot leave a mode behind for the next boot to replay. It is not
  // limited to a mode the request body named: a mode only the daemon registry knew
  // (a hand-run `vectr restart --memory-only`) would otherwise never reach the
  // store, and `prune_dead()` deletes the whole registry record the moment the
  // process is gone — the next boot would then know nothing, emit no flag and
  // rebuild a memory-only workspace as a full re-index. The write is skipped when
  // the store already says exactly what was applied (no pointless disk writes).
  // Recording a `full` is a statement of fact, not a request: `full` still emits no
  // flag at all (see {@link modeStartFlags} / `VectrCliRunner.start`).
  const rememberAppliedMode = (
    workspace: string,
    applied: PersistedMode,
    remembered: PersistedMode | undefined,
    knownFromRegistry: PersistedMode | undefined,
  ): void => {
    // An explicit request-body boolean that contradicts the mode this plugin would
    // otherwise have inferred is said out loud, with the source named. The explicit
    // request still wins (precedence is unchanged); the warn exists because
    // promoting a memory-only workspace to `full` is the expensive direction, and
    // it used to happen in silence whenever the mode came from the registry and the
    // store had no record yet.
    // Saying it out loud is independent of writing it: an override that happens to
    // need no disk write is still an override the user should see.
    if (forcedMemoryOnly !== undefined) {
      const prior = knownFromRegistry ?? remembered
      if (prior !== undefined && prior !== applied) {
        deps.warn?.(knownFromRegistry !== undefined
          ? `vectr-client: explicit ${applied} mode overrides the daemon registry's ${prior} mode for ${workspace}`
            + (remembered === undefined ? ' (the mode store has no record for this workspace yet)' : '')
          : `vectr-client: explicit ${applied} mode overrides the remembered ${prior} mode for ${workspace}`)
      }
    }
    if (remembered === applied) return
    deps.recordMode?.(workspace, applied)
  }

  const readRegisteredEntries = (): CodebaseEntry[] => {
    try {
      if (deps.readCodebases !== undefined) return deps.readCodebases()
      if (deps.codebasesPath !== undefined) return loadCodebases(deps.codebasesPath)
    } catch (error) {
      deps.warn?.(`vectr-client: cannot load codebases (${String(error)}); registered-only start-all candidates skipped`)
    }
    return []
  }
  const updateRegisteredEntry = (slug: string, patch: { [K in keyof CodebaseEntry]?: CodebaseEntry[K] | undefined }): void => {
    try {
      if (deps.codebasesPath !== undefined) {
        updateCodebaseEntry(deps.codebasesPath, slug, patch)
        return
      }
      if (deps.readCodebases !== undefined && deps.writeCodebases !== undefined) {
        deps.writeCodebases(deps.readCodebases().map(e => {
          if (e.slug !== slug) return e
          const next: CodebaseEntry = { ...e }
          for (const [key, value] of Object.entries(patch)) {
            if (value === undefined) delete (next as unknown as Record<string, unknown>)[key]
            else (next as unknown as Record<string, unknown>)[key] = value
          }
          return next
        }))
      }
    } catch (error) {
      deps.warn?.(`vectr-client: could not update codebase metadata for ${slug}: ${String(error)}`)
    }
  }

  // One result per workspace: duplicate registry records for the same
  // directory (dead primary + live alternate) are one daemon decision, not
  // two — processing both would double-report and, worse, re-spawn after the
  // first record's spawn rewrote the registry.
  const handledWorkspaces = new Set<string>()
  for (const entry of sorted) {
    const workspaceKey = normalizeWorkspacePath(entry.workspace)
    if (handledWorkspaces.has(workspaceKey)) continue
    handledWorkspaces.add(workspaceKey)
    // Mode precedence: an explicit request-body boolean -> the mode recorded on
    // this registry entry -> the mode the plugin remembered for this workspace.
    // No mode is invented: a workspace with no record anywhere is started with
    // `vectr start`'s own default (no mode flag), exactly as before.
    const remembered = deps.modeLookup?.(workspaceKey)
    const mode = resolveStartMode({
      forcedMemoryOnly,
      registryMode: entry.mode,
      storedMode: remembered,
    })
    const extraRoots = entry.extra_roots

    try {
      // Re-read before probing: the sweep snapshot was taken once, but a
      // daemon started since (by the heal sweep or a prior apply) rewrote
      // instances.json with a live pid/port. Probing the stale record hits
      // the dead pid and spawns a duplicate on a new port, orphaning the
      // live daemon when the hash-keyed registry write overwrites it.
      let current: InstanceEntry = entry
      let freshInstances: InstancesFile | undefined = initialInstances
      let freshAttempted = false
      let freshReadFailed = false
      let freshError: unknown
      try {
        freshAttempted = true
        freshInstances = deps.readInstances()
        if (freshInstances !== undefined) {
          current = resolveInstanceExact(freshInstances, entry.workspace) ?? entry
        } else {
          // Registry file vanished: known-empty, not a failure.
          freshInstances = {}
        }
      } catch (error) {
        // FAIL-CLOSED: probe the snapshot below (a known-live alternate
        // still counts), but never spawn on an unknown fresh registry.
        freshReadFailed = true
        freshError = error
        freshInstances = initialInstances
        current = resolveInstanceExact(initialInstances, entry.workspace) ?? entry
        deps.warn?.(`vectr-client: cannot refresh daemon registry (${String(error)}); probing snapshot record for ${entry.workspace}`)
      }
      const before = await deps.probe(current)
      if (before.alive) {
        results.push({ workspace: entry.workspace, port: current.port, status: 'already-running' })
        continue
      }
      // The primary record is dead but another record for the same workspace
      // may be live on a different port; spawn only when NONE answers.
      // Reuse the fresh read above (same snapshot the probe used).
      const lookup = await liveInstanceForWorkspace(deps, entry.workspace, {
        // A failed fresh read is NOT a successful read of the snapshot: pass
        // `undefined` so the lookup probes the snapshot as a fallback and
        // still reports readFailed when nothing live is found.
        instances: freshReadFailed ? undefined : freshInstances,
        attempted: freshAttempted,
        readFailed: freshReadFailed,
        error: freshError,
        fallback: initialInstances,
      })
      if (lookup.readFailed) {
        results.push({
          workspace: entry.workspace,
          port: null,
          status: 'failed',
          error: `cannot refresh daemon registry (${String(lookup.error)}); refusing to spawn without a fresh registry read for ${entry.workspace}`,
        })
        continue
      }
      const alternate = lookup.instance
      // Any live record for this workspace — on ANY port, under ANY key,
      // including the same port the (transiently dead-probed) primary record
      // names — is already-running. Excluding the primary's port here let a
      // one-off probe miss fall through to `deps.start`, which spawns via
      // `vectr start --path` and duplicates the live daemon.
      if (alternate !== undefined) {
        results.push({ workspace: entry.workspace, port: alternate.port, status: 'already-running' })
        continue
      }

      // The applied mode is remembered FURTHER DOWN, only after this spawn is
      // proven alive. Recording it here — before `deps.start` — is the defect
      // this replaces: `{ memoryOnly: false }` against a store holding
      // `memory_only` wrote `full`, the daemon never came up, and the next boot
      // read `full` out of the store, emitted no flag, and re-indexed a workspace
      // the user had deliberately downgraded.
      const started = await deps.start({
        workspace: entry.workspace,
        memoryOnly: mode === 'memory_only',
        ...(mode === 'search_only' ? { searchOnly: true } : {}),
        ...(extraRoots !== undefined && extraRoots.length > 0 ? { extraRoots } : {}),
      })
      if (!started.ok) {
        results.push({
          workspace: entry.workspace,
          port: null,
          status: 'failed',
          error: started.error ?? `vectr start failed: ${started.stderr ?? 'no diagnostic'}`,
        })
        continue
      }

      // Re-probe the registry once: a successful `vectr start` may have moved
      // the daemon to a different free port, so the pre-start record is stale.
      const refreshed = resolveInstanceExact(deps.readInstances() ?? {}, entry.workspace) ?? entry
      const after = await deps.probe(refreshed)
      // Success is `started.ok && after.alive` — the spawn returned ok AND the
      // daemon answers the post-start probe. "Did not throw" is not success, and a
      // mode remembered from a spawn that never came up is worse than no mode at
      // all: it decides the next boot.
      if (after.alive) rememberAppliedMode(entry.workspace, mode, remembered, toPersistedMode(entry.mode))
      results.push(after.alive
        ? { workspace: entry.workspace, port: refreshed.port, status: 'started' }
        : {
            workspace: entry.workspace,
            port: refreshed.port ?? null,
            status: 'failed',
            error: `daemon did not answer the post-start probe (${after.reason ?? 'no reason reported'})`,
          })
    } catch (error) {
      results.push({ workspace: entry.workspace, port: null, status: 'failed', error: String(error) })
    }
  }

  // Malformed registry records are surfaced as failures, not dropped: a
  // workspace this sweep cannot even describe must not read as "nothing to do".
  for (const entry of raw.filter(e => !isValidInstanceEntry(e))) {
    results.push({
      workspace: typeof (entry as { workspace?: unknown }).workspace === 'string'
        ? String((entry as { workspace?: unknown }).workspace)
        : '(invalid registry entry)',
      port: null,
      status: 'failed',
      error: 'invalid registry entry: missing a non-empty workspace and a valid port',
    })
  }

  // Discovery-only candidates, appended after every registry entry (registry
  // wins a path clash so its recorded port is preserved) and sorted by path so
  // the tail is deterministic.
  const known = new Set(valid.map(entry => normalizeWorkspacePath(entry.workspace)))
  // Recorded `mode` per normalized workspace path, read from *every* registry
  // record — including the malformed records reported above, which are the
  // reason this map is not just the valid entries. A stopped daemon or a record
  // whose port went stale still carries the mode the user chose, and a
  // workspace in that situation lands here rather than in the registry sweep.
  // Dropping the mode is how a memory-only workspace came back as full.
  const recordedModes = new Map<string, string>()
  for (const entry of raw) {
    const path = (entry as { workspace?: unknown }).workspace
    const mode = (entry as { mode?: unknown }).mode
    if (typeof path !== 'string' || path.trim() === '') continue
    if (typeof mode !== 'string' || mode.trim() === '') continue
    const key = normalizeWorkspacePath(path)
    if (!recordedModes.has(key)) recordedModes.set(key, mode)
  }
  // Registered-only local codebases: present in vectr-codebases.json but with
  // no instances.json record (pruned after a crash, or never spawned). The
  // registry + discovery sweeps above cannot see them, so they were invisible
  // to start-all even though the user registered them. Deduped against the
  // registry sweep by daemon directory (`entry.path`), not `entry.workspace`.
  const registeredCandidates: Array<{ entry: CodebaseEntry, workspace: string }> = []
  {
    const seenRegistered = new Set<string>()
    const byDir = readRegisteredEntries()
      .filter(e => e.type === 'local')
      .map(e => ({ entry: e, workspace: daemonDirectoryOf(e) ?? '' }))
      .filter(({ workspace }) => workspace.trim() !== '')
      .sort((a, b) => normalizeWorkspacePath(a.workspace).localeCompare(normalizeWorkspacePath(b.workspace)))
    for (const candidate of byDir) {
      const key = normalizeWorkspacePath(candidate.workspace)
      if (known.has(key) || seenRegistered.has(key)) continue
      seenRegistered.add(key)
      known.add(key)
      registeredCandidates.push(candidate)
    }
  }
  for (const { entry: regEntry, workspace } of registeredCandidates) {
    const remembered = deps.modeLookup?.(workspace)
    const mode = resolveStartMode({
      forcedMemoryOnly,
      registryMode: recordedModes.get(workspace),
      storedMode: remembered,
    })
    try {
      // Probe the recorded port BEFORE the directory check (same order as
      // healLocalCodebase): the daemon may be up without a registry record
      // (started by hand), and a directory deleted after registration must
      // not make a live daemon read as 'no such workspace directory' or
      // trigger a respawn. Only a dead recorded port falls through to the
      // existence check below.
      if (typeof regEntry.localPort === 'number') {
        const before = await deps.probe({ workspace, port: regEntry.localPort, host: DEFAULT_HOST })
        if (before.alive) {
          results.push({ workspace, port: regEntry.localPort, status: 'already-running' })
          updateRegisteredEntry(regEntry.slug, { status: 'up', error: undefined })
          continue
        }
      }
      let stat: ReturnType<typeof statSync> | undefined
      try {
        stat = statSync(workspace, { throwIfNoEntry: false })
      } catch (error) {
        const message = `no such workspace directory: ${workspace} (${String(error)})`
        results.push({ workspace, port: null, status: 'failed', error: message })
        updateRegisteredEntry(regEntry.slug, { status: 'error', error: message })
        continue
      }
      if (stat === undefined || !stat.isDirectory()) {
        const message = `no such workspace directory: ${workspace}`
        results.push({ workspace, port: null, status: 'failed', error: message })
        updateRegisteredEntry(regEntry.slug, { status: 'error', error: message })
        continue
      }
      // A registry record may have appeared since the initial snapshot.
      let fresh: InstanceEntry | undefined
      let freshInstances: InstancesFile | undefined
      let freshAttempted = false
      let freshReadFailed = false
      let freshError: unknown
      try {
        freshAttempted = true
        freshInstances = deps.readInstances()
        if (freshInstances !== undefined) fresh = resolveInstanceExact(freshInstances, workspace)
      } catch (error) {
        freshReadFailed = true
        freshError = error
        deps.warn?.(`vectr-client: cannot refresh daemon registry (${String(error)}); refusing to start registered workspace ${workspace}`)
      }
      if (fresh !== undefined && (await deps.probe(fresh)).alive) {
        results.push({ workspace, port: fresh.port, status: 'already-running' })
        updateRegisteredEntry(regEntry.slug, { status: 'up', localPort: fresh.port, error: undefined })
        continue
      }
      const lookup = await liveInstanceForWorkspace(deps, workspace, {
        instances: freshInstances,
        attempted: freshAttempted,
        readFailed: freshReadFailed,
        error: freshError,
        fallback: initialInstances,
      })
      if (lookup.readFailed) {
        const message = `cannot refresh daemon registry (${String(lookup.error)}); refusing to spawn without a fresh registry read for ${workspace}`
        results.push({ workspace, port: null, status: 'failed', error: message })
        updateRegisteredEntry(regEntry.slug, { status: 'error', error: message })
        continue
      }
      if (lookup.instance !== undefined) {
        results.push({ workspace, port: lookup.instance.port, status: 'already-running' })
        updateRegisteredEntry(regEntry.slug, { status: 'up', localPort: lookup.instance.port, error: undefined })
        continue
      }
      const started = await deps.start({
        workspace,
        memoryOnly: mode === 'memory_only',
        ...(mode === 'search_only' ? { searchOnly: true } : {}),
      })
      if (!started.ok) {
        const message = started.error ?? `vectr start failed: ${started.stderr ?? 'no diagnostic'}`
        results.push({ workspace, port: null, status: 'failed', error: message })
        updateRegisteredEntry(regEntry.slug, { status: 'error', error: message })
        continue
      }
      const refreshed = resolveInstanceExact(deps.readInstances() ?? {}, workspace)
      if (refreshed === undefined) {
        const message = 'daemon started but no registry entry was recorded for the workspace'
        results.push({ workspace, port: null, status: 'failed', error: message })
        updateRegisteredEntry(regEntry.slug, { status: 'error', error: message })
        continue
      }
      const after = await deps.probe(refreshed)
      if (after.alive) {
        rememberAppliedMode(workspace, mode, remembered, toPersistedMode(recordedModes.get(workspace)))
        results.push({ workspace, port: refreshed.port, status: 'started' })
        updateRegisteredEntry(regEntry.slug, { status: 'up', localPort: refreshed.port, error: undefined })
      } else {
        const message = `daemon did not answer the post-start probe (${after.reason ?? 'no reason reported'})`
        results.push({ workspace, port: refreshed.port, status: 'failed', error: message })
        updateRegisteredEntry(regEntry.slug, { status: 'error', localPort: refreshed.port, error: message })
      }
    } catch (error) {
      results.push({ workspace, port: null, status: 'failed', error: String(error) })
      updateRegisteredEntry(regEntry.slug, { status: 'error', error: String(error) })
    }
  }

  const extras = discovered
    .filter(root => typeof root?.workspace === 'string' && root.workspace.trim() !== '')
    .map(root => normalizeWorkspacePath(root.workspace))
    .filter((workspace) => {
      if (known.has(workspace)) return false
      known.add(workspace)
      return true
    })
    .sort((a, b) => a.localeCompare(b))

  for (const workspace of extras) {
    // Same precedence as the registry sweep: explicit request-body boolean ->
    // mode recorded anywhere in the registry for this path (including a record
    // whose daemon is dead — that is the whole reason `recordedModes` exists) ->
    // the plugin mode store -> nothing remembered, so no flag and `full`.
    const remembered = deps.modeLookup?.(workspace)
    const mode = resolveStartMode({
      forcedMemoryOnly,
      registryMode: recordedModes.get(workspace),
      storedMode: remembered,
    })
    try {
      const stat = statSync(workspace, { throwIfNoEntry: false })
      if (stat === undefined || !stat.isDirectory()) {
        results.push({ workspace, port: null, status: 'failed', error: `no such workspace directory: ${workspace}` })
        continue
      }
    } catch (error) {
      // Unreadable/ENOTDIR paths are reported, never silently skipped.
      results.push({
        workspace,
        port: null,
        status: 'failed',
        error: `no such workspace directory: ${workspace} (${String(error)})`,
      })
      continue
    }

    try {
      // Probe before starting, like the registry sweep: a daemon may have
      // been started for this workspace since the initial snapshot (the
      // extras list was filtered against that snapshot), and spawning again
      // would orphan it. A live fresh record is reported already-running.
      let fresh: InstanceEntry | undefined
      let freshInstances: InstancesFile | undefined
      let freshAttempted = false
      let freshReadFailed = false
      let freshError: unknown
      try {
        freshAttempted = true
        freshInstances = deps.readInstances()
        if (freshInstances !== undefined) fresh = resolveInstanceExact(freshInstances, workspace)
      } catch (error) {
        // FAIL-CLOSED: a fresh registry that cannot be read may already
        // contain a live daemon for this discovered workspace; spawning
        // without that liveness check is exactly the duplicate-spawn path.
        freshReadFailed = true
        freshError = error
        deps.warn?.(`vectr-client: cannot refresh daemon registry (${String(error)}); refusing to start discovered workspace ${workspace}`)
      }
      if (fresh !== undefined && (await deps.probe(fresh)).alive) {
        results.push({ workspace, port: fresh.port, status: 'already-running' })
        continue
      }
      const lookup = await liveInstanceForWorkspace(deps, workspace, {
        instances: freshInstances,
        attempted: freshAttempted,
        readFailed: freshReadFailed,
        error: freshError,
        fallback: initialInstances,
      })
      if (lookup.readFailed) {
        results.push({
          workspace,
          port: null,
          status: 'failed',
          error: `cannot refresh daemon registry (${String(lookup.error)}); refusing to spawn without a fresh registry read for ${workspace}`,
        })
        continue
      }
      const alternate = lookup.instance
      // Same-port live records count too: the primary record's port is not
      // evidence of death once any record for the workspace answers.
      if (alternate !== undefined) {
        results.push({ workspace, port: alternate.port, status: 'already-running' })
        continue
      }
      const started = await deps.start({
        workspace,
        memoryOnly: mode === 'memory_only',
        ...(mode === 'search_only' ? { searchOnly: true } : {}),
      })
      if (!started.ok) {
        results.push({
          workspace,
          port: null,
          status: 'failed',
          error: started.error ?? `vectr start failed: ${started.stderr ?? 'no diagnostic'}`,
        })
        continue
      }

      const refreshed = resolveInstanceExact(deps.readInstances() ?? {}, workspace)
      if (refreshed === undefined) {
        results.push({
          workspace,
          port: null,
          status: 'failed',
          error: 'daemon started but no registry entry was recorded for the workspace',
        })
        continue
      }
      const after = await deps.probe(refreshed)
      if (after.alive) rememberAppliedMode(workspace, mode, remembered, toPersistedMode(recordedModes.get(workspace)))
      results.push(after.alive
        ? { workspace, port: refreshed.port, status: 'started' }
        : {
            workspace,
            port: refreshed.port,
            status: 'failed',
            error: `daemon did not answer the post-start probe (${after.reason ?? 'no reason reported'})`,
          })
    } catch (error) {
      results.push({ workspace, port: null, status: 'failed', error: String(error) })
    }
  }

  const started = results.filter(r => r.status === 'started').length
  const alreadyRunning = results.filter(r => r.status === 'already-running').length
  const failed = results.filter(r => r.status === 'failed').length
  // Per-workspace failures must not be observable only as a count: a caller
  // that logs the aggregate (the boot sweep) would otherwise lose the
  // workspace and the real error. The `results` array already carries them
  // for API callers; this mirrors each failure to the warn sink too.
  for (const result of results) {
    if (result.status === 'failed') {
      deps.warn?.(`vectr-client: startAllDaemons failed for ${result.workspace}: ${result.error ?? 'unknown error'}`)
    }
  }
  return { ok: failed === 0, started, alreadyRunning, failed, results }
}

/** Response body of `POST /api/vectr/daemons/start`. */
export interface StartOneResponse {
  ok: boolean
  /** Registry port of the workspace's daemon; present on success and on a 409 "already running". */
  port?: number
  pid?: number
  /** Real failure text; present only when `ok` is false. */
  error?: string
}

/**
 * First LIVE registry record for exactly `workspace` among ALL records, not
 * just the hash-keyed primary: a dead/stale primary plus a live record under
 * a foreign key must read as already-running, never as a spawn trigger.
 *
 * Tri-state, fail-closed: `instance` when a record answers, `readFailed`
 * (with the read error) when the registry could not be read fresh — callers
 * must then NOT spawn, even when `instance` is absent. When a fresh read
 * failed but a `fallback` snapshot is supplied, the snapshot records are
 * still probed (a known-live alternate counts) and only then is the failure
 * reported.
 *
 * Reuse detection is HTTP/workspace authoritative, not pid authoritative:
 * records are probed with the pid stripped, so a stale/dead pid in the
 * registry cannot hide a daemon that still answers `/v1/status` for this
 * workspace (the same criterion as `findLiveLocalInstance`'s post-start probe).
 * Every record is probed — dedupe is by (host, port, pid), never port
 * alone — and only valid integer ports are probed.
 */
async function liveInstanceForWorkspace(
  deps: StartAllDeps,
  workspace: string,
  preRead?: {
    readonly instances: InstancesFile | undefined
    readonly attempted: boolean
    readonly readFailed?: boolean
    readonly error?: unknown
    readonly fallback?: InstancesFile
  },
): Promise<{ instance?: InstanceEntry; readFailed?: boolean; error?: unknown }> {
  let instances: InstancesFile | undefined
  let readFailed = false
  let readError: unknown
  if (preRead?.attempted) {
    if (preRead.instances !== undefined) {
      instances = preRead.instances
    } else if (preRead.readFailed) {
      readFailed = true
      readError = preRead.error
      instances = preRead.fallback
    } else {
      instances = undefined // known-empty (registry file absent)
    }
  } else {
    try {
      instances = deps.readInstances()
    } catch (error) {
      return { readFailed: true, error }
    }
  }
  if (instances === undefined) return readFailed ? { readFailed: true, error: readError } : {}
  const wanted = normalizeWorkspacePath(workspace)
  if (wanted === '') return readFailed ? { readFailed: true, error: readError } : {}
  const seen = new Set<string>()
  const candidates = Object.values(instances)
    .filter((record) => typeof record?.workspace === 'string' && isValidTcpPort(record?.port) && normalizeWorkspacePath(record.workspace) === wanted)
    .sort((a, b) => a.port - b.port)
  for (const record of candidates) {
    const key = `${record.host ?? DEFAULT_HOST}:${record.port}:${record.pid ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    try {
      // Strip the pid (delete, not `pid: undefined`, under
      // exactOptionalPropertyTypes) so the probe is HTTP/workspace
      // authoritative instead of pid authoritative.
      const probeRecord: InstanceEntry = { ...record }
      delete probeRecord.pid
      if ((await deps.probe(probeRecord)).alive) return { instance: record }
    } catch (error) {
      deps.warn?.(`vectr-client: live-instance probe failed for ${record.workspace}:${record.port} (${String(error)})`)
    }
  }
  return readFailed ? { readFailed: true, error: readError } : {}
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
export async function startDaemonForWorkspace(
  deps: StartAllDeps,
  body: unknown,
): Promise<{ status: number; body: StartOneResponse }> {
  const requested = (body as { workspace?: unknown } | null | undefined)?.workspace
  if (typeof requested !== 'string' || requested.trim() === '') {
    return { status: 400, body: { ok: false, error: 'workspace must be a non-empty absolute path' } }
  }
  const workspace = requested.trim()
  if (!isAbsolute(workspace)) {
    return { status: 400, body: { ok: false, error: 'workspace must be a non-empty absolute path' } }
  }
  try {
    if (!statSync(workspace).isDirectory()) {
      return { status: 400, body: { ok: false, error: `no such workspace directory: ${workspace}` } }
    }
  } catch (error) {
    // ENOENT/ENOTDIR (and an unreadable parent) all mean "not a workspace we can serve".
    return {
      status: 400,
      body: { ok: false, error: `no such workspace directory: ${workspace} (${String(error)})` },
    }
  }

  try {
    // One registry read feeds both the mode lookup and the live check: a
    // throwing read propagates to the 500 below instead of spawning blind.
    const initialInstances = deps.readInstances() ?? {}
    const existing = resolveInstanceExact(initialInstances, workspace)
    // Check EVERY record for the workspace, not only the hash-keyed primary:
    // a dead primary plus a live alternate record must still be a conflict.
    const lookup = await liveInstanceForWorkspace(deps, workspace, { instances: initialInstances, attempted: true })
    if (lookup.readFailed) {
      return { status: 500, body: { ok: false, error: `cannot read daemon registry (${String(lookup.error)}); refusing to spawn for ${workspace}` } }
    }
    if (lookup.instance !== undefined) {
      // Already running: reported as a conflict, never as a second daemon.
      return {
        status: 409,
        body: { ok: false, error: `daemon already running for ${workspace}`, port: lookup.instance.port },
      }
    }

    // Mode precedence, exactly as in the start-all sweep: the live registry
    // record first, then the mode the plugin remembered for this workspace (the
    // record is gone by the time a pruned workspace reaches here), then nothing.
    const mode = resolveStartMode({
      registryMode: existing?.mode,
      storedMode: deps.modeLookup?.(normalizeWorkspacePath(workspace)),
    })
    const started = await deps.start({
      workspace,
      ...(mode === 'memory_only' ? { memoryOnly: true } : {}),
      ...(mode === 'search_only' ? { searchOnly: true } : {}),
    })
    if (!started.ok) {
      return {
        status: 500,
        body: {
          ok: false,
          error: started.error ?? `vectr start failed: ${started.stderr ?? 'no diagnostic'}`,
        },
      }
    }

    const refreshed = resolveInstanceExact(deps.readInstances() ?? {}, workspace)
    if (refreshed === undefined) {
      return {
        status: 500,
        body: { ok: false, error: 'daemon started but no registry entry was recorded for the workspace' },
      }
    }
    const after = await deps.probe(refreshed)
    if (!after.alive) {
      return {
        status: 500,
        body: {
          ok: false,
          error: `daemon did not answer the post-start probe (${after.reason ?? 'no reason reported'})`,
        },
      }
    }
    return {
      status: 200,
      body: { ok: true, port: refreshed.port, ...(refreshed.pid !== undefined ? { pid: refreshed.pid } : {}) },
    }
  } catch (error) {
    return { status: 500, body: { ok: false, error: String(error) } }
  }
}

/**
 * Production workspace discovery: DSH's own registry file, read best-effort.
 * One construction for both consumers (management table + start-all sweep) so
 * the two can never disagree about which workspaces exist.
 */
function defaultWorkspaceDiscovery(ctx: Context): () => DiscoveredWorkspace[] {
  return () => discoverWorkspaceRoots(
    DEFAULT_DSH_WORKSPACE_FILE,
    error => ctx.logger.warn(`vectr-client: workspace discovery failed: ${String(error)}`),
  )
}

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
export function buildStartAllDeps(
  ctx: Context,
  instancesPath: string,
  config: Required<Config>,
): StartAllDeps {
  const cliRunner = new VectrCliRunner({
    cliPath: config.cliPath || undefined,
    timeoutMs: config.cliTimeoutMs,
  })
  const modesPath = config.modesPath ?? DEFAULT_MODES_FILE
  return {
    readInstances: () => readInstancesFile(ctx, instancesPath),
    probe: entry => diagnoseDaemon(entry, {
      httpProbe: fetchStatus,
      httpTimeoutMs: config.daemonHttpTimeoutMs ?? DEFAULT_DAEMON_HTTP_TIMEOUT_MS,
      tcpTimeoutMs: config.daemonTcpTimeoutMs ?? DEFAULT_TCP_TIMEOUT_MS,
    }),
    start: options => cliRunner.start(options),
    discover: defaultWorkspaceDiscovery(ctx),
    warn: message => ctx.logger.warn(message),
    modeLookup: workspace => lookupMode(modesPath, workspace),
    recordMode: (workspace, mode) => {
      if (!writeMode(modesPath, workspace, mode)) {
        ctx.logger.warn(`vectr-client: could not persist ${mode} mode for ${workspace} in ${modesPath}`)
      }
    },
    codebasesPath: config.codebasesPath,
    readCodebases: () => loadCodebases(config.codebasesPath),
    writeCodebases: entries => saveCodebases(config.codebasesPath, entries),
  }
}

export function registerManagementRoutes(
  ctx: Context,
  instancesPath: string,
  config: Required<Config>,
  startAllDeps?: StartAllDeps,
  /**
   * Workspace discovery source for the console table and the start-all sweep
   * (production: DSH's own registry). Injected so tests drive a temp fixture and
   * never read `$HOME`.
   */
  discover: () => DiscoveredWorkspace[] = defaultWorkspaceDiscovery(ctx),
): void {
  // `webServer` is provided by the host; in headless/unit contexts it may be
  // absent. `ctx.get` returns undefined (rather than throwing) so the plugin
  // still loads and the MCP-binding path keeps working without the console
  // routes. The host registration is re-attempted on the next apply only if the
  // service appears, which in practice means a host restart (documented).
  const webServer = ctx.get('webServer')
  if (webServer === undefined) {
    ctx.logger.warn('vectr-client: webServer service unavailable; skipping /api/vectr/* management routes')
    return
  }
  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: '/api/vectr/workspaces',
    handler: async (_req, res) => {
      try {
        const views = await scanWorkspaces(ctx, instancesPath, {
          statusTimeoutMs: config.daemonHttpTimeoutMs,
          discover,
          codebasesPath: config.codebasesPath,
        })
        sendJson(res, 200, views)
      } catch (error) {
        sendJson(res, 500, { error: String(error) })
      }
    },
  }), 'vectr-client: GET /api/vectr/workspaces')

  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: '/api/vectr/trigger-index',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'method not allowed' })
        return
      }
      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch (error) {
        sendJson(res, 400, { error: String(error) })
        return
      }
      const target = body as { port?: number; workspace?: string }
      const instances = readInstancesFile(ctx, instancesPath)
      if (instances === undefined) {
        sendJson(res, 404, { ok: false, error: 'no vectr daemon registry found' })
        return
      }
      let entry = undefined
      if (typeof target.port === 'number') {
        entry = Object.values(instances).find(e => e.port === target.port)
      } else if (typeof target.workspace === 'string') {
        entry = Object.values(instances).find(e => e.workspace === target.workspace)
      }
      if (entry === undefined) {
        sendJson(res, 404, { ok: false, error: 'no daemon matches the requested port/workspace' })
        return
      }
      // Reuse the shared /v1/status probe (fetchStatus) with the configured
      // timeout so a hung daemon cannot block this route (M2). Same probe the
      // liveness gate uses; never hand-roll fetch here.
      const status = await fetchStatus(entry, config.daemonHttpTimeoutMs ?? DEFAULT_DAEMON_HTTP_TIMEOUT_MS)
      const result = await triggerIndex(entry, status !== undefined ? { status } : {})
      sendJson(res, result.ok ? 200 : 409, result)
    },
  }), 'vectr-client: POST /api/vectr/trigger-index')

  // One-click start-all: POST /api/vectr/daemons/start-all -> start the daemon
  // of every registered or DSH-discovered workspace that is not already
  // answering. Runs under the existing process-wide local-daemon lock
  // (codebases.ts `withLocalDaemonLock`) so this sweep cannot race the codebase
  // manager's own starts on free-port discovery; the sweep itself is sequential
  // (see `startAllDaemons`). The injected `discover` also feeds the built deps:
  // the console table and the sweep must see the same workspace set.
  const deps = startAllDeps ?? { ...buildStartAllDeps(ctx, instancesPath, config), discover }
  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: '/api/vectr/daemons/start-all',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'method not allowed' })
        return
      }
      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch (error) {
        sendJson(res, 400, { ok: false, error: `Invalid JSON body: ${String(error)}` })
        return
      }
      try {
        sendJson(res, 200, await withLocalDaemonLock(() => startAllDaemons(deps, body)))
      } catch (error) {
        sendJson(res, 500, { ok: false, error: String(error) })
      }
    },
  }), 'vectr-client: POST /api/vectr/daemons/start-all')

  // Per-workspace start: POST /api/vectr/daemons/start body `{ workspace }` ->
  // spawn the daemon of one known workspace, including one discovery listed but
  // that has never run. Same lock and same injected deps as the start-all sweep
  // so a per-workspace start cannot race it on free-port discovery.
  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: '/api/vectr/daemons/start',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'method not allowed' })
        return
      }
      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch (error) {
        sendJson(res, 400, { ok: false, error: `Invalid JSON body: ${String(error)}` })
        return
      }
      try {
        const result = await withLocalDaemonLock(() => startDaemonForWorkspace(deps, body))
        sendJson(res, result.status, result.body)
      } catch (error) {
        sendJson(res, 500, { ok: false, error: String(error) })
      }
    },
  }), 'vectr-client: POST /api/vectr/daemons/start')
}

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
export function buildCodebaseDeps(
  ctx: Context,
  secretsPath: string,
  modesPath?: string,
  options?: {
    /** Per-spawn timeout (default `DEFAULT_CLI_TIMEOUT_MS`); on expiry SIGTERM, then SIGKILL after `spawnKillGraceMs`. */
    spawnTimeoutMs?: number
    /** Grace between SIGTERM and SIGKILL on timeout/kill (default 2000ms). */
    spawnKillGraceMs?: number
    /** Post-start probe wired into `CodebaseDeps.postStartProbe`. */
    postStartProbe?: DaemonAliveProbe
    /** Post-start readiness probe wired into `CodebaseDeps.postStartReadinessProbe`. */
    postStartReadinessProbe?: DaemonReadinessProbe
    /** `instances.json` path for the pre-spawn reuse check (`CodebaseDeps.readInstances`). */
    instancesPath?: string
  },
): {
    spawnRunner: SpawnRunner
    sshRunner: SshRunner
    credStore: CredentialStore
    warn: (message: string) => void
    modeLookup?: (dir: string) => PersistedMode | undefined
    postStartProbe?: DaemonAliveProbe
    postStartReadinessProbe?: DaemonReadinessProbe
    readInstances?: () => InstancesFile | undefined
  } {
  const spawnTimeoutMs = options?.spawnTimeoutMs ?? DEFAULT_CLI_TIMEOUT_MS
  const spawnKillGraceMs = options?.spawnKillGraceMs ?? 2_000
  const spawnRunner: SpawnRunner = (command, args) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false
    let timeoutTimer: NodeJS.Timeout | undefined
    let killTimer: NodeJS.Timeout | undefined
    child.stdout?.on('data', (d: Buffer) => { stdout += d.toString() })
    child.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
    const clearTimers = (): void => {
      if (timeoutTimer !== undefined) { clearTimeout(timeoutTimer); timeoutTimer = undefined }
      if (killTimer !== undefined) { clearTimeout(killTimer); killTimer = undefined }
    }
    const killWithEscalation = (): void => {
      if (settled) return
      try { child.kill('SIGTERM') } catch { /* already gone */ }
      if (killTimer === undefined) {
        killTimer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* already gone */ } }, spawnKillGraceMs)
        killTimer.unref?.()
      }
    }
    const promise = new Promise<{ code: number; stdout: string; stderr: string; signal: NodeJS.Signals | null }>((resolveExit) => {
      const settle = (value: { code: number; stdout: string; stderr: string; signal: NodeJS.Signals | null }): void => {
        if (settled) return
        settled = true
        clearTimers()
        resolveExit(value)
      }
      child.on('error', (err) => { settle({ code: 1, stdout, stderr: `${stderr}\n${String(err)}`, signal: null }) })
      // F2: capture the signal so success gating can distinguish a clean exit
      // from a kill (a signaled "exit" is not a success).
      child.on('close', (code, signal) => { settle({ code: code ?? 1, stdout, stderr, signal }) })
    })
    // Bounded spawn: a hung `vectr start` / ssh must not hold
    // `withLocalDaemonLock` forever. SIGTERM first (clean shutdown), SIGKILL
    // after the grace window; the timeout is annotated on stderr so callers
    // that surface stderr (startLocalDaemon) report the cause.
    timeoutTimer = setTimeout(() => {
      stderr += `\nspawn timeout after ${spawnTimeoutMs}ms: SIGTERM, then SIGKILL after ${spawnKillGraceMs}ms`
      killWithEscalation()
    }, spawnTimeoutMs)
    timeoutTimer.unref?.()
    return {
      promise,
      kill() {
        killWithEscalation()
      },
    } satisfies SpawnHandle
  }
  const sshRunner: SshRunner = (args, auth) => {
    if (auth?.password !== undefined) {
      // Password-auth hosts: feed the password to sshpass via a 0600 temp file
      // (`-f`) so the plaintext never lands in argv (visible in `ps` /proc) or
      // the process environment. The file is unlinked once the ssh process has
      // exited (success or failure); the file is written before spawn so sshpass
      // can read it at startup. Key-auth hosts (auth absent) run plain `ssh`.
      const passFile = join(tmpdir(), `vectr-sshpass-${process.pid}-${randomBytes(6).toString('hex')}`)
      writeFileSync(passFile, auth.password, { mode: 0o600 })
      try {
        const handle = spawnRunner('sshpass', ['-f', passFile, 'ssh',
          '-o', 'PreferredAuthentications=password', '-o', 'PubkeyAuthentication=no', ...args])
        void handle.promise.finally(() => {
          try { rmSync(passFile) } catch {
            // best-effort cleanup; a stale 0600 temp file only holds a password.
          }
        })
        return handle
      } catch (err) {
        // spawnRunner threw synchronously (illegal cwd/option, ENOENT, …) before
        // any child existed, so the `finally` above never registered. The temp
        // file already holds the plaintext password, so remove it now instead of
        // leaking a 0600 secret into /tmp, then propagate the original error.
        try { rmSync(passFile) } catch {
          // best-effort; nothing more we can do here.
        }
        throw err
      }
    }
    return spawnRunner('ssh', args)
  }

  const hostCreds = ctx.get('credentials') as
    | { set: (ref: string, v: string) => Promise<void>; unset: (ref: string) => Promise<void>; resolve: (ref: string) => Promise<{ value: string } | undefined> }
    | undefined
  let credStore: CredentialStore
  if (hostCreds !== undefined) {
    credStore = {
      set: (ref, value) => hostCreds.set(ref, value),
      get: (ref) => hostCreds.resolve(ref).then((r) => r?.value),
      unset: (ref) => hostCreds.unset(ref),
    }
  } else {
    credStore = new FileCredentialStore(secretsPath)
  }

  return {
    spawnRunner,
    sshRunner,
    credStore,
    // (c) warn sink: findFreePort's preferred-port-migration warning surfaces
    // in the host log instead of being silently swallowed inside the module.
    warn: (message: string) => {
      ctx.logger?.warn?.(message)
    },
    // Mode persistence: keyed on the daemon directory, the same key
    // `startLocalDaemon` derives. No store path -> no lookup -> no mode flag.
    ...(modesPath !== undefined
      ? { modeLookup: (dir: string) => lookupMode(modesPath, dir) }
      : {}),
    ...(options?.postStartProbe !== undefined ? { postStartProbe: options.postStartProbe } : {}),
    ...(options?.postStartReadinessProbe !== undefined ? { postStartReadinessProbe: options.postStartReadinessProbe } : {}),
    // Fresh registry read for the pre-spawn reuse check; readInstancesFile
    // throws on a corrupt file and findLiveLocalInstance propagates that
    // (fail-closed: no spawn on an unreadable registry).
    ...(options?.instancesPath !== undefined
      ? { readInstances: () => readInstancesFile(ctx, options.instancesPath as string) }
      : {}),
  }
}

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
export function slugFromPathname(pathname: string): string {
  // C3 asked to drop `?? ''`, but this repo enables `noUncheckedIndexedAccess`,
  // so `String.split(...)[0]` is typed `string | undefined`; the coalesce is
  // load-bearing (an empty array access must resolve to `''`), not redundant.
  return decodeURIComponent(pathname.replace('/api/vectr/codebases/', '')).split('/')[0] ?? ''
}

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
export function registerCodebaseRoutes(
  ctx: Context,
  codebasesPath: string,
  secretsPath: string,
  instancesPath: string = DEFAULT_INSTANCES_FILE,
  config?: {
    daemonHttpTimeoutMs?: number
    daemonTcpTimeoutMs?: number
    modesPath?: string
    /** Per-spawn timeout for `vectr start` (default `DEFAULT_CLI_TIMEOUT_MS`). */
    cliTimeoutMs?: number
  },
): void {
  const webServer = ctx.get('webServer')
  if (webServer === undefined) {
    ctx.logger.warn('vectr-client: webServer service unavailable; skipping /api/vectr/codebases* routes')
    return
  }
  // Same production wiring as the startup-heal path in `apply`: the manual
  // start route must gate `status: 'up'` on a post-start probe of the freshly
  // bound port, and `vectr start` must be bounded by the configured CLI
  // timeout — otherwise a spawn that reports a port but never answers is
  // persisted as `up` (the bilibili-tv failure) and a hung spawn holds the
  // local-daemon lock indefinitely.
  const deps = buildCodebaseDeps(ctx, secretsPath, config?.modesPath, {
    ...(config?.cliTimeoutMs !== undefined ? { spawnTimeoutMs: config.cliTimeoutMs } : {}),
    postStartProbe: daemonAliveProbe(ctx, {
      daemonHttpTimeoutMs: config?.daemonHttpTimeoutMs ?? DEFAULT_DAEMON_HTTP_TIMEOUT_MS,
      daemonTcpTimeoutMs: config?.daemonTcpTimeoutMs ?? DEFAULT_DAEMON_TCP_TIMEOUT_MS,
    }),
    postStartReadinessProbe: daemonReadinessProbe(ctx, {
      daemonHttpTimeoutMs: config?.daemonHttpTimeoutMs ?? DEFAULT_DAEMON_HTTP_TIMEOUT_MS,
    }),
    instancesPath,
  })
  const httpTimeoutMs = config?.daemonHttpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS

  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: '/api/vectr/codebases',
    handler: async (req, res) => {
      if (req.method === 'GET') {
        try {
          const url = new URL(req.url ?? '', 'http://localhost')
          const wsFilter = url.searchParams.get('workspace') ?? undefined
          let list = loadCodebases(codebasesPath).map(stripSecret)
          // 阶段1: optional `?workspace=` scoping for the workspace console.
          if (wsFilter !== undefined) {
            list = list.filter(e => e.workspace === wsFilter)
          }

          // Prepend Primary codebase for non-memory_only workspaces that have mounted codebases
          let instances: InstancesFile | undefined
          try {
            instances = readInstancesFile(ctx, instancesPath)
          } catch {
            // ignore
          }
          if (wsFilter !== undefined) {
            const inst = instances ? resolveInstance(instances, wsFilter) : undefined
            const isMemoryOnly = inst ? (inst.mode === 'memory_only' || inst.mode === 'memory-only') : false
            if (!isMemoryOnly && list.length > 0 && !list.some(e => e.isPrimary || isSystemPrimarySlug(e.slug))) {
              const isListening = inst?.port ? await isPortListening(inst.host ?? '127.0.0.1', inst.port, 300) : false
              list = [
                {
                  id: `primary:${wsFilter}`,
                  slug: 'primary',
                  type: 'local',
                  path: wsFilter,
                  workspace: wsFilter,
                  serverName: `primary_${wsFilter}`,
                  status: isListening ? 'up' : 'down',
                  isPrimary: true,
                },
                ...list,
              ]
            }
          } else {
            const workspacesWithEntries = new Set<string>()
            for (const item of list) {
              if (item.workspace && item.workspace !== UNASSIGNED_WORKSPACE) {
                workspacesWithEntries.add(item.workspace)
              }
            }
            const primaries: typeof list = []
            for (const ws of workspacesWithEntries) {
              const inst = instances ? resolveInstance(instances, ws) : undefined
              const isMemoryOnly = inst ? (inst.mode === 'memory_only' || inst.mode === 'memory-only') : false
              const alreadyHasPrimary = list.some(
                e => e.workspace === ws && (e.isPrimary || isSystemPrimarySlug(e.slug)),
              )
              if (!isMemoryOnly && !alreadyHasPrimary) {
                const wsKey = createHash('sha256').update(ws).digest('hex').slice(0, WORKSPACE_KEY_LENGTH)
                // Multi-workspace global listing: avoid pushing identical slug 'primary'
                const slug = workspacesWithEntries.size > 1 ? `primary-${wsKey}` : 'primary'
                const isListening = inst?.port ? await isPortListening(inst.host ?? '127.0.0.1', inst.port, 300) : false
                primaries.push({
                  id: `primary:${ws}`,
                  slug,
                  type: 'local',
                  path: ws,
                  workspace: ws,
                  serverName: `primary_${wsKey}`,
                  status: isListening ? 'up' : 'down',
                  isPrimary: true,
                })
              }
            }
            if (primaries.length > 0) {
              list = [...primaries, ...list]
            }
          }

          sendJson(res, 200, list)
        } catch (error) {
          sendJson(res, 500, { error: String(error) })
        }
        return
      }
      if (req.method === 'POST') {
        let body: unknown
        try {
          body = await readJsonBody(req)
        } catch (error) {
          sendJson(res, 400, { error: String(error) })
          return
        }
        const spec = body as CodebaseSpec
        if (spec && typeof spec === 'object') {
          const rawPath = spec.path || (spec as unknown as { remotePath?: string }).remotePath
          if (rawPath && typeof rawPath === 'string') {
            spec.path = rawPath.trim()
          }
          if (!spec.auth && spec.password) {
            spec.auth = 'password'
          }
        }
        try {
          const entry = await createCodebase(deps, codebasesPath, spec)
          sendJson(res, 201, stripSecret(entry))
        } catch (error) {
          sendJson(res, 400, { error: String(error) })
        }
        return
      }
      sendJson(res, 405, { error: 'method not allowed' })
    },
  }), 'vectr-client: /api/vectr/codebases')

  ctx.effect(() => webServer.register({
    kind: 'prefix',
    path: '/api/vectr/codebases',
    handler: async (req, res) => {
      const url = new URL(req.url ?? '', 'http://localhost')
      const slug = slugFromPathname(url.pathname)
      if (slug.length === 0) {
        sendJson(res, 400, { error: 'missing codebase slug' })
        return
      }
      const normSlug = slug.trim().toLowerCase()
      const list = () => loadCodebases(codebasesPath)
      const find = () => list().find(e => e.slug.trim().toLowerCase() === normSlug)

      if (req.method === 'DELETE') {
        if (isSystemPrimarySlug(normSlug)) {
          sendJson(res, 403, { ok: false, error: 'Cannot delete primary codebase of the workspace' })
          return
        }
        const entry = find()
        if (entry === undefined) {
          sendJson(res, 404, { ok: false, error: 'no such codebase' })
          return
        }
        const isPrimaryByPath = Boolean(
          entry.workspace && entry.path && resolve(entry.path) === resolve(entry.workspace),
        )
        const isPrimaryBySlug =
          typeof entry.slug === 'string' && isSystemPrimarySlug(entry.slug)
        if (entry.isPrimary || isPrimaryBySlug || isPrimaryByPath) {
          sendJson(res, 403, { ok: false, error: 'Cannot delete primary codebase of the workspace' })
          return
        }
        try {
          await deleteCodebase(deps, codebasesPath, entry)
          sendJson(res, 200, { ok: true })
        } catch (error) {
          sendJson(res, 500, { ok: false, error: String(error) })
        }
        return
      }
      if (req.method === 'POST' && url.pathname.endsWith('/test')) {
        if (isSystemPrimarySlug(normSlug)) {
          let instances: InstancesFile | undefined
          try {
            instances = readInstancesFile(ctx, instancesPath)
          } catch {
            // ignore
          }
          if (!instances) {
            sendJson(res, 503, { ok: false, error: 'Instance registry unavailable' })
            return
          }
          let targetWs = url.searchParams.get('workspace') ?? undefined
          if (!targetWs && isSystemPrimarySlug(normSlug) && normSlug !== 'primary') {
            const key = normSlug.replace(/^primary-/i, '')
            for (const [k, inst] of Object.entries(instances)) {
              if (
                k.startsWith(key) ||
                key.startsWith(k) ||
                (inst?.workspace && createHash('sha256').update(inst.workspace).digest('hex').startsWith(key))
              ) {
                targetWs = inst?.workspace
                break
              }
            }
          }
          if (!targetWs) {
            const codebases = loadCodebases(codebasesPath)
            const wsSet = new Set(codebases.map(c => c.workspace).filter(w => w && w !== UNASSIGNED_WORKSPACE))
            if (wsSet.size === 1) {
              targetWs = [...wsSet][0]
            } else {
              const allInstWorkspaces = Object.values(instances).map(i => i.workspace).filter(Boolean)
              if (allInstWorkspaces.length === 1) {
                targetWs = allInstWorkspaces[0]
              }
            }
          }
          if (!targetWs) {
            sendJson(res, 400, { ok: false, error: 'Ambiguous primary codebase: please specify ?workspace=' })
            return
          }
          const inst = resolveInstance(instances, targetWs)
          if (!inst || !inst.port) {
            sendJson(res, 503, { ok: false, error: `No Vectr daemon registered for workspace ${targetWs}` })
            return
          }
          const host = inst.host || '127.0.0.1'
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(), httpTimeoutMs)
          try {
            const probeRes = await fetch(`http://${host}:${inst.port}/v1/status`, { signal: controller.signal })
            if (!probeRes.ok) {
              sendJson(res, 503, { ok: false, error: `Primary daemon returned status ${probeRes.status}` })
              return
            }
            const statusData = await probeRes.json()
            sendJson(res, 200, { ok: true, status: statusData })
          } catch (err) {
            sendJson(res, 503, { ok: false, error: `Primary daemon probe failed: ${String(err)}` })
          } finally {
            clearTimeout(timer)
          }
          return
        }
        const entry = find()
        if (entry === undefined) {
          sendJson(res, 404, { ok: false, error: 'no such codebase' })
          return
        }
        // 问题1B: self-heal the tunnel before probing. A dead tunnel is reopened
        // (or yields a diagnostic 'tunnel down: ...' instead of a bare fetch
        // error) rather than silently reporting the persisted-but-false 'up'.
        const result = await testCodebase(entry, { deps, metaPath: codebasesPath, heal: true })
        sendJson(res, result.ok ? 200 : 503, result)
        return
      }
      if (req.method === 'POST' && (url.pathname.endsWith('/start') || url.pathname.endsWith('/start-daemon'))) {
        if (isSystemPrimarySlug(normSlug)) {
          const rawWs = url.searchParams.get('workspace')
          // Trim + require a non-empty ABSOLUTE path: a blank value used to
          // normalize to '/' and match the root daemon (200), and a relative
          // value fell through to a blind `vectr start --path`.
          if (typeof rawWs !== 'string' || rawWs.trim() === '' || !isAbsolute(rawWs.trim())) {
            sendJson(res, 400, { ok: false, error: 'Query parameter "workspace" must be a non-empty absolute path to start primary codebase daemon' })
            return
          }
          const targetWs = rawWs.trim()
          // Unified funnel (same as `startLocalDaemon`): re-reads the
          // registry under the local-daemon lock, reuses a live daemon for
          // this workspace instead of spawning a duplicate, gates success
          // on a post-start answer (warmup answers count), and fails
          // closed on an unreadable registry. The primary has no
          // `vectr-codebases.json` entry, so this variant never writes the
          // codebase registry — the daemon records itself in
          // `instances.json`, which is all the primary lookups read.
          try {
            const outcome = await startUnregisteredLocalDaemon(deps, targetWs)
            sendJson(res, 200, { ok: true, slug: 'primary', localPort: outcome.port, ...(outcome.readiness !== undefined ? { readiness: outcome.readiness } : {}) })
          } catch (error) {
            sendJson(res, 500, { ok: false, error: String(error) })
          }
          return
        }
        const entry = find()
        if (entry === undefined) {
          sendJson(res, 404, { ok: false, error: 'no such codebase' })
          return
        }
        const result = await startCodebaseDaemon(deps, codebasesPath, entry)
        sendJson(res, result.ok ? 200 : 500, result)
        return
      }
      if (req.method === 'PATCH') {
        if (isSystemPrimarySlug(normSlug)) {
          sendJson(res, 403, { ok: false, error: 'Cannot reassign primary codebase of the workspace' })
          return
        }
        const entry = find()
        if (entry === undefined) {
          sendJson(res, 404, { ok: false, error: 'no such codebase' })
          return
        }
        let body: unknown
        try {
          body = await readJsonBody(req)
        } catch (error) {
          sendJson(res, 400, { error: String(error) })
          return
        }
        // Body shape: `{ workspace: string }` — the absolute target workspace.
        const { workspace } = (body ?? {}) as { workspace?: unknown }
        // PATCH accepts either an absolute workspace path (the normal assign
        // target) or the UNASSIGNED_WORKSPACE sentinel, which moves a codebase
        // back into the unassigned bucket without requiring a daemon registry
        // (consistent with GET / grouping semantics). Any other value is 400.
        const wsValid = typeof workspace === 'string' && workspace.length > 0 &&
          (workspace === UNASSIGNED_WORKSPACE || isAbsolute(workspace))
        if (!wsValid) {
          sendJson(res, 400, { error: 'PATCH body must include an absolute "workspace" path (or the "__unassigned__" sentinel)' })
          return
        }
        // Validate the target against the live daemon registry (assign only
        // moves a codebase to a real vectr workspace). A missing/unreadable
        // registry is a 500 (misconfiguration), not a silent pass.
        let instances: InstancesFile | undefined
        try {
          instances = readInstancesFile(ctx, instancesPath)
        } catch (error) {
          sendJson(res, 500, { error: String(error) })
          return
        }
        try {
          const updated = patchCodebase(
            codebasesPath,
            entry.slug,
            workspace,
            instances === undefined ? {} : { instances },
          )
          sendJson(res, 200, { ok: true, ...stripSecret(updated) })
        } catch (error) {
          if (error instanceof CodebaseError) {
            sendJson(res, error.status, { ok: false, error: error.message })
          } else {
            sendJson(res, 500, { ok: false, error: String(error) })
          }
        }
        return
      }
      sendJson(res, 405, { error: 'method not allowed' })
    },
  }), 'vectr-client: /api/vectr/codebases/:slug')
}

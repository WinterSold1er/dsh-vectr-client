/**
 * Host data plane for the vectr workspace web console (feature A / C1).
 *
 * Two pure functions assemble the management view the browser half renders:
 *
 * - {@link scanWorkspaces}: reads the vectr daemon registry, liveness-probes
 *   every entry, then concurrently asks each live daemon for `/v1/status`. One
 *   dead or unresponsive daemon never blocks the rest of the table. The table is
 *   then unioned with {@link discoverWorkspaceRoots}, so a workspace DSH knows
 *   about but that has no daemon is still listed (`reason: 'not started'`).
 * - {@link triggerIndex}: POSTs `/v1/index` to one daemon, with a clear
 *   pre-flight gate for modes/state that must not be re-indexed, and a
 *   transparent pass-through of a daemon's 503 "reindex in progress" text.
 *
 * Both are plain async functions over the already-exported registry helpers
 * (`readInstancesFile` / `resolveInstance` / `isDaemonAlive`) so they unit-test
 * against a temp registry file plus an in-process HTTP server, with no Cordis
 * or live daemon dependency. Discovery takes its file path as an argument for
 * the same reason: tests drive a temp fixture, never the real `$HOME`.
 *
 * @module dsh-vectr-client/workspaces
 */
import type { Context } from '@deepseek-ai/cordis';
import { type InstanceEntry } from './registry';
import { normalizeWorkspacePath, type SkipReason, type VectrStatus } from './probe';
export type { VectrStatus };
export { normalizeWorkspacePath };
/** Default per-status request budget before a daemon is treated as unresponsive. */
export declare const DEFAULT_STATUS_TIMEOUT_MS = 3000;
/** DSH's own workspace registry (`$DSH_HOME/storages/workspace.json`, `~/.dsh` fallback). */
export declare const DEFAULT_DSH_WORKSPACE_FILE: string;
/** One workspace root DSH knows about, with the title it shows for it. */
export interface DiscoveredWorkspace {
    /** Absolute workspace directory. */
    workspace: string;
    /** Display title from DSH's workspace registry; absent when it has none. */
    title?: string;
}
/**
 * Read every workspace root DSH records, best-effort.
 *
 * The source is the DSH unit store `tables.workspaces`. Two schemas occur:
 *
 * - Unit v3 (current): `workspaces` is a dict keyed by workspace id whose
 *   records carry `title` / `defaultEnvironmentId` / `sessionIds` but no
 *   `path`; the root lives in
 *   `tables.environments[defaultEnvironmentId].resources[]` as the first
 *   resource with `kind: 'dir'`.
 * - Legacy: records carry a direct `path`.
 *
 * `tables.workspaces` and `tables.environments` may each be a dict or an
 * array. Each record resolves via its own `path` first (when it is a
 * non-empty absolute path), falling back to the v3 environment lookup.
 * Records that resolve to no usable path — missing/malformed
 * environments, missing `defaultEnvironmentId`, no `dir` resource, or a
 * relative/empty path — are skipped individually, never thrown on.
 *
 * Discovery is decoration for the console, never a blocker: a missing,
 * unreadable or unparseable file degrades to an empty list and reports
 * through `onError` (production: the logger) instead of throwing.
 *
 * @param filePath - absolute path of DSH's `workspace.json`.
 * @param onError - diagnostic sink for the degradation paths.
 * @returns discovered roots in file order, deduped by {@link normalizeWorkspacePath}.
 */
export declare function discoverWorkspaceRoots(filePath: string, onError?: (error: unknown) => void): DiscoveredWorkspace[];
/** Default per-index-trigger request budget. */
export declare const DEFAULT_TRIGGER_TIMEOUT_MS = 30000;
/**
 * One row in the workspace console table.
 *
 * Three kinds share the shape: a live daemon, a registry record that failed its
 * liveness probe, and a workspace DSH knows about that has no daemon at all
 * (`live: false`, `reason: 'not started'`, no `port`).
 */
export interface WorkspaceView {
    /** Absolute workspace directory. */
    workspace: string;
    /** Daemon TCP port; absent on a known-but-not-started row. */
    port?: number;
    /** Daemon pid, when the registry recorded one. */
    pid?: number;
    /** Registry mode (`full`, `lite`, `memory_only`, `search_only`, …). */
    mode?: string;
    /** Whether the registry record passed the liveness probe. */
    live: boolean;
    /** Whether `vectr-codebases.json` already has a record for this workspace. */
    registered: boolean;
    /** Display title from DSH's workspace registry, when known. */
    title?: string;
    /** Why the row is not live: a probe failure reason, or `'not started'` for a discovered workspace with no daemon record. */
    reason?: SkipReason | 'not started';
    /** Human-readable reason the row is not `live`; absent when live. */
    error?: string;
    /** Parsed `/v1/status` payload; present only when `live` and the call succeeded. */
    status?: VectrStatus;
    /**
     * Live-but-suspect signal: `true` when the daemon passed liveness but its
     * status payload is anomalous (see {@link evaluateDegradation}) or the
     * second `/v1/status` fetch in this scan failed after the first probe
     * passed. Absent/`false` on healthy rows; never set on non-live rows —
     * non-live rows carry `error`/`reason` instead. Consumers render this as a
     * degraded pill with {@link degradedReason}, not as offline.
     */
    degraded?: boolean;
    /** Why a live row is degraded; present only when `degraded` is `true`. */
    degradedReason?: string;
}
/** Outcome of a {@link triggerIndex} call. */
export interface TriggerResult {
    /** `true` when the daemon accepted the index request (HTTP 2xx). */
    ok: boolean;
    /** Human-readable failure reason; absent on success. */
    error?: string;
    /** HTTP status code the daemon returned, when the request reached it. */
    status?: number;
}
/**
 * Build the workspace console table: read the registry, liveness-probe each
 * entry, then concurrently fetch `/v1/status` from every live daemon.
 *
 * A missing registry file yields an empty list (no daemons configured). A
 * dead record still appears as a row with `live: false` and a reason, so the
 * operator sees stale entries instead of a silent gap. One unresponsive daemon
 * never blocks the others: the status fetch uses `Promise.allSettled` and
 * tolerates a missing/partial status payload.
 *
 * @param ctx - plugin context carrying the logger (registry read diagnostics).
 * @param instancesPath - absolute path of `instances.json`.
 * @param opts - optional per-call tuning (`statusTimeoutMs`) and the workspace
 *   discovery source (`discover`, production: {@link discoverWorkspaceRoots}).
 * @returns registry rows in registry order, then not-started rows for every
 * discovered workspace the registry does not already describe.
 */
export declare function scanWorkspaces(ctx: Context, instancesPath: string, opts?: {
    statusTimeoutMs?: number;
    discover?: () => DiscoveredWorkspace[];
    /** Codebase metadata file; defaults to the real `~/.dsh/vectr-codebases.json`. */
    codebasesPath?: string;
}): Promise<WorkspaceView[]>;
/**
 * Request a re-index from one daemon (`POST /v1/index` body `{"force":false}`).
 *
 * Pre-flight gates reject requests the daemon would refuse or that would be
 * unsafe:
 * - `memory_only` / `search_only` modes cannot be re-indexed (no persistent
 *   index store) — returns a clear error without hitting the network.
 * - A daemon reporting `fully_ready` false (initial index still settling) is
 *   gated to avoid piling a second pass onto an in-flight one; the caller may
 *   retry after it stabilizes.
 *
 * A daemon 503 ("reindex in progress") text is passed through verbatim so the
 * operator sees the daemon's own words. Any other non-2xx becomes a generic
 * error carrying the status code.
 *
 * @param entry - the daemon record to target.
 * @param opts - optional tuning (`timeoutMs`, and an injected `status` to avoid
 *   a second `/v1/status` round-trip when the caller already scanned).
 * @returns the {@link TriggerResult}.
 */
export declare function triggerIndex(entry: InstanceEntry, opts?: {
    timeoutMs?: number;
    status?: VectrStatus;
}): Promise<TriggerResult>;
//# sourceMappingURL=workspaces.d.ts.map
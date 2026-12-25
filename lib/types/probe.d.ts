/**
 * Probe layer for the vectr-client plugin (pure, no Cordis / no config).
 *
 * Combines the process-layer liveness signal (pid / TCP) with an HTTP
 * `/v1/status` probe so a "pid alive + port listening but HTTP hung" daemon is
 * correctly judged dead (requirement R3). Every external dependency is injected
 * (`httpProbe`), so the gate is fully unit-testable with no real network
 * (NFR3). Imports only the leaf {@link registry} module.
 *
 * @module dsh-vectr-client/probe
 */
import type { InstanceEntry, VectrStatus } from './domain/types';
export type { VectrStatus };
/** Default TCP connect budget for the port-listening probe. */
export declare const DEFAULT_TCP_TIMEOUT_MS = 300;
/**
 * An injected HTTP probe standing in for `fetchStatus`. Returns the parsed
 * `/v1/status` payload when the daemon answers 2xx within budget, `undefined`
 * on a non-2xx / timeout / transport failure. Implementations may throw to
 * model a hard timeout; {@link diagnoseDaemon} treats a throw as "probe hung".
 */
export type HttpProbe = (entry: InstanceEntry, timeoutMs: number) => Promise<VectrStatus | undefined>;
/** Reason a daemon record was judged not alive (for skip diagnostics, R4). */
export type SkipReason = 'PROCESS_DEAD_ESRCH' | 'PORT_CLOSED' | 'HTTP_PROBE_TIMEOUT' | 'HTTP_PROBE_UNREACHABLE' | 'WORKSPACE_MISMATCH';
/**
 * Normalize workspace path by trimming whitespace, normalizing slashes,
 * deduplicating slashes, resolving `.` / `..` lexically, and removing trailing
 * slashes (preserves '/' for root). The ONE normalization used by every module
 * (probe, index, codebases, workspaces, modes, session-service): an empty or
 * whitespace-only input is `''` — never `'/'` and never the process cwd — so a
 * missing workspace can never match the filesystem-root daemon. Relative
 * inputs stay relative; only lexical `.`/`..` resolution is applied, never a
 * cwd anchor.
 */
export declare function normalizeWorkspacePath(p?: string | null): string;
/** `true` when `port` is a usable TCP port: an integer in 1..65535. */
export declare function isValidTcpPort(port: unknown): port is number;
/**
 * Shape gate for a `/v1/status` payload: a plain (non-array) object carrying
 * at least one recognizably-typed VectrStatus field. A bare foreign 200 such
 * as `{"ok": true}` or `[]` is not a daemon answer, however well-formed its
 * HTTP status is. `workspace_root` is checked separately by callers that know
 * the expected workspace; its presence with a non-string type is invalid here.
 */
export declare function isValidVectrStatus(value: unknown): value is VectrStatus;
/** Degradation verdict for a LIVE daemon whose `/v1/status` payload is suspect. */
export interface DegradationVerdict {
    /** `true` when the daemon answers but its reported state is anomalous. */
    degraded: boolean;
    /** Human-readable anomaly; absent when not degraded. */
    degradedReason?: string;
}
/**
 * Classify a live daemon's `/v1/status` payload as healthy or degraded.
 *
 * This is deliberately NOT a liveness check: the daemon already answered, so
 * `live` stays `true` and `error`/`reason` stay unset. Degradation means
 * "answers, but do not trust it as healthy":
 *
 *  - `fully_ready === false` while `reindex_in_progress === false` explicitly:
 *    the daemon claims it is not ready yet nothing is indexing — a stalled
 *    initial index. A normal first index (`fully_ready === false` WITH
 *    `reindex_in_progress === true`) and a daemon that omits the flag are
 *    both NOT degraded.
 *  - `indexed_files > 0` with `total_chunks === 0`: files were indexed but
 *    produced no chunks (an empty repo, `0/0` with `fully_ready`, is fine).
 *  - Negative counters (`indexed_files` / `total_chunks` / `notes_count`)
 *    or a non-empty unparseable `last_indexed` (except the `'never'`
 *    never-indexed sentinel), or an empty `embed_model`:
 *    corrupt payload.
 *  - `processing_ms` (escape-hatch field) above 10_000: the status call
 *    itself is pathological even though it returned.
 */
export declare function evaluateDegradation(status: VectrStatus): DegradationVerdict;
/** Readiness verdict from a live `/v1/status` payload (distinct from liveness). */
export type ReadinessVerdict = 'ready' | 'starting' | 'unknown';
/**
 * Classify a live daemon's readiness from the real `/v1/status` fields.
 * `fully_ready === true` is `ready`. Any `fully_ready === false` answer is
 * `starting`, never a failure verdict: a daemon answering `/v1/status` has
 * passed its HTTP layer, and phase-2 warmup (measured ~6.5s, during which
 * `fully_ready` stays false while `reindex_in_progress` is still false before
 * the index lock is taken) is indistinguishable from a stalled daemon in a
 * single snapshot — so a spawn gate must treat every answer as "started",
 * and only a total absence of an answer as dead. `reindex_in_progress`
 * therefore does not gate spawn success either. A daemon that omits
 * `fully_ready` reports `unknown` — legacy payloads must not be judged
 * not-ready on a field they do not carry.
 */
export declare function evaluateReadiness(status: VectrStatus): ReadinessVerdict;
/** Result of the combined liveness diagnosis. */
export interface AliveDiagnosis {
    /** `true` only when the process layer AND the HTTP layer both pass. */
    alive: boolean;
    /** Why the record is dead; absent when `alive`. */
    reason?: SkipReason;
}
/** Dependencies for {@link diagnoseDaemon} / {@link isDaemonAlive}. */
export interface ProbeDeps {
    /** Injected HTTP `/v1/status` probe (default: {@link fetchStatus}). */
    httpProbe: HttpProbe;
    /** Budget for the HTTP probe (ms). */
    httpTimeoutMs: number;
    /** Budget for the TCP port-listening probe (ms). */
    tcpTimeoutMs: number;
}
/**
 * TCP liveness probe for a vectr daemon endpoint.
 * @param host - bind host.
 * @param port - TCP port of the daemon's endpoint.
 * @param timeoutMs - connect timeout before declaring the port dead.
 * @returns `true` when a TCP connection opens within the budget, else `false`.
 */
export declare function isPortListening(host: string, port: number, timeoutMs?: number): Promise<boolean>;
/**
 * Fetch `/v1/status` from one daemon, returning `undefined` on any transport
 * failure or non-2xx so the caller can decide how to render the row. This is
 * the single HTTP probe reused by both the liveness gate (R3) and the console
 * scan; do not re-implement the HTTP detection elsewhere.
 * fetchStatus swallows *all* transport/parse errors and returns `undefined`, so in
 * production it never throws — meaning a live daemon whose answer merely times
 * out surfaces as `HTTP_PROBE_UNREACHABLE` (undefined), not `HTTP_PROBE_TIMEOUT`.
 * The `HTTP_PROBE_TIMEOUT` reason (throw path) is only reached when an *injected*
 * `httpProbe` throws (test seam), never by `fetchStatus` itself. This is a
 * deliberate semantic boundary: production never emits HTTP_PROBE_TIMEOUT, but
 * correctness is unaffected because both reasons yield `alive: false`.
 * @param entry - the daemon registry record.
 * @param timeoutMs - abort budget for the request.
 * @returns the parsed status object, or `undefined` on failure.
 */
export declare function fetchStatus(entry: InstanceEntry, timeoutMs: number): Promise<VectrStatus | undefined>;
/**
 * Combined liveness diagnosis (requirement R3):
 *
 *   processLayer = (pid present AND kill(pid,0) succeeds)
 *               OR (TCP port listening)
 *   httpLayer    = httpProbe(entry, httpTimeoutMs) !== undefined
 *   alive        = processLayer AND httpLayer
 *
 * A "pid alive + port listening but HTTP hung" daemon fails `httpLayer` and is
 * judged dead. The injected `httpProbe` is wrapped so any throw is treated as a
 * hang (the gate never propagates an exception, NFR4/R4).
 *
 * @param entry - the daemon record to validate.
 * @param deps - injected probe + timeouts.
 * @returns the diagnosis (alive flag + optional reason).
 */
export declare function diagnoseDaemon(entry: InstanceEntry, deps: ProbeDeps): Promise<AliveDiagnosis>;
/**
 * Liveness gate boolean (requirement R3). Thin wrapper over
 * {@link diagnoseDaemon} for callers that only need the verdict.
 * @param entry - the daemon record to validate.
 * @param deps - injected probe + timeouts.
 * @returns `true` only when process layer AND HTTP layer both pass.
 */
export declare function isDaemonAlive(entry: InstanceEntry, deps: ProbeDeps): Promise<boolean>;
//# sourceMappingURL=probe.d.ts.map
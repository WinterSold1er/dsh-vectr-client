/**
 * Multi-codebase management for the vectr-client plugin (feature B).
 *
 * This module is pure logic: every side effect (spawning vectr, running ssh,
 * storing secrets, resolving free ports) is injected by the caller so the whole
 * surface is unit-testable with fakes. The on-disk metadata file
 * (`~/.dsh/vectr-codebases.json`) records only non-secret fields and a
 * `credentialRef` pointing at the secret store; the secret value itself is
 * never written to that file.
 *
 * @module dsh-vectr-client/codebases
 */
import { normalizeWorkspacePath, type ReadinessVerdict } from './probe';
import { type InstanceEntry, type InstancesFile } from './registry';
import { type PersistedMode } from './modes';
import type { CodebaseAuth, CodebaseEntry, CodebaseSpec, CodebaseStatus, CodebaseType } from './domain/types';
export { normalizeWorkspacePath };
export type { CodebaseAuth, CodebaseEntry, CodebaseSpec, CodebaseStatus, CodebaseType, };
/** TCP connect budget for the `isPortListening` liveness check of the FORWARDED
 * local port (ms) — used by `ensureTunnelUp` purely to decide
 * reuse-vs-reallocate of `localPort`. This is NOT the ssh control-master
 * liveness path: `ssh -O check` (the authoritative up/down signal) has its own
 * `-o ConnectTimeout=5` and is independent of this budget. */
export declare const DEFAULT_TUNNEL_PROBE_MS = 800;
/** Reserved local tunnel-bind port range (inclusive). Both `createCodebase` and
 * `ensureTunnelUp` allocate from this same window so the forwarded
 * Streamable-HTTP endpoints stay in one predictable band. Shared as a constant
 * so the two call sites cannot drift apart. */
export declare const TUNNEL_PORT_MIN: number;
export declare const TUNNEL_PORT_MAX: number;
/**
 * Secret store seam. Implemented either by a wrapper over `ctx.credentials`
 * (async host service) or a {@link FileCredentialStore} fallback. Only
 * `set`/`get`/`unset` of a `ref` are needed by this module; the secret value
 * never appears in the metadata file.
 */
export interface CredentialStore {
    /** Store a secret value under `ref`. */
    set(ref: string, value: string): Promise<void> | void;
    /** Read a secret value by `ref`, or `undefined` when absent. */
    get(ref: string): Promise<string | undefined> | string | undefined;
    /** Remove a secret value by `ref`. */
    unset(ref: string): Promise<void> | void;
}
/**
 * Spawned-process runner. Mirrors `child_process.spawn` semantics: returns a
 * handle whose `promise` resolves with `{ code, stdout, stderr, signal }`.
 * `signal` is `null` for a clean exit and the signal name (e.g. `'SIGTERM'`)
 * when the process was killed — a signaled "exit" is never a success, so
 * callers that gate on success must check BOTH `code === 0` and
 * `signal === null` (the promise resolves, it does not reject, on non-zero).
 */
export interface SpawnHandle {
    /** Resolves when the process exits. */
    promise: Promise<{
        code: number;
        stdout: string;
        stderr: string;
        signal: NodeJS.Signals | null;
    }>;
    /** Kill the process (e.g. to clean up a partially-started daemon). */
    kill(): void;
}
/** Function that spawns a local vectr command. */
export type SpawnRunner = (command: string, args: string[]) => SpawnHandle;
/** Auth context the ssh runner may need to satisfy (e.g. password hosts). */
export interface SshAuthContext {
    /** Plaintext password for password-auth hosts; the runner feeds it to ssh (e.g. via sshpass). */
    password?: string;
}
/** Function that spawns an ssh command (used for remote probe / install / start / tunnel). */
export type SshRunner = (args: string[], auth?: SshAuthContext) => SpawnHandle;
/** Dependencies injected into the management functions (kept minimal / faked in tests). */
export interface CodebaseDeps {
    /** Local vectr runner. */
    spawnRunner: SpawnRunner;
    /** Remote ssh runner. */
    sshRunner: SshRunner;
    /** Secret store. */
    credStore: CredentialStore;
    /** Optional warn sink for observable non-fatal events (e.g. (c) preferred
     * tunnel-port migration). Injected by the host so this module stays
     * logger-free; may be absent in tests and direct use. */
    warn?: (message: string) => void;
    /**
     * Remembered startup mode of a daemon DIRECTORY (the same key
     * {@link daemonDirectoryOf} produces). Optional: absent in tests and for
     * direct use, which keeps `vectr start` mode-flag-free exactly as before.
     * Production wires this to the plugin mode store (src/modes.ts) so a daemon
     * this plugin starts comes back in the mode the user chose, not in `full`.
     */
    modeLookup?: (dir: string) => PersistedMode | undefined;
    /**
     * Post-start liveness check for {@link startLocalDaemon} /
     * {@link startUnregisteredLocalDaemon}. When supplied (production wires
     * `daemonAliveProbe`), `status: 'up'` is persisted only after the freshly
     * bound port answers; a failed probe throws and nothing is persisted.
     * Absent (unit fakes) preserves the legacy spawn-only behaviour.
     */
    postStartProbe?: DaemonAliveProbe;
    /** Attempts for the post-start probe (default 3, 50ms apart). */
    postStartProbeAttempts?: number;
    /** Delay between post-start probe attempts in ms (default 50). */
    postStartProbeDelayMs?: number;
    /**
     * Readiness probe for a freshly spawned daemon: returns the parsed
     * `/v1/status` payload, or `undefined` when unreachable. When supplied it
     * takes precedence over {@link CodebaseDeps.postStartProbe} for the
     * post-spawn gate. The gate only requires an answer: a daemon answering
     * during phase-2 warmup (`fully_ready === false`, `starting`) is a
     * successful spawn and is persisted as `up` immediately; only an
     * unreachable daemon (no answer after the bounded retries) fails.
     * Absent (unit fakes) preserves the boolean-probe behaviour.
     */
    postStartReadinessProbe?: DaemonReadinessProbe;
    /**
     * Fresh daemon-registry view (`~/.vectr/instances.json`) for the pre-spawn
     * reuse check in {@link startLocalDaemonCore}: every record whose stored
     * `workspace` matches the daemon directory (after path normalization) is
     * probed before any spawn, so a live daemon on a port the metadata does
     * not record is reused instead of duplicated. If this throws (corrupt /
     * unreadable registry) the start is FAIL-CLOSED: {@link findLiveLocalInstance}
     * propagates the error and no spawn happens — an unreadable registry is
     * not proof that no daemon is running, and spawning blind is how a
     * second daemon got orphaned. Returning `undefined` (no registry file)
     * is the only "nothing registered" signal. Absent (unit fakes)
     * preserves the legacy spawn behaviour.
     */
    readInstances?: () => InstancesFile | undefined;
}
/** Validation regex for a slug (also used to derive `serverName`). */
export declare const SLUG_PATTERN: RegExp;
/** Default metadata file location. */
export declare const DEFAULT_CODEBASES_FILE: string;
/** Clear the in-process server-name registry (test helper). */
export declare function _resetServerNameRegistry(): void;
/**
 * Execute a local daemon operation under the process-wide startup mutex.
 * Reentrant: if already holding the lock in the current async context, runs immediately.
 * Fault-tolerant: failure of one queued operation does not reject or stall the queue.
 */
export declare function withLocalDaemonLock<T>(fn: () => Promise<T>): Promise<T>;
/** Test seam to reset the local daemon lock queue. */
export declare function _resetLocalDaemonLockForTests(): void;
/** Sentinel `workspace` for old entries that cannot be inferred during migration. */
export declare const UNASSIGNED_WORKSPACE = "__unassigned__";
/**
 * Derive the MCP server name from an owning workspace + slug. The workspace is
 * hashed (sha256, first {@link WORKSPACE_KEY_LENGTH} hex chars — the same key
 * vectr writes into `~/.vectr/instances.json`) so two workspaces may reuse the
 * same slug while still getting globally-unique server names (binding isolation
 * at the MCP-registration layer). Reuses the registry's key length constant so
 * the two never drift.
 * @param workspace - absolute owning workspace path.
 * @param slug - the codebase slug.
 * @returns `vectr_<workspaceKey>_<slug>`.
 */
/**
 * C2: only remove a file we actually own under a controlled base directory.
 * A corrupted/absent `tunnelCtl` (or any meta-derived path) must never let us
 * `rmSync` an arbitrary file on disk. We resolve and require the target to be
 * strictly inside `base`; otherwise throw instead of deleting.
 * @param path - candidate path to remove.
 * @param base - the only directory under which removal is permitted.
 */
export declare function safeRemove(path: string, base: string): void;
export declare function deriveServerName(workspace: string, slug: string): string;
/**
 * Validate a slug and its derived server name, enforcing the format and the
 * in-process uniqueness invariant (composite key: workspace + slug).
 * @param workspace - absolute owning workspace path.
 * @param slug - candidate slug.
 * @throws when the slug is malformed or its composite server name is already taken.
 */
export declare function assertServerNameAvailable(workspace: string, slug: string): void;
/**
 * Read the codebase metadata file. A missing file yields `[]`; a malformed file
 * throws with a clear diagnostic (misconfiguration must fail loud).
 * @param metaPath - absolute path of the metadata JSON.
 * @returns the parsed entries.
 */
export declare function loadCodebases(metaPath: string): CodebaseEntry[];
/**
 * Atomically write the codebase metadata file (tmp + rename, 0600). The secret
 * value is never present in `list` — only `credentialRef`.
 * @param metaPath - absolute path to write.
 * @param list - entries to persist.
 */
export declare function saveCodebases(metaPath: string, list: CodebaseEntry[]): void;
/**
 * Find the first free TCP port in `[min, max]`. Implemented by attempting to
 * `listen` and immediately `close`; the OS assigns a port when we pass 0, but
 * here we bind the candidate to detect occupancy.
 * @param min - first candidate port (inclusive).
 * @param max - last candidate port (inclusive).
 * @param exclude - ports to skip (e.g. reserved by an in-flight create / heal).
 * @param warn - optional warn sink used to surface port migration (c). When the
 *   preferred `min` port is occupied and a LATER port in the window is
 *   selected, `warn(message)` is invoked with a self-diagnosing message so the
 *   migration is visible in the host log. The preferred-port-available case
 *   never warns (a silent hit would just be noise).
 * @returns the first free port, or `undefined` when none are free.
 */
export declare function findFreePort(min?: number, max?: number, exclude?: Set<number>, warn?: (message: string) => void): Promise<number | undefined>;
/**
 * Create a codebase: spawn (local) or ssh-provision + tunnel (remote), then
 * persist the entry. Any partial failure cleans up what was already built.
 * @param deps - injected runners / store.
 * @param metaPath - metadata file path to persist into.
 * @param spec - the codebase to create.
 * @returns the created entry.
 */
export declare function createCodebase(deps: CodebaseDeps, metaPath: string, spec: CodebaseSpec): Promise<CodebaseEntry>;
/**
 * Resolve a remote vectr daemon's port by reading its `~/.vectr/instances.json`
 * over ssh and matching the entry by workspace path. Returns `undefined` when
 * the file is unreadable or has no matching entry, so the caller can fall back
 * to scraping `vectr start` stdout.
 * @param ssh - injected ssh runner (already carrying auth context).
 * @param host - `user@host` remote target.
 * @param workspace - absolute workspace path the remote daemon serves.
 */
/**
 * Probe whether a remote vectr daemon is alive on loopback port `port`.
 * Returns true if the daemon responds on /v1/status, false if dead/stale or unreachable.
 */
export declare function checkRemoteDaemonAlive(ssh: (args: string[]) => SpawnHandle, host: string, port: number): Promise<boolean>;
/**
 * Read the remote host's `~/.vectr/instances.json` and resolve the port mapped to
 * `workspace`.
 * @param ssh - injected ssh runner (already carrying auth context).
 * @param host - `user@host` remote target.
 * @param workspace - absolute workspace path the remote daemon serves.
 */
export declare function resolveRemotePort(ssh: (args: string[]) => SpawnHandle, host: string, workspace: string): Promise<number | undefined>;
/** Best-effort parse of a remote `vectr start` port line from stdout or combined output. */
export declare function parseRemotePort(output: string): number | undefined;
/**
 * Persist `entry` as `status: 'error'` with `error` set. Callers that already
 * know the failure (startup heal's missing-directory guard, a failed
 * `vectr start`) use this so the metadata never keeps claiming the last
 * known-good state while the daemon is actually down.
 */
export declare function persistCodebaseError(metaPath: string, entry: CodebaseEntry, error: string): void;
/**
 * Merge `patch` into the persisted entry for `slug` and save. Returns the
 * updated entry, or `undefined` when no entry has that slug.
 */
export declare function updateCodebaseEntry(metaPath: string, slug: string, patch: {
    [K in keyof CodebaseEntry]?: CodebaseEntry[K] | undefined;
}): CodebaseEntry | undefined;
/**
 * Delete a codebase: stop the daemon (local or remote), kill the tunnel, and
 * remove the entry from metadata.
 * @param deps - injected runners.
 * @param metaPath - metadata file path.
 * @param entry - the entry to delete.
 */
export declare function deleteCodebase(deps: CodebaseDeps, metaPath: string, entry: CodebaseEntry): Promise<void>;
/**
 * (d) Fallback orphan cleanup used by {@link deleteCodebase} when no recorded
 * `tunnelCtl` / `tunnelPid` exists OR the recorded teardown failed silently.
 * Scans tmpdir for any `vectr-tunnel-<slug>-*.sock` and asks ssh to exit each
 * control master cleanly via `ssh -O exit -S <sock> <host>`. When ssh itself
 * is unavailable, the socket file is simply unlinked (the underlying master
 * will not answer to `-O exit` either way). Every error is swallowed — this is
 * a best-effort hygiene step that must not veto the delete.
 *
 * Exported as `cleanupOrphanedTunnelsForCodebases` so the effect disposer in
 * `index.ts` can sweep the same set of orphans when the host pid changes and
 * the recorded `tunnelPid` / `tunnelCtl` no longer points at a live master.
 * Entries that are not `type === 'remote'` or whose slug is empty are
 * silently skipped.
 */
export declare function cleanupOrphanedTunnelsForCodebases(deps: CodebaseDeps, entries: readonly CodebaseEntry[]): Promise<void>;
/** Error carrying an HTTP status so the route layer can map it directly.
 * Pure domain errors (missing slug, unregistered workspace, serverName
 * collision) surface as {@link CodebaseError} from {@link patchCodebase}. */
export declare class CodebaseError extends Error {
    /** HTTP status to respond with. */
    readonly status: number;
    /** @param status - HTTP status. @param message - diagnostic. */
    constructor(status: number, message: string);
}
/** Options for {@link patchCodebase}. */
export interface PatchCodebaseOptions {
    /** Parsed vectr daemon registry (from `readInstancesFile`). When `undefined`
     * or the target workspace does not resolve to a known daemon workspace, the
     * assignment is rejected — a reassign target must be a real vectr workspace. */
    instances?: InstancesFile;
}
/**
 * Reassign an existing codebase's owning `workspace` and recompute its
 * composite `serverName` (`deriveServerName(workspace, slug)`), rejecting a
 * serverName collision with another entry, then persist and re-hydrate the
 * in-process uniqueness registry. Pure logic: no spawning, no HTTP, no body
 * parsing — the route validates the request shape and reads the registry.
 *
 * The route's `assign` action calls this to move a (typically remote) codebase
 * to a different owning workspace and keep `serverName` globally unique across
 * workspaces. Local entries are not special-cased: the same recompute runs.
 *
 * @param metaPath - codebase metadata file.
 * @param slug - entry slug to reassign.
 * @param workspace - target absolute workspace path (route must validate this).
 * @param options - optional parsed daemon registry for target validation.
 * @returns the updated entry.
 * @throws {CodebaseError} 404 when the slug is unknown; 409 when the target
 *   workspace is unregistered, or the recomputed serverName collides.
 */
export declare function patchCodebase(metaPath: string, slug: string, workspace: string, options?: PatchCodebaseOptions): CodebaseEntry;
/**
 * Probe a codebase's local MCP endpoint for liveness.
 * @param entry - the entry to test (uses `localPort`).
 * @returns `{ ok, status? }` on success or `{ ok: false, error }` on failure.
 */
/**
 * Result of probing a remote codebase's SSH tunnel for liveness.
 */
export interface TunnelHealth {
    /** `true` only when the ssh control master answers `ssh -O check` (the
     * AUTHORITATIVE liveness signal). The forwarded local port's TCP state is
     * deliberately NOT a fallback here — see {@link probeTunnel}. */
    alive: boolean;
    /** Why the tunnel is judged dead (present only when `alive === false`). */
    reason?: string;
}
/**
 * Probe whether a remote codebase's SSH tunnel is currently live — without
 * mutating anything. Liveness is derived from the AUTHORITATIVE signal only:
 *
 *  `ssh -O check -S <tunnelCtl> <host>` — asks the ssh control master directly.
 *  A 0 exit means the master process is alive; any other result (including a
 *  missing control socket) means the tunnel is down.
 *
 * The forwarded local port's TCP state is deliberately NOT used as a liveness
 * signal here: a listening port only proves *some* process holds `localPort`,
 * not that the ssh master is up, so it would both lie about status and make the
 * `findFreePort` reallocation in {@link ensureTunnelUp} unreachable. The bind
 * availability of `localPort` is checked separately, inside `ensureTunnelUp`,
 * purely to decide reuse-vs-reallocate. Treating `status:'up'` as "the master is
 * alive" is exactly the 问题1B truth-correction.
 *
 * Local (`type === 'local'`) entries have no tunnel and return
 * `{ alive: false, reason: 'not-remote' }` so callers treat them as "nothing to
 * heal" rather than "dead tunnel".
 *
 * @param entry - the remote entry to probe.
 * @param deps - injected ssh runner.
 */
export declare function probeTunnel(entry: CodebaseEntry, deps: CodebaseDeps): Promise<TunnelHealth>;
/** Result of {@link ensureTunnelUp}. */
export interface EnsureTunnelResult {
    /** The (possibly updated) entry — `localPort`/`tunnelCtl`/`status` may change. */
    entry: CodebaseEntry;
    /** `true` when a dead tunnel was actually reopened. */
    healed: boolean;
    /** Diagnostic when the tunnel could not be brought up (and status was downgraded). */
    error?: string;
}
/** Result of a local daemon (re)start performed by {@link startLocalDaemon}. */
export interface LocalDaemonStartOutcome {
    /** Slug of the codebase whose daemon was started. */
    slug: string;
    /** Port the daemon actually bound. */
    port: number;
    /** `true` when the daemon came back on a DIFFERENT port than the recorded one. */
    portChanged: boolean;
    /** The recorded port before the restart; `undefined` when none was recorded. */
    previousPort: number | undefined;
    /** `true` when an already-live daemon for the workspace was reused and nothing was spawned. */
    reused?: boolean;
    /**
     * Readiness verdict observed by the post-spawn gate when a readiness probe
     * was wired: `'ready'` (fully_ready) or `'starting'` (answering during
     * phase-2 warmup — a successful spawn, persisted `up` immediately).
     * Absent on the reuse path and when no readiness probe is wired.
     */
    readiness?: ReadinessVerdict;
}
/**
 * Probe seam for {@link healLocalCodebase}: `true` when a daemon already answers
 * on this endpoint. Injected so the heal decision is unit-testable without a
 * real socket (NFR3).
 */
export type DaemonAliveProbe = (target: {
    host: string;
    port: number;
    workspace?: string;
}) => Promise<boolean>;
/** Readiness seam for a freshly spawned daemon: parsed `/v1/status`, or `undefined` when unreachable. */
export type DaemonReadinessProbe = (target: {
    host: string;
    port: number;
    workspace?: string;
}) => Promise<import('./domain/types').VectrStatus | undefined>;
/**
 * Every registry record serving exactly `workspace`, compared after
 * {@link normalizeWorkspacePath} (whitespace / duplicate-slash / trailing-
 * slash / backslash tolerant), deduplicated by port and sorted by port
 * ascending for determinism. The hash-keyed primary is not privileged: a
 * workspace may carry a dead primary record plus a live record under a
 * foreign key, and checking only the primary is how a second daemon got
 * spawned over a live one.
 *
 * Dedupe is by (host, port, pid) — never by port alone: a dead record and a
 * live record for the same workspace on the SAME port (stale pid 111 in
 * front of live pid 222) are distinct candidates, and port-only dedupe
 * skipped the live one and spawned a duplicate. Invalid ports are dropped
 * before any probe, and an empty workspace matches nothing.
 */
export declare function instancesForWorkspace(instances: InstancesFile, workspace: string): InstanceEntry[];
/**
 * First LIVE registry record for `workspace`, probed with the injected
 * `postStartProbe`. Returns `undefined` when no registry/probe seam is wired,
 * the registry file is absent (`readInstances` returned `undefined`), or no
 * record answers — callers then fall through to a spawn. A throwing probe
 * counts as dead for that record (the probe is the liveness authority; a
 * hang must not block the spawn decision forever).
 *
 * When `fallback` (the metadata `entry.localPort`) is supplied it is probed
 * too, after the registry records: a live daemon whose record was pruned or
 * overwritten must not be duplicated just because the registry is empty.
 * The probe is workspace-validating (production `daemonAliveProbe` checks
 * `/v1/status` `workspace_root`), so a foreign daemon on that port does not
 * count. The fallback is skipped when a registry record on the same
 * host:port was already probed.
 *
 * FAIL-CLOSED on a registry READ error: a throwing `readInstances` (corrupt /
 * unreadable `instances.json`) propagates instead of returning `undefined`,
 * because "cannot see the registry" is not evidence that no daemon runs.
 * Spawning on that basis is exactly how the duplicate-daemon incident
 * happened, so the caller must surface the error and spawn nothing.
 */
export declare function findLiveLocalInstance(deps: CodebaseDeps, workspace: string, fallback?: {
    readonly host?: string | undefined;
    readonly port?: number | undefined;
}): Promise<InstanceEntry | undefined>;
/**
 * Verdict of one local-daemon startup heal.
 * - `alive`       — a daemon already answered; nothing was spawned.
 * - `reconciled`  — the metadata port disagreed with the daemon registry and was
 *                   corrected to the registry's port (no daemon restart).
 * - `started`     — the endpoint was dead and `vectr start` brought it back.
 */
export type LocalHealResult = 'alive' | 'reconciled' | 'started';
/**
 * Registry lookup for {@link healLocalCodebase}: the port `~/.vectr/instances.json`
 * records for the directory this entry's daemon serves, or `undefined` when the
 * registry has no record. The caller supplies the exact-match lookup — a prefix
 * match would hand back the enclosing `/home/csy` daemon's port for every
 * record-less codebase.
 *
 * The lookup is asked PER ENTRY, and it is the caller's job to report only what the
 * registry actually says about that entry. An owning workspace can carry several
 * daemons; when the entry's own recorded port is the one already listed for the
 * directory it serves, the caller must return `undefined` rather than some other
 * record's port, or heal would rewrite `localPort` and persist a collapse of those
 * daemons into a single one. See `localRegistryTruth` in `index.ts`.
 */
export type RecordedPortLookup = (daemonPath: string) => number | undefined;
/**
 * The directory a LOCAL entry's daemon is registered under — the string whose
 * `sha256(...)[:12]` is its key in `~/.vectr/instances.json`, and the argument the
 * {@link RecordedPortLookup} must be asked with.
 *
 * {@link startLocalDaemon} runs `vectr start --path entry.path`, so the daemon's
 * cwd — its registry key and the `workspace` field of its record — is `entry.path`.
 * `entry.workspace` is a DIFFERENT directory: the owning workspace, kept for
 * per-workspace binding isolation only. Keying a registry lookup on it resolves
 * every codebase of that group to whichever record happens to be primary.
 *
 * An entry with no usable path (legacy metadata) falls back to `workspace`, which
 * is the only directory such an entry names.
 */
export declare function daemonDirectoryOf(entry: Pick<CodebaseEntry, 'workspace' | 'path'>): string | undefined;
/**
 * Host-startup self-heal for ONE local codebase: make its recorded endpoint both
 * CORRECT and ALIVE. This is the fix for the defect where a host restart
 * SIGTERMs every daemon in its cgroup and nothing ever started them again — the
 * metadata kept claiming `status:'up'` while the port stayed closed forever.
 *
 * Two ordered steps:
 *
 *  1. RECONCILE (only when `recordedPort` is injected). `vectr-codebases.json`
 *     can drift from `~/.vectr/instances.json` — a codebase created when the
 *     daemon bound port A keeps saying A after vectr has since rebound that
 *     workspace to port B, and port A may by then host a DIFFERENT workspace's
 *     daemon (observed: `demo_twoplus` recorded 8765 while 8765 served
 *     `/home/csy`). Binding that URL points the codebase MCP at the wrong
 *     index, so the registry wins and the metadata is rewritten. No daemon is
 *     restarted here.
 *     Reconciling a LIVE endpoint this way is deliberate and is not a probe
 *     question the client can rely on. The typed `VectrStatus` (`domain/types.ts`)
 *     has no field naming the served directory — but the live daemon DOES answer
 *     `/v1/status` with a `workspace_root` (measured on this machine: 8774 →
 *     `/home/csy/Code/Github/dsh-vectr-client`, 8786 → `/home/csy/Work/vnm`,
 *     8787 → `/home/csy/Work/vnm_rust`, 8768 → `/home/csy/Code/Github/cloudcode-link-core`),
 *     reachable only through that type's `[key: string]: unknown` escape hatch.
 *     Reading it back — an identity-aware probe — is the FOLLOW-UP that would let
 *     a live-but-wrong endpoint be detected without the registry; until then the
 *     client must not depend on a field its own types do not declare, so only the
 *     registry can tell "the daemon on this port is this codebase's daemon" from
 *     "another directory's daemon squatted this port". That is why the caller
 *     answers per entry — see {@link RecordedPortLookup}.
 *  2. LIVENESS. If the (now correct) endpoint answers, return without touching
 *     it — restarting a live daemon would steal the port from the sessions using
 *     it. Only a dead endpoint is started, through {@link startLocalDaemon},
 *     which reuses the recorded port.
 *
 * @param deps - injected runners / warn sink.
 * @param metaPath - metadata file to persist a corrected port or a restart into.
 * @param entry - the persisted LOCAL entry to check.
 * @param probe - injected liveness probe (see {@link DaemonAliveProbe}).
 * @param recordedPort - injected exact-match registry lookup (see
 *   {@link RecordedPortLookup}); omit to skip reconciliation entirely.
 * @returns `'alive'`, `'reconciled'`, or `'started'`.
 * @throws when the daemon was dead and could not be started; the failed start
 *   persists `status: 'error'` with the diagnostic (a completed reconciliation
 *   still persists first).
 */
export declare function healLocalCodebase(deps: CodebaseDeps, metaPath: string, entry: CodebaseEntry, probe: DaemonAliveProbe, recordedPort?: RecordedPortLookup): Promise<LocalHealResult>;
/**
 * (Re)start one LOCAL vectr daemon and record the port it bound.
 *
 * PORT STABILITY IS THE WHOLE POINT (the reason an existing session keeps
 * working across a host restart): `vectr start` runs WITHOUT `--port` and
 * WITHOUT `--strict-port`, so vectr's own `find_free_port(ws_hash, …)` can
 * reuse the port the dead registry entry still records for this workspace
 * (UPG-RESTART-PORT-WALK-BREAKS-MCP). The already-published MCP URL
 * (`http://127.0.0.1:<localPort>/mcp`) therefore survives; only a port that is
 * genuinely held by some OTHER process makes the daemon walk to a new one — and
 * that case is reported through `deps.warn` because sessions bound to the old
 * port cannot follow it.
 *
 * `status` is moved back to `'up'` and `error` cleared only AFTER `vectr start`
 * reports a bound port; a failure throws with the child's stderr and persists
 * `status: 'error'` with that diagnostic when a metadata path was given (no
 * lying status).
 *
 * @param deps - injected runners (a `spawnRunner` that executes `vectr`).
 * @param metaPath - metadata file to persist the new port/status into.
 * @param entry - the persisted LOCAL entry to (re)start.
 * @returns the bound port plus whether it drifted from the recorded one.
 * @throws when the entry is not local, has no path, or `vectr start` fails.
 */
export declare function startLocalDaemon(deps: CodebaseDeps, metaPath: string, entry: CodebaseEntry): Promise<LocalDaemonStartOutcome>;
/**
 * Start a LOCAL daemon for a workspace that has NO entry in
 * `vectr-codebases.json` (DSH-discovered or instances.json-only, e.g.
 * bilibili-tv). Identical spawn + post-start-probe behaviour to
 * {@link startLocalDaemon}, but it NEVER writes the codebase registry:
 * `persist()` is slug-keyed, so persisting a synthetic entry would silently
 * register a workspace the user never registered. The daemon itself records
 * itself in `instances.json` via `vectr start`, which is all heal needs.
 */
export declare function startUnregisteredLocalDaemon(deps: CodebaseDeps, workspace: string): Promise<LocalDaemonStartOutcome>;
/**
 * Ensure a remote codebase's SSH tunnel is up, reopening it when dead. This is
 * the self-healing fix for the "tunnel died, `status:'up'` lied" production
 * defect (问题1B):
 *
 *  - If {@link probeTunnel} reports the tunnel alive, return the entry unchanged
 *    (`healed: false`) — no churn.
 *  - If dead, reopen `ssh -f -N -M -S <ctl> -L 127.0.0.1:<localPort>:127.0.0.1:
 *    <remotePort> <host>` — the SAME `localPort` is reused when still free
 *    (so the persisted MCP endpoint URL stays stable), otherwise
 *    {@link findFreePort} allocates a fresh one and the meta is updated so every
 *    consumer (routes, binds) sees the new port.
 *  - On any reopen failure the persisted `status` is downgraded to `'error'`
 *    with a self-diagnosing `error` message instead of being left claiming
 *    `'up'` (no more lying). The same message is returned as `error` so callers
 *    (e.g. `testCodebase`) can surface it directly.
 *
 * Password-auth codebases resolve their secret from `credentialRef` so the
 * reopen feeds it back to the ssh runner (via sshpass) exactly like the initial
 * create. Key-auth entries pass `undefined` auth.
 *
 * NOTE (forwarding semantics): `localPort` is the LOCAL bind on this machine;
 * `remotePort` is the conan daemon port the tunnel forwards to. A local daemon
 * listening on 8767 does NOT conflict with a local tunnel bind on 8760 — they
 * are different addresses (ponytail: comment only, the ssh `-L` tuple is
 * authoritative).
 *
 * @param deps - injected runners / store.
 * @param metaPath - metadata file to persist status/port changes into.
 * @param entry - the (persisted) remote entry to bring up.
 */
export declare function ensureTunnelUp(deps: CodebaseDeps, metaPath: string, entry: CodebaseEntry): Promise<EnsureTunnelResult>;
export interface RemoteDaemonStartOutcome {
    slug: string;
    localPort: number;
    remotePort: number;
    portChanged: boolean;
    previousPort: number | undefined;
}
/**
 * Start or restart the remote vectr daemon and ensure the local SSH tunnel forwards to it.
 *
 * 1. Invokes `vectr start <path> --host 127.0.0.1` on the remote host over SSH.
 * 2. Resolves the remote daemon port (via instances.json or stdout scrape).
 * 3. Tears down stale tunnel if remotePort changed.
 * 4. Ensures SSH tunnel is alive (via ensureTunnelUp).
 * 5. Probes HTTP /v1/status through the forwarded port.
 * 6. Persists status: 'up' and clears any error.
 */
export declare function startRemoteDaemon(deps: CodebaseDeps, metaPath: string, entry: CodebaseEntry): Promise<RemoteDaemonStartOutcome>;
/**
 * Start/heal daemon for any codebase (local or remote).
 */
export declare function startCodebaseDaemon(deps: CodebaseDeps, metaPath: string, entry: CodebaseEntry): Promise<{
    ok: boolean;
    slug: string;
    localPort: number;
    error?: string;
}>;
/** Result of {@link migrateCodebases}. */
export interface MigrateResult {
    /** `true` when at least one entry was rewritten (persisted). */
    changed: boolean;
    /** Number of entries rewritten this run. */
    migrated: number;
}
/**
 * Idempotently backfill the `workspace` field and recompute the composite
 * `serverName` for entries written before per-workspace isolation existed.
 * Runs once at plugin apply (best-effort). Existing entries that already carry a
 * `workspace` matching their composite `serverName` are left untouched, so a
 * second run is a no-op (no rewrite, no churn).
 *
 * Inference for entries missing `workspace`:
 *  - local: reverse-lookup the workspace via `resolveInstance(instances, path)`
 *    (the daemon whose `instances.json` workspace equals `path`).
 *  - remote: match `host` against `instances[].host`.
 *  - either fails → {@link UNASSIGNED_WORKSPACE}.
 *
 * The on-disk envelope stays a bare `CodebaseEntry[]` (no schema change).
 * @param metaPath - absolute path of the codebase metadata file.
 * @param instances - parsed vectr daemon registry (for workspace inference).
 * @returns whether anything changed and how many entries were migrated.
 */
export declare function migrateCodebases(metaPath: string, instances: InstancesFile, logger?: {
    warn(message: string): void;
}): MigrateResult;
/** Options for {@link testCodebase}. */
export interface TestCodebaseOpts {
    /** Injected runners/store — required when `heal` is set. */
    deps?: CodebaseDeps;
    /** Metadata file path — required when `heal` is set (to persist any reopen). */
    metaPath?: string;
    /** Self-heal the tunnel before probing (问题1B): a dead tunnel is reopened
     * rather than producing a bare ECONNREFUSED fetch error. Heal failure yields a
     * diagnostic `{ ok: false, error: 'tunnel down: ...' }`. */
    heal?: boolean;
}
/**
 * Probe a codebase's local MCP endpoint for liveness. When `opts.heal` is set
 * and the entry is a remote whose tunnel is down, the tunnel is brought back up
 * first (see {@link ensureTunnelUp}); a heal that fails short-circuits with the
 * diagnostic instead of hitting `fetch`.
 * @param entry - the entry to test (uses `localPort`).
 * @param opts - optional self-heal / injection.
 * @returns `{ ok, status? }` on success or `{ ok: false, error }` on failure.
 */
export declare function testCodebase(entry: CodebaseEntry, opts?: TestCodebaseOpts): Promise<{
    ok: boolean;
    status?: unknown;
    error?: string;
}>;
/**
 * File-backed secret store with atomic 0600 writes, used when no
 * `ctx.credentials` service is available. Secrets are stored as
 * `{ "<ref>": "<value>" }` — never in the codebase metadata file.
 */
export declare class FileCredentialStore implements CredentialStore {
    /** Absolute path of the secrets JSON file. */
    readonly path: string;
    /** @param path - absolute secrets file path (defaults to `~/.dsh/vectr-secrets.json`). */
    constructor(path?: string);
    private readAll;
    private writeAll;
    set(ref: string, value: string): void;
    get(ref: string): string | undefined;
    unset(ref: string): void;
}
/** Remove a metadata file entirely (used in tests / reset). */
export declare function _removeMeta(metaPath: string): void;
/**
 * Best-effort cleanup of stale tunnel control sockets left behind when a
 * previous plugin process crashed (the master ssh process is gone but its
 * `vectr-tunnel-*.sock` remains in tmpdir). A socket is considered stale when
 * the node process that created it (pid encoded in the filename) is no longer
 * alive; live tunnels of the current process are left untouched. Every error is
 * swallowed — this is a startup hygiene step, never fatal.
 *
 * (a) Host-restart case: when the host process restarts with a DIFFERENT pid
 * the old socket's encoded pid is no longer alive, so the pid heuristic still
 * removes the stale socket — but only if its slug prefix matches one of OUR
 * codebases. Without the slug-prefix filter the function also touches unrelated
 * plugins/users on the same host. The new `slugs` argument narrows the scope
 * to OUR codebases, fixing the false-positive problem the survey flagged.
 *
 * @param dir - directory to scan (defaults to tmpdir).
 * @param slugs - optional whitelist of codebase slugs whose prefix-matched
 *   sockets should be cleaned. When omitted, the legacy pid-only heuristic
 *   runs across every `vectr-tunnel-*.sock` (kept for back-compat with the
 *   pre-isolate startup hygiene path).
 * @returns the number of sockets removed.
 */
export declare function cleanupStaleTunnelSockets(dir?: string, slugs?: readonly string[]): number;
//# sourceMappingURL=codebases.d.ts.map
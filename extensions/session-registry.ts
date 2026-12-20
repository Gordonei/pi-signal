// @ts-nocheck
// Shared, cross-process session registry for the Signal extension.
//
// Problem: every pi process loads its own copy of the extension, so incoming
// Signal messages are delivered to all of them. We keep a small JSON state file
// on disk that records which pi sessions are alive and which one should
// receive Signal traffic.
//
// Concurrency model:
//   - Writers take an exclusive lock file (create-if-not-exists) beside the
//     state file, so read-modify-write cycles are serialized.
//   - State is replaced atomically (write temp file + rename), so readers never
//     observe a partially written file.
//   - Liveness: a session is active iff its pid still exists AND its heartbeat
//     is fresh (see HEARTBEAT_STALE_MS).
//
// Everything OS-ish is injectable (fs, now, pidAlive, random) so the module can
// be unit-tested without touching the real filesystem.

import * as defaultFs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

// ── Constants ─────────────────────────────────────────────────────

/** Default state directory (overridable with PI_SIGNAL_SESSION_STATE_DIR). */
export const DEFAULT_STATE_DIR = path.join(os.homedir(), ".pi", "signal");
export const STATE_FILENAME = "session-state.json";
export const LOCK_FILENAME = "session-state.json.lock";

/** Heartbeat interval: 30s ± 3s jitter. */
export const HEARTBEAT_INTERVAL_MS = 30_000;
export const HEARTBEAT_JITTER_MS = 3_000;

/** A heartbeat older than this means the session is considered dead. */
export const HEARTBEAT_STALE_MS = 96_000;

/** Lock is considered abandoned when older than this (or its pid is gone). */
export const LOCK_STALE_MS = 5_000;
const LOCK_RETRY_INTERVAL_MS = 10;
const LOCK_RETRY_TIMEOUT_MS = 500;

/** Alias-free alphabet for Signal session IDs (no 0/O/1/I). */
const SIGNAL_ID_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";
export const SIGNAL_ID_LENGTH = 6;

// ── Types ─────────────────────────────────────────────────────────

export interface SessionEntry {
	/** Short, human-friendly Signal session id (the `/session` number). */
	signalId: string;
	/** pi's own session id. */
	piSessionId: string;
	/** Optional session name. */
	name?: string;
	/** Process id of the pi instance owning the session. */
	pid: number;
	/** Wall-clock ms when the session registered. */
	startedAt: number;
	/** Wall-clock ms of the last heartbeat. */
	lastHeartbeat: number;
	/** Wall-clock ms of the last outbound Signal message (0 if never). */
	lastSentAt: number;
}

export interface RegistryState {
	/** signalId of the session that should receive Signal traffic. */
	selectedSessionId: string | null;
	sessions: Record<string, SessionEntry>;
	updatedAt: number;
}

/** Injectable dependencies (all default to real implementations). */
export interface RegistryDeps {
	fs?: {
		readFileSync: (p: string, enc: string) => string;
		writeFileSync: (p: string, data: string, opts?: unknown) => void;
		renameSync: (from: string, to: string) => void;
		unlinkSync: (p: string) => void;
		existsSync: (p: string) => boolean;
		mkdirSync: (p: string, opts?: unknown) => void;
		openSync?: (p: string, flags: string) => number;
		closeSync?: (fd: number) => void;
	};
	now?: () => number;
	pidAlive?: (pid: number) => boolean;
	random?: () => number;
	/** Injectable sleep for lock retry loops (tests pass a no-op). */
	sleep?: (ms: number) => void;
	stateDir?: string;
	/** pid of the *current* process (for lock ownership). */
	selfPid?: number;
}

/** Liveness evaluation of a single registry entry. */
export interface Liveness {
	active: boolean;
	reason?: "no-pid" | "dead-pid" | "stale-heartbeat";
}

// ── Defaults ──────────────────────────────────────────────────────

export function defaultPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		// EPERM means the process exists but belongs to another user.
		return (err as NodeJS.ErrnoException)?.code === "EPERM";
	}
}

export function resolveStateDir(override?: string): string {
	return (
		override ||
		process.env.PI_SIGNAL_SESSION_STATE_DIR ||
		DEFAULT_STATE_DIR
	);
}

/** Empty registry state. */
export function emptyState(): RegistryState {
	return { selectedSessionId: null, sessions: {}, updatedAt: 0 };
}

// ── Liveness ──────────────────────────────────────────────────────

/**
 * Determine whether a registry entry represents a live session.
 * A session is active iff its pid exists and its heartbeat is fresh.
 * `staleMs` defaults to HEARTBEAT_STALE_MS.
 */
export function evaluateLiveness(
	entry: Pick<SessionEntry, "pid" | "lastHeartbeat">,
	opts: {
		now: number;
		pidAlive: (pid: number) => boolean;
		staleMs?: number;
	},
): Liveness {
	const staleMs = opts.staleMs ?? HEARTBEAT_STALE_MS;
	if (!entry || !entry.pid) return { active: false, reason: "no-pid" };
	if (!opts.pidAlive(entry.pid)) return { active: false, reason: "dead-pid" };
	if (opts.now - entry.lastHeartbeat >= staleMs) {
		return { active: false, reason: "stale-heartbeat" };
	}
	return { active: true };
}

// ── Signal IDs ────────────────────────────────────────────────────

/**
 * Generate a short Signal session id (SIGNAL_ID_LENGTH chars) from the
 * ambiguity-free alphabet, avoiding anything in `taken`.
 */
export function generateSignalId(
	random: () => number,
	taken: Iterable<string> = [],
): string {
	const existing = new Set(taken);
	for (let attempt = 0; attempt < 1000; attempt++) {
		let id = "";
		for (let i = 0; i < SIGNAL_ID_LENGTH; i++) {
			const idx = Math.floor(random() * SIGNAL_ID_ALPHABET.length);
			id += SIGNAL_ID_ALPHABET[Math.min(idx, SIGNAL_ID_ALPHABET.length - 1)];
		}
		if (!existing.has(id)) return id;
	}
	// Astronomically unlikely; fall back to a longer id.
	throw new Error("Unable to generate a unique Signal session id");
}

// ── Pure state helpers (no I/O) ───────────────────────────────────

/** Parse raw JSON text into registry state, tolerating garbage. */
export function parseState(text: string | null | undefined): RegistryState {
	if (!text || !text.trim()) return emptyState();
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return emptyState();
	}
	if (!raw || typeof raw !== "object") return emptyState();
	const obj = raw as Record<string, unknown>;

	const sessions: Record<string, SessionEntry> = {};
	const rawSessions = obj.sessions;
	if (rawSessions && typeof rawSessions === "object") {
		for (const [key, value] of Object.entries(
			rawSessions as Record<string, unknown>,
		)) {
			if (!value || typeof value !== "object") continue;
			const e = value as Record<string, unknown>;
			if (typeof e.signalId !== "string" || !e.signalId) continue;
			sessions[key] = {
				signalId: e.signalId,
				piSessionId: typeof e.piSessionId === "string" ? e.piSessionId : "",
				name: typeof e.name === "string" ? e.name : undefined,
				pid: typeof e.pid === "number" ? e.pid : 0,
				startedAt: typeof e.startedAt === "number" ? e.startedAt : 0,
				lastHeartbeat:
					typeof e.lastHeartbeat === "number" ? e.lastHeartbeat : 0,
				lastSentAt: typeof e.lastSentAt === "number" ? e.lastSentAt : 0,
			};
		}
	}

	return {
		selectedSessionId:
			typeof obj.selectedSessionId === "string" ? obj.selectedSessionId : null,
		sessions,
		updatedAt: typeof obj.updatedAt === "number" ? obj.updatedAt : 0,
	};
}

/** Serialize registry state (stable key order for readable diffs). */
export function serializeState(state: RegistryState): string {
	const sessions: Record<string, SessionEntry> = {};
	for (const key of Object.keys(state.sessions).sort()) {
		const e = state.sessions[key];
		sessions[key] = {
			signalId: e.signalId,
			piSessionId: e.piSessionId,
			...(e.name ? { name: e.name } : {}),
			pid: e.pid,
			startedAt: e.startedAt,
			lastHeartbeat: e.lastHeartbeat,
			lastSentAt: e.lastSentAt,
		};
	}
	return JSON.stringify(
		{
			selectedSessionId: state.selectedSessionId,
			sessions,
			updatedAt: state.updatedAt,
		},
		null,
		2,
	);
}

/**
 * Remove entries that are no longer live. Returns a new state object.
 * The caller can pass `keep` to force-keep a specific signalId (used so a
 * session never reaps itself while its heartbeat write is in flight).
 */
export function reapSessions(
	state: RegistryState,
	opts: {
		now: number;
		pidAlive: (pid: number) => boolean;
		staleMs?: number;
		keep?: string | null;
	},
): { state: RegistryState; removed: SessionEntry[] } {
	const sessions: Record<string, SessionEntry> = {};
	const removed: SessionEntry[] = [];

	for (const [key, entry] of Object.entries(state.sessions)) {
		if (opts.keep && key === opts.keep) {
			sessions[key] = entry;
			continue;
		}
		const liveness = evaluateLiveness(entry, {
			now: opts.now,
			pidAlive: opts.pidAlive,
			staleMs: opts.staleMs,
		});
		if (liveness.active) {
			sessions[key] = entry;
		} else {
			removed.push(entry);
		}
	}

	return { state: { ...state, sessions }, removed };
}

/** List active entries, newest-started first. */
export function listActive(state: RegistryState): SessionEntry[] {
	return Object.values(state.sessions).sort(
		(a, b) => b.startedAt - a.startedAt || a.signalId.localeCompare(b.signalId),
	);
}

/**
 * Choose the default target session when nothing (or nothing valid) is
 * selected: the session that most recently sent a Signal message; if none
 * has ever sent one, the most recently started session.
 */
export function chooseDefaultSession(state: RegistryState): SessionEntry | null {
	const active = listActive(state);
	if (active.length === 0) return null;

	const sent = active
		.filter((s) => s.lastSentAt > 0)
		.sort((a, b) => b.lastSentAt - a.lastSentAt);
	if (sent.length > 0) return sent[0];

	return active[0];
}

/**
 * Resolve the session that should receive traffic, applying the fallback
 * rule. Returns `{ entry, fellBack }`. When `selectedSessionId` points at a
 * dead/missing session, the default is returned.
 */
export function resolveSelected(
	state: RegistryState,
): { entry: SessionEntry | null; fellBack: boolean } {
	const selected = state.selectedSessionId
		? state.sessions[state.selectedSessionId]
		: null;
	if (selected) return { entry: selected, fellBack: false };

	const fallback = chooseDefaultSession(state);
	return { entry: fallback, fellBack: fallback !== null };
}

/**
 * Resolve a `/session <query>` argument against the active set.
 * Matches an exact signalId first, then a unique prefix.
 */
export function resolveSessionQuery(
	query: string,
	active: SessionEntry[],
): { entry: SessionEntry | null; ambiguous: boolean } {
	const q = (query || "").trim().toLowerCase();
	if (!q) return { entry: null, ambiguous: false };

	const exact = active.find((s) => s.signalId === q);
	if (exact) return { entry: exact, ambiguous: false };

	const prefixMatches = active.filter((s) => s.signalId.startsWith(q));
	if (prefixMatches.length === 1) {
		return { entry: prefixMatches[0], ambiguous: false };
	}
	if (prefixMatches.length > 1) return { entry: null, ambiguous: true };
	return { entry: null, ambiguous: false };
}

// ── Store (I/O with injected deps) ────────────────────────────────

export class SessionRegistry {
	private fs: NonNullable<RegistryDeps["fs"]>;
	private now: () => number;
	private pidAlive: (pid: number) => boolean;
	private random: () => number;
	private sleep: (ms: number) => void;
	private selfPid: number;
	readonly stateDir: string;
	readonly statePath: string;
	readonly lockPath: string;

	constructor(deps: RegistryDeps = {}) {
		this.fs = deps.fs ?? (defaultFs as unknown as NonNullable<RegistryDeps["fs"]>);
		this.now = deps.now ?? Date.now;
		this.pidAlive = deps.pidAlive ?? defaultPidAlive;
		this.random = deps.random ?? Math.random;
		this.sleep = deps.sleep ?? ((ms) => {
			const end = Date.now() + ms;
			while (Date.now() < end) { /* spin */ }
		});
		this.selfPid = deps.selfPid ?? process.pid;
		this.stateDir = resolveStateDir(deps.stateDir);
		this.statePath = path.join(this.stateDir, STATE_FILENAME);
		this.lockPath = path.join(this.stateDir, LOCK_FILENAME);
	}

	// ── low-level helpers ──────────────────────────────────────────

	private ensureDir(): void {
		if (!this.fs.existsSync(this.stateDir)) {
			this.fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
		}
	}

	/** Read raw state without taking the lock. */
	read(): RegistryState {
		let text: string | null = null;
		try {
			text = this.fs.readFileSync(this.statePath, "utf8");
		} catch {
			text = null;
		}
		return parseState(text);
	}

	/** Atomic write: temp file + rename. */
	private writeState(state: RegistryState): void {
		this.ensureDir();
		const tmp = `${this.statePath}.tmp.${this.selfPid}`;
		const body = serializeState({ ...state, updatedAt: this.now() });
		// Mode 0600: the state file can contain session names/paths.
		this.fs.writeFileSync(tmp, body, { mode: 0o600 });
		this.fs.renameSync(tmp, this.statePath);
	}

	/** Read + reap dead entries (does not write). */
	private readReaped(keep?: string | null): {
		state: RegistryState;
		removed: SessionEntry[];
	} {
		return reapSessions(this.read(), {
			now: this.now(),
			pidAlive: this.pidAlive,
			keep,
		});
	}

	// ── locking ────────────────────────────────────────────────────

	/** Try to acquire the lock file once. Returns true on success. */
	private tryAcquireLock(): boolean {
		this.ensureDir();
		try {
			this.fs.writeFileSync(
				this.lockPath,
				JSON.stringify({ pid: this.selfPid, ts: this.now() }),
				{ flag: "wx", mode: 0o600 },
			);
			return true;
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
		}

		// Contended: reclaim if the holder is gone or the lock is stale.
		let holder: { pid?: number; ts?: number } | null = null;
		try {
			holder = JSON.parse(this.fs.readFileSync(this.lockPath, "utf8"));
		} catch {
			holder = null;
		}
		const holderDead =
			!holder || !holder.pid || !this.pidAlive(holder.pid);
		const lockStale = !holder?.ts || this.now() - holder.ts > LOCK_STALE_MS;
		if (holderDead || lockStale) {
			try {
				this.fs.unlinkSync(this.lockPath);
			} catch {
				// Someone else reclaimed it first — retry on the next loop.
			}
			try {
				this.fs.writeFileSync(
					this.lockPath,
					JSON.stringify({ pid: this.selfPid, ts: this.now() }),
					{ flag: "wx", mode: 0o600 },
				);
				return true;
			} catch {
				return false;
			}
		}
		return false;
	}

	private releaseLock(): void {
		try {
			this.fs.unlinkSync(this.lockPath);
		} catch {
			// Already released.
		}
	}

	/**
	 * Run `fn` under the write lock. `fn` receives freshly-read, reaped state
	 * and returns the new state to persist (or null to skip the write).
	 */
	private withLock<T>(
		keep: string | null | undefined,
		fn: (state: RegistryState) => { state: RegistryState | null; result: T },
	): T {
		const deadline = Date.now() + LOCK_RETRY_TIMEOUT_MS;
		let acquired = this.tryAcquireLock();
		while (!acquired && Date.now() < deadline) {
			this.sleep(LOCK_RETRY_INTERVAL_MS);
			acquired = this.tryAcquireLock();
		}
		if (!acquired) {
			throw new Error(
				`Could not acquire Signal session registry lock at ${this.lockPath}`,
			);
		}

		try {
			const state = this.readReaped(keep).state;
			const { state: next, result } = fn(state);
			if (next) this.writeState(next);
			return result;
		} finally {
			this.releaseLock();
		}
	}

	// ── public API ─────────────────────────────────────────────────

	/**
	 * Register (or re-register) a session. Re-uses the existing signalId when
	 * the same piSessionId is already present. If nothing is selected yet,
	 * the new session becomes the selection.
	 */
	registerSession(opts: {
		piSessionId: string;
		name?: string;
	}): SessionEntry {
		return this.withLock(null, (state) => {
			const existing = Object.values(state.sessions).find(
				(s) => s.piSessionId === opts.piSessionId,
			);
			const taken = Object.values(state.sessions).map((s) => s.signalId);
			const signalId = existing?.signalId ?? generateSignalId(this.random, taken);
			const now = this.now();

			const entry: SessionEntry = {
				signalId,
				piSessionId: opts.piSessionId,
				name: opts.name ?? existing?.name,
				pid: this.selfPid,
				startedAt: existing?.startedAt ?? now,
				lastHeartbeat: now,
				lastSentAt: existing?.lastSentAt ?? 0,
			};

			const sessions = { ...state.sessions, [signalId]: entry };
			const selectedSessionId =
				state.selectedSessionId && sessions[state.selectedSessionId]
					? state.selectedSessionId
					: signalId;

			return {
				state: { ...state, sessions, selectedSessionId },
				result: entry,
			};
		});
	}

	/** Remove a session (called on session_shutdown). Idempotent. */
	unregisterSession(signalId: string): boolean {
		return this.withLock(signalId, (state) => {
			if (!state.sessions[signalId]) {
				return { state: null, result: false };
			}
			const sessions = { ...state.sessions };
			delete sessions[signalId];
			const selectedSessionId =
				state.selectedSessionId === signalId ? null : state.selectedSessionId;
			return {
				state: { ...state, sessions, selectedSessionId },
				result: true,
			};
		});
	}

	/** Refresh the heartbeat for a session. */
	heartbeat(signalId: string): void {
		this.withLock(signalId, (state) => {
			const entry = state.sessions[signalId];
			if (!entry) return { state: null, result: undefined };
			const sessions = {
				...state.sessions,
				[signalId]: {
					...entry,
					pid: this.selfPid,
					lastHeartbeat: this.now(),
				},
			};
			return { state: { ...state, sessions }, result: undefined };
		});
	}

	/**
	 * Return the active sessions (dead entries are reaped and pruned from the
	 * file on access). Optionally force-includes `keep` so a session always
	 * sees itself.
	 */
	listActiveSessions(keep?: string | null): SessionEntry[] {
		return this.withLock(keep ?? null, (state) => {
			const reaped = reapSessions(state, {
				now: this.now(),
				pidAlive: this.pidAlive,
				keep,
			});
			let next = reaped.state;

			// Ensure a valid selection exists (fallback rule).
			const resolved = resolveSelected(next);
			if (resolved.entry && resolved.fellBack) {
				next = { ...next, selectedSessionId: resolved.entry.signalId };
			}

			return {
				state: next,
				result: listActive(next),
			};
		});
	}

	/** Explicitly select a session by signal id. */
	selectSession(signalId: string): { ok: boolean; entry: SessionEntry | null } {
		return this.withLock(null, (state) => {
			const entry = state.sessions[signalId];
			if (!entry) return { state: null, result: { ok: false, entry: null } };
			return {
				state: { ...state, selectedSessionId: signalId },
				result: { ok: true, entry },
			};
		});
	}

	/** Record that a session sent a Signal message (updates lastSentAt). */
	recordOutboundSend(signalId: string): void {
		this.withLock(signalId, (state) => {
			const entry = state.sessions[signalId];
			if (!entry) return { state: null, result: undefined };
			const sessions = {
				...state.sessions,
				[signalId]: { ...entry, lastSentAt: this.now() },
			};
			return { state: { ...state, sessions }, result: undefined };
		});
	}

	/**
	 * Resolve which session should receive traffic right now, persisting the
	 * fallback selection when it kicks in.
	 */
	getSelectedSession(): {
		entry: SessionEntry | null;
		fellBack: boolean;
		all: SessionEntry[];
	} {
		const result = this.withLock(null, (s) => {
			const reaped = reapSessions(s, {
				now: this.now(),
				pidAlive: this.pidAlive,
			});
			const resolved = resolveSelected(reaped.state);
			const nextSelection =
				resolved.entry && resolved.fellBack
					? resolved.entry.signalId
					: reaped.state.selectedSessionId;
			// Always persist: reaping is a real change even when the selection
			// is unchanged (e.g. entries dropped with nothing selected).
			const next = { ...reaped.state, selectedSessionId: nextSelection };
			return {
				state: next,
				result: { resolved, all: listActive(reaped.state) },
			};
		});
		return { entry: result.resolved.entry, fellBack: result.resolved.fellBack, all: result.all };
	}

	/** Re-point the selection after /clear created a new pi session. */
	replaceSessionOnClear(opts: {
		oldSignalId: string;
		newPiSessionId: string;
		name?: string;
	}): SessionEntry {
		return this.withLock(null, (state) => {
			const old = state.sessions[opts.oldSignalId];
			const taken = Object.values(state.sessions).map((s) => s.signalId);
			const signalId =
				old?.signalId ?? generateSignalId(this.random, taken);
			const now = this.now();

			const sessions = { ...state.sessions };
			sessions[signalId] = {
				signalId,
				piSessionId: opts.newPiSessionId,
				name: opts.name ?? old?.name,
				pid: this.selfPid,
				startedAt: now,
				lastHeartbeat: now,
				lastSentAt: old?.lastSentAt ?? 0,
			};

			return {
				state: { ...state, sessions, selectedSessionId: signalId },
				result: sessions[signalId],
			};
		});
	}
}

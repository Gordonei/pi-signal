/**
 * Tests for the `/session` reply arbitration in signal.ts.
 *
 * Every session receives a `/session` message (the routing gate exempts it so
 * switching works from anywhere). This suite pins the rule that exactly ONE
 * session replies — otherwise N running sessions each send an
 * acknowledgement and the user sees duplicates in Signal.
 *
 * The registry is the real one, backed by an in-memory fs.
 */

import {
	SessionRegistry,
	resolveSessionQuery,
	type RegistryDeps,
	type SessionEntry,
} from "../../extensions/session-registry";
import {
	buildSessionListResponse,
	buildSessionSelectResponse,
	buildSessionSelectFailedResponse,
} from "../../extensions/commands";

// ── In-memory fs ───────────────────────────────────────────────────

function makeMemFs() {
	const files = new Map<string, string>();
	const dirs = new Set<string>();
	return {
		files,
		fs: {
			readFileSync(p: string) {
				if (!files.has(p)) {
					const err: NodeJS.ErrnoException = new Error(`ENOENT: ${p}`);
					err.code = "ENOENT";
					throw err;
				}
				return files.get(p)!;
			},
			writeFileSync(p: string, data: string, opts?: { flag?: string }) {
				if (opts?.flag === "wx" && files.has(p)) {
					const err: NodeJS.ErrnoException = new Error(`EEXIST: ${p}`);
					err.code = "EEXIST";
					throw err;
				}
				files.set(p, data);
			},
			renameSync(from: string, to: string) {
				files.set(to, files.get(from)!);
				files.delete(from);
			},
			unlinkSync(p: string) {
				files.delete(p);
			},
			existsSync(p: string) {
				return files.has(p) || dirs.has(p);
			},
			mkdirSync(p: string) {
				dirs.add(p);
			},
		},
	};
}

function seedRandom(seed = 999): () => number {
	let x = seed;
	return () => {
		x = (x * 1103515245 + 12345) % 2147483648;
		return x / 2147483648;
	};
}

interface World {
	registry: SessionRegistry;
	/** Process ids considered alive (all injected fake pids). */
	alive: Set<number>;
	now: () => number;
}

/**
 * Create a world with `n` registered sessions, each with its own registry
 * instance (as separate pi processes would have).
 */
function makeWorld(n: number): {
	world: World;
	sessions: Array<{ signalId: string; pid: number; registry: SessionRegistry }>;
} {
	const mem = makeMemFs();
	const alive = new Set<number>();
	const now = () => 1_000_000;
	const random = seedRandom();

	const makeRegistry = (pid: number) => {
		const deps: RegistryDeps = {
			fs: mem.fs as RegistryDeps["fs"],
			now,
			pidAlive: (p) => alive.has(p),
			random,
			sleep: () => {},
			stateDir: "/state",
			selfPid: pid,
		};
		return new SessionRegistry(deps);
	};

	const sessions: Array<{
		signalId: string;
		pid: number;
		registry: SessionRegistry;
	}> = [];

	for (let i = 0; i < n; i++) {
		const pid = 500 + i;
		alive.add(pid);
		const registry = makeRegistry(pid);
		const entry = registry.registerSession({ piSessionId: `pi-${i}` });
		sessions.push({ signalId: entry.signalId, pid, registry });
	}

	return { world: { registry: sessions[0].registry, alive, now }, sessions };
}

// ── Mirror of signal.ts handleSessionCommand ───────────────────────

/**
 * Faithful port of `handleSessionCommand` from signal.ts. `mySignalId` is the
 * session running the handler; returns the replies that session would send.
 */
function handleSessionCommand(
	sessions: SessionEntry[],
	registry: SessionRegistry,
	mySignalId: string,
	args: string[],
): string[] {
	const replies: string[] = [];
	const reply = (t: string) => replies.push(t);

	const currentSelectedId = (active: SessionEntry[]) => {
		try {
			const selected = registry.getSelectedSession().entry?.signalId ?? null;
			return selected && active.some((s) => s.signalId === selected)
				? selected
				: null;
		} catch {
			return null;
		}
	};

	const selectedBefore = currentSelectedId(sessions);

	// No argument: list sessions.
	if (args.length === 0 || !args[0].trim()) {
		if (selectedBefore && selectedBefore !== mySignalId) return replies;
		reply(
			buildSessionListResponse({
				sessions,
				selectedId: selectedBefore,
				currentId: mySignalId,
			}).message,
		);
		return replies;
	}

	const query = args[0].trim();
	const { entry, ambiguous } = resolveSessionQuery(query, sessions);

	if (!entry) {
		if (selectedBefore && selectedBefore !== mySignalId) return replies;
		reply(
			buildSessionSelectFailedResponse({
				query,
				sessions,
				selectedId: selectedBefore,
				currentId: mySignalId,
				reason: ambiguous ? "ambiguous" : "not-found",
			}).message,
		);
		return replies;
	}

	registry.selectSession(entry.signalId);

	// Exactly one acknowledgement: from the session that now owns routing.
	if (entry.signalId !== mySignalId) return replies;
	reply(
		buildSessionSelectResponse({
			entry,
			isSelf: entry.signalId === mySignalId,
		}).message,
	);
	return replies;
}

/** Deliver a `/session` message to every session; return all replies. */
function deliverToAll(
	sessions: Array<{ signalId: string; registry: SessionRegistry }>,
	world: World,
	args: string[],
): Array<{ from: string; reply: string }> {
	const out: Array<{ from: string; reply: string }> = [];
	for (const s of sessions) {
		const active = s.registry.listActiveSessions(s.signalId);
		const replies = handleSessionCommand(active, world.registry, s.signalId, args);
		for (const reply of replies) out.push({ from: s.signalId, reply });
	}
	return out;
}

// ── Tests ──────────────────────────────────────────────────────────

describe("/session reply arbitration", () => {
	it("bare /session produces exactly one reply across sessions", () => {
		const { world, sessions } = makeWorld(3);
		const replies = deliverToAll(sessions, world, []);
		expect(replies).toHaveLength(1);
		// The selected session answers (the first one registered).
		expect(replies[0].from).toBe(sessions[0].signalId);
		expect(replies[0].reply).toContain("📱 Signal sessions");
	});

	it("bare /session lists all active sessions", () => {
		const { world, sessions } = makeWorld(3);
		const replies = deliverToAll(sessions, world, []);
		for (const s of sessions) {
			expect(replies[0].reply).toContain(s.signalId);
		}
	});

	it("/session <id> produces exactly one reply, from the newly selected session", () => {
		const { world, sessions } = makeWorld(3);
		const target = sessions[2];

		const replies = deliverToAll(sessions, world, [target.signalId]);
		expect(replies).toHaveLength(1);
		expect(replies[0].from).toBe(target.signalId);
		expect(replies[0].reply).toContain("Signal messages now go to");
		expect(world.registry.getSelectedSession().entry?.signalId).toBe(
			target.signalId,
		);
	});

	it("/session <unknown> produces exactly one reply with the list", () => {
		const { world, sessions } = makeWorld(3);
		const replies = deliverToAll(sessions, world, ["zzz999"]);
		expect(replies).toHaveLength(1);
		expect(replies[0].from).toBe(sessions[0].signalId);
		expect(replies[0].reply).toContain("No active session matches");
		expect(replies[0].reply).toContain("📱 Signal sessions");
	});

	it("switching back to an already-selected session does not duplicate", () => {
		const { world, sessions } = makeWorld(2);
		const first = sessions[0].signalId;
		expect(deliverToAll(sessions, world, [first])).toHaveLength(1);
		expect(deliverToAll(sessions, world, [first])).toHaveLength(1);
	});

	it("repeated state sampling (heartbeat reads) does not change the reply count", () => {
		const { world, sessions } = makeWorld(3);
		for (const s of sessions) s.registry.heartbeat(s.signalId);
		expect(deliverToAll(sessions, world, [])).toHaveLength(1);
	});

	it("still answers when nothing is selected", () => {
		const { world, sessions } = makeWorld(1);
		world.registry.unregisterSession(sessions[0].signalId);
		// Re-register so there is exactly one active session but no selection.
		const entry = sessions[0].registry.registerSession({ piSessionId: "pi-0" });
		const active = sessions[0].registry.listActiveSessions(entry.signalId);
		// Selection exists after registration, so clear it explicitly.
		const store = sessions[0].registry as unknown as {
			withLock: (
				keep: string | null,
				fn: (s: { selectedSessionId: string | null }) => {
					state: unknown;
					result: unknown;
				},
			) => unknown;
		};
		store.withLock(entry.signalId, (s) => ({
			state: { ...s, selectedSessionId: null },
			result: null,
		}));

		const replies = handleSessionCommand(
			active,
			world.registry,
			entry.signalId,
			[],
		);
		expect(replies).toHaveLength(1);
	});

	it("one reply per '/session' delivery regardless of session count", () => {
		for (const n of [1, 2, 5]) {
			const { world, sessions } = makeWorld(n);
			expect(deliverToAll(sessions, world, [])).toHaveLength(1);
			expect(
				deliverToAll(sessions, world, [sessions[n - 1].signalId]),
			).toHaveLength(1);
			expect(deliverToAll(sessions, world, ["nope12"])).toHaveLength(1);
		}
	});
});

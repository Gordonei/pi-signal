/**
 * Tests for extensions/session-registry.ts
 *
 * All OS interaction is mocked: the in-memory `fs` implements the small
 * subset the registry uses, `pidAlive` and `now` are injected, and `sleep`
 * is a no-op. No real files, processes, or timers are touched.
 */

import {
	parseState,
	serializeState,
	emptyState,
	evaluateLiveness,
	generateSignalId,
	reapSessions,
	listActive,
	chooseDefaultSession,
	resolveSelected,
	resolveSessionQuery,
	defaultPidAlive,
	SessionRegistry,
	HEARTBEAT_STALE_MS,
	HEARTBEAT_INTERVAL_MS,
	HEARTBEAT_JITTER_MS,
	LOCK_STALE_MS,
	type RegistryDeps,
	type SessionEntry,
} from "../../extensions/session-registry";

// ── In-memory fs ────────────────────────────────────────────────────

interface MemFsOptions {
	/** pids considered alive by the mock. */
	alive?: Set<number>;
	/** Pre-existing files (path → contents). */
	files?: Record<string, string>;
	/** Force writeFileSync failures for specific paths. */
	failWrite?: Set<string>;
}

function makeMemFs(opts: MemFsOptions = {}) {
	const files = new Map<string, string>(Object.entries(opts.files ?? {}));
	const dirs = new Set<string>();
	const alive = opts.alive ?? new Set<number>([100]);
	const failWrite = opts.failWrite ?? new Set<string>();
	const writes: string[] = [];

	const fs = {
		readFileSync(p: string) {
			if (!files.has(p)) {
				const err: NodeJS.ErrnoException = new Error(`ENOENT: ${p}`);
				err.code = "ENOENT";
				throw err;
			}
			return files.get(p)!;
		},
		writeFileSync(p: string, data: string, writeOpts?: { flag?: string }) {
			if (failWrite.has(p)) throw new Error(`write refused: ${p}`);
			if ((writeOpts as { flag?: string })?.flag === "wx" && files.has(p)) {
				const err: NodeJS.ErrnoException = new Error(`EEXIST: ${p}`);
				err.code = "EEXIST";
				throw err;
			}
			files.set(p, data);
			writes.push(p);
		},
		renameSync(from: string, to: string) {
			if (!files.has(from)) throw new Error(`ENOENT: ${from}`);
			files.set(to, files.get(from)!);
			files.delete(from);
		},
		unlinkSync(p: string) {
			if (!files.has(p)) {
				const err: NodeJS.ErrnoException = new Error(`ENOENT: ${p}`);
				err.code = "ENOENT";
				throw err;
			}
			files.delete(p);
		},
		existsSync(p: string) {
			return files.has(p) || dirs.has(p);
		},
		mkdirSync(p: string) {
			dirs.add(p);
		},
	};

	return {
		fs,
		files,
		dirs,
		writes,
		alive,
		/** Contents of a file (undefined if absent). */
		peek: (p: string) => files.get(p),
	};
}

const STATE_DIR = "/state";
const STATE_PATH = `${STATE_DIR}/session-state.json`;
const LOCK_PATH = `${STATE_DIR}/session-state.json.lock`;

interface Harness {
	registry: SessionRegistry;
	mem: ReturnType<typeof makeMemFs>;
	setNow: (t: number) => void;
	advance: (ms: number) => void;
	setSelfPid: (pid: number) => void;
	state: () => ReturnType<typeof parseState>;
}

function harness(
	opts: MemFsOptions & { now?: number; selfPid?: number } = {},
): Harness {
	const mem = makeMemFs(opts);
	let now = opts.now ?? 1_000_000;

	const deps: RegistryDeps = {
		fs: mem.fs as RegistryDeps["fs"],
		now: () => now,
		pidAlive: (pid: number) => mem.alive.has(pid),
		// Variation across sequential calls keeps generated ids distinct.
		random: seedRandom(),
		sleep: () => {},
		stateDir: STATE_DIR,
		selfPid: opts.selfPid ?? 100,
	};

	const registry = new SessionRegistry(deps);
	const h: Harness = {
		registry,
		mem,
		setNow: (t: number) => {
			now = t;
		},
		advance: (ms: number) => {
			now += ms;
		},
		setSelfPid: (pid: number) => {
			// Swap the pid the registry writes/locks with (simulates a restart).
			Object.assign(registry, { selfPid: pid });
		},
		state: () => parseState(mem.peek(STATE_PATH) ?? null),
	};
	return h;
}

/** Deterministic pseudo-random generator for the harness. */
function seedRandom(seed = 12345): () => number {
	let x = seed;
	return () => {
		x = (x * 1103515245 + 12345) % 2147483648;
		return x / 2147483648;
	};
}

function seedState(mem: ReturnType<typeof makeMemFs>, state: unknown) {
	mem.files.set(STATE_PATH, JSON.stringify(state));
}

function entry(over: Partial<SessionEntry> = {}): SessionEntry {
	return {
		signalId: "abc234",
		piSessionId: "pi-1",
		pid: 100,
		startedAt: 1_000,
		lastHeartbeat: 1_000_000,
		lastSentAt: 0,
		...over,
	};
}

// ── Constants ───────────────────────────────────────────────────────

describe("constants", () => {
	it("heartbeat is 30s with 3s jitter and a 96s staleness cutoff", () => {
		expect(HEARTBEAT_INTERVAL_MS).toBe(30_000);
		expect(HEARTBEAT_JITTER_MS).toBe(3_000);
		expect(HEARTBEAT_STALE_MS).toBe(96_000);
	});
});

// ── Liveness ────────────────────────────────────────────────────────

describe("evaluateLiveness", () => {
	const now = 1_000_000;
	const alive = () => true;

	it("is active when pid is alive and heartbeat is fresh", () => {
		expect(
			evaluateLiveness({ pid: 42, lastHeartbeat: now - 1000 }, { now, pidAlive: alive }),
		).toEqual({ active: true });
	});

	it("is inactive when the pid is gone", () => {
		expect(
			evaluateLiveness(
				{ pid: 42, lastHeartbeat: now },
				{ now, pidAlive: () => false },
			),
		).toEqual({ active: false, reason: "dead-pid" });
	});

	it("is inactive when the pid is missing", () => {
		expect(
			evaluateLiveness({ pid: 0, lastHeartbeat: now }, { now, pidAlive: alive }),
		).toEqual({ active: false, reason: "no-pid" });
	});

	it("treats exactly 96000ms as stale", () => {
		expect(
			evaluateLiveness(
				{ pid: 42, lastHeartbeat: now - HEARTBEAT_STALE_MS + 1 },
				{ now, pidAlive: alive },
			).active,
		).toBe(true);
		expect(
			evaluateLiveness(
				{ pid: 42, lastHeartbeat: now - HEARTBEAT_STALE_MS },
				{ now, pidAlive: alive },
			).active,
		).toBe(false);
	});
});

// ── Signal IDs ──────────────────────────────────────────────────────

describe("generateSignalId", () => {
	it("is 6 chars from the ambiguity-free alphabet", () => {
		for (let i = 0; i < 50; i++) {
			const id = generateSignalId(Math.random);
			expect(id).toMatch(/^[2-9a-hjkmnp-z]{6}$/);
		}
	});

	it("avoids ids already taken", () => {
		// A fixed random of 0 yields "222222", which is taken, so a random
		// generator that then varies produces a different id.
		let calls = 0;
		const random = () => (calls++ === 0 ? 0 : (calls * 37 % 100) / 100);
		const id = generateSignalId(random, ["222222"]);
		expect(id).not.toBe("222222");
		expect(id).toMatch(/^[2-9a-hjkmnp-z]{6}$/);
	});

	it("regenerates when the first candidate collides", () => {
		let calls = 0;
		const random = () => {
			calls++;
			return calls === 1 ? 0 : 0.5;
		};
		const id = generateSignalId(random, ["222222"]);
		expect(id).not.toBe("222222");
		expect(id).toHaveLength(6);
	});
});

// ── Parsing / serialization ─────────────────────────────────────────

describe("parseState", () => {
	it("returns empty state for missing/invalid input", () => {
		expect(parseState(null)).toEqual(emptyState());
		expect(parseState("")).toEqual(emptyState());
		expect(parseState("not json")).toEqual(emptyState());
		expect(parseState("[]")).toEqual(emptyState());
	});

	it("parses a valid state and drops malformed entries", () => {
		const state = parseState(
			JSON.stringify({
				selectedSessionId: "abc234",
				sessions: {
					abc234: entry(),
					bad: { piSessionId: "x" }, // no signalId → dropped
					nully: null,
				},
				updatedAt: 123,
			}),
		);
		expect(state.selectedSessionId).toBe("abc234");
		expect(Object.keys(state.sessions)).toEqual(["abc234"]);
		expect(state.updatedAt).toBe(123);
	});

	it("defaults numeric fields and keeps names", () => {
		const state = parseState(
			JSON.stringify({
				sessions: { abc234: { signalId: "abc234", name: "work" } },
			}),
		);
		expect(state.sessions.abc234).toEqual({
			signalId: "abc234",
			piSessionId: "",
			name: "work",
			pid: 0,
			startedAt: 0,
			lastHeartbeat: 0,
			lastSentAt: 0,
		});
	});
});

describe("serializeState", () => {
	it("round-trips through parseState", () => {
		const state = {
			selectedSessionId: "abc234",
			sessions: { abc234: entry({ name: "work" }) },
			updatedAt: 99,
		};
		expect(parseState(serializeState(state))).toEqual(state);
	});

	it("sorts sessions by id and omits empty names", () => {
		const text = serializeState({
			selectedSessionId: null,
			sessions: {
				zzz: entry({ signalId: "zzz", name: "" }),
				aaa: entry({ signalId: "aaa" }),
			},
			updatedAt: 1,
		});
		expect(text.indexOf('"aaa"')).toBeLessThan(text.indexOf('"zzz"'));
		expect(text).not.toContain('"name"');
	});
});

// ── Reaping ─────────────────────────────────────────────────────────

describe("reapSessions", () => {
	const now = 1_000_000;

	it("removes dead pids and stale heartbeats, keeps live ones", () => {
		const state = {
			selectedSessionId: null,
			updatedAt: 0,
			sessions: {
				live: entry({ signalId: "live", pid: 1 }),
				dead: entry({ signalId: "dead", pid: 2 }),
				stale: entry({ signalId: "stale", pid: 1, lastHeartbeat: now - HEARTBEAT_STALE_MS }),
			},
		};
		const { state: next, removed } = reapSessions(state, {
			now,
			pidAlive: (pid) => pid === 1,
		});
		expect(Object.keys(next.sessions)).toEqual(["live"]);
		expect(removed.map((r) => r.signalId).sort()).toEqual(["dead", "stale"]);
	});

	it("force-keeps the given session id", () => {
		const state = {
			selectedSessionId: null,
			updatedAt: 0,
			sessions: { stale: entry({ signalId: "stale", pid: 2 }) },
		};
		const { state: next } = reapSessions(state, {
			now,
			pidAlive: () => false,
			keep: "stale",
		});
		expect(next.sessions.stale).toBeDefined();
	});
});

// ── Ordering / fallback ─────────────────────────────────────────────

describe("listActive", () => {
	it("orders by start time descending", () => {
		const state = {
			selectedSessionId: null,
			updatedAt: 0,
			sessions: {
				a: entry({ signalId: "a", startedAt: 1 }),
				b: entry({ signalId: "b", startedAt: 3 }),
				c: entry({ signalId: "c", startedAt: 2 }),
			},
		};
		expect(listActive(state).map((s) => s.signalId)).toEqual(["b", "c", "a"]);
	});
});

describe("chooseDefaultSession", () => {
	it("prefers the most recent outbound send", () => {
		const state = {
			selectedSessionId: null,
			updatedAt: 0,
			sessions: {
				a: entry({ signalId: "a", startedAt: 3, lastSentAt: 10 }),
				b: entry({ signalId: "b", startedAt: 1, lastSentAt: 50 }),
				c: entry({ signalId: "c", startedAt: 2, lastSentAt: 0 }),
			},
		};
		expect(chooseDefaultSession(state)?.signalId).toBe("b");
	});

	it("falls back to most recently started when nothing has sent", () => {
		const state = {
			selectedSessionId: null,
			updatedAt: 0,
			sessions: {
				a: entry({ signalId: "a", startedAt: 1 }),
				b: entry({ signalId: "b", startedAt: 9 }),
			},
		};
		expect(chooseDefaultSession(state)?.signalId).toBe("b");
	});

	it("returns null when there are no sessions", () => {
		expect(chooseDefaultSession(emptyState())).toBeNull();
	});
});

describe("resolveSelected", () => {
	it("returns the selected session unchanged", () => {
		const state = {
			selectedSessionId: "a",
			updatedAt: 0,
			sessions: { a: entry({ signalId: "a" }), b: entry({ signalId: "b", lastSentAt: 9 }) },
		};
		const r = resolveSelected(state);
		expect(r.entry?.signalId).toBe("a");
		expect(r.fellBack).toBe(false);
	});

	it("falls back when the selection is missing", () => {
		const state = {
			selectedSessionId: "gone",
			updatedAt: 0,
			sessions: { b: entry({ signalId: "b", lastSentAt: 9 }) },
		};
		const r = resolveSelected(state);
		expect(r.entry?.signalId).toBe("b");
		expect(r.fellBack).toBe(true);
	});
});

describe("resolveSessionQuery", () => {
	const active = [
		entry({ signalId: "abc234" }),
		entry({ signalId: "abd345" }),
		entry({ signalId: "xyz789" }),
	];

	it("matches an exact id", () => {
		expect(resolveSessionQuery("abc234", active).entry?.signalId).toBe("abc234");
	});

	it("matches a unique prefix (case-insensitive)", () => {
		expect(resolveSessionQuery("ab", active).entry).toBeNull();
		expect(resolveSessionQuery("ABC", active).entry?.signalId).toBe("abc234");
		expect(resolveSessionQuery("x", active).entry?.signalId).toBe("xyz789");
	});

	it("reports ambiguity", () => {
		const r = resolveSessionQuery("ab", active);
		expect(r.entry).toBeNull();
		expect(r.ambiguous).toBe(true);
	});

	it("reports not-found", () => {
		const r = resolveSessionQuery("qqq", active);
		expect(r.entry).toBeNull();
		expect(r.ambiguous).toBe(false);
	});

	it("handles empty queries", () => {
		expect(resolveSessionQuery("  ", active)).toEqual({ entry: null, ambiguous: false });
	});
});

// ── Registry I/O ────────────────────────────────────────────────────

describe("SessionRegistry registration", () => {
	it("writes state to a temp file and renames atomically", () => {
		const h = harness();
		const e = h.registry.registerSession({ piSessionId: "pi-1" });

		expect(e.pid).toBe(100);
		expect(h.mem.peek(STATE_PATH)).toBeDefined();
		// Temp file cleaned up by the rename.
		expect(h.mem.peek(`${STATE_PATH}.tmp.100`)).toBeUndefined();
		// Lock released.
		expect(h.mem.peek(LOCK_PATH)).toBeUndefined();
	});

	it("makes the first session the selection", () => {
		const h = harness();
		const e = h.registry.registerSession({ piSessionId: "pi-1" });
		expect(h.state().selectedSessionId).toBe(e.signalId);
	});

	it("re-uses the signal id for the same pi session id", () => {
		const h = harness();
		const first = h.registry.registerSession({ piSessionId: "pi-1", name: "work" });
		const second = h.registry.registerSession({ piSessionId: "pi-1" });
		expect(second.signalId).toBe(first.signalId);
		expect(second.name).toBe("work");
		expect(Object.keys(h.state().sessions)).toHaveLength(1);
	});

	it("keeps an existing selection when another session registers", () => {
		const h = harness();
		const a = h.registry.registerSession({ piSessionId: "pi-1" });
		h.setSelfPid(200);
		h.mem.alive.add(200);
		h.registry.registerSession({ piSessionId: "pi-2" });
		expect(h.state().selectedSessionId).toBe(a.signalId);
	});

	it("does not leak the lock when the write fails", () => {
		const mem = makeMemFs();
		mem.files.set(LOCK_PATH, "");
		mem.files.delete(LOCK_PATH);
		const h = harness({ failWrite: new Set([`${STATE_PATH}.tmp.100`]) });
		expect(() => h.registry.registerSession({ piSessionId: "pi-1" })).toThrow();
		expect(h.mem.peek(LOCK_PATH)).toBeUndefined();
	});
});

describe("SessionRegistry heartbeat", () => {
	it("refreshes lastHeartbeat", () => {
		const h = harness({ now: 1_000_000 });
		const e = h.registry.registerSession({ piSessionId: "pi-1" });
		h.advance(30_000);
		h.registry.heartbeat(e.signalId);
		expect(h.state().sessions[e.signalId].lastHeartbeat).toBe(1_030_000);
	});

	it("is a no-op for unknown sessions", () => {
		const h = harness();
		expect(() => h.registry.heartbeat("zzz999")).not.toThrow();
	});

	it("keeps a heartbeat-updated session active after decoding staleness", () => {
		const h = harness({ now: 1_000_000 });
		const e = h.registry.registerSession({ piSessionId: "pi-1" });
		console.error("BEFORE", JSON.stringify(h.state()));
		h.advance(HEARTBEAT_STALE_MS + 1);
		h.registry.heartbeat(e.signalId);
		expect(h.registry.listActiveSessions().map((s) => s.signalId)).toEqual([
			e.signalId,
		]);
	});
});

describe("SessionRegistry listing", () => {
	it("reaps dead sessions on access and prunes them from the file", () => {
		const h = harness();
		const a = h.registry.registerSession({ piSessionId: "pi-1" });
		h.setSelfPid(200);
		h.mem.alive.add(200);
		const b = h.registry.registerSession({ piSessionId: "pi-2" });

		// pid 100 dies.
		h.mem.alive.delete(100);

		const active = h.registry.listActiveSessions(b.signalId);
		expect(active.map((s) => s.signalId)).toEqual([b.signalId]);
		expect(h.state().sessions[a.signalId]).toBeUndefined();
	});

	it("always includes the caller via keep", () => {
		const h = harness();
		const e = h.registry.registerSession({ piSessionId: "pi-1" });
		h.mem.alive.delete(100); // own pid "gone" (simulated)
		const active = h.registry.listActiveSessions(e.signalId);
		expect(active.map((s) => s.signalId)).toEqual([e.signalId]);
	});

	it("re-selects the fallback when the selection is reaped", () => {
		const h = harness({ now: 1_000_000 });
		const a = h.registry.registerSession({ piSessionId: "pi-1" });
		h.setSelfPid(200);
		h.mem.alive.add(200);
		h.advance(1000);
		const b = h.registry.registerSession({ piSessionId: "pi-2" });

		// b sends most recently, so it is the fallback.
		h.registry.recordOutboundSend(b.signalId);
		// a was selected; make it die.
		h.mem.alive.delete(100);

		h.registry.listActiveSessions(b.signalId);
		expect(h.state().selectedSessionId).toBe(b.signalId);
		expect(h.state().sessions[a.signalId]).toBeUndefined();
	});

	it("reaps stale heartbeats even when the pid is alive", () => {
		const h = harness({ now: 1_000_000 });
		const e = h.registry.registerSession({ piSessionId: "pi-1" });
		h.advance(HEARTBEAT_STALE_MS + 1);
		// Reap of the only session: getSelectedSession has no keep, so it goes.
		const { entry: selected, all } = h.registry.getSelectedSession();
		expect(all).toHaveLength(0);
		expect(selected).toBeNull();
		// The reaped entry is gone from the file. The stale selectedSessionId is
		// left as-is; resolution falls back (and re-points) on the next read.
		expect(h.state().sessions).toEqual({});
	});
});

describe("SessionRegistry selection", () => {
	it("selects an existing session", () => {
		const h = harness();
		const a = h.registry.registerSession({ piSessionId: "pi-1" });
		h.setSelfPid(200);
		h.mem.alive.add(200);
		const b = h.registry.registerSession({ piSessionId: "pi-2" });

		const r = h.registry.selectSession(a.signalId);
		expect(r.ok).toBe(true);
		expect(h.state().selectedSessionId).toBe(a.signalId);

		const r2 = h.registry.selectSession(b.signalId);
		expect(r2.ok).toBe(true);
		expect(h.state().selectedSessionId).toBe(b.signalId);
	});

	it("refuses unknown sessions without changing state", () => {
		const h = harness();
		const a = h.registry.registerSession({ piSessionId: "pi-1" });
		const r = h.registry.selectSession("nope12");
		expect(r.ok).toBe(false);
		expect(h.state().selectedSessionId).toBe(a.signalId);
	});
});

describe("SessionRegistry outbound sends", () => {
	it("records lastSentAt and drives the fallback", () => {
		const h = harness({ now: 5000 });
		const a = h.registry.registerSession({ piSessionId: "pi-1" });
		h.setSelfPid(200);
		h.mem.alive.add(200);
		const b = h.registry.registerSession({ piSessionId: "pi-2" });

		h.registry.recordOutboundSend(a.signalId);
		expect(h.state().sessions[a.signalId].lastSentAt).toBe(5000);
		expect(h.state().sessions[b.signalId].lastSentAt).toBe(0);
	});

	it("is a no-op for unknown sessions", () => {
		const h = harness();
		h.registry.registerSession({ piSessionId: "pi-1" });
		expect(() => h.registry.recordOutboundSend("zzz999")).not.toThrow();
	});
});

describe("SessionRegistry unregistration", () => {
	it("removes the session and clears the selection", () => {
		const h = harness();
		const a = h.registry.registerSession({ piSessionId: "pi-1" });
		expect(h.registry.unregisterSession(a.signalId)).toBe(true);
		expect(h.state().sessions[a.signalId]).toBeUndefined();
		expect(h.state().selectedSessionId).toBeNull();
	});

	it("keeps the selection when unregistering a non-selected session", () => {
		const h = harness();
		const a = h.registry.registerSession({ piSessionId: "pi-1" });
		h.setSelfPid(200);
		h.mem.alive.add(200);
		const b = h.registry.registerSession({ piSessionId: "pi-2" });
		h.registry.unregisterSession(b.signalId);
		expect(h.state().selectedSessionId).toBe(a.signalId);
	});

	it("is idempotent", () => {
		const h = harness();
		const a = h.registry.registerSession({ piSessionId: "pi-1" });
		expect(h.registry.unregisterSession(a.signalId)).toBe(true);
		expect(h.registry.unregisterSession(a.signalId)).toBe(false);
	});
});

// ── Locking ─────────────────────────────────────────────────────────

describe("locking", () => {
	it("reclaims a lock held by a dead pid", () => {
		const h = harness();
		h.mem.files.set(LOCK_PATH, JSON.stringify({ pid: 999, ts: h.registry["now"]() }));
		const e = h.registry.registerSession({ piSessionId: "pi-1" });
		expect(e.signalId).toMatch(/^[2-9a-hjkmnp-z]{6}$/);
		expect(h.mem.peek(LOCK_PATH)).toBeUndefined();
	});

	it("reclaims a lock older than LOCK_STALE_MS", () => {
		const h = harness({ now: 1_000_000, alive: new Set([100, 999]) });
		h.mem.alive.add(999);
		h.mem.files.set(
			LOCK_PATH,
			JSON.stringify({ pid: 999, ts: 1_000_000 - LOCK_STALE_MS - 1 }),
		);
		expect(() => h.registry.registerSession({ piSessionId: "pi-1" })).not.toThrow();
		expect(h.mem.peek(LOCK_PATH)).toBeUndefined();
	});

	it("gives up when a live holder keeps the lock", () => {
		// The retry loop uses wall-clock Date.now() for its deadline, while the
		// injected clock is frozen, so the lock stays valid and acquisition
		// times out.
		const h = harness({ now: 1_000_000 });
		h.mem.files.set(LOCK_PATH, JSON.stringify({ pid: 100, ts: 1_000_000 }));
		expect(() => h.registry.registerSession({ piSessionId: "pi-1" })).toThrow(
			/Could not acquire/,
		);
	});

	it("treats a corrupt lock file as reclaimable", () => {
		const h = harness();
		h.mem.files.set(LOCK_PATH, "{{{not json");
		expect(() => h.registry.registerSession({ piSessionId: "pi-1" })).not.toThrow();
	});

	it("serializes read-modify-write across processes", () => {
		const h = harness();
		h.mem.alive.add(200);
		const a = h.registry.registerSession({ piSessionId: "pi-1" });
		h.setSelfPid(200);
		const b = h.registry.registerSession({ piSessionId: "pi-2" });

		// Both sessions are in the single state file (no lost update).
		const state = h.state();
		expect(state.sessions[a.signalId]).toBeDefined();
		expect(state.sessions[b.signalId]).toBeDefined();
	});
});

// ── Default pid liveness ────────────────────────────────────────────

describe("defaultPidAlive", () => {
	it("returns false for invalid pids", () => {
		expect(defaultPidAlive(0)).toBe(false);
		expect(defaultPidAlive(-1)).toBe(false);
		expect(defaultPidAlive(NaN)).toBe(false);
		expect(defaultPidAlive(1.5)).toBe(false);
	});

	it("returns true for a running pid", () => {
		expect(defaultPidAlive(process.pid)).toBe(true);
	});

	it("returns false for a pid that does not exist", () => {
		// Find an unused pid by trying to signal a very large one.
		expect(defaultPidAlive(2 ** 22 + 12345)).toBe(false);
	});
});

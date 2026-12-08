import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ClaimOwner, Lease, NewTask, TaskState } from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import { NewerSchemaError } from "../src/sqlite/open.js";
import { MIGRATIONS } from "../src/sqlite/schema.js";
import { SqliteTaskStore } from "../src/sqlite/sqlite-task-store.js";

function newTask(overrides: Partial<NewTask> = {}): NewTask {
  return {
    tenantId: "local",
    projectId: "demo",
    source: "manual",
    kind: "feature",
    title: "Add a health endpoint",
    description: "",
    attachments: [],
    priority: "normal",
    requestedBy: "operator",
    budgetUsd: 10,
    previews: { mode: "off" },
    language: "en",
    ...overrides,
  };
}

/** The runnable states of design 4.1 (the orchestrator computes the real list). */
const RUNNABLE: readonly TaskState[] = [
  "queued",
  "analyzing",
  "plan_ready",
  "building",
  "verifying",
  "reviewing",
  "approving",
  "merged",
  "learning",
];

const runner: ClaimOwner = { kind: "runner", runnerId: "r1", host: "pc" };
const cli: ClaimOwner = { kind: "cli", host: "pc", pid: 4242 };
const LEASE_MS = 90_000;

function tempDb(): string {
  return join(mkdtempSync(join(tmpdir(), "apptoria-queue-")), "factory.db");
}

describe("SqliteTaskStore as a TaskQueue", () => {
  let store: SqliteTaskStore;
  let clock = Date.UTC(2026, 11, 7, 9, 0, 0);
  const now = () => new Date(clock);
  const advance = (ms: number) => {
    clock += ms;
  };

  afterEach(async () => {
    const open = store as SqliteTaskStore | undefined;
    store = undefined as unknown as SqliteTaskStore;
    await open?.close();
  });

  async function queued(overrides: Partial<NewTask> = {}): Promise<string> {
    const { task } = await store.create(newTask(overrides));
    await store.enqueue("local", task.id);
    advance(1000);
    return task.id;
  }

  const claim = (maxActive = 3) =>
    store.claimNext({
      tenantId: "local",
      owner: runner,
      leaseMs: LEASE_MS,
      runnableStates: RUNNABLE,
      maxActive,
    });

  describe("Q1 migration", () => {
    it("migrates a milestone 2 database file: tasks keep their state and become manual", async () => {
      const path = tempDb();
      const old = new DatabaseSync(path);
      for (const sql of MIGRATIONS.slice(0, 2)) old.exec(sql);
      old.exec("PRAGMA user_version = 2");
      const task = {
        ...newTask(),
        id: "T-0001",
        createdAt: "2026-12-01T00:00:00.000Z",
      };
      old
        .prepare(
          `INSERT INTO tasks (tenant_id, id, project_id, state, priority, payload, note, created_at, updated_at)
           VALUES ('local', 'T-0001', 'demo', 'risk', 'normal', ?, 'parked', ?, ?)`,
        )
        .run(JSON.stringify(task), task.createdAt, task.createdAt);
      old.close();

      store = new SqliteTaskStore({ path, now });
      expect(store.schemaVersion).toBe(MIGRATIONS.length);
      const record = await store.get("local", "T-0001");
      expect(record).toMatchObject({ state: "risk", note: "parked", dispatch: "manual" });
      expect(record?.notBefore).toBeUndefined();
      expect(await store.abandonCount("local", "T-0001")).toBe(0);
      expect(await store.liveLeases("local")).toEqual([]);
    });

    it("refuses a database written by a newer build", () => {
      const path = tempDb();
      const newer = new DatabaseSync(path);
      newer.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`);
      newer.close();
      expect(() => new SqliteTaskStore({ path, now })).toThrow(NewerSchemaError);
      expect(() => new SqliteTaskStore({ path, now })).toThrow(
        "This database was written by a newer factory build. Update and rebuild the factory.",
      );
    });
  });

  describe("Q7 migration 4", () => {
    it("moves tasks parked at risk by milestone 3 to manual and leaves the others alone", async () => {
      const path = tempDb();
      const old = new DatabaseSync(path);
      for (const sql of MIGRATIONS.slice(0, 3)) old.exec(sql);
      old.exec("PRAGMA user_version = 3");
      const insert = old.prepare(
        `INSERT INTO tasks (tenant_id, id, project_id, state, priority, payload, note, created_at, updated_at, dispatch)
         VALUES ('local', ?, 'demo', ?, 'normal', ?, 'note', ?, ?, ?)`,
      );
      const rows: [string, TaskState, "runner" | "manual"][] = [
        ["T-0001", "risk", "runner"],
        ["T-0002", "risk", "manual"],
        ["T-0003", "building", "runner"],
        ["T-0004", "human_review", "runner"],
        ["T-0005", "queued", "manual"],
      ];
      for (const [id, state, dispatch] of rows) {
        const task = { ...newTask(), id, createdAt: "2026-12-01T00:00:00.000Z" };
        insert.run(id, state, JSON.stringify(task), task.createdAt, task.createdAt, dispatch);
      }
      old.close();

      store = new SqliteTaskStore({ path, now });
      expect(store.schemaVersion).toBe(6);
      expect(MIGRATIONS).toHaveLength(6);
      const dispatchOf = async (id: string) => (await store.get("local", id))?.dispatch;
      expect(await dispatchOf("T-0001")).toBe("manual");
      expect(await dispatchOf("T-0002")).toBe("manual");
      expect(await dispatchOf("T-0003")).toBe("runner");
      expect(await dispatchOf("T-0004")).toBe("runner");
      expect(await dispatchOf("T-0005")).toBe("manual");
      expect(await store.get("local", "T-0001")).toMatchObject({ state: "risk", note: "note" });
    });

    it("runs once: a task at risk with runner dispatch after the migration keeps it", async () => {
      const path = tempDb();
      store = new SqliteTaskStore({ path, now });
      const id = await queued();
      await store.close();
      const raw = new DatabaseSync(path);
      raw.prepare("UPDATE tasks SET state = 'risk' WHERE id = ?").run(id);
      raw.close();
      store = new SqliteTaskStore({ path, now });
      expect(store.schemaVersion).toBe(6);
      expect(await store.get("local", id)).toMatchObject({ state: "risk", dispatch: "runner" });
    });
  });

  describe("Q2 claimNext", () => {
    it("claims urgent first, then oldest, and does not change the state", async () => {
      store = new SqliteTaskStore({ path: ":memory:", now });
      const first = await queued({ title: "first" });
      const urgent = await queued({ title: "urgent", priority: "urgent" });
      const low = await queued({ title: "low", priority: "low" });
      const order: (string | undefined)[] = [];
      for (let i = 0; i < 4; i++) order.push((await claim(10))?.record.task.id);
      expect(order).toEqual([urgent, first, low, undefined]);
      for (const id of [first, urgent, low]) {
        expect((await store.get("local", id))?.state).toBe("queued");
      }
      expect(await store.activeCount("local")).toBe(3);
    });

    it("returns the lease with the owner, the state at claim, and the expiry", async () => {
      store = new SqliteTaskStore({ path: ":memory:", now });
      const id = await queued();
      const claimed = await claim();
      expect(claimed?.record).toMatchObject({ state: "queued", dispatch: "runner" });
      const lease = claimed?.lease as Lease;
      expect(lease).toMatchObject({
        tenantId: "local",
        taskId: id,
        ownerKind: "runner",
        runnerId: "r1",
        host: "pc",
        stateAtClaim: "queued",
        claimedAt: now().toISOString(),
        heartbeatAt: now().toISOString(),
        expiresAt: new Date(clock + LEASE_MS).toISOString(),
      });
      expect(lease.pid).toBeUndefined();
      expect(lease.request).toBeUndefined();
      expect(lease.leaseId).toMatch(/^[0-9a-f]{32}$/);
    });

    it("skips manual, leased, deferred, and non-runnable tasks; risk and waits are never claimed", async () => {
      store = new SqliteTaskStore({ path: ":memory:", now });
      await store.create(newTask({ title: "manual" }));
      const leased = await queued({ title: "leased" });
      expect(
        await store.claimTask({ tenantId: "local", taskId: leased, owner: cli, leaseMs: LEASE_MS }),
      ).toHaveProperty("lease");
      const deferred = await queued({ title: "deferred" });
      await store.defer(
        "local",
        deferred,
        new Date(clock + 60_000).toISOString(),
        "another process holds the task lock",
      );
      expect(await store.get("local", deferred)).toMatchObject({
        notBefore: new Date(clock + 60_000).toISOString(),
        waitReason: "another process holds the task lock",
      });
      const parked: [TaskState, TaskState[]][] = [
        [
          "risk",
          ["analyzing", "plan_ready", "building", "verifying", "reviewing", "approving", "risk"],
        ],
        ["awaiting_answers", ["analyzing", "awaiting_answers"]],
        ["plan_review", ["analyzing", "plan_ready", "plan_review"]],
        ["blocked", ["blocked"]],
        [
          "human_review",
          [
            "analyzing",
            "plan_ready",
            "building",
            "verifying",
            "reviewing",
            "approving",
            "risk",
            "human_review",
          ],
        ],
        ["cancelled", ["cancelled"]],
      ];
      for (const [, path] of parked) {
        const id = await queued();
        let from: TaskState = "queued";
        for (const to of path) {
          expect(await store.transition("local", id, from, to)).toBeDefined();
          from = to;
        }
      }
      expect(await claim(10)).toBeUndefined();

      advance(60_000);
      expect((await claim(10))?.record.task.id).toBe(deferred);
      expect(await claim(10)).toBeUndefined();
    });

    it("clears notBefore when the task is enqueued again, and hold takes it back", async () => {
      store = new SqliteTaskStore({ path: ":memory:", now });
      const id = await queued();
      await store.defer("local", id, new Date(clock + 3_600_000).toISOString(), "daily cap");
      expect(await claim()).toBeUndefined();
      await store.enqueue("local", id);
      expect((await store.get("local", id))?.waitReason).toBeUndefined();
      await store.hold("local", id);
      expect((await store.get("local", id))?.dispatch).toBe("manual");
      expect(await claim()).toBeUndefined();
      await store.enqueue("local", id);
      expect((await claim())?.record.task.id).toBe(id);
      await expect(store.enqueue("local", "T-0099")).rejects.toThrow(/not found/);
    });

    it("respects maxActive, counting foreground leases too", async () => {
      store = new SqliteTaskStore({ path: ":memory:", now });
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) ids.push(await queued());
      const fg = await store.create(newTask());
      await store.claimTask({
        tenantId: "local",
        taskId: fg.task.id,
        owner: cli,
        leaseMs: LEASE_MS,
      });
      expect(await claim(3)).toBeDefined();
      const second = await claim(3);
      expect(second).toBeDefined();
      expect(await claim(3)).toBeUndefined();
      expect(await store.activeCount("local")).toBe(3);
      await store.release(second?.lease.leaseId ?? "", "settled");
      expect(await store.activeCount("local")).toBe(2);
      expect(await claim(3)).toBeDefined();
      expect(await claim(3)).toBeUndefined();
    });
  });

  describe("Q3 claimTask, heartbeat, request, release, reap", () => {
    it("claimTask refuses a leased task, ignores capacity, and reports a missing one", async () => {
      store = new SqliteTaskStore({ path: ":memory:", now });
      const busy = await queued();
      const other = await queued();
      const first = await claim(1);
      expect(first?.record.task.id).toBe(busy);
      const refused = await store.claimTask({
        tenantId: "local",
        taskId: busy,
        owner: cli,
        leaseMs: LEASE_MS,
      });
      expect(refused).toEqual({ refused: "leased", lease: first?.lease });
      const fg = await store.claimTask({
        tenantId: "local",
        taskId: other,
        owner: cli,
        leaseMs: LEASE_MS,
      });
      expect(fg).toMatchObject({ lease: { ownerKind: "cli", pid: 4242, taskId: other } });
      expect(await store.activeCount("local")).toBe(2);
      expect(
        await store.claimTask({ tenantId: "local", taskId: "T-0042", owner: cli, leaseMs: 1 }),
      ).toEqual({ refused: "not_found" });
    });

    it("adopts, heartbeats, and passes requests to the holder", async () => {
      store = new SqliteTaskStore({ path: ":memory:", now });
      const id = await queued();
      const lease = (await claim())?.lease as Lease;
      expect(await store.adopt(lease.leaseId, 777)).toBe(true);
      advance(20_000);
      expect(await store.heartbeat(lease.leaseId, LEASE_MS)).toEqual({ alive: true });
      expect((await store.liveLeases("local"))[0]).toMatchObject({
        pid: 777,
        heartbeatAt: now().toISOString(),
        expiresAt: new Date(clock + LEASE_MS).toISOString(),
      });
      expect(await store.request("local", id, "yield")).toMatchObject({ request: "yield" });
      expect(await store.heartbeat(lease.leaseId, LEASE_MS)).toEqual({
        alive: true,
        request: "yield",
      });
      expect(await store.request("local", id, "kill")).toMatchObject({ request: "kill" });
      // A kill is never weakened to a yield.
      expect(await store.request("local", id, "yield")).toMatchObject({ request: "kill" });
      await store.release(lease.leaseId, "stopped");
      expect(await store.heartbeat(lease.leaseId, LEASE_MS)).toEqual({ alive: false });
      expect(await store.adopt(lease.leaseId, 778)).toBe(false);
      expect(await store.request("local", id, "kill")).toBeUndefined();
    });

    it("counts abandons on crashed and expired, resets on settled, and is idempotent", async () => {
      store = new SqliteTaskStore({ path: ":memory:", now });
      const id = await queued();
      const one = (await claim())?.lease as Lease;
      expect(await store.release(one.leaseId, "crashed", "boom")).toEqual({ abandonCount: 1 });
      expect(await store.release(one.leaseId, "crashed", "boom")).toEqual({ abandonCount: 1 });
      expect(await store.release(one.leaseId, "settled")).toEqual({ abandonCount: 1 });
      const two = (await claim())?.lease as Lease;
      const reaped = await store.reap("local", (l) => l.leaseId === two.leaseId);
      expect(reaped).toEqual([{ ...two, abandonCount: 2 }]);
      const three = (await claim())?.lease as Lease;
      expect(await store.release(three.leaseId, "yielded")).toEqual({ abandonCount: 2 });
      const four = (await claim())?.lease as Lease;
      expect(await store.release(four.leaseId, "locked")).toEqual({ abandonCount: 2 });
      const five = (await claim())?.lease as Lease;
      expect(await store.release(five.leaseId, "settled")).toEqual({ abandonCount: 0 });
      expect(await store.abandonCount("local", id)).toBe(0);
      await expect(store.release("nope", "settled")).rejects.toThrow(/not found/);
    });

    it("reaps only the leases the predicate calls dead", async () => {
      store = new SqliteTaskStore({ path: ":memory:", now });
      const a = await queued();
      const b = await queued();
      const la = (await claim())?.lease as Lease;
      const lb = (await claim())?.lease as Lease;
      expect(la.taskId).toBe(a);
      const reaped = await store.reap("local", (l) => l.taskId === b);
      expect(reaped.map((l) => l.leaseId)).toEqual([lb.leaseId]);
      expect((await store.liveLeases("local")).map((l) => l.leaseId)).toEqual([la.leaseId]);
      expect(await store.reap("local", () => false)).toEqual([]);
      expect(await store.reap("acme", () => true)).toEqual([]);
    });
  });

  describe("Q4 two connections", () => {
    it("a second live lease for one task violates the unique index", async () => {
      const path = tempDb();
      store = new SqliteTaskStore({ path, now });
      const id = await queued();
      const lease = (await claim())?.lease as Lease;
      const other = new DatabaseSync(path);
      try {
        other.exec("PRAGMA busy_timeout = 5000");
        const insert = other.prepare(
          `INSERT INTO task_leases (lease_id, tenant_id, task_id, owner_kind, host, state_at_claim,
             claimed_at, heartbeat_at, expires_at)
           VALUES (?, 'local', ?, 'cli', 'pc', 'queued', 'x', 'x', 'x')`,
        );
        expect(() => insert.run("second", id)).toThrow(/UNIQUE/);
        await store.release(lease.leaseId, "settled");
        // A released lease no longer counts as live, so a new one is allowed.
        expect(() => insert.run("third", id)).not.toThrow();
      } finally {
        other.close();
      }
    });

    it("a second store on the same file sees the first one's leases", async () => {
      const path = tempDb();
      mkdirSync(join(path, ".."), { recursive: true });
      store = new SqliteTaskStore({ path, now });
      const id = await queued();
      await claim();
      const second = new SqliteTaskStore({ path, now });
      try {
        expect(await second.activeCount("local")).toBe(1);
        expect(
          await second.claimTask({ tenantId: "local", taskId: id, owner: cli, leaseMs: LEASE_MS }),
        ).toHaveProperty("refused", "leased");
      } finally {
        await second.close();
      }
    });
  });
});

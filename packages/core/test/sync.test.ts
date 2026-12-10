import { describe, expect, it } from "vitest";
import factoryConfig from "../../../factory.config.js";
import { RunEventSchema, RunStateSchema } from "../src/audit.js";
import { FactoryConfigSchema } from "../src/config.js";
import { MergeDecisionSchema } from "../src/decision.js";
import { loadRuntimeEnv } from "../src/env.js";
import { classifyFailureRecord } from "../src/failure-record.js";
import { ReviewBundleSchema } from "../src/review-bundle.js";
import { RiskGateCheckSchema } from "../src/risk-gate.js";
import { SHARED_FILE_DEFAULTS } from "../src/shared-files.js";
import {
  BUILDER_REFLOG_ACTION,
  builderMovedDefaultBranch,
  classifySync,
  isBrainOnly,
  reviewDelta,
  SYNC_DEFAULTS,
  SyncRecordSchema,
  syncSettings,
} from "../src/sync.js";
import { TASK_STATES, WAITING_STATES } from "../src/task.js";
import {
  ClaimFileSchema,
  FileClaimSchema,
  TURN_DEFAULTS,
  TurnStartSchema,
  turnSettings,
} from "../src/turns.js";
import { VerdictSchema } from "../src/verdict.js";

const shared = [...(SHARED_FILE_DEFAULTS.web ?? [])];

describe("classifySync (TK10)", () => {
  it("(a) nothing moved", () => {
    expect(classifySync({ mine: ["src/a.ts"], theirs: [], shared })).toEqual({
      kind: "up_to_date",
    });
  });

  it("(a') only brain/, but not brain/factory.json", () => {
    expect(
      classifySync({
        mine: ["src/a.ts"],
        theirs: ["brain/lessons/x.md", "brain/glossary.md"],
        shared,
      }),
    ).toEqual({ kind: "brain_only" });
    expect(
      classifySync({
        mine: ["src/a.ts"],
        theirs: ["brain/lessons/x.md", "brain/factory.json"],
        shared,
      }).kind,
    ).toBe("clean");
    expect(isBrainOnly(["Brain/Factory.json"])).toBe(false);
    expect(isBrainOnly([])).toBe(false);
  });

  it("(b) no file in common", () => {
    expect(classifySync({ mine: ["src/a.ts"], theirs: ["src/b.ts"], shared })).toEqual({
      kind: "clean",
      common: [],
    });
  });

  it("(c) only shared files in common", () => {
    const result = classifySync({
      mine: ["src/a.ts", "package.json", "package-lock.json"],
      theirs: ["src/b.ts", "package.json", "package-lock.json"],
      shared,
    });
    expect(result).toEqual({
      kind: "shared",
      common: ["package.json", "package-lock.json"],
      shared: [
        { path: "package.json", rule: "package_json" },
        { path: "package-lock.json", rule: "lockfile" },
      ],
    });
  });

  it("(d) any other common file, compared without letter case; a rename counts under both names", () => {
    expect(
      classifySync({
        mine: ["src/Cart.ts", "package.json"],
        theirs: ["src/cart.ts", "package.json"],
        shared,
      }),
    ).toMatchObject({ kind: "integrate", common: ["src/Cart.ts", "package.json"] });
    // The caller lists both names of a rename: the old name collides.
    expect(
      classifySync({ mine: ["src/old.ts", "src/new.ts"], theirs: ["src/old.ts"], shared }),
    ).toMatchObject({ kind: "integrate", common: ["src/old.ts"] });
  });
});

describe("reviewDelta (TK11)", () => {
  it("keeps the files of the change that differ from the reviewed head", () => {
    expect(
      reviewDelta({
        files: ["src/a.txt", "src/b.txt", "docs/c.md"],
        changedSinceReviewed: ["src/a.txt", "src/other-side.ts"],
      }),
    ).toEqual(["src/a.txt"]);
    expect(reviewDelta({ files: ["src/a.txt"], changedSinceReviewed: [] })).toEqual([]);
  });
});

describe("builderMovedDefaultBranch (TK12)", () => {
  const BUILDER = "builder@apptoria.invalid";
  it("does not trip on a factory merge or an Operator commit", () => {
    expect(
      builderMovedDefaultBranch({
        moves: {
          forward: true,
          commits: [
            { sha: "m1", committerEmail: "factory@apptoria.local" },
            { sha: "o1", committerEmail: "op@example.com" },
          ],
        },
        builderEmail: BUILDER,
      }),
    ).toBe(false);
  });
  it("trips on a commit with the builder's email on the first-parent chain", () => {
    expect(
      builderMovedDefaultBranch({
        moves: {
          forward: true,
          commits: [{ sha: "b1", committerEmail: "Builder@ApptorIA.invalid" }],
        },
        builderEmail: BUILDER,
      }),
    ).toBe(true);
  });
  it("trips when the branch went backwards", () => {
    expect(
      builderMovedDefaultBranch({ moves: { forward: false, commits: [] }, builderEmail: BUILDER }),
    ).toBe(true);
  });
  it("trips on this task's own commit", () => {
    expect(
      builderMovedDefaultBranch({
        moves: {
          forward: true,
          commits: [{ sha: "own", committerEmail: "factory@apptoria.local" }],
        },
        builderEmail: BUILDER,
        ownCommits: ["own"],
      }),
    ).toBe(true);
  });
  // Milestone 8 item 25: factory merges carry the builder's neutral author.
  it("does not trip on a merge commit with the builder's identity", () => {
    expect(
      builderMovedDefaultBranch({
        moves: {
          forward: true,
          commits: [{ sha: "m1", committerEmail: BUILDER, parents: ["p1", "other"] }],
        },
        builderEmail: BUILDER,
        ownCommits: ["own"],
      }),
    ).toBe(false);
  });
  it("trips on a merge that brings in this task's own commits", () => {
    expect(
      builderMovedDefaultBranch({
        moves: {
          forward: true,
          commits: [{ sha: "m1", committerEmail: "op@example.com", parents: ["p1", "own"] }],
        },
        builderEmail: BUILDER,
        ownCommits: ["own"],
      }),
    ).toBe(true);
  });
  it("does not trip on a commit whose first parent the synced task branch holds", () => {
    expect(
      builderMovedDefaultBranch({
        moves: {
          forward: true,
          commits: [{ sha: "o1", committerEmail: "op@example.com", parents: ["synced"] }],
        },
        builderEmail: BUILDER,
        ownCommits: ["own", "synced"],
      }),
    ).toBe(false);
  });
  it("uses the reflog instead of the identity when the builder shares the repo's identity", () => {
    const shared = {
      moves: {
        forward: true,
        commits: [{ sha: "o1", committerEmail: "Op@Example.com", parents: ["p1"] }],
      },
      builderEmail: "op@example.com",
      ownCommits: ["own"],
      operatorEmail: "op@example.com",
    };
    // An Operator commit: the reflog shows a plain commit.
    expect(builderMovedDefaultBranch({ ...shared, branchLog: ["commit: docs"] })).toBe(false);
    // The builder's commit: the reflog shows its action.
    expect(
      builderMovedDefaultBranch({ ...shared, branchLog: [`${BUILDER_REFLOG_ACTION}: sneaky`] }),
    ).toBe(true);
    // Without a reflog, or with another identity, the identity rule fails closed.
    expect(builderMovedDefaultBranch(shared)).toBe(true);
    expect(
      builderMovedDefaultBranch({ ...shared, operatorEmail: "other@example.com", branchLog: [] }),
    ).toBe(true);
  });
});

describe("milestone 7 schemas (TK13)", () => {
  const at = "2026-12-08T10:00:00.000Z";
  const entry = { path: "src/a.ts", key: "src/a.ts", kind: "file", source: "plan" } as const;

  it("adds awaiting_turn as a state that is not a human wait", () => {
    expect(TASK_STATES).toContain("awaiting_turn");
    expect(TASK_STATES.indexOf("awaiting_turn")).toBe(TASK_STATES.indexOf("plan_review") + 1);
    expect(WAITING_STATES.has("awaiting_turn")).toBe(false);
  });

  it("FileClaimSchema and ClaimFileSchema", () => {
    const claim = {
      tenantId: "local",
      taskId: "T-0001",
      projectId: "shop",
      seq: 1,
      status: "holding",
      entries: [entry],
      planVersion: 1,
      queuedAt: at,
      turnAt: at,
    };
    expect(FileClaimSchema.safeParse(claim).success).toBe(true);
    expect(FileClaimSchema.safeParse({ ...claim, seq: 0 }).success).toBe(false);
    expect(FileClaimSchema.safeParse({ ...claim, status: "open" }).success).toBe(false);
    expect(
      FileClaimSchema.safeParse({ ...claim, entries: Array.from({ length: 401 }, () => entry) })
        .success,
    ).toBe(false);
    expect(
      FileClaimSchema.safeParse({ ...claim, entries: [{ ...entry, path: "a".repeat(401) }] })
        .success,
    ).toBe(false);
    expect(
      ClaimFileSchema.safeParse({
        schemaVersion: 1,
        taskId: "T-0001",
        planVersion: 1,
        entries: [entry],
        dropped: [{ path: "package.json", reason: "shared_file" }],
        sharedFiles: ["package.json"],
        createdAt: at,
      }).success,
    ).toBe(true);
    expect(
      ClaimFileSchema.safeParse({
        schemaVersion: 1,
        taskId: "T-0001",
        planVersion: 1,
        entries: [],
        dropped: [{ path: "x", reason: "other" }],
        sharedFiles: [],
        createdAt: at,
      }).success,
    ).toBe(false);
  });

  it("TurnStartSchema", () => {
    const start = {
      schemaVersion: 1,
      taskId: "T-0002",
      planVersion: 1,
      waited: true,
      behind: ["T-0001"],
      planBaseSha: "a",
      startBaseSha: "b",
      refreshed: true,
      mergedTasks: ["T-0001"],
      changed: [{ path: "docs/guide.md", status: "modified", additions: 1, deletions: 0 }],
      invalid: [],
      note: { written: true, chars: 120, truncated: false },
      startedAt: at,
    };
    expect(TurnStartSchema.safeParse(start).success).toBe(true);
    expect(TurnStartSchema.safeParse({ ...start, extra: 1 }).success).toBe(false);
    expect(
      TurnStartSchema.safeParse({
        ...start,
        changed: [{ path: "x", status: "copied", additions: 0, deletions: 0 }],
      }).success,
    ).toBe(false);
  });

  it("SyncRecordSchema", () => {
    const record = {
      schemaVersion: 1,
      taskId: "T-0002",
      round: 2,
      n: 1,
      trigger: "approve",
      kind: "shared",
      status: "started",
      reviewedHeadSha: "r",
      reviewedRound: 1,
      oldBaseSha: "b",
      defaultBranch: "main",
      defaultSha: "m",
      mine: ["package.json"],
      theirs: ["package.json"],
      common: ["package.json"],
      shared: [
        {
          path: "package.json",
          rule: "package_json",
          result: "combined",
          detail: "added dependencies: right",
        },
      ],
      conflicts: [],
      builder: false,
      startedAt: at,
    };
    expect(SyncRecordSchema.safeParse(record).success).toBe(true);
    expect(SyncRecordSchema.safeParse({ ...record, round: 1 }).success).toBe(false);
    expect(SyncRecordSchema.safeParse({ ...record, n: 0 }).success).toBe(false);
    expect(
      SyncRecordSchema.safeParse({
        ...record,
        shared: [{ path: "p", rule: "package_json", result: "combined", detail: "x".repeat(501) }],
      }).success,
    ).toBe(false);
    expect(SyncRecordSchema.safeParse({ ...record, integrateReason: "because" }).success).toBe(
      false,
    );
  });

  it("verdicts accept factory; decisions, bundles, and gate checks take the new fields", () => {
    const verdict = {
      schemaVersion: 1,
      taskId: "T-0002",
      round: 2,
      headSha: "r",
      decision: "changes_requested",
      decidedBy: "factory",
      changes: [{ instruction: "The default branch was merged in." }],
      reasoning: "The default branch moved after the review; the change was synced with it",
    };
    expect(VerdictSchema.safeParse(verdict).success).toBe(true);
    expect(VerdictSchema.safeParse({ ...verdict, decidedBy: "builder" }).success).toBe(false);
    expect(
      MergeDecisionSchema.safeParse({
        schemaVersion: 1,
        taskId: "T-0002",
        decision: "approved",
        decidedBy: "ana",
        role: "operator",
        decidedAt: at,
        headSha: "h",
        carriedFromHeadSha: "r",
        risk: null,
      }).success,
    ).toBe(true);
    const gate = RiskGateCheckSchema.safeParse({
      schemaVersion: 1,
      name: "risk-gate",
      taskId: "T-0002",
      tenantId: "local",
      projectId: "shop",
      round: 3,
      headSha: "h",
      baseBranch: "main",
      status: "completed",
      conclusion: "action_required",
      risk: "medium",
      blockers: ["risk_medium"],
      title: "t",
      summary: "s",
      completedAt: at,
      sync: { n: 1, round: 2, kind: "shared", defaultSha: "m", reviewedHeadSha: "r" },
    });
    expect(gate.success).toBe(true);
    const scope = ReviewBundleSchema.shape.scope.safeParse({
      kind: "since_reviewed",
      reviewedHeadSha: "r",
      reviewedRound: 1,
      defaultSha: "m",
      unchangedFiles: 2,
    });
    expect(scope.success).toBe(true);
  });

  it("RunStateSchema takes syncCount, replanCount, and pendingApproval; events take turn", () => {
    const state = {
      schemaVersion: 1,
      taskId: "T-0002",
      tenantId: "local",
      projectId: "shop",
      round: 1,
      roundStatus: "planned",
      planVersion: 1,
      incrementIndex: 0,
      attempt: 1,
      syncCount: 1,
      replanCount: 0,
      pendingApproval: {
        decidedBy: "ana",
        decidedAt: at,
        reviewedHeadSha: "r",
        risk: "medium",
      },
    };
    expect(RunStateSchema.safeParse(state).success).toBe(true);
    expect(
      RunStateSchema.safeParse({
        ...state,
        pendingApproval: { ...state.pendingApproval, risk: null },
      }).success,
    ).toBe(true);
    expect(RunStateSchema.safeParse({ ...state, syncCount: -1 }).success).toBe(false);
    expect(
      RunEventSchema.safeParse({
        schemaVersion: 1,
        at,
        taskId: "T-0002",
        tenantId: "local",
        projectId: "shop",
        type: "turn",
        data: { status: "waiting", behind: ["T-0001"], paths: ["docs/guide.md"] },
      }).success,
    ).toBe(true);
  });

  it("the config blocks, their defaults, and the two environment switches", () => {
    const base = { machines: factoryConfig.machines, limits: factoryConfig.limits };
    const parsed = FactoryConfigSchema.parse({
      ...base,
      turns: { enabled: false, maxReplans: 2 },
      sync: { maxPerTask: 1 },
    });
    expect(turnSettings(parsed)).toEqual({ ...TURN_DEFAULTS, enabled: false, maxReplans: 2 });
    expect(syncSettings(parsed)).toEqual({ ...SYNC_DEFAULTS, maxPerTask: 1 });
    expect(turnSettings({})).toEqual(TURN_DEFAULTS);
    expect(TURN_DEFAULTS).toMatchObject({ maxEntries: 200, maxReplans: 1, staleNoticeHours: 24 });
    expect(SYNC_DEFAULTS).toMatchObject({ maxPerTask: 3, lockWaitMs: 60_000 });
    expect(FactoryConfigSchema.safeParse({ ...base, turns: { other: true } }).success).toBe(false);
    expect(FactoryConfigSchema.safeParse({ ...base, sync: { maxPerTask: -1 } }).success).toBe(
      false,
    );

    const off = loadRuntimeEnv({ APPTORIA_TURNS: "off", APPTORIA_SYNC: "0" }, "/h", "/f");
    expect(off).toMatchObject({ turnsOff: true, syncOff: true });
    const on = loadRuntimeEnv({ APPTORIA_TURNS: "on" }, "/h", "/f");
    expect(on).toMatchObject({ turnsOff: false, syncOff: false });
  });

  it("a sync_integrate failure is class none", () => {
    expect(
      classifyFailureRecord({ kind: "sync_integrate", denied: [], code: "common_files" }),
    ).toEqual({ class: "none", rule: "N2" });
  });
});

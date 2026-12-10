import { describe, expect, it } from "vitest";
import { BackupFileEntrySchema, BackupManifestSchema } from "../src/backup.js";
import { SpecSchema } from "../src/spec.js";
import { defaultPreviewConfig, planDisplayTitle, shownTitle, TaskSchema } from "../src/task.js";

const task = {
  id: "T-0001",
  tenantId: "local",
  projectId: "demo",
  source: "manual",
  kind: "feature",
  title: "Add a health endpoint",
  description: "GET /health returns 200",
  attachments: [],
  priority: "normal",
  requestedBy: "operator",
  budgetUsd: 10,
  previews: { mode: "off" },
  language: "en",
  createdAt: "2026-12-06T00:00:00.000Z",
};

describe("Task", () => {
  it("accepts a valid task", () => {
    expect(TaskSchema.parse(task)).toEqual(task);
  });

  it("requires tenantId and projectId", () => {
    expect(TaskSchema.safeParse({ ...task, tenantId: "" }).success).toBe(false);
    const { projectId: _ignored, ...withoutProject } = task;
    expect(TaskSchema.safeParse(withoutProject).success).toBe(false);
  });

  it("validates preview config by mode", () => {
    expect(TaskSchema.safeParse({ ...task, previews: { mode: "every_n_tasks" } }).success).toBe(
      false,
    );
    expect(
      TaskSchema.safeParse({ ...task, previews: { mode: "every_n_tasks", n: 3 } }).success,
    ).toBe(true);
  });

  it("defaults previews to auto for every kind (milestone 8 item 35)", () => {
    for (const kind of ["new_project", "feature", "bugfix", "chore"] as const) {
      expect(defaultPreviewConfig(kind)).toEqual({ mode: "auto" });
    }
    expect(TaskSchema.shape.previews.parse({ mode: "auto" })).toEqual({ mode: "auto" });
  });

  it("keeps the milestone 6 rule with by_kind, and takes another default mode", () => {
    expect(defaultPreviewConfig("new_project", "by_kind")).toEqual({ mode: "per_milestone" });
    expect(defaultPreviewConfig("bugfix", "by_kind")).toEqual({ mode: "off" });
    expect(defaultPreviewConfig("feature", "daily")).toEqual({ mode: "daily" });
  });
});

describe("Spec", () => {
  const spec = {
    schemaVersion: 1,
    taskId: "T-0001",
    goal: "Expose service health",
    stack: { name: "node-http", reason: "Existing service" },
    scope: ["GET /health"],
    outOfScope: ["Metrics"],
    acceptanceCriteria: [
      { id: "AC1", text: "GET /health returns 200", checkedBy: "test", pointIds: [] },
    ],
    increments: [{ id: "I1", title: "Endpoint", criteria: ["AC1"], usable: true }],
    affectedFiles: ["src/server.ts"],
    captures: [],
    sensitiveAreas: [],
    contradictsBrain: [],
  };

  it("accepts a valid spec", () => {
    expect(SpecSchema.parse(spec)).toEqual(spec);
  });

  it("keeps documents written before the milestone 1 fields valid", () => {
    const { sensitiveAreas: _a, contradictsBrain: _b, ...old } = spec;
    expect(SpecSchema.parse(old).sensitiveAreas).toEqual([]);
  });

  it("requires at least one acceptance criterion", () => {
    expect(SpecSchema.safeParse({ ...spec, acceptanceCriteria: [] }).success).toBe(false);
  });
});

describe("BackupManifest", () => {
  const manifest = {
    schemaVersion: 1,
    id: "20261207-031500Z",
    tenantId: "local",
    startedAt: "2026-12-07T03:15:00.000Z",
    finishedAt: "2026-12-07T03:15:04.000Z",
    build: "0.3.0+1",
    trigger: "daily",
    status: "partial",
    database: {
      file: "factory.db",
      bytes: 4096,
      sha256: "a".repeat(64),
      schemaVersion: 3,
      integrity: "ok",
    },
    runs: { files: 2, bytes: 10, sha256: "b".repeat(64) },
    projects: [
      {
        projectId: "demo",
        location: "/p/demo",
        status: "bundled",
        file: "projects/demo.bundle",
        refs: 3,
        dirty: false,
      },
      { projectId: "gone", location: "/p/gone", status: "missing" },
    ],
    liveTasks: ["T-0001"],
    excluded: [".env"],
    problems: ["Product gone: /p/gone does not exist"],
  };

  it("parses a manifest and a file entry, and rejects unknown keys and bad ids", () => {
    expect(BackupManifestSchema.parse(manifest)).toEqual(manifest);
    expect(BackupManifestSchema.safeParse({ ...manifest, id: "2026-12-07" }).success).toBe(false);
    expect(BackupManifestSchema.safeParse({ ...manifest, extra: 1 }).success).toBe(false);
    expect(BackupManifestSchema.safeParse({ ...manifest, id: "20261207-031500Z-2" }).success).toBe(
      true,
    );
    expect(
      BackupFileEntrySchema.parse({ path: "factory.db", bytes: 1, sha256: "c".repeat(64) }),
    ).toBeTruthy();
    expect(BackupFileEntrySchema.safeParse({ path: "x", bytes: 1, sha256: "nothex" }).success).toBe(
      false,
    );
  });
});

describe("display title (milestone 8 item 32)", () => {
  it("takes the first clause of the plan goal when it differs from the title", () => {
    expect(planDisplayTitle("Add a greeting helper", "Provide a greeting helper.")).toBe(
      "Provide a greeting helper.",
    );
    expect(planDisplayTitle("Add a greeting helper", "  add a  greeting helper. ")).toBeUndefined();
    expect(planDisplayTitle("Add a greeting helper", "   ")).toBeUndefined();
    const long = planDisplayTitle("x", "y".repeat(300));
    expect(long?.length).toBe(91);
    expect(long?.endsWith("...")).toBe(true);
    expect(
      planDisplayTitle(
        "Add preview tables",
        "Convertir la página de inicio en un panel de vistazo rápido: conserva arriba el panel y, debajo, muestra cuatro tablas.",
      ),
    ).toBe("Convertir la página de inicio en un panel de vistazo rápido");
    expect(planDisplayTitle("x", "Show daily totals. They go above the table.")).toBe(
      "Show daily totals",
    );
  });

  it("shows the display title when set, and old task records still parse", () => {
    expect(shownTitle({ title: "a" })).toBe("a");
    expect(shownTitle({ title: "a", displayTitle: "b" })).toBe("b");
    expect(TaskSchema.shape.displayTitle.safeParse(undefined).success).toBe(true);
    expect(TaskSchema.shape.displayTitle.safeParse("x".repeat(201)).success).toBe(false);
  });
});

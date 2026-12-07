import { describe, expect, it } from "vitest";
import { SpecSchema } from "../src/spec.js";
import { defaultPreviewConfig, TaskSchema } from "../src/task.js";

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

  it("defaults previews by kind", () => {
    expect(defaultPreviewConfig("new_project")).toEqual({ mode: "per_milestone" });
    expect(defaultPreviewConfig("bugfix")).toEqual({ mode: "off" });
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

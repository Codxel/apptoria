import type { Task } from "@apptoria/core";
import { describe, expect, it } from "vitest";
import { planApprovalReasons } from "../src/index.js";
import { point, spec } from "./helpers.js";

const task: Pick<Task, "kind" | "requestedBy"> = { kind: "feature", requestedBy: "operator" };
const plain = { points: [point("P1")] };

describe("planApprovalReasons", () => {
  it("needs no approval for a plain feature from the Operator", () => {
    expect(planApprovalReasons(task, plain, spec(1), "operator")).toEqual([]);
  });

  it("requires approval for a new project", () => {
    expect(
      planApprovalReasons({ ...task, kind: "new_project" }, plain, spec(1), "operator"),
    ).toEqual(["new_project"]);
  });

  it.each(["data_model", "auth", "payments"] as const)("takes %s from the spec", (area) => {
    expect(
      planApprovalReasons(task, plain, spec(1, { sensitiveAreas: [area] }), "operator"),
    ).toEqual([area]);
  });

  it.each(["data_model", "auth", "payments"] as const)("takes %s from a point's areas", (area) => {
    const analysis = { points: [point("P1", { areas: [area, "ui"] })] };
    expect(planApprovalReasons(task, analysis, spec(1), "operator")).toEqual([area]);
  });

  it("ignores the areas of a point that excludes them (milestone 8 item 8)", () => {
    const analysis = {
      points: [
        point("P1", { areas: ["auth", "payments"], areaEffect: "excludes" }),
        point("P2", { areas: ["data_model"], areaEffect: "touches" }),
      ],
    };
    expect(planApprovalReasons(task, analysis, spec(1), "operator")).toEqual(["data_model"]);
    // The path rules still apply.
    expect(
      planApprovalReasons(
        task,
        analysis,
        spec(1, { affectedFiles: ["src/auth/login.ts"] }),
        "operator",
      ),
    ).toEqual(["data_model", "auth"]);
  });

  it.each([
    ["db/migrations/001_init.sql", "data_model"],
    ["prisma/schema.prisma", "data_model"],
    ["src/drizzle/tables.ts", "data_model"],
    ["sql/schema.sql", "data_model"],
    ["queries/report.sql", "data_model"],
    ["src/auth/login.ts", "auth"],
    ["src/session.ts", "auth"],
    ["src/lib/jwt.ts", "auth"],
    ["src/reset-password.ts", "auth"],
    ["src/payments/charge.ts", "payments"],
    ["src/billing.ts", "payments"],
    ["src/stripe-webhook.ts", "payments"],
    ["app/checkout/page.tsx", "payments"],
    ["src\\invoice\\pdf.ts", "payments"],
  ])("adds a reason from the path %s", (file, reason) => {
    expect(
      planApprovalReasons(task, plain, spec(1, { affectedFiles: [file] }), "operator"),
    ).toContain(reason);
  });

  it("does not flag ordinary paths", () => {
    const files = ["src/health.mjs", "src/components/Button.tsx", "README.md", "src/schema.ts"];
    expect(planApprovalReasons(task, plain, spec(1, { affectedFiles: files }), "operator")).toEqual(
      [],
    );
  });

  it("requires approval when the spec or a point contradicts the brain", () => {
    const contradiction = {
      layer: "project" as const,
      path: "brain/decisions/0001-db.md",
      explanation: "Uses SQLite instead of Postgres.",
    };
    expect(
      planApprovalReasons(task, plain, spec(1, { contradictsBrain: [contradiction] }), "operator"),
    ).toEqual(["contradicts_brain"]);
    const analysis = { points: [point("P1", { contradictsBrain: contradiction })] };
    expect(planApprovalReasons(task, analysis, spec(1), "operator")).toEqual(["contradicts_brain"]);
  });

  it("requires approval when someone other than the Operator asked", () => {
    expect(
      planApprovalReasons({ ...task, requestedBy: "client-portal" }, plain, spec(1), "operator"),
    ).toEqual(["non_operator_requester"]);
  });

  it("requires approval for medium or high impact assumptions only", () => {
    const assumption = (impact: "low" | "medium" | "high") => ({
      points: [point("P1", { source: { kind: "assumption", questionId: "Q1" }, impact })],
    });
    expect(planApprovalReasons(task, assumption("low"), spec(1), "operator")).toEqual([]);
    expect(planApprovalReasons(task, assumption("medium"), spec(1), "operator")).toEqual([
      "unanswered_assumptions",
    ]);
    expect(planApprovalReasons(task, assumption("high"), spec(1), "operator")).toEqual([
      "unanswered_assumptions",
    ]);
  });

  it("lists every reason once, in a stable order", () => {
    const analysis = {
      points: [
        point("P1", {
          areas: ["auth"],
          source: { kind: "assumption", questionId: "Q1" },
          impact: "high",
        }),
      ],
    };
    const reasons = planApprovalReasons(
      { kind: "new_project", requestedBy: "user" },
      analysis,
      spec(1, { sensitiveAreas: ["auth", "payments"], affectedFiles: ["src/login.ts"] }),
      "operator",
    );
    expect(reasons).toEqual([
      "new_project",
      "auth",
      "payments",
      "non_operator_requester",
      "unanswered_assumptions",
    ]);
  });
});

import { describe, expect, it } from "vitest";
import factoryConfig from "../../../factory.config.js";
import {
  assertClientSafe,
  INTAKE_UPDATE_KINDS,
  IntakeItemSchema,
  intakeUpdate,
} from "../src/index.js";

/** K10, intake parts (milestone 5 design 10). */

const ITEM = {
  source: "github_issue",
  externalId: "42",
  projectId: "demo",
  text: "The welcome text has a typo.",
  requestedBy: "octo-user",
  receivedAt: "2026-12-07T10:00:00.000Z",
};

describe("IntakeItemSchema", () => {
  it("accepts an item and its optional fields", () => {
    expect(IntakeItemSchema.parse(ITEM)).toEqual(ITEM);
    expect(
      IntakeItemSchema.parse({
        ...ITEM,
        title: "Typo",
        kind: "bugfix",
        language: "es",
        priority: "urgent",
        url: "https://github.com/acme/demo/issues/42",
      }).priority,
    ).toBe("urgent");
  });

  it("refuses unknown keys, an unknown source, empty or long ids and texts, and bad dates", () => {
    const bad = [
      { ...ITEM, extra: 1 },
      { ...ITEM, source: "email" },
      { ...ITEM, externalId: "" },
      { ...ITEM, externalId: "x".repeat(201) },
      { ...ITEM, text: "" },
      { ...ITEM, text: "x".repeat(20_001) },
      { ...ITEM, title: "x".repeat(201) },
      { ...ITEM, url: "not a url" },
      { ...ITEM, receivedAt: "yesterday" },
      { ...ITEM, requestedBy: "" },
    ];
    for (const item of bad) expect(IntakeItemSchema.safeParse(item).success).toBe(false);
  });
});

describe("intakeUpdate", () => {
  it("builds a client-safe message per kind in both languages", () => {
    const extraTerms = Object.values(factoryConfig.machines).flatMap((m) => [m.model, m.provider]);
    for (const kind of INTAKE_UPDATE_KINDS) {
      for (const language of ["en", "es"] as const) {
        const update = intakeUpdate(kind, "T-0042", language);
        expect(update).toMatchObject({ kind, taskId: "T-0042" });
        expect(update.message).toContain("T-0042");
        expect(() => assertClientSafe(update.message, { extraTerms })).not.toThrow();
      }
    }
    expect(intakeUpdate("accepted", "T-0001", "es").message).toBe(
      "Recibimos este pedido como la tarea T-0001 y empezaremos pronto.",
    );
  });
});

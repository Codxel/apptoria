import { describe, expect, it } from "vitest";
import {
  defaultDeliveryMessage,
  deliveredPaths,
  deliveryTextProblems,
  INTERNAL_DELIVERY_PATHS,
  internalEntries,
  internalPaths,
  isInternalPath,
} from "../src/delivery.js";

describe("factory-internal paths of a delivery", () => {
  it("the list is the root brain folder only", () => {
    expect(INTERNAL_DELIVERY_PATHS).toEqual(["brain"]);
  });

  it("matches brain/ at the repo root, whatever the case or separator", () => {
    expect(isInternalPath("brain/factory.json")).toBe(true);
    expect(isInternalPath("brain/decisions/0001-stack.md")).toBe(true);
    expect(isInternalPath("Brain\\glossary.md")).toBe(true);
    expect(isInternalPath("brain")).toBe(true);
    expect(isInternalPath("src/brain/index.ts")).toBe(false);
    expect(isInternalPath("brainstorm.md")).toBe(false);
    expect(isInternalPath("README.md")).toBe(false);
    expect(isInternalPath("")).toBe(false);
  });

  it("splits a tree into delivered and internal paths", () => {
    const paths = [
      "README.md",
      "brain/README.md",
      "src/app/page.tsx",
      "brain/lessons/a.md",
      "src/brain.ts",
      ".gitignore",
    ];
    expect(internalPaths(paths)).toEqual(["brain/README.md", "brain/lessons/a.md"]);
    expect(deliveredPaths(paths)).toEqual([
      "README.md",
      "src/app/page.tsx",
      "src/brain.ts",
      ".gitignore",
    ]);
    expect(internalEntries(paths)).toEqual([{ entry: "brain", files: 2 }]);
    expect(internalEntries(["README.md"])).toEqual([]);
  });

  it("the template's own files: everything under brain/ is left out", () => {
    const template = [
      "README.md",
      ".gitignore",
      "brain/README.md",
      "brain/factory.json",
      "brain/glossary.md",
      "brain/decisions/0001-stack.md",
    ];
    expect(deliveredPaths(template)).toEqual(["README.md", ".gitignore"]);
  });
});

describe("delivery messages", () => {
  it("defaults to Release and the local date", () => {
    expect(defaultDeliveryMessage(new Date(2026, 11, 7, 23, 30))).toBe("Release 2026-12-07");
    expect(defaultDeliveryMessage(new Date(2027, 0, 3))).toBe("Release 2027-01-03");
  });

  it("neutral text passes; task ids, factory words, notes, and model names do not", () => {
    expect(deliveryTextProblems("Release 2026-12-07")).toEqual([]);
    expect(deliveryTextProblems("First public version")).toEqual([]);
    expect(deliveryTextProblems("v1.2.0")).toEqual([]);
    expect(deliveryTextProblems("Merge T-0001: add login")).toContain("task_id");
    expect(deliveryTextProblems("Built by ApptorIA")).toContain("factory_word");
    expect(deliveryTextProblems("from the factory")).toContain("factory_word");
    expect(deliveryTextProblems("Record project notes in brain/lessons")).toContain("brain_path");
    expect(deliveryTextProblems("Written with Claude")).toContain("model_name");
    expect(deliveryTextProblems("tuned for gpt-x", ["gpt-x"])).toContain("model_name");
  });
});

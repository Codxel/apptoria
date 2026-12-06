import { describe, expect, it } from "vitest";
import { formatTaskId, parseTaskId, taskBranchName } from "../src/ids.js";

describe("task IDs", () => {
  it("pads to four digits and grows past them", () => {
    expect(formatTaskId(42)).toBe("T-0042");
    expect(formatTaskId(12345)).toBe("T-12345");
  });

  it("rejects non-positive sequences", () => {
    expect(() => formatTaskId(0)).toThrow(RangeError);
    expect(() => formatTaskId(1.5)).toThrow(RangeError);
  });

  it("parses IDs back to their sequence", () => {
    expect(parseTaskId("T-0042")).toBe(42);
    expect(() => parseTaskId("T-42")).toThrow();
  });

  it("builds branch names from the title", () => {
    expect(taskBranchName("T-0042", "Add a health endpoint")).toBe(
      "factory/T-0042-add-a-health-endpoint",
    );
    expect(taskBranchName("T-0001", "Añadir búsqueda de pedidos")).toBe(
      "factory/T-0001-anadir-busqueda-de-pedidos",
    );
    expect(taskBranchName("T-0002", "!!!")).toBe("factory/T-0002");
  });
});

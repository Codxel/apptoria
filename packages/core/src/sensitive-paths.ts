/** Sensitive areas a spec or a plan can declare. */
export type SensitiveArea = "data_model" | "auth" | "payments";

/**
 * Code patterns on file paths (with `/` separators). They can only add reasons, never remove one.
 * Used by plan approval (orchestrator `approval-rules.ts`) and by the risk rules
 * (`risk-rules.ts`), so a path that makes a plan need approval is always high risk.
 */
export const SENSITIVE_PATH_PATTERNS: Record<SensitiveArea, RegExp[]> = {
  data_model: [/(^|\/)(migrations?|prisma|drizzle)\//i, /schema\.(prisma|sql)$/i, /\.sql$/i],
  auth: [/(auth|login|session|password|oauth|jwt)/i],
  payments: [/(payment|billing|invoice|stripe|checkout)/i],
};

const SENSITIVE_AREAS: readonly SensitiveArea[] = ["data_model", "auth", "payments"];

/** True for an area a plan or the risk rules treat as sensitive. */
export function isSensitiveArea(area: string): area is SensitiveArea {
  return (SENSITIVE_AREAS as readonly string[]).includes(area);
}

/** An analysis point as the sensitive area rules read it (milestone 8 item 8). */
type AreaPoint = { areas: readonly string[]; areaEffect?: "touches" | "excludes" };

/**
 * Sensitive areas the analysis says the task touches: the areas of every point whose
 * `areaEffect` is `touches` (a point without one, from before milestone 8, counts as touches).
 * An `excludes` point names areas the task leaves alone, so it adds nothing.
 */
export function touchedSensitiveAreas(points: readonly AreaPoint[]): Set<SensitiveArea> {
  const out = new Set<SensitiveArea>();
  for (const point of points) {
    if (point.areaEffect === "excludes") continue;
    for (const area of point.areas) if (isSensitiveArea(area)) out.add(area);
  }
  return out;
}

/** Sensitive areas whose path patterns match at least one of the files. */
export function sensitiveAreasOfFiles(files: readonly string[]): Set<SensitiveArea> {
  const out = new Set<SensitiveArea>();
  for (const file of files) {
    const normalized = file.replaceAll("\\", "/");
    for (const area of SENSITIVE_AREAS) {
      if (SENSITIVE_PATH_PATTERNS[area].some((p) => p.test(normalized))) out.add(area);
    }
  }
  return out;
}

/**
 * Milestone 8 item 8. Splits a plan's `sensitiveAreas` into the areas a `touches` point or an
 * affected file supports (kept) and the rest (dropped, each with a note for the plan record).
 * Only the plan's declaration is filtered: the path rules of the risk check still apply to what
 * the change really edits.
 */
export function supportedSensitiveAreas(input: {
  sensitiveAreas: readonly SensitiveArea[];
  affectedFiles: readonly string[];
  points: readonly AreaPoint[];
}): { kept: SensitiveArea[]; dropped: { area: SensitiveArea; note: string }[] } {
  const touched = touchedSensitiveAreas(input.points);
  const byFiles = sensitiveAreasOfFiles(input.affectedFiles);
  const kept: SensitiveArea[] = [];
  const dropped: { area: SensitiveArea; note: string }[] = [];
  for (const area of input.sensitiveAreas) {
    if (kept.includes(area) || dropped.some((d) => d.area === area)) continue;
    if (touched.has(area) || byFiles.has(area)) kept.push(area);
    else {
      dropped.push({
        area,
        note: `Dropped ${area}: no analysis point that touches it and no affected file in it.`,
      });
    }
  }
  return { kept, dropped };
}

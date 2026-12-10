import { z } from "zod";

/**
 * Screenshots the plan asks for (milestone 8 design items 1, 2, and 7). Pure: the schema of one
 * capture, the image count, and how a route becomes a safe file name.
 */

/** The viewports the screenshot capturer knows (`VIEWPORTS` in the Playwright capturer). */
export const CAPTURE_VIEWPORTS = ["desktop", "mobile"] as const;
export type CaptureViewport = (typeof CAPTURE_VIEWPORTS)[number];

/** Most images per review round. `both` counts 2. */
export const MAX_CAPTURES_PER_ROUND = 8;
/** Longest route a plan may name. */
export const MAX_CAPTURE_ROUTE_CHARS = 200;

/** Why a route cannot be captured, or undefined when it can. */
export function captureRouteProblem(route: string): string | undefined {
  if (!route.startsWith("/")) return "must start with /";
  if (route.startsWith("//")) return "must not name a host";
  if (/^\/*[a-z][a-z0-9+.-]*:/i.test(route) || route.includes("://")) {
    return "must not name a host";
  }
  if (route.length > MAX_CAPTURE_ROUTE_CHARS) {
    return `is longer than ${MAX_CAPTURE_ROUTE_CHARS} characters`;
  }
  if (/[\s\\]/.test(route)) return "must not contain spaces or backslashes";
  const pathPart = route.split(/[?#]/)[0] ?? "";
  if (pathPart.split("/").some((s) => s === ".." || s === ".")) return "must not contain .. or .";
  if (/\[[^\]]*\]/.test(pathPart)) {
    return "must be a concrete path (a dynamic route needs a real id from the seed data)";
  }
  return undefined;
}

export const CaptureSchema = z.object({
  /** A path of the running product, for example `/orders/42`. */
  route: z.string().min(1),
  viewport: z.enum(["desktop", "mobile", "both"]).default("both"),
  /** What the reviewer should look at. */
  note: z.string().optional(),
});
export type Capture = z.infer<typeof CaptureSchema>;

/** The viewports one capture takes. */
export function captureViewports(capture: Pick<Capture, "viewport">): CaptureViewport[] {
  return capture.viewport === "both" ? ["desktop", "mobile"] : [capture.viewport];
}

/** Images a list of captures takes (`both` counts 2). */
export function captureImageCount(captures: readonly Pick<Capture, "viewport">[]): number {
  return captures.reduce((sum, c) => sum + captureViewports(c).length, 0);
}

/**
 * The page name of a route, used in file names `<page>-<viewport>.png`: lower case letters,
 * digits, and `-` only (no `/`, `\`, `:`, `?`, `*`, `[`, `]`), at most 60 characters. `/` is
 * `home`.
 */
export function capturePageName(route: string): string {
  const name = route
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");
  return name === "" ? "home" : name;
}

/** One page the capturer opens, with its viewports. */
export type CaptureTarget = { name: string; path: string; viewports: CaptureViewport[] };

/**
 * The pages a review round captures (design item 1): the plan's `captures` when it has any,
 * else the product's `ui.pages`, else `/`. Names are unique (`-2`, `-3` for a repeated name).
 */
export function captureTargets(
  captures: readonly Capture[],
  pages: readonly { name: string; path: string }[] | undefined,
): CaptureTarget[] {
  if (captures.length > 0) {
    const used = new Set<string>();
    return captures.map((c) => {
      const base = capturePageName(c.route);
      let name = base;
      for (let n = 2; used.has(name); n++) name = `${base}-${n}`;
      used.add(name);
      return { name, path: c.route, viewports: captureViewports(c) };
    });
  }
  const list = pages && pages.length > 0 ? pages : [{ name: "home", path: "/" }];
  return list.map((p) => ({ name: p.name, path: p.path, viewports: ["desktop", "mobile"] }));
}

/** Two target lists are the same capture (names, paths, and viewports in order). */
export function sameCaptureTargets(
  a: readonly CaptureTarget[] | undefined,
  b: readonly CaptureTarget[],
): boolean {
  if (a === undefined || a.length !== b.length) return false;
  return a.every((t, i) => {
    const o = b[i];
    return (
      o !== undefined &&
      t.name === o.name &&
      t.path === o.path &&
      t.viewports.join(",") === o.viewports.join(",")
    );
  });
}

/** Problems of the plan's captures and screenshot criteria (design items 1 and 2). */
export function captureProblems(spec: {
  captures?: readonly Capture[];
  acceptanceCriteria: readonly { id: string; checkedBy: string; route?: string | undefined }[];
}): string[] {
  const problems: string[] = [];
  const captures = spec.captures ?? [];
  captures.forEach((c, i) => {
    const problem = captureRouteProblem(c.route);
    if (problem) problems.push(`captures[${i}] route "${c.route}" ${problem}`);
  });
  const images = captureImageCount(captures);
  if (images > MAX_CAPTURES_PER_ROUND) {
    problems.push(
      `captures take ${images} images; the limit is ${MAX_CAPTURES_PER_ROUND} per round (viewport both counts 2). List fewer routes or use one viewport`,
    );
  }
  const routes = new Set(captures.map((c) => c.route));
  for (const c of spec.acceptanceCriteria) {
    if (c.checkedBy !== "screenshot") continue;
    if (c.route === undefined || c.route.trim() === "") {
      problems.push(
        `${c.id} is checked by screenshot but names no route; add the route to captures and to the criterion, or check it by test (states that need interaction, such as an open dialog or a sorted column, cannot be captured)`,
      );
    } else if (!routes.has(c.route)) {
      problems.push(
        `${c.id} is checked by screenshot on route "${c.route}", which is not in captures; add it to captures or check the criterion by test`,
      );
    }
  }
  return problems;
}

import { z } from "zod";
import type { PackageManagerName } from "./preview.js";
import type { ProjectVerifyConfig } from "./project.js";
import { pathKey } from "./turns.js";

/**
 * Shared files (milestone 7 design 3.6 and section 7): files most tasks of a product touch, such
 * as `package.json` and the lockfile. They hold nothing in the turn check and are combined by a
 * fixed rule at merge time. Everything here is pure.
 */

export const SHARED_FILE_RULES = [
  "package_json",
  "lockfile",
  "append_lines",
  "markdown_sections",
] as const;
export const SharedFileRuleNameSchema = z.enum(SHARED_FILE_RULES);
export type SharedFileRuleName = z.infer<typeof SharedFileRuleNameSchema>;

export const SharedFileRuleSchema = z.strictObject({
  /** Exact path from the repository root. */
  path: z.string().min(1).max(200),
  rule: SharedFileRuleNameSchema,
});
export type SharedFileRule = z.infer<typeof SharedFileRuleSchema>;

/** The shared files of each stack profile (design 3.6). */
export const SHARED_FILE_DEFAULTS: Readonly<Record<string, readonly SharedFileRule[]>> = {
  web: [
    { path: "package.json", rule: "package_json" },
    { path: "pnpm-lock.yaml", rule: "lockfile" },
    { path: "package-lock.json", rule: "lockfile" },
    { path: "yarn.lock", rule: "lockfile" },
    // Milestone 8 item 11: every preview task adds its test users and steps to PREVIEW.md.
    { path: "PREVIEW.md", rule: "markdown_sections" },
  ],
};

/** The stack profile whose defaults apply when `brain/factory.json` names none (decision 0004). */
export const DEFAULT_SHARED_STACK = "web";

function cleanPath(path: string): string {
  let p = path.trim().replaceAll("\\", "/");
  while (p.startsWith("./")) p = p.slice(2);
  return p;
}

/**
 * The shared files of a product (design 3.6): the defaults of its stack profile (of `web` when the
 * key is missing or names a profile without defaults) unless `files.sharedDefaults` is false, then
 * the product's own entries; an entry for a default path replaces its rule. Pure.
 */
export function resolveSharedFiles(
  config: Pick<ProjectVerifyConfig, "stack" | "files"> | undefined,
): SharedFileRule[] {
  const out = new Map<string, SharedFileRule>();
  if (config?.files?.sharedDefaults !== false) {
    const stack =
      config?.stack !== undefined && SHARED_FILE_DEFAULTS[config.stack] !== undefined
        ? config.stack
        : DEFAULT_SHARED_STACK;
    for (const rule of SHARED_FILE_DEFAULTS[stack] ?? []) out.set(pathKey(rule.path), rule);
  }
  for (const entry of config?.files?.shared ?? []) {
    const path = cleanPath(entry.path);
    out.set(pathKey(path), { path, rule: entry.rule });
  }
  return [...out.values()];
}

/** The rule of a path among the shared files, compared by key. */
export function sharedRuleOf(
  shared: readonly SharedFileRule[],
  path: string,
): SharedFileRule | undefined {
  const key = pathKey(cleanPath(path));
  return shared.find((s) => pathKey(s.path) === key);
}

export const PACKAGE_JSON_SECTIONS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
  "scripts",
] as const;
const DEPENDENCY_SECTIONS: ReadonlySet<string> = new Set([
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
]);

export type PackageJsonRefusal =
  | "invalid_json"
  | "not_additions_only"
  | "dependency_version_conflict"
  | "dependency_section_conflict"
  | "script_conflict";

export type PackageJsonCombine =
  | { ok: true; text: string; added: { section: string; key: string }[] }
  | { ok: false; reason: PackageJsonRefusal; detail: string };

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Deep equality that ignores the order of object keys. */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => same(v, b[i]));
  }
  if (isObject(a) && isObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => Object.hasOwn(b, k) && same(a[k], b[k]));
  }
  return false;
}

function parseObject(text: string | undefined): JsonObject | undefined {
  if (text === undefined) return {};
  try {
    const value: unknown = JSON.parse(text.replace(/^﻿/, ""));
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

type Added = { section: string; key: string; value: Json };

/** The keys a side added inside the sections, or the first difference that is not an addition. */
function additions(
  base: JsonObject,
  side: JsonObject,
  who: string,
): { ok: true; added: Added[] } | { ok: false; detail: string } {
  const added: Added[] = [];
  const keys = [...new Set([...Object.keys(base), ...Object.keys(side)])];
  for (const key of keys) {
    const b = base[key];
    const s = side[key];
    const isSection = (PACKAGE_JSON_SECTIONS as readonly string[]).includes(key);
    if (!isSection || (b !== undefined && !isObject(b)) || (s !== undefined && !isObject(s))) {
      if (!same(b, s)) return { ok: false, detail: `${who} changes ${key}` };
      continue;
    }
    if (s === undefined) {
      if (b !== undefined) return { ok: false, detail: `${who} removes ${key}` };
      continue;
    }
    const bs = (b ?? {}) as JsonObject;
    const ss = s as JsonObject;
    for (const k of Object.keys(bs)) {
      if (!Object.hasOwn(ss, k)) return { ok: false, detail: `${who} removes ${key}.${k}` };
      if (!same(bs[k], ss[k])) return { ok: false, detail: `${who} changes ${key}.${k}` };
    }
    for (const k of Object.keys(ss)) {
      if (!Object.hasOwn(bs, k)) added.push({ section: key, key: k, value: ss[k] as Json });
    }
  }
  return { ok: true, added };
}

function show(value: Json): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function isSorted(keys: readonly string[]): boolean {
  for (let i = 1; i < keys.length; i++) {
    if ((keys[i - 1] as string).localeCompare(keys[i] as string) > 0) return false;
  }
  return true;
}

/**
 * Combines `package.json` from its three versions (design 7.2) when each side only added keys
 * inside the dependency sections or `scripts`. The result starts from `theirs` (the default
 * branch) and keeps its indentation, line endings, final newline, and sorted sections. Pure.
 */
export function combinePackageJson(input: {
  base: string | undefined;
  ours: string;
  theirs: string;
}): PackageJsonCombine {
  const base = parseObject(input.base);
  const ours = parseObject(input.ours);
  const theirs = parseObject(input.theirs);
  if (!base || !ours || !theirs) {
    const which = !base ? "the common base" : !ours ? "this change" : "the default branch";
    return {
      ok: false,
      reason: "invalid_json",
      detail: `package.json of ${which} is not a JSON object`,
    };
  }
  const mine = additions(base, ours, "this change");
  if (!mine.ok) return { ok: false, reason: "not_additions_only", detail: mine.detail };
  const other = additions(base, theirs, "the default branch");
  if (!other.ok) return { ok: false, reason: "not_additions_only", detail: other.detail };

  const toAdd: Added[] = [];
  for (const a of mine.added) {
    const match = other.added.find((t) => t.section === a.section && t.key === a.key);
    if (match) {
      if (same(match.value, a.value)) continue;
      if (a.section === "scripts") {
        return {
          ok: false,
          reason: "script_conflict",
          detail: `both sides added the script ${a.key} with different commands: ${show(a.value)} here, ${show(match.value)} on the default branch`,
        };
      }
      return {
        ok: false,
        reason: "dependency_version_conflict",
        detail: `both sides added the dependency ${a.key} with different versions: ${show(a.value)} here, ${show(match.value)} on the default branch`,
      };
    }
    if (DEPENDENCY_SECTIONS.has(a.section)) {
      const elsewhere = other.added.find(
        (t) => t.key === a.key && t.section !== a.section && DEPENDENCY_SECTIONS.has(t.section),
      );
      if (elsewhere) {
        return {
          ok: false,
          reason: "dependency_section_conflict",
          detail: `${a.key} is added to ${a.section} here and to ${elsewhere.section} on the default branch`,
        };
      }
    }
    toAdd.push(a);
  }

  const result: JsonObject = { ...theirs };
  const sections = new Map<string, JsonObject>();
  for (const a of toAdd) {
    let section = sections.get(a.section);
    if (!section) {
      section = { ...((isObject(result[a.section]) ? result[a.section] : {}) as JsonObject) };
      sections.set(a.section, section);
    }
    section[a.key] = a.value;
  }
  for (const [name, section] of sections) {
    const original = isObject(theirs[name]) ? Object.keys(theirs[name] as JsonObject) : [];
    if (DEPENDENCY_SECTIONS.has(name) && original.length > 0 && isSorted(original)) {
      const sorted: JsonObject = {};
      for (const k of Object.keys(section).sort((x, y) => x.localeCompare(y))) {
        sorted[k] = section[k] as Json;
      }
      result[name] = sorted;
    } else {
      result[name] = section;
    }
  }

  const text = input.theirs;
  const indentMatch = /^([ \t]+)\S/m.exec(text);
  const indent = indentMatch?.[1] ?? "  ";
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const finalNewline = /\r?\n$/.test(text);
  let out = JSON.stringify(result, null, indent);
  if (eol === "\r\n") out = out.replace(/\n/g, "\r\n");
  if (finalNewline) out += eol;
  return {
    ok: true,
    text: out,
    added: toAdd.map((a) => ({ section: a.section, key: a.key })),
  };
}

function lines(text: string | undefined): string[] {
  if (text === undefined || text.length === 0) return [];
  const parts = text.split(/\r?\n/);
  if (parts.at(-1) === "") parts.pop();
  return parts;
}

/**
 * Whether `side` only added lines to `base` (design 7.4): the base's lines appear in the side in
 * the same order, compared without their line ending. A missing base counts as empty. Pure.
 */
export function onlyAddedLines(base: string | undefined, side: string): boolean {
  const b = lines(base);
  const s = lines(side);
  let i = 0;
  for (const line of s) {
    if (i < b.length && line === b[i]) i += 1;
  }
  return i === b.length;
}

/** The command that regenerates the lockfile and installs (design 7.3). Pure. */
export function lockfileCommands(pm: PackageManagerName): string {
  switch (pm) {
    case "npm":
      return "npm install";
    case "pnpm":
      return "pnpm install --no-frozen-lockfile";
    case "yarn":
      return "yarn install";
    case "bun":
      return "bun install";
  }
}

type MdSection = { key: string; lines: string[] };

const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const FENCE = /^ {0,3}(```|~~~)/;

/** Splits markdown into the text before the first heading (key "") and one section per heading. */
function mdSections(text: string | undefined): MdSection[] {
  const out: MdSection[] = [{ key: "", lines: [] }];
  let fenced = false;
  for (const line of lines(text)) {
    if (FENCE.test(line)) fenced = !fenced;
    const heading = fenced ? null : HEADING.exec(line);
    if (heading) {
      const key = `${heading[1]} ${(heading[2] ?? "").replace(/\s+/g, " ").toLowerCase()}`;
      out.push({ key, lines: [line] });
    } else {
      (out.at(-1) as MdSection).lines.push(line);
    }
  }
  return out;
}

const sameLines = (a: readonly string[] | undefined, b: readonly string[] | undefined) =>
  a !== undefined && b !== undefined && a.length === b.length && a.every((l, i) => l === b[i]);

export type MarkdownCombine = { ok: true; text: string } | { ok: false; detail: string };

/**
 * Combines a markdown file from its three versions as the union of its sections by heading
 * (milestone 8 item 11, `markdown_sections`): a section only one side changed or added is taken
 * from that side; a section both sides changed is combined when both only added lines to it
 * (the default branch's lines first); a section one side removed and the other left alone is
 * removed. Anything else is refused. The result starts from `theirs` (the default branch) and
 * keeps its line endings and final newline. Pure.
 */
export function combineMarkdownSections(input: {
  base: string | undefined;
  ours: string;
  theirs: string;
}): MarkdownCombine {
  const base = mdSections(input.base);
  const ours = mdSections(input.ours);
  const theirs = mdSections(input.theirs);
  const find = (list: MdSection[], key: string) => list.find((s) => s.key === key);
  for (const list of [base, ours, theirs]) {
    const keys = list.map((s) => s.key);
    const dup = keys.find((k, i) => keys.indexOf(k) !== i);
    if (dup !== undefined) {
      return { ok: false, detail: `the heading "${dup}" appears more than once` };
    }
  }
  const result: MdSection[] = [];
  for (const t of theirs) {
    const b = find(base, t.key);
    const o = find(ours, t.key);
    if (o === undefined) {
      // This change removed it, or never had it.
      if (b === undefined) result.push(t);
      else if (!sameLines(b.lines, t.lines)) {
        return {
          ok: false,
          detail: `this change removed a section the default branch changed: ${t.key}`,
        };
      }
      continue;
    }
    if (sameLines(o.lines, t.lines) || sameLines(b?.lines, o.lines)) result.push(t);
    else if (sameLines(b?.lines, t.lines)) result.push(o);
    else {
      const baseText = b?.lines.join("\n");
      if (
        !onlyAddedLines(baseText, o.lines.join("\n")) ||
        !onlyAddedLines(baseText, t.lines.join("\n"))
      ) {
        return {
          ok: false,
          detail: `both sides changed the section ${t.key || "before the first heading"}`,
        };
      }
      const known = new Set(t.lines);
      result.push({ key: t.key, lines: [...t.lines, ...o.lines.filter((l) => !known.has(l))] });
    }
  }
  // Sections only this change has: added here, or removed on the default branch.
  for (const o of ours) {
    const b = find(base, o.key);
    if (find(theirs, o.key) === undefined && b !== undefined && !sameLines(b.lines, o.lines)) {
      return {
        ok: false,
        detail: `the default branch removed a section this change changed: ${o.key}`,
      };
    }
  }
  ours.forEach((o, i) => {
    if (find(theirs, o.key) !== undefined || find(base, o.key) !== undefined) return;
    // After the nearest earlier section of this change that the result has, and after the
    // sections the default branch added right there; else at the end.
    let at = result.length;
    for (let j = i - 1; j >= 0; j--) {
      const prev = ours[j] as MdSection;
      const k = result.findIndex((r) => r.key === prev.key);
      if (k >= 0) {
        at = k + 1;
        const theirsOnly = (r: MdSection) =>
          find(ours, r.key) === undefined && find(base, r.key) === undefined;
        while (at < result.length && theirsOnly(result[at] as MdSection)) at += 1;
        break;
      }
    }
    result.splice(at, 0, o);
  });
  // A section that follows text with no blank line in between gets one.
  const outLines: string[] = [];
  for (const section of result) {
    if (section.lines.length === 0) continue;
    if (outLines.length > 0 && outLines.at(-1)?.trim() !== "") outLines.push("");
    outLines.push(...section.lines);
  }
  const eol = input.theirs.includes("\r\n") ? "\r\n" : "\n";
  const finalNewline = /\r?\n$/.test(input.theirs) || input.theirs.length === 0;
  return { ok: true, text: outLines.join(eol) + (finalNewline && outLines.length > 0 ? eol : "") };
}

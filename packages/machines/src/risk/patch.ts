/**
 * Pure helpers over a unified patch from `ProjectHost.diff` (`git diff -M`, `core.quotePath=false`),
 * milestone 4 design 5.4.
 */

const HEADER = "diff --git ";

/** One file's part of a patch: its header line through the line before the next header. */
export type PatchSection = {
  /** The new path (`b/<y>`), or undefined when the section cannot be attributed. */
  path?: string;
  text: string;
};

/** Undoes git's C-style quoting of a path (`"a/x\"y"`). Undefined when it is not valid. */
function unquote(quoted: string): string | undefined {
  if (!quoted.startsWith('"') || !quoted.endsWith('"') || quoted.length < 2) return undefined;
  const body = quoted.slice(1, -1);
  const bytes: number[] = [];
  const simple: Record<string, number> = {
    n: 10,
    t: 9,
    r: 13,
    '"': 34,
    "\\": 92,
    a: 7,
    b: 8,
    f: 12,
    v: 11,
  };
  for (let i = 0; i < body.length; i++) {
    const c = body[i] as string;
    if (c !== "\\") {
      bytes.push(...new TextEncoder().encode(c));
      continue;
    }
    const next = body[i + 1];
    if (next === undefined) return undefined;
    if (/[0-7]/.test(next)) {
      const octal = body.slice(i + 1, i + 4);
      if (!/^[0-7]{3}$/.test(octal)) return undefined;
      bytes.push(Number.parseInt(octal, 8));
      i += 3;
    } else if (next in simple) {
      bytes.push(simple[next] as number);
      i += 1;
    } else {
      return undefined;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** A path from a `+++`, `rename to`, or header field, with its `b/` prefix removed when asked. */
function pathField(raw: string, prefix: string): string | undefined {
  let value = raw.endsWith("\t") ? raw.slice(0, -1) : raw;
  if (value.startsWith('"')) {
    const unquoted = unquote(value);
    if (unquoted === undefined) return undefined;
    value = unquoted;
  }
  if (!prefix) return value;
  return value.startsWith(prefix) ? value.slice(prefix.length) : undefined;
}

/** The new path of a section: `rename to`, then `+++ b/`, then a header with two equal names. */
function attribute(lines: string[]): string | undefined {
  for (const line of lines) {
    if (line.startsWith("rename to ")) return pathField(line.slice("rename to ".length), "");
  }
  for (const line of lines) {
    if (line.startsWith("+++ ") && line !== "+++ /dev/null") {
      return pathField(line.slice(4), "b/");
    }
    if (line.startsWith("@@")) break;
  }
  const header = (lines[0] ?? "").slice(HEADER.length);
  if (header.startsWith('"')) {
    // `"a/x" "b/y"` or a mix: the last quoted or unquoted field is the new path.
    const match = /^("(?:[^"\\]|\\.)*"|\S+) ("(?:[^"\\]|\\.)*"|.+)$/.exec(header);
    return match?.[2] ? pathField(match[2], "b/") : undefined;
  }
  // `a/X b/X` with the same name on both sides, spaces allowed.
  if ((header.length - 5) % 2 !== 0 || !header.startsWith("a/")) return undefined;
  const n = (header.length - 5) / 2;
  const left = header.slice(2, 2 + n);
  return header.slice(2 + n) === ` b/${left}` ? left : undefined;
}

/** Splits a patch into one section per file, in order. Text before the first header is dropped. */
export function patchSections(patch: string): PatchSection[] {
  const lines = patch.split("\n");
  const sections: PatchSection[] = [];
  let current: string[] | undefined;
  const flush = () => {
    if (!current) return;
    const path = attribute(current);
    sections.push({ ...(path !== undefined ? { path } : {}), text: current.join("\n") });
  };
  for (const line of lines) {
    if (line.startsWith(HEADER)) {
      flush();
      current = [line];
    } else if (current) {
      current.push(line);
    }
  }
  flush();
  // The last section keeps the patch's final newline as an empty trailing line; drop it from the text.
  const last = sections.at(-1);
  if (last && patch.endsWith("\n")) last.text = last.text.slice(0, -1);
  return sections;
}

/**
 * The added lines (`+`, not `+++`) per new path. A section it cannot attribute is left out, which
 * keeps the content rule from firing but never lowers anything else.
 */
export function splitPatch(patch: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const section of patchSections(patch)) {
    if (section.path === undefined) continue;
    const added: string[] = [];
    let inHunk = false;
    for (const line of section.text.split("\n")) {
      if (line.startsWith("@@")) inHunk = true;
      else if (inHunk && line.startsWith("+")) added.push(line.slice(1));
    }
    out[section.path] = [...(out[section.path] ?? []), ...added];
  }
  return out;
}

export type ClippedPatch = {
  /** Whole file sections only, at most `maxChars` characters. */
  patch: string;
  patchTruncated: boolean;
  /** The files left out, in patch order (the header text for a section with no path). */
  omitted: string[];
};

/**
 * Keeps whole file sections, in order, while they fit in `maxChars`; the first section that does
 * not fit and every one after it are left out and named.
 */
export function clipPatch(patch: string, maxChars: number): ClippedPatch {
  if (patch.length <= maxChars) return { patch, patchTruncated: false, omitted: [] };
  const sections = patchSections(patch);
  const kept: string[] = [];
  const omitted: string[] = [];
  let used = 0;
  for (const section of sections) {
    const size = section.text.length + 1;
    if (omitted.length === 0 && used + size <= maxChars) {
      kept.push(section.text);
      used += size;
    } else {
      omitted.push(section.path ?? (section.text.split("\n")[0] ?? "").slice(HEADER.length));
    }
  }
  return {
    patch: kept.length > 0 ? `${kept.join("\n")}\n` : "",
    patchTruncated: true,
    omitted,
  };
}

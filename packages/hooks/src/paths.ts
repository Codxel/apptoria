import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { splitSegments } from "./secrets.js";

const MAX_LINKS = 40;

function isWin32(): boolean {
  return process.platform === "win32";
}

function exists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** Expands a leading `~` to the home directory. `~user` forms are not supported (null). */
function expandHome(p: string): string | null {
  if (p === "~") return homedir();
  if (/^~[\\/]/.test(p)) return path.join(homedir(), p.slice(2));
  if (p.startsWith("~")) return null;
  return p;
}

/**
 * Walks `segments` from `start`, resolving every existing symbolic link (or junction) as it goes,
 * so that a `..` after a link climbs from the link target, exactly as the operating system does.
 */
function walk(start: string, segments: string[], depth: number): string {
  let current = start;
  let present = exists(current);
  for (const segment of segments) {
    if (segment === ".") continue;
    if (segment === "..") {
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, segment);
    if (!present) {
      current = next;
      continue;
    }
    let isLink: boolean;
    try {
      isLink = lstatSync(next).isSymbolicLink();
    } catch {
      present = false;
      current = next;
      continue;
    }
    if (!isLink) {
      current = next;
      continue;
    }
    if (depth >= MAX_LINKS) throw new Error("Too many levels of symbolic links");
    const target = readlinkSync(next);
    current = path.isAbsolute(target)
      ? walkAbsolute(target, depth + 1)
      : walk(current, splitSegments(target), depth + 1);
    present = exists(current);
  }
  return current;
}

function walkAbsolute(p: string, depth: number): string {
  const root = path.parse(p).root;
  return walk(root, splitSegments(p.slice(root.length)), depth);
}

/**
 * Replaces the longest existing prefix of an already link-free path with its canonical form
 * (`realpath.native`), which fixes letter case and Windows short names such as `RUNNER~1`.
 */
function canonicalPrefix(p: string): string {
  const rest: string[] = [];
  let current = p;
  for (;;) {
    try {
      const real = realpathSync.native(current);
      return rest.length === 0 ? real : path.join(real, ...rest.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return p;
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Resolves `p` against the directory `base` to an absolute path with every symbolic link in its
 * existing part resolved. Non-existing trailing segments are appended as written. Accepts both
 * `/` and `\` as separators. Returns null for forms that cannot be resolved safely (`~user`,
 * Windows drive-relative paths such as `C:foo`).
 */
export function resolvePath(p: string, base: string): string | null {
  let input = expandHome(p);
  if (input === null) return null;
  if (isWin32()) {
    if (/^[A-Za-z]:(?![\\/])/.test(input)) return null;
  } else {
    input = input.replace(/\\/g, "/");
  }
  let resolved: string;
  if (path.isAbsolute(input)) {
    resolved = walkAbsolute(input, 0);
  } else {
    const absBase = path.resolve(base);
    resolved = walk(walkAbsolute(absBase, 0), splitSegments(input), 0);
  }
  return canonicalPrefix(resolved);
}

/** The canonical form of a root directory, for comparisons with `isInside`. */
export function canonicalRoot(root: string): string {
  const absolute = path.resolve(root);
  return resolvePath(absolute, absolute) ?? absolute;
}

/** True when `target` is `root` or below it. Both must be canonical. Case-insensitive on win32. */
export function isInside(root: string, target: string): boolean {
  const r = isWin32() ? root.toLowerCase() : root;
  const t = isWin32() ? target.toLowerCase() : target;
  const rel = path.relative(r, t);
  if (rel === "") return true;
  if (path.isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${path.sep}`);
}

/** Path segments of `target` relative to `root` (both canonical). */
export function relativeSegments(root: string, target: string): string[] {
  return splitSegments(path.relative(root, target));
}

/**
 * Resolves `p` (relative to `base`, which defaults to `root`) and returns the resolved path when it
 * is inside `root`, or null when it escapes, including through a symbolic link.
 */
export function resolveInside(root: string, p: string, base: string = root): string | null {
  const canonical = canonicalRoot(root);
  const resolved = resolvePath(p, base);
  if (resolved === null) return null;
  return isInside(canonical, resolved) ? resolved : null;
}

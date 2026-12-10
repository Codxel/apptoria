import type { GuardDecision } from "@apptoria/core";
import { canonicalRoot, isInside, relativeSegments, resolvePath } from "./paths.js";
import { globSegmentMatches, hasGlobChars, isSecretGlob, splitSegments } from "./secrets.js";
import { findForbiddenSyntax, parseCommand, type Segment } from "./shell.js";

/** Builder default allowlist (design section 7.2). */
export const DEFAULT_ALLOWED_PROGRAMS: readonly string[] = [
  "git",
  "node",
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "bun",
  "tsc",
  "vitest",
  "jest",
  "eslint",
  "biome",
  "prettier",
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "grep",
  "rg",
  "find",
  "sed",
  "sort",
  "uniq",
  "cut",
  "tr",
  "diff",
  "echo",
  "printf",
  "pwd",
  "cd",
  "mkdir",
  "touch",
  "cp",
  "mv",
  "rm",
  "test",
  "[",
  "true",
  "false",
  "which",
  "basename",
  "dirname",
  "date",
];

export const ALLOWED_GIT_SUBCOMMANDS: readonly string[] = [
  "status",
  "diff",
  "log",
  "show",
  "add",
  "commit",
  "restore",
  "rm",
  "mv",
  "stash",
  "reset",
  "rev-parse",
  "ls-files",
  "blame",
  "grep",
  "branch",
];

/** Named so the denial reason is specific; every one is also outside the allowed set. */
export const DENIED_GIT_SUBCOMMANDS: readonly string[] = [
  "push",
  "pull",
  "fetch",
  "merge",
  "rebase",
  "cherry-pick",
  "remote",
  "config",
  "worktree",
  "clone",
  "submodule",
  "tag",
  "checkout",
  "switch",
  "clean",
  "update-ref",
  "symbolic-ref",
  "filter-branch",
  "gc",
  "reflog",
];

const ALLOWED_GIT_BRANCH_ARGS = new Set(["--show-current", "-a", "-v"]);

export const PACKAGE_MANAGERS: readonly string[] = ["npm", "pnpm", "yarn", "bun"];

export const ALLOWED_PACKAGE_MANAGER_SUBCOMMANDS: readonly string[] = [
  "install",
  "ci",
  "add",
  "remove",
  "run",
  "test",
  "exec",
  "why",
  "ls",
  "list",
  "outdated",
];

export const DENIED_PACKAGE_MANAGER_SUBCOMMANDS: readonly string[] = [
  "publish",
  "login",
  "logout",
  "adduser",
  "token",
  "config",
  "link",
];

/** Rule B10: denied even when an extension list names them. */
export const DENIED_PROGRAMS: readonly string[] = [
  "env",
  "printenv",
  "set",
  "export",
  "source",
  ".",
  "eval",
  "exec",
  "sudo",
  "su",
  "bash",
  "sh",
  "zsh",
  "curl",
  "wget",
  "ssh",
  "scp",
  "nc",
  "chmod",
  "chown",
  "kill",
  "xargs",
  "awk",
];

/** Rule B17: the only leading environment assignments allowed. `NODE_OPTIONS` is not one. */
export const ALLOWED_ENV_ASSIGNMENTS: readonly string[] = [
  "NODE_ENV",
  "CI",
  "FORCE_COLOR",
  "TZ",
  // Milestone 8 item 33: the port of a dev or preview server, a number only (see checkSegment).
  "PORT",
];

/** `PORT=<n>`: a port number from 1 to 65535, nothing else. */
function isPortValue(value: string): boolean {
  if (!/^\d{1,5}$/.test(value)) return false;
  const n = Number(value);
  return n >= 1 && n <= 65535;
}

/**
 * Short options of `grep` and `rg` that take a value in the next word. `-e` and `-f` are handled
 * apart: `-e` gives a pattern, `-f` a file of patterns (a path).
 */
const SEARCH_VALUE_SHORT: Record<"grep" | "rg", ReadonlySet<string>> = {
  grep: new Set(["m", "A", "B", "C", "d", "D"]),
  rg: new Set(["m", "A", "B", "C", "g", "t", "T", "j", "M", "E", "r"]),
};

/** Long options of `grep` and `rg` that take a value in the next word (unless written `--x=v`). */
const SEARCH_VALUE_LONG: ReadonlySet<string> = new Set([
  "--max-count",
  "--after-context",
  "--before-context",
  "--context",
  "--directories",
  "--devices",
  "--include",
  "--exclude",
  "--exclude-dir",
  "--exclude-from",
  "--label",
  "--binary-files",
  "--color",
  "--colour",
  "--glob",
  "--iglob",
  "--type",
  "--type-not",
  "--type-add",
  "--type-clear",
  "--threads",
  "--max-columns",
  "--max-depth",
  "--max-filesize",
  "--encoding",
  "--engine",
  "--replace",
  "--sort",
  "--sortr",
  "--colors",
  "--path-separator",
  "--context-separator",
  "--field-match-separator",
  "--field-context-separator",
  "--pre",
  "--pre-glob",
  "--ignore-file",
]);

/**
 * Milestone 8 item 33: the indexes in `args` of `grep` or `rg` that hold a regular expression,
 * not a path: the values of `-e`/`--regexp`, or else the first operand. The checks of rules B9
 * and B11 skip them; every other operand is still checked as a path.
 */
export function searchPatternIndexes(program: string, args: readonly string[]): Set<number> {
  const out = new Set<number>();
  if (program !== "grep" && program !== "rg") return out;
  const valueShort = SEARCH_VALUE_SHORT[program];
  let explicit = false;
  let firstOperand: number | undefined;
  let afterDashes = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (afterDashes || a === "-" || !a.startsWith("-")) {
      if (firstOperand === undefined) firstOperand = i;
      continue;
    }
    if (a === "--") {
      afterDashes = true;
      continue;
    }
    if (a.startsWith("--")) {
      const [name, value] = a.includes("=") ? [a.slice(0, a.indexOf("=")), true] : [a, false];
      if (name === "--regexp") {
        explicit = true;
        if (value) out.add(i);
        else if (i + 1 < args.length) out.add(++i);
      } else if (name === "--file") {
        explicit = true;
        if (!value) i++;
      } else if (!value && SEARCH_VALUE_LONG.has(name)) {
        i++;
      }
      continue;
    }
    // A cluster of short options: the first one that takes a value ends it.
    for (let j = 1; j < a.length; j++) {
      const flag = a.charAt(j);
      if (flag === "e" || flag === "f") {
        explicit = true;
        if (j + 1 < a.length) {
          if (flag === "e") out.add(i);
        } else if (i + 1 < args.length) {
          i++;
          if (flag === "e") out.add(i);
        }
        break;
      }
      if (valueShort.has(flag)) {
        if (j + 1 === a.length) i++;
        break;
      }
    }
  }
  if (!explicit && firstOperand !== undefined) out.add(firstOperand);
  return out;
}

const DENIED_PROGRAM_SET = new Set(DENIED_PROGRAMS);
const GIT_ALLOWED = new Set(ALLOWED_GIT_SUBCOMMANDS);
const GIT_DENIED = new Set(DENIED_GIT_SUBCOMMANDS);
const PM_SET = new Set(PACKAGE_MANAGERS);
const PM_ALLOWED = new Set(ALLOWED_PACKAGE_MANAGER_SUBCOMMANDS);
const PM_DENIED = new Set(DENIED_PACKAGE_MANAGER_SUBCOMMANDS);
const ENV_ALLOWED = new Set(ALLOWED_ENV_ASSIGNMENTS);
const FORCE_TOKENS = new Set(["--force", "--force-with-lease", "--no-verify", "--amend", "--hard"]);
const FIND_DENIED = new Set([
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-delete",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
]);
const WRITE_PROGRAMS = new Set(["rm", "mv", "cp", "touch", "mkdir"]);
const SECRET_ENV_WORDS = ["ANTHROPIC_", "API_KEY", "SECRET", "TOKEN"];
const WRITE_REDIRECTS = new Set([">", ">>", ">|", "&>", "&>>", "<>", ">&"]);
const DEV_NULL = "/dev/null";

export type BashOptions = {
  worktree: string;
  /** The agent's current directory. */
  cwd: string;
  /** Programs added by the product's `brain/factory.json` `commands.allow`. */
  extraAllow?: readonly string[];
};

type Context = {
  worktree: string;
  /** Every directory the segment may run in (a `cd` adds one; failed `cd`s keep the old ones). */
  cwds: string[];
  allow: ReadonlySet<string>;
};

function deny(ruleId: string, reason: string): GuardDecision {
  return { decision: "deny", ruleId, reason };
}

/** Program basename with `.exe`/`.cmd` stripped; lower case on win32. */
export function programName(word: string): string {
  const base = splitSegments(word).at(-1) ?? word;
  const stripped = base.replace(/\.(exe|cmd)$/i, "");
  return process.platform === "win32" ? stripped.toLowerCase() : stripped;
}

/** Finds `$NAME` or `${NAME}` references to secret-looking variables anywhere in the command. */
export function findSecretEnvReference(command: string): string | null {
  for (const m of command.matchAll(/\$\{?!?([A-Za-z_][A-Za-z0-9_]*)/g)) {
    const name = (m[1] ?? "").toUpperCase();
    if (SECRET_ENV_WORDS.some((w) => name.includes(w))) return m[1] ?? name;
  }
  return null;
}

function isPathLike(token: string): boolean {
  if (token.startsWith("~")) return true;
  if (token.startsWith("/") || token.startsWith("\\")) return true;
  if (/^[A-Za-z]:/.test(token)) return true;
  return token.split(/[\\/]/).some((s) => s === "..");
}

/** Values hidden inside options: `--out=/x` gives `/x`, `-I../x` gives `../x`. */
function optionValues(token: string): string[] {
  if (!token.startsWith("-")) return [];
  const values: string[] = [];
  const eq = token.indexOf("=");
  if (eq !== -1) values.push(token.slice(eq + 1));
  if (/^-[A-Za-z]./.test(token)) values.push(token.slice(2));
  return values;
}

type Area = ".git" | "brain" | null;

/** Whether a path relative to the worktree touches `.git` (anywhere) or `brain` (top level). */
function protectedArea(segments: string[], glob: boolean): Area {
  const matches = (segment: string, name: string) =>
    glob ? globSegmentMatches(segment, name) : segment.toLowerCase() === name;
  if (segments.some((s) => matches(s, ".git"))) return ".git";
  const first = segments[0];
  if (first !== undefined && matches(first, "brain")) return "brain";
  return null;
}

type Resolved = { kind: "outside" } | { kind: "inside"; abs: string; segments: string[] };

function resolveAll(token: string, ctx: Context): Resolved[] {
  return ctx.cwds.map((cwd) => {
    const abs = resolvePath(token, cwd);
    if (abs === null || !isInside(ctx.worktree, abs)) return { kind: "outside" };
    return { kind: "inside", abs, segments: relativeSegments(ctx.worktree, abs) };
  });
}

function firstNonFlag(args: string[]): { index: number; value: string } | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--") {
      const value = args[i + 1];
      return value === undefined ? null : { index: i + 1, value };
    }
    if (!a.startsWith("-")) return { index: i, value: a };
  }
  return null;
}

function nonFlagArgs(args: string[]): string[] {
  const out: string[] = [];
  let afterDashes = false;
  for (const a of args) {
    if (!afterDashes && a === "--") {
      afterDashes = true;
      continue;
    }
    if (afterDashes || !a.startsWith("-")) out.push(a);
  }
  return out;
}

function checkGit(args: string[]): GuardDecision | null {
  const sub = args[0];
  if (sub === undefined) return null;
  if (sub.startsWith("-")) {
    return deny("B7", `git option ${sub} before the subcommand is not allowed`);
  }
  if (GIT_DENIED.has(sub)) return deny("B6", `git ${sub} is not allowed`);
  if (!GIT_ALLOWED.has(sub)) return deny("B6", `git ${sub} is not in the allowed git commands`);
  const rest = args.slice(1);
  if (sub === "branch" && rest.some((a) => !ALLOWED_GIT_BRANCH_ARGS.has(a))) {
    return deny("B6", "git branch is allowed only to list branches");
  }
  for (const a of rest) {
    if (/^-[A-Za-z]*f[A-Za-z]*$/.test(a)) return deny("B8", `git ${sub} ${a} forces the operation`);
    if (sub === "commit" && /^-[A-Za-z]*n[A-Za-z]*$/.test(a)) {
      return deny("B8", "git commit -n skips the commit hooks");
    }
  }
  return null;
}

/** Rule B15 for package runners, plus the command they would run. */
function checkRunner(
  program: string,
  args: string[],
  pmSub: { index: number; value: string } | null,
): { decision: GuardDecision } | { inner: string[] } | null {
  const runnerDenied = (a: string) =>
    a === "-y" ||
    a === "--yes" ||
    a === "-p" ||
    a.startsWith("--package") ||
    a === "-c" ||
    a.startsWith("--call");
  if (program === "npx" || (program === "npm" && pmSub?.value === "exec")) {
    const runnerArgs = program === "npx" ? args : args.slice((pmSub?.index ?? 0) + 1);
    const flags = runnerArgs.slice(0, firstNonFlag(runnerArgs)?.index ?? runnerArgs.length);
    if (!runnerArgs.includes("--no-install") || flags.some(runnerDenied)) {
      return {
        decision: deny(
          "B15",
          `${program === "npx" ? "npx" : "npm exec"} must use --no-install so it runs only installed packages. To run one test file: npx --no-install vitest run <file>, or the product's test script with a path (npm test -- <file>)`,
        ),
      };
    }
    const start = firstNonFlag(runnerArgs);
    return { inner: start ? runnerArgs.slice(start.index) : [] };
  }
  if ((program === "pnpm" || program === "yarn") && pmSub?.value === "dlx") {
    return { decision: deny("B15", `${program} dlx downloads and runs packages`) };
  }
  if (program === "bun" && (pmSub?.value === "x" || pmSub?.value === "exec")) {
    return { decision: deny("B15", `bun ${pmSub.value} is not allowed`) };
  }
  if ((program === "pnpm" || program === "yarn") && pmSub?.value === "exec") {
    const runnerArgs = args.slice(pmSub.index + 1);
    const start = firstNonFlag(runnerArgs);
    const flags = runnerArgs.slice(0, start?.index ?? runnerArgs.length);
    if (flags.some((a) => a === "-c" || a === "--shell-mode")) {
      return { decision: deny("B15", `${program} exec in shell mode is not allowed`) };
    }
    return { inner: start ? runnerArgs.slice(start.index) : [] };
  }
  return null;
}

function checkSegment(seg: Segment, ctx: Context): GuardDecision | null {
  for (const a of seg.assignments) {
    if (!ENV_ALLOWED.has(a.name)) {
      return deny("B17", `Setting ${a.name} before a command is not allowed`);
    }
    if (a.name === "PORT" && !isPortValue(a.value)) {
      return deny("B17", "PORT before a command must be a port number");
    }
  }

  const program = seg.words[0] === undefined ? null : programName(seg.words[0]);
  const args = seg.words.slice(1);
  // Milestone 8 item 33: the regular expression of grep or rg is not a path.
  const patternWords = new Set(
    [...searchPatternIndexes(program ?? "", args)].map((index) => index + 1),
  );
  const pathWords = seg.words.filter((_, i) => !patternWords.has(i));

  if (program !== null) {
    if (DENIED_PROGRAM_SET.has(program)) return deny("B10", `${program} is not allowed`);
    if (program === "bunx" || program === "pnpx") {
      return deny("B15", `${program} downloads and runs packages`);
    }
    if (!ctx.allow.has(program)) return deny("B5", `${program} is not in the allowed commands`);

    if (program === "git") {
      const decision = checkGit(args);
      if (decision) return decision;
    }

    for (const a of args) {
      const name = a.split("=")[0] ?? a;
      if (FORCE_TOKENS.has(name)) return deny("B8", `${a} is not allowed`);
    }
  }

  const tokens = [
    ...pathWords,
    ...pathWords.flatMap(optionValues),
    ...seg.assignments.map((a) => a.value),
    ...seg.redirects.map((r) => r.target),
  ];
  for (const t of tokens) {
    if (isSecretGlob(t)) return deny("B9", `${t} names a secret file`);
  }

  if (program === "find") {
    const bad = args.find((a) => FIND_DENIED.has(a));
    if (bad) return deny("B14", `find ${bad} is not allowed`);
  }

  if (program === "node" || program === "bun") {
    const evalFlag = args.find(
      (a) =>
        a === "-e" ||
        a === "-p" ||
        a === "--eval" ||
        a === "--print" ||
        /^--(eval|print)=/.test(a) ||
        (program === "node" && /^-[A-Za-z]*[ep][A-Za-z]*$/.test(a)),
    );
    if (evalFlag) return deny("B15", `${program} ${evalFlag} runs inline code`);
  }

  if (program !== null && PM_SET.has(program)) {
    const sub = firstNonFlag(args);
    const runner = checkRunner(program, args, sub);
    if (runner && "decision" in runner) return runner.decision;
    const global = args.find((a) => a === "-g" || a === "--global" || a === "--location=global");
    if (global) return deny("B16", `${program} ${global} changes the global installation`);
    if (sub && PM_DENIED.has(sub.value))
      return deny("B16", `${program} ${sub.value} is not allowed`);
    if (sub && !PM_ALLOWED.has(sub.value)) {
      return deny("B5", `${program} ${sub.value} is not in the allowed commands`);
    }
    if (runner && runner.inner.length > 0) {
      const inner = checkSegment(innerSegment(runner.inner), ctx);
      if (inner) return inner;
    }
  } else if (program === "npx") {
    const runner = checkRunner(program, args, null);
    if (runner && "decision" in runner) return runner.decision;
    if (runner && runner.inner.length > 0) {
      const inner = checkSegment(innerSegment(runner.inner), ctx);
      if (inner) return inner;
    }
  }

  for (const r of seg.redirects) {
    if (r.op.includes("&") && /^(\d+|-)$/.test(r.target)) continue;
    if (WRITE_REDIRECTS.has(r.op)) {
      if (r.target === DEV_NULL) continue;
      for (const res of resolveAll(r.target, ctx)) {
        if (res.kind === "outside") {
          return deny("B12", `Redirection to ${r.target} is outside the worktree`);
        }
        const area = protectedArea(res.segments, hasGlobChars(r.target));
        if (area) return deny("B12", `Redirection to ${r.target} writes under ${area}/`);
      }
    } else {
      for (const res of resolveAll(r.target, ctx)) {
        if (res.kind === "outside") {
          return deny("B11", `Input ${r.target} is outside the worktree`);
        }
      }
    }
  }

  const writeTargets = targetsForWrite(program, args);
  if (writeTargets.length > 0) {
    for (const target of writeTargets) {
      for (const res of resolveAll(target, ctx)) {
        if (res.kind === "outside") continue;
        const area = protectedArea(res.segments, hasGlobChars(target));
        if (area) return deny("B13", `${program} may not change files under ${area}/`);
        if (program === "rm" && res.segments.length === 0) {
          return deny("B13", "rm may not target the worktree root");
        }
      }
    }
  }

  if (seg.vars.length > 0) {
    return deny(
      "B11",
      `Variable expansion ($${seg.vars[0]}) cannot be checked against the worktree`,
    );
  }
  for (const [i, mask] of seg.unquoted.entries()) {
    if (patternWords.has(i)) continue;
    const word = seg.words[i] ?? "";
    if (/\{[^}]*(,|\.\.)[^}]*\}/.test(mask)) {
      return deny("B11", `Brace expansion in ${word} cannot be checked against the worktree`);
    }
    if (splitSegments(mask).some((s) => s.startsWith(".") && /[*?[]/.test(s))) {
      return deny("B11", `${word} may match a parent directory`);
    }
  }
  const pathTokens = [
    ...pathWords,
    ...pathWords.flatMap(optionValues),
    ...seg.assignments.map((a) => a.value),
  ];
  for (const t of pathTokens) {
    if (t === DEV_NULL || !isPathLike(t)) continue;
    if (resolveAll(t, ctx).some((r) => r.kind === "outside")) {
      return deny("B11", `${t} is outside the worktree`);
    }
  }

  if (program === "cd") {
    const target = firstNonFlag(args);
    if (target === null || target.value === "-") {
      return deny("B11", "cd is allowed only into a directory inside the worktree");
    }
    const next: string[] = [];
    for (const res of resolveAll(target.value, ctx)) {
      if (res.kind === "outside") return deny("B11", `cd ${target.value} leaves the worktree`);
      next.push(res.abs);
    }
    for (const dir of next) if (!ctx.cwds.includes(dir)) ctx.cwds.push(dir);
  }

  return null;
}

function innerSegment(words: string[]): Segment {
  return {
    assignments: [],
    words,
    unquoted: words.map(() => ""),
    redirects: [],
    vars: [],
    connector: null,
  };
}

function targetsForWrite(program: string | null, args: string[]): string[] {
  if (program === null) return [];
  if (WRITE_PROGRAMS.has(program)) return nonFlagArgs(args);
  if (program === "sed" && args.some((a) => /^-[A-Za-z]*i/.test(a) || a.startsWith("--in-place"))) {
    return nonFlagArgs(args);
  }
  if (program === "git" && (args[0] === "rm" || args[0] === "mv"))
    return nonFlagArgs(args.slice(1));
  return [];
}

/**
 * Evaluates a Bash command against rules B4 to B18. `cwd` must be inside the worktree. Segments are
 * checked in order and a `cd` adds its target to the directories later relative paths are resolved
 * against (the previous ones stay, because the `cd` may fail or run in a pipeline).
 */
export function evaluateBash(command: string, options: BashOptions): GuardDecision {
  const worktree = canonicalRoot(options.worktree);
  const cwd = resolvePath(options.cwd, worktree);
  if (cwd === null || !isInside(worktree, cwd)) {
    return deny("B11", "The current directory is outside the worktree");
  }
  const forbidden = findForbiddenSyntax(command);
  if (forbidden) return deny("B4", forbidden);
  const parsed = parseCommand(command);
  if (!parsed.ok) return deny("B4", parsed.error);
  const secretVar = findSecretEnvReference(command);
  if (secretVar) return deny("B9", `Reading the variable ${secretVar} is not allowed`);

  const allow = new Set([...DEFAULT_ALLOWED_PROGRAMS, ...(options.extraAllow ?? [])]);
  const ctx: Context = { worktree, cwds: [cwd], allow };
  for (const seg of parsed.segments) {
    const decision = checkSegment(seg, ctx);
    if (decision) return decision;
  }
  return { decision: "allow" };
}

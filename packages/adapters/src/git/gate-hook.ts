import { chmodSync, existsSync, readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { MergeGateStatus } from "@apptoria/core";
import { git } from "./git.js";

/**
 * The merge hooks of milestone 4 design section 8: `pre-merge-commit` refuses a true merge of a
 * task branch without a passing gate, `post-merge` warns after a fast-forward of one. Both are
 * five-line scripts that ask the factory (`apptoria gate`); they hold no state and no rule.
 */
export const GATE_HOOK_NAMES = ["pre-merge-commit", "post-merge"] as const;
export type GateHookName = (typeof GATE_HOOK_NAMES)[number];

/** Version of the script below. A file with an older version is replaced (`updated`). */
export const GATE_HOOK_VERSION = 1;

/** Every factory hook file has this line as its second line; nothing else is ever touched. */
const MARKER = /^# apptoria-risk-gate v\d+ /m;

/** `for-each-ref --merged <a> --no-merged <b>` together needs git 2.29 (design 8.4). */
export const MIN_GIT_FOR_HOOKS: readonly [number, number] = [2, 29];

export type GateHookOptions = {
  /** The node binary the hook runs, normally `process.execPath` at install time. */
  nodePath: string;
  /** The factory's CLI entry, `packages/cli/dist/main.js`. */
  cliEntry: string;
  /** The factory data folder (`APPTORIA_HOME`). */
  home: string;
  /** `APPTORIA_DB_PATH`, only when it was set at install time. */
  dbPath?: string;
  tenantId: string;
  projectId: string;
  /** How the Operator starts the CLI, for the hook's messages (`corepack pnpm apptoria`). */
  prefix?: string;
};

/** Forward slashes, so Git for Windows' shell reads a Windows path as it is. */
export function hookPath(path: string): string {
  return path.replaceAll("\\", "/");
}

/** A value that cannot be written inside single quotes in a shell script. */
function unquotable(value: string): boolean {
  return /['\r\n\0]/.test(value);
}

function quote(value: string): string {
  if (unquotable(value)) throw new Error(`Cannot quote ${JSON.stringify(value)} for a hook script`);
  return `'${value}'`;
}

/** The values written into the script, by name, for the `unsupported` check. */
function quotedValues(options: GateHookOptions): Record<string, string> {
  return {
    "node path": hookPath(options.nodePath),
    "factory entry": hookPath(options.cliEntry),
    "data folder": hookPath(options.home),
    ...(options.dbPath !== undefined ? { database: hookPath(options.dbPath) } : {}),
    "tenant id": options.tenantId,
    "project id": options.projectId,
    ...(options.prefix !== undefined ? { "command prefix": options.prefix } : {}),
  };
}

/** The call of `apptoria gate` with its environment, running `entry` (a shell word). */
function gateCall(name: GateHookName, options: GateHookOptions, entry: string): string {
  const env = [
    `APPTORIA_HOME=${quote(hookPath(options.home))}`,
    ...(options.dbPath !== undefined
      ? [`APPTORIA_DB_PATH=${quote(hookPath(options.dbPath))}`]
      : []),
  ];
  const args = [
    `--hook ${name}`,
    `--tenant ${quote(options.tenantId)}`,
    `--project ${quote(options.projectId)}`,
    ...(options.prefix !== undefined ? [`--prefix ${quote(options.prefix)}`] : []),
    ...(name === "post-merge" ? ['--squash "$1"'] : []),
  ];
  return [
    ...env,
    quote(hookPath(options.nodePath)),
    "--disable-warning=ExperimentalWarning",
    entry,
    "gate",
    ...args,
  ].join(" ");
}

/**
 * The hook script (design 8.3): `#!/bin/sh`, LF line endings, every path with forward slashes
 * inside single quotes. A missing factory allows the merge with a warning; a factory that is
 * present but cannot answer refuses it (`pre-merge-commit`). `post-merge` always exits 0.
 */
export function renderGateHook(name: GateHookName, options: GateHookOptions): string {
  const lines = [
    "#!/bin/sh",
    `# apptoria-risk-gate v${GATE_HOOK_VERSION} ${name} (installed by the ApptorIA factory; do not edit)`,
    `entry=${quote(hookPath(options.cliEntry))}`,
    'if [ ! -f "$entry" ]; then',
    '  echo "ApptorIA risk gate: the factory was not found at $entry. This merge was not checked." >&2',
    `  echo "Reinstall with 'apptoria hooks install' or delete this hook." >&2`,
    "  exit 0",
    "fi",
    gateCall(name, options, '"$entry"'),
  ];
  if (name === "post-merge") {
    lines.push("exit 0");
  } else {
    lines.push(
      "code=$?",
      '[ "$code" -eq 0 ] && exit 0',
      '[ "$code" -eq 2 ] && exit 1',
      'echo "ApptorIA risk gate: the check could not run (exit $code), so the merge is refused." >&2',
      'echo "To merge anyway on your own authority: git merge --no-verify" >&2',
      "exit 1",
    );
  }
  return `${lines.join("\n")}\n`;
}

/**
 * The one command line to paste into a product's own hook manager (`hooks install --print`).
 * In a `pre-merge-commit` hook a non-zero exit refuses the merge.
 */
export function gateHookCommandLine(name: GateHookName, options: GateHookOptions): string {
  return gateCall(name, options, quote(hookPath(options.cliEntry)));
}

/** `git version 2.45.1.windows.1` gives `[2, 45]`. */
export function parseGitVersion(text: string): [number, number] | undefined {
  const match = /git version (\d+)\.(\d+)/.exec(text);
  return match ? [Number(match[1]), Number(match[2])] : undefined;
}

function atLeast(version: [number, number], min: readonly [number, number]): boolean {
  return version[0] > min[0] || (version[0] === min[0] && version[1] >= min[1]);
}

/** What `apptoria hooks status` shows, and what an install would do. */
export type GateHookState =
  | "current"
  | "outdated"
  | "missing"
  | "foreign_hooks_path"
  | "foreign_hook"
  | "unsupported";

export type GateHookPlan = {
  state: GateHookState;
  hooksDir?: string;
  detail?: string;
  files: { name: GateHookName; path: string; content: string; action: "write" | "keep" }[];
};

/**
 * Git commands of the installer. None of them runs a hook, and `core.hooksPath` must be read
 * without the factory's own `-c core.hooksPath` override, so no override is passed here.
 */
async function gitIn(repo: string, args: string[]) {
  return git(args, { cwd: repo, allowFailure: true });
}

/**
 * Where the hooks go and what installing them would change, without writing anything (design
 * 8.2): the product's `<git common dir>/hooks`, unless git is too old, a value cannot be quoted,
 * the product sets its own `core.hooksPath`, or a file of that name is not the factory's.
 */
export async function planGateHooks(repo: string, options: GateHookOptions): Promise<GateHookPlan> {
  const version = await gitIn(repo, ["--version"]);
  const parsed = parseGitVersion(version.stdout);
  if (!parsed || !atLeast(parsed, MIN_GIT_FOR_HOOKS)) {
    return {
      state: "unsupported",
      detail: `git ${MIN_GIT_FOR_HOOKS.join(".")} or later is needed for the merge hooks (found ${version.stdout.trim() || "no git"})`,
      files: [],
    };
  }
  for (const [what, value] of Object.entries(quotedValues(options))) {
    if (unquotable(value)) {
      return {
        state: "unsupported",
        detail: `the ${what} contains a single quote or a line break: ${JSON.stringify(value)}`,
        files: [],
      };
    }
  }
  const hooksPath = await gitIn(repo, ["config", "--get", "core.hooksPath"]);
  if (hooksPath.exitCode === 0 && hooksPath.stdout.trim()) {
    return {
      state: "foreign_hooks_path",
      detail: `the product sets core.hooksPath to ${hooksPath.stdout.trim()}`,
      files: [],
    };
  }
  if (hooksPath.exitCode !== 1 && hooksPath.exitCode !== 0) {
    throw new Error(
      `git config --get core.hooksPath failed in ${repo}: ${hooksPath.stderr.trim()}`,
    );
  }
  const common = await gitIn(repo, ["rev-parse", "--git-common-dir"]);
  if (common.exitCode !== 0) {
    throw new Error(`${repo} is not a git repository: ${common.stderr.trim()}`);
  }
  const hooksDir = join(resolve(repo, common.stdout.trim()), "hooks");
  const files: GateHookPlan["files"] = [];
  const foreign: string[] = [];
  let marked = 0;
  for (const name of GATE_HOOK_NAMES) {
    const path = join(hooksDir, name);
    const content = renderGateHook(name, options);
    if (!existsSync(path)) {
      files.push({ name, path, content, action: "write" });
      continue;
    }
    const existing = readFileSync(path, "utf8");
    if (!MARKER.test(existing)) {
      foreign.push(name);
      continue;
    }
    marked += 1;
    files.push({ name, path, content, action: existing === content ? "keep" : "write" });
  }
  if (foreign.length > 0) {
    return {
      state: "foreign_hook",
      hooksDir,
      detail: `the product already has its own ${foreign.join(" and ")} hook in ${hooksDir}`,
      files,
    };
  }
  const state = files.every((f) => f.action === "keep")
    ? "current"
    : marked > 0
      ? "outdated"
      : "missing";
  return { state, hooksDir, files };
}

/**
 * Installs or updates both hooks (mode 0755, LF, no BOM), or reports why not. Never writes over
 * a file without the factory's marker or into a hooks folder the product manages itself.
 */
export async function installGateHooks(
  repo: string,
  options: GateHookOptions,
): Promise<MergeGateStatus> {
  const plan = await planGateHooks(repo, options);
  const where = plan.hooksDir !== undefined ? { hooksDir: plan.hooksDir } : {};
  const detail = plan.detail !== undefined ? { detail: plan.detail } : {};
  switch (plan.state) {
    case "unsupported":
    case "foreign_hooks_path":
    case "foreign_hook":
      return { status: plan.state, ...where, ...detail };
    case "current":
      return { status: "current", ...where };
    default:
      break;
  }
  await mkdir(plan.hooksDir as string, { recursive: true });
  for (const file of plan.files) {
    if (file.action !== "write") continue;
    await writeFile(file.path, file.content, { encoding: "utf8", mode: 0o755 });
    // `mode` applies only when the file is created.
    chmodSync(file.path, 0o755);
  }
  return { status: plan.state === "missing" ? "installed" : "updated", ...where };
}

/** Deletes the hook files that carry the factory's marker, and only those. */
export async function removeGateHooks(
  repo: string,
): Promise<{ hooksDir: string; removed: GateHookName[]; kept: GateHookName[] }> {
  const common = await gitIn(repo, ["rev-parse", "--git-common-dir"]);
  if (common.exitCode !== 0) {
    throw new Error(`${repo} is not a git repository: ${common.stderr.trim()}`);
  }
  const hooksDir = join(resolve(repo, common.stdout.trim()), "hooks");
  const removed: GateHookName[] = [];
  const kept: GateHookName[] = [];
  for (const name of GATE_HOOK_NAMES) {
    const path = join(hooksDir, name);
    if (!existsSync(path)) continue;
    if (MARKER.test(readFileSync(path, "utf8"))) {
      await rm(path, { force: true });
      removed.push(name);
    } else {
      kept.push(name);
    }
  }
  return { hooksDir, removed, kept };
}

import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  checkUrl,
  forbiddenPaths,
  GitRemotePublisher,
  hasUrlCredentials,
  isInside,
  LocalGitProjectHost,
  makeScrubber,
  maskUrl,
  type RefStanding,
  SqliteProjectRegistry,
} from "@apptoria/adapters";
import {
  loadRuntimeEnv,
  type Project,
  type Publication,
  type PushResult,
  type RuntimeEnv,
} from "@apptoria/core";
import { commandPrefix } from "./hints.js";
import type { Io } from "./io.js";
import { askLine, EXIT, parse, UsageError } from "./task-command.js";

const USAGE =
  "factory publish <project> [--remote <name>] [--url <url>] [--branch <name>]... [--tags] [--dry-run] [--yes]";

const pad2 = (n: number) => String(n).padStart(2, "0");

/** Local `YYYY-MM-DD HH:MM`. */
function localTime(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function envOf(io: Io): RuntimeEnv {
  return loadRuntimeEnv(io.env, io.homeDir, io.factoryRoot);
}

function publisherFor(env: RuntimeEnv): GitRemotePublisher {
  return new GitRemotePublisher({ noHooksDir: join(env.tempDir, "no-hooks") });
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => {
    let real: string;
    try {
      real = realpathSync.native(resolve(p));
    } catch {
      real = resolve(p);
    }
    return process.platform === "win32" ? real.toLowerCase() : real;
  };
  return norm(a) === norm(b);
}

function short(ref: string): string {
  return ref.replace(/^refs\/(heads|tags)\//, "");
}

function describeStanding(ref: string, s: RefStanding): string {
  const name = short(ref);
  const kind = ref.startsWith("refs/tags/") ? "tag" : "branch";
  switch (s.kind) {
    case "new":
      return kind === "tag"
        ? `${name}: new tag`
        : `${name}: new on the remote, ${s.commits} commit(s)`;
    case "ahead":
      return `${name}: ${s.commits} commit(s) to push`;
    case "up_to_date":
      return `${name}: up to date`;
    case "remote_ahead":
      return kind === "tag"
        ? `${name}: the remote has another tag with this name; it will be refused`
        : `${name}: the remote has commits your local ${name} lacks; the push will be refused`;
  }
}

/**
 * `factory publish <project>` (design 10): the only code path that pushes, and only from the
 * Operator's foreground command. Pushes the default branch (plus named branches and, with
 * `--tags`, the tags) to a remote that already exists, after a preflight and a confirmation.
 * Never forced, never `.apptoria` data, never creates a repository.
 */
export async function publishCommand(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parse(argv, {
    remote: { type: "string" },
    url: { type: "string" },
    branch: { type: "string", multiple: true },
    tags: { type: "boolean" },
    "dry-run": { type: "boolean" },
    yes: { type: "boolean" },
  });
  const projectId = positionals[0];
  if (positionals.length !== 1 || !projectId) throw new UsageError(`Usage: ${USAGE}`);
  const remoteName = values.remote ?? "origin";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(remoteName)) {
    throw new UsageError(`Invalid remote name: ${remoteName}`);
  }
  const dryRun = Boolean(values["dry-run"]);
  const env = envOf(io);
  const prefix = commandPrefix(io.env);
  // The token is read at the moment of the push, from the environment or .env (design 3.3).
  const token = io.env.GITHUB_TOKEN?.trim() || undefined;
  const clean = makeScrubber(io.env);
  const refuse = (message: string) => {
    io.err(clean(message));
    return EXIT.error;
  };

  const registry = new SqliteProjectRegistry({ path: env.dbPath });
  try {
    const project = await registry.get({ tenantId: env.tenantId, projectId });
    if (!project) {
      return refuse(`Product ${projectId} is not registered. See them with: ${prefix} projects`);
    }

    // Preflight: the product repo itself.
    if (samePath(project.location, io.factoryRoot)) {
      return refuse(
        `Product ${projectId} is the factory itself (${project.location}); refusing to publish it.`,
      );
    }
    if (isInside(env.home, project.location)) {
      return refuse(
        `Product ${projectId} contains the factory data folder ${env.home}; refusing to publish it.`,
      );
    }
    const host = new LocalGitProjectHost({ worktreesDir: env.worktreesDir });
    try {
      await host.inspect(project);
    } catch (error) {
      return refuse((error as Error).message);
    }
    const publisher = publisherFor(env);
    const info = await publisher.inspect(project, remoteName);

    // The remote: an existing one, or --url to add one (after the confirmation).
    let url = info.url;
    let addRemote: string | undefined;
    if (values.url !== undefined) {
      try {
        checkUrl(values.url);
      } catch (error) {
        return refuse((error as Error).message);
      }
      if (url !== undefined && url !== values.url) {
        return refuse(
          `Product ${projectId} already has a remote named ${remoteName} at ${maskUrl(url)}. Drop --url, or name another remote with --remote.`,
        );
      }
      if (url === undefined) {
        addRemote = values.url;
        url = values.url;
      }
    }
    if (url === undefined) {
      return refuse(
        `Product ${projectId} has no remote named ${remoteName}. Create an empty repository (private recommended), then run: ${prefix} publish ${projectId} --url https://github.com/<owner>/<repo>.git`,
      );
    }
    if (hasUrlCredentials(url)) {
      return refuse(
        `The remote ${remoteName} of ${projectId} has credentials in its URL (${maskUrl(url)}). Remove them (git remote set-url), and use GITHUB_TOKEN or your git sign-in instead.`,
      );
    }
    // Before the remote exists, a dry run talks to the URL directly and changes nothing.
    const target = addRemote !== undefined ? url : remoteName;

    // The refs: the default branch, named branches, and tags with --tags. No --all, no force.
    const refs = [`refs/heads/${info.defaultBranch}`];
    for (const branch of values.branch ?? []) {
      const ref = `refs/heads/${branch}`;
      if (!/^[^\s\0-][^\s\0]*$/.test(branch) || branch.includes("..")) {
        throw new UsageError(`Invalid branch name: ${branch}`);
      }
      if (!(await publisher.refSha(project, ref))) {
        return refuse(`Branch ${branch} does not exist in ${project.location}.`);
      }
      if (!refs.includes(ref)) refs.push(ref);
    }
    if (values.tags) refs.push(...(await publisher.tags(project)));

    // Preflight: nothing from the factory and no secret file in any tree to push.
    for (const ref of refs) {
      const bad = forbiddenPaths(await publisher.treePaths(project, ref));
      if (bad.length > 0) {
        const shown = bad.slice(0, 10).join(", ");
        const more = bad.length > 10 ? ` and ${bad.length - 10} more` : "";
        return refuse(
          `Refusing to publish ${short(ref)}: it contains factory data or secret files: ${shown}${more}. Remove them from the history first.`,
        );
      }
    }

    // Show where each ref stands, then confirm.
    const remote = await publisher.remoteRefs(project, target, token);
    if ("error" in remote) {
      io.err(clean(`Cannot reach the remote ${remoteName} (${maskUrl(url)}): ${remote.error}`));
      io.err(
        remote.auth
          ? "Check your access: sign in with git (Git Credential Manager or an SSH key), or set GITHUB_TOKEN in .env for a github.com HTTPS remote."
          : "Check the URL and your network, then publish again.",
      );
      return EXIT.blocked;
    }
    io.out(`Publish ${projectId} (${project.location})`);
    io.out(
      `Remote ${remoteName}: ${maskUrl(url)}${addRemote !== undefined ? " (will be added)" : ""}`,
    );
    const shas = new Map<string, string>();
    for (const ref of refs) {
      shas.set(ref, (await publisher.refSha(project, ref)) ?? "");
      const standing = await publisher.standing(project, ref, remote.refs.get(ref));
      io.out(`  ${describeStanding(ref, standing)}`);
    }

    if (dryRun) {
      const results = await publisher.push(project, {
        remote: target,
        refs,
        ...(token ? { token } : {}),
        dryRun: true,
      });
      io.out("Dry run (nothing was pushed):");
      for (const r of results) io.out(clean(`  ${short(r.ref)}: ${dryRunWord(r)}`));
      return EXIT.ok;
    }

    if (!values.yes) {
      if (!io.isTTY) {
        return refuse(
          `Nothing was pushed. Without a terminal, add --yes: ${prefix} publish ${projectId} --yes`,
        );
      }
      io.out("Push? [y/N]");
      const answer = (await askLine(io, "")) ?? "";
      if (!/^y(es)?$/i.test(answer)) {
        io.out("Nothing was pushed.");
        return EXIT.ok;
      }
    }

    if (addRemote !== undefined) {
      await publisher.addRemote(project, remoteName, addRemote);
      io.out(`Added the remote ${remoteName}.`);
    }
    const results = await publisher.push(project, {
      remote: remoteName,
      refs,
      ...(token ? { token } : {}),
      dryRun: false,
    });
    const at = new Date().toISOString();
    for (const r of results) {
      await registry.recordPublication({
        tenantId: env.tenantId,
        projectId,
        remoteName,
        remoteUrl: maskUrl(url),
        ref: r.ref,
        sha: shas.get(r.ref) ?? "",
        at,
        by: env.operator,
        result: r.result,
      } satisfies Publication);
    }
    let code: number = EXIT.ok;
    for (const r of results) {
      if (r.result === "pushed") io.out(`  ${short(r.ref)}: pushed`);
      else if (r.result === "up_to_date") io.out(`  ${short(r.ref)}: already up to date`);
      else {
        code = EXIT.blocked;
        io.err(
          clean(
            `  ${short(r.ref)}: ${r.result === "rejected" ? "refused by the remote" : "failed"}`,
          ),
        );
        if (r.detail) for (const line of r.detail.split("\n")) io.err(clean(`    ${line}`));
        io.err(adviceFor(r, info.defaultBranch));
      }
    }
    if (code === EXIT.ok) io.out(`Published ${projectId} to ${remoteName}.`);
    return code;
  } finally {
    await registry.close();
  }
}

function dryRunWord(r: PushResult): string {
  switch (r.result) {
    case "pushed":
      return "would be pushed";
    case "up_to_date":
      return "up to date";
    case "rejected":
      return `would be refused${r.detail ? ` (${r.detail.split("\n")[0]})` : ""}`;
    default:
      return `would fail${r.detail ? ` (${r.detail.split("\n")[0]})` : ""}`;
  }
}

function adviceFor(r: PushResult, defaultBranch: string): string {
  const name = short(r.ref);
  if (r.result === "rejected" && /non-fast-forward|fetch first|rejected/i.test(r.detail ?? "")) {
    return `    The remote has commits your local ${name} lacks; merge them by hand, then publish again.`;
  }
  if (r.result === "rejected") {
    return "    Check your access: sign in with git (Git Credential Manager or an SSH key), or set GITHUB_TOKEN in .env for a github.com HTTPS remote.";
  }
  return name === defaultBranch
    ? "    Check the remote URL and your network, then publish again."
    : `    Check that ${name} can be pushed, then publish again.`;
}

/** `factory projects`: each product with its location, remote, and last publication (design 10). */
export async function projectsCommand(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parse(argv, { json: { type: "boolean" } });
  if (positionals.length > 0) throw new UsageError("Usage: factory projects [--json]");
  const env = envOf(io);
  const registry = new SqliteProjectRegistry({ path: env.dbPath });
  const publisher = publisherFor(env);
  try {
    const rows: {
      project: Project;
      remote?: string;
      last?: Publication;
      missing: boolean;
    }[] = [];
    for (const project of await registry.list(env.tenantId)) {
      let remote: string | undefined;
      let missing = false;
      try {
        remote = await publisher.remoteUrl(project, "origin");
      } catch {
        missing = true;
      }
      if (remote === undefined && !(await exists(project.location))) missing = true;
      const [last] = await registry.publications(project, 1);
      rows.push({
        project,
        ...(remote ? { remote: maskUrl(remote) } : {}),
        ...(last ? { last } : {}),
        missing,
      });
    }
    if (values.json) {
      io.out(
        JSON.stringify(
          rows.map((r) => ({
            projectId: r.project.projectId,
            location: r.project.location,
            missing: r.missing,
            remote: r.remote ?? null,
            lastPublication: r.last ?? null,
          })),
          null,
          2,
        ),
      );
      return EXIT.ok;
    }
    if (rows.length === 0) {
      io.out(
        `No products yet. Create a task with: ${commandPrefix(io.env)} task "<text>" --repo <path>`,
      );
      return EXIT.ok;
    }
    for (const r of rows) {
      io.out(
        `${r.project.projectId}  ${r.project.location}${r.missing ? "  (folder missing)" : ""}`,
      );
      io.out(`  Remote origin: ${r.remote ?? "none"}`);
      io.out(
        r.last
          ? `  Last publication: ${localTime(r.last.at)} ${short(r.last.ref)} ${r.last.result.replaceAll("_", " ")} (${r.last.remoteName})`
          : "  Last publication: never",
      );
    }
    return EXIT.ok;
  } finally {
    await registry.close();
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    realpathSync.native(path);
    return true;
  } catch {
    return false;
  }
}

import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  checkUrl,
  forbiddenPaths,
  GitRemotePublisher,
  hasUrlCredentials,
  isFactoryIdentity,
  isInside,
  LocalGitProjectHost,
  makeScrubber,
  maskUrl,
  SqliteProjectRegistry,
} from "@apptoria/adapters";
import {
  defaultDeliveryMessage,
  deliveryTextProblems,
  INTERNAL_DELIVERY_PATHS,
  loadRuntimeEnv,
  type Project,
  type Publication,
  type PushResult,
  type PushUpdate,
  type RuntimeEnv,
} from "@apptoria/core";
import { commandPrefix } from "./hints.js";
import type { Io } from "./io.js";
import { loadFactoryConfig } from "./load-config.js";
import { askLine, EXIT, parse, UsageError } from "./task-command.js";

const USAGE =
  'apptoria publish <project> [--remote <name>] [--url <url>] [--message "<text>"] [--tag <name>] [--dry-run] [--yes]';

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

/** Model ids and provider names of the config, forbidden in delivered text; none when it cannot load. */
async function configTerms(env: RuntimeEnv): Promise<string[]> {
  try {
    const config = await loadFactoryConfig(env.configPath);
    const terms = new Set<string>();
    for (const machine of Object.values(config.machines)) {
      terms.add(machine.model);
      terms.add(machine.provider);
      if (machine.fallback) {
        terms.add(machine.fallback.model);
        terms.add(machine.fallback.provider);
      }
    }
    return [...terms];
  } catch {
    return [];
  }
}

const TAG_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

function validTag(name: string): boolean {
  return (
    TAG_NAME.test(name) &&
    !name.includes("..") &&
    !name.includes("//") &&
    !name.endsWith("/") &&
    !name.endsWith(".") &&
    !name.endsWith(".lock")
  );
}

const sha7 = (sha: string) => sha.slice(0, 7);

/**
 * `apptoria publish <project>` (design 10, decision 0020 as amended on 2026-12-07): the only code
 * path that pushes, and only from the Operator's foreground command. It delivers the product only:
 * one commit whose tree is the default branch's tree without the factory-internal paths
 * (`brain/`), authored by the Operator, with a neutral message, on top of the remote branch tip
 * (or a root commit). Local history, task branches, and factory commit messages never leave the
 * machine. Never forced, never `.apptoria` data or a secret file, never creates a repository.
 */
export async function publishCommand(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parse(argv, {
    remote: { type: "string" },
    url: { type: "string" },
    branch: { type: "string", multiple: true },
    tags: { type: "boolean" },
    tag: { type: "string" },
    message: { type: "string" },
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

  // Only the delivery leaves the machine: other branches and local tags carry factory history.
  if ((values.branch ?? []).length > 0) {
    return refuse(
      "Refusing --branch: publish delivers only the product, as one commit built from the default branch. Other branches carry the factory's internal history (task branches, notes, commit messages), so they are never published.",
    );
  }
  if (values.tags) {
    return refuse(
      `Refusing --tags: local tags point into the factory's internal history. Tag the delivery instead: ${prefix} publish ${projectId} --tag <name>`,
    );
  }
  const tag = values.tag;
  if (tag !== undefined && !validTag(tag)) throw new UsageError(`Invalid tag name: ${tag}`);
  const message = (values.message ?? defaultDeliveryMessage(new Date())).trim();
  if (message.length === 0) throw new UsageError("--message must not be empty");
  const terms = await configTerms(env);
  for (const [what, text] of [
    ["message", message],
    ["tag", tag],
  ] as const) {
    if (text === undefined) continue;
    const problems = deliveryTextProblems(text, terms);
    if (problems.length > 0) {
      return refuse(
        `Refusing the ${what} ${JSON.stringify(text)}: delivered text must not mention the factory, task ids, its notes, or model names (${problems.join(", ")}). Use a neutral ${what}${what === "message" ? ', for example "Release 2026-12-07" (the default)' : ""}.`,
      );
    }
  }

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
    const branch = info.defaultBranch;
    const branchRef = `refs/heads/${branch}`;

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

    // The delivery is authored by the Operator, never by the factory.
    const identity = await publisher.identity(project);
    if (!identity || isFactoryIdentity(identity)) {
      return refuse(
        `Refusing to publish ${projectId}: the delivery is authored with your own git name and email, and ${identity ? "the product repo is set to the factory's identity" : "none is set for the product repo"}. Set them, then publish again:\n  git -C "${project.location}" config user.name "Your Name"\n  git -C "${project.location}" config user.email "you@example.com"`,
      );
    }

    // Preflight: nothing from the factory data and no secret file anywhere in the branch's
    // files, the internal ones included: those are refused, never silently left out.
    const bad = forbiddenPaths(await publisher.treePaths(project, branchRef));
    if (bad.length > 0) {
      const shown = bad.slice(0, 10).join(", ");
      const more = bad.length > 10 ? ` and ${bad.length - 10} more` : "";
      return refuse(
        `Refusing to publish ${branch}: it contains factory data or secret files: ${shown}${more}. Remove them from the branch first.`,
      );
    }

    // The remote branch tip, fetched, is the delivery's parent.
    const unreachable = (error: string, auth: boolean) => {
      io.err(clean(`Cannot reach the remote ${remoteName} (${maskUrl(url)}): ${error}`));
      io.err(
        auth
          ? "Check your access: sign in with git (Git Credential Manager or an SSH key), or set GITHUB_TOKEN in .env for a github.com HTTPS remote."
          : "Check the URL and your network, then publish again.",
      );
      return EXIT.blocked;
    };
    const remote = await publisher.remoteRefs(project, target, token);
    if ("error" in remote) return unreachable(remote.error, remote.auth);
    let parent: string | undefined;
    if (remote.refs.has(branchRef)) {
      const fetched = await publisher.fetchBranch(project, target, branch, token);
      if ("error" in fetched) return unreachable(fetched.error, fetched.auth);
      parent = fetched.sha;
    }

    const plan = await publisher.prepareDelivery(project, {
      defaultBranch: branch,
      ...(parent !== undefined ? { parent } : {}),
      message,
      identity,
    });
    const delivered = plan.commit ?? plan.parent ?? "";
    const tagRef = tag !== undefined ? `refs/tags/${tag}` : undefined;
    const remoteTag = tagRef !== undefined ? remote.refs.get(tagRef) : undefined;
    if (tagRef !== undefined && remoteTag !== undefined && remoteTag !== delivered) {
      return refuse(
        `The remote already has a tag ${tag} on another commit; pick another tag name. Tags are never moved.`,
      );
    }
    const updates: PushUpdate[] = [];
    if (plan.commit !== undefined) updates.push({ ref: branchRef, source: plan.commit });
    if (tagRef !== undefined && remoteTag === undefined) {
      updates.push({ ref: tagRef, source: delivered });
    }

    // Show the delivery.
    io.out(`Publish ${projectId} (${project.location})`);
    io.out(
      `Remote ${remoteName}: ${maskUrl(url)}${addRemote !== undefined ? " (will be added)" : ""}`,
    );
    io.out(`Delivery of ${branch} (local ${branch} at ${sha7(plan.sourceSha)}):`);
    io.out(`  Files delivered: ${plan.files}`);
    io.out(
      `  Left out (factory internal): ${
        plan.leftOut.length > 0
          ? plan.leftOut.map((e) => `${e.entry}/ (${e.files} file(s))`).join(", ")
          : "nothing"
      }`,
    );
    io.out(
      `  Parent: ${
        plan.parent !== undefined
          ? `${sha7(plan.parent)} ${await publisher.subject(project, plan.parent)} (the remote ${branch})`
          : `none, the remote has no ${branch} yet: the delivery is a root commit`
      }`,
    );
    if (plan.commit !== undefined) {
      io.out(`  Message: ${message}`);
      io.out(`  Author: ${identity.name} <${identity.email}>`);
    }
    if (tag !== undefined) {
      io.out(`  Tag: ${tag}${remoteTag !== undefined ? " (already on the remote)" : ""}`);
    }
    if (plan.parent !== undefined) {
      const history = await publisher.remoteHistory(project, plan.parent, branch);
      if (history.foreign > 0) {
        io.out(
          `  Warning: the remote ${branch} has ${history.foreign} commit(s) that did not come from this product's deliveries:`,
        );
        for (const line of history.foreignCommits) io.out(clean(`    ${line}`));
        io.out(
          `    The delivery parents on them, so the push is a fast-forward, but its files are your local ${branch}: what those commits changed and ${branch} lacks is undone in the delivered files. Bring their changes into ${branch} first to keep them.`,
        );
      }
      if (history.internalPaths) {
        io.out(
          `  Warning: the remote history already contains factory-internal paths (${INTERNAL_DELIVERY_PATHS.map((p) => `${p}/`).join(", ")}) from an earlier publish. This delivery leaves them out, but the old commits keep them; rewriting the remote history is the Operator's call.`,
        );
      }
    }

    if (plan.commit === undefined) io.out(`  ${branch}: up to date, nothing to deliver`);
    if (updates.length === 0) {
      if (!dryRun) {
        await registry.recordPublication({
          tenantId: env.tenantId,
          projectId,
          remoteName,
          remoteUrl: maskUrl(url),
          ref: branchRef,
          sha: delivered,
          at: new Date().toISOString(),
          by: env.operator,
          result: "up_to_date",
        } satisfies Publication);
      }
      io.out("Nothing was pushed.");
      return EXIT.ok;
    }

    if (dryRun) {
      const results = await publisher.push(project, {
        remote: target,
        refs: updates,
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
      refs: updates,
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
        sha: delivered,
        at,
        by: env.operator,
        result: r.result,
      } satisfies Publication);
      if (r.ref === branchRef && (r.result === "pushed" || r.result === "up_to_date")) {
        await publisher.recordDelivery(project, branch, delivered);
      }
    }
    let code: number = EXIT.ok;
    for (const r of results) {
      if (r.result === "pushed") io.out(`  ${short(r.ref)}: pushed ${sha7(delivered)}`);
      else if (r.result === "up_to_date") io.out(`  ${short(r.ref)}: already up to date`);
      else {
        code = EXIT.blocked;
        io.err(
          clean(
            `  ${short(r.ref)}: ${r.result === "rejected" ? "refused by the remote" : "failed"}`,
          ),
        );
        if (r.detail) for (const line of r.detail.split("\n")) io.err(clean(`    ${line}`));
        io.err(adviceFor(r, branch));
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
    return r.ref.startsWith("refs/tags/")
      ? `    The remote already has a tag ${name}; pick another tag name.`
      : `    The remote ${name} changed while publishing; publish again.`;
  }
  if (r.result === "rejected") {
    return "    Check your access: sign in with git (Git Credential Manager or an SSH key), or set GITHUB_TOKEN in .env for a github.com HTTPS remote.";
  }
  return name === defaultBranch
    ? "    Check the remote URL and your network, then publish again."
    : `    Check that ${name} can be pushed, then publish again.`;
}

/** `apptoria projects`: each product with its location, remote, and last publication (design 10). */
export async function projectsCommand(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parse(argv, { json: { type: "boolean" } });
  if (positionals.length > 0) throw new UsageError("Usage: apptoria projects [--json]");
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

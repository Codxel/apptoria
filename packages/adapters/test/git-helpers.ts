import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

export function writeIn(root: string, rel: string, text: string): void {
  const abs = join(root, ...rel.split("/"));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}

/** A fresh repo on `main` with local identity and, unless `empty`, one commit. */
export function makeRepo(base: string, name = "repo", empty = false): string {
  const repo = join(base, name);
  mkdirSync(repo, { recursive: true });
  sh(repo, "init", "-b", "main");
  sh(repo, "config", "user.name", "Test");
  sh(repo, "config", "user.email", "test@example.com");
  sh(repo, "config", "commit.gpgsign", "false");
  if (!empty) {
    writeIn(repo, "README.md", "# Demo\n");
    sh(repo, "add", "-A");
    sh(repo, "commit", "-m", "chore: init");
  }
  return repo;
}

export function tempBase(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

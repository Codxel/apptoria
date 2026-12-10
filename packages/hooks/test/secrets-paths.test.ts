import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  expandPathBraces,
  isInside,
  isSecretGlob,
  isSecretPath,
  resolveInside,
  resolvePath,
} from "../src/index.js";

describe("isSecretPath", () => {
  it.each([
    ".env",
    ".env.local",
    ".env.production",
    "config/.ENV",
    "server.pem",
    "tls/server.key",
    "cert.p12",
    "cert.pfx",
    "release.keystore",
    "app.jks",
    "id_rsa",
    "id_rsa.pub",
    "id_dsa",
    "id_ecdsa",
    "id_ed25519",
    ".npmrc",
    ".netrc",
    ".pypirc",
    ".git-credentials",
    "credentials",
    "credentials.json",
    "secrets.yaml",
    "service-account.json",
    "service-account-prod.json",
    ".ssh/config",
    ".aws/config",
    ".gnupg/pubring.kbx",
    ".azure/config",
    ".kube/config",
    ".docker/config.json",
    ".claude/settings.json",
    ".config/gcloud/credentials.db",
    "a\\b\\.env",
    ".env::$DATA",
    ".env.",
  ])("%s is secret", (p) => {
    expect(isSecretPath(p)).toBe(true);
  });

  it.each([
    ".env.example",
    ".env.sample",
    ".env.template",
    "src/env.ts",
    "src/environment.ts",
    "docs/keys.md",
    "monkey",
    "gcloud/readme.md",
    "src/config/index.ts",
  ])("%s is not secret", (p) => {
    expect(isSecretPath(p)).toBe(false);
  });
});

describe("isSecretGlob", () => {
  it.each([".env*", "**/.env", "*.pem", "**/*.{pem,key}", "id_*", ".en?", "secrets.*"])(
    "%s may match a secret",
    (pattern) => {
      expect(isSecretGlob(pattern)).toBe(true);
    },
  );

  it.each(["**/*.ts", "src/*", "**", "*.{ts,tsx}", "docs/**/*.md", ".env.example"])(
    "%s does not match a secret",
    (pattern) => {
      expect(isSecretGlob(pattern)).toBe(false);
    },
  );
});

describe("resolveInside", () => {
  let base: string;
  let root: string;
  let outside: string;

  beforeAll(() => {
    base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "apptoria-hooks-paths-")));
    root = path.join(base, "root");
    outside = path.join(base, "outside");
    mkdirSync(path.join(root, "src"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(outside, "secret.txt"), "x");
  });

  afterAll(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it("resolves relative paths inside the root", () => {
    expect(resolveInside(root, "src/a.ts")).toBe(path.join(root, "src", "a.ts"));
    expect(resolveInside(root, "a.ts", path.join(root, "src"))).toBe(
      path.join(root, "src", "a.ts"),
    );
    expect(resolveInside(root, "new/dir/file.ts")).toBe(path.join(root, "new", "dir", "file.ts"));
    expect(resolveInside(root, ".")).toBe(root);
  });

  it("accepts absolute paths inside the root", () => {
    expect(resolveInside(root, path.join(root, "src", "a.ts"))).toBe(
      path.join(root, "src", "a.ts"),
    );
  });

  it("accepts both separators", () => {
    expect(resolveInside(root, "src\\a.ts")).toBe(path.join(root, "src", "a.ts"));
  });

  it("denies a .. escape", () => {
    expect(resolveInside(root, "../outside/secret.txt")).toBeNull();
    expect(resolveInside(root, "src/../../outside")).toBeNull();
    expect(resolveInside(root, "..\\outside")).toBeNull();
    expect(resolveInside(root, "src/../a.ts")).toBe(path.join(root, "a.ts"));
  });

  it("denies absolute paths outside the root", () => {
    expect(resolveInside(root, path.join(outside, "secret.txt"))).toBeNull();
    expect(resolveInside(root, `${root}-sibling`)).toBeNull();
  });

  it("denies a home directory path", () => {
    expect(resolveInside(root, "~/x")).toBeNull();
    expect(resolveInside(root, "~other/x")).toBeNull();
  });

  describe("symbolic links", () => {
    let dirLinks = true;
    let fileLinks = true;

    beforeAll(() => {
      // Junctions need no privileges on Windows; file symlinks may, so they are tracked apart.
      try {
        symlinkSync(outside, path.join(root, "escape"), "junction");
        symlinkSync(path.join(root, "src"), path.join(root, "inner"), "junction");
      } catch {
        dirLinks = false;
      }
      try {
        symlinkSync(path.join(outside, "secret.txt"), path.join(root, "file-link"), "file");
        symlinkSync(path.join(outside, "missing.txt"), path.join(root, "dangling"), "file");
      } catch {
        fileLinks = false;
      }
    });

    it("denies a symlink that escapes the root", (ctx) => {
      if (!dirLinks) ctx.skip();
      expect(resolveInside(root, "escape/secret.txt")).toBeNull();
      expect(resolveInside(root, "escape")).toBeNull();
      expect(resolveInside(root, "escape/new-file.txt")).toBeNull();
    });

    it("denies a file symlink that points outside", (ctx) => {
      if (!fileLinks) ctx.skip();
      expect(resolveInside(root, "file-link")).toBeNull();
    });

    it("denies a dangling symlink whose target is outside", (ctx) => {
      if (!fileLinks) ctx.skip();
      expect(resolveInside(root, "dangling")).toBeNull();
    });

    it("climbs from the link target, not the link, on ..", (ctx) => {
      if (!dirLinks) ctx.skip();
      // escape/.. is the parent of `outside`, which is `base`, not `root`.
      expect(resolvePath("escape/..", root)).toBe(base);
      expect(resolveInside(root, "escape/../root/src")).toBe(path.join(root, "src"));
    });

    it("allows a symlink that stays inside", (ctx) => {
      if (!dirLinks) ctx.skip();
      expect(resolveInside(root, "inner/a.ts")).toBe(path.join(root, "src", "a.ts"));
    });
  });

  it.skipIf(process.platform !== "win32")("folds case on Windows", () => {
    expect(resolveInside(root, path.join(root.toUpperCase(), "src", "a.ts"))).not.toBeNull();
    expect(isInside(root.toLowerCase(), path.join(root.toUpperCase(), "x"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")("is case-sensitive elsewhere", () => {
    expect(isInside(root, path.join(root.toUpperCase(), "x"))).toBe(false);
  });
});

describe("brace lists that hold paths (repeat trial)", () => {
  it("checks each alternative as a path of its own", () => {
    expect(
      isSecretGlob(
        "{README.md,PREVIEW.md,src/app/layout.test.tsx,src/app/not-found*.tsx,src/lib/summary*.ts}",
      ),
    ).toBe(false);
    expect(isSecretGlob("{PREVIEW.md,README.md,src/**/*.{ts,tsx},scripts/**}")).toBe(false);
    expect(isSecretGlob("{README.md,config/.env}")).toBe(true);
    expect(isSecretGlob("{README.md,src/*.pem}")).toBe(true);
    expect(isSecretGlob("{src/a,{b/.env,c}}")).toBe(true);
  });

  it("refuses unbalanced braces and very long lists", () => {
    expect(expandPathBraces("{a/b,c")).toBeNull();
    expect(isSecretGlob("{a/b,c")).toBe(true);
    const many = `{${Array.from({ length: 70 }, (_, i) => `d${i}/x`).join(",")}}`;
    expect(isSecretGlob(many)).toBe(true);
    expect(expandPathBraces("src/*.{ts,tsx}")).toEqual(["src/*.{ts,tsx}"]);
  });
});

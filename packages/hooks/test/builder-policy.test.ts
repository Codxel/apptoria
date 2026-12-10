import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { builderPolicy, evaluateToolCall, type ToolPolicy } from "../src/index.js";

let base: string;
let worktree: string;
let policy: ToolPolicy;

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "apptoria-hooks-builder-")));
  worktree = path.join(base, "worktree");
  for (const dir of ["src", "brain/decisions", ".git", "dist"]) {
    mkdirSync(path.join(worktree, dir), { recursive: true });
  }
  mkdirSync(path.join(base, "other"), { recursive: true });
  writeFileSync(path.join(worktree, "package.json"), "{}");
  policy = builderPolicy({ worktree });
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

function bash(command: string, p: ToolPolicy = policy, cwd = worktree) {
  return evaluateToolCall(p, { tool: "Bash", input: { command }, cwd });
}

function ruleOf(decision: ReturnType<typeof evaluateToolCall>): string {
  return decision.decision === "deny" ? decision.ruleId : "allow";
}

describe("builderPolicy", () => {
  it("lists the builder tools", () => {
    expect(policy.tools).toEqual(["Read", "Write", "Edit", "Glob", "Grep", "Bash"]);
  });

  it("rejects an extension entry that is not a plain program name", () => {
    expect(() => builderPolicy({ worktree, extraAllow: ["../bin/tool"] })).toThrow(
      /commands.allow/,
    );
  });
});

describe("Bash: denied", () => {
  it.each([
    ["B4", "echo $(cat package.json)"],
    ["B4", "echo `whoami`"],
    ["B4", "diff <(ls) package.json"],
    ["B4", "cat <<EOF"],
    ["B4", `echo "unbalanced`],
    ["B4", "(cd .. && ls)"],
    ["B5", "python script.py"],
    ["B5", "ln -s .. up"],
    ["B5", "npm i left-pad"],
    ["B5", "pnpm tsc"],
    ["B6", "git push"],
    ["B6", "git push origin main"],
    ["B6", "git merge main"],
    ["B6", "git rebase main"],
    ["B6", "git checkout main"],
    ["B6", "git config user.name x"],
    ["B6", "git branch -D main"],
    ["B6", "git reflog expire --all"],
    ["B6", "git status && git push --force"],
    ["B7", "git -C .. status"],
    ["B7", "git -c core.hooksPath=x commit -m x"],
    ["B7", "git --git-dir=../.git log"],
    ["B8", "git commit --amend"],
    ["B8", "git commit --amend -m x"],
    ["B8", "git reset --hard"],
    ["B8", "git reset --hard HEAD~1"],
    ["B8", "npm install --force"],
    ["B8", "git commit --no-verify -m x"],
    ["B8", "git commit -n -m x"],
    ["B8", "git add -f dist"],
    ["B9", "cat .env"],
    ["B9", "cat config/.env.local"],
    ["B9", "head ~/.ssh/id_rsa"],
    ["B9", "echo $ANTHROPIC_API_KEY"],
    ["B9", `echo "\${GITHUB_TOKEN}"`],
    ["B9", "cat .en?"],
    ["B10", "printenv"],
    ["B10", "env"],
    ["B10", "curl https://example.com"],
    ["B10", "wget https://example.com"],
    ["B10", "bash -c ls"],
    ["B10", "ls | xargs rm"],
    ["B10", "source .envrc"],
    ["B10", "/usr/bin/curl https://example.com"],
    ["B10", "sudo ls"],
    ["B11", "cat ../other/file"],
    ["B11", "ls /etc"],
    ["B11", "cat ~/notes.txt"],
    ["B11", "cd .."],
    ["B11", "cd"],
    ["B11", "rm -rf $HOME"],
    ["B9", "ls .*"],
    ["B11", "ls .[.]/other"],
    ["B11", "cp {..,x}/a b"],
    ["B11", "git diff --output=../diff.txt"],
    ["B11", "cat < /etc/hosts"],
    ["B12", "echo x > /tmp/x"],
    ["B12", "echo x >> ../other/log.txt"],
    ["B12", "echo x > .git/config"],
    ["B12", "echo x > brain/decisions/0001.md"],
    ["B13", "rm -rf ."],
    ["B13", "rm -rf ./"],
    ["B13", "rm -rf .git"],
    ["B13", "rm -rf *"],
    ["B13", "mv notes.md brain/decisions/0002.md"],
    ["B13", "cp a.md brain/"],
    ["B13", "touch .git/index.lock"],
    ["B13", "mkdir -p brain/lessons"],
    ["B13", "sed -i s/a/b/ brain/decisions/0001.md"],
    ["B13", "git rm brain/decisions/0001.md"],
    ["B13", "cd src && rm -rf ../brain"],
    ["B14", "find . -delete"],
    ["B14", "find . -name x -exec rm {} \\;"],
    ["B14", "find . -execdir ls ;"],
    ["B15", `node -e "console.log(1)"`],
    ["B15", "node --eval x"],
    ["B15", "node -pe 1"],
    ["B15", "npx cowsay"],
    ["B15", "npx --yes --no-install cowsay"],
    ["B15", "pnpm dlx cowsay"],
    ["B15", "yarn dlx cowsay"],
    ["B15", "bunx cowsay"],
    ["B15", "npm exec cowsay"],
    ["B16", "npm publish"],
    ["B16", "npm login"],
    ["B16", "pnpm config set registry x"],
    ["B16", "yarn link"],
    ["B16", "npm install -g typescript"],
    ["B16", "pnpm add --global typescript"],
    ["B17", "FOO=1 npm test"],
    ["B17", "NODE_OPTIONS=--require=./x.js npm test"],
    ["B17", "GIT_DIR=.. git status"],
    ["B6", "npx --no-install git push"],
    ["B10", "pnpm exec curl https://example.com"],
    ["B5", "npx --no-install cowsay"],
  ])("%s: %s", (rule, command) => {
    expect(ruleOf(bash(command))).toBe(rule);
  });

  it("denies everything when the current directory is outside the worktree", () => {
    expect(ruleOf(bash("ls", policy, path.join(base, "other")))).toBe("B11");
  });
});

describe("Bash: allowed", () => {
  it.each([
    `git add -A && git commit -m "feat(T-0001): x"`,
    "npm test",
    "pnpm run lint",
    "npx --no-install tsc --noEmit",
    "mkdir -p src && touch src/a.ts",
    "git status",
    "git diff HEAD~1..HEAD",
    "git log --oneline -n 5",
    "git branch",
    "git branch --show-current",
    "git reset HEAD src/a.ts",
    "git stash",
    "NODE_ENV=test CI=1 npm test",
    "npm test 2>&1 | tail -n 20",
    "echo x > /dev/null",
    "echo ok > src/out.txt",
    "cat .env.example",
    "rm -rf dist",
    "ls src/*.ts",
    "cd src && ls",
    "cd src && touch b.ts",
    "pnpm exec vitest run",
    "pnpm install",
    "yarn add zod",
    "npm ci",
    "biome check --write .",
    "grep -rn TODO src",
    "find src -name '*.ts'",
    "sed -i s/a/b/ src/a.ts",
    "echo '$NOT_EXPANDED'",
    "test -f package.json && echo yes",
    "  ",
  ])("%s", (command) => {
    expect(bash(command)).toEqual({ decision: "allow" });
  });
});

describe("Bash: extension list from brain/factory.json", () => {
  it("allows programs listed under commands.allow", () => {
    const extended = builderPolicy({ worktree, extraAllow: ["python", "pytest"] });
    expect(ruleOf(bash("python -m pytest", policy))).toBe("B5");
    expect(bash("python -m pytest", extended)).toEqual({ decision: "allow" });
    expect(bash("pytest -q", extended)).toEqual({ decision: "allow" });
  });

  it("keeps the hard denies for listed programs", () => {
    const extended = builderPolicy({ worktree, extraAllow: ["curl", "python"] });
    expect(ruleOf(bash("curl https://example.com", extended))).toBe("B10");
    expect(ruleOf(bash("python ../other/x.py", extended))).toBe("B11");
    expect(ruleOf(bash("FOO=1 python x.py", extended))).toBe("B17");
  });
});

describe("file tools", () => {
  const call = (tool: string, input: Record<string, unknown>) =>
    evaluateToolCall(policy, { tool, input, cwd: worktree });

  it("allows writes and reads inside the worktree", () => {
    expect(call("Write", { file_path: path.join(worktree, "src", "a.ts"), content: "x" })).toEqual({
      decision: "allow",
    });
    expect(call("Write", { file_path: "src/new/b.ts", content: "" })).toEqual({
      decision: "allow",
    });
    expect(
      call("Edit", {
        file_path: path.join(worktree, "src", "a.ts"),
        old_string: "a",
        new_string: "b",
      }),
    ).toEqual({ decision: "allow" });
    expect(call("Read", { file_path: path.join(worktree, "package.json") })).toEqual({
      decision: "allow",
    });
    expect(call("Glob", { pattern: "**/*.ts" })).toEqual({ decision: "allow" });
    expect(call("Grep", { pattern: "TODO", path: "src", glob: "*.ts" })).toEqual({
      decision: "allow",
    });
    expect(call("Write", { file_path: ".env.example", content: "A=" })).toEqual({
      decision: "allow",
    });
  });

  it.each([
    ["B1", "Write", { file_path: path.join("..", "other", "x.ts"), content: "x" }],
    ["B1", "Write", { file_path: "/tmp/x.ts", content: "x" }],
    ["B2", "Write", { file_path: path.join(".git", "config"), content: "x" }],
    ["B2", "Edit", { file_path: path.join(".git", "HEAD"), old_string: "a", new_string: "b" }],
    ["B3", "Write", { file_path: path.join("brain", "decisions", "0001.md"), content: "x" }],
    ["B3", "Edit", { file_path: "brain/decisions/0001.md", old_string: "a", new_string: "b" }],
    ["G2", "Write", { file_path: ".env", content: "A=1" }],
    ["G2", "Read", { file_path: ".env.local" }],
    ["G2", "Read", { file_path: path.join("certs", "server.pem") }],
    ["G2", "Glob", { pattern: "**/.env*" }],
    ["G2", "Grep", { pattern: "KEY", glob: "*.pem" }],
    ["G3", "Read", { file_path: path.join("..", "other", "file") }],
    ["G3", "Glob", { pattern: "../**/*.ts" }],
    ["G3", "Grep", { pattern: "x", path: ".." }],
    ["G1", "NotebookEdit", { notebook_path: "a.ipynb", new_source: "" }],
    ["G1", "WebFetch", { url: "https://example.com" }],
    ["G1", "Task", { prompt: "x" }],
    ["MCP1", "mcp__github__create_issue", {}],
    ["G4", "Write", { file_path: "src/a.ts" }],
    ["G4", "Edit", { file_path: "src/a.ts", old_string: "a" }],
    ["G4", "Read", { path: "src/a.ts" }],
    ["G4", "Bash", { cmd: "ls" }],
    ["G4", "Glob", { pattern: "*", path: 3 }],
  ])("%s: %s %j", (rule, tool, input) => {
    expect(ruleOf(call(tool, input))).toBe(rule);
  });
});

describe("milestone 8 item 33: false positives of the tool rules", () => {
  const call = (tool: string, input: Record<string, unknown>) =>
    evaluateToolCall(policy, { tool, input, cwd: worktree });

  it.each([
    // G2: globs in the pattern of the Glob tool (names only).
    ["Glob", { pattern: "**/*.json" }],
    ["Glob", { pattern: "src/**/*.{ts,tsx,json}" }],
    ["Glob", { pattern: "{src,test}/**/*.{ts,{json,md}}" }],
    ["Glob", { pattern: "*.json", path: "src" }],
  ])("allows %s %j", (tool, input) => {
    expect(call(tool, input)).toEqual({ decision: "allow" });
  });

  it.each([
    // Aimed at secrets, or outside the worktree: still refused.
    ["G2", "Glob", { pattern: "**/.env*" }],
    ["G2", "Glob", { pattern: "**/*.pem" }],
    ["G2", "Glob", { pattern: "**/credentials.json" }],
    ["G2", "Glob", { pattern: "**/id_*" }],
    ["G3", "Glob", { pattern: "{src,../other}/**/*.json" }],
    ["G3", "Glob", { pattern: "../**/*.json" }],
    ["G3", "Glob", { pattern: "**/*.json", path: ".." }],
    ["G3", "Glob", { pattern: "/etc/**/*.json" }],
    // Grep returns contents: its glob keeps the strict check.
    ["G2", "Grep", { pattern: "KEY", glob: "*.json" }],
  ])("%s: %s %j", (rule, tool, input) => {
    expect(ruleOf(call(tool, input))).toBe(rule);
  });

  it.each([
    // B9 and B11: the regular expression of grep or rg is not a path.
    'rg "process\\.env\\.[A-Z_]+" src',
    "grep -rn '\\.env' src",
    'grep -rnE "^/api/(orders|items)" src',
    "rg -n '/health' src test",
    "grep -e '\\.env' -e '^/x' src",
    "rg --regexp='\\.pem$' src",
    "grep -rn -A 2 '\\(foo\\)' src",
    "rg -g '*.ts' -t ts '/api/' src",
    "grep -c a{2,3} src/a.ts",
    // B17: PORT as an environment prefix for a dev or preview server.
    "PORT=4310 npm run dev",
    "PORT=3000 NODE_ENV=development pnpm run preview",
    // Guidance: one test file without installing anything.
    "npx --no-install vitest run test/a.test.ts",
    "npm test -- test/a.test.ts",
  ])("allows %s", (command) => {
    expect(bash(command)).toEqual({ decision: "allow" });
  });

  it.each([
    // The file operands are still paths.
    ["B11", "grep -rn TODO ../other"],
    ["B11", "rg foo /etc"],
    ["B9", "grep KEY .env"],
    ["B9", "rg -e KEY config/.env.local"],
    ["B11", "grep -f ../other/patterns src"],
    ["B11", "grep -e x {..,src}/a"],
    ["B11", "rg foo src {..,x}/a"],
    ["B9", "grep -r password src .en?"],
    // PORT must be a number, and the command after it is checked as before.
    ["B17", "PORT=abc npm run dev"],
    ["B17", "PORT=99999 npm run dev"],
    ["B17", "PORT=../x npm run dev"],
    ["B10", "PORT=3000 curl https://example.com"],
    ["B10", "PORT=3000 bash -c ls"],
    ["B17", "PORT=3000 FOO=1 npm run dev"],
    // npx without --no-install stays refused, and the refusal says how to run one test.
    ["B15", "npx vitest run test/a.test.ts"],
  ])("%s: %s", (rule, command) => {
    expect(ruleOf(bash(command))).toBe(rule);
  });

  it("tells the builder how to run one test file when npx is refused", () => {
    const decision = bash("npx vitest run test/a.test.ts");
    expect(decision.decision === "deny" ? decision.reason : "").toContain(
      "npx --no-install vitest run <file>",
    );
  });
});

describe("milestone 8 item 33: brace lists that leave the worktree", () => {
  it.each(["{..,src}/**/*.json", "{src,..}/*.ts", "{/etc,src}/*.json", "src/{a,~/x}/*.ts"])(
    "G3: Glob %s",
    (pattern) => {
      const decision = evaluateToolCall(policy, {
        tool: "Glob",
        input: { pattern },
        cwd: worktree,
      });
      expect(ruleOf(decision)).toBe("G3");
    },
  );
});

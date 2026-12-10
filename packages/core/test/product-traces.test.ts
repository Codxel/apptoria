import { describe, expect, it } from "vitest";
import factoryConfig from "../../../factory.config.js";
import {
  CommitAuthorSchema,
  commitAuthorEnv,
  DEFAULT_COMMIT_AUTHOR,
  isFactoryNamedIdentity,
  resolveCommitAuthor,
} from "../src/commit-author.js";
import { FactoryConfigSchema } from "../src/config.js";
import {
  addedLines,
  cleanCommitMessage,
  commitLineProblems,
  MAX_LISTED_TRACES,
  NEUTRAL_COMMIT_MESSAGE,
  productFileTraces,
  productTraceInstruction,
} from "../src/delivery.js";
import { ProjectVerifyConfigSchema } from "../src/project.js";
import { NEUTRAL_MERGE_MESSAGE, taskMergeMessage } from "../src/turns.js";

/** Milestone 8 package 4: no factory traces in the product (items 24 to 26). */

describe("commit message cleaning (item 24)", () => {
  it("leaves a clean message as it is", () => {
    const text = "feat: add order list\n\nShows the open orders first.\n";
    expect(cleanCommitMessage(text)).toEqual({ message: text, changed: false, removed: [] });
  });

  it("removes agent trailers and footers, whatever the case", () => {
    const text = [
      "feat: add order list",
      "",
      "Shows the open orders first.",
      "",
      "🤖 Generated with [a coding tool](https://example.com)",
      "",
      "co-authored-by: Someone <noreply@example.com>",
      "Claude-Session: https://example.com/session/1",
      "",
    ].join("\n");
    const clean = cleanCommitMessage(text);
    expect(clean.changed).toBe(true);
    expect(clean.message).toBe("feat: add order list\n\nShows the open orders first.\n");
    expect(clean.removed).toHaveLength(3);
  });

  it("keeps the subject's words when only a task id made it fail", () => {
    expect(cleanCommitMessage("feat(T-0042): add login\n").message).toBe("feat: add login\n");
    expect(cleanCommitMessage("T-0042: add login").message).toBe("add login\n");
    expect(cleanCommitMessage("fix: T-0042 keep the cart").message).toBe("fix: keep the cart\n");
  });

  it("drops body lines with task ids, factory words, or what the leak filter catches", () => {
    const text = [
      "feat: add login",
      "",
      "Part of T-0042.",
      "Built by the factory.",
      "Follows brain/decisions/0004-stack.md.",
      "Checks the password length.",
    ].join("\r\n");
    expect(cleanCommitMessage(text).message).toBe(
      "feat: add login\n\nChecks the password length.\n",
    );
    expect(
      cleanCommitMessage("feat: add login\n\ntuned for model-x", { extraTerms: ["model-x"] }),
    ).toMatchObject({ message: "feat: add login\n", changed: true });
  });

  it("uses the fallback for a message left empty, or a neutral text when it is not clean", () => {
    expect(cleanCommitMessage("Co-Authored-By: X <x@y>", { fallback: "Add order list" })).toEqual({
      message: "Add order list\n",
      changed: true,
      removed: ["Co-Authored-By: X <x@y>"],
    });
    expect(cleanCommitMessage("T-0042", { fallback: "Add order list" }).message).toBe(
      "Add order list\n",
    );
    expect(cleanCommitMessage("T-0042", { fallback: "T-0042 order list" }).message).toBe(
      `${NEUTRAL_COMMIT_MESSAGE}\n`,
    );
    expect(cleanCommitMessage("apptoria").message).toBe(`${NEUTRAL_COMMIT_MESSAGE}\n`);
  });

  it("names the rules of one line", () => {
    expect(commitLineProblems("Co-Authored-By: X")).toEqual(["trailer"]);
    expect(commitLineProblems("Merge T-0001: x")).toEqual(["task_id"]);
    expect(commitLineProblems("feat: add order list")).toEqual([]);
  });
});

describe("the merge message (item 24)", () => {
  it("is the title without task ids, or a neutral text", () => {
    expect(taskMergeMessage("Add a greeting helper")).toBe("Merge: Add a greeting helper");
    expect(taskMergeMessage("T-0042: Add login")).toBe("Merge: Add login");
    expect(taskMergeMessage("Add login (T-0042)")).toBe("Merge: Add login");
    expect(taskMergeMessage("Teach the factory to log in")).toBe(NEUTRAL_MERGE_MESSAGE);
    expect(taskMergeMessage("Use model-x", ["model-x"])).toBe(NEUTRAL_MERGE_MESSAGE);
    expect(taskMergeMessage("  ")).toBe(NEUTRAL_MERGE_MESSAGE);
  });
});

const PATCH = [
  "diff --git a/src/cart.test.ts b/src/cart.test.ts",
  "index 1111111..2222222 100644",
  "--- a/src/cart.test.ts",
  "+++ b/src/cart.test.ts",
  "@@ -1,3 +1,5 @@",
  ' import { cart } from "./cart";',
  '-it("old", () => {});',
  '+it("T-0042: adds an item", () => {});',
  "+// built with apptoria",
  " export {};",
  '+const factory = () => "makes carts";',
  "diff --git a/brain/lessons/0001-x.md b/brain/lessons/0001-x.md",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/brain/lessons/0001-x.md",
  "@@ -0,0 +1 @@",
  "+From T-0042.",
  "diff --git a/PREVIEW.md b/PREVIEW.md",
  "--- a/PREVIEW.md",
  "+++ b/PREVIEW.md",
  "@@ -10,2 +10,3 @@ Users",
  " - admin",
  "+- tester for T-0007",
  "\\ No newline at end of file",
  "diff --git a/old.txt b/old.txt",
  "deleted file mode 100644",
  "--- a/old.txt",
  "+++ /dev/null",
  "@@ -1 +0,0 @@",
  "-T-0001",
  "",
].join("\n");

describe("added lines and product file traces (item 26)", () => {
  it("lists added lines with their line numbers in the new file", () => {
    expect(addedLines(PATCH)).toEqual([
      { file: "src/cart.test.ts", line: 2, text: 'it("T-0042: adds an item", () => {});' },
      { file: "src/cart.test.ts", line: 3, text: "// built with apptoria" },
      { file: "src/cart.test.ts", line: 5, text: 'const factory = () => "makes carts";' },
      { file: "brain/lessons/0001-x.md", line: 1, text: "From T-0042." },
      { file: "PREVIEW.md", line: 11, text: "- tester for T-0007" },
    ]);
  });

  it("finds task ids and the factory name outside brain/, not the word factory", () => {
    expect(productFileTraces(PATCH)).toEqual([
      { file: "src/cart.test.ts", line: 2, rule: "task_id", match: "T-0042" },
      { file: "src/cart.test.ts", line: 3, rule: "factory_name", match: "apptoria" },
      { file: "PREVIEW.md", line: 11, rule: "task_id", match: "T-0007" },
    ]);
    expect(productFileTraces("")).toEqual([]);
  });

  it("writes one precise fix instruction, capped", () => {
    const text = productTraceInstruction(productFileTraces(PATCH));
    expect(text).toContain("(3 place(s))");
    expect(text).toContain('- src/cart.test.ts:2: "T-0042"');
    expect(text).toContain('- PREVIEW.md:11: "T-0007"');
    const many = Array.from({ length: MAX_LISTED_TRACES + 5 }, (_, i) => ({
      file: "a.ts",
      line: i + 1,
      rule: "task_id",
      match: "T-0001",
    }));
    const capped = productTraceInstruction(many).split("\n");
    expect(capped).toHaveLength(MAX_LISTED_TRACES + 2);
    expect(capped.at(-1)).toBe("- and 5 more of the same kind");
  });
});

describe("the neutral author (item 25)", () => {
  const product = { name: "Shop Team", email: "shop@example.com" };
  const config = { name: "Dev Team", email: "team@example.com" };
  const repo = { name: "Operator", email: "operator@example.com" };

  it("takes the product's, then the config's, then the repo's, then the default", () => {
    expect(resolveCommitAuthor({ product, config, repo })).toEqual({
      author: product,
      source: "product",
    });
    expect(resolveCommitAuthor({ config, repo })).toEqual({ author: config, source: "config" });
    expect(resolveCommitAuthor({ repo })).toEqual({ author: repo, source: "repo" });
    expect(resolveCommitAuthor({})).toEqual({
      author: { name: "Developer", email: "dev@localhost" },
      source: "default",
    });
    expect(DEFAULT_COMMIT_AUTHOR).toEqual({ name: "Developer", email: "dev@localhost" });
  });

  it("never takes a repo identity that names the factory", () => {
    const factory = { name: "ApptorIA Factory", email: "factory@apptoria.local" };
    expect(isFactoryNamedIdentity(factory)).toBe(true);
    expect(isFactoryNamedIdentity({ name: "B", email: "builder@apptoria.invalid" })).toBe(true);
    expect(isFactoryNamedIdentity(repo)).toBe(false);
    expect(resolveCommitAuthor({ repo: factory }).source).toBe("default");
  });

  it("is passed as the four git environment variables", () => {
    expect(commitAuthorEnv(config)).toEqual({
      GIT_AUTHOR_NAME: "Dev Team",
      GIT_AUTHOR_EMAIL: "team@example.com",
      GIT_COMMITTER_NAME: "Dev Team",
      GIT_COMMITTER_EMAIL: "team@example.com",
    });
  });

  it("validates a name and an email", () => {
    expect(CommitAuthorSchema.safeParse(config).success).toBe(true);
    expect(CommitAuthorSchema.safeParse({ name: "A <b>", email: "a@b" }).success).toBe(false);
    expect(CommitAuthorSchema.safeParse({ name: "A", email: "not an email" }).success).toBe(false);
    expect(CommitAuthorSchema.safeParse({ name: "", email: "a@b" }).success).toBe(false);
    expect(CommitAuthorSchema.safeParse({ ...config, extra: 1 }).success).toBe(false);
  });

  it("is optional in the factory config and in brain/factory.json", () => {
    expect(FactoryConfigSchema.parse(factoryConfig).product).toBeUndefined();
    const withAuthor = FactoryConfigSchema.parse({
      ...factoryConfig,
      product: { commitAuthor: config },
    });
    expect(withAuthor.product?.commitAuthor).toEqual(config);
    expect(
      FactoryConfigSchema.safeParse({ ...factoryConfig, product: { commitAuthor: { name: "x" } } })
        .success,
    ).toBe(false);
    expect(ProjectVerifyConfigSchema.parse({}).commitAuthor).toBeUndefined();
    expect(ProjectVerifyConfigSchema.parse({ commitAuthor: product }).commitAuthor).toEqual(
      product,
    );
  });
});

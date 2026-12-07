import { describe, expect, it } from "vitest";
import { findForbiddenSyntax, parseCommand, type Segment } from "../src/index.js";

function segments(command: string): Segment[] {
  const parsed = parseCommand(command);
  if (!parsed.ok) throw new Error(`expected ${command} to parse: ${parsed.error}`);
  return parsed.segments;
}

function words(command: string): string[][] {
  return segments(command).map((s) => s.words);
}

describe("parseCommand: segments", () => {
  it("splits on &&, ||, ;, |, & and newlines", () => {
    expect(words("a && b || c; d | e & f\ng")).toEqual([
      ["a"],
      ["b"],
      ["c"],
      ["d"],
      ["e"],
      ["f"],
      ["g"],
    ]);
    expect(segments("a && b").map((s) => s.connector)).toEqual(["&&", null]);
    expect(segments("a || b; c | d").map((s) => s.connector)).toEqual(["||", ";", "|", null]);
  });

  it("does not split on operators inside quotes", () => {
    expect(words(`echo "a && b" 'c; d' "e | f"`)).toEqual([["echo", "a && b", "c; d", "e | f"]]);
    expect(words(`git commit -m "feat(T-0001): x"`)).toEqual([
      ["git", "commit", "-m", "feat(T-0001): x"],
    ]);
  });

  it("joins adjacent quoted and unquoted parts into one word", () => {
    expect(words(`echo a"b c"'d'e`)).toEqual([["echo", "ab cde"]]);
    expect(words(`echo ""`)).toEqual([["echo", ""]]);
  });

  it("handles backslash escapes outside and inside double quotes", () => {
    expect(words("echo a\\ b")).toEqual([["echo", "a b"]]);
    expect(words(`echo "a\\"b"`)).toEqual([["echo", 'a"b']]);
    expect(words("echo 'a\\b'")).toEqual([["echo", "a\\b"]]);
    expect(words("echo a \\\n b")).toEqual([["echo", "a", "b"]]);
  });

  it("drops empty segments and comments", () => {
    expect(words("a;; ; b # c && d")).toEqual([["a"], ["b"]]);
    expect(words("echo a#b")).toEqual([["echo", "a#b"]]);
    expect(segments("   ")).toEqual([]);
  });

  it("separates leading env assignments from the program", () => {
    const [seg] = segments("CI=1 NODE_ENV=test npm test FOO=bar");
    expect(seg?.assignments).toEqual([
      { name: "CI", value: "1" },
      { name: "NODE_ENV", value: "test" },
    ]);
    expect(seg?.words).toEqual(["npm", "test", "FOO=bar"]);
  });

  it("treats a quoted name as a word, not an assignment", () => {
    const [seg] = segments(`"A=1" ls`);
    expect(seg?.assignments).toEqual([]);
    expect(seg?.words).toEqual(["A=1", "ls"]);
  });

  it("records parameter expansions outside single quotes only", () => {
    expect(segments(`echo $HOME \${USER} '$NOT'`)[0]?.vars).toEqual(["HOME", "USER"]);
    expect(segments(`echo "$PATH"`)[0]?.vars).toEqual(["PATH"]);
  });

  it("keeps track of unquoted characters per word", () => {
    const [seg] = segments(`echo '*' *`);
    expect(seg?.words).toEqual(["echo", "*", "*"]);
    expect(seg?.unquoted).toEqual(["echo", " ", "*"]);
  });
});

describe("parseCommand: redirections", () => {
  it("collects > and >> with their targets", () => {
    const [seg] = segments("echo x > out.txt >> log.txt");
    expect(seg?.words).toEqual(["echo", "x"]);
    expect(seg?.redirects).toEqual([
      { op: ">", target: "out.txt" },
      { op: ">>", target: "log.txt" },
    ]);
  });

  it("collects targets written without a space and file descriptors", () => {
    const [seg] = segments("node a.js 2>err.txt >out.txt 2>&1 <in.txt");
    expect(seg?.words).toEqual(["node", "a.js"]);
    expect(seg?.redirects).toEqual([
      { op: ">", fd: "2", target: "err.txt" },
      { op: ">", target: "out.txt" },
      { op: ">&", fd: "2", target: "1" },
      { op: "<", target: "in.txt" },
    ]);
  });

  it("collects &> and &>>", () => {
    expect(segments("a &> x")[0]?.redirects).toEqual([{ op: "&>", target: "x" }]);
    expect(segments("a &>> x")[0]?.redirects).toEqual([{ op: "&>>", target: "x" }]);
  });

  it("does not treat a quoted > as a redirection", () => {
    const [seg] = segments(`echo "a > b"`);
    expect(seg?.redirects).toEqual([]);
    expect(seg?.words).toEqual(["echo", "a > b"]);
  });

  it("rejects a redirection without a target", () => {
    expect(parseCommand("echo x >").ok).toBe(false);
    expect(parseCommand("echo x > && ls").ok).toBe(false);
  });
});

describe("parseCommand: cd", () => {
  it("keeps cd as its own segment so later paths can be resolved from it", () => {
    expect(words("cd src && ls ../docs")).toEqual([
      ["cd", "src"],
      ["ls", "../docs"],
    ]);
  });
});

describe("parseCommand: errors", () => {
  it("rejects unbalanced quotes", () => {
    expect(parseCommand(`echo "abc`)).toEqual({ ok: false, error: "Unbalanced quotes" });
    expect(parseCommand("echo 'abc")).toEqual({ ok: false, error: "Unbalanced quotes" });
    expect(parseCommand(`echo "it's"`).ok).toBe(true);
  });

  it("rejects substitutions, here-documents and subshells", () => {
    expect(parseCommand("echo $(id)").ok).toBe(false);
    expect(parseCommand("echo `id`").ok).toBe(false);
    expect(parseCommand(`echo "\`id\`"`).ok).toBe(false);
    expect(parseCommand("cat <<EOF").ok).toBe(false);
    expect(parseCommand("(cd .. && ls)").ok).toBe(false);
  });
});

describe("findForbiddenSyntax", () => {
  it.each([
    ["echo $(whoami)", "Command substitution"],
    ["echo `whoami`", "Backtick"],
    ["diff <(ls) b", "Process substitution"],
    ["tee >(cat)", "Process substitution"],
    ["cat <<EOF", "Here-documents"],
    ["cat <<< x", "Here-documents"],
  ])("flags %s", (command, reason) => {
    expect(findForbiddenSyntax(command)).toContain(reason);
  });

  it("accepts ordinary commands", () => {
    expect(findForbiddenSyntax(`git commit -m "feat(T-0001): x" && npm test`)).toBeNull();
  });
});

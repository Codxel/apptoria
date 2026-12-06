/**
 * A small, conservative tokenizer for the Bash tool. It does not try to understand all of Bash:
 * anything it cannot reason about is reported so the caller can deny it.
 */

export type Redirect = {
  /** `>`, `>>`, `>|`, `&>`, `&>>`, `<>`, `>&`, `<`, `<&`. */
  op: string;
  /** Explicit file descriptor before the operator, such as `2` in `2>`. */
  fd?: string;
  target: string;
};

export type Assignment = { name: string; value: string };

export type Connector = "&&" | "||" | ";" | "|" | "&" | "\n";

export type Segment = {
  /** Leading `NAME=value` words before the program. */
  assignments: Assignment[];
  /** The program and its arguments, quotes removed. */
  words: string[];
  /**
   * One entry per word: the characters that were outside quotes, with quoted characters replaced
   * by a space. Used to tell a literal `*` or `{` from one the shell would expand.
   */
  unquoted: string[];
  redirects: Redirect[];
  /** Names (or `${...}` bodies) of parameter expansions outside single quotes. */
  vars: string[];
  /** The operator that ended this segment, null for the last one. */
  connector: Connector | null;
};

export type ParsedCommand = { ok: true; segments: Segment[] } | { ok: false; error: string };

/** Constructs that always make a command too hard to check (rule B4). Null when none is found. */
export function findForbiddenSyntax(command: string): string | null {
  if (command.includes("$(")) return "Command substitution $( ) is not allowed";
  if (command.includes("`")) return "Backtick command substitution is not allowed";
  if (command.includes("<(") || command.includes(">(")) {
    return "Process substitution is not allowed";
  }
  if (command.includes("<<")) return "Here-documents and here-strings are not allowed";
  return null;
}

const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=/;
const NAME_START = /[A-Za-z_]/;
const NAME_CHAR = /[A-Za-z0-9_]/;

function newSegment(): Segment {
  return { assignments: [], words: [], unquoted: [], redirects: [], vars: [], connector: null };
}

/**
 * Splits a command into segments on `&&`, `||`, `;`, `|`, `&`, and newlines outside quotes, and
 * tokenizes each segment with single quote, double quote, and backslash handling.
 */
export function parseCommand(command: string): ParsedCommand {
  const segments: Segment[] = [];
  let current = newSegment();
  let word: string | null = null;
  let mask = "";
  let firstQuote = -1;
  let pending: { op: string; fd?: string } | null = null;
  let state: "none" | "single" | "double" = "none";
  let error: string | null = null;

  const append = (text: string, quoted: boolean) => {
    if (word === null) word = "";
    if (quoted && firstQuote === -1) firstQuote = word.length;
    word += text;
    mask += quoted ? " ".repeat(text.length) : text;
  };

  const endWord = () => {
    if (word === null) return;
    const text: string = word;
    if (pending) {
      current.redirects.push({ ...pending, target: text });
      pending = null;
    } else {
      const m = ASSIGNMENT.exec(text);
      const nameEnd = m ? (m[1] ?? "").length : -1;
      if (
        m &&
        current.words.length === 0 &&
        (firstQuote === -1 || firstQuote > nameEnd) &&
        m[1] !== undefined
      ) {
        current.assignments.push({ name: m[1], value: text.slice(nameEnd + 1) });
      } else {
        current.words.push(text);
        current.unquoted.push(mask);
      }
    }
    word = null;
    mask = "";
    firstQuote = -1;
  };

  const endSegment = (connector: Connector | null) => {
    endWord();
    if (pending) error ??= "A redirection has no target";
    current.connector = connector;
    if (
      current.words.length > 0 ||
      current.assignments.length > 0 ||
      current.redirects.length > 0
    ) {
      segments.push(current);
    }
    current = newSegment();
  };

  const readDollar = (i: number, quoted: boolean): number => {
    const next = command.charAt(i + 1);
    if (next === "{") {
      const end = command.indexOf("}", i + 2);
      if (end === -1) {
        error ??= "Unterminated ${ expansion";
        append("$", quoted);
        return i;
      }
      current.vars.push(command.slice(i + 2, end));
      append(command.slice(i, end + 1), quoted);
      return end;
    }
    if (NAME_START.test(next)) {
      let j = i + 1;
      while (j < command.length && NAME_CHAR.test(command.charAt(j))) j++;
      current.vars.push(command.slice(i + 1, j));
      append(command.slice(i, j), quoted);
      return j - 1;
    }
    if (next === "(") error ??= "Command substitution $( ) is not allowed";
    append("$", quoted);
    return i;
  };

  for (let i = 0; i < command.length; i++) {
    const c = command.charAt(i);
    const next = command.charAt(i + 1);

    if (state === "single") {
      if (c === "'") state = "none";
      else append(c, true);
      continue;
    }

    if (state === "double") {
      if (c === '"') {
        state = "none";
      } else if (c === "\\" && '"\\$`\n'.includes(next) && next !== "") {
        if (next !== "\n") append(next, true);
        i++;
      } else if (c === "$") {
        i = readDollar(i, true);
      } else if (c === "`") {
        error ??= "Backtick command substitution is not allowed";
      } else {
        append(c, true);
      }
      continue;
    }

    switch (c) {
      case " ":
      case "\t":
      case "\r":
        endWord();
        break;
      case "\n":
        endSegment("\n");
        break;
      case "\\":
        if (next === "\n") {
          i++;
        } else if (next !== "") {
          append(next, true);
          i++;
        }
        break;
      case "'":
        append("", true);
        state = "single";
        break;
      case '"':
        append("", true);
        state = "double";
        break;
      case "#":
        if (word === null) {
          while (i + 1 < command.length && command.charAt(i + 1) !== "\n") i++;
        } else {
          append(c, false);
        }
        break;
      case "&":
        if (next === "&") {
          endSegment("&&");
          i++;
        } else if (next === ">") {
          endWord();
          if (pending) error ??= "A redirection has no target";
          const append2 = command.charAt(i + 2) === ">";
          pending = { op: append2 ? "&>>" : "&>" };
          i += append2 ? 2 : 1;
        } else {
          endSegment("&");
        }
        break;
      case "|":
        if (next === "|") {
          endSegment("||");
          i++;
        } else {
          if (next === "&") i++;
          endSegment("|");
        }
        break;
      case ";":
        endSegment(";");
        break;
      case ">":
      case "<": {
        let fd: string | undefined;
        if (word !== null && firstQuote === -1 && /^\d+$/.test(word)) {
          fd = word;
          word = null;
          mask = "";
        } else {
          endWord();
        }
        if (pending) error ??= "A redirection has no target";
        let op: string = c;
        if (c === ">" && (next === ">" || next === "|" || next === "&")) op += next;
        else if (c === "<" && (next === "<" || next === ">" || next === "&")) op += next;
        if (op === "<<") error ??= "Here-documents and here-strings are not allowed";
        i += op.length - 1;
        pending = fd === undefined ? { op } : { op, fd };
        break;
      }
      case "(":
      case ")":
        error ??= "Subshells and grouping with parentheses are not allowed";
        break;
      case "`":
        error ??= "Backtick command substitution is not allowed";
        break;
      case "$":
        i = readDollar(i, false);
        break;
      default:
        append(c, false);
    }
  }

  if (state !== "none") return { ok: false, error: "Unbalanced quotes" };
  endSegment(null);
  if (error !== null) return { ok: false, error };
  return { ok: true, segments };
}

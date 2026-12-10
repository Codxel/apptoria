/**
 * Matches a path against a glob (milestone 4 design 5.4): `**` any number of segments, `*` any
 * characters within a segment, `?` one character within a segment, and a trailing `/` means
 * everything below. Paths and globs use `/`; a `\` is read as `/`. Case-insensitive. Every other
 * character is literal, so a Next.js route folder such as `[id]` or `[...slug]` matches only itself
 * (milestone 8 design item 6).
 */
export function matchGlob(path: string, glob: string): boolean {
  const p = path.replaceAll("\\", "/").replace(/^\.\//, "");
  let g = glob.replaceAll("\\", "/").replace(/^\.\//, "");
  if (g.endsWith("/")) g = `${g}**`;
  let source = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i] as string;
    if (c === "*" && g[i + 1] === "*") {
      const slashAfter = g[i + 2] === "/";
      const atSegmentStart = i === 0 || g[i - 1] === "/";
      if (atSegmentStart && slashAfter) {
        source += "(?:.*/)?";
        i += 2;
      } else {
        source += ".*";
        i += 1;
      }
    } else if (c === "*") source += "[^/]*";
    else if (c === "?") source += "[^/]";
    else source += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`, "i").test(p);
}

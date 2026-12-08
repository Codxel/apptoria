import { join } from "node:path";
import { makeRepo, sh, writeIn } from "./git-helpers.js";

/**
 * The test server of a preview product (milestone 6 design 15): listens on `PORT` at 127.0.0.1
 * and answers with `APP_PREVIEW_LABEL` and `content.txt`. It writes its environment to `env.json`
 * and its pid to `server.pid`. The first argument changes how it behaves: `all` binds every
 * interface, `exit` fails at once, `never` never listens.
 */
export const SERVER_JS = `const fs = require("node:fs");
const http = require("node:http");
const mode = process.argv[2] || "loopback";
fs.writeFileSync("env.json", JSON.stringify(process.env, null, 2));
fs.writeFileSync("server.pid", String(process.pid));
if (mode === "exit") {
  console.error("failing on purpose");
  process.exit(1);
}
if (mode === "never") {
  console.log("never listening");
  setInterval(() => {}, 1000);
} else {
  const host = mode === "all" ? "0.0.0.0" : "127.0.0.1";
  const server = http.createServer((req, res) => {
    const content = fs.readFileSync("content.txt", "utf8");
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end((process.env.APP_PREVIEW_LABEL || "") + "\\n" + content);
  });
  server.on("error", (error) => {
    console.error(error.message);
    process.exit(1);
  });
  server.listen(Number(process.env.PORT), host, () => console.log("listening on " + host));
}
`;

/** Writes sample data; `fail` makes it exit with code 2. Counts its runs in `seed-count.txt`. */
export const SEED_JS = `const fs = require("node:fs");
if (process.argv[2] === "fail") {
  console.error("seed failed on purpose");
  process.exit(2);
}
fs.appendFileSync("seed-count.txt", "seeded\\n");
fs.writeFileSync("data.json", JSON.stringify({ orders: [{ id: 1, customer: "Ana" }] }));
`;

/** An \`npm run\`-like chain: a shell that runs node, which runs the server through another shell. */
export const CHAIN_JS = `const { spawn } = require("node:child_process");
const child = spawn("node server.js", { shell: true, stdio: "inherit" });
child.on("exit", (code) => process.exit(code === null ? 1 : code));
`;

/**
 * A temporary preview product (milestone 6 design 15): scripts `test`, `preview`, and
 * `seed:preview`, the three scripts above, and `content.txt`. It needs no install.
 */
export function previewRepo(base: string, name = "product"): string {
  const repo = makeRepo(base, name);
  writeIn(
    repo,
    "package.json",
    `${JSON.stringify(
      {
        name: "preview-product",
        private: true,
        scripts: { test: "node --test", preview: "node server.js", "seed:preview": "node seed.js" },
      },
      null,
      2,
    )}\n`,
  );
  writeIn(repo, "server.js", SERVER_JS);
  writeIn(repo, "seed.js", SEED_JS);
  writeIn(repo, "chain.js", CHAIN_JS);
  writeIn(repo, "content.txt", "base\n");
  writeIn(repo, ".gitignore", "env.json\nserver.pid\ndata.json\nseed-count.txt\nnode_modules/\n");
  sh(repo, "add", "-A");
  sh(repo, "commit", "-m", "chore: preview product");
  return join(repo);
}

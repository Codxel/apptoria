// Fails if any tracked text file contains an em dash (repository convention).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const EM_DASH = String.fromCharCode(0x2014);
const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], { encoding: "utf8" })
  .split("\n")
  .filter((f) => /\.(md|ts|mjs|js|json|ya?ml|txt)$/.test(f) || f === "Dockerfile");

const offenders = [];
for (const file of files) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    continue;
  }
  text.split("\n").forEach((line, i) => {
    if (line.includes(EM_DASH)) offenders.push(`${file}:${i + 1}`);
  });
}

if (offenders.length > 0) {
  console.error(`Em dashes are not allowed (see brain/conventions.md):\n${offenders.join("\n")}`);
  process.exit(1);
}

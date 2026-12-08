#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { basename } from "node:path";
import { envFilePath, withEnvFile } from "./env-file.js";
import { aliasNotice } from "./hints.js";
import { defaultIo, FACTORY_ROOT } from "./io.js";
import { run } from "./run.js";

// `apptoria gate`, run by a product's merge hook, loads no `.env` (milestone 4 design 8.4).
const internalGate = process.argv[2] === "gate";
const loaded = internalGate
  ? { env: process.env, fromFile: new Set<string>() }
  : withEnvFile(process.env, envFilePath(FACTORY_ROOT));
const io = { ...defaultIo, env: loaded.env, envFromFile: loaded.fromFile };

// The old `factory` name keeps working for now (decision 0024). The merge hooks and the runner's
// own child processes stay quiet.
const internal = internalGate || process.argv[2] === "worker";
const notice = internal
  ? undefined
  : aliasNotice(process.env.npm_lifecycle_event, basename(process.argv[1] ?? ""));
if (notice) process.stderr.write(`${notice}\n`);

run(process.argv.slice(2), io).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);

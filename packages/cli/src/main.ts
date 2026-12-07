#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { envFilePath, withEnvFile } from "./env-file.js";
import { defaultIo, FACTORY_ROOT } from "./io.js";
import { run } from "./run.js";

// `factory gate`, run by a product's merge hook, loads no `.env` (milestone 4 design 8.4).
const internalGate = process.argv[2] === "gate";
const loaded = internalGate
  ? { env: process.env, fromFile: new Set<string>() }
  : withEnvFile(process.env, envFilePath(FACTORY_ROOT));
const io = { ...defaultIo, env: loaded.env, envFromFile: loaded.fromFile };

run(process.argv.slice(2), io).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);

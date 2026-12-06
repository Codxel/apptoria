#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { envFilePath, withEnvFile } from "./env-file.js";
import { defaultIo, FACTORY_ROOT } from "./io.js";
import { run } from "./run.js";

const loaded = withEnvFile(process.env, envFilePath(FACTORY_ROOT));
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

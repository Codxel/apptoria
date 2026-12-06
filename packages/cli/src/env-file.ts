import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";

/** The local settings file: `<factory>/.env`. Git-ignored, and agents cannot read it. */
export function envFilePath(factoryRoot: string): string {
  return join(factoryRoot, ".env");
}

/**
 * Returns `env` plus the values from the `.env` file. A variable already set in the real
 * environment wins over the file. The result is used only by the CLI; nothing is written back
 * to `process.env`, so child processes do not inherit the file's values, and no value is logged.
 */
export function withEnvFile(
  env: Record<string, string | undefined>,
  path: string,
): { env: Record<string, string | undefined>; fromFile: ReadonlySet<string> } {
  const fromFileKeys = new Set<string>();
  if (!existsSync(path)) return { env, fromFile: fromFileKeys };
  const text = readFileSync(path, "utf8").replace(/^﻿/, "");
  const fromFile = parseEnv(text);
  const merged: Record<string, string | undefined> = { ...env };
  for (const [key, value] of Object.entries(fromFile)) {
    const current = merged[key];
    if (
      (current === undefined || current.trim() === "") &&
      value !== undefined &&
      value.trim() !== ""
    ) {
      merged[key] = value;
      fromFileKeys.add(key);
    }
  }
  return { env: merged, fromFile: fromFileKeys };
}

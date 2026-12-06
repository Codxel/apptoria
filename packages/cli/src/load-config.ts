import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type FactoryConfig, FactoryConfigSchema } from "@apptoria/core";

/** Compiled `factory.config.ts` at the repo root, relative to this file once built. */
const DEFAULT_CONFIG_URL = new URL("../../../build/config/factory.config.js", import.meta.url);

export async function loadFactoryConfig(configPath?: string): Promise<FactoryConfig> {
  const url = configPath ? pathToFileURL(configPath) : DEFAULT_CONFIG_URL;
  if (!existsSync(fileURLToPath(url))) {
    throw new Error(
      `Factory config not found at ${fileURLToPath(url)}. Run "pnpm build" or set APPTORIA_CONFIG.`,
    );
  }
  const mod = (await import(url.href)) as { default?: unknown };
  return FactoryConfigSchema.parse(mod.default);
}

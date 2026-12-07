import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/**
 * The Claude Code binary that ships with the SDK for this platform, when installed. It is an
 * optional dependency of the SDK, so an install that skipped optional packages has none.
 */
export function claudeBinary(): string | undefined {
  try {
    const adapters = createRequire(import.meta.resolve("@apptoria/adapters"));
    const sdk = createRequire(adapters.resolve("@anthropic-ai/claude-agent-sdk"));
    const pkg = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`;
    const exe = process.platform === "win32" ? "claude.exe" : "claude";
    const path = join(dirname(sdk.resolve(pkg)), exe);
    return existsSync(path) ? path : undefined;
  } catch {
    return undefined;
  }
}

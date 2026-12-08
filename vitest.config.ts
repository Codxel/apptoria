import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Test temp files go to <repo>/.tmp, not the system temp folder (decision 0015).
const tempDir = fileURLToPath(new URL("./.tmp/vitest", import.meta.url));
mkdirSync(tempDir, { recursive: true });

export default defineConfig({
  resolve: { conditions: ["development"] },
  ssr: { resolve: { conditions: ["development"] } },
  test: {
    include: ["packages/*/test/**/*.test.ts"],
    environment: "node",
    execArgv: ["--disable-warning=ExperimentalWarning"],
    env: { TMPDIR: tempDir, TEMP: tempDir, TMP: tempDir },
    // Git-heavy tests can pass 5 s on a loaded Windows runner.
    testTimeout: 30_000,
    // Some suites run a whole task in beforeAll; the 10 s default was too short there too.
    hookTimeout: 60_000,
  },
});

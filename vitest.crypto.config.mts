import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The Phase 6 crypto spike needs the Workers runtime and a local D1 binding,
// not the product Worker bridge or its MoonBit build. The plugin's `main`
// override keeps the focused suite independent of `_build/`.
export default defineConfig({
  plugins: [
    cloudflareTest({
      main: "./apps/api/test/crypto-spike-worker.mjs",
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations("./apps/api/migrations"),
        },
      },
      wrangler: {
        configPath: "./apps/api/test/wrangler.test.jsonc",
      },
    }),
  ],
  test: {
    include: ["apps/api/test/crypto-spike.test.mts"],
    testTimeout: 20_000,
  },
});

import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { build } from "esbuild";
import { defineConfig } from "vitest/config";

const sharedDatabase = "00000000-0000-0000-0000-000000000000";

// The auxiliary transaction Worker is bundled into one module so it does not
// depend on the runner's module graph. It still runs as its own isolate.
const transactionWorker = (
  await build({
    entryPoints: ["./apps/api/test/fixtures/transaction-worker.mjs"],
    bundle: true,
    format: "esm",
    platform: "neutral",
    write: false,
  })
).outputFiles[0].text;

export default defineConfig({
  plugins: [
    cloudflareTest({
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations("./apps/api/migrations"),
        },
        // Two test-only Workers in distinct isolates that share the runner's
        // local D1 database, so a transaction race can cross a Worker boundary
        // without exposing a production HTTP route.
        workers: [
          {
            name: "e2ee-transaction-worker-a",
            modules: true,
            script: transactionWorker,
            d1Databases: { DB: sharedDatabase },
          },
          {
            name: "e2ee-transaction-worker-b",
            modules: true,
            script: transactionWorker,
            d1Databases: { DB: sharedDatabase },
          },
        ],
        serviceBindings: {
          E2EE_WORKER_A: { name: "e2ee-transaction-worker-a" },
          E2EE_WORKER_B: { name: "e2ee-transaction-worker-b" },
        },
      },
      wrangler: {
        configPath: "./apps/api/test/wrangler.test.jsonc",
      },
    }),
  ],
  test: {
    include: ["apps/api/test/**/*.test.mts"],
    testTimeout: 20_000,
  },
});

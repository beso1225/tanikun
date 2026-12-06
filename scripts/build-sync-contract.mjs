import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const syncContractSource = resolve(
  root,
  "packages/sync-contract/contract.mjs",
);

export const e2eeContractSource = resolve(
  root,
  "packages/sync-contract/e2ee.mjs",
);

// Copy the shared contract modules unchanged. The browser imports the same
// bytes the Worker uses; there is no second validation implementation. The
// E2EE module is the device-key module's single owner of the canonical device
// identifier preimage and the base64url rules.
export function buildSyncContract(destination) {
  const target = resolve(destination);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(syncContractSource, target);
  copyFileSync(
    e2eeContractSource,
    resolve(dirname(target), "sync-contract-e2ee.mjs"),
  );
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  buildSyncContract(
    process.argv[2] ?? resolve(root, "apps/web/dist/sync-contract.mjs"),
  );

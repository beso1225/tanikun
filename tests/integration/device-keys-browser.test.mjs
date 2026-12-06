/*
 * Phase 6 device key and E2EE store browser test (#207).
 *
 * This test drives `apps/web/public/device-keys.js` in Chromium with the shared
 * canonical contract module, exactly as the packaged page will. It proves
 * non-extractable ECDH and ECDSA key generation, the contract's device
 * identifier derivation, IndexedDB persistence across reload, account
 * switching, single key creation across concurrent tabs, and account-generation
 * fencing. No planner payload is encrypted here; that is #208.
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";

import * as e2ee from "../../packages/sync-contract/e2ee.mjs";

const playwrightCore = process.env.PLAYWRIGHT_CORE;
assert.ok(
  playwrightCore,
  "run this test in `nix develop` so PLAYWRIGHT_CORE is set",
);
const { chromium } = await import(
  pathToFileURL(join(playwrightCore, "index.mjs")).href
);

const repositoryRoot = resolve(import.meta.dirname, "../..");
const ORIGIN = "https://localhost:4300";
const DOCUMENT_ID = "11111111-1111-4111-8111-111111111111";
const DEVICE_KEYS = resolve(repositoryRoot, "apps/web/public/device-keys.js");
const E2EE_CONTRACT = resolve(
  repositoryRoot,
  "packages/sync-contract/e2ee.mjs",
);

const PAGE = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><title>device keys</title></head>
  <body>
    <script type="module">
      import { createDeviceKeyStore } from "/device-keys.js";
      globalThis.store = createDeviceKeyStore({ profileId: "profile-a" });
      globalThis.storeReady = true;
    </script>
  </body>
</html>`;

function startServer() {
  const server = createServer(async (request, response) => {
    const pathname = new URL(request.url, "http://127.0.0.1").pathname;
    const files = new Map([
      ["/device-keys.html", { body: PAGE, type: "text/html; charset=utf-8" }],
      ["/device-keys.js", { file: DEVICE_KEYS }],
      ["/sync-contract-e2ee.mjs", { file: E2EE_CONTRACT }],
    ]);
    const entry = files.get(pathname);
    if (!entry) {
      response.writeHead(404).end();
      return;
    }
    try {
      const body = entry.body ?? (await readFile(entry.file, "utf8"));
      response.writeHead(200, {
        "Content-Type":
          entry.type ??
          (pathname.endsWith(".mjs")
            ? "text/javascript; charset=utf-8"
            : "text/javascript; charset=utf-8"),
        "Cache-Control": "no-store",
      });
      response.end(body);
    } catch {
      response.writeHead(500).end();
    }
  });
  return new Promise((resolveListen) => {
    server.listen(0, "127.0.0.1", () => resolveListen(server));
  });
}

let server;
let browser;
let baseUrl;

before(async () => {
  server = await startServer();
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  await browser?.close();
  await new Promise((resolveClose) => server.close(resolveClose));
});

async function newPage(context) {
  const page = await context.newPage();
  await page.goto(`${baseUrl}/device-keys.html`);
  await page.waitForFunction(() => globalThis.storeReady === true);
  return page;
}

function scopeFor(handle) {
  return {
    accountHandle: handle,
    apiOrigin: ORIGIN,
    documentId: DOCUMENT_ID,
  };
}

const aliceHandle = "A".repeat(43);
const bobHandle = "B".repeat(43);

async function expectedDeviceId(publicKey) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    e2ee.encodeDeviceIdPreimage({ public_key: publicKey }),
  );
  return e2ee.encodeBase64Url(new Uint8Array(digest));
}

test("generates a contract-derived device identity and non-extractable keys", async () => {
  const context = await browser.newContext();
  try {
    const page = await newPage(context);
    const scope = scopeFor(aliceHandle);
    const device = await page.evaluate(
      (value) => store.ensureDevice(value),
      scope,
    );
    assert.equal(device.created, true);
    assert.equal(device.deviceId, await expectedDeviceId(device.publicKey));
    assert.match(device.deviceId, /^[A-Za-z0-9_-]{43}$/u);
    assert.equal(device.publicKey.crv, "P-256");
    assert.match(device.publicKey.x, /^[A-Za-z0-9_-]{43}$/u);
    assert.match(device.publicKey.y, /^[A-Za-z0-9_-]{43}$/u);
    assert.equal(device.recoveryPublicKey.crv, "P-256");
    assert.equal(Object.hasOwn(device, "devicePrivateKey"), false);
    assert.equal(Object.hasOwn(device, "recoveryPrivateKey"), false);

    const stored = await page.evaluate(async (value) => {
      const database = await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-e2ee", 1);
        request.onsuccess = () => done(request.result);
        request.onerror = () => fail(request.error);
      });
      const transaction = database.transaction("keys", "readonly");
      const record = await new Promise((done, fail) => {
        const request = transaction
          .objectStore("keys")
          .get(store.scopeKey(value));
        request.onsuccess = () => done(request.result);
        request.onerror = () => fail(request.error);
      });
      database.close();
      const exportFormat = "jwk";
      const probe = async (name, key) => {
        let exported = false;
        try {
          await crypto.subtle.exportKey(exportFormat, key);
          exported = true;
        } catch {
          exported = false;
        }
        return {
          name,
          extractable: key.extractable,
          type: key.type,
          algorithm: key.algorithm.name,
          exported,
        };
      };
      return {
        device: await probe("device", record.devicePrivateKey),
        recovery: await probe("recovery", record.recoveryPrivateKey),
        serialized: JSON.stringify(record),
        databaseNames: (await indexedDB.databases()).map((entry) => entry.name),
      };
    }, scope);
    assert.deepEqual(stored.device, {
      name: "device",
      extractable: false,
      type: "private",
      algorithm: "ECDH",
      exported: false,
    });
    assert.deepEqual(stored.recovery, {
      name: "recovery",
      extractable: false,
      type: "private",
      algorithm: "ECDSA",
      exported: false,
    });
    assert.doesNotMatch(stored.serialized, /"d"\s*:/u);
    assert.ok(stored.databaseNames.includes("tanikun-e2ee"));
    assert.equal(stored.databaseNames.includes("tanikun-planner"), false);
  } finally {
    await context.close();
  }
});

test("persists the device keys across a reload and signs a recovery challenge", async () => {
  const context = await browser.newContext();
  try {
    const page = await newPage(context);
    const scope = scopeFor(aliceHandle);
    const first = await page.evaluate(
      (value) => store.ensureDevice(value),
      scope,
    );
    await page.reload();
    await page.waitForFunction(() => globalThis.storeReady === true);
    const second = await page.evaluate(
      (value) => store.ensureDevice(value),
      scope,
    );
    assert.equal(second.created, false);
    assert.equal(second.deviceId, first.deviceId);
    assert.deepEqual(second.publicKey, first.publicKey);
    assert.deepEqual(second.recoveryPublicKey, first.recoveryPublicKey);

    const challenge = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x5a));
    const signed = await page.evaluate(
      async ({ value, accountHandle, deviceId, challengeValue }) =>
        store.signRecoveryChallenge(
          value,
          { accountHandle, deviceId, challenge: challengeValue },
          {},
        ),
      {
        value: scope,
        accountHandle: aliceHandle,
        deviceId: first.deviceId,
        challengeValue: challenge,
      },
    );
    e2ee.validateEcdsaSignature(signed.signature);
    const signature = e2ee.decodeBase64Url(signed.signature, 64);
    assert.equal(signature.length, 64);

    // Verify the browser's raw P-256 ECDSA-SHA-256 signature in Node with the
    // public recovery key and the shared canonical preimage.
    const verifier = await crypto.subtle.importKey(
      "jwk",
      {
        kty: "EC",
        crv: "P-256",
        x: first.recoveryPublicKey.x,
        y: first.recoveryPublicKey.y,
      },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    const verified = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      verifier,
      signature,
      e2ee.encodeDeviceRecoveryPreimage({
        account_handle: aliceHandle,
        device_id: first.deviceId,
        challenge,
      }),
    );
    assert.equal(verified, true);

    // A wrong device or account cannot sign for another identity.
    await assert.rejects(
      page.evaluate(
        async ({ value, accountHandle, deviceId, challengeValue }) =>
          store.signRecoveryChallenge(
            value,
            { accountHandle, deviceId, challenge: challengeValue },
            {},
          ),
        {
          value: scope,
          accountHandle: bobHandle,
          deviceId: first.deviceId,
          challengeValue: challenge,
        },
      ),
      /invalid_account_handle/u,
    );
  } finally {
    await context.close();
  }
});

test("keeps account scopes separate across Alice, Bob, and Alice again", async () => {
  const context = await browser.newContext();
  try {
    const page = await newPage(context);
    const aliceScope = scopeFor(aliceHandle);
    const bobScope = scopeFor(bobHandle);
    const alice = await page.evaluate(
      (value) => store.ensureDevice(value),
      aliceScope,
    );
    const bob = await page.evaluate(
      (value) => store.ensureDevice(value),
      bobScope,
    );
    const aliceAgain = await page.evaluate(
      (value) => store.ensureDevice(value),
      aliceScope,
    );
    assert.notEqual(alice.deviceId, bob.deviceId);
    assert.equal(aliceAgain.deviceId, alice.deviceId);
    assert.equal(aliceAgain.created, false);
    assert.notEqual(
      await page.evaluate((value) => store.scopeKey(value), aliceScope),
      await page.evaluate((value) => store.scopeKey(value), bobScope),
    );

    // Credentials are account-scoped too: Bob never sees Alice's slot.
    const credential = {
      deviceId: alice.deviceId,
      credential: e2ee.encodeBase64Url(new Uint8Array(32).fill(0x41)),
      expiresAt: 1_800_000_000_000,
    };
    await page.evaluate(
      ({ value, record }) => store.writeCredential(value, record),
      { value: aliceScope, record: credential },
    );
    assert.equal(
      await page.evaluate((value) => store.readCredential(value), bobScope),
      null,
    );
    assert.equal(
      (await page.evaluate((value) => store.readCredential(value), aliceScope))
        .credential,
      credential.credential,
    );
  } finally {
    await context.close();
  }
});

test("creates the device key exactly once across concurrent tabs", async () => {
  const context = await browser.newContext();
  try {
    const first = await newPage(context);
    const second = await newPage(context);
    const scope = scopeFor(aliceHandle);
    const [left, right] = await Promise.all([
      first.evaluate((value) => store.ensureDevice(value), scope),
      second.evaluate((value) => store.ensureDevice(value), scope),
    ]);
    assert.equal(left.deviceId, right.deviceId);
    assert.equal(left.created !== right.created, true);
    assert.equal(left.created || right.created, true);

    const count = await first.evaluate(async (value) => {
      const database = await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-e2ee", 1);
        request.onsuccess = () => done(request.result);
        request.onerror = () => fail(request.error);
      });
      const transaction = database.transaction("keys", "readonly");
      const keyStore = transaction.objectStore("keys");
      const record = await new Promise((done, fail) => {
        const request = keyStore.get(store.scopeKey(value));
        request.onsuccess = () => done(request.result);
        request.onerror = () => fail(request.error);
      });
      const countRequest = keyStore.count();
      const result = await new Promise((done, fail) => {
        countRequest.onsuccess = () => done(countRequest.result);
        countRequest.onerror = () => fail(countRequest.error);
      });
      database.close();
      return { record: record !== undefined, count: result };
    }, scope);
    assert.equal(count.record, true);
    assert.equal(count.count, 1);
  } finally {
    await context.close();
  }
});

test("fences device creation and registration continuations by account generation", async () => {
  const context = await browser.newContext();
  try {
    const page = await newPage(context);
    const scope = scopeFor(aliceHandle);
    const fenced = await page.evaluate(async (value) => {
      const code = "stale_account";
      const fence = async () => {
        const error = new Error(code);
        error.code = code;
        throw error;
      };
      try {
        await store.ensureDevice(value, { fence });
        return { threw: false };
      } catch (error) {
        return { threw: true, code: error.code };
      }
    }, scope);
    assert.equal(fenced.threw, true);
    assert.equal(fenced.code, "stale_account");
    assert.equal(
      await page.evaluate((value) => store.readDevice(value), scope),
      null,
    );

    // A registration continuation cannot adopt a credential after a switch.
    const credential = {
      deviceId: "A".repeat(43),
      credential: e2ee.encodeBase64Url(new Uint8Array(32).fill(0x42)),
      expiresAt: 1_800_000_000_000,
    };
    const fencedWrite = await page.evaluate(
      async ({ value, record }) => {
        const code = "stale_account";
        const fence = async () => {
          const error = new Error(code);
          error.code = code;
          throw error;
        };
        try {
          await store.writeCredential(value, record, { fence });
          return { threw: false };
        } catch (error) {
          return { threw: true, code: error.code };
        }
      },
      { value: scope, record: credential },
    );
    assert.equal(fencedWrite.threw, true);
    assert.equal(fencedWrite.code, "stale_account");
    assert.equal(
      await page.evaluate((value) => store.readCredential(value), scope),
      null,
    );
  } finally {
    await context.close();
  }
});

test("treats a recreated keypair as a new pending device and drops the old credential", async () => {
  const context = await browser.newContext();
  try {
    const page = await newPage(context);
    const scope = scopeFor(aliceHandle);
    const original = await page.evaluate(
      (value) => store.ensureDevice(value),
      scope,
    );
    const credential = {
      deviceId: original.deviceId,
      credential: e2ee.encodeBase64Url(new Uint8Array(32).fill(0x44)),
      expiresAt: 1_800_000_000_000,
    };
    await page.evaluate(
      ({ value, record }) => store.writeCredential(value, record),
      { value: scope, record: credential },
    );
    await page.evaluate(
      ({ value, secret }) => store.writeRegistrationRecovery(value, { secret }),
      {
        value: scope,
        secret: e2ee.encodeBase64Url(new Uint8Array(32).fill(0x45)),
      },
    );

    // Delete only the key record, as a partial storage clear would.
    await page.evaluate(async (value) => {
      const database = await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-e2ee", 1);
        request.onsuccess = () => done(request.result);
        request.onerror = () => fail(request.error);
      });
      await new Promise((done, fail) => {
        const transaction = database.transaction("keys", "readwrite");
        transaction.objectStore("keys").delete(store.scopeKey(value));
        transaction.addEventListener("complete", done, { once: true });
        transaction.addEventListener("abort", () => fail(transaction.error), {
          once: true,
        });
      });
      database.close();
    }, scope);

    const replacement = await page.evaluate(
      (value) => store.ensureDevice(value),
      scope,
    );
    assert.equal(replacement.created, true);
    assert.notEqual(replacement.deviceId, original.deviceId);
    assert.equal(
      await page.evaluate((value) => store.readCredential(value), scope),
      null,
    );
    assert.equal(
      await page.evaluate(
        (value) => store.readRegistrationRecovery(value),
        scope,
      ),
      null,
    );
  } finally {
    await context.close();
  }
});

test("starts a new pending device in a new browser profile", async () => {
  const first = await browser.newContext();
  const second = await browser.newContext();
  try {
    const scope = scopeFor(aliceHandle);
    const page = await newPage(first);
    const original = await page.evaluate(
      (value) => store.ensureDevice(value),
      scope,
    );
    const credential = {
      deviceId: original.deviceId,
      credential: e2ee.encodeBase64Url(new Uint8Array(32).fill(0x43)),
      expiresAt: 1_800_000_000_000,
    };
    await page.evaluate(
      ({ value, record }) => store.writeCredential(value, record),
      { value: scope, record: credential },
    );

    const other = await newPage(second);
    const replacement = await other.evaluate(
      (value) => store.ensureDevice(value),
      scope,
    );
    assert.equal(replacement.created, true);
    assert.notEqual(replacement.deviceId, original.deviceId);
    assert.equal(
      await other.evaluate((value) => store.readCredential(value), scope),
      null,
    );
  } finally {
    await first.close();
    await second.close();
  }
});

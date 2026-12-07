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
      import {
        createDeviceKeyStore,
        planCredentialMaintenance,
      } from "/device-keys.js";
      globalThis.testFence = async () => {};
      globalThis.store = createDeviceKeyStore({
        profileId: "profile-a",
        fence: globalThis.testFence,
      });
      globalThis.unboundStore = createDeviceKeyStore({
        profileId: "unbound",
      });
      globalThis.noLockStore = createDeviceKeyStore({
        profileId: "no-lock",
        locks: null,
        fence: globalThis.testFence,
      });
      globalThis.perCallStore = createDeviceKeyStore({
        profileId: "per-call",
        fence: null,
      });
      globalThis.planCredentialMaintenance = planCredentialMaintenance;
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

test("serializes an account switch with an in-flight device mutation on the shared auth lock", async () => {
  const context = await browser.newContext();
  try {
    const pageA = await newPage(context);
    const pageB = await newPage(context);
    const scope = scopeFor(aliceHandle);
    await pageA.evaluate((value) => {
      localStorage.removeItem("device-op-started");
      localStorage.removeItem("device-op-finished");
      localStorage.removeItem("switch-acquired");
      globalThis.releaseDeviceGate = null;
      let waited = false;
      globalThis.pendingDevice = store.ensureDevice(value, {
        fence: async () => {
          localStorage.setItem("device-op-started", "1");
          if (waited) {
            localStorage.setItem("device-op-finished", "1");
            return;
          }
          waited = true;
          await new Promise((done) => {
            globalThis.releaseDeviceGate = done;
          });
        },
      });
    }, scope);
    await pageB.waitForFunction(
      () => localStorage.getItem("device-op-started") === "1",
    );
    const switchRequest = pageB.evaluate(
      () =>
        new Promise((done) => {
          navigator.locks.request(
            "tanikun-auth-v1",
            { mode: "exclusive" },
            () => {
              localStorage.setItem(
                "switch-acquired",
                localStorage.getItem("device-op-finished") ?? "0",
              );
              done("acquired");
            },
          );
        }),
    );
    await new Promise((done) => setTimeout(done, 100));
    assert.equal(
      await pageB.evaluate(() => localStorage.getItem("switch-acquired")),
      null,
    );
    const device = await pageA.evaluate(async () => {
      globalThis.releaseDeviceGate();
      const result = await globalThis.pendingDevice;
      localStorage.setItem("device-op-finished", "1");
      return result;
    });
    assert.equal(device.created, true);
    await switchRequest;
    assert.equal(
      await pageB.evaluate(() => localStorage.getItem("switch-acquired")),
      "1",
    );
  } finally {
    await context.close();
  }
});

test("creates one bootstrap proof across tabs and retains it through installation", async () => {
  const context = await browser.newContext();
  try {
    const pageA = await newPage(context);
    const pageB = await newPage(context);
    const scope = scopeFor(aliceHandle);
    const [left, right] = await Promise.all([
      pageA.evaluate((value) => store.prepareRegistration(value), scope),
      pageB.evaluate((value) => store.prepareRegistration(value), scope),
    ]);
    assert.equal(left.deviceId, right.deviceId);
    assert.equal(left.registrationRecovery, right.registrationRecovery);
    assert.equal(
      (
        await pageA.evaluate(
          (value) => store.readRegistrationRecovery(value),
          scope,
        )
      ).secret,
      left.registrationRecovery,
    );
    const credential = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x52));
    const expiresAt = 1_800_000_000_000;
    const installed = await pageA.evaluate(
      ({ value, deviceId, credentialValue, expiry }) =>
        store.completeRegistration(value, {
          deviceId,
          credential: credentialValue,
          expiresAt: expiry,
          credentialRevision: 0,
        }),
      {
        value: scope,
        deviceId: left.deviceId,
        credentialValue: credential,
        expiry: expiresAt,
      },
    );
    assert.equal(installed.expiresAt, expiresAt);
    // The proof is retained through durable installation.
    assert.equal(
      (
        await pageA.evaluate(
          (value) => store.readRegistrationRecovery(value),
          scope,
        )
      ).secret,
      left.registrationRecovery,
    );
    const acknowledgement = await pageA.evaluate(
      (value) => store.registrationAcknowledgement(value),
      scope,
    );
    assert.equal(acknowledgement.device_id, left.deviceId);
    assert.deepEqual(Object.keys(acknowledgement).toSorted(), [
      "device_id",
      "public_key",
      "recovery_public_key",
    ]);
    await pageA.evaluate(
      ({ value, deviceId }) =>
        store.acknowledgeRegistration(value, { deviceId }),
      { value: scope, deviceId: left.deviceId },
    );
    assert.equal(
      await pageA.evaluate(
        (value) => store.readRegistrationRecovery(value),
        scope,
      ),
      null,
    );

    // A completion for a different key is refused.
    await assert.rejects(
      pageA.evaluate(
        ({ value, credentialValue, expiry }) =>
          store.completeRegistration(value, {
            deviceId: "A".repeat(43),
            credential: credentialValue,
            expiresAt: expiry,
            credentialRevision: 0,
          }),
        { value: scope, credentialValue: credential, expiry: expiresAt },
      ),
      /device_changed/u,
    );
  } finally {
    await context.close();
  }
});

test("installs the confirmed credential lifetime and restarts from durable slots", async () => {
  const context = await browser.newContext();
  try {
    const page = await newPage(context);
    const scope = scopeFor(aliceHandle);
    const device = await page.evaluate(
      (value) => store.ensureDevice(value),
      scope,
    );
    const sessionA = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x61));
    const sessionB = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x62));
    const credential1 = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x63));
    const credential2 = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x64));
    const credential3 = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x65));
    const credential4 = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x66));
    const rotation1 = e2ee.encodeBase64Url(new Uint8Array(16).fill(0x67));
    const rotation2 = e2ee.encodeBase64Url(new Uint8Array(16).fill(0x68));
    await page.evaluate(
      ({ value, deviceId, credential, expiry }) =>
        store.writeCredential(value, {
          deviceId,
          credential,
          expiresAt: expiry,
        }),
      {
        value: scope,
        deviceId: device.deviceId,
        credential: credential1,
        expiry: 1_800_000_000_000,
      },
    );

    const staged = await page.evaluate(
      ({
        value,
        rotationId: rotation,
        credential,
        expiry,
        sessionDigest: session,
      }) =>
        store.stageRenewalCandidate(value, {
          rotationId: rotation,
          credential,
          expiresAt: expiry,
          sessionDigest: session,
        }),
      {
        value: scope,
        rotationId: rotation1,
        credential: credential2,
        expiry: 1_700_000_600_000,
        sessionDigest: sessionA,
      },
    );
    assert.equal(staged.predecessor, credential1);

    // A still-current predecessor may complete the pending mutation.
    const complete = await page.evaluate(
      ({ value, sessionDigest: session }) =>
        store.resolveCredentialMaintenance(value, {
          now: 1_700_000_000_000,
          sessionDigest: session,
        }),
      { value: scope, sessionDigest: sessionA },
    );
    assert.equal(complete.action, "complete_pending");
    assert.equal(complete.renewalSlot.rotationId, rotation1);

    // A re-sign-in changes the session digest and drops the slot.
    const switched = await page.evaluate(
      ({ value, sessionDigest: session }) =>
        store.resolveCredentialMaintenance(value, {
          now: 1_700_000_100_000,
          sessionDigest: session,
        }),
      { value: scope, sessionDigest: sessionB },
    );
    assert.equal(switched.action, "restart_renewal");
    assert.equal(switched.discard, "renewal");
    assert.equal(
      await page.evaluate((value) => store.readRenewalCandidate(value), scope),
      null,
    );

    // The pure decision exposes the installed read-back branch.
    const installedReadBack = await page.evaluate(() =>
      globalThis.planCredentialMaintenance({
        now: 10,
        sessionDigest: "S",
        current: {
          credential: "C2",
          expiresAt: 100,
          graceCredential: "C1",
          graceExpiresAt: 20,
        },
        renewalSlot: {
          rotationId: "R",
          credential: "C2",
          expiresAt: 30,
          sessionDigest: "S",
          predecessor: "C1",
        },
        recoverySlot: null,
      }),
    );
    assert.equal(installedReadBack.action, "installed_read_back");

    // Confirm installs the one-year lifetime, not the staging deadline.
    await page.evaluate(
      ({
        value,
        rotationId: rotation,
        credential,
        expiry,
        sessionDigest: session,
      }) =>
        store.stageRenewalCandidate(value, {
          rotationId: rotation,
          credential,
          expiresAt: expiry,
          sessionDigest: session,
        }),
      {
        value: scope,
        rotationId: rotation2,
        credential: credential3,
        expiry: 1_700_000_600_000,
        sessionDigest: sessionA,
      },
    );
    const installed = await page.evaluate(
      ({
        value,
        rotationId: rotation,
        credential,
        credentialExpiresAt,
        graceExpiresAt,
      }) =>
        store.installRenewalCandidate(value, {
          rotationId: rotation,
          credential,
          credentialExpiresAt,
          graceExpiresAt,
        }),
      {
        value: scope,
        rotationId: rotation2,
        credential: credential3,
        credentialExpiresAt: 1_810_000_000_000,
        graceExpiresAt: 1_700_000_600_000,
      },
    );
    assert.equal(installed.expiresAt, 1_810_000_000_000);
    assert.equal(installed.graceCredential, credential1);
    assert.equal(installed.graceExpiresAt, 1_700_000_600_000);
    const readBack = await page.evaluate(
      (value) => store.readCredential(value),
      scope,
    );
    assert.equal(readBack.expiresAt, 1_810_000_000_000);
    assert.equal(
      await page.evaluate((value) => store.readRenewalCandidate(value), scope),
      null,
    );

    // A second tab replacing the slot makes an older confirm fail exactly.
    await page.evaluate(
      ({
        value,
        rotationId: rotation,
        credential,
        expiry,
        sessionDigest: session,
      }) =>
        store.stageRenewalCandidate(value, {
          rotationId: rotation,
          credential,
          expiresAt: expiry,
          sessionDigest: session,
        }),
      {
        value: scope,
        rotationId: rotation1,
        credential: credential2,
        expiry: 1_700_000_900_000,
        sessionDigest: sessionA,
      },
    );
    const secondPage = await newPage(context);
    await secondPage.evaluate(
      ({
        value,
        rotationId: rotation,
        credential,
        expiry,
        sessionDigest: session,
      }) =>
        store.stageRenewalCandidate(value, {
          rotationId: rotation,
          credential,
          expiresAt: expiry,
          sessionDigest: session,
        }),
      {
        value: scope,
        rotationId: rotation2,
        credential: credential4,
        expiry: 1_700_000_900_000,
        sessionDigest: sessionA,
      },
    );
    await assert.rejects(
      page.evaluate(
        ({ value, rotationId: rotation, credential }) =>
          store.installRenewalCandidate(value, {
            rotationId: rotation,
            credential,
            credentialExpiresAt: 1_810_000_000_000,
            graceExpiresAt: 1_700_000_900_000,
          }),
        { value: scope, rotationId: rotation1, credential: credential2 },
      ),
      /candidate_mismatch/u,
    );
    const installedBySecond = await secondPage.evaluate(
      ({ value, rotationId: rotation, credential }) =>
        store.installRenewalCandidate(value, {
          rotationId: rotation,
          credential,
          credentialExpiresAt: 1_810_000_000_000,
          graceExpiresAt: 1_700_000_900_000,
        }),
      { value: scope, rotationId: rotation2, credential: credential4 },
    );
    assert.equal(installedBySecond.credential, credential4);

    // An expired slot with a still-current predecessor restarts renewal and
    // is deleted. A slot that no longer matches either predecessor branch
    // restarts recovery; the pure decision pins that branch.
    await page.evaluate(
      ({
        value,
        rotationId: rotation,
        credential,
        expiry,
        sessionDigest: session,
      }) =>
        store.stageRenewalCandidate(value, {
          rotationId: rotation,
          credential,
          expiresAt: expiry,
          sessionDigest: session,
        }),
      {
        value: scope,
        rotationId: rotation1,
        credential: credential2,
        expiry: 1_700_000_000_000,
        sessionDigest: sessionA,
      },
    );
    const stale = await page.evaluate(
      ({ value, sessionDigest: session }) =>
        store.resolveCredentialMaintenance(value, {
          now: 1_700_001_000_000,
          sessionDigest: session,
        }),
      { value: scope, sessionDigest: sessionA },
    );
    // An expired slot whose predecessor is still current first asks the server
    // for the exact committed read-back; only a failed read-back discards it.
    assert.equal(stale.action, "committed_read_back");
    assert.notEqual(
      await page.evaluate((value) => store.readRenewalCandidate(value), scope),
      null,
    );
    await page.evaluate((value) => store.clearRenewalCandidate(value), scope);
    assert.equal(
      await page.evaluate((value) => store.readRenewalCandidate(value), scope),
      null,
    );
    const orphaned = await page.evaluate(() =>
      globalThis.planCredentialMaintenance({
        now: 10,
        sessionDigest: "S",
        current: {
          credential: "OTHER",
          expiresAt: 100,
        },
        renewalSlot: {
          rotationId: "R",
          credential: "C2",
          expiresAt: 20,
          sessionDigest: "S",
          predecessor: "C1",
        },
        recoverySlot: null,
      }),
    );
    assert.equal(orphaned.action, "restart_recovery");

    // Recovery candidates are durable, restartable, and installed atomically.
    await page.evaluate(
      ({ value, recoveryId, credential, expiry, sessionDigest: session }) =>
        store.stageRecoveryCandidate(value, {
          recoveryId,
          credential,
          expiresAt: expiry,
          sessionDigest: session,
        }),
      {
        value: scope,
        recoveryId: e2ee.encodeBase64Url(new Uint8Array(16).fill(0x69)),
        credential: credential2,
        expiry: 1_700_001_600_000,
        sessionDigest: sessionA,
      },
    );
    const recoveryPlan = await page.evaluate(
      ({ value, sessionDigest: session }) =>
        store.resolveCredentialMaintenance(value, {
          now: 1_700_001_000_000,
          sessionDigest: session,
        }),
      { value: scope, sessionDigest: sessionA },
    );
    assert.equal(recoveryPlan.action, "recovery_confirm");
    const recoverySwitched = await page.evaluate(
      ({ value, sessionDigest: session }) =>
        store.resolveCredentialMaintenance(value, {
          now: 1_700_001_000_000,
          sessionDigest: session,
        }),
      { value: scope, sessionDigest: sessionB },
    );
    assert.equal(recoverySwitched.action, "restart_recovery");
    assert.equal(
      await page.evaluate((value) => store.readRecoveryCandidate(value), scope),
      null,
    );

    await page.evaluate(
      ({ value, recoveryId, credential, expiry, sessionDigest: session }) =>
        store.stageRecoveryCandidate(value, {
          recoveryId,
          credential,
          expiresAt: expiry,
          sessionDigest: session,
        }),
      {
        value: scope,
        recoveryId: e2ee.encodeBase64Url(new Uint8Array(16).fill(0x6a)),
        credential: credential2,
        expiry: 1_700_001_600_000,
        sessionDigest: sessionA,
      },
    );
    const recoveryInstall = await page.evaluate(
      ({ value, recoveryId, credential }) =>
        store.installRecoveryCandidate(value, {
          recoveryId,
          credential,
          credentialExpiresAt: 1_820_000_000_000,
          graceExpiresAt: 1_700_001_600_000,
        }),
      {
        value: scope,
        recoveryId: e2ee.encodeBase64Url(new Uint8Array(16).fill(0x6a)),
        credential: credential2,
      },
    );
    assert.equal(recoveryInstall.expiresAt, 1_820_000_000_000);
    assert.equal(
      await page.evaluate((value) => store.readRecoveryCandidate(value), scope),
      null,
    );
    await assert.rejects(
      page.evaluate(
        ({ value, recoveryId, credential }) =>
          store.installRecoveryCandidate(value, {
            recoveryId,
            credential,
            credentialExpiresAt: 1_820_000_000_000,
            graceExpiresAt: 1_700_001_600_000,
          }),
        {
          value: scope,
          recoveryId: e2ee.encodeBase64Url(new Uint8Array(16).fill(0x6a)),
          credential: credential2,
        },
      ),
      /candidate_mismatch/u,
    );
  } finally {
    await context.close();
  }
});

test("requires a bound generation for every session continuation", async () => {
  const context = await browser.newContext();
  try {
    const page = await newPage(context);
    const scope = scopeFor(aliceHandle);
    await assert.rejects(
      page.evaluate((value) => unboundStore.ensureDevice(value), scope),
      /generation_required/u,
    );
    await page.evaluate((value) => store.ensureDevice(value), scope);
    await assert.rejects(
      page.evaluate(
        ({ value, deviceId }) =>
          unboundStore.acknowledgeRegistration(value, { deviceId }),
        {
          value: scope,
          deviceId: (
            await page.evaluate((value) => store.readDevice(value), scope)
          ).deviceId,
        },
      ),
      /generation_required/u,
    );
  } finally {
    await context.close();
  }
});

test("keeps the Phase 5 planner database at version 1 with unchanged bytes", async () => {
  const context = await browser.newContext();
  try {
    const page = await newPage(context);
    const scope = scopeFor(aliceHandle);
    const plannerKey = `account:${aliceHandle}:planner`;
    const beforeState = await page.evaluate(async (key) => {
      const database = await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-planner", 1);
        request.onupgradeneeded = () => {
          if (!request.result.objectStoreNames.contains("documents"))
            request.result.createObjectStore("documents");
        };
        request.onsuccess = () => done(request.result);
        request.onerror = () => fail(request.error);
      });
      await new Promise((done, fail) => {
        const transaction = database.transaction("documents", "readwrite");
        transaction.objectStore("documents").put(
          {
            storageVersion: 2,
            bytes: new Uint8Array([1, 2, 3, 4]),
          },
          key,
        );
        transaction.addEventListener("complete", done, { once: true });
        transaction.addEventListener("abort", () => fail(transaction.error), {
          once: true,
        });
      });
      database.close();
      return { version: 1, key };
    }, plannerKey);
    await page.evaluate((value) => store.ensureDevice(value), scope);
    const afterState = await page.evaluate(async (key) => {
      const database = await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-planner");
        request.onsuccess = () => done(request.result);
        request.onerror = () => fail(request.error);
      });
      const transaction = database.transaction("documents", "readonly");
      const record = await new Promise((done, fail) => {
        const request = transaction.objectStore("documents").get(key);
        request.onsuccess = () => done(request.result);
        request.onerror = () => fail(request.error);
      });
      const version = database.version;
      database.close();
      return {
        version,
        bytes: Array.from(record.bytes),
        storageVersion: record.storageVersion,
        names: (await indexedDB.databases()).map((entry) => entry.name),
      };
    }, plannerKey);
    assert.equal(afterState.version, beforeState.version);
    assert.deepEqual(afterState.bytes, [1, 2, 3, 4]);
    assert.equal(afterState.storageVersion, 2);
    assert.ok(afterState.names.includes("tanikun-planner"));
    assert.ok(afterState.names.includes("tanikun-e2ee"));
  } finally {
    await context.close();
  }
});

test("resolves a committed renewal read-back after both restart deadlines", async () => {
  const context = await browser.newContext();
  try {
    const page = await newPage(context);
    const scope = scopeFor(aliceHandle);
    const device = await page.evaluate(
      (value) => store.ensureDevice(value),
      scope,
    );
    const sessionDigest = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x71));
    const predecessor = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x72));
    const candidate = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x73));
    const rotationId = e2ee.encodeBase64Url(new Uint8Array(16).fill(0x74));
    await page.evaluate(
      ({ value, deviceId, credential, expiry }) =>
        store.writeCredential(value, {
          deviceId,
          credential,
          expiresAt: expiry,
        }),
      {
        value: scope,
        deviceId: device.deviceId,
        credential: predecessor,
        expiry: 1_800_000_000_000,
      },
    );
    await page.evaluate(
      ({
        value,
        rotationId: rotation,
        credential,
        expiry,
        sessionDigest: session,
      }) =>
        store.stageRenewalCandidate(value, {
          rotationId: rotation,
          credential,
          expiresAt: expiry,
          sessionDigest: session,
        }),
      {
        value: scope,
        rotationId,
        credential: candidate,
        expiry: 1_700_000_000_000,
        sessionDigest,
      },
    );
    // Beyond the 600 s staging deadline and the 600 s grace deadline.
    const plan = await page.evaluate(
      ({ value, sessionDigest: session }) =>
        store.resolveCredentialMaintenance(value, {
          now: 1_700_002_000_000,
          sessionDigest: session,
        }),
      { value: scope, sessionDigest },
    );
    assert.equal(plan.action, "committed_read_back");
    // The durable slot survives for the exact committed read-back.
    assert.equal(plan.renewalSlot.rotationId, rotationId);
    assert.notEqual(
      await page.evaluate((value) => store.readRenewalCandidate(value), scope),
      null,
    );
    // A successful server read-back installs the committed candidate with the
    // confirmed lifetime and grace deadline.
    const installed = await page.evaluate(
      ({ value, rotationId: rotation, credential }) =>
        store.installRenewalCandidate(value, {
          rotationId: rotation,
          credential,
          credentialExpiresAt: 1_810_000_000_000,
          graceExpiresAt: 1_700_001_000_000,
          credentialRevision: 2,
        }),
      { value: scope, rotationId, credential: candidate },
    );
    assert.equal(installed.credential, candidate);
    assert.equal(installed.expiresAt, 1_810_000_000_000);
    assert.equal(installed.revision, 2);
    assert.equal(installed.graceCredential, predecessor);
    assert.equal(
      await page.evaluate((value) => store.readRenewalCandidate(value), scope),
      null,
    );
    // The pure decision keeps installed-read-back ahead of the expiry check.
    const reordered = await page.evaluate(() =>
      globalThis.planCredentialMaintenance({
        now: 10,
        sessionDigest: "S",
        current: { credential: "C2", expiresAt: 100 },
        renewalSlot: {
          rotationId: "R",
          credential: "C2",
          expiresAt: 1,
          sessionDigest: "S",
          predecessor: "C1",
        },
        recoverySlot: null,
      }),
    );
    assert.equal(reordered.action, "installed_read_back");
  } finally {
    await context.close();
  }
});

test("serializes the whole renewal continuation under the per-device flow lock", async () => {
  const context = await browser.newContext();
  try {
    const pageA = await newPage(context);
    const pageB = await newPage(context);
    const scope = scopeFor(aliceHandle);
    const device = await pageA.evaluate(
      (value) => store.ensureDevice(value),
      scope,
    );
    const sessionDigest = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x75));
    const credentialA = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x76));
    const credentialB = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x77));
    const rotationA = e2ee.encodeBase64Url(new Uint8Array(16).fill(0x78));
    const rotationB = e2ee.encodeBase64Url(new Uint8Array(16).fill(0x79));
    await pageA.evaluate(
      ({ value, deviceId, credential, expiry }) =>
        store.writeCredential(value, {
          deviceId,
          credential,
          expiresAt: expiry,
        }),
      {
        value: scope,
        deviceId: device.deviceId,
        credential: credentialA,
        expiry: 1_800_000_000_000,
      },
    );
    await pageA.evaluate(
      ({
        value,
        rotationId: rotation,
        credential,
        expiry,
        sessionDigest: session,
      }) => {
        localStorage.removeItem("flow-a-staged");
        localStorage.removeItem("flow-b-staged");
        globalThis.releaseFlow = null;
        globalThis.pendingFlow = store.withDeviceFlow(value, {}, async () => {
          await store.stageRenewalCandidate(value, {
            rotationId: rotation,
            credential,
            expiresAt: expiry,
            sessionDigest: session,
          });
          localStorage.setItem("flow-a-staged", "1");
          await new Promise((done) => {
            globalThis.releaseFlow = done;
          });
          return store.installRenewalCandidate(value, {
            rotationId: rotation,
            credential,
            credentialExpiresAt: 1_810_000_000_000,
            graceExpiresAt: 1_700_000_600_000,
          });
        });
      },
      {
        value: scope,
        rotationId: rotationA,
        credential: credentialB,
        expiry: 1_700_000_600_000,
        sessionDigest,
      },
    );
    await pageB.waitForFunction(
      () => localStorage.getItem("flow-a-staged") === "1",
    );
    const secondFlow = pageB.evaluate(
      ({
        value,
        rotationId: rotation,
        credential,
        expiry,
        sessionDigest: session,
      }) =>
        store.withDeviceFlow(value, {}, async () => {
          await store.stageRenewalCandidate(value, {
            rotationId: rotation,
            credential,
            expiresAt: expiry,
            sessionDigest: session,
          });
          localStorage.setItem("flow-b-staged", "1");
          return store.installRenewalCandidate(value, {
            rotationId: rotation,
            credential,
            credentialExpiresAt: 1_810_000_000_000,
            graceExpiresAt: 1_700_000_600_000,
          });
        }),
      {
        value: scope,
        rotationId: rotationB,
        credential: e2ee.encodeBase64Url(new Uint8Array(32).fill(0x7a)),
        expiry: 1_700_000_600_000,
        sessionDigest,
      },
    );
    await new Promise((done) => setTimeout(done, 100));
    assert.equal(
      await pageB.evaluate(() => localStorage.getItem("flow-b-staged")),
      null,
    );
    const first = await pageA.evaluate(async () => {
      globalThis.releaseFlow();
      const result = await globalThis.pendingFlow;
      localStorage.setItem("flow-a-finished", "1");
      return result;
    });
    assert.equal(first.credential, credentialB);
    const second = await secondFlow;
    assert.equal(
      second.credential,
      e2ee.encodeBase64Url(new Uint8Array(32).fill(0x7a)),
    );
    assert.equal(second.graceCredential, credentialB);
    assert.equal(
      await pageB.evaluate(() => localStorage.getItem("flow-a-finished")),
      "1",
    );
  } finally {
    await context.close();
  }
});

test("orders reordered registration responses by the server credential revision", async () => {
  const context = await browser.newContext();
  try {
    const page = await newPage(context);
    const scope = scopeFor(aliceHandle);
    const prepared = await page.evaluate(
      (value) => store.prepareRegistration(value),
      scope,
    );
    const original = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x7b));
    const replacement = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x7c));
    await page.evaluate(
      ({ value, deviceId, credential, expiry, revision }) =>
        store.completeRegistration(value, {
          deviceId,
          credential,
          expiresAt: expiry,
          credentialRevision: revision,
        }),
      {
        value: scope,
        deviceId: prepared.deviceId,
        credential: replacement,
        expiry: 1_810_000_000_000,
        revision: 1,
      },
    );
    // A late initial response (revision 0) must not overwrite the replacement.
    const late = await page.evaluate(
      ({ value, deviceId, credential, expiry, revision }) =>
        store.completeRegistration(value, {
          deviceId,
          credential,
          expiresAt: expiry,
          credentialRevision: revision,
        }),
      {
        value: scope,
        deviceId: prepared.deviceId,
        credential: original,
        expiry: 1_800_000_000_000,
        revision: 0,
      },
    );
    assert.equal(late.stale, true);
    assert.equal(late.credential, replacement);
    assert.equal(
      (await page.evaluate((value) => store.readCredential(value), scope))
        .credential,
      replacement,
    );
    // An acknowledgement is idempotent and removes the retained local proof.
    await page.evaluate(
      ({ value, deviceId }) =>
        store.acknowledgeRegistration(value, { deviceId }),
      { value: scope, deviceId: prepared.deviceId },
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

test("fails closed without Web Locks while remaining readable", async () => {
  const context = await browser.newContext();
  try {
    const page = await newPage(context);
    const scope = scopeFor(aliceHandle);
    await assert.rejects(
      page.evaluate((value) => noLockStore.ensureDevice(value), scope),
      /locks_unavailable/u,
    );
    await assert.rejects(
      page.evaluate((value) => noLockStore.prepareRegistration(value), scope),
      /locks_unavailable/u,
    );
    await assert.rejects(
      page.evaluate(
        (value) => noLockStore.withDeviceFlow(value, {}, async () => {}),
        scope,
      ),
      /locks_unavailable/u,
    );
    assert.equal(
      await page.evaluate((value) => noLockStore.readDevice(value), scope),
      null,
    );
  } finally {
    await context.close();
  }
});

test("lets the opposite flow acquire first and a delayed second-tab staging proceed", async () => {
  const context = await browser.newContext();
  try {
    const pageA = await newPage(context);
    const pageB = await newPage(context);
    const scope = scopeFor(aliceHandle);
    const device = await pageB.evaluate(
      (value) => store.ensureDevice(value),
      scope,
    );
    const sessionDigest = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x91));
    const initial = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x92));
    const candidateB = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x93));
    const candidateA = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x94));
    await pageB.evaluate(
      ({ value, deviceId, credential, expiry }) =>
        store.writeCredential(value, {
          deviceId,
          credential,
          expiresAt: expiry,
        }),
      {
        value: scope,
        deviceId: device.deviceId,
        credential: initial,
        expiry: 1_800_000_000_000,
      },
    );
    await pageB.evaluate(
      ({
        value,
        rotationId: rotation,
        credential,
        expiry,
        sessionDigest: session,
      }) => {
        localStorage.removeItem("flow-b-first-staged");
        localStorage.removeItem("flow-a-second-staged");
        globalThis.releaseOppositeFlow = null;
        globalThis.pendingOppositeFlow = store.withDeviceFlow(
          value,
          {},
          async () => {
            await store.stageRenewalCandidate(value, {
              rotationId: rotation,
              credential,
              expiresAt: expiry,
              sessionDigest: session,
            });
            localStorage.setItem("flow-b-first-staged", "1");
            await new Promise((done) => {
              globalThis.releaseOppositeFlow = done;
            });
            return store.installRenewalCandidate(value, {
              rotationId: rotation,
              credential,
              credentialExpiresAt: 1_810_000_000_000,
              graceExpiresAt: 1_700_000_600_000,
            });
          },
        );
      },
      {
        value: scope,
        rotationId: e2ee.encodeBase64Url(new Uint8Array(16).fill(0x95)),
        credential: candidateB,
        expiry: 1_700_000_600_000,
        sessionDigest,
      },
    );
    await pageA.waitForFunction(
      () => localStorage.getItem("flow-b-first-staged") === "1",
    );
    const delayedFlow = pageA.evaluate(
      ({
        value,
        rotationId: rotation,
        credential,
        expiry,
        sessionDigest: session,
      }) =>
        store.withDeviceFlow(value, {}, async () => {
          await store.stageRenewalCandidate(value, {
            rotationId: rotation,
            credential,
            expiresAt: expiry,
            sessionDigest: session,
          });
          localStorage.setItem("flow-a-second-staged", "1");
          return store.installRenewalCandidate(value, {
            rotationId: rotation,
            credential,
            credentialExpiresAt: 1_810_000_000_000,
            graceExpiresAt: 1_700_000_600_000,
          });
        }),
      {
        value: scope,
        rotationId: e2ee.encodeBase64Url(new Uint8Array(16).fill(0x96)),
        credential: candidateA,
        expiry: 1_700_000_600_000,
        sessionDigest,
      },
    );
    await new Promise((done) => setTimeout(done, 100));
    assert.equal(
      await pageA.evaluate(() => localStorage.getItem("flow-a-second-staged")),
      null,
    );
    const firstWinner = await pageB.evaluate(async () => {
      globalThis.releaseOppositeFlow();
      return globalThis.pendingOppositeFlow;
    });
    assert.equal(firstWinner.credential, candidateB);
    const delayedWinner = await delayedFlow;
    assert.equal(delayedWinner.credential, candidateA);
    assert.equal(delayedWinner.graceCredential, candidateB);
    assert.equal(
      await pageA.evaluate(() => localStorage.getItem("flow-a-second-staged")),
      "1",
    );
  } finally {
    await context.close();
  }
});

test("drives the shipped registration flow through an injected transport", async () => {
  const context = await browser.newContext();
  try {
    const page = await newPage(context);
    const scope = scopeFor(aliceHandle);
    const credential = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x81));
    const result = await page.evaluate(
      async ({ value, credentialValue }) => {
        const calls = [];
        const transport = {
          async register(request) {
            calls.push(request);
            if (request.credential === undefined)
              return {
                device: { credential_expires_at: 1_800_000_000_000 },
                credential: credentialValue,
                credential_revision: 0,
              };
            return { device: { credential_expires_at: 1_800_000_000_000 } };
          },
          async renewOptions() {
            throw new Error("unexpected renewOptions");
          },
          async renewConfirm() {
            throw new Error("unexpected renewConfirm");
          },
          async recoveryOptions() {
            throw new Error("unexpected recoveryOptions");
          },
          async recoveryVerify() {
            throw new Error("unexpected recoveryVerify");
          },
          async recoveryConfirm() {
            throw new Error("unexpected recoveryConfirm");
          },
        };
        const flow = await store.registerDeviceFlow(value, {
          transport,
          sessionToken: "C".repeat(43),
        });
        return { flow, calls };
      },
      { value: scope, credentialValue: credential },
    );
    assert.equal(result.flow.status, "installed");
    assert.equal(result.flow.credential, credential);
    assert.equal(result.flow.revision, 0);
    assert.equal(result.flow.acknowledged, true);
    assert.equal(result.calls.length, 2);
    assert.equal(result.calls[0].credential, undefined);
    assert.equal(result.calls[1].credential, credential);
    assert.equal(result.calls[1].registrationRecovery, undefined);
    assert.equal(
      (await page.evaluate((value) => store.readCredential(value), scope))
        .credential,
      credential,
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

test("drives the shipped renewal and recovery flows through an injected transport", async () => {
  const context = await browser.newContext();
  try {
    const page = await newPage(context);
    const scope = scopeFor(aliceHandle);
    const current = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x82));
    const renewed = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x83));
    const recovered = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x84));
    const rotationId = e2ee.encodeBase64Url(new Uint8Array(16).fill(0x85));
    const recoveryId = e2ee.encodeBase64Url(new Uint8Array(16).fill(0x86));
    const challenge = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x87));
    const prepared = await page.evaluate(
      (value) => store.prepareRegistration(value),
      scope,
    );
    await page.evaluate(
      ({ value, deviceId, credential, expiry }) =>
        store.completeRegistration(value, {
          deviceId,
          credential,
          expiresAt: expiry,
          credentialRevision: 0,
        }),
      {
        value: scope,
        deviceId: prepared.deviceId,
        credential: current,
        expiry: 1_800_000_000_000,
      },
    );
    const renewal = await page.evaluate(
      async ({
        value,
        credentialValue,
        renewedValue,
        rotationValue,
        sessionTokenValue,
      }) => {
        let optionsCalls = 0;
        let confirmCalls = 0;
        const transport = {
          async register() {
            throw new Error("unexpected register");
          },
          async renewOptions({ credential }) {
            optionsCalls += 1;
            if (credential !== credentialValue)
              throw new Error("unexpected renewal credential");
            return {
              rotation_id: rotationValue,
              credential: renewedValue,
              expires_at: Date.now() + 600_000,
            };
          },
          async renewConfirm({ credential, rotationId: rotation, candidate }) {
            confirmCalls += 1;
            if (
              credential !== credentialValue ||
              rotation !== rotationValue ||
              candidate !== renewedValue
            )
              throw new Error("unexpected renewal confirm");
            return {
              device: { credential_expires_at: 1_810_000_000_000 },
              grace_expires_at: 1_700_000_600_000,
              credential_revision: 1,
            };
          },
          async recoveryOptions() {
            throw new Error("unexpected recoveryOptions");
          },
          async recoveryVerify() {
            throw new Error("unexpected recoveryVerify");
          },
          async recoveryConfirm() {
            throw new Error("unexpected recoveryConfirm");
          },
        };
        const flow = await store.renewDeviceFlow(value, {
          transport,
          sessionToken: sessionTokenValue,
        });
        return { flow, optionsCalls, confirmCalls };
      },
      {
        value: scope,
        credentialValue: current,
        renewedValue: renewed,
        rotationValue: rotationId,
        sessionTokenValue: e2ee.encodeBase64Url(new Uint8Array(32).fill(0x44)),
      },
    );
    assert.equal(renewal.flow.status, "installed");
    assert.equal(renewal.flow.credential, renewed);
    assert.equal(renewal.flow.expiresAt, 1_810_000_000_000);
    assert.equal(renewal.flow.revision, 1);
    assert.equal(renewal.optionsCalls, 1);
    assert.equal(renewal.confirmCalls, 1);
    assert.equal(
      (await page.evaluate((value) => store.readCredential(value), scope))
        .credential,
      renewed,
    );

    const recovery = await page.evaluate(
      async ({
        value,
        challengeValue,
        recoveryValue,
        recoveryIdValue,
        sessionTokenValue,
      }) => {
        let verifiedSignature = null;
        const transport = {
          async register() {
            throw new Error("unexpected register");
          },
          async renewOptions() {
            throw new Error("unexpected renewOptions");
          },
          async renewConfirm() {
            throw new Error("unexpected renewConfirm");
          },
          async recoveryOptions() {
            return {
              challenge_id: "AAAAAAAAAAAAAAAAAAAAAA",
              challenge: challengeValue,
              expires_at: Date.now() + 300_000,
            };
          },
          async recoveryVerify({ challengeId, signature }) {
            if (challengeId !== "AAAAAAAAAAAAAAAAAAAAAA")
              throw new Error("unexpected challenge id");
            verifiedSignature = signature;
            return {
              recovery_id: recoveryIdValue,
              credential: recoveryValue,
              expires_at: Date.now() + 600_000,
            };
          },
          async recoveryConfirm({ recoveryId: serverRecoveryId, credential }) {
            if (
              serverRecoveryId !== recoveryIdValue ||
              credential !== recoveryValue
            )
              throw new Error("unexpected recovery confirm");
            return {
              device: { credential_expires_at: 1_820_000_000_000 },
              grace_expires_at: 1_810_000_600_000,
              credential_revision: 2,
            };
          },
        };
        const flow = await store.recoverDeviceFlow(value, {
          transport,
          sessionToken: sessionTokenValue,
        });
        return { flow, verifiedSignature };
      },
      {
        value: scope,
        challengeValue: challenge,
        recoveryValue: recovered,
        recoveryIdValue: recoveryId,
        sessionTokenValue: e2ee.encodeBase64Url(new Uint8Array(32).fill(0x45)),
      },
    );
    assert.equal(recovery.flow.status, "installed");
    assert.equal(recovery.flow.credential, recovered);
    assert.equal(recovery.flow.revision, 2);
    assert.match(recovery.verifiedSignature, /^[A-Za-z0-9_-]{86}$/u);
    assert.equal(
      (await page.evaluate((value) => store.readCredential(value), scope))
        .credential,
      recovered,
    );
    assert.equal(
      await page.evaluate((value) => store.readRecoveryCandidate(value), scope),
      null,
    );
  } finally {
    await context.close();
  }
});

test("restarts a dropped committed confirm through the shipped flow after both deadlines", async () => {
  const context = await browser.newContext();
  try {
    const page = await newPage(context);
    const scope = scopeFor(aliceHandle);
    const current = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x88));
    const candidate = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x89));
    const rotationId = e2ee.encodeBase64Url(new Uint8Array(16).fill(0x8a));
    const sessionToken = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x8b));
    const prepared = await page.evaluate(
      (value) => store.prepareRegistration(value),
      scope,
    );
    await page.evaluate(
      ({ value, deviceId, credential, expiry }) =>
        store.completeRegistration(value, {
          deviceId,
          credential,
          expiresAt: expiry,
          credentialRevision: 0,
        }),
      {
        value: scope,
        deviceId: prepared.deviceId,
        credential: current,
        expiry: 1_800_000_000_000,
      },
    );
    const first = await page.evaluate(
      async ({ value, candidateValue, rotationValue, session }) => {
        globalThis.renewalPhase = 1;
        globalThis.renewalHeaders = [];
        globalThis.renewOptionsCalls = 0;
        const transport = {
          async register() {},
          async renewOptions() {
            globalThis.renewOptionsCalls += 1;
            return {
              // Already past the staging deadline; the grace deadline below is
              // also past. The restart must resolve the server commit first.
              rotation_id: rotationValue,
              credential: candidateValue,
              expires_at: Date.now() - 60_000,
            };
          },
          async renewConfirm({ credential }) {
            globalThis.renewalHeaders.push(credential);
            if (globalThis.renewalPhase === 1)
              throw Object.assign(new Error("dropped"), {
                status: 0,
                code: "network",
              });
            if (credential !== candidateValue)
              throw Object.assign(new Error("stale"), {
                status: 409,
                code: "credential_rotation_stale",
              });
            return {
              device: { credential_expires_at: 1_810_000_000_000 },
              grace_expires_at: 1_700_000_000_000,
              credential_revision: 1,
            };
          },
          async recoveryOptions() {},
          async recoveryVerify() {},
          async recoveryConfirm() {},
        };
        const flow = await store.renewDeviceFlow(value, {
          transport,
          sessionToken: session,
        });
        return { flow, optionsCalls: globalThis.renewOptionsCalls };
      },
      {
        value: scope,
        candidateValue: candidate,
        rotationValue: rotationId,
        session: sessionToken,
      },
    );
    assert.equal(first.flow.status, "pending");
    assert.equal(first.optionsCalls, 1);
    assert.notEqual(
      await page.evaluate((value) => store.readRenewalCandidate(value), scope),
      null,
    );
    // Reload the page (a fresh store over the persisted IndexedDB) and restart
    // through the shipped maintain entry point after both deadlines. The
    // candidate header must be tried first and the 200 installed.
    await page.reload();
    await page.waitForFunction(() => globalThis.storeReady === true);
    const second = await page.evaluate(
      async ({ value, session }) => {
        globalThis.renewalPhase = 2;
        globalThis.renewOptionsCalls = 0;
        globalThis.renewalHeaders = [];
        const transport = {
          async register() {},
          async renewOptions() {
            globalThis.renewOptionsCalls += 1;
            throw new Error("renewOptions must not restart after a commit");
          },
          async renewConfirm({ credential }) {
            globalThis.renewalHeaders.push(credential);
            return {
              device: { credential_expires_at: 1_810_000_000_000 },
              grace_expires_at: 1_700_000_000_000,
              credential_revision: 1,
            };
          },
          async recoveryOptions() {},
          async recoveryVerify() {},
          async recoveryConfirm() {},
        };
        const flow = await store.maintainDeviceFlow(value, {
          transport,
          sessionToken: session,
        });
        return { flow, headers: globalThis.renewalHeaders };
      },
      { value: scope, session: sessionToken },
    );
    assert.equal(second.flow.status, "installed");
    assert.equal(second.flow.credential, candidate);
    assert.equal(second.flow.expiresAt, 1_810_000_000_000);
    // The first flow's dropped call also pushed a header; the restart call is
    // the latest one and must use the persisted candidate first.
    assert.equal(second.headers.at(-1), candidate);
    assert.equal(
      (await page.evaluate((value) => store.readCredential(value), scope))
        .credential,
      candidate,
    );
    assert.equal(
      await page.evaluate((value) => store.readRenewalCandidate(value), scope),
      null,
    );
  } finally {
    await context.close();
  }
});

test("serializes concurrent shipped renewal flows with a delayed response", async () => {
  const context = await browser.newContext();
  try {
    const pageA = await newPage(context);
    const pageB = await newPage(context);
    const scope = scopeFor(aliceHandle);
    const current = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x8c));
    const candidateA = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x8d));
    const candidateB = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x8e));
    const rotationA = e2ee.encodeBase64Url(new Uint8Array(16).fill(0x8f));
    const rotationB = e2ee.encodeBase64Url(new Uint8Array(16).fill(0x90));
    const sessionToken = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x91));
    const prepared = await pageA.evaluate(
      (value) => store.prepareRegistration(value),
      scope,
    );
    await pageA.evaluate(
      ({ value, deviceId, credential, expiry }) =>
        store.completeRegistration(value, {
          deviceId,
          credential,
          expiresAt: expiry,
          credentialRevision: 0,
        }),
      {
        value: scope,
        deviceId: prepared.deviceId,
        credential: current,
        expiry: 1_800_000_000_000,
      },
    );
    const startA = pageA.evaluate(
      async ({ value, candidateValue, rotationValue, session }) => {
        globalThis.releaseRenewal = null;
        const transport = {
          async register() {},
          async renewOptions() {
            return {
              rotation_id: rotationValue,
              credential: candidateValue,
              expires_at: Date.now() + 600_000,
            };
          },
          async renewConfirm() {
            localStorage.setItem("a-confirm-in-flight", "1");
            await new Promise((done) => {
              globalThis.releaseRenewal = done;
            });
            return {
              device: { credential_expires_at: 1_810_000_000_000 },
              grace_expires_at: 1_700_000_600_000,
              credential_revision: 1,
            };
          },
          async recoveryOptions() {},
          async recoveryVerify() {},
          async recoveryConfirm() {},
        };
        const flow = await store.renewDeviceFlow(value, {
          transport,
          sessionToken: session,
        });
        localStorage.setItem("a-installed", flow.credential);
        return flow;
      },
      {
        value: scope,
        candidateValue: candidateA,
        rotationValue: rotationA,
        session: sessionToken,
      },
    );
    await pageB.waitForFunction(
      () => localStorage.getItem("a-confirm-in-flight") === "1",
    );
    const startB = pageB.evaluate(
      async ({
        value,
        candidateValue,
        rotationValue,
        session,
        expectedCurrent,
      }) => {
        let optionsCredential = null;
        const transport = {
          async register() {},
          async renewOptions({ credential }) {
            optionsCredential = credential;
            return {
              rotation_id: rotationValue,
              credential: candidateValue,
              expires_at: Date.now() + 600_000,
            };
          },
          async renewConfirm() {
            return {
              device: { credential_expires_at: 1_810_000_000_000 },
              grace_expires_at: 1_700_000_600_000,
              credential_revision: 2,
            };
          },
          async recoveryOptions() {},
          async recoveryVerify() {},
          async recoveryConfirm() {},
        };
        const flow = await store.renewDeviceFlow(value, {
          transport,
          sessionToken: session,
        });
        return { flow, optionsCredential, expectedCurrent };
      },
      {
        value: scope,
        candidateValue: candidateB,
        rotationValue: rotationB,
        session: sessionToken,
        expectedCurrent: candidateA,
      },
    );
    await new Promise((done) => setTimeout(done, 100));
    assert.equal(
      await pageB.evaluate(() => localStorage.getItem("a-installed")),
      null,
    );
    await pageA.evaluate(() => globalThis.releaseRenewal());
    const first = await startA;
    assert.equal(first.status, "installed");
    assert.equal(first.credential, candidateA);
    const second = await startB;
    assert.equal(second.flow.status, "installed");
    assert.equal(second.flow.credential, candidateB);
    // The second flow only issued options after the first installation.
    assert.equal(second.optionsCredential, candidateA);
    assert.equal(
      await pageA.evaluate(() => localStorage.getItem("a-installed")),
      candidateA,
    );
    assert.equal(
      (await pageA.evaluate((value) => store.readCredential(value), scope))
        .credential,
      candidateB,
    );
  } finally {
    await context.close();
  }
});

test("never persists the raw Phase 5 CSRF token in IndexedDB", async () => {
  const context = await browser.newContext();
  try {
    const page = await newPage(context);
    const scope = scopeFor(aliceHandle);
    const current = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x92));
    const candidate = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x93));
    const rotationId = e2ee.encodeBase64Url(new Uint8Array(16).fill(0x94));
    const rawToken = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x5a));
    const prepared = await page.evaluate(
      (value) => store.prepareRegistration(value),
      scope,
    );
    await page.evaluate(
      ({ value, deviceId, credential, expiry }) =>
        store.completeRegistration(value, {
          deviceId,
          credential,
          expiresAt: expiry,
          credentialRevision: 0,
        }),
      {
        value: scope,
        deviceId: prepared.deviceId,
        credential: current,
        expiry: 1_800_000_000_000,
      },
    );
    await page.evaluate(
      async ({ value, candidateValue, rotationValue, session }) => {
        const transport = {
          async register() {},
          async renewOptions() {
            return {
              rotation_id: rotationValue,
              credential: candidateValue,
              expires_at: Date.now() + 600_000,
            };
          },
          async renewConfirm() {
            throw Object.assign(new Error("dropped"), {
              status: 0,
              code: "network",
            });
          },
          async recoveryOptions() {},
          async recoveryVerify() {},
          async recoveryConfirm() {},
        };
        const flow = await store.renewDeviceFlow(value, {
          transport,
          sessionToken: session,
        });
        if (flow.status !== "pending") throw new Error("expected pending");
      },
      {
        value: scope,
        candidateValue: candidate,
        rotationValue: rotationId,
        session: rawToken,
      },
    );
    const scan = await page.evaluate(
      async ({ value, token }) => {
        const discriminator = await store.sessionDiscriminator(token);
        const database = await new Promise((done, fail) => {
          const request = indexedDB.open("tanikun-e2ee", 1);
          request.onsuccess = () => done(request.result);
          request.onerror = () => fail(request.error);
        });
        const snapshots = {};
        for (const name of database.objectStoreNames) {
          const transaction = database.transaction(name, "readonly");
          const records = await new Promise((done, fail) => {
            const request = transaction.objectStore(name).getAll();
            request.onsuccess = () => done(request.result);
            request.onerror = () => fail(request.error);
          });
          snapshots[name] = records;
        }
        database.close();
        const slot = await store.readRenewalCandidate(value);
        return {
          discriminator,
          rawPresent: JSON.stringify(snapshots).includes(token),
          slotDigest: slot === null ? null : slot.sessionDigest,
          names: Object.keys(snapshots),
        };
      },
      { value: scope, token: rawToken },
    );
    assert.equal(scan.rawPresent, false);
    assert.notEqual(scan.discriminator, rawToken);
    assert.equal(scan.slotDigest, scan.discriminator);
    assert.ok(scan.names.includes("credentials"));
    assert.ok(scan.names.includes("recoveries"));
  } finally {
    await context.close();
  }
});

test("acknowledges registration with a per-call fence and keeps the proof on a stale generation", async () => {
  const context = await browser.newContext();
  try {
    const page = await newPage(context);
    const scope = scopeFor(aliceHandle);
    const credential = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x96));
    const sessionToken = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x97));
    const fresh = await page.evaluate(
      async ({ value, credentialValue, session }) => {
        let issued = 0;
        const fence = async () => {
          void issued;
        };
        const transport = {
          async register(request) {
            if (request.credential === undefined) {
              issued += 1;
              return {
                device: { credential_expires_at: 1_800_000_000_000 },
                credential: credentialValue,
                credential_revision: 0,
              };
            }
            return { device: { credential_expires_at: 1_800_000_000_000 } };
          },
          async renewOptions() {},
          async renewConfirm() {},
          async recoveryOptions() {},
          async recoveryVerify() {},
          async recoveryConfirm() {},
        };
        const flow = await globalThis.perCallStore.registerDeviceFlow(value, {
          transport,
          sessionToken: session,
          fence,
        });
        return {
          flow,
          issued,
          proof: await globalThis.perCallStore.readRegistrationRecovery(value),
          stored: await globalThis.perCallStore.readCredential(value),
        };
      },
      { value: scope, credentialValue: credential, session: sessionToken },
    );
    assert.equal(fresh.flow.status, "installed");
    assert.equal(fresh.flow.acknowledged, true);
    assert.equal(fresh.issued, 1);
    assert.equal(fresh.proof, null);
    assert.equal(fresh.stored.credential, credential);

    // Already-installed registration takes the idempotent acknowledgement
    // path, and the per-call fence must still guard the proof cleanup.
    const already = await page.evaluate(
      async ({ value, session }) => {
        const fence = async () => {
          void session;
        };
        const transport = {
          async register() {
            return { device: { credential_expires_at: 1_800_000_000_000 } };
          },
          async renewOptions() {},
          async renewConfirm() {},
          async recoveryOptions() {},
          async recoveryVerify() {},
          async recoveryConfirm() {},
        };
        const flow = await globalThis.perCallStore.registerDeviceFlow(value, {
          transport,
          sessionToken: session,
          fence,
        });
        return {
          flow,
          proof: await globalThis.perCallStore.readRegistrationRecovery(value),
        };
      },
      { value: scope, session: sessionToken },
    );
    assert.equal(already.flow.status, "installed");
    assert.equal(already.flow.acknowledged, true);
    assert.equal(already.proof, null);

    // A stale per-call generation must not clear the local bootstrap proof.
    const staleCredential = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x98));
    const stale = await page.evaluate(
      async ({ value, credentialValue, session }) => {
        globalThis.staleFence = false;
        const fence = async () => {
          void value;
          if (globalThis.staleFence)
            throw Object.assign(new Error("stale"), {
              code: "stale_account",
            });
        };
        const transport = {
          async register(request) {
            if (request.credential === undefined)
              return {
                device: { credential_expires_at: 1_800_000_000_000 },
                credential: credentialValue,
                credential_revision: 0,
              };
            globalThis.staleFence = true;
            return { device: { credential_expires_at: 1_800_000_000_000 } };
          },
          async renewOptions() {},
          async renewConfirm() {},
          async recoveryOptions() {},
          async recoveryVerify() {},
          async recoveryConfirm() {},
        };
        try {
          await store.registerDeviceFlow(value, {
            transport,
            sessionToken: session,
            fence,
          });
          return { threw: false, proof: null };
        } catch (error) {
          return {
            threw: true,
            code: error.code,
            proof: await store.readRegistrationRecovery(value),
          };
        }
      },
      { value: scope, credentialValue: staleCredential, session: sessionToken },
    );
    assert.equal(stale.threw, true);
    assert.equal(stale.code, "stale_account");
    assert.notEqual(stale.proof, null);
  } finally {
    await context.close();
  }
});

test("keeps the durable candidate across a throttled committed read-back", async () => {
  const context = await browser.newContext();
  try {
    const page = await newPage(context);
    const scope = scopeFor(aliceHandle);
    const current = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x99));
    const candidate = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x9a));
    const rotationId = e2ee.encodeBase64Url(new Uint8Array(16).fill(0x9b));
    const sessionToken = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x9c));
    const prepared = await page.evaluate(
      (value) => store.prepareRegistration(value),
      scope,
    );
    await page.evaluate(
      ({ value, deviceId, credential, expiry }) =>
        store.completeRegistration(value, {
          deviceId,
          credential,
          expiresAt: expiry,
          credentialRevision: 0,
        }),
      {
        value: scope,
        deviceId: prepared.deviceId,
        credential: current,
        expiry: 1_800_000_000_000,
      },
    );
    await page.evaluate(
      async ({ value, candidateValue, rotationValue, session }) => {
        const transport = {
          async register() {},
          async renewOptions() {
            return {
              rotation_id: rotationValue,
              credential: candidateValue,
              expires_at: Date.now() - 60_000,
            };
          },
          async renewConfirm() {
            throw Object.assign(new Error("dropped"), {
              status: 0,
              code: "network",
            });
          },
          async recoveryOptions() {},
          async recoveryVerify() {},
          async recoveryConfirm() {},
        };
        const flow = await store.renewDeviceFlow(value, {
          transport,
          sessionToken: session,
        });
        if (flow.status !== "pending") throw new Error("expected pending");
      },
      {
        value: scope,
        candidateValue: candidate,
        rotationValue: rotationId,
        session: sessionToken,
      },
    );
    const throttled = await page.evaluate(
      async ({ value, candidateValue, session }) => {
        let optionsCalled = false;
        const transport = {
          async register() {},
          async renewOptions() {
            optionsCalled = true;
          },
          async renewConfirm({ credential }) {
            // The candidate is throttled. A definitive predecessor rejection
            // would have discarded the slot under the old classification, so
            // it must never be reached.
            if (credential !== candidateValue)
              throw Object.assign(new Error("stale predecessor"), {
                status: 409,
                code: "credential_rotation_stale",
              });
            throw Object.assign(new Error("throttled"), {
              status: 429,
              code: "rate_limited",
              retryAfter: 60,
            });
          },
          async recoveryOptions() {},
          async recoveryVerify() {},
          async recoveryConfirm() {},
        };
        const flow = await store.maintainDeviceFlow(value, {
          transport,
          sessionToken: session,
        });
        return {
          flow,
          optionsCalled,
          slot: await store.readRenewalCandidate(value),
        };
      },
      { value: scope, candidateValue: candidate, session: sessionToken },
    );
    assert.equal(throttled.flow.status, "pending");
    assert.equal(throttled.flow.reason, "rate_limited");
    assert.equal(throttled.flow.retryAfterSeconds, 60);
    assert.equal(throttled.optionsCalled, false);
    assert.notEqual(throttled.slot, null);
    assert.equal(throttled.slot.candidate, candidate);

    const retry = await page.evaluate(
      async ({ value, candidateValue, session }) => {
        const transport = {
          async register() {},
          async renewOptions() {
            throw new Error("renewOptions must not restart after a commit");
          },
          async renewConfirm({ credential }) {
            if (credential !== candidateValue)
              throw new Error("unexpected read-back header");
            return {
              device: { credential_expires_at: 1_810_000_000_000 },
              grace_expires_at: 1_700_000_000_000,
              credential_revision: 1,
            };
          },
          async recoveryOptions() {},
          async recoveryVerify() {},
          async recoveryConfirm() {},
        };
        const flow = await store.maintainDeviceFlow(value, {
          transport,
          sessionToken: session,
        });
        return {
          flow,
          slot: await store.readRenewalCandidate(value),
        };
      },
      { value: scope, candidateValue: candidate, session: sessionToken },
    );
    assert.equal(retry.flow.status, "installed");
    assert.equal(retry.flow.credential, candidate);
    assert.equal(retry.slot, null);
  } finally {
    await context.close();
  }
});

test("returns idle when another tab already installed the resumed candidate", async () => {
  const context = await browser.newContext();
  try {
    const pageA = await newPage(context);
    const pageB = await newPage(context);
    const scope = scopeFor(aliceHandle);
    const current = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x9d));
    const candidate = e2ee.encodeBase64Url(new Uint8Array(32).fill(0x9e));
    const rotationId = e2ee.encodeBase64Url(new Uint8Array(16).fill(0x9f));
    const sessionToken = e2ee.encodeBase64Url(new Uint8Array(32).fill(0xa0));
    const prepared = await pageA.evaluate(
      (value) => store.prepareRegistration(value),
      scope,
    );
    await pageA.evaluate(
      ({ value, deviceId, credential, expiry }) =>
        store.completeRegistration(value, {
          deviceId,
          credential,
          expiresAt: expiry,
          credentialRevision: 0,
        }),
      {
        value: scope,
        deviceId: prepared.deviceId,
        credential: current,
        expiry: 1_800_000_000_000,
      },
    );
    await pageA.evaluate(
      async ({ value, candidateValue, rotationValue, session }) => {
        const transport = {
          async register() {},
          async renewOptions() {
            return {
              rotation_id: rotationValue,
              credential: candidateValue,
              expires_at: Date.now() - 60_000,
            };
          },
          async renewConfirm() {
            throw Object.assign(new Error("dropped"), {
              status: 0,
              code: "network",
            });
          },
          async recoveryOptions() {},
          async recoveryVerify() {},
          async recoveryConfirm() {},
        };
        const flow = await store.renewDeviceFlow(value, {
          transport,
          sessionToken: session,
        });
        if (flow.status !== "pending") throw new Error("expected pending");
      },
      {
        value: scope,
        candidateValue: candidate,
        rotationValue: rotationId,
        session: sessionToken,
      },
    );

    const resume = pageA.evaluate(
      async ({ value, candidateValue, session }) => {
        const transport = {
          async register() {},
          async renewOptions() {
            throw new Error("renewOptions must not run on resume");
          },
          async renewConfirm({ credential }) {
            if (credential !== candidateValue)
              throw new Error("unexpected read-back header");
            localStorage.setItem("resume-in-flight", "1");
            await new Promise((done) => {
              globalThis.releaseResume = done;
            });
            return {
              device: { credential_expires_at: 1_810_000_000_000 },
              grace_expires_at: 1_700_000_000_000,
              credential_revision: 1,
            };
          },
          async recoveryOptions() {},
          async recoveryVerify() {},
          async recoveryConfirm() {},
        };
        return store.maintainDeviceFlow(value, {
          transport,
          sessionToken: session,
        });
      },
      { value: scope, candidateValue: candidate, session: sessionToken },
    );
    await pageB.waitForFunction(
      () => localStorage.getItem("resume-in-flight") === "1",
    );
    const idle = pageB.evaluate(
      async ({ value, session }) => {
        let optionsCalled = false;
        const transport = {
          async register() {},
          async renewOptions() {
            optionsCalled = true;
            throw new Error("spurious options");
          },
          async renewConfirm() {
            throw new Error("spurious confirm");
          },
          async recoveryOptions() {},
          async recoveryVerify() {},
          async recoveryConfirm() {},
        };
        const flow = await store.maintainDeviceFlow(value, {
          transport,
          sessionToken: session,
        });
        return { flow, optionsCalled };
      },
      { value: scope, session: sessionToken },
    );
    await new Promise((done) => setTimeout(done, 100));
    await pageA.evaluate(() => globalThis.releaseResume());
    const resumed = await resume;
    assert.equal(resumed.status, "installed");
    assert.equal(resumed.credential, candidate);
    const second = await idle;
    assert.equal(second.flow.status, "idle");
    assert.equal(second.optionsCalled, false);
    assert.equal(
      (await pageB.evaluate((value) => store.readCredential(value), scope))
        .credential,
      candidate,
    );
  } finally {
    await context.close();
  }
});

test("dispatches a lost renewal proof to the recovery branch", async () => {
  const context = await browser.newContext();
  try {
    const page = await newPage(context);
    const scope = scopeFor(aliceHandle);
    const current = e2ee.encodeBase64Url(new Uint8Array(32).fill(0xa1));
    const candidate = e2ee.encodeBase64Url(new Uint8Array(32).fill(0xa2));
    const orphan = e2ee.encodeBase64Url(new Uint8Array(32).fill(0xa3));
    const recovered = e2ee.encodeBase64Url(new Uint8Array(32).fill(0xa4));
    const rotationId = e2ee.encodeBase64Url(new Uint8Array(16).fill(0xa5));
    const recoveryId = e2ee.encodeBase64Url(new Uint8Array(16).fill(0xa6));
    const challenge = e2ee.encodeBase64Url(new Uint8Array(32).fill(0xa7));
    const sessionToken = e2ee.encodeBase64Url(new Uint8Array(32).fill(0xa8));
    const prepared = await page.evaluate(
      (value) => store.prepareRegistration(value),
      scope,
    );
    await page.evaluate(
      ({ value, deviceId, credential, expiry }) =>
        store.completeRegistration(value, {
          deviceId,
          credential,
          expiresAt: expiry,
          credentialRevision: 0,
        }),
      {
        value: scope,
        deviceId: prepared.deviceId,
        credential: current,
        expiry: 1_800_000_000_000,
      },
    );
    const result = await page.evaluate(
      async ({
        value,
        deviceId,
        orphanValue,
        candidateValue,
        recoveredValue,
        rotationValue,
        recoveryIdValue,
        challengeValue,
        predecessorValue,
        session,
      }) => {
        const discriminator = await store.sessionDiscriminator(session);
        await store.writeCredential(value, {
          version: 1,
          deviceId,
          credential: orphanValue,
          expiresAt: 1_800_000_000_000,
          revision: 0,
          rotationId: rotationValue,
          candidate: candidateValue,
          candidateExpiresAt: Date.now() + 600_000,
          candidateSessionDigest: discriminator,
          candidatePredecessor: predecessorValue,
        });
        let renewalOptionsCalled = false;
        let recoveryOptionsCalled = false;
        const transport = {
          async register() {},
          async renewOptions() {
            renewalOptionsCalled = true;
          },
          async renewConfirm() {},
          async recoveryOptions() {
            recoveryOptionsCalled = true;
            return {
              challenge_id: "AAAAAAAAAAAAAAAAAAAAAA",
              challenge: challengeValue,
              expires_at: Date.now() + 300_000,
            };
          },
          async recoveryVerify() {
            return {
              recovery_id: recoveryIdValue,
              credential: recoveredValue,
              expires_at: Date.now() + 600_000,
            };
          },
          async recoveryConfirm() {
            return {
              device: { credential_expires_at: 1_820_000_000_000 },
              grace_expires_at: 1_810_000_600_000,
              credential_revision: 1,
            };
          },
        };
        const flow = await store.maintainDeviceFlow(value, {
          transport,
          sessionToken: session,
        });
        return {
          flow,
          renewalOptionsCalled,
          recoveryOptionsCalled,
          renewalSlot: await store.readRenewalCandidate(value),
        };
      },
      {
        value: scope,
        deviceId: prepared.deviceId,
        orphanValue: orphan,
        candidateValue: candidate,
        recoveredValue: recovered,
        rotationValue: rotationId,
        recoveryIdValue: recoveryId,
        challengeValue: challenge,
        predecessorValue: e2ee.encodeBase64Url(new Uint8Array(32).fill(0xa9)),
        session: sessionToken,
      },
    );
    assert.equal(result.flow.status, "installed");
    assert.equal(result.flow.credential, recovered);
    assert.equal(result.renewalOptionsCalled, false);
    assert.equal(result.recoveryOptionsCalled, true);
    assert.equal(result.renewalSlot, null);
    assert.equal(
      (await page.evaluate((value) => store.readCredential(value), scope))
        .credential,
      recovered,
    );
  } finally {
    await context.close();
  }
});

test("routes a definitively rejected renewal predecessor to recovery", async () => {
  const context = await browser.newContext();
  try {
    const page = await newPage(context);
    const scope = scopeFor(aliceHandle);
    const current = e2ee.encodeBase64Url(new Uint8Array(32).fill(0xaa));
    const candidate = e2ee.encodeBase64Url(new Uint8Array(32).fill(0xab));
    const recovered = e2ee.encodeBase64Url(new Uint8Array(32).fill(0xac));
    const rotationId = e2ee.encodeBase64Url(new Uint8Array(16).fill(0xad));
    const recoveryId = e2ee.encodeBase64Url(new Uint8Array(16).fill(0xae));
    const challenge = e2ee.encodeBase64Url(new Uint8Array(32).fill(0xaf));
    const sessionToken = e2ee.encodeBase64Url(new Uint8Array(32).fill(0xb0));
    const prepared = await page.evaluate(
      (value) => store.prepareRegistration(value),
      scope,
    );
    await page.evaluate(
      ({ value, deviceId, credential, expiry }) =>
        store.completeRegistration(value, {
          deviceId,
          credential,
          expiresAt: expiry,
          credentialRevision: 0,
        }),
      {
        value: scope,
        deviceId: prepared.deviceId,
        credential: current,
        expiry: 1_800_000_000_000,
      },
    );
    const result = await page.evaluate(
      async ({
        value,
        deviceId,
        currentValue,
        candidateValue,
        recoveredValue,
        rotationValue,
        recoveryIdValue,
        challengeValue,
        session,
      }) => {
        const discriminator = await store.sessionDiscriminator(session);
        // A normal staged slot: the predecessor is still current locally, so
        // the plan is complete_pending until the server rejects it.
        await store.writeCredential(value, {
          version: 1,
          deviceId,
          credential: currentValue,
          expiresAt: 1_800_000_000_000,
          revision: 0,
          rotationId: rotationValue,
          candidate: candidateValue,
          candidateExpiresAt: Date.now() + 600_000,
          candidateSessionDigest: discriminator,
          candidatePredecessor: currentValue,
        });
        let renewConfirmCalls = 0;
        let renewOptionsCalled = false;
        let recoveryOptionsCalled = false;
        const transport = {
          async register() {},
          async renewConfirm() {
            renewConfirmCalls += 1;
            throw Object.assign(new Error("stale"), {
              status: 409,
              code: "credential_rotation_stale",
            });
          },
          async renewOptions() {
            renewOptionsCalled = true;
            throw Object.assign(new Error("expired"), {
              status: 403,
              code: "device_session_invalid",
            });
          },
          async recoveryOptions() {
            recoveryOptionsCalled = true;
            return {
              challenge_id: "AAAAAAAAAAAAAAAAAAAAAA",
              challenge: challengeValue,
              expires_at: Date.now() + 300_000,
            };
          },
          async recoveryVerify() {
            return {
              recovery_id: recoveryIdValue,
              credential: recoveredValue,
              expires_at: Date.now() + 600_000,
            };
          },
          async recoveryConfirm() {
            return {
              device: { credential_expires_at: 1_820_000_000_000 },
              grace_expires_at: 1_810_000_600_000,
              credential_revision: 1,
            };
          },
        };
        const flow = await store.maintainDeviceFlow(value, {
          transport,
          sessionToken: session,
        });
        return {
          flow,
          renewConfirmCalls,
          renewOptionsCalled,
          recoveryOptionsCalled,
          renewalSlot: await store.readRenewalCandidate(value),
          stored: await store.readCredential(value),
        };
      },
      {
        value: scope,
        deviceId: prepared.deviceId,
        currentValue: current,
        candidateValue: candidate,
        recoveredValue: recovered,
        rotationValue: rotationId,
        recoveryIdValue: recoveryId,
        challengeValue: challenge,
        session: sessionToken,
      },
    );
    assert.equal(result.flow.status, "installed");
    assert.equal(result.flow.credential, recovered);
    assert.equal(result.renewConfirmCalls, 1);
    assert.equal(result.renewOptionsCalled, true);
    assert.equal(result.recoveryOptionsCalled, true);
    assert.equal(result.renewalSlot, null);
    assert.equal(result.stored.credential, recovered);
  } finally {
    await context.close();
  }
});

test("distinguishes unauthorized from device_recovery_failed", async () => {
  const context = await browser.newContext();
  try {
    const page = await newPage(context);
    const scope = scopeFor(aliceHandle);
    const current = e2ee.encodeBase64Url(new Uint8Array(32).fill(0xb1));
    const candidate = e2ee.encodeBase64Url(new Uint8Array(32).fill(0xb2));
    const recoveryId = e2ee.encodeBase64Url(new Uint8Array(16).fill(0xb3));
    const challenge = e2ee.encodeBase64Url(new Uint8Array(32).fill(0xb4));
    const sessionToken = e2ee.encodeBase64Url(new Uint8Array(32).fill(0xb5));
    const prepared = await page.evaluate(
      (value) => store.prepareRegistration(value),
      scope,
    );
    await page.evaluate(
      ({ value, deviceId, credential, expiry }) =>
        store.completeRegistration(value, {
          deviceId,
          credential,
          expiresAt: expiry,
          credentialRevision: 0,
        }),
      {
        value: scope,
        deviceId: prepared.deviceId,
        credential: current,
        expiry: 1_800_000_000_000,
      },
    );
    const unauthorized = await page.evaluate(
      async ({ value, candidateValue, recoveryIdValue, session }) => {
        const discriminator = await store.sessionDiscriminator(session);
        await store.stageRecoveryCandidate(
          value,
          {
            recoveryId: recoveryIdValue,
            credential: candidateValue,
            expiresAt: Date.now() + 600_000,
            sessionDigest: discriminator,
          },
          {},
        );
        const transport = {
          async register() {},
          async renewOptions() {},
          async renewConfirm() {},
          async recoveryOptions() {
            throw new Error("unexpected recoveryOptions");
          },
          async recoveryVerify() {
            throw new Error("unexpected recoveryVerify");
          },
          async recoveryConfirm() {
            throw Object.assign(new Error("unauthorized"), {
              status: 401,
              code: "unauthorized",
            });
          },
        };
        const flow = await store.recoverDeviceFlow(value, {
          transport,
          sessionToken: session,
        });
        return {
          flow,
          slot: await store.readRecoveryCandidate(value),
        };
      },
      {
        value: scope,
        candidateValue: candidate,
        recoveryIdValue: recoveryId,
        session: sessionToken,
      },
    );
    assert.equal(unauthorized.flow.status, "pending");
    assert.equal(unauthorized.flow.reason, "unauthorized");
    assert.notEqual(unauthorized.slot, null);

    const definitive = await page.evaluate(
      async ({ value, challengeValue, session }) => {
        await store.clearRecoveryCandidate(value, {});
        const transport = {
          async register() {},
          async renewOptions() {},
          async renewConfirm() {},
          async recoveryOptions() {
            return {
              challenge_id: "AAAAAAAAAAAAAAAAAAAAAA",
              challenge: challengeValue,
              expires_at: Date.now() + 300_000,
            };
          },
          async recoveryVerify() {
            throw Object.assign(new Error("bad signature"), {
              status: 401,
              code: "device_recovery_failed",
            });
          },
          async recoveryConfirm() {
            throw new Error("unexpected recoveryConfirm");
          },
        };
        try {
          const flow = await store.recoverDeviceFlow(value, {
            transport,
            sessionToken: session,
          });
          return { threw: false, flow };
        } catch (error) {
          return { threw: true, code: error.code, status: error.status };
        }
      },
      {
        value: scope,
        challengeValue: challenge,
        session: sessionToken,
      },
    );
    assert.equal(definitive.threw, true);
    assert.equal(definitive.code, "device_recovery_failed");
    assert.equal(definitive.status, 401);
  } finally {
    await context.close();
  }
});

test("throws definitive registration errors and keeps rate limits pending", async () => {
  const context = await browser.newContext();
  try {
    const page = await newPage(context);
    const scope = scopeFor(aliceHandle);
    const sessionToken = e2ee.encodeBase64Url(new Uint8Array(32).fill(0xb6));
    const result = await page.evaluate(
      async ({ value, session }) => {
        const transportFor = (failure) => {
          void value;
          return {
            async register() {
              if (failure !== null)
                throw Object.assign(new Error(failure.code), failure);
              return {
                device: { credential_expires_at: 1_800_000_000_000 },
              };
            },
            async renewOptions() {},
            async renewConfirm() {},
            async recoveryOptions() {},
            async recoveryVerify() {},
            async recoveryConfirm() {},
          };
        };
        const outcomes = {};
        for (const failure of [
          { status: 409, code: "device_limit_exceeded" },
          { status: 409, code: "device_key_conflict" },
          { status: 400, code: "malformed_request" },
        ]) {
          try {
            outcomes[failure.code] = {
              result: await store.registerDeviceFlow(value, {
                transport: transportFor(failure),
                sessionToken: session,
              }),
            };
          } catch (error) {
            outcomes[failure.code] = { code: error.code };
          }
        }
        const retry = await store.registerDeviceFlow(value, {
          transport: transportFor({
            status: 429,
            code: "rate_limited",
            retryAfter: 30,
          }),
          sessionToken: session,
        });
        return {
          outcomes,
          retry,
          proof: await store.readRegistrationRecovery(value),
        };
      },
      { value: scope, session: sessionToken },
    );
    assert.equal(
      result.outcomes.device_limit_exceeded.code,
      "device_limit_exceeded",
    );
    assert.equal(
      result.outcomes.device_key_conflict.code,
      "device_key_conflict",
    );
    assert.equal(result.outcomes.malformed_request.code, "malformed_request");
    assert.equal(result.retry.status, "pending");
    assert.equal(result.retry.reason, "rate_limited");
    assert.equal(result.retry.retryAfterSeconds, 30);
    assert.notEqual(result.proof, null);
  } finally {
    await context.close();
  }
});

test("keeps a committed candidate through a malformed confirm read-back", async () => {
  const context = await browser.newContext();
  try {
    const page = await newPage(context);
    const scope = scopeFor(aliceHandle);
    const current = e2ee.encodeBase64Url(new Uint8Array(32).fill(0xb7));
    const candidate = e2ee.encodeBase64Url(new Uint8Array(32).fill(0xb8));
    const rotationId = e2ee.encodeBase64Url(new Uint8Array(16).fill(0xb9));
    const sessionToken = e2ee.encodeBase64Url(new Uint8Array(32).fill(0xba));
    const prepared = await page.evaluate(
      (value) => store.prepareRegistration(value),
      scope,
    );
    await page.evaluate(
      ({ value, deviceId, credential, expiry }) =>
        store.completeRegistration(value, {
          deviceId,
          credential,
          expiresAt: expiry,
          credentialRevision: 0,
        }),
      {
        value: scope,
        deviceId: prepared.deviceId,
        credential: current,
        expiry: 1_800_000_000_000,
      },
    );
    await page.evaluate(
      async ({ value, candidateValue, rotationValue, session }) => {
        const transport = {
          async register() {},
          async renewOptions() {
            return {
              rotation_id: rotationValue,
              credential: candidateValue,
              expires_at: Date.now() - 60_000,
            };
          },
          async renewConfirm() {
            throw Object.assign(new Error("dropped"), {
              status: 0,
              code: "network",
            });
          },
          async recoveryOptions() {},
          async recoveryVerify() {},
          async recoveryConfirm() {},
        };
        const flow = await store.renewDeviceFlow(value, {
          transport,
          sessionToken: session,
        });
        if (flow.status !== "pending") throw new Error("expected pending");
      },
      {
        value: scope,
        candidateValue: candidate,
        rotationValue: rotationId,
        session: sessionToken,
      },
    );
    const malformed = await page.evaluate(
      async ({ value, candidateValue, session }) => {
        let optionsCalled = false;
        const transport = {
          async register() {},
          async renewOptions() {
            optionsCalled = true;
          },
          async renewConfirm({ credential }) {
            if (credential !== candidateValue)
              throw new Error("unexpected read-back header");
            throw Object.assign(new Error("malformed"), {
              status: 400,
              code: "malformed_request",
            });
          },
          async recoveryOptions() {},
          async recoveryVerify() {},
          async recoveryConfirm() {},
        };
        const flow = await store.maintainDeviceFlow(value, {
          transport,
          sessionToken: session,
        });
        return {
          flow,
          optionsCalled,
          slot: await store.readRenewalCandidate(value),
        };
      },
      { value: scope, candidateValue: candidate, session: sessionToken },
    );
    assert.equal(malformed.flow.status, "pending");
    assert.equal(malformed.flow.reason, "malformed_request");
    assert.equal(malformed.optionsCalled, false);
    assert.notEqual(malformed.slot, null);
    assert.equal(malformed.slot.candidate, candidate);

    // A corrected confirm installs the same saved candidate.
    const retry = await page.evaluate(
      async ({ value, candidateValue, session }) => {
        const transport = {
          async register() {},
          async renewOptions() {
            throw new Error("renewOptions must not restart after a commit");
          },
          async renewConfirm({ credential }) {
            if (credential !== candidateValue)
              throw new Error("unexpected read-back header");
            return {
              device: { credential_expires_at: 1_810_000_000_000 },
              grace_expires_at: 1_700_000_000_000,
              credential_revision: 1,
            };
          },
          async recoveryOptions() {},
          async recoveryVerify() {},
          async recoveryConfirm() {},
        };
        const flow = await store.maintainDeviceFlow(value, {
          transport,
          sessionToken: session,
        });
        return { flow, slot: await store.readRenewalCandidate(value) };
      },
      { value: scope, candidateValue: candidate, session: sessionToken },
    );
    assert.equal(retry.flow.status, "installed");
    assert.equal(retry.flow.credential, candidate);
    assert.equal(retry.slot, null);

    // Registration still treats the same code as definitive.
    const registration = await page.evaluate(
      async ({ value, session }) => {
        const transport = {
          async register() {
            throw Object.assign(new Error("malformed"), {
              status: 400,
              code: "malformed_request",
            });
          },
          async renewOptions() {},
          async renewConfirm() {},
          async recoveryOptions() {},
          async recoveryVerify() {},
          async recoveryConfirm() {},
        };
        try {
          await store.registerDeviceFlow(value, {
            transport,
            sessionToken: session,
          });
          return { threw: false };
        } catch (error) {
          return { threw: true, code: error.code };
        }
      },
      { value: scope, session: sessionToken },
    );
    assert.equal(registration.threw, true);
    assert.equal(registration.code, "malformed_request");
  } finally {
    await context.close();
  }
});

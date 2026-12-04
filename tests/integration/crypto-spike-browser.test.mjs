/*
 * Phase 6 crypto spike in Chromium.
 *
 * This test drives the bounded Web Crypto composition in `spikes/crypto/`.
 * It proves AES-256-GCM change encryption under ADR-0013's AAD, the ECDH and
 * HKDF wrap shape, the client failure surface, the payload cap, and a
 * non-extractable device key that survives a page reload and a real browser
 * restart on a Playwright persistent profile. It implements no product
 * encryption, key storage, or route.
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";

const playwrightCore = process.env.PLAYWRIGHT_CORE;
assert.ok(
  playwrightCore,
  "run this test in `nix develop` so PLAYWRIGHT_CORE is set",
);
const { chromium } = await import(
  pathToFileURL(join(playwrightCore, "index.mjs")).href
);

const repositoryRoot = resolve(import.meta.dirname, "../..");
// Serve only the spike fixture files and the shared contract module. The page
// imports `../../packages/sync-contract/contract.mjs`, so that one repository
// file is mapped explicitly instead of exposing the whole checkout.
const SPIKE_FILES = new Map([
  [
    "/spikes/crypto/index.html",
    {
      file: join(repositoryRoot, "spikes/crypto/index.html"),
      type: "text/html; charset=utf-8",
    },
  ],
  [
    "/spikes/crypto/spike-page.mjs",
    {
      file: join(repositoryRoot, "spikes/crypto/spike-page.mjs"),
      type: "text/javascript; charset=utf-8",
    },
  ],
  [
    "/spikes/crypto/crypto-spike.mjs",
    {
      file: join(repositoryRoot, "spikes/crypto/crypto-spike.mjs"),
      type: "text/javascript; charset=utf-8",
    },
  ],
  [
    "/spikes/crypto/device-key-store.mjs",
    {
      file: join(repositoryRoot, "spikes/crypto/device-key-store.mjs"),
      type: "text/javascript; charset=utf-8",
    },
  ],
  [
    "/packages/sync-contract/contract.mjs",
    {
      file: join(repositoryRoot, "packages/sync-contract/contract.mjs"),
      type: "text/javascript; charset=utf-8",
    },
  ],
]);

function startSpikeServer() {
  const server = createServer(async (request, response) => {
    let pathname;
    try {
      pathname = new URL(request.url, "http://127.0.0.1").pathname;
    } catch {
      response.writeHead(400).end();
      return;
    }
    const entry = SPIKE_FILES.get(pathname);
    if (!entry) {
      response.writeHead(404).end();
      return;
    }
    try {
      const body = await readFile(entry.file);
      response.writeHead(200, {
        "Content-Type": entry.type,
        "Cache-Control": "no-store",
      });
      response.end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  return new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolvePromise({ server, origin: `http://127.0.0.1:${port}` });
    });
  });
}

const documentId = "11111111-1111-4111-8111-111111111111";
const changeId = "a".repeat(64);
const pairingId = "pairing-spike-1";
const sasTranscriptHash = "b".repeat(64);
const support = Object.freeze({
  documentId,
  keyVersion: 1,
  pairingId,
  sasTranscriptHash,
});

let server;
let origin;

before(async () => {
  ({ server, origin } = await startSpikeServer());
});

after(() => new Promise((resolveClose) => server.close(resolveClose)));

async function openPage(context) {
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await page.goto(`${origin}/spikes/crypto/index.html`);
  await page.waitForFunction(() => globalThis.cryptoSpikeReady === true);
  return { page, errors };
}

async function call(page, name, args = {}) {
  return page.evaluate(
    ({ operation, input }) => globalThis.cryptoSpike[operation](input),
    { operation: name, input: args },
  );
}

async function withBrowser(t) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  t.after(() => context.close());
  return context;
}

test("encrypts a change with ADR-0013 AAD, a 12-byte nonce, and ciphertext plus tag", async (t) => {
  const context = await withBrowser(t);
  const { page, errors } = await openPage(context);

  const capability = await call(page, "capability");
  const chromiumVersion = capability.userAgent.match(/Chrome\/(\S+)/u)?.[1];
  console.log(`chromium ${chromiumVersion}`);
  assert.match(String(chromiumVersion), /^\d+\.\d+\.\d+\.\d+$/u);
  assert.equal(capability.secureContext, true);
  assert.match(capability.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(capability.subtleEncrypt, "function");
  assert.equal(capability.subtleWrapKey, "function");
  assert.equal(capability.subtleDeriveKey, "function");

  const result = await call(page, "aeadRoundTrip", {
    documentId,
    changeId,
    keyVersion: 1,
    size: 128,
  });
  assert.equal(result.nonceBytes, 12);
  assert.equal(result.tagBytes, 16);
  assert.equal(result.plaintextBytes, 128);
  assert.equal(result.ciphertextBytes, 128);
  assert.equal(result.payloadBytes, 144);
  assert.equal(result.aadText, JSON.stringify([1, documentId, changeId, 1, 1]));
  assert.equal(result.decryptedMatches, true);
  assert.equal(result.keyExtractable, false);
  assert.equal(result.keyAlgorithm, "AES-GCM");
  assert.equal(result.keyLength, 256);
  assert.deepEqual(result.keyUsages, ["encrypt", "decrypt"]);

  const envelope = result.envelope;
  assert.equal(envelope.crypto_algorithm, "AES-256-GCM");
  assert.equal(envelope.envelope_version, 1);
  assert.equal(envelope.payload_encoding, "base64");
  assert.equal(envelope.key_version, 1);
  assert.deepEqual(envelope.aad, {
    api_version: 1,
    document_id: documentId,
    change_id: changeId,
    envelope_version: 1,
    key_version: 1,
  });
  const nonce = atob(envelope.nonce);
  assert.equal(nonce.length, 12);
  assert.equal(btoa(nonce), envelope.nonce);
  assert.equal(atob(envelope.payload).length, 144);
  assert.equal(result.nonceBytes, 12);
  assert.equal(result.nonceCanonical, true);
  assert.equal(result.secondNonceDiffers, true);
  assert.equal(result.secondPayloadDiffers, true);

  const canonical = JSON.parse(result.canonicalEnvelopeText);
  assert.deepEqual(canonical, [
    documentId,
    changeId,
    1,
    "base64",
    "AES-256-GCM",
    1,
    envelope.nonce,
    [1, documentId, changeId, 1, 1],
    envelope.payload,
  ]);
  assert.deepEqual(errors, []);
});

test("rejects a wrong key, modified ciphertext, mismatched tag, wrong AAD, and a truncated payload", async (t) => {
  const context = await withBrowser(t);
  const { page, errors } = await openPage(context);

  const evidence = await call(page, "failures", {
    documentId,
    changeId,
    keyVersion: 1,
  });
  assert.equal(evidence.canaryLeaked, false);
  assert.equal(evidence.plaintextReturned, false);
  assert.equal(evidence.messagesReturned, false);
  assert.deepEqual(Object.keys(evidence.results).toSorted(), [
    "mismatchedTag",
    "modifiedCiphertext",
    "truncatedBelowTag",
    "truncatedPayload",
    "wrongAad",
    "wrongKey",
  ]);
  for (const [name, result] of Object.entries(evidence.results)) {
    assert.equal(result.ok, false, `${name} must throw`);
    assert.equal(result.value, undefined, `${name} must not return plaintext`);
    assert.equal(result.error.name, "CryptoSpikeError", name);
  }
  assert.equal(evidence.results.wrongKey.error.code, "decrypt_failed");
  assert.equal(evidence.results.wrongAad.error.code, "decrypt_failed");
  assert.equal(
    evidence.results.modifiedCiphertext.error.code,
    "decrypt_failed",
  );
  assert.equal(evidence.results.mismatchedTag.error.code, "decrypt_failed");
  assert.equal(evidence.results.truncatedPayload.error.code, "decrypt_failed");
  assert.equal(
    evidence.results.truncatedBelowTag.error.code,
    "payload_truncated",
  );
  assert.deepEqual(errors, []);
});

test("holds the 262128-byte plaintext budget against the 262144-byte decoded payload cap", async (t) => {
  const context = await withBrowser(t);
  const { page, errors } = await openPage(context);

  const evidence = await call(page, "payloadCap", {
    documentId,
    changeId,
    keyVersion: 1,
  });
  assert.equal(evidence.plaintextCap, 262128);
  assert.equal(evidence.payloadCap, 262144);
  assert.deepEqual(evidence.fits, {
    plaintextBytes: 262128,
    payloadBytes: 262144,
    accepted: true,
    error: null,
  });
  assert.deepEqual(evidence.exceeded, {
    plaintextBytes: 262129,
    payloadBytes: 262145,
    accepted: false,
    error: { name: "SyncError", code: "request_too_large" },
  });
  assert.deepEqual(evidence.clientBudget, {
    accepted: false,
    error: { name: "CryptoSpikeError", code: "payload_too_large" },
  });
  assert.deepEqual(errors, []);
});

test("wraps the 32-byte document key with ECDH P-256, HKDF-SHA-256, and AES-256-GCM", async (t) => {
  const context = await withBrowser(t);
  const { page, errors } = await openPage(context);

  const evidence = await call(page, "wrapShape", support);
  assert.equal(evidence.aead, "AES-256-GCM");
  assert.equal(evidence.documentKeyBytes, 32);
  assert.equal(evidence.wrapIvBytes, 12);
  assert.equal(evidence.wrapSaltBytes, 32);
  assert.equal(evidence.wrappedBytes, 48);
  assert.equal(evidence.senderPublicKeysDiffer, true);
  assert.equal(evidence.saltsDiffer, true);
  assert.equal(evidence.noncesDiffer, true);
  assert.equal(evidence.wrappedUnique, true);
  assert.deepEqual(evidence.wrapHandleCleanup, {
    releasedIsCryptoKey: true,
    releasedExtractable: true,
    remainingIsNull: true,
  });
  assert.deepEqual(evidence.secondWrapHandleCleanup, {
    releasedIsCryptoKey: true,
    releasedExtractable: true,
    remainingIsNull: true,
  });
  assert.deepEqual(evidence.senderWrapKey, {
    algorithm: "AES-GCM",
    length: 256,
    extractable: false,
    usages: ["wrapKey", "unwrapKey"],
  });
  assert.equal(evidence.senderPublicJwk.crv, "P-256");
  assert.equal(evidence.recipientPublicJwk.crv, "P-256");

  const aad = JSON.parse(evidence.wrapAadText);
  assert.deepEqual(aad, [
    "tanikun-key-envelope-v1",
    documentId,
    1,
    ["P-256", evidence.senderPublicJwk.x, evidence.senderPublicJwk.y],
    ["P-256", evidence.recipientPublicJwk.x, evidence.recipientPublicJwk.y],
    pairingId,
    sasTranscriptHash,
  ]);

  assert.equal(evidence.unwrappedMatches, true);
  assert.deepEqual(evidence.unwrappedHandle, {
    extractable: false,
    algorithm: "AES-GCM",
    length: 256,
    usages: ["encrypt", "decrypt"],
  });
  assert.equal(evidence.handleDecrypts, true);
  assert.deepEqual(evidence.aadFieldRejections, {
    documentId: true,
    keyVersion: true,
    sender: true,
    recipient: true,
    pairingId: true,
    sasTranscriptHash: true,
  });
  assert.deepEqual(errors, []);
});

test("rejects AES-KW because it cannot carry additional authenticated data", async (t) => {
  const context = await withBrowser(t);
  const { page, errors } = await openPage(context);

  const evidence = await call(page, "wrapShape", support);
  assert.equal(evidence.wrappedBytes, 48);
  assert.deepEqual(evidence.aesKwRejected, {
    wrappedBytes: 40,
    additionalDataIgnored: true,
    epochMemberIgnored: true,
    nonExtractableRejected: true,
    nonExtractableError: {
      name: "InvalidAccessError",
      code: null,
    },
  });
  // The per-field unwrap rejections above prove that AES-GCM binds the wrap
  // AAD, which is the property AES-KW cannot provide.
  assert.deepEqual(errors, []);
});

test("requires a transiently extractable wrap handle for the non-extractable document key", async (t) => {
  const context = await withBrowser(t);
  const { page, errors } = await openPage(context);

  const evidence = await call(page, "wrapShape", support);
  assert.equal(evidence.nonExtractableWrapRejected, true);
  assert.deepEqual(evidence.nonExtractableWrapError, {
    name: "InvalidAccessError",
    code: null,
  });
  assert.deepEqual(evidence.wrapHandleCleanup, {
    releasedIsCryptoKey: true,
    releasedExtractable: true,
    remainingIsNull: true,
  });
  assert.deepEqual(errors, []);
});

test("reloads a persisted non-extractable device key and uses it for deriveKey", async (t) => {
  const context = await withBrowser(t);
  const { page, errors } = await openPage(context);
  const profile = "reload-profile";
  const documentKeyBase64 = randomBytes(32).toString("base64");

  const created = await call(page, "createDeviceKey", { profileId: profile });
  assert.equal(created.found, true);
  assert.equal(created.privateKeyExtractable, false);
  assert.equal(created.algorithm, "ECDH");
  assert.equal(created.curve, "P-256");
  assert.deepEqual(created.usages, ["deriveKey"]);
  assert.equal(created.storedPrivateKeyExtractable, false);
  assert.deepEqual(created.storedPublicJwk, created.publicJwk);

  await page.reload();
  await page.waitForFunction(() => globalThis.cryptoSpikeReady === true);

  const reloaded = await call(page, "loadDeviceKeyEvidence", {
    profileId: profile,
  });
  assert.equal(reloaded.found, true);
  assert.equal(reloaded.privateKeyExtractable, false);
  assert.equal(reloaded.algorithm, "ECDH");
  assert.equal(reloaded.curve, "P-256");
  assert.deepEqual(reloaded.usages, ["deriveKey"]);
  assert.deepEqual(reloaded.publicJwk, created.publicJwk);
  assert.equal(reloaded.deriveKeyWorked, true);
  assert.equal(reloaded.wrapKeyAlgorithm, "AES-GCM");
  assert.equal(reloaded.wrapKeyLength, 256);
  assert.equal(reloaded.wrapKeyExtractable, false);

  const wrapped = await call(page, "wrapWithDeviceKey", {
    profileId: profile,
    documentKeyBase64,
    ...support,
  });
  assert.deepEqual(wrapped.wrapHandleCleanup, {
    releasedIsCryptoKey: true,
    releasedExtractable: true,
    remainingIsNull: true,
  });
  assert.equal(wrapped.wrapKeyExtractable, false);
  const unwrapped = await call(page, "unwrapWithDeviceKey", {
    profileId: profile,
    wrappedBase64: wrapped.wrappedBase64,
    senderPublicJwk: wrapped.senderPublicJwk,
    saltBase64: wrapped.saltBase64,
    wrapIvBase64: wrapped.wrapIvBase64,
    wrapAadBase64: wrapped.wrapAadBase64,
  });
  assert.equal(unwrapped.unwrappedBase64, documentKeyBase64);
  assert.deepEqual(errors, []);
});

test("keeps the non-extractable device key usable across a real browser restart", async (t) => {
  const profileDirectory = await mkdtemp(
    join(tmpdir(), "tanikun-crypto-profile-"),
  );
  t.after(() => rm(profileDirectory, { recursive: true, force: true }));
  const profile = "restart-profile";
  const documentKeyBase64 = randomBytes(32).toString("base64");

  const first = await chromium.launchPersistentContext(profileDirectory);
  let created;
  let wrapped;
  try {
    const { page, errors } = await openPage(first);
    created = await call(page, "createDeviceKey", { profileId: profile });
    assert.equal(created.found, true);
    assert.equal(created.privateKeyExtractable, false);
    wrapped = await call(page, "wrapWithDeviceKey", {
      profileId: profile,
      documentKeyBase64,
      ...support,
    });
    assert.deepEqual(errors, []);
  } finally {
    await first.close();
  }

  const second = await chromium.launchPersistentContext(profileDirectory);
  try {
    const { page, errors } = await openPage(second);
    const reloaded = await call(page, "loadDeviceKeyEvidence", {
      profileId: profile,
    });
    assert.equal(reloaded.found, true);
    assert.equal(reloaded.privateKeyExtractable, false);
    assert.equal(reloaded.algorithm, "ECDH");
    assert.equal(reloaded.curve, "P-256");
    assert.deepEqual(reloaded.publicJwk, created.publicJwk);
    assert.equal(reloaded.deriveKeyWorked, true);
    assert.equal(reloaded.wrapKeyExtractable, false);

    const unwrapped = await call(page, "unwrapWithDeviceKey", {
      profileId: profile,
      wrappedBase64: wrapped.wrappedBase64,
      senderPublicJwk: wrapped.senderPublicJwk,
      saltBase64: wrapped.saltBase64,
      wrapIvBase64: wrapped.wrapIvBase64,
      wrapAadBase64: wrapped.wrapAadBase64,
    });
    assert.equal(unwrapped.unwrappedBase64, documentKeyBase64);
    assert.deepEqual(errors, []);
  } finally {
    await second.close();
  }
});

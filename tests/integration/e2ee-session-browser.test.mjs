/*
 * Phase 6 session E2EE browser proof (#208).
 *
 * This test drives `apps/web/public/e2ee-sync.js` in Chromium with the shared
 * contract modules and real Web Crypto. A fake in-page key-state server and
 * sync transport model the Worker's request/response shapes, so the test proves
 * epoch-1 initialization, the sealed prefix, AES-GCM send/receive, the nonce
 * counter, conflict handling, response loss, outbox reconciliation, and the
 * distinct failure states without a Worker, D1, or network.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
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
const DOCUMENT_ID = "11111111-1111-4111-8111-111111111111";
const E2EE = resolve(repositoryRoot, "apps/web/public/e2ee-sync.js");
const DEVICE_KEYS = resolve(repositoryRoot, "apps/web/public/device-keys.js");
const CONTRACT = resolve(repositoryRoot, "packages/sync-contract/contract.mjs");
const E2EE_CONTRACT = resolve(
  repositoryRoot,
  "packages/sync-contract/e2ee.mjs",
);
const SYNC_TRANSPORT = resolve(
  repositoryRoot,
  "apps/web/public/sync-transport.js",
);
const SYNC_STORE = resolve(repositoryRoot, "apps/web/public/sync-store.js");
const SYNC_COORDINATOR = resolve(
  repositoryRoot,
  "apps/web/public/sync-coordinator.js",
);
const AUTOMERGE_DIST = resolve(
  process.env.TANIKUN_WEB_DIST ?? resolve(repositoryRoot, "apps/web/dist"),
  "automerge.js",
);
const AUTOMERGE = existsSync(AUTOMERGE_DIST)
  ? AUTOMERGE_DIST
  : resolve(repositoryRoot, "apps/web/public/automerge.js");

const PAGE = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><title>e2ee session</title></head>
  <body>
    <script src="/automerge.js"></script>
    <script src="/sync-store.js"></script>
    <script src="/sync-coordinator.js"></script>
    <script type="module">
      import {
        createDeviceHttpTransport,
        createE2eeSession,
        createE2eeStore,
        createEpochRecords,
        createKeyStateTransport,
        decryptSessionEnvelope,
        encryptSessionChange,
        sealConfirmation,
      } from "/e2ee-sync.js";
      import { createDeviceKeyStore } from "/device-keys.js";
      import { createSyncTransport } from "/sync-transport.js";
      import {
        encodeBase64Url,
        encodePlaintextPrefix,
      } from "/sync-contract-e2ee.mjs";

      const encoder = new TextEncoder();
      const decoder = new TextDecoder();
      const DOC = ${JSON.stringify(DOCUMENT_ID)};
      const HANDLE = "A".repeat(43);
      const PROFILE = "test";
      const b64 = (bytes) => {
        let binary = "";
        for (const byte of bytes) binary += String.fromCharCode(byte);
        return btoa(binary);
      };
      const bytes = (length, fill) => new Uint8Array(length).fill(fill);
      const sha256Base64Url = async (value) =>
        encodeBase64Url(
          new Uint8Array(await crypto.subtle.digest("SHA-256", value)),
        );

      function scopeFor(documentId = DOC) {
        return {
          accountHandle: HANDLE,
          apiOrigin: location.origin,
          documentId,
          profileId: PROFILE,
        };
      }

      // One canonical plaintext prefix row. The payload bytes are arbitrary;
      // the sealed-prefix digest binds only the change_id list.
      function noneRow(sequence, changeId) {
        return {
          document_id: DOC,
          change_id: changeId,
          envelope_version: 1,
          payload_encoding: "base64",
          crypto_algorithm: "none",
          key_version: 0,
          nonce: null,
          aad: {
            api_version: 1,
            document_id: DOC,
            change_id: changeId,
            envelope_version: 1,
            key_version: 0,
          },
          payload: b64(bytes(4, sequence)),
          server_sequence: sequence,
        };
      }

      function createFakeWorker({ prefix = 3 } = {}) {
        const changeIds = Array.from({ length: prefix }, (_, index) =>
          (index + 1).toString(16).padStart(64, "0"),
        );
        const state = {
          prefix,
          changeIds,
          rows: changeIds.map((id, index) => noneRow(index + 1, id)),
          keyState: null,
          epoch: null,
          wrap: null,
          membership: null,
          confirmation: null,
          callerState: "pending",
          pullError: null,
          pullOverride: null,
          initCalls: [],
          committedBodies: [],
          lossNext: false,
          conflictNext: false,
          conflictState: null,
          cutoff: prefix,
          pageSize: 100,
        };
        const fail = (code, extra = {}) => {
          const error = new Error(code);
          error.code = code;
          Object.assign(error, extra);
          return error;
        };
        const transport = {
          async pull(_documentId, { after = 0, limit = 100 } = {}) {
            if (state.pullError) throw state.pullError;
            if (state.pullOverride)
              return state.pullOverride({ after, limit, state });
            const rows = state.rows.filter((row) => row.server_sequence > after);
            const page = rows.slice(0, Math.min(limit, state.pageSize));
            const next = page.length === 0 ? after : page.at(-1).server_sequence;
            return {
              kind: "pulled",
              document_id: DOC,
              changes: page,
              next_cursor: next,
              has_more: next < state.rows.length,
              cursor: state.rows.length,
            };
          },
        };
        const keyState = {
          async get() {
            return {
              key_state: state.keyState,
              cursor: state.rows.length,
              caller: { device_id: state.wrap?.device_id ?? null, state: state.callerState },
              epochs: state.epoch ? [state.epoch] : [],
              wraps: state.wrap ? [state.wrap] : [],
              memberships: state.membership ? [state.membership] : [],
              confirmations: state.confirmation ? [state.confirmation] : [],
              transitions: [],
            };
          },
          async initialize(_documentId, body) {
            state.initCalls.push(body);
            if (state.lossNext) {
              // Commit, then lose the response. The retry must read back.
              state.lossNext = false;
              commit(body);
              throw Object.assign(new Error("network"), { status: 0 });
            }
            if (state.conflictNext) {
              state.conflictNext = false;
              throw fail("key_state_conflict", {
                keyState: state.conflictState,
              });
            }
            if (state.keyState) {
              const same =
                JSON.stringify(body.wrap) === JSON.stringify(state.wrap) &&
                JSON.stringify(body.membership) ===
                  JSON.stringify(state.membership);
              if (!same)
                throw fail("key_state_conflict", { keyState: state.keyState });
              return {
                status: "read_back",
                key_state: state.keyState,
                epoch: state.epoch,
                wrap: state.wrap,
                membership: state.membership,
                confirmation: state.confirmation,
              };
            }
            if (state.cutoff !== body.expected_cutoff) {
              throw fail("cutoff_conflict", { cutoff: state.cutoff });
            }
            commit(body);
            return {
              status: "initialized",
              key_state: state.keyState,
              epoch: state.epoch,
              wrap: state.wrap,
              membership: state.membership,
              confirmation: state.confirmation,
            };
          },
          setCredential() {},
        };
        function commit(body) {
          state.keyState = {
            document_id: DOC,
            active_key_version: 1,
            roster_hash: body.roster_hash,
            plaintext_cutoff_seq: body.expected_cutoff,
            plaintext_prefix_digest: body.plaintext_prefix_digest,
            write_paused: false,
            pending_cutover: false,
            rotation_id: "",
            updated_at: Date.now(),
          };
          state.epoch = {
            document_id: DOC,
            key_version: 1,
            created_at: Date.now(),
            closed_at: null,
            change_count: 0,
            roster_hash: body.roster_hash,
            share_count: 1,
          };
          state.wrap = body.wrap;
          state.membership = body.membership;
          state.confirmation = body.confirmation;
          state.callerState = "active";
          state.committedBodies.push(body);
        }
        return { state, transport, keyState };
      }

      async function prepareDevice() {
        const deviceStore = createDeviceKeyStore({
          profileId: PROFILE,
          fence: async () => {},
          authLock: "test-auth",
        });
        const scope = scopeFor();
        const prepared = await deviceStore.prepareRegistration(scope, {
          fence: async () => {},
        });
        await deviceStore.completeRegistration(
          scope,
          {
            deviceId: prepared.deviceId,
            credential: encodeBase64Url(bytes(32, 0x43)),
            expiresAt: Date.now() + 86_400_000,
            credentialRevision: 0,
          },
          { fence: async () => {} },
        );
        return { deviceStore, scope, prepared };
      }

      globalThis.harness = {
        encoder,
        decoder,
        bytes,
        b64,
        encodeBase64Url,
        sha256Base64Url,
        scopeFor,
        noneRow,
        createFakeWorker,
        prepareDevice,
        createE2eeSession,
        createE2eeStore,
        createEpochRecords,
        createSyncTransport,
        createKeyStateTransport,
        createDeviceHttpTransport,
        decryptSessionEnvelope,
        encryptSessionChange,
        sealConfirmation,
        encodePlaintextPrefix,
      };
      globalThis.harnessReady = true;
    </script>
  </body>
</html>`;

function startServer() {
  const server = createServer(async (request, response) => {
    const pathname = new URL(request.url, "http://127.0.0.1").pathname;
    const files = new Map([
      ["/e2ee.html", { body: PAGE, type: "text/html; charset=utf-8" }],
      ["/e2ee-sync.js", { file: E2EE }],
      ["/device-keys.js", { file: DEVICE_KEYS }],
      ["/sync-contract.mjs", { file: CONTRACT }],
      ["/sync-contract-e2ee.mjs", { file: E2EE_CONTRACT }],
      ["/sync-transport.js", { file: SYNC_TRANSPORT }],
      ["/sync-store.js", { file: SYNC_STORE }],
      ["/sync-coordinator.js", { file: SYNC_COORDINATOR }],
      ["/automerge.js", { file: AUTOMERGE }],
    ]);
    const entry = files.get(pathname);
    if (!entry) {
      response.writeHead(404).end();
      return;
    }
    try {
      const body = entry.body ?? (await readFile(entry.file, "utf8"));
      response.writeHead(200, {
        "Content-Type": entry.type ?? "text/javascript; charset=utf-8",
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
  await page.goto(`${baseUrl}/e2ee.html`);
  await page.waitForFunction(() => globalThis.harnessReady === true);
  return page;
}

async function withPage(run) {
  const context = await browser.newContext();
  try {
    return await run(await newPage(context), context);
  } finally {
    await context.close();
  }
}

test("initializes epoch 1 and round-trips AES-256-GCM changes", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker({ prefix: 3 });
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      const ready = await session.prepare({
        syncTransport: worker.transport,
      });
      const plaintext = harness.encoder.encode("hello planner");
      const envelope = await session.envelopeFor(plaintext, {
        changeId: "a".repeat(64),
      });
      const decoded = await session.decodePage({
        changes: [{ ...envelope, server_sequence: 4 }],
      });
      const prefix = await session.decodePage({
        changes: worker.state.rows,
      });
      const stored = await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-e2ee", 1);
        request.onsuccess = () => {
          const database = request.result;
          const transaction = database.transaction("counters", "readonly");
          const keys = transaction.objectStore("counters").getAll();
          keys.onsuccess = () => {
            database.close();
            done(keys.result);
          };
          keys.onerror = () => fail(keys.error);
        };
        request.onerror = () => fail(request.error);
      });
      return {
        ready,
        envelope,
        plaintext: harness.decoder.decode(decoded[0].bytes),
        changeId: decoded[0].change_id,
        prefixLength: prefix.length,
        counter: stored[0],
        status: session.status(),
        keyVersion: session.keyVersion(),
        cutoff: session.plaintextCutoff(),
      };
    });
    assert.deepEqual(result.ready, {
      kind: "initialized",
      device_id: result.ready.device_id,
      key_version: 1,
      plaintext_cutoff_seq: 3,
    });
    assert.match(result.ready.device_id, /^[A-Za-z0-9_-]{43}$/u);
    assert.equal(result.envelope.crypto_algorithm, "AES-256-GCM");
    assert.equal(result.envelope.key_version, 1);
    assert.equal(atob(result.envelope.nonce).length, 12);
    assert.equal(
      atob(result.envelope.payload).length,
      "hello planner".length + 16,
    );
    assert.equal(result.plaintext, "hello planner");
    assert.equal(result.changeId, "a".repeat(64));
    assert.equal(result.prefixLength, 3);
    assert.deepEqual(result.counter, {
      version: 1,
      keyVersion: 1,
      counter: 1,
      highWater: 1,
      claim: true,
      compromised: false,
      createdAt: result.counter.createdAt,
    });
    assert.deepEqual(result.status, {
      state: "ready",
      code: null,
      key_version: 1,
      plaintext_cutoff_seq: 3,
    });
    assert.equal(result.keyVersion, 1);
    assert.equal(result.cutoff, 3);
  });
});

test("keeps the finished envelope JSON-stable for persistence", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      await session.prepare({ syncTransport: worker.transport });
      const bytes = harness.encoder.encode("retry");
      const first = await session.envelopeFor(bytes, {
        changeId: "b".repeat(64),
      });
      // This asserts only that the finished object survives JSON persistence
      // unchanged. Exact-byte retry is proved by the real coordinator/outbox
      // test in sync-coordinator.test.mjs, not by this serialization check.
      const persisted = JSON.parse(JSON.stringify(first));
      return {
        same: JSON.stringify(persisted) === JSON.stringify(first),
        nonces: [first.nonce],
      };
    });
    assert.equal(result.same, true);
    assert.equal(atob(result.nonces[0]).length, 12);
  });
});

test("rejects wrong keys, tampering, truncated payloads, and mismatched AAD", async () => {
  await withPage(async (page) => {
    const errors = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      await session.prepare({ syncTransport: worker.transport });
      const envelope = await session.envelopeFor(
        harness.encoder.encode("secret"),
        { changeId: "c".repeat(64) },
      );
      // oxlint-disable-next-line unicorn/consistent-function-scoping
      const capture = async (run) => {
        try {
          await run();
          return "no_error";
        } catch (error) {
          return error.code;
        }
      };
      const tampered = {
        ...envelope,
        payload: (() => {
          const raw = Uint8Array.from(atob(envelope.payload), (c) =>
            c.charCodeAt(0),
          );
          raw[0] ^= 0xff;
          return harness.b64(raw);
        })(),
      };
      const truncated = {
        ...envelope,
        payload: harness.b64(new Uint8Array(8)),
      };
      const identity = await deviceStore.readDevice(scope);
      const otherEpoch = await harness.createEpochRecords(crypto, {
        documentId: scope.documentId,
        device: identity,
      });
      // oxlint-disable-next-line unicorn/consistent-function-scoping
      const row = (value) => ({ ...value, server_sequence: 4 });
      return {
        tampered: await capture(() =>
          session.decodePage({ changes: [row(tampered)] }),
        ),
        truncated: await capture(() =>
          session.decodePage({ changes: [row(truncated)] }),
        ),
        // A different DEK cannot decrypt the first device's row.
        wrong: await capture(() =>
          harness.decryptSessionEnvelope(crypto, {
            documentHandle: otherEpoch.documentHandle,
            keyVersion: 1,
            envelope,
          }),
        ),
        aad: await capture(async () => {
          const current = await harness.createEpochRecords(crypto, {
            documentId: scope.documentId,
            device: {
              deviceId: deviceStore.readDevice
                ? (await deviceStore.readDevice(scope)).deviceId
                : "",
              publicKey: (await deviceStore.readDevice(scope)).publicKey,
            },
          });
          const changed = {
            ...envelope,
            document_id: "22222222-2222-4222-8222-222222222222",
          };
          await harness.decryptSessionEnvelope(crypto, {
            documentHandle: current.documentHandle,
            keyVersion: 1,
            envelope: changed,
          });
        }),
      };
    });
    assert.equal(errors.tampered, "decrypt_failed", JSON.stringify(errors));
    assert.equal(errors.truncated, "payload_truncated", JSON.stringify(errors));
    assert.equal(errors.wrong, "decrypt_failed", JSON.stringify(errors));
    assert.equal(errors.aad, "decrypt_failed", JSON.stringify(errors));
  });
});

test("enforces the 262128 plaintext cap and excludes oversized changes", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      await session.prepare({ syncTransport: worker.transport });
      const accepted = await session.envelopeFor(new Uint8Array(262128), {
        changeId: "e".repeat(64),
      });
      const counterAfterAccepted = 1;
      let oversized;
      try {
        await session.envelopeFor(new Uint8Array(262129), {
          changeId: "f".repeat(64),
        });
        oversized = "no_error";
      } catch (error) {
        oversized = error.code;
      }
      const counters = await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-e2ee", 1);
        request.onsuccess = () => {
          const database = request.result;
          const tx = database.transaction("counters", "readonly");
          const all = tx.objectStore("counters").getAll();
          all.onsuccess = () => {
            database.close();
            done(all.result);
          };
          all.onerror = () => fail(all.error);
        };
        request.onerror = () => fail(request.error);
      });
      return {
        acceptedBytes: atob(accepted.payload).length,
        oversized,
        counterAfterAccepted,
        counter: counters[0].counter,
      };
    });
    assert.equal(result.acceptedBytes, 262128 + 16);
    assert.equal(result.oversized, "payload_too_large");
    // The oversized change never consumes a nonce.
    assert.equal(result.counter, 1);
  });
});

test("creates the counter claim at 0 and stops on a restored counter", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      await session.prepare({ syncTransport: worker.transport });
      // oxlint-disable-next-line unicorn/consistent-function-scoping
      const mutateCounter = (update) =>
        new Promise((done, fail) => {
          const request = indexedDB.open("tanikun-e2ee", 1);
          request.onsuccess = () => {
            const database = request.result;
            const tx = database.transaction("counters", "readwrite");
            const store = tx.objectStore("counters");
            const all = store.getAll();
            const keys = store.getAllKeys();
            let ready = 0;
            const apply = () => {
              ready += 1;
              if (ready !== 2) return;
              store.put(update(all.result[0]), keys.result[0]);
            };
            all.onsuccess = apply;
            keys.onsuccess = apply;
            tx.oncomplete = () => {
              database.close();
              done();
            };
            tx.onerror = () => fail(tx.error);
          };
          request.onerror = () => fail(request.error);
        });
      // oxlint-disable-next-line unicorn/consistent-function-scoping
      const readCounter = () =>
        new Promise((done, fail) => {
          const request = indexedDB.open("tanikun-e2ee", 1);
          request.onsuccess = () => {
            const database = request.result;
            const tx = database.transaction("counters", "readonly");
            const all = tx.objectStore("counters").getAll();
            all.onsuccess = () => {
              database.close();
              done(all.result[0]);
            };
            all.onerror = () => fail(all.error);
          };
          request.onerror = () => fail(request.error);
        });
      const initial = await readCounter();
      await session.envelopeFor(harness.encoder.encode("one"), {
        changeId: "1".repeat(64),
      });
      await session.envelopeFor(harness.encoder.encode("two"), {
        changeId: "2".repeat(64),
      });
      const advanced = await readCounter();
      // A restored snapshot rewinds the counter but keeps a higher high-water.
      await mutateCounter((current) => ({
        ...current,
        counter: 1,
        highWater: 2,
      }));
      let restored;
      try {
        await session.envelopeFor(harness.encoder.encode("three"), {
          changeId: "3".repeat(64),
        });
        restored = "no_error";
      } catch (error) {
        restored = error.code;
      }
      return {
        initial: {
          counter: initial.counter,
          highWater: initial.highWater,
          claim: initial.claim,
        },
        advanced: { counter: advanced.counter, highWater: advanced.highWater },
        restored,
      };
    });
    assert.deepEqual(result.initial, { counter: 0, highWater: 0, claim: true });
    assert.deepEqual(result.advanced, { counter: 2, highWater: 2 });
    assert.equal(result.restored, "nonce_counter_lost");
  });
});

test("re-fetches a missing own wrap but stops on a lost counter", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      await session.prepare({ syncTransport: worker.transport });
      await session.envelopeFor(harness.encoder.encode("one"), {
        changeId: "4".repeat(64),
      });
      // oxlint-disable-next-line unicorn/consistent-function-scoping
      const deleteStore = (name, predicate) =>
        new Promise((done, fail) => {
          const request = indexedDB.open("tanikun-e2ee", 1);
          request.onsuccess = () => {
            const database = request.result;
            const tx = database.transaction(name, "readwrite");
            const store = tx.objectStore(name);
            const keys = store.getAllKeys();
            keys.onsuccess = () => {
              for (const key of keys.result)
                if (predicate(String(key))) store.delete(key);
            };
            tx.oncomplete = () => {
              database.close();
              done();
            };
            tx.onerror = () => fail(tx.error);
          };
          request.onerror = () => fail(request.error);
        });
      await deleteStore("wraps", () => true);
      const afterWrapLoss = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      const wrapRecovered = await afterWrapLoss.prepare({
        syncTransport: worker.transport,
      });
      await deleteStore("counters", () => true);
      const afterCounterLoss = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      let counterLoss;
      try {
        await afterCounterLoss.prepare({ syncTransport: worker.transport });
        counterLoss = "no_error";
      } catch (error) {
        counterLoss = error.code;
      }
      return { wrapRecovered, counterLoss };
    });
    assert.equal(result.wrapRecovered.kind, "ready");
    assert.equal(result.counterLoss, "nonce_counter_lost");
  });
});

test("binds the sealed prefix and rejects a bad later page while keeping high-water", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker({ prefix: 3 });
      const first = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      await first.prepare({ syncTransport: worker.transport });
      // The key state is committed with the correct digest. A later prefix page
      // now disagrees with it, and the local staging record is rebuilt from 0.
      const originalRow = structuredClone(worker.state.rows[2]);
      worker.state.rows[2] = {
        ...worker.state.rows[2],
        change_id: "f".repeat(64),
        aad: {
          ...worker.state.rows[2].aad,
          change_id: "f".repeat(64),
        },
      };
      // oxlint-disable-next-line unicorn/consistent-function-scoping
      const deletePrefix = () =>
        new Promise((done, fail) => {
          const request = indexedDB.open("tanikun-e2ee", 1);
          request.onsuccess = () => {
            const database = request.result;
            const tx = database.transaction("grants", "readwrite");
            const store = tx.objectStore("grants");
            const keys = store.getAllKeys();
            keys.onsuccess = () => {
              for (const key of keys.result)
                if (String(key).includes("prefix")) store.delete(key);
            };
            tx.oncomplete = () => {
              database.close();
              done();
            };
            tx.onerror = () => fail(tx.error);
          };
          request.onerror = () => fail(request.error);
        });
      await deletePrefix();
      const second = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      let mismatch;
      try {
        await second.prepare({ syncTransport: worker.transport });
        mismatch = "no_error";
      } catch (error) {
        mismatch = error.code;
      }
      const stored = await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-e2ee", 1);
        request.onsuccess = () => {
          const database = request.result;
          const tx = database.transaction("grants", "readonly");
          const all = tx.objectStore("grants").getAll();
          all.onsuccess = () => {
            database.close();
            done(all.result);
          };
          all.onerror = () => fail(all.error);
        };
        request.onerror = () => fail(request.error);
      });
      // A regressed response is rejected on the next attempt.
      worker.state.pullOverride = () => ({
        kind: "pulled",
        document_id: scope.documentId,
        changes: [],
        next_cursor: 0,
        has_more: false,
        cursor: 0,
      });
      const third = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      let regression;
      try {
        await third.prepare({ syncTransport: worker.transport });
        regression = "no_error";
      } catch (error) {
        regression = error.code;
      }
      worker.state.rows[2] = originalRow;
      worker.state.pullOverride = null;
      const fourth = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      let recovered;
      try {
        recovered = (await fourth.prepare({ syncTransport: worker.transport }))
          .kind;
      } catch (error) {
        recovered = error.code;
      }
      return { mismatch, regression, recovered, stored };
    });
    assert.equal(result.mismatch, "plaintext_prefix_mismatch");
    const prefix = result.stored.find((row) => row.complete === false);
    assert.equal(prefix.observedHighWater, 3);
    // The bad candidate map is invalidated; the next attempt restages from 0.
    assert.equal(prefix.changeIds.length, 0);
    assert.equal(result.regression, "rollback");
    assert.equal(result.recovered, "ready");
  });
});

test("reconciles legacy plaintext outbox entries without uploading plaintext", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker({ prefix: 3 });
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      await session.prepare({ syncTransport: worker.transport });
      globalThis.Automerge = {
        decodeChange: (bytes) => ({ hash: harness.decoder.decode(bytes) }),
      };
      const inPrefix = worker.state.changeIds[0];
      const missing = "9".repeat(64);
      const local = "7".repeat(64);
      const replaced = [];
      const entries = [
        {
          change_id: inPrefix,
          envelope: { crypto_algorithm: "none" },
          replace: async () => {},
        },
        {
          change_id: missing,
          envelope: { crypto_algorithm: "none" },
          replace: async () => {},
        },
        {
          change_id: local,
          envelope: { crypto_algorithm: "none" },
          replace: async (envelope) => replaced.push(envelope),
        },
      ];
      const outcome = await session.reconcileOutbox({
        entries,
        localChanges: [harness.encoder.encode(local)],
        mergedCursor: 1,
      });
      let uploadable;
      try {
        session.assertUploadable(entries);
        uploadable = "allowed";
      } catch (error) {
        uploadable = error.code;
      }
      return {
        outcome,
        replaced: replaced.map((envelope) => envelope.crypto_algorithm),
        uploadable,
      };
    });
    assert.deepEqual(result.outcome, {
      dropped: [result.outcome.dropped[0], result.outcome.dropped[1]],
      reencoded: 1,
      missing: 1,
      retained: 0,
      oversized: [],
    });
    assert.equal(result.outcome.dropped.length, 2);
    assert.deepEqual(result.replaced, ["AES-256-GCM"]);
    assert.equal(result.uploadable, "plaintext_not_allowed");
  });
});

test("retries the exact epoch-1 request after a lost response and rejects a loser", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      worker.state.lossNext = true;
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      let lost;
      try {
        await session.prepare({ syncTransport: worker.transport });
        lost = "no_error";
      } catch (error) {
        lost = error.code;
      }
      const retry = await session.prepare({
        syncTransport: worker.transport,
      });
      const bodies = worker.state.committedBodies.map((body) =>
        JSON.stringify(body),
      );
      // A second device's epoch 1 loses to the committed winner.
      await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-e2ee", 1);
        request.onsuccess = () => {
          const database = request.result;
          const tx = database.transaction("counters", "readwrite");
          tx.objectStore("counters").clear();
          tx.oncomplete = () => {
            database.close();
            done();
          };
          tx.onerror = () => fail(tx.error);
        };
        request.onerror = () => fail(request.error);
      });
      const { deviceStore: loserStore, scope: loserScope } =
        await harness.prepareDevice();
      await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-e2ee", 1);
        request.onsuccess = () => {
          const database = request.result;
          const tx = database.transaction("keys", "readwrite");
          const store = tx.objectStore("keys");
          const keys = store.getAllKeys();
          keys.onsuccess = () => {
            for (const key of keys.result)
              if (String(key).includes("tanikun-e2ee-epoch-v1"))
                store.delete(key);
          };
          tx.oncomplete = () => {
            database.close();
            done();
          };
          tx.onerror = () => fail(tx.error);
        };
        request.onerror = () => fail(request.error);
      });
      const loser = harness.createFakeWorker();
      loser.state.conflictNext = true;
      loser.state.conflictState = worker.state.keyState;
      const losingSession = harness.createE2eeSession({
        scope: loserScope,
        deviceStore: loserStore,
        keyState: loser.keyState,
        transport: loser.transport,
      });
      let conflict;
      try {
        await losingSession.prepare({ syncTransport: loser.transport });
        conflict = "no_error";
      } catch (error) {
        conflict = error.code;
      }
      return { lost, retry, sameBody: bodies.length === 1, conflict };
    });
    assert.equal(result.lost, "key_not_initialized");
    assert.ok(
      result.retry.kind === "initialized" || result.retry.kind === "ready",
      `the committed epoch is recovered, got ${result.retry.kind}`,
    );
    assert.equal(result.sameBody, true);
    assert.equal(result.conflict, "key_state_conflict");
  });
});

test("reports pending, revoked, and unconfirmed states distinctly", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      await session.prepare({ syncTransport: worker.transport });
      // oxlint-disable-next-line unicorn/consistent-function-scoping
      const capture = async (run) => {
        try {
          await run();
          return "no_error";
        } catch (error) {
          return error.code;
        }
      };
      worker.state.callerState = "pending";
      const pending = await capture(() =>
        session.prepare({ syncTransport: worker.transport }),
      );
      worker.state.callerState = "revoked";
      const revoked = await capture(() =>
        session.prepare({ syncTransport: worker.transport }),
      );
      // An active device with a verified roster but no confirmation is an
      // unconfirmed epoch, not a pending or revoked device.
      worker.state.callerState = "active";
      worker.state.confirmation = null;
      const unconfirmed = await capture(() =>
        session.prepare({ syncTransport: worker.transport }),
      );
      return { pending, revoked, unconfirmed };
    });
    assert.equal(result.pending, "device_pending");
    assert.equal(result.revoked, "device_revoked");
    assert.equal(result.unconfirmed, "key_not_confirmed");
  });
});

test("recognizes enrollment after a sealed plaintext prefix and an encrypted suffix", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      const changeId = (5).toString(16).padStart(64, "0");
      worker.state.rows.push({
        document_id: scope.documentId,
        change_id: changeId,
        envelope_version: 1,
        payload_encoding: "base64",
        crypto_algorithm: "AES-256-GCM",
        key_version: 1,
        nonce: btoa(String.fromCharCode(...new Uint8Array(12).fill(9))),
        aad: {
          api_version: 1,
          document_id: scope.documentId,
          change_id: changeId,
          envelope_version: 1,
          key_version: 1,
        },
        payload: btoa(String.fromCharCode(...new Uint8Array(17).fill(7))),
        server_sequence: worker.state.rows.length + 1,
      });
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
        deviceState: async () => "pending",
      });
      let code = null;
      try {
        await session.prepare({ syncTransport: worker.transport });
        code = "no_error";
      } catch (error) {
        code = error.code;
      }
      return { code, initCalls: worker.state.initCalls.length };
    });
    assert.equal(result.code, "device_pending");
    assert.equal(result.initCalls, 0);
  });
});

test("pending-device detection scans byte-limited short pages", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      worker.state.pageSize = 7;
      for (
        let sequence = worker.state.rows.length + 1;
        sequence <= 700;
        sequence += 1
      ) {
        const changeId = sequence.toString(16).padStart(64, "0");
        worker.state.rows.push({
          document_id: scope.documentId,
          change_id: changeId,
          envelope_version: 1,
          payload_encoding: "base64",
          crypto_algorithm: sequence === 700 ? "AES-256-GCM" : "none",
          key_version: sequence === 700 ? 1 : 0,
          nonce:
            sequence === 700
              ? btoa(String.fromCharCode(...new Uint8Array(12).fill(9)))
              : null,
          aad: {
            api_version: 1,
            document_id: scope.documentId,
            change_id: changeId,
            envelope_version: 1,
            key_version: sequence === 700 ? 1 : 0,
          },
          payload:
            sequence === 700
              ? btoa(String.fromCharCode(...new Uint8Array(17).fill(7)))
              : btoa(String.fromCharCode(...new Uint8Array(1).fill(2))),
          server_sequence: sequence,
        });
      }
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
        deviceState: async () => "pending",
      });
      let code = null;
      try {
        await session.prepare({ syncTransport: worker.transport });
        code = "no_error";
      } catch (error) {
        code = error.code;
      }
      return { code, initCalls: worker.state.initCalls.length };
    });
    assert.equal(result.code, "device_pending");
    assert.equal(result.initCalls, 0);
  });
});

test("persists a nonce_reuse stop so a reloaded device refuses the epoch", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      await session.prepare({ syncTransport: worker.transport });
      await session.noteAppendResult({ code: "nonce_reuse" });
      const status = session.status();
      let immediate;
      try {
        await session.envelopeFor(harness.encoder.encode("x"), {
          changeId: "e".repeat(64),
        });
        immediate = "no_error";
      } catch (error) {
        immediate = error.code;
      }
      const reloaded = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      let afterReload;
      try {
        await reloaded.prepare({ syncTransport: worker.transport });
        afterReload = "no_error";
      } catch (error) {
        afterReload = error.code;
      }
      return { status, immediate, afterReload };
    });
    assert.equal(result.status.state, "stopped");
    assert.equal(result.immediate, "nonce_reuse");
    assert.equal(result.afterReload, "nonce_reuse");
  });
});

test("rechecks the session after network continuations and reports logout", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      let checks = 0;
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
        verifySession: async () => {
          checks += 1;
          if (checks >= 3)
            throw Object.assign(new Error("reauth_required"), {
              code: "reauth_required",
            });
        },
      });
      let expired;
      try {
        await session.prepare({ syncTransport: worker.transport });
        expired = "no_error";
      } catch (error) {
        expired = error.code;
      }
      const loggedOut = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: {
          get: async () => {
            const error = new Error("unauthorized");
            error.code = "unauthorized";
            error.status = 401;
            throw error;
          },
          initialize: async () => {
            const error = new Error("unauthorized");
            error.code = "unauthorized";
            error.status = 401;
            throw error;
          },
          setCredential() {},
        },
        transport: worker.transport,
      });
      let unauthenticated;
      try {
        await loggedOut.prepare({ syncTransport: worker.transport });
        unauthenticated = "no_error";
      } catch (error) {
        unauthenticated = error.code;
      }
      return { checks, expired, unauthenticated };
    });
    assert.ok(
      result.checks >= 2,
      "the session is rechecked on the continuation",
    );
    assert.equal(result.expired, "reauth_required");
    assert.equal(result.unauthenticated, "unauthorized");
  });
});

test("clears in-memory handles and refuses encryption after clear()", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      await session.prepare({ syncTransport: worker.transport });
      const beforeStatus = session.status();
      session.clear();
      const afterStatus = session.status();
      let refused;
      try {
        await session.envelopeFor(harness.encoder.encode("x"), {
          changeId: "8".repeat(64),
        });
        refused = "no_error";
      } catch (error) {
        refused = error.code;
      }
      return { before: beforeStatus, after: afterStatus, refused };
    });
    assert.equal(result.before.state, "ready");
    assert.equal(result.after.state, "unprepared");
    assert.equal(result.refused, "key_not_initialized");
  });
});

test("staging keeps the real transport observed cursor on a truncated page", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker({ prefix: 3 });
      let calls = 0;
      const transport = harness.createSyncTransport({
        mode: "session",
        baseUrl: location.origin,
        getCsrfToken: () => "C".repeat(43),
        async fetch() {
          calls += 1;
          const body =
            calls === 1
              ? {
                  document_id: scope.documentId,
                  changes: [harness.noneRow(1, worker.state.changeIds[0])],
                  next_cursor: 1,
                  has_more: true,
                  cursor: 3,
                }
              : {
                  document_id: scope.documentId,
                  changes: [
                    {
                      document_id: scope.documentId,
                      change_id: "e".repeat(64),
                      envelope_version: 1,
                      payload_encoding: "base64",
                      crypto_algorithm: "AES-256-GCM",
                      key_version: 1,
                      nonce: "AAAAAAAAAAAAAAAA",
                      aad: {
                        api_version: 1,
                        document_id: scope.documentId,
                        change_id: "e".repeat(64),
                        envelope_version: 1,
                        key_version: 1,
                      },
                      payload: "AAAAAAAAAAAAAAAA",
                      server_sequence: 2,
                    },
                  ],
                  next_cursor: 2,
                  has_more: true,
                  cursor: 4,
                };
          return new Response(JSON.stringify(body), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        },
      });
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport,
      });
      let code;
      try {
        await session.prepare({ syncTransport: transport });
        code = "no_error";
      } catch (error) {
        code = error.code;
      }
      const prefix = await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-e2ee", 1);
        request.onsuccess = () => {
          const database = request.result;
          const tx = database.transaction("grants", "readonly");
          const all = tx.objectStore("grants").getAll();
          all.onsuccess = () => {
            database.close();
            done(all.result.find((row) => row.complete === false));
          };
          all.onerror = () => fail(all.error);
        };
        request.onerror = () => fail(request.error);
      });
      return {
        code,
        cursor: prefix?.observedHighWater,
        ids: prefix?.changeIds.length,
      };
    });
    assert.equal(result.code, "payload_truncated");
    assert.equal(result.cursor, 4);
    assert.equal(result.ids, 1);
  });
});

test("shares one observed high-water bound with staging across runs", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker({ prefix: 3 });
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      let below;
      try {
        await session.prepare({
          syncTransport: worker.transport,
          observedHighWater: 5,
        });
        below = "no_error";
      } catch (error) {
        below = error.code;
      }
      await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-e2ee", 1);
        request.onsuccess = () => {
          const database = request.result;
          const tx = database.transaction("grants", "readwrite");
          tx.objectStore("grants").clear();
          tx.oncomplete = () => {
            database.close();
            done();
          };
          tx.onerror = () => fail(tx.error);
        };
        request.onerror = () => fail(request.error);
      });
      const zeroWorker = harness.createFakeWorker({ prefix: 0 });
      const { deviceStore: zeroStore, scope: zeroScope } =
        await harness.prepareDevice();
      const zero = harness.createE2eeSession({
        scope: zeroScope,
        deviceStore: zeroStore,
        keyState: zeroWorker.keyState,
        transport: zeroWorker.transport,
      });
      await zero.prepare({ syncTransport: zeroWorker.transport });
      const zeroAgain = harness.createE2eeSession({
        scope: zeroScope,
        deviceStore: zeroStore,
        keyState: zeroWorker.keyState,
        transport: zeroWorker.transport,
      });
      await zeroAgain.prepare({
        syncTransport: zeroWorker.transport,
        observedHighWater: 7,
      });
      const prefix = await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-e2ee", 1);
        request.onsuccess = () => {
          const database = request.result;
          const tx = database.transaction("grants", "readonly");
          const all = tx.objectStore("grants").getAll();
          all.onsuccess = () => {
            database.close();
            done(all.result);
          };
          all.onerror = () => fail(all.error);
        };
        request.onerror = () => fail(request.error);
      });
      return {
        below,
        zeroHighWater: prefix
          .filter((row) => row.complete === true)
          .map((row) => row.observedHighWater)
          .toSorted(),
      };
    });
    assert.equal(result.below, "rollback");
    assert.ok(result.zeroHighWater.includes(7));
  });
});

test("clear() fences an in-flight prepare and a later envelope", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      let release;
      const gate = new Promise((resolveGate) => {
        release = resolveGate;
      });
      const original = worker.keyState.initialize.bind(worker.keyState);
      worker.keyState.initialize = async (...args) => {
        await gate;
        return original(...args);
      };
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      const pending = session.prepare({ syncTransport: worker.transport });
      await new Promise((resolveTick) => setTimeout(resolveTick, 10));
      session.clear();
      release();
      let code;
      try {
        await pending;
        code = "no_error";
      } catch (error) {
        code = error.code;
      }
      const epoch = await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-e2ee", 1);
        request.onsuccess = () => {
          const database = request.result;
          const tx = database.transaction("keys", "readonly");
          const keys = tx.objectStore("keys").getAllKeys();
          keys.onsuccess = () => {
            database.close();
            done(
              keys.result.filter((key) =>
                String(key).includes("tanikun-e2ee-epoch-v1"),
              ).length,
            );
          };
          keys.onerror = () => fail(keys.error);
        };
        request.onerror = () => fail(request.error);
      });
      return { code, epochs: epoch };
    });
    assert.equal(result.code, "aborted");
    assert.equal(result.epochs, 0);
  });
});

test("recovers a missing handle row but preserves a durable compromise stop", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      await session.prepare({ syncTransport: worker.transport });
      // oxlint-disable-next-line unicorn/consistent-function-scoping
      const mutate = (storeName, update) =>
        new Promise((done, fail) => {
          const request = indexedDB.open("tanikun-e2ee", 1);
          request.onsuccess = () => {
            const database = request.result;
            const tx = database.transaction(storeName, "readwrite");
            const store = tx.objectStore(storeName);
            const all = store.getAll();
            const keys = store.getAllKeys();
            let ready = 0;
            const apply = () => {
              ready += 1;
              if (ready !== 2) return;
              for (const [index, row] of all.result.entries())
                store.put(update(row), keys.result[index]);
            };
            all.onsuccess = apply;
            keys.onsuccess = apply;
            tx.oncomplete = () => {
              database.close();
              done();
            };
            tx.onerror = () => fail(tx.error);
          };
          request.onerror = () => fail(request.error);
        });
      await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-e2ee", 1);
        request.onsuccess = () => {
          const database = request.result;
          const tx = database.transaction("keys", "readwrite");
          const store = tx.objectStore("keys");
          const keys = store.getAllKeys();
          keys.onsuccess = () => {
            for (const key of keys.result)
              if (String(key).includes("tanikun-e2ee-epoch-v1"))
                store.delete(key);
          };
          tx.oncomplete = () => {
            database.close();
            done();
          };
          tx.onerror = () => fail(tx.error);
        };
        request.onerror = () => fail(request.error);
      });
      await mutate("counters", (row) => ({ ...row, compromised: true }));
      const recovered = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      let code;
      try {
        await recovered.prepare({ syncTransport: worker.transport });
        code = "no_error";
      } catch (error) {
        code = error.code;
      }
      return { code };
    });
    assert.equal(result.code, "nonce_reuse");
  });
});

test("a losing epoch-1 conflict preserves a surviving claim", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const first = harness.createFakeWorker();
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: first.keyState,
        transport: first.transport,
      });
      await session.prepare({ syncTransport: first.transport });
      await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-e2ee", 1);
        request.onsuccess = () => {
          const database = request.result;
          const tx = database.transaction("keys", "readwrite");
          const store = tx.objectStore("keys");
          const keys = store.getAllKeys();
          keys.onsuccess = () => {
            for (const key of keys.result)
              if (String(key).includes("tanikun-e2ee-epoch-v1"))
                store.delete(key);
          };
          tx.oncomplete = () => {
            database.close();
            done();
          };
          tx.onerror = () => fail(tx.error);
        };
        request.onerror = () => fail(request.error);
      });
      const loser = harness.createFakeWorker();
      loser.state.conflictNext = true;
      loser.state.conflictState = (await first.keyState.get()).key_state;
      loser.keyState.get = async () => {
        const error = new Error("device_session_invalid");
        error.code = "device_session_invalid";
        error.status = 403;
        throw error;
      };
      const losing = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: loser.keyState,
        transport: loser.transport,
        deviceState: async () => "pending",
      });
      let code;
      try {
        await losing.prepare({ syncTransport: loser.transport });
        code = "no_error";
      } catch (error) {
        code = error.code;
      }
      const counters = await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-e2ee", 1);
        request.onsuccess = () => {
          const database = request.result;
          const tx = database.transaction("counters", "readonly");
          const all = tx.objectStore("counters").getAll();
          all.onsuccess = () => {
            database.close();
            done(all.result);
          };
          all.onerror = () => fail(all.error);
        };
        request.onerror = () => fail(request.error);
      });
      return { code, claims: counters.map((row) => row.claim) };
    });
    assert.equal(result.code, "device_pending");
    assert.deepEqual(result.claims, [true]);
  });
});

test("baseline-friendly reconciliation retains an oversized legacy change", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      await session.prepare({ syncTransport: worker.transport });
      const oversizedId = "6".repeat(64);
      const smallId = "7".repeat(64);
      globalThis.Automerge = {
        decodeChange: (bytes) => ({
          hash:
            bytes.length > 1_000 ? oversizedId : harness.decoder.decode(bytes),
        }),
      };
      const replaced = [];
      const entries = [
        {
          change_id: oversizedId,
          envelope: { crypto_algorithm: "none" },
          replace: async () => {},
        },
        {
          change_id: smallId,
          envelope: { crypto_algorithm: "none" },
          replace: async (envelope) => replaced.push(envelope),
        },
      ];
      const outcome = await session.reconcileOutbox({
        entries,
        localChanges: [harness.encoder.encode(smallId)],
        mergedCursor: 0,
      });
      // Replace the oversized local change with a real cap-exceeding buffer.
      const big = new Uint8Array(262129);
      const outcome2 = await session.reconcileOutbox({
        entries: [
          {
            change_id: oversizedId,
            envelope: { crypto_algorithm: "none" },
            replace: async () => {},
          },
        ],
        localChanges: [big],
        mergedCursor: 0,
      });
      return { outcome, outcome2, replaced: replaced.length };
    });
    assert.equal(result.outcome.reencoded, 1);
    assert.equal(result.outcome.missing, 1);
    assert.equal(result.outcome.oversized.length, 0);
    assert.equal(result.outcome2.oversized[0].length, 64);
    assert.equal(result.replaced, 1);
  });
});

test("keeps the exact pending initialization through an aborted POST and a truncated 200", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      const original = worker.keyState.initialize.bind(worker.keyState);
      let mode = "abort";
      worker.keyState.initialize = async (documentId, body) => {
        if (mode === "abort") {
          await original(documentId, body).catch(() => {});
          const error = new Error("aborted");
          error.name = "AbortError";
          throw error;
        }
        if (mode === "truncated") {
          await original(documentId, body).catch(() => {});
          const error = new Error("malformed_response");
          error.code = "malformed_response";
          error.status = 200;
          throw error;
        }
        return original(documentId, body);
      };
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
        deviceState: async () => "pending",
      });
      let aborted;
      try {
        await session.prepare({ syncTransport: worker.transport });
        aborted = "no_error";
      } catch (error) {
        aborted = error.code;
      }
      const pendingAfterAbort = await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-e2ee", 1);
        request.onsuccess = () => {
          const database = request.result;
          const tx = database.transaction("grants", "readonly");
          const all = tx.objectStore("grants").getAll();
          all.onsuccess = () => {
            database.close();
            done(all.result.filter((row) => row.body !== undefined).length);
          };
          all.onerror = () => fail(all.error);
        };
        request.onerror = () => fail(request.error);
      });
      mode = "truncated";
      let truncated;
      try {
        await session.prepare({ syncTransport: worker.transport });
        truncated = "no_error";
      } catch (error) {
        truncated = error.code;
      }
      mode = "ok";
      const recovered = await session.prepare({
        syncTransport: worker.transport,
      });
      const bodies = worker.state.initCalls.map((body) => JSON.stringify(body));
      return {
        aborted,
        truncated,
        pendingAfterAbort,
        recovered: recovered.kind,
        bodies,
      };
    });
    assert.equal(result.aborted, "key_not_initialized");
    assert.equal(result.pendingAfterAbort, 1);
    assert.equal(result.truncated, "key_not_initialized");
    assert.ok(["ready", "initialized"].includes(result.recovered));
    assert.equal(new Set(result.bodies).size, 1);
  });
});

test("retains the pending request when local finalization fails after commit", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      const original = worker.keyState.initialize.bind(worker.keyState);
      let tamper = true;
      worker.keyState.initialize = async (documentId, body) => {
        const response = await original(documentId, body);
        if (tamper) {
          tamper = false;
          return {
            ...response,
            confirmation: {
              ...response.confirmation,
              mac: harness.encodeBase64Url(new Uint8Array(32).fill(0x99)),
            },
          };
        }
        return response;
      };
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
        deviceState: async () => "pending",
      });
      let first;
      try {
        await session.prepare({ syncTransport: worker.transport });
        first = "no_error";
      } catch (error) {
        first = error.code;
      }
      const pending = await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-e2ee", 1);
        request.onsuccess = () => {
          const database = request.result;
          const tx = database.transaction("grants", "readonly");
          const all = tx.objectStore("grants").getAll();
          all.onsuccess = () => {
            database.close();
            done(all.result.filter((row) => row.body !== undefined).length);
          };
          all.onerror = () => fail(all.error);
        };
        request.onerror = () => fail(request.error);
      });
      const recovered = await session.prepare({
        syncTransport: worker.transport,
      });
      return { first, pending, recovered: recovered.kind };
    });
    assert.equal(result.first, "key_not_confirmed");
    assert.equal(result.pending, 1);
    assert.ok(["ready", "initialized"].includes(result.recovered));
  });
});

test("a definitive rejection clears the stale prepared encryption handle", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      await session.prepare({ syncTransport: worker.transport });
      worker.state.callerState = "revoked";
      let rejection;
      try {
        await session.prepare({ syncTransport: worker.transport });
        rejection = "no_error";
      } catch (error) {
        rejection = error.code;
      }
      let afterCode;
      try {
        await session.envelopeFor(harness.encoder.encode("x"), {
          changeId: "9".repeat(64),
        });
        afterCode = "no_error";
      } catch (error) {
        afterCode = error.code;
      }
      return { rejection, after: afterCode };
    });
    assert.equal(result.rejection, "device_revoked");
    assert.equal(result.after, "key_not_initialized");
  });
});

test("honors transport timeouts and an already-aborted signal", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      // oxlint-disable-next-line unicorn/consistent-function-scoping
      const hanging = () =>
        new Promise((_resolve, reject) => {
          setTimeout(() => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          }, 5);
        });
      const short = harness.createKeyStateTransport({
        baseUrl: location.origin,
        fetch: hanging,
        timeoutMs: 10,
        getCsrfToken: () => "C".repeat(43),
      });
      let timedOut;
      try {
        await short.get("11111111-1111-4111-8111-111111111111");
        timedOut = "no_error";
      } catch (error) {
        timedOut = error.code;
      }
      const controller = new AbortController();
      controller.abort();
      let preAborted;
      try {
        await short.get("11111111-1111-4111-8111-111111111111", {
          signal: controller.signal,
        });
        preAborted = "no_error";
      } catch (error) {
        preAborted = error.code;
      }
      const device = harness.createDeviceHttpTransport({
        baseUrl: location.origin,
        documentId: "11111111-1111-4111-8111-111111111111",
        fetch: hanging,
        timeoutMs: 10,
      });
      let deviceTimeout;
      try {
        await device.state("11111111-1111-4111-8111-111111111111", "x");
        deviceTimeout = "no_error";
      } catch (error) {
        deviceTimeout = error.code;
      }
      return { timedOut, preAborted, deviceTimeout };
    });
    assert.equal(result.timedOut, "aborted");
    assert.equal(result.preAborted, "aborted");
    assert.equal(result.deviceTimeout, "aborted");
  });
});

test("binds the initialization response to the caller device and epoch", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      const original = worker.keyState.initialize.bind(worker.keyState);
      worker.keyState.initialize = async (documentId, body) => {
        const response = await original(documentId, body);
        return {
          ...response,
          key_state: { ...response.key_state, active_key_version: 2 },
        };
      };
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
        deviceState: async () => "pending",
      });
      let code;
      try {
        await session.prepare({ syncTransport: worker.transport });
        code = "no_error";
      } catch (error) {
        code = error.code;
      }
      const epochs = await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-e2ee", 1);
        request.onsuccess = () => {
          const database = request.result;
          const tx = database.transaction("keys", "readonly");
          const keys = tx.objectStore("keys").getAllKeys();
          keys.onsuccess = () => {
            database.close();
            done(
              keys.result.filter((key) =>
                String(key).includes("tanikun-e2ee-epoch-v1"),
              ).length,
            );
          };
          keys.onerror = () => fail(keys.error);
        };
        request.onerror = () => fail(request.error);
      });
      return { code, epochs };
    });
    assert.equal(result.code, "malformed_response");
    assert.equal(result.epochs, 0);
  });
});

test("stops when a surviving own wrap has no nonce counter", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      await session.prepare({ syncTransport: worker.transport });
      // oxlint-disable-next-line unicorn/consistent-function-scoping
      const clearStores = (names) =>
        new Promise((done, fail) => {
          const request = indexedDB.open("tanikun-e2ee", 1);
          request.onsuccess = () => {
            const database = request.result;
            const tx = database.transaction(names, "readwrite");
            for (const name of names) {
              const store = tx.objectStore(name);
              const keys = store.getAllKeys();
              keys.onsuccess = () => {
                for (const key of keys.result) {
                  if (String(key).includes("tanikun-e2ee-epoch-v1"))
                    store.delete(key);
                  if (String(key).includes("tanikun-e2ee-counter-v1"))
                    store.delete(key);
                }
              };
            }
            tx.oncomplete = () => {
              database.close();
              done();
            };
            tx.onerror = () => fail(tx.error);
          };
          request.onerror = () => fail(request.error);
        });
      await clearStores(["keys", "counters"]);
      const recovered = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      let code;
      try {
        await recovered.prepare({ syncTransport: worker.transport });
        code = "no_error";
      } catch (error) {
        code = error.code;
      }
      return { code };
    });
    assert.equal(result.code, "nonce_counter_lost");
  });
});

test("rejects a zero-cursor staging response below the shared floor before POST", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker({ prefix: 0 });
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      let code;
      try {
        await session.prepare({
          syncTransport: worker.transport,
          observedHighWater: 5,
        });
        code = "no_error";
      } catch (error) {
        code = error.code;
      }
      return { code, posts: worker.state.initCalls.length };
    });
    assert.equal(result.code, "rollback");
    assert.equal(result.posts, 0);
  });
});

test("resumes an interrupted multi-page sealed-prefix staging", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker({ prefix: 3 });
      const pulls = [];
      let failed = false;
      worker.state.pullOverride = ({ after: cursorAfter, state }) => {
        pulls.push(cursorAfter);
        if (cursorAfter === 0 && !failed) {
          return {
            kind: "pulled",
            document_id: scope.documentId,
            changes: state.rows.slice(0, 2),
            next_cursor: 2,
            has_more: true,
            cursor: 3,
          };
        }
        if (cursorAfter === 2 && !failed) {
          failed = true;
          return {
            kind: "rate_limited",
            code: "rate_limited",
            retryable: true,
            retry_after: 3,
          };
        }
        if (cursorAfter === 2) {
          return {
            kind: "pulled",
            document_id: scope.documentId,
            changes: [state.rows[2]],
            next_cursor: 3,
            has_more: false,
            cursor: 3,
          };
        }
        throw Object.assign(new Error("rate_limited"), {
          code: "rate_limited",
          status: 429,
        });
      };
      const first = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      let code;
      let retryAfter;
      try {
        await first.prepare({ syncTransport: worker.transport });
        code = "no_error";
      } catch (error) {
        code = error.code;
        retryAfter = error.retryAfter;
      }
      pulls.length = 0;
      const third = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      const ready = await third.prepare({ syncTransport: worker.transport });
      return { code, retryAfter, ready: ready.kind, pulls };
    });
    assert.equal(result.code, "rate_limited");
    assert.equal(result.retryAfter, 3);
    assert.ok(["initialized", "ready"].includes(result.ready));
    assert.equal(result.pulls[0], 2);
  });
});

test("rejects a regressed cursor on a later staging page", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker({ prefix: 3 });
      let call = 0;
      worker.state.pullOverride = ({ state }) => {
        call += 1;
        return call === 1
          ? {
              kind: "pulled",
              document_id: scope.documentId,
              changes: [state.rows[0]],
              next_cursor: 1,
              has_more: true,
              cursor: 3,
            }
          : {
              kind: "malformed_response",
              retryable: false,
              code: "malformed_response",
              cursor: 1,
              observedCursor: 1,
            };
      };
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      let code;
      try {
        await session.prepare({ syncTransport: worker.transport });
        code = "no_error";
      } catch (error) {
        code = error.code;
      }
      return { code };
    });
    assert.equal(result.code, "rollback");
  });
});

test("keeps an accepted staging high-water when the session recheck fails", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker({ prefix: 3 });
      let pulls = 0;
      worker.state.pullOverride = ({ after: cursorAfter, state }) => {
        pulls += 1;
        return {
          kind: "pulled",
          document_id: scope.documentId,
          changes: state.rows.filter(
            (row) => row.server_sequence > cursorAfter,
          ),
          next_cursor: 3,
          has_more: false,
          cursor: 3,
        };
      };
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
        verifySession: async () => {
          if (pulls > 0)
            throw Object.assign(new Error("reauth"), {
              code: "reauth_required",
            });
        },
      });
      let code;
      try {
        await session.prepare({ syncTransport: worker.transport });
        code = "no_error";
      } catch (error) {
        code = error.code;
      }
      const prefix = await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-e2ee", 1);
        request.onsuccess = () => {
          const database = request.result;
          const tx = database.transaction("grants", "readonly");
          const all = tx.objectStore("grants").getAll();
          all.onsuccess = () => {
            database.close();
            done(all.result.find((row) => row.complete === false));
          };
          all.onerror = () => fail(all.error);
        };
        request.onerror = () => fail(request.error);
      });
      return { code, cursor: prefix?.observedHighWater };
    });
    assert.equal(result.code, "reauth_required");
    assert.equal(result.cursor, 3);
  });
});

test("the timeout fetch rejects only through the supplied abort signal", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      // oxlint-disable-next-line unicorn/consistent-function-scoping
      const waitForAbort = (_url, options) =>
        new Promise((_resolve, reject) => {
          if (options.signal.aborted) {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
            return;
          }
          options.signal.addEventListener(
            "abort",
            () => {
              const error = new Error("aborted");
              error.name = "AbortError";
              reject(error);
            },
            { once: true },
          );
        });
      const short = harness.createKeyStateTransport({
        baseUrl: location.origin,
        fetch: waitForAbort,
        timeoutMs: 10,
        getCsrfToken: () => "C".repeat(43),
      });
      let timedOut;
      try {
        await short.get("11111111-1111-4111-8111-111111111111");
        timedOut = "no_error";
      } catch (error) {
        timedOut = error.code;
      }
      const controller = new AbortController();
      controller.abort();
      let preAborted;
      try {
        await short.get("11111111-1111-4111-8111-111111111111", {
          signal: controller.signal,
        });
        preAborted = "no_error";
      } catch (error) {
        preAborted = error.code;
      }
      return { timedOut, preAborted };
    });
    assert.equal(result.timedOut, "aborted");
    assert.equal(result.preAborted, "aborted");
  });
});

test("binds the returned epoch version, not just the key state row", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      const original = worker.keyState.initialize.bind(worker.keyState);
      worker.keyState.initialize = async (documentId, body) => {
        const response = await original(documentId, body);
        return { ...response, epoch: { ...response.epoch, key_version: 2 } };
      };
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
        deviceState: async () => "pending",
      });
      let code;
      try {
        await session.prepare({ syncTransport: worker.transport });
        code = "no_error";
      } catch (error) {
        code = error.code;
      }
      return { code };
    });
    assert.equal(result.code, "key_not_confirmed");
  });
});

test("a durable pending request wins over a committed GET state", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      const original = worker.keyState.initialize.bind(worker.keyState);
      let failFinalize = true;
      worker.keyState.initialize = async (documentId, body) => {
        const response = await original(documentId, body);
        if (failFinalize) {
          failFinalize = false;
          return {
            ...response,
            confirmation: {
              ...response.confirmation,
              mac: harness.encodeBase64Url(new Uint8Array(32).fill(0x88)),
            },
          };
        }
        return response;
      };
      const first = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
        deviceState: async () => "pending",
      });
      try {
        await first.prepare({ syncTransport: worker.transport });
      } catch {}
      const callsBefore = worker.state.initCalls.length;
      // No deviceState callback now: the committed GET would otherwise be
      // adopted, but the exact pending body must be retried first.
      const second = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      const ready = await second.prepare({ syncTransport: worker.transport });
      return {
        before: callsBefore,
        after: worker.state.initCalls.length,
        ready: ready.kind,
      };
    });
    assert.equal(result.after, result.before + 1);
    assert.ok(["ready", "initialized"].includes(result.ready));
  });
});

test("rejects a confirmation bound to another epoch", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      const original = worker.keyState.initialize.bind(worker.keyState);
      worker.keyState.initialize = async (documentId, body) => {
        const response = await original(documentId, body);
        return {
          ...response,
          confirmation: { ...response.confirmation, key_version: 2 },
        };
      };
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
        deviceState: async () => "pending",
      });
      let code;
      try {
        await session.prepare({ syncTransport: worker.transport });
        code = "no_error";
      } catch (error) {
        code = error.code;
      }
      return { code };
    });
    assert.equal(result.code, "key_not_confirmed");
  });
});

test("the ABA timeout covers reading the response body", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      // oxlint-disable-next-line unicorn/consistent-function-scoping
      const fetch = (_url, options) =>
        Promise.resolve({
          status: 200,
          ok: true,
          headers: new Headers({ "Content-Type": "application/json" }),
          json: () =>
            new Promise((_resolve, reject) => {
              if (options.signal.aborted) {
                reject(new DOMException("Aborted", "AbortError"));
                return;
              }
              options.signal.addEventListener(
                "abort",
                () => reject(new DOMException("Aborted", "AbortError")),
                { once: true },
              );
            }),
        });
      const transport = harness.createKeyStateTransport({
        baseUrl: location.origin,
        fetch,
        timeoutMs: 10,
        getCsrfToken: () => "C".repeat(43),
      });
      let code;
      try {
        await transport.get("11111111-1111-4111-8111-111111111111");
        code = "no_error";
      } catch (error) {
        code = error.code;
      }
      return { code };
    });
    assert.equal(result.code, "aborted");
  });
});

test("clear during a credential read cannot publish a device or prepared slot", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      let release;
      const gate = new Promise((resolveGate) => {
        release = resolveGate;
      });
      let entered;
      const started = new Promise((resolveStarted) => {
        entered = resolveStarted;
      });
      const original = deviceStore.readCredential.bind(deviceStore);
      const wrappedStore = {
        ...deviceStore,
        readCredential: async (value) => {
          entered();
          await gate;
          return original(value);
        },
      };
      const session = harness.createE2eeSession({
        scope,
        deviceStore: wrappedStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      const pending = session.prepare({ syncTransport: worker.transport });
      await started;
      session.clear();
      release();
      let code;
      try {
        await pending;
        code = "no_error";
      } catch (error) {
        code = error.code;
      }
      let afterCode;
      try {
        await session.envelopeFor(harness.encoder.encode("x"), {
          changeId: "a".repeat(64),
        });
        afterCode = "no_error";
      } catch (error) {
        afterCode = error.code;
      }
      return { code, after: afterCode, state: session.status().state };
    });
    assert.equal(result.code, "aborted");
    assert.equal(result.after, "key_not_initialized");
    assert.equal(result.state, "unprepared");
  });
});

test("authenticates the roster before persisting an adopted own wrap", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      await session.prepare({ syncTransport: worker.transport });
      await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-e2ee", 1);
        request.onsuccess = () => {
          const database = request.result;
          const tx = database.transaction("keys", "readwrite");
          const store = tx.objectStore("keys");
          const keys = store.getAllKeys();
          keys.onsuccess = () => {
            for (const key of keys.result)
              if (String(key).includes("tanikun-e2ee-epoch-v1"))
                store.delete(key);
          };
          tx.oncomplete = () => {
            database.close();
            done();
          };
          tx.onerror = () => fail(tx.error);
        };
        request.onerror = () => fail(request.error);
      });
      worker.state.membership = {
        ...worker.state.membership,
        mac: harness.encodeBase64Url(new Uint8Array(32).fill(0x77)),
      };
      const adopted = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      let code;
      try {
        await adopted.prepare({ syncTransport: worker.transport });
        code = "no_error";
      } catch (error) {
        code = error.code;
      }
      const epochs = await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-e2ee", 1);
        request.onsuccess = () => {
          const database = request.result;
          const tx = database.transaction("keys", "readonly");
          const keys = tx.objectStore("keys").getAllKeys();
          keys.onsuccess = () => {
            database.close();
            done(
              keys.result.filter((key) =>
                String(key).includes("tanikun-e2ee-epoch-v1"),
              ).length,
            );
          };
          keys.onerror = () => fail(keys.error);
        };
        request.onerror = () => fail(request.error);
      });
      return { code, epochs };
    });
    assert.equal(result.code, "membership_unverified");
    assert.equal(result.epochs, 0);
  });
});

test("keeps a pending init through a 429 and completes the exact read-back", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
        deviceState: async () => "pending",
      });
      worker.state.lossNext = true;
      let first;
      try {
        await session.prepare({ syncTransport: worker.transport });
        first = "no_error";
      } catch (error) {
        first = error.code;
      }
      const original = worker.keyState.initialize.bind(worker.keyState);
      worker.keyState.initialize = async () => {
        throw Object.assign(new Error("rate_limited"), {
          status: 429,
          code: "rate_limited",
          retryAfter: 2,
        });
      };
      let second;
      try {
        await session.prepare({ syncTransport: worker.transport });
        second = "no_error";
      } catch (error) {
        second = error.code;
      }
      const pending = await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-e2ee", 1);
        request.onsuccess = () => {
          const database = request.result;
          const tx = database.transaction("grants", "readonly");
          const all = tx.objectStore("grants").getAllKeys();
          all.onsuccess = () => {
            database.close();
            done(
              all.result.filter((key) => String(key).includes("init")).length,
            );
          };
          all.onerror = () => fail(all.error);
        };
        request.onerror = () => fail(request.error);
      });
      worker.keyState.initialize = original;
      const ready = await session.prepare({ syncTransport: worker.transport });
      return { first, second, pending, ready: ready.kind };
    });
    assert.equal(result.first, "key_not_initialized");
    assert.equal(result.second, "rate_limited");
    assert.equal(result.pending, 1);
    assert.equal(result.ready, "initialized");
  });
});
test("keeps a pending init through a 403 recent-auth and completes the exact read-back", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
        deviceState: async () => "pending",
      });
      worker.state.lossNext = true;
      let first;
      try {
        await session.prepare({ syncTransport: worker.transport });
        first = "no_error";
      } catch (error) {
        first = error.code;
      }
      const original = worker.keyState.initialize.bind(worker.keyState);
      worker.keyState.initialize = async () => {
        throw Object.assign(new Error("recent_auth_required"), {
          status: 403,
          code: "recent_auth_required",
        });
      };
      let second;
      try {
        await session.prepare({ syncTransport: worker.transport });
        second = "no_error";
      } catch (error) {
        second = error.code;
      }
      const pending = await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-e2ee", 1);
        request.onsuccess = () => {
          const database = request.result;
          const tx = database.transaction("grants", "readonly");
          const all = tx.objectStore("grants").getAllKeys();
          all.onsuccess = () => {
            database.close();
            done(
              all.result.filter((key) => String(key).includes("init")).length,
            );
          };
          all.onerror = () => fail(all.error);
        };
        request.onerror = () => fail(request.error);
      });
      worker.keyState.initialize = original;
      const ready = await session.prepare({ syncTransport: worker.transport });
      return { first, second, pending, ready: ready.kind };
    });
    assert.equal(result.first, "key_not_initialized");
    assert.equal(result.second, "recent_auth_required");
    assert.equal(result.pending, 1);
    assert.equal(result.ready, "initialized");
  });
});

test("prepare rejects a rolled-back counter before uploading a queued backlog", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      await session.prepare({ syncTransport: worker.transport });
      // Simulate a pre-encrypted outbox backlog.
      await session.envelopeFor(harness.encoder.encode("queued"), {
        changeId: "a".repeat(64),
      });
      await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-e2ee", 1);
        request.onsuccess = () => {
          const database = request.result;
          const tx = database.transaction("counters", "readwrite");
          const store = tx.objectStore("counters");
          const all = store.getAll();
          const keys = store.getAllKeys();
          let ready = 0;
          const apply = () => {
            ready += 1;
            if (ready !== 2) return;
            store.put(
              { ...all.result[0], counter: 0, highWater: 1 },
              keys.result[0],
            );
          };
          all.onsuccess = apply;
          keys.onsuccess = apply;
          tx.oncomplete = () => {
            database.close();
            done();
          };
          tx.onerror = () => fail(tx.error);
        };
        request.onerror = () => fail(request.error);
      });
      const retried = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      let code;
      try {
        await retried.prepare({ syncTransport: worker.transport });
        code = "no_error";
      } catch (error) {
        code = error.code;
      }
      return { code, pulls: worker.state.pullOverride ? 1 : 0 };
    });
    assert.equal(result.code, "nonce_counter_lost");
  });
});

test("a plain definitive maintenance error aborts an in-flight envelope", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      let release;
      const gate = new Promise((resolveGate) => {
        release = resolveGate;
      });
      let entered;
      const started = new Promise((resolveStarted) => {
        entered = resolveStarted;
      });
      const cryptoProxy = {
        getRandomValues: (array) => crypto.getRandomValues(array),
        subtle: new Proxy(crypto.subtle, {
          get(target, property) {
            if (property === "encrypt")
              return async (...args) => {
                entered();
                await gate;
                return target.encrypt(...args);
              };
            const value = target[property];
            return typeof value === "function" ? value.bind(target) : value;
          },
        }),
      };
      let sabotage = false;
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
        crypto: cryptoProxy,
        verifySession: async () => {
          if (sabotage)
            throw Object.assign(new Error("device_revoked"), {
              code: "device_revoked",
            });
        },
      });
      await session.prepare({ syncTransport: worker.transport });
      const inflight = session.envelopeFor(harness.encoder.encode("queued"), {
        changeId: "b".repeat(64),
      });
      await started;
      sabotage = true;
      worker.keyState.get = async () => {
        throw Object.assign(new Error("device_revoked"), {
          status: 403,
          code: "device_revoked",
        });
      };
      let prepareCode;
      try {
        await session.prepare({ syncTransport: worker.transport });
        prepareCode = "no_error";
      } catch (error) {
        prepareCode = error.code;
      }
      release();
      let envelopeCode;
      try {
        await inflight;
        envelopeCode = "no_error";
      } catch (error) {
        envelopeCode = error.code;
      }
      return { prepareCode, envelopeCode };
    });
    assert.equal(result.prepareCode, "device_revoked");
    assert.equal(result.envelopeCode, "aborted");
  });
});

test("installs a pending epoch-1 read-back reissued as enrollment", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker({ prefix: 3 });
      const device = await deviceStore.readDevice(scope);
      const epoch = await harness.createEpochRecords(crypto, {
        documentId: scope.documentId,
        device: { deviceId: device.deviceId, publicKey: device.publicKey },
      });
      const { sealedPrefixDigest } = await import("/e2ee-sync.js");
      const digest = await sealedPrefixDigest(crypto, {
        documentId: scope.documentId,
        cutoff: 3,
        changeIds: worker.state.changeIds,
      });
      worker.state.callerState = "active";
      worker.state.keyState = {
        document_id: scope.documentId,
        active_key_version: 1,
        roster_hash: epoch.rosterHash,
        plaintext_cutoff_seq: 3,
        plaintext_prefix_digest: digest,
        write_paused: false,
        pending_cutover: false,
        rotation_id: "",
        updated_at: Date.now(),
      };
      worker.state.epoch = {
        document_id: scope.documentId,
        key_version: 1,
        created_at: Date.now(),
        closed_at: null,
        change_count: 0,
        roster_hash: epoch.rosterHash,
        share_count: 1,
      };
      worker.state.wrap = epoch.wrap;
      worker.state.membership = epoch.membership;
      worker.state.confirmation = await harness.sealConfirmation(crypto, {
        confirmationKey: epoch.confirmationKey,
        record: {
          ...epoch.confirmation,
          context: "enrollment",
          plaintext_cutoff_seq: 3,
          plaintext_prefix_digest: digest,
        },
      });
      const pendingStore = harness.createE2eeStore({ indexedDB, crypto });
      await pendingStore.writePendingInit(scope, {
        version: 1,
        body: {
          roster_hash: epoch.rosterHash,
          plaintext_prefix_digest: digest,
          expected_cutoff: 3,
          wrap: epoch.wrap,
          membership: epoch.membership,
          confirmation: epoch.confirmation,
        },
        createdAt: Date.now(),
      });
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      const ready = await session.prepare({ syncTransport: worker.transport });
      return { ready: ready.kind, posts: worker.state.initCalls.length };
    });
    assert.equal(result.ready, "initialized");
    assert.equal(result.posts, 1);
  });
});

test("a fence rejection at the durable write boundary stops prepare", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
        fence: async () => {
          throw Object.assign(new Error("stale_account"), {
            code: "stale_account",
          });
        },
      });
      let code;
      try {
        await session.prepare({ syncTransport: worker.transport });
        code = "no_error";
      } catch (error) {
        code = error.code;
      }
      const counts = await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-e2ee", 1);
        request.onsuccess = () => {
          const database = request.result;
          const tx = database.transaction(["keys", "counters"], "readonly");
          const keys = tx.objectStore("keys").getAllKeys();
          const counters = tx.objectStore("counters").getAllKeys();
          let ready = 0;
          const finish = () => {
            ready += 1;
            if (ready !== 2) return;
            database.close();
            done({
              keys: keys.result.length,
              counters: counters.result.length,
            });
          };
          keys.onsuccess = finish;
          counters.onsuccess = finish;
        };
        request.onerror = () => fail(request.error);
      });
      return { code, counts };
    });
    assert.equal(result.code, "stale_account");
    assert.ok(result.counts.keys <= 1);
    assert.equal(result.counts.counters, 0);
  });
});

test("a failed GET completes the bound-session check before repair", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      let getCalls = 0;
      worker.keyState.get = async () => {
        getCalls += 1;
        throw Object.assign(new Error("device_session_invalid"), {
          status: 403,
          code: "device_session_invalid",
        });
      };
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
        deviceState: async () => "active",
        verifySession: async () => {
          if (getCalls > 0)
            throw Object.assign(new Error("account_changed"), {
              code: "account_changed",
            });
        },
      });
      let code;
      try {
        await session.prepare({ syncTransport: worker.transport });
        code = "no_error";
      } catch (error) {
        code = error.code;
      }
      return { code };
    });
    assert.equal(result.code, "account_changed");
  });
});

test("a failed pending POST checks the bound session before deleting it", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      let sabotage = false;
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
        deviceState: async () => "pending",
        verifySession: async () => {
          if (sabotage)
            throw Object.assign(new Error("account_changed"), {
              code: "account_changed",
            });
        },
      });
      worker.state.lossNext = true;
      try {
        await session.prepare({ syncTransport: worker.transport });
      } catch {}
      worker.keyState.initialize = async () => {
        throw Object.assign(new Error("device_session_invalid"), {
          status: 403,
          code: "device_session_invalid",
        });
      };
      sabotage = true;
      let code;
      try {
        await session.prepare({ syncTransport: worker.transport });
        code = "no_error";
      } catch (error) {
        code = error.code;
      }
      const pending = await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-e2ee", 1);
        request.onsuccess = () => {
          const database = request.result;
          const tx = database.transaction("grants", "readonly");
          const all = tx.objectStore("grants").getAllKeys();
          all.onsuccess = () => {
            database.close();
            done(
              all.result.filter((key) => String(key).includes("init")).length,
            );
          };
          all.onerror = () => fail(all.error);
        };
        request.onerror = () => fail(request.error);
      });
      return { code, pending };
    });
    assert.equal(result.code, "account_changed");
    assert.equal(result.pending, 1);
  });
});

test("pending read-back stops on a surviving rolled-back counter", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      const first = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      await first.prepare({ syncTransport: worker.transport });
      const pendingStore = harness.createE2eeStore({ indexedDB, crypto });
      await pendingStore.writePendingInit(scope, {
        version: 1,
        body: {
          roster_hash: worker.state.keyState.roster_hash,
          plaintext_prefix_digest:
            worker.state.keyState.plaintext_prefix_digest,
          expected_cutoff: worker.state.keyState.plaintext_cutoff_seq,
          wrap: worker.state.wrap,
          membership: worker.state.membership,
          confirmation: worker.state.confirmation,
        },
        createdAt: Date.now(),
      });
      await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-e2ee", 1);
        request.onsuccess = () => {
          const database = request.result;
          const tx = database.transaction("counters", "readwrite");
          const store = tx.objectStore("counters");
          const all = store.getAll();
          const keys = store.getAllKeys();
          let ready = 0;
          const apply = () => {
            ready += 1;
            if (ready !== 2) return;
            store.put(
              { ...all.result[0], counter: 0, highWater: 1 },
              keys.result[0],
            );
          };
          all.onsuccess = apply;
          keys.onsuccess = apply;
          tx.oncomplete = () => {
            database.close();
            done();
          };
          tx.onerror = () => fail(tx.error);
        };
        request.onerror = () => fail(request.error);
      });
      const retried = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      let code;
      try {
        await retried.prepare({ syncTransport: worker.transport });
        code = "no_error";
      } catch (error) {
        code = error.code;
      }
      return { code, state: retried.status().state };
    });
    assert.equal(result.code, "nonce_counter_lost");
    assert.equal(result.state, "unprepared");
  });
});
test("pending read-back stops on a surviving compromised counter", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      const first = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      await first.prepare({ syncTransport: worker.transport });
      const pendingStore = harness.createE2eeStore({ indexedDB, crypto });
      await pendingStore.writePendingInit(scope, {
        version: 1,
        body: {
          roster_hash: worker.state.keyState.roster_hash,
          plaintext_prefix_digest:
            worker.state.keyState.plaintext_prefix_digest,
          expected_cutoff: worker.state.keyState.plaintext_cutoff_seq,
          wrap: worker.state.wrap,
          membership: worker.state.membership,
          confirmation: worker.state.confirmation,
        },
        createdAt: Date.now(),
      });
      await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-e2ee", 1);
        request.onsuccess = () => {
          const database = request.result;
          const tx = database.transaction("counters", "readwrite");
          const store = tx.objectStore("counters");
          const all = store.getAll();
          const keys = store.getAllKeys();
          let ready = 0;
          const apply = () => {
            ready += 1;
            if (ready !== 2) return;
            store.put({ ...all.result[0], compromised: true }, keys.result[0]);
          };
          all.onsuccess = apply;
          keys.onsuccess = apply;
          tx.oncomplete = () => {
            database.close();
            done();
          };
          tx.onerror = () => fail(tx.error);
        };
        request.onerror = () => fail(request.error);
      });
      const retried = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      let code;
      try {
        await retried.prepare({ syncTransport: worker.transport });
        code = "no_error";
      } catch (error) {
        code = error.code;
      }
      return { code, state: retried.status().state };
    });
    assert.equal(result.code, "nonce_reuse");
    assert.equal(result.state, "unprepared");
  });
});

test("a pending read-back receiving 403 device_revoked deletes the slot", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
        deviceState: async () => "pending",
      });
      worker.state.lossNext = true;
      try {
        await session.prepare({ syncTransport: worker.transport });
      } catch {}
      worker.keyState.initialize = async () => {
        throw Object.assign(new Error("device_revoked"), {
          status: 403,
          code: "device_revoked",
        });
      };
      let code;
      try {
        await session.prepare({ syncTransport: worker.transport });
        code = "no_error";
      } catch (error) {
        code = error.code;
      }
      const pending = await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-e2ee", 1);
        request.onsuccess = () => {
          const database = request.result;
          const tx = database.transaction("grants", "readonly");
          const all = tx.objectStore("grants").getAllKeys();
          all.onsuccess = () => {
            database.close();
            done(
              all.result.filter((key) => String(key).includes("init")).length,
            );
          };
          all.onerror = () => fail(all.error);
        };
        request.onerror = () => fail(request.error);
      });
      return { code, pending };
    });
    assert.equal(result.code, "device_revoked");
    assert.equal(result.pending, 0);
  });
});

test("nonce reservation enforces claim and nonnegative high-water", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      await session.prepare({ syncTransport: worker.transport });
      // oxlint-disable-next-line unicorn/consistent-function-scoping
      const mutate = (update) =>
        new Promise((done, fail) => {
          const request = indexedDB.open("tanikun-e2ee", 1);
          request.onsuccess = () => {
            const database = request.result;
            const tx = database.transaction("counters", "readwrite");
            const store = tx.objectStore("counters");
            const all = store.getAll();
            const keys = store.getAllKeys();
            let ready = 0;
            const apply = () => {
              ready += 1;
              if (ready !== 2) return;
              store.put(update(all.result[0]), keys.result[0]);
            };
            all.onsuccess = apply;
            keys.onsuccess = apply;
            tx.oncomplete = () => {
              database.close();
              done();
            };
            tx.onerror = () => fail(tx.error);
          };
          request.onerror = () => fail(request.error);
        });
      const codeFor = async () => {
        try {
          await session.envelopeFor(harness.encoder.encode("x"), {
            changeId: "a".repeat(64),
          });
          return "no_error";
        } catch (error) {
          return error.code;
        }
      };
      await mutate((current) => ({ ...current, claim: false }));
      const claimCode = await codeFor();
      await mutate((current) => ({
        ...current,
        claim: true,
        highWater: -1,
      }));
      const highWaterCode = await codeFor();
      return { claimCode, highWaterCode };
    });
    assert.equal(result.claimCode, "nonce_counter_lost");
    assert.equal(result.highWaterCode, "nonce_counter_lost");
  });
});

test("repairs a credential failure and retries the exact pending read-back", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      let repaired = 0;
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
        deviceState: async () => "pending",
        refreshDevice: async () => {
          repaired += 1;
        },
      });
      worker.state.lossNext = true;
      try {
        await session.prepare({ syncTransport: worker.transport });
      } catch {}
      const original = worker.keyState.initialize.bind(worker.keyState);
      let rejected = false;
      worker.keyState.initialize = async (documentId, body, options) => {
        if (!rejected) {
          rejected = true;
          throw Object.assign(new Error("device_session_invalid"), {
            status: 403,
            code: "device_session_invalid",
          });
        }
        return original(documentId, body, options);
      };
      const ready = await session.prepare({ syncTransport: worker.transport });
      return {
        ready: ready.kind,
        repaired,
        rejections: worker.state.initCalls.length,
      };
    });
    assert.equal(result.ready, "initialized");
    assert.ok(result.repaired >= 1);
    assert.equal(result.rejections, 2);
  });
});

test("a post-renewal second GET surfaces an intervening identity change", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker();
      let getCalls = 0;
      let repaired = 0;
      worker.keyState.get = async () => {
        getCalls += 1;
        throw Object.assign(new Error("device_session_invalid"), {
          status: 403,
          code: "device_session_invalid",
        });
      };
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
        deviceState: async () => "active",
        refreshDevice: async () => {
          repaired += 1;
        },
        verifySession: async () => {
          if (getCalls >= 2)
            throw Object.assign(new Error("account_changed"), {
              code: "account_changed",
            });
        },
      });
      let code;
      try {
        await session.prepare({ syncTransport: worker.transport });
        code = "no_error";
      } catch (error) {
        code = error.code;
      }
      return { code, getCalls, repaired };
    });
    assert.equal(result.code, "account_changed");
    assert.equal(result.getCalls, 2);
    assert.ok(result.repaired >= 1);
  });
});

test("a stale pending cutoff is cleared and replaced by a fresh prefix", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker({ prefix: 3 });
      const first = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
        deviceState: async () => "pending",
      });
      worker.state.lossNext = true;
      try {
        await first.prepare({ syncTransport: worker.transport });
      } catch {}
      // The server advanced while the exact response was lost, and the
      // committed key-state row is no longer present for the stale read-back.
      worker.state.keyState = null;
      worker.state.cutoff = 4;
      const extra = "4".repeat(64);
      worker.state.changeIds.push(extra);
      worker.state.rows.push(harness.noneRow(4, extra));
      const ready = await first.prepare({ syncTransport: worker.transport });
      return {
        ready: ready.kind,
        cutoffs: worker.state.initCalls.map((body) => body.expected_cutoff),
      };
    });
    assert.ok(["initialized", "ready"].includes(result.ready));
    assert.equal(result.cutoffs.length, 3);
    assert.deepEqual(result.cutoffs, [3, 3, 4]);
  });
});

test("real coordinator and prepare retain a real AES backlog on counter rollback", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const doc = globalThis.Automerge.from({
        text: JSON.stringify({
          version: 1,
          catalogue: [],
          offerings: [],
          enrollments: [],
          overrides: [],
          custom_course_ids: [],
          custom_categories: [],
          program_id: "fictional",
          next_custom_course_number: 1,
        }),
      });
      const changeBytes = globalThis.Automerge.getAllChanges(doc)[0];
      const changeId = globalThis.Automerge.decodeChange(changeBytes).hash;
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker({ prefix: 0 });
      const session = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      await session.prepare({ syncTransport: worker.transport });
      const envelope = await session.envelopeFor(changeBytes, { changeId });
      const syncScope = `${scope.accountHandle}|${scope.apiOrigin}|${scope.documentId}`;
      const syncStore = globalThis.tanikunSyncStore.createSyncStore({
        indexedDB,
      });
      await syncStore.enqueue(syncScope, [
        { change_id: changeId, envelope, order: 0 },
      ]);
      const beforeEnvelope = await syncStore.listOutbox(syncScope);
      await new Promise((done, fail) => {
        const request = indexedDB.open("tanikun-e2ee", 1);
        request.onsuccess = () => {
          const database = request.result;
          const tx = database.transaction("counters", "readwrite");
          const store = tx.objectStore("counters");
          const all = store.getAll();
          const keys = store.getAllKeys();
          let ready = 0;
          const apply = () => {
            ready += 1;
            if (ready !== 2) return;
            store.put(
              { ...all.result[0], counter: 0, highWater: 1 },
              keys.result[0],
            );
          };
          all.onsuccess = apply;
          keys.onsuccess = apply;
          tx.oncomplete = () => {
            database.close();
            done();
          };
          tx.onerror = () => fail(tx.error);
        };
        request.onerror = () => fail(request.error);
      });
      const retried = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      let pushes = 0;
      const transport = {
        ...worker.transport,
        async push() {
          pushes += 1;
          return {
            kind: "pushed",
            document_id: scope.documentId,
            cursor: 1,
            accepted: [],
          };
        },
      };
      const coordinator =
        globalThis.tanikunSyncCoordinator.createSyncCoordinator({
          storage: {
            async load() {},
            snapshot: () => null,
            changes: () => [changeBytes],
            validateText: () => true,
          },
          transport,
          documentId: scope.documentId,
          apiOrigin: scope.apiOrigin,
          accountHandle: scope.accountHandle,
          syncStore,
          metadataStore: {
            async read() {
              return {
                syncVersion: 1,
                mergedCursor: 0,
                observedHighWater: 0,
              };
            },
          },
          locks: null,
          sleep: async () => {},
          random: () => 0,
          e2eeFactory: () => retried,
        });
      const outcome = await coordinator.sync();
      const afterEnvelope = await syncStore.listOutbox(syncScope);
      return {
        code: outcome.code,
        kind: outcome.kind,
        pushes,
        same: JSON.stringify(beforeEnvelope) === JSON.stringify(afterEnvelope),
        ciphertext: beforeEnvelope[0].envelope.crypto_algorithm,
      };
    });
    assert.equal(result.kind, "error");
    assert.equal(result.code, "nonce_counter_lost");
    assert.equal(result.pushes, 0);
    assert.equal(result.same, true);
    assert.equal(result.ciphertext, "AES-256-GCM");
  });
});

test("a cutoff conflict restart preserves the durable observed floor", async () => {
  await withPage(async (page) => {
    const result = await page.evaluate(async () => {
      const { deviceStore, scope } = await harness.prepareDevice();
      const worker = harness.createFakeWorker({ prefix: 3 });
      const store = harness.createE2eeStore({ indexedDB, crypto });
      const first = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
        deviceState: async () => "pending",
      });
      await first.prepare({
        syncTransport: worker.transport,
        observedHighWater: 3,
      });
      const existing = await store.readPrefix(scope);
      await store.writePrefix(scope, { ...existing, observedHighWater: 8 });
      await store.writePendingInit(scope, {
        version: 1,
        body: {
          roster_hash: worker.state.keyState.roster_hash,
          plaintext_prefix_digest:
            worker.state.keyState.plaintext_prefix_digest,
          expected_cutoff: worker.state.keyState.plaintext_cutoff_seq,
          wrap: worker.state.wrap,
          membership: worker.state.membership,
          confirmation: worker.state.confirmation,
        },
        createdAt: Date.now(),
      });
      worker.state.keyState = null;
      worker.state.cutoff = 4;
      const extra = "4".repeat(64);
      worker.state.changeIds.push(extra);
      worker.state.rows.push(harness.noneRow(4, extra));
      worker.state.pullOverride = () => {
        throw Object.assign(new Error("offline"), {
          code: "offline",
          status: 0,
        });
      };
      const second = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      let offline;
      try {
        await second.prepare({
          syncTransport: worker.transport,
          observedHighWater: 3,
        });
        offline = "no_error";
      } catch (error) {
        offline = error.code;
      }
      const durable = await store.readPrefix(scope);
      worker.state.pullOverride = () => ({
        kind: "pulled",
        document_id: scope.documentId,
        changes: [],
        next_cursor: 0,
        has_more: false,
        cursor: 0,
      });
      const third = harness.createE2eeSession({
        scope,
        deviceStore,
        keyState: worker.keyState,
        transport: worker.transport,
      });
      let regressed;
      try {
        await third.prepare({
          syncTransport: worker.transport,
          observedHighWater: 3,
        });
        regressed = "no_error";
      } catch (error) {
        regressed = error.code;
      }
      return { offline, floor: durable.observedHighWater, regressed };
    });
    assert.equal(result.offline, "offline");
    assert.equal(result.floor, 8);
    assert.equal(result.regressed, "rollback");
  });
});

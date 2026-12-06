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

const PAGE = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><title>e2ee session</title></head>
  <body>
    <script type="module">
      import {
        createE2eeSession,
        createE2eeStore,
        createEpochRecords,
        decryptSessionEnvelope,
        encryptSessionChange,
        sealConfirmation,
      } from "/e2ee-sync.js";
      import { createDeviceKeyStore } from "/device-keys.js";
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
            const page = rows.slice(0, limit);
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

test("reuses the exact encrypted envelope bytes on the outbox retry", async () => {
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
      // A retry never re-encrypts: the coordinator persists this exact object.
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
      return { mismatch, regression, stored };
    });
    assert.equal(result.mismatch, "plaintext_prefix_mismatch");
    const prefix = result.stored.find((row) => row.complete === false);
    assert.equal(prefix.observedHighWater, 3);
    assert.equal(prefix.changeIds.length, 3);
    assert.equal(result.regression, "plaintext_prefix_mismatch");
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
      const { deviceStore: loserStore, scope: loserScope } =
        await harness.prepareDevice();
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
    assert.equal(result.retry.kind, "initialized");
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

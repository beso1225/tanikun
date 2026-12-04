/*
 * Phase 6 crypto spike in workerd with a real D1 binding.
 *
 * The spike proves that the existing envelope v1 metadata, canonical AAD, and
 * decoded payload cap carry real AES-256-GCM ciphertext without a wire change,
 * that the canonical envelope round-trips through D1, and that the Worker-side
 * failure surface stops at structure. It adds no product route, migration, key
 * storage, server-side decrypt, or tag verification.
 */

import { applyD1Migrations, env, reset } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";

import * as contract from "../../../packages/sync-contract/contract.mjs";
import {
  SYNC_LIMITS,
  SyncError,
  bytesToBase64,
  validateStoredEnvelope,
} from "../../../packages/sync-contract/contract.mjs";
import {
  CRYPTO_SPIKE,
  CryptoSpikeError,
  base64Bytes,
  buildEnvelope,
  changeAad,
  createDocumentKey,
  encryptChange,
  validateSpikeEnvelope,
} from "../../../spikes/crypto/crypto-spike.mjs";
import { createChangeRepository } from "../repositories/changes.mjs";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const documentId = "11111111-1111-4111-8111-111111111111";
const otherDocumentId = "22222222-2222-4222-8222-222222222222";
const changeId = "a".repeat(64);
const otherChangeId = "c".repeat(64);

async function captured(operation) {
  return operation().then(
    () => {
      throw new Error("Expected the operation to fail");
    },
    (reason) => reason,
  );
}

async function expectSyncError(operation, expected) {
  const error = await captured(operation);
  expect(error).toBeInstanceOf(SyncError);
  expect(error).toMatchObject(expected);
  expect(error.message).toBe(expected.code);
  expect(error.cause).toBeUndefined();
}

async function realEnvelope({
  key = null,
  document = documentId,
  change = changeId,
  keyVersion = 1,
  plaintext = encoder.encode("phase 6 spike plaintext"),
} = {}) {
  const documentKey = key ?? (await createDocumentKey());
  const { envelope } = await encryptChange({
    key: documentKey,
    documentId: document,
    changeId: change,
    keyVersion,
    plaintext,
  });
  return envelope;
}

// Bypass the client budget to test the contract and storage caps with real
// ciphertext that is one byte over. Only this spike test creates such bytes.
async function unboundedEnvelope(size, { keyVersion = 1 } = {}) {
  const key = await createDocumentKey();
  const plaintext = new Uint8Array(size).fill(7);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const payload = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: nonce,
        additionalData: changeAad(documentId, changeId, keyVersion),
        tagLength: 128,
      },
      key,
      plaintext,
    ),
  );
  return buildEnvelope({ documentId, changeId, keyVersion, nonce, payload });
}

async function seeded(options = {}) {
  const repository = createChangeRepository(env.DB, {
    newDocumentId: () => documentId,
    ...options,
  });
  await repository.bootstrap("dev-alice");
  return repository;
}

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

it("encrypts a real AES-256-GCM envelope and reconstructs ADR-0013's canonical AAD", async () => {
  const envelope = await realEnvelope();
  const validated = validateSpikeEnvelope(envelope, documentId);

  expect(envelope.crypto_algorithm).toBe("AES-256-GCM");
  expect(envelope.envelope_version).toBe(1);
  expect(envelope.key_version).toBe(1);
  expect(base64Bytes(envelope.nonce)).toHaveLength(12);
  expect(validated.nonce).toEqual(base64Bytes(envelope.nonce));
  expect(validated.payload).toEqual(base64Bytes(envelope.payload));
  expect(validated.payload).toHaveLength(
    encoder.encode("phase 6 spike plaintext").length + 16,
  );
  expect(decoder.decode(validated.canonical)).toBe(
    JSON.stringify([
      documentId,
      changeId,
      1,
      "base64",
      "AES-256-GCM",
      1,
      envelope.nonce,
      [1, documentId, changeId, 1, 1],
      envelope.payload,
    ]),
  );
  const canonical = JSON.parse(decoder.decode(validated.canonical));
  expect(canonical[7]).toEqual(
    JSON.parse(decoder.decode(changeAad(documentId, changeId, 1))),
  );
});

it("round-trips the canonical envelope through D1 without changing its bytes", async () => {
  const repository = await seeded();
  const envelope = await realEnvelope();

  const accepted = await repository.append("dev-alice", documentId, [envelope]);
  expect(accepted).toEqual({
    document_id: documentId,
    accepted: [{ change_id: changeId, server_sequence: 1 }],
    cursor: 1,
  });
  const page = await repository.pull("dev-alice", documentId);
  expect(page.changes).toEqual([{ ...envelope, server_sequence: 1 }]);
  validateStoredEnvelope(page.changes[0], documentId);
  expect(
    await repository.lookupChange("dev-alice", documentId, changeId),
  ).toEqual({ ...envelope, server_sequence: 1 });

  const stored = await env.DB.prepare(
    "SELECT payload, nonce, envelope FROM changes WHERE document_id = ?1 AND change_id = ?2",
  )
    .bind(documentId, changeId)
    .first();
  expect(new Uint8Array(stored?.payload)).toEqual(
    base64Bytes(envelope.payload),
  );
  expect(new Uint8Array(stored?.nonce)).toEqual(base64Bytes(envelope.nonce));
  expect(decoder.decode(new Uint8Array(stored?.envelope))).toBe(
    JSON.stringify([
      documentId,
      changeId,
      1,
      "base64",
      "AES-256-GCM",
      1,
      envelope.nonce,
      [1, documentId, changeId, 1, 1],
      envelope.payload,
    ]),
  );

  // Retrying the exact stored bytes is idempotent, including the ciphertext.
  expect(await repository.append("dev-alice", documentId, [envelope])).toEqual(
    accepted,
  );
});

it("rejects structurally invalid envelopes before any write", async () => {
  const valid = await realEnvelope();
  const without = (key) => {
    const copy = structuredClone(valid);
    delete copy[key];
    return copy;
  };
  const cases = [
    without("nonce"),
    { ...valid, extra: true },
    { ...valid, crypto_algorithm: "AES-128-GCM" },
    { ...valid, envelope_version: 2 },
    { ...valid, payload_encoding: "base64url" },
    { ...valid, key_version: 0, aad: { ...valid.aad, key_version: 0 } },
    { ...valid, aad: { ...valid.aad, change_id: otherChangeId } },
    {
      ...valid,
      nonce: bytesToBase64(new Uint8Array(16)),
    },
    { ...valid, payload: bytesToBase64(new Uint8Array(16)) },
    { ...valid, payload: "not base64!" },
    { ...valid, payload: "" },
  ];
  for (const envelope of cases) {
    await expectSyncError(
      async () => validateSpikeEnvelope(envelope, documentId),
      { code: "malformed_request" },
    );
  }

  const repository = await seeded();
  for (const envelope of cases) {
    await expectSyncError(
      () => repository.append("dev-alice", documentId, [envelope]),
      { code: "malformed_request" },
    );
  }
  expect((await repository.pull("dev-alice", documentId)).cursor).toBe(0);
});

it("holds the 262128/262144 decoded payload cap with real ciphertext", async () => {
  const fits = await unboundedEnvelope(CRYPTO_SPIKE.plaintextBytes);
  expect(CRYPTO_SPIKE.plaintextBytes).toBe(262128);
  expect(CRYPTO_SPIKE.payloadBytes).toBe(262144);
  expect(SYNC_LIMITS.maxPayloadBytes).toBe(262144);
  expect(base64Bytes(fits.payload)).toHaveLength(262144);
  expect(validateSpikeEnvelope(fits, documentId).payload).toHaveLength(262144);

  const repository = await seeded();
  expect(
    await repository.append("dev-alice", documentId, [fits]),
  ).toMatchObject({ cursor: 1 });

  const exceeds = await unboundedEnvelope(CRYPTO_SPIKE.plaintextBytes + 1);
  expect(base64Bytes(exceeds.payload)).toHaveLength(262145);
  await expectSyncError(
    async () => validateSpikeEnvelope(exceeds, documentId),
    { code: "request_too_large" },
  );
  await expectSyncError(
    () => repository.append("dev-alice", documentId, [exceeds]),
    { code: "request_too_large" },
  );
  expect((await repository.pull("dev-alice", documentId)).cursor).toBe(1);

  // The D1 CHECK is an independent byte-length guard, not tag verification.
  const inserted = await captured(() =>
    env.DB.prepare(
      "INSERT INTO changes (document_id, seq, change_id, payload, envelope_version, crypto_alg, key_version, nonce, envelope, created_at) VALUES (?1, ?2, ?3, ?4, 1, 'AES-256-GCM', 1, ?5, ?6, 0)",
    )
      .bind(
        documentId,
        2,
        otherChangeId,
        base64Bytes(exceeds.payload),
        crypto.getRandomValues(new Uint8Array(12)),
        new Uint8Array([1]),
      )
      .run(),
  );
  expect(inserted).toBeInstanceOf(Error);
  expect(
    await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM changes WHERE document_id = ?1",
    )
      .bind(documentId)
      .first(),
  ).toEqual({ count: 1 });
});

it("rejects an unknown or future key version as an unsupported epoch", async () => {
  const future = await realEnvelope({ keyVersion: 2 });
  const validated = await captured(async () => {
    validateSpikeEnvelope(future, documentId);
  });
  expect(validated).toBeInstanceOf(CryptoSpikeError);
  expect(validated).toMatchObject({ code: "unsupported_key_version" });

  // The shared envelope validator only requires a positive safe integer, so
  // the epoch policy has to be an explicit Phase 6 decision, not a wire change.
  const contractValidated = contract.validateEnvelope(future, documentId);
  expect(contractValidated.nonce).toHaveLength(12);
  expect(contractValidated.payload).toHaveLength(
    encoder.encode("phase 6 spike plaintext").length + 16,
  );

  const zero = { ...(await realEnvelope()), key_version: 0 };
  zero.aad = { ...zero.aad, key_version: 0 };
  await expectSyncError(async () => validateSpikeEnvelope(zero, documentId), {
    code: "malformed_request",
  });
});

it("detects a nonce reused by another change against stored D1 rows", async () => {
  const repository = await seeded();
  const first = await realEnvelope();
  await repository.append("dev-alice", documentId, [first]);

  // A second, differently keyed change that reuses the stored nonce. The
  // server has no nonce history and accepts it, which is why the client nonce
  // counter and the per-epoch budget are the actual controls.
  const reuse = await realEnvelope({
    change: otherChangeId,
    plaintext: encoder.encode("reused nonce plaintext"),
  });
  expect(
    await repository.append("dev-alice", documentId, [
      { ...reuse, nonce: first.nonce },
    ]),
  ).toMatchObject({ cursor: 2 });

  const rows = await env.DB.prepare(
    "SELECT change_id FROM changes WHERE document_id = ?1 AND nonce = ?2 ORDER BY seq",
  )
    .bind(documentId, base64Bytes(first.nonce))
    .all();
  expect(rows.results.map((row) => row.change_id)).toEqual([
    changeId,
    otherChangeId,
  ]);
  expect(rows.results.filter((row) => row.change_id !== otherChangeId)).toEqual(
    [{ change_id: changeId }],
  );
});

it("accepts a wrong key, a modified ciphertext, and a modified tag without decrypting", async () => {
  const repository = await seeded();
  const encryptedWithOtherKey = await realEnvelope({
    key: await createDocumentKey(),
  });
  const tampered = structuredClone(
    await realEnvelope({ change: otherChangeId }),
  );
  const bytes = base64Bytes(tampered.payload);
  bytes[0] ^= 0xff;
  tampered.payload = bytesToBase64(bytes);

  // Structural validation and storage pass for bytes that a client cannot
  // decrypt. No server-side decrypt or tag verification is added, so the
  // Worker cannot detect a wrong key.
  expect(contract.validateEnvelope(tampered, documentId).payload).toHaveLength(
    bytes.length,
  );
  await expect(
    repository.append("dev-alice", documentId, [
      encryptedWithOtherKey,
      tampered,
    ]),
  ).resolves.toMatchObject({ cursor: 2 });
  const page = await repository.pull("dev-alice", documentId);
  expect(page.changes.map((entry) => entry.payload)).toEqual([
    encryptedWithOtherKey.payload,
    bytesToBase64(bytes),
  ]);

  // The same bytes fail to decrypt with the document key, which is the
  // client-side check the Worker cannot perform.
  const documentKey = await createDocumentKey();
  expect(
    await captured(() =>
      crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: base64Bytes(tampered.nonce),
          additionalData: changeAad(documentId, otherChangeId, 1),
          tagLength: 128,
        },
        documentKey,
        bytes,
      ),
    ),
  ).toBeInstanceOf(Error);

  const exported = Object.keys(contract);
  expect(
    exported.filter((name) => /decrypt|verify|subtle|unwrap/iu.test(name)),
  ).toEqual([]);
});

it("validates a stored pull envelope but rejects a foreign document ID", async () => {
  const repository = await seeded();
  const envelope = await realEnvelope();
  await repository.append("dev-alice", documentId, [envelope]);
  const page = await repository.pull("dev-alice", documentId);
  const stored = page.changes[0];
  expect(validateStoredEnvelope(stored, documentId).server_sequence).toBe(1);
  expect(
    await captured(async () => validateStoredEnvelope(stored, otherDocumentId)),
  ).toBeInstanceOf(SyncError);
  expect(
    await captured(async () =>
      validateStoredEnvelope({ ...stored, key_version: 3 }, documentId),
    ),
  ).toBeInstanceOf(SyncError);
});

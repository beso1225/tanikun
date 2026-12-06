import { applyD1Migrations, env, reset } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";

import {
  createChangeRepository,
  createSessionChangeRepository,
} from "../repositories/changes.mjs";
import { createKeyStateRepository } from "../repositories/key-state.mjs";
import {
  aesEnvelope,
  b64url,
  bytes,
  captureError,
  countRows,
  createDevice,
  deviceA,
  documentId,
  fixture,
  foreignOwnerId,
  hexId,
  initializeEpochOne,
  noneEnvelope,
  ownerId,
  seedAccount,
  seedDocument,
} from "./e2ee-fixtures.mts";

const sessionRepository = () =>
  createSessionChangeRepository(env.DB, { now: () => 1_767_225_600_100 });
const devRepository = () =>
  createChangeRepository(env.DB, { now: () => 1_767_225_600_200 });
const keyStateRepository = () =>
  createKeyStateRepository(env.DB, { now: () => 1_767_225_600_000 });

async function seededSession({ noneRows = 3 } = {}) {
  await seedAccount();
  await seedDocument({ noneRows, lastSeq: noneRows });
  await createDevice({ device: deviceA });
  await initializeEpochOne({ cutoff: noneRows });
  return { noneRows };
}

async function documentCursor() {
  const row = await env.DB.prepare(
    "SELECT last_seq FROM documents WHERE id = ?1",
  )
    .bind(documentId)
    .first();
  return row.last_seq;
}

async function epochCounter(keyVersion) {
  const row = await env.DB.prepare(
    "SELECT change_count FROM document_epochs WHERE document_id = ?1 AND key_version = ?2",
  )
    .bind(documentId, keyVersion)
    .first();
  return row.change_count;
}

async function changeCount() {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM changes WHERE document_id = ?1",
  )
    .bind(documentId)
    .first();
  return row.count;
}

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

it("makes a session log read-only until epoch-1 key state exists, including legacy replays", async () => {
  await seedAccount();
  await seedDocument({ noneRows: 1, lastSeq: 1 });
  const repository = sessionRepository();
  const legacy = noneEnvelope({ changeId: hexId(1) });
  for (const changes of [
    [legacy],
    [aesEnvelope({ changeId: "b".repeat(64), nonceFill: 1 })],
  ]) {
    await expect(
      repository.append(ownerId, documentId, changes),
    ).rejects.toMatchObject({ code: "key_not_initialized" });
  }
  expect(await documentCursor()).toBe(1);
  expect(await changeCount()).toBe(1);
});

it("accepts a legacy byte-equal duplicate but rejects new plaintext after initialization", async () => {
  await seededSession({ noneRows: 1 });
  const repository = sessionRepository();
  const legacy = noneEnvelope({ changeId: hexId(1) });
  expect(await repository.append(ownerId, documentId, [legacy])).toMatchObject({
    cursor: 1,
    accepted: [{ change_id: legacy.change_id, server_sequence: 1 }],
  });
  expect(await epochCounter(1)).toBe(0);
  await expect(
    repository.append(ownerId, documentId, [
      noneEnvelope({ changeId: "c".repeat(64) }),
    ]),
  ).rejects.toMatchObject({ code: "plaintext_not_allowed" });
  expect(await documentCursor()).toBe(1);
});

it("accepts AES changes, treats exact retries as duplicates, and conflicts on a changed envelope", async () => {
  await seededSession();
  const repository = sessionRepository();
  const change = aesEnvelope({ changeId: "d".repeat(64), nonceFill: 2 });
  const first = await repository.append(ownerId, documentId, [change]);
  expect(first.accepted).toEqual([
    { change_id: change.change_id, server_sequence: 4 },
  ]);
  expect(first.cursor).toBe(4);
  expect(await epochCounter(1)).toBe(1);
  const retry = await repository.append(ownerId, documentId, [change]);
  expect(retry).toEqual(first);
  expect(await epochCounter(1)).toBe(1);
  expect(await countRows("session_change_nonces")).toBe(1);
  expect(await changeCount()).toBe(4);
  await expect(
    repository.append(ownerId, documentId, [
      { ...change, payload: btoa("different ciphertext bytes") },
    ]),
  ).rejects.toMatchObject({ code: "change_conflict" });
  expect(await epochCounter(1)).toBe(1);
});

it("rejects an unknown or future epoch before any write", async () => {
  await seededSession();
  const repository = sessionRepository();
  for (const keyVersion of [2, 99]) {
    await expect(
      repository.append(ownerId, documentId, [
        aesEnvelope({
          changeId: `9${keyVersion}`.padEnd(64, "0"),
          nonceFill: keyVersion,
          keyVersion,
        }),
      ]),
    ).rejects.toMatchObject({ code: "epoch_unknown" });
  }
  expect(await documentCursor()).toBe(3);
  expect(await changeCount()).toBe(3);
  expect(await epochCounter(1)).toBe(0);
});

it("rejects a new retired-epoch change while accepting its committed duplicate", async () => {
  await seededSession();
  const repository = sessionRepository();
  const change = aesEnvelope({ changeId: "e".repeat(64), nonceFill: 3 });
  await repository.append(ownerId, documentId, [change]);
  await keyStateRepository().advanceEpoch(ownerId, documentId, {
    expectedActiveKeyVersion: 1,
    expectedRotationId: "",
    expectedRosterHash: b64url(bytes(0x11, 32)),
    keyVersion: 2,
    rotationId: fixture.identifiers.rotation_id,
    rosterHash: b64url(bytes(0x33, 32)),
  });
  const duplicate = await repository.append(ownerId, documentId, [change]);
  expect(duplicate.accepted).toEqual([
    { change_id: change.change_id, server_sequence: 4 },
  ]);
  expect(await epochCounter(1)).toBe(1);
  await expect(
    repository.append(ownerId, documentId, [
      aesEnvelope({ changeId: "f".repeat(64), nonceFill: 4, keyVersion: 1 }),
    ]),
  ).rejects.toMatchObject({ code: "epoch_superseded" });
  expect(await documentCursor()).toBe(4);
  // The nonce index and reuse rule are per (document, epoch), so the new epoch
  // may reuse a random 12-byte nonce that a retired epoch already stored.
  const nextEpoch = await repository.append(ownerId, documentId, [
    aesEnvelope({ changeId: "f".repeat(64), nonceFill: 3, keyVersion: 2 }),
  ]);
  expect(nextEpoch.accepted).toEqual([
    { change_id: "f".repeat(64), server_sequence: 5 },
  ]);
  expect(await epochCounter(2)).toBe(1);
  expect(await epochCounter(1)).toBe(1);
  expect(await countRows("session_change_nonces")).toBe(2);
});

it("rejects a distinct change that reuses a stored nonce, and serializes concurrent reuse", async () => {
  await seededSession();
  const repository = sessionRepository();
  const nonceFill = 5;
  const first = aesEnvelope({ changeId: "1".repeat(64), nonceFill });
  await repository.append(ownerId, documentId, [first]);
  expect(await countRows("session_change_nonces")).toBe(1);
  await expect(
    repository.append(ownerId, documentId, [
      aesEnvelope({ changeId: "2".repeat(64), nonceFill }),
    ]),
  ).rejects.toMatchObject({ code: "nonce_reuse" });
  expect(await documentCursor()).toBe(4);
  expect(await countRows("session_change_nonces")).toBe(1);

  const results = await Promise.allSettled([
    repository.append(ownerId, documentId, [
      aesEnvelope({ changeId: "3".repeat(64), nonceFill: 6 }),
    ]),
    repository.append(ownerId, documentId, [
      aesEnvelope({ changeId: "4".repeat(64), nonceFill: 6 }),
    ]),
  ]);
  expect(
    results.filter((result) => result.status === "fulfilled"),
  ).toHaveLength(1);
  expect(
    results.find((result) => result.status === "rejected").reason,
  ).toMatchObject({ code: "nonce_reuse" });
  expect(await documentCursor()).toBe(5);
  expect(await countRows("session_change_nonces")).toBe(2);
});

it("ranks a batch-wide conflict ahead of an earlier budget or policy error", async () => {
  await seededSession();
  const repository = sessionRepository();
  const existing = aesEnvelope({ changeId: "e".repeat(64), nonceFill: 20 });
  await repository.append(ownerId, documentId, [existing]);
  await env.DB.prepare(
    "UPDATE document_epochs SET change_count = 1073741824 WHERE document_id = ?1 AND key_version = 1",
  )
    .bind(documentId)
    .run();
  const conflict = { ...existing, payload: btoa("different ciphertext") };
  const budgetNew = aesEnvelope({ changeId: "1".repeat(64), nonceFill: 21 });
  const plaintextNew = noneEnvelope({ changeId: "2".repeat(64) });
  for (const batch of [
    [budgetNew, conflict],
    [conflict, budgetNew],
    [plaintextNew, conflict],
    [conflict, plaintextNew],
  ]) {
    await expect(
      repository.append(ownerId, documentId, batch),
    ).rejects.toMatchObject({ code: "change_conflict" });
    expect(await documentCursor()).toBe(4);
    expect(await changeCount()).toBe(4);
    expect(await countRows("session_change_nonces")).toBe(1);
  }
  expect(await epochCounter(1)).toBe(1073741824);
});

it("returns no-write duplicates for committed dev-bearer AES rows without a ledger", async () => {
  await seededSession();
  const envelope = aesEnvelope({
    changeId: "a1".padEnd(64, "0"),
    nonceFill: 40,
  });
  expect(
    await devRepository().append(ownerId, documentId, [envelope]),
  ).toMatchObject({ cursor: 4 });
  expect(await countRows("session_change_nonces")).toBe(0);

  // Active epoch, no ledger entry: the duplicate writes nothing and succeeds.
  expect(
    await sessionRepository().append(ownerId, documentId, [envelope]),
  ).toMatchObject({ cursor: 4 });
  expect(await countRows("session_change_nonces")).toBe(0);

  // Closed epoch, still no ledger entry: the duplicate remains a no-write 200.
  await keyStateRepository().advanceEpoch(ownerId, documentId, {
    expectedActiveKeyVersion: 1,
    expectedRotationId: "",
    expectedRosterHash: b64url(bytes(0x11, 32)),
    keyVersion: 2,
    rotationId: fixture.identifiers.rotation_id,
    rosterHash: b64url(bytes(0x33, 32)),
  });
  expect(
    await sessionRepository().append(ownerId, documentId, [envelope]),
  ).toMatchObject({ cursor: 4 });
  const unknownEpoch = aesEnvelope({
    changeId: "a2".padEnd(64, "0"),
    nonceFill: 43,
    keyVersion: 7,
  });
  expect(
    await devRepository().append(ownerId, documentId, [unknownEpoch]),
  ).toMatchObject({ cursor: 5 });
  expect(
    await sessionRepository().append(ownerId, documentId, [unknownEpoch]),
  ).toMatchObject({ cursor: 5 });
  expect(await countRows("session_change_nonces")).toBe(0);
  expect(await epochCounter(1)).toBe(0);
  expect(await epochCounter(2)).toBe(0);
});

it("ranks an intra-batch nonce collision ahead of the budget", async () => {
  await seededSession();
  const repository = sessionRepository();
  await env.DB.prepare(
    "UPDATE document_epochs SET change_count = 1073741824 WHERE document_id = ?1 AND key_version = 1",
  )
    .bind(documentId)
    .run();
  const first = aesEnvelope({ changeId: "b1".padEnd(64, "0"), nonceFill: 41 });
  const second = aesEnvelope({
    changeId: "b2".padEnd(64, "0"),
    nonceFill: 41,
  });
  for (const batch of [
    [first, second],
    [second, first],
  ]) {
    await expect(
      repository.append(ownerId, documentId, batch),
    ).rejects.toMatchObject({ code: "nonce_reuse" });
    expect(await documentCursor()).toBe(3);
    expect(await changeCount()).toBe(3);
    expect(await countRows("session_change_nonces")).toBe(0);
    expect(await epochCounter(1)).toBe(1073741824);
  }
});

it("returns not_found when an internal conflict and an ownership race coincide", async () => {
  await seededSession();
  await seedAccount(foreignOwnerId);
  const database = {
    prepare: (sql) => env.DB.prepare(sql),
    batch: async (statements) => {
      await env.DB.prepare("UPDATE documents SET owner_id = ?2 WHERE id = ?1")
        .bind(documentId, foreignOwnerId)
        .run();
      return env.DB.batch(statements);
    },
  };
  const repository = createSessionChangeRepository(database, {
    now: () => 1_767_225_600_100,
  });
  const change = aesEnvelope({ changeId: "b3".padEnd(64, "0"), nonceFill: 42 });
  await expect(
    repository.append(ownerId, documentId, [
      change,
      { ...change, payload: btoa("different ciphertext") },
    ]),
  ).rejects.toMatchObject({ code: "not_found" });
  expect(await changeCount()).toBe(3);
  expect(await countRows("session_change_nonces")).toBe(0);
});

it("rejects one request that carries two envelopes for one change id", async () => {
  await seededSession();
  const repository = sessionRepository();
  const change = aesEnvelope({ changeId: "3".repeat(64), nonceFill: 22 });
  await expect(
    repository.append(ownerId, documentId, [
      change,
      { ...change, payload: btoa("another ciphertext") },
    ]),
  ).rejects.toMatchObject({ code: "change_conflict" });
  expect(await documentCursor()).toBe(3);
  expect(await changeCount()).toBe(3);
  expect(await countRows("session_change_nonces")).toBe(0);
});

it("keeps the session append owner fence inside the batch", async () => {
  await seededSession();
  await seedAccount(foreignOwnerId);
  const database = {
    prepare: (sql) => env.DB.prepare(sql),
    batch: async (statements) => {
      await env.DB.prepare("UPDATE documents SET owner_id = ?2 WHERE id = ?1")
        .bind(documentId, foreignOwnerId)
        .run();
      return env.DB.batch(statements);
    },
  };
  const repository = createSessionChangeRepository(database, {
    now: () => 1_767_225_600_100,
  });
  await expect(
    repository.append(ownerId, documentId, [
      aesEnvelope({ changeId: "4".repeat(64), nonceFill: 23 }),
    ]),
  ).rejects.toMatchObject({ code: "not_found" });
  expect(await documentCursor()).toBe(3);
  expect(await changeCount()).toBe(3);
  expect(await countRows("session_change_nonces")).toBe(0);
  expect(await epochCounter(1)).toBe(0);
});

it("pauses new rows but still recovers exact duplicates", async () => {
  await seededSession();
  const repository = sessionRepository();
  const change = aesEnvelope({ changeId: "5".repeat(64), nonceFill: 7 });
  await repository.append(ownerId, documentId, [change]);
  await env.DB.prepare(
    "UPDATE document_key_state SET write_paused = 1, pending_cutover = 1 WHERE document_id = ?1",
  )
    .bind(documentId)
    .run();
  await expect(
    repository.append(ownerId, documentId, [
      aesEnvelope({ changeId: "6".repeat(64), nonceFill: 8 }),
    ]),
  ).rejects.toMatchObject({ code: "write_paused" });
  expect(await repository.append(ownerId, documentId, [change])).toMatchObject({
    cursor: 4,
  });
  expect(await epochCounter(1)).toBe(1);
  // none precedes pause.
  await expect(
    repository.append(ownerId, documentId, [
      noneEnvelope({ changeId: "7".repeat(64) }),
    ]),
  ).rejects.toMatchObject({ code: "plaintext_not_allowed" });
  // pause precedes an unknown epoch.
  await expect(
    repository.append(ownerId, documentId, [
      aesEnvelope({ changeId: "8".repeat(64), nonceFill: 9, keyVersion: 99 }),
    ]),
  ).rejects.toMatchObject({ code: "write_paused" });
});

it("keeps the ADR-0013 log-gap guard first, including for duplicate-only batches", async () => {
  await seededSession();
  const repository = sessionRepository();
  const change = aesEnvelope({ changeId: "9".repeat(64), nonceFill: 10 });
  await repository.append(ownerId, documentId, [change]);
  await env.DB.prepare("DELETE FROM changes WHERE document_id = ?1 AND seq = 2")
    .bind(documentId)
    .run();
  for (const changes of [
    [change],
    [aesEnvelope({ changeId: "a".repeat(64), nonceFill: 11 })],
  ]) {
    const error = await captureError(() =>
      repository.append(ownerId, documentId, changes),
    );
    expect(error).toMatchObject({ code: "log_gap", cursor: 4 });
  }
  expect(await changeCount()).toBe(3);
});

it("enforces the per-epoch accepted-change budget before any write", async () => {
  await seededSession();
  const repository = sessionRepository();
  const change = aesEnvelope({ changeId: "b".repeat(64), nonceFill: 12 });
  await repository.append(ownerId, documentId, [change]);
  await env.DB.prepare(
    "UPDATE document_epochs SET change_count = 1073741824 WHERE document_id = ?1 AND key_version = 1",
  )
    .bind(documentId)
    .run();
  await expect(
    repository.append(ownerId, documentId, [
      aesEnvelope({ changeId: "c".repeat(64), nonceFill: 13 }),
    ]),
  ).rejects.toMatchObject({ code: "epoch_budget_exhausted" });
  expect(await documentCursor()).toBe(4);
  expect(await repository.append(ownerId, documentId, [change])).toMatchObject({
    cursor: 4,
  });
});

it("rolls back a whole mixed batch and consumes no sequence", async () => {
  await seededSession();
  const repository = sessionRepository();
  const existing = aesEnvelope({ changeId: "d".repeat(64), nonceFill: 14 });
  await repository.append(ownerId, documentId, [existing]);
  const cases = [
    [
      aesEnvelope({ changeId: "e".repeat(64), nonceFill: 15 }),
      aesEnvelope({ changeId: "f".repeat(64), nonceFill: 14 }),
    ],
    [
      aesEnvelope({ changeId: "e".repeat(64), nonceFill: 16 }),
      noneEnvelope({ changeId: "a".repeat(64) }),
    ],
    [
      aesEnvelope({ changeId: "e".repeat(64), nonceFill: 17 }),
      aesEnvelope({ changeId: "b".repeat(64), nonceFill: 18, keyVersion: 99 }),
    ],
    [
      aesEnvelope({ changeId: "e".repeat(64), nonceFill: 19 }),
      { ...existing, payload: btoa("another ciphertext") },
    ],
  ];
  const expected = [
    "nonce_reuse",
    "plaintext_not_allowed",
    "epoch_unknown",
    "change_conflict",
  ];
  for (let index = 0; index < cases.length; index += 1) {
    await expect(
      repository.append(ownerId, documentId, cases[index]),
    ).rejects.toMatchObject({ code: expected[index] });
    expect(await documentCursor()).toBe(4);
    expect(await changeCount()).toBe(4);
  }
});

it("keeps dev-bearer append completely outside Phase 6 policy", async () => {
  await seedAccount();
  await seedDocument({ noneRows: 0, lastSeq: 0 });
  const repository = devRepository();
  const plaintext = noneEnvelope({ changeId: "a".repeat(64) });
  expect(
    await repository.append(ownerId, documentId, [plaintext]),
  ).toMatchObject({
    cursor: 1,
    accepted: [{ change_id: plaintext.change_id, server_sequence: 1 }],
  });
  // The Phase 4/5 path accepts a structurally valid AES envelope without any
  // key state, exactly as ADR-0014's local gate did.
  const encrypted = aesEnvelope({ changeId: "b".repeat(64), nonceFill: 1 });
  expect(
    await repository.append(ownerId, documentId, [encrypted]),
  ).toMatchObject({
    cursor: 2,
  });
  expect(await countRows("document_key_state")).toBe(0);
  expect(await countRows("document_epochs")).toBe(0);

  // Even after a session document is paused, dev-bearer writes are unchanged.
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await seededSession();
  const paused = devRepository();
  await env.DB.prepare(
    "UPDATE document_key_state SET write_paused = 1, pending_cutover = 1 WHERE document_id = ?1",
  )
    .bind(documentId)
    .run();
  const devPlaintext = noneEnvelope({ changeId: "c".repeat(64) });
  expect(
    await paused.append(ownerId, documentId, [devPlaintext]),
  ).toMatchObject({
    cursor: 4,
  });
  const unknownEpoch = aesEnvelope({
    changeId: "d".repeat(64),
    nonceFill: 2,
    keyVersion: 99,
  });
  expect(
    await paused.append(ownerId, documentId, [unknownEpoch]),
  ).toMatchObject({
    cursor: 5,
  });
  expect(await epochCounter(1)).toBe(0);
  expect(await countRows("document_key_state")).toBe(1);
});

it("accepts a dev-bearer AES nonce collision without touching the session ledger", async () => {
  await seedAccount();
  await seedDocument({ noneRows: 0, lastSeq: 0 });
  const repository = devRepository();
  const first = aesEnvelope({ changeId: "a".repeat(64), nonceFill: 24 });
  const second = aesEnvelope({ changeId: "b".repeat(64), nonceFill: 24 });
  expect(await repository.append(ownerId, documentId, [first])).toMatchObject({
    cursor: 1,
  });
  expect(await repository.append(ownerId, documentId, [second])).toMatchObject({
    cursor: 2,
  });
  expect(await changeCount()).toBe(2);
  expect(await countRows("session_change_nonces")).toBe(0);
  expect(await countRows("document_key_state")).toBe(0);
});

it("returns change_conflict for a different envelope under a retired epoch", async () => {
  await seededSession();
  const repository = sessionRepository();
  const change = aesEnvelope({ changeId: "c1".padEnd(64, "0"), nonceFill: 61 });
  await repository.append(ownerId, documentId, [change]);
  await keyStateRepository().advanceEpoch(ownerId, documentId, {
    expectedActiveKeyVersion: 1,
    expectedRotationId: "",
    expectedRosterHash: b64url(bytes(0x11, 32)),
    keyVersion: 2,
    rotationId: fixture.identifiers.rotation_id,
    rosterHash: b64url(bytes(0x33, 32)),
  });
  const before = await documentCursor();
  await expect(
    repository.append(ownerId, documentId, [
      { ...change, payload: btoa("different retired bytes") },
    ]),
  ).rejects.toMatchObject({ code: "change_conflict" });
  expect(await documentCursor()).toBe(before);
  expect(await changeCount()).toBe(before);
  expect(await epochCounter(1)).toBe(1);
});

it("rejects only a post-cutoff none row that belongs to the response page", async () => {
  await seededSession();
  const repository = sessionRepository();
  const encrypted = aesEnvelope({
    changeId: "d1".padEnd(64, "0"),
    nonceFill: 62,
  });
  await repository.append(ownerId, documentId, [encrypted]);
  const plaintextId = "d2".padEnd(64, "0");
  const canonical = new TextEncoder().encode(
    JSON.stringify([
      documentId,
      plaintextId,
      1,
      "base64",
      "none",
      0,
      null,
      [1, documentId, plaintextId, 1, 0],
      "AQIDBA==",
    ]),
  );
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO changes (document_id, seq, change_id, payload, envelope_version, crypto_alg, key_version, nonce, envelope, created_at) VALUES (?1, 5, ?2, x'01020304', 1, 'none', 0, NULL, ?3, 1)",
    ).bind(documentId, plaintextId, canonical),
    env.DB.prepare("UPDATE documents SET last_seq = 5 WHERE id = ?1").bind(
      documentId,
    ),
  ]);
  // The +1 lookahead row (seq 5) is post-cutoff plaintext, but the actual page
  // contains only the valid AES row at seq 4.
  const first = await repository.pull(ownerId, documentId, {
    after: 3,
    limit: 1,
  });
  expect(first.changes).toHaveLength(1);
  expect(first.changes[0].change_id).toBe(encrypted.change_id);
  await expect(
    repository.pull(ownerId, documentId, { after: 4, limit: 1 }),
  ).rejects.toMatchObject({ code: "plaintext_not_allowed" });
});

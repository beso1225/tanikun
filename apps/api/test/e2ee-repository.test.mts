import { applyD1Migrations, env, reset } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";

import { createDeviceRepository } from "../repositories/devices.mjs";
import { createKeyEnvelopeRepository } from "../repositories/key-envelopes.mjs";
import { createKeyStateRepository } from "../repositories/key-state.mjs";
import { createE2eeSideRecordRepository } from "../repositories/side-records.mjs";
import {
  NOW,
  b64url,
  bytes,
  candidateRow,
  captureError,
  confirmationFor,
  countRows,
  credentialOperationRow,
  createDevice,
  deviceA,
  deviceB,
  deviceC,
  digestText,
  documentId,
  fixture,
  foreignDocumentId,
  foreignOwnerId,
  grantId,
  initializeEpochOne,
  insertRow,
  membershipFor,
  ownerId,
  pairingId,
  pairingRow,
  recoveryChallengeRow,
  seedAccount,
  seedAccountAndDocument,
  seedDocument,
  selfWrap,
  snapshotRow,
  transitionFor,
} from "./e2ee-fixtures.mts";

const RAW_D1 = Symbol("rawD1");

const keyStateRepository = () =>
  createKeyStateRepository(env.DB, { now: () => NOW });
const deviceRepository = () =>
  createDeviceRepository(env.DB, { now: () => NOW });
const envelopeRepository = () =>
  createKeyEnvelopeRepository(env.DB, { now: () => NOW });
const sideRecordRepository = () =>
  createE2eeSideRecordRepository(env.DB, { now: () => NOW });

async function seededEpochOne() {
  await seedAccountAndDocument({ noneRows: 3, lastSeq: 3 });
  await createDevice({ device: deviceA });
  return initializeEpochOne({ cutoff: 3 });
}

function revokedTargetMembership(device, approver, macFill) {
  return membershipFor(device, {
    role: "enrolled",
    approver_device_id: approver,
    pairing_id: pairingId,
    mac: b64url(bytes(macFill, 32)),
  });
}

function enrolledMembership(approver, macFill = 0x92) {
  return membershipFor(deviceB, {
    role: "enrolled",
    approver_device_id: approver,
    pairing_id: pairingId,
    mac: b64url(bytes(macFill, 32)),
  });
}

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

it("registers only pending devices, is idempotent for the same key, and caps non-revoked devices", async () => {
  await seedAccount();
  const repository = deviceRepository();
  const created = await createDevice({ device: deviceA });
  expect(created).toMatchObject({
    deviceId: deviceA.device_id,
    ownerId: "dev-alice",
    state: "pending",
    keyAlgorithm: "ECDH-P-256",
    activatedAt: null,
    revokedAt: null,
    credentialRevision: 0,
    recoveryKeyRevision: 0,
  });
  expect(created.publicKey).toEqual(deviceA.public_key);
  expect(created.recoveryPublicKey).toEqual(deviceC.public_key);
  await expect(
    createDevice({
      owner: "missing-owner",
      device: {
        device_id: b64url(bytes(0x8f, 32)),
        public_key: deviceB.public_key,
      },
    }),
  ).rejects.toMatchObject({ code: "not_found" });

  expect(await createDevice({ device: deviceA })).toEqual(created);
  await expect(
    createDevice({ device: { ...deviceA, public_key: deviceB.public_key } }),
  ).rejects.toMatchObject({ code: "device_key_conflict" });

  const active = await repository.markDeviceActive(
    "dev-alice",
    deviceA.device_id,
  );
  expect(active.updated).toBe(true);
  expect(active.device).toMatchObject({
    state: "active",
    activatedAt: NOW,
  });
  expect(
    (await repository.markDeviceActive("dev-alice", deviceA.device_id)).updated,
  ).toBe(false);
  const revoked = await repository.markDeviceRevoked(
    "dev-alice",
    deviceA.device_id,
    { revokedAtKeyVersion: 1 },
  );
  expect(revoked.updated).toBe(true);
  expect(revoked.device).toMatchObject({
    state: "revoked",
    revokedAt: NOW,
    revokedAtKeyVersion: 1,
  });
  expect(await repository.listDevices("dev-alice")).toEqual([revoked.device]);

  for (let index = 1; index <= 10; index += 1) {
    const id = b64url(bytes(0x80 + index, 32));
    await createDevice({
      device: { device_id: id, public_key: deviceB.public_key },
      credentialDigest: bytes(0x90 + index, 32),
    });
  }
  await expect(
    createDevice({
      device: {
        device_id: b64url(bytes(0xa0, 32)),
        public_key: deviceA.public_key,
      },
      credentialDigest: bytes(0xa1, 32),
    }),
  ).rejects.toMatchObject({ code: "device_limit_exceeded" });
  expect(await repository.countNonRevokedDevices("dev-alice")).toBe(10);
});

it("initializes epoch 1 through one CAS and recovers the exact read-back", async () => {
  const initialized = await seededEpochOne();
  expect(initialized.status).toBe("initialized");
  expect(initialized.keyState).toMatchObject({
    document_id: documentId,
    active_key_version: 1,
    plaintext_cutoff_seq: 3,
    write_paused: false,
    pending_cutover: false,
    rotation_id: "",
    updated_at: NOW,
  });
  expect(initialized.epoch).toMatchObject({
    keyVersion: 1,
    closedAt: null,
    changeCount: 0,
    shareCount: 1,
  });
  expect(await countRows("document_key_state")).toBe(1);
  expect(await countRows("document_epochs")).toBe(1);
  expect(await countRows("device_key_envelopes")).toBe(1);
  expect(await countRows("device_memberships")).toBe(1);
  expect(await countRows("key_confirmations")).toBe(1);
  expect(
    await env.DB.prepare("SELECT state FROM devices WHERE device_id = ?1")
      .bind(deviceA.device_id)
      .first(),
  ).toEqual({ state: "active" });

  const bundle = {
    cutoff: 3,
    rosterHash: digestText(0x11),
    prefixDigest: digestText(0x22),
  };
  const replay = await initializeEpochOne(bundle);
  expect(replay.status).toBe("read_back");
  expect(replay.keyState).toEqual(initialized.keyState);
  // The confirmation may be reissued by a later enrollment; the read-back
  // identity deliberately compares only the self wrap and membership.
  const reissuedConfirmation = await initializeEpochOne({
    ...bundle,
    confirmation: confirmationFor(deviceA, {
      rosterHash: digestText(0x11),
      cutoff: 3,
      prefixDigest: digestText(0x22),
      mac: bytes(0x99, 32).length === 32 ? b64url(bytes(0x99, 32)) : undefined,
    }),
  });
  expect(reissuedConfirmation.status).toBe("read_back");
  for (const table of [
    "document_key_state",
    "document_epochs",
    "device_key_envelopes",
    "device_memberships",
    "key_confirmations",
  ]) {
    expect(await countRows(table)).toBe(1);
  }

  const error = await captureError(() =>
    initializeEpochOne({
      ...bundle,
      membership: membershipFor(deviceA, { mac: b64url(bytes(0x98, 32)) }),
    }),
  );
  expect(error).toMatchObject({ code: "key_state_conflict" });
  expect(error.keyState).toEqual(initialized.keyState);
});

it("checks owned device identity and static keys before epoch-1 state decisions", async () => {
  await seedAccountAndDocument({ noneRows: 3, lastSeq: 3 });
  await createDevice({ device: deviceA });
  await seedAccount(foreignOwnerId);
  await createDevice({ owner: foreignOwnerId, device: deviceB });
  const rosterHash = digestText(0x11);
  const prefixDigest = digestText(0x22);
  const cutoff = 3;
  const base = {
    expectedCutoff: cutoff,
    rosterHash,
    plaintextPrefixDigest: prefixDigest,
    deviceId: deviceA.device_id,
    wrap: selfWrap(deviceA),
    membership: membershipFor(deviceA),
    confirmation: confirmationFor(deviceA, {
      rosterHash,
      cutoff,
      prefixDigest,
    }),
  };
  const repository = keyStateRepository();

  await expect(
    repository.initializeEpoch1(ownerId, documentId, {
      ...base,
      deviceId: b64url(bytes(0x90, 32)),
    }),
  ).rejects.toMatchObject({ code: "not_found" });
  await expect(
    repository.initializeEpoch1(ownerId, documentId, {
      ...base,
      deviceId: deviceB.device_id,
    }),
  ).rejects.toMatchObject({ code: "not_found" });
  for (const overrides of [
    {
      wrap: selfWrap(deviceA, {
        sender_public_key: deviceB.public_key,
        recipient_public_key: deviceB.public_key,
      }),
    },
    { membership: membershipFor(deviceA, { public_key: deviceB.public_key }) },
    {
      confirmation: {
        ...confirmationFor(deviceA, { rosterHash, cutoff, prefixDigest }),
        public_key: deviceB.public_key,
      },
    },
  ]) {
    await expect(
      repository.initializeEpoch1(ownerId, documentId, {
        ...base,
        ...overrides,
      }),
    ).rejects.toMatchObject({ code: "device_key_conflict" });
  }
  for (const table of [
    "document_key_state",
    "document_epochs",
    "device_key_envelopes",
    "device_memberships",
    "key_confirmations",
  ]) {
    expect(await countRows(table)).toBe(0);
  }

  // An exact retry that overlaps another commit resolves through the owner-scoped
  // read-back even though the device is active by the time the batch runs.
  const winner = keyStateRepository();
  let injected = false;
  const database = {
    prepare: (sql) => env.DB.prepare(sql),
    batch: async (statements) => {
      if (!injected) {
        injected = true;
        await winner.initializeEpoch1(ownerId, documentId, base);
      }
      return env.DB.batch(statements);
    },
  };
  const overlapping = createKeyStateRepository(database, { now: () => NOW });
  const readBack = await overlapping.initializeEpoch1(
    ownerId,
    documentId,
    base,
  );
  expect(readBack.status).toBe("read_back");
  expect(readBack.keyState).toMatchObject({
    active_key_version: 1,
    plaintext_cutoff_seq: cutoff,
    updated_at: NOW,
  });
  expect(readBack.wrap).toEqual(base.wrap);
  expect(readBack.membership).toEqual(base.membership);

  // A later enrollment may reissue the confirmation. It is not part of the
  // operation identity but is returned as the current committed row.
  const reissued = {
    ...confirmationFor(deviceA, { rosterHash, cutoff, prefixDigest }),
    mac: b64url(bytes(0x91, 32)),
  };
  await sideRecordRepository().putConfirmation(ownerId, documentId, reissued, {
    replace: true,
  });
  const retried = await repository.initializeEpoch1(ownerId, documentId, base);
  expect(retried.status).toBe("read_back");
  expect(retried.confirmation).toEqual(reissued);

  // The owned-device scope still precedes every conflict on an initialized
  // document, so a foreign or missing identifier is indistinguishable not_found.
  await expect(
    repository.initializeEpoch1(ownerId, documentId, {
      ...base,
      deviceId: b64url(bytes(0x92, 32)),
    }),
  ).rejects.toMatchObject({ code: "not_found" });
  await expect(
    repository.initializeEpoch1(ownerId, documentId, {
      ...base,
      deviceId: deviceB.device_id,
    }),
  ).rejects.toMatchObject({ code: "not_found" });

  // Server write time is never taken from the caller.
  await seedDocument({
    owner: foreignOwnerId,
    document: foreignDocumentId,
    noneRows: 0,
    lastSeq: 0,
  });
  const bobRoster = digestText(0x23);
  const bobPrefix = digestText(0x24);
  const bobInit = await keyStateRepository().initializeEpoch1(
    foreignOwnerId,
    foreignDocumentId,
    {
      expectedCutoff: 0,
      rosterHash: bobRoster,
      plaintextPrefixDigest: bobPrefix,
      deviceId: deviceB.device_id,
      wrap: selfWrap(deviceB, { document_id: foreignDocumentId }),
      membership: membershipFor(deviceB, { document_id: foreignDocumentId }),
      confirmation: confirmationFor(deviceB, {
        document: foreignDocumentId,
        rosterHash: bobRoster,
        cutoff: 0,
        prefixDigest: bobPrefix,
      }),
      updatedAt: NOW + 999_999,
    },
  );
  expect(bobInit.keyState.updated_at).toBe(NOW);
});

it("allows an owned revoked device its exact epoch-1 read-back as a read", async () => {
  await seededEpochOne();
  await deviceRepository().markDeviceRevoked(ownerId, deviceA.device_id, {
    revokedAtKeyVersion: 1,
  });
  const rosterHash = digestText(0x11);
  const prefixDigest = digestText(0x22);
  const result = await initializeEpochOne({
    cutoff: 3,
    rosterHash,
    prefixDigest,
    confirmation: confirmationFor(deviceA, {
      rosterHash,
      cutoff: 3,
      prefixDigest,
    }),
  });
  expect(result.status).toBe("read_back");
  expect(result.keyState.active_key_version).toBe(1);
});

it("returns one epoch-1 snapshot when a confirmation is reissued between reads", async () => {
  await seededEpochOne();
  const rosterHash = digestText(0x11);
  const prefixDigest = digestText(0x22);
  const cutoff = 3;
  const base = {
    expectedCutoff: cutoff,
    rosterHash,
    plaintextPrefixDigest: prefixDigest,
    deviceId: deviceA.device_id,
    wrap: selfWrap(deviceA),
    membership: membershipFor(deviceA),
    confirmation: confirmationFor(deviceA, {
      rosterHash,
      cutoff,
      prefixDigest,
    }),
  };
  const reissuedMac = b64url(bytes(0xa5, 32));
  let reissued = false;
  let batchCount = 0;
  const database = {
    prepare: (sql) => env.DB.prepare(sql),
    batch: async (statements) => {
      batchCount += 1;
      if (!reissued) {
        reissued = true;
        await sideRecordRepository().putConfirmation(
          ownerId,
          documentId,
          {
            ...confirmationFor(deviceA, {
              rosterHash,
              cutoff,
              prefixDigest,
            }),
            mac: reissuedMac,
          },
          { replace: true },
        );
      }
      return env.DB.batch(statements);
    },
  };
  const repository = createKeyStateRepository(database, { now: () => NOW });
  const result = await repository.initializeEpoch1(ownerId, documentId, base);
  expect(result.status).toBe("read_back");
  expect(result.keyState).toMatchObject({
    active_key_version: 1,
    roster_hash: rosterHash,
    plaintext_cutoff_seq: cutoff,
    plaintext_prefix_digest: prefixDigest,
  });
  expect(result.epoch).toMatchObject({ keyVersion: 1 });
  expect(result.wrap).toEqual(base.wrap);
  expect(result.membership).toEqual(base.membership);
  expect(result.confirmation.mac).toBe(reissuedMac);
  expect(batchCount).toBe(1);
});

it("lets exactly one of two concurrent epoch-1 initializations win", async () => {
  await seedAccountAndDocument({ noneRows: 3, lastSeq: 3 });
  await createDevice({ device: deviceA });
  await createDevice({
    device: deviceB,
    credentialDigest: bytes(0xb1, 32),
    registrationRecoveryDigest: bytes(0xb2, 32),
  });
  const results = await Promise.allSettled([
    initializeEpochOne({ cutoff: 3, device: deviceA }),
    initializeEpochOne({ cutoff: 3, device: deviceB }),
  ]);
  const fulfilled = results.filter((result) => result.status === "fulfilled");
  const rejected = results.filter((result) => result.status === "rejected");
  expect(fulfilled).toHaveLength(1);
  expect(fulfilled[0].value.status).toBe("initialized");
  expect(rejected).toHaveLength(1);
  expect(rejected[0].reason).toMatchObject({ code: "key_state_conflict" });
  expect(rejected[0].reason.keyState).toEqual(fulfilled[0].value.keyState);
  expect(await countRows("document_key_state")).toBe(1);
  expect(await countRows("document_epochs")).toBe(1);
  expect(await countRows("device_key_envelopes")).toBe(1);
  const states = await env.DB.prepare(
    "SELECT device_id, state FROM devices ORDER BY device_id",
  ).all();
  expect(states.results.filter((row) => row.state === "active")).toHaveLength(
    1,
  );
  expect(states.results.filter((row) => row.state === "pending")).toHaveLength(
    1,
  );
});

it("rejects a stale cutoff, an AES row without key state, and a foreign document", async () => {
  await seedAccount();
  await seedDocument({ noneRows: 3, lastSeq: 3 });
  await createDevice({ device: deviceA });

  const stale = await captureError(() => initializeEpochOne({ cutoff: 2 }));
  expect(stale).toMatchObject({ code: "cutoff_conflict", cutoff: 3 });
  expect(await countRows("document_key_state")).toBe(0);
  expect(await countRows("document_epochs")).toBe(0);

  await seedAccount(foreignOwnerId);
  await seedDocument({
    owner: foreignOwnerId,
    document: foreignDocumentId,
    noneRows: 0,
    lastSeq: 0,
  });
  await expect(
    initializeEpochOne({ document: foreignDocumentId, cutoff: 0 }),
  ).rejects.toMatchObject({ code: "not_found" });

  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await seedAccount();
  await seedDocument({ aesRows: 1, lastSeq: 1 });
  await createDevice({ device: deviceA });
  await expect(initializeEpochOne({ cutoff: 1 })).rejects.toMatchObject({
    code: "temporarily_unavailable",
  });
  expect(await countRows("document_key_state")).toBe(0);
});

it("advances one epoch through a compare-and-set with distinguishable conflicts", async () => {
  const initialized = await seededEpochOne();
  const repository = keyStateRepository();
  const expected = {
    expectedActiveKeyVersion: 1,
    expectedRotationId: "",
    expectedRosterHash: digestText(0x11),
    keyVersion: 2,
    rotationId: fixture.identifiers.rotation_id,
    rosterHash: digestText(0x33),
    closedRosterHash: digestText(0x44),
    shareCount: 2,
    closedAt: NOW + 999_999,
    updatedAt: NOW + 999_999,
  };
  await env.DB.prepare(
    "UPDATE document_key_state SET write_paused = 1, pending_cutover = 1 WHERE document_id = ?1",
  )
    .bind(documentId)
    .run();
  const advanced = await repository.advanceEpoch(
    "dev-alice",
    documentId,
    expected,
  );
  expect(advanced.status).toBe("committed");
  expect(advanced.keyState).toMatchObject({
    active_key_version: 2,
    rotation_id: fixture.identifiers.rotation_id,
    plaintext_cutoff_seq: 3,
    write_paused: false,
    pending_cutover: false,
  });
  expect(advanced.epoch).toMatchObject({
    keyVersion: 2,
    closedAt: null,
    changeCount: 0,
    shareCount: 2,
  });
  expect(await repository.readEpoch("dev-alice", documentId, 1)).toMatchObject({
    keyVersion: 1,
    closedAt: NOW,
    shareCount: 1,
    rosterHash: b64url(bytes(0x44, 32)),
  });
  expect(advanced.keyState.updated_at).toBe(NOW);

  const staleVersion = await captureError(() =>
    repository.advanceEpoch("dev-alice", documentId, expected),
  );
  expect(staleVersion).toMatchObject({ code: "rotation_conflict" });
  expect(staleVersion.keyState).toEqual(advanced.keyState);
  await expect(
    repository.advanceEpoch("dev-alice", documentId, {
      ...expected,
      expectedActiveKeyVersion: 2,
      expectedRotationId: b64url(bytes(0x77, 16)),
      keyVersion: 3,
    }),
  ).rejects.toMatchObject({ code: "rotation_conflict" });
  const rosterMismatch = await captureError(() =>
    repository.advanceEpoch("dev-alice", documentId, {
      ...expected,
      expectedActiveKeyVersion: 2,
      expectedRotationId: fixture.identifiers.rotation_id,
      keyVersion: 3,
      expectedRosterHash: digestText(0x55),
    }),
  );
  expect(rosterMismatch).toMatchObject({ code: "roster_mismatch" });
  expect(rosterMismatch.keyState).toEqual(advanced.keyState);
  await expect(
    repository.advanceEpoch("dev-alice", documentId, {
      ...expected,
      keyVersion: 3,
    }),
  ).rejects.toMatchObject({ code: "malformed_request" });

  // A second concurrent rotation from the same base has one winner.
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await seededEpochOne();
  const base = {
    expectedActiveKeyVersion: 1,
    expectedRotationId: "",
    expectedRosterHash: digestText(0x11),
    keyVersion: 2,
    shareCount: 1,
  };
  const results = await Promise.allSettled([
    repository.advanceEpoch("dev-alice", documentId, {
      ...base,
      rotationId: fixture.identifiers.rotation_id,
      rosterHash: digestText(0x33),
    }),
    repository.advanceEpoch("dev-alice", documentId, {
      ...base,
      rotationId: fixture.identifiers.pairing_id,
      rosterHash: digestText(0x34),
    }),
  ]);
  expect(
    results.filter((result) => result.status === "fulfilled"),
  ).toHaveLength(1);
  const rejected = results.filter((result) => result.status === "rejected");
  expect(rejected).toHaveLength(1);
  expect(rejected[0].reason).toMatchObject({ code: "rotation_conflict" });
  expect(await countRows("document_epochs")).toBe(2);
  expect(initialized.status).toBe("initialized");
});

it("requires key state before advancing an epoch", async () => {
  await seedAccountAndDocument({ noneRows: 0, lastSeq: 0 });
  await expect(
    keyStateRepository().advanceEpoch("dev-alice", documentId, {
      expectedActiveKeyVersion: 1,
      expectedRotationId: "",
      expectedRosterHash: digestText(0x11),
      keyVersion: 2,
      rotationId: fixture.identifiers.rotation_id,
      rosterHash: digestText(0x33),
    }),
  ).rejects.toMatchObject({ code: "key_not_initialized" });
});

it("keeps epoch advancement owner-fenced when ownership changes before the batch", async () => {
  await seededEpochOne();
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
  const repository = createKeyStateRepository(database, { now: () => NOW });
  await expect(
    repository.advanceEpoch("dev-alice", documentId, {
      expectedActiveKeyVersion: 1,
      expectedRotationId: "",
      expectedRosterHash: digestText(0x11),
      keyVersion: 2,
      rotationId: fixture.identifiers.rotation_id,
      rosterHash: digestText(0x33),
      shareCount: 1,
    }),
  ).rejects.toMatchObject({ code: "not_found" });
  expect(
    await keyStateRepository().readKeyState("dev-bob", documentId),
  ).toMatchObject({
    active_key_version: 1,
  });
  expect(await countRows("document_epochs")).toBe(1);
});

it("returns not_found when ownership changes before the epoch-advance state read", async () => {
  await seededEpochOne();
  await seedAccount(foreignOwnerId);
  let changed = false;
  const database = {
    prepare(sql) {
      const statement = env.DB.prepare(sql);
      return {
        bind(...args) {
          const bound = statement.bind(...args);
          return {
            first: async () => {
              if (
                !changed &&
                sql.includes("FROM document_key_state k JOIN documents d")
              ) {
                changed = true;
                await env.DB.prepare(
                  "UPDATE documents SET owner_id = ?2 WHERE id = ?1",
                )
                  .bind(documentId, foreignOwnerId)
                  .run();
              }
              return bound.first();
            },
            all: () => bound.all(),
            run: () => bound.run(),
          };
        },
        first: () => statement.first(),
        all: () => statement.all(),
        run: () => statement.run(),
      };
    },
  };
  const repository = createKeyStateRepository(database, { now: () => NOW });
  await expect(
    repository.advanceEpoch(ownerId, documentId, {
      expectedActiveKeyVersion: 1,
      expectedRotationId: "",
      expectedRosterHash: digestText(0x11),
      keyVersion: 2,
      rotationId: fixture.identifiers.rotation_id,
      rosterHash: digestText(0x33),
    }),
  ).rejects.toMatchObject({ code: "not_found" });
  expect(await countRows("document_epochs")).toBe(1);
});

it("stores one key envelope per epoch and device and rejects foreign devices", async () => {
  await seededEpochOne();
  await createDevice({
    device: deviceB,
    credentialDigest: bytes(0xc1, 32),
    registrationRecoveryDigest: bytes(0xc2, 32),
  });
  const repository = envelopeRepository();
  const enrollment = fixture.vectors.key_envelope_enrollment_epoch_1.record;
  const stored = await repository.addKeyEnvelope(
    "dev-alice",
    documentId,
    enrollment,
  );
  expect(stored).toEqual(enrollment);
  expect(
    await repository.addKeyEnvelope("dev-alice", documentId, enrollment),
  ).toEqual(enrollment);
  await expect(
    repository.addKeyEnvelope("dev-alice", documentId, {
      ...enrollment,
      wrapped_key: b64url(bytes(0xd1, 48)),
    }),
  ).rejects.toMatchObject({ code: "key_state_conflict" });
  await expect(
    repository.addKeyEnvelope("dev-alice", documentId, {
      ...enrollment,
      key_version: 2,
      recipient_public_key: deviceC.public_key,
    }),
  ).rejects.toMatchObject({ code: "device_key_conflict" });
  await expect(
    repository.addKeyEnvelope("dev-alice", documentId, {
      ...enrollment,
      key_version: 2,
      sender_public_key: deviceC.public_key,
    }),
  ).rejects.toMatchObject({ code: "device_key_conflict" });
  expect(
    await repository.listDeviceEnvelopes(
      "dev-alice",
      documentId,
      deviceA.device_id,
    ),
  ).toHaveLength(1);
  expect(
    await repository.listDeviceEnvelopes(
      "dev-alice",
      documentId,
      deviceB.device_id,
    ),
  ).toEqual([enrollment]);
  expect(
    await repository.listEpochEnvelopes("dev-alice", documentId, 1),
  ).toHaveLength(2);

  await expect(
    repository.addKeyEnvelope("dev-alice", documentId, {
      ...enrollment,
      device_id: b64url(bytes(0xd2, 32)),
      recipient_device_id: b64url(bytes(0xd2, 32)),
      key_version: 2,
    }),
  ).rejects.toMatchObject({ code: "not_found" });
  await expect(
    repository.addKeyEnvelope("dev-alice", documentId, {
      ...enrollment,
      key_version: 2,
    }),
  ).rejects.toMatchObject({ code: "epoch_unknown" });

  const foreignRepository = createDeviceRepository(env.DB, { now: () => NOW });
  await seedAccount(foreignOwnerId);
  await foreignRepository.createPendingDevice({
    ownerId: foreignOwnerId,
    deviceId: b64url(bytes(0xd3, 32)),
    publicKey: deviceC.public_key,
    recoveryPublicKey: deviceA.public_key,
    credentialDigest: bytes(0xd4, 32),
    registrationRecoveryDigest: bytes(0xd5, 32),
    credentialExpiresAt: NOW + 1,
  });
  await expect(
    repository.addKeyEnvelope("dev-alice", documentId, {
      ...enrollment,
      device_id: b64url(bytes(0xd3, 32)),
      recipient_device_id: b64url(bytes(0xd3, 32)),
    }),
  ).rejects.toMatchObject({ code: "not_found" });

  await createDevice({
    device: deviceC,
    credentialDigest: bytes(0xd6, 32),
    registrationRecoveryDigest: bytes(0xd7, 32),
  });
  await deviceRepository().markDeviceActive("dev-alice", deviceC.device_id);
  await deviceRepository().markDeviceRevoked("dev-alice", deviceC.device_id, {
    revokedAtKeyVersion: 1,
  });
  await expect(
    repository.addKeyEnvelope("dev-alice", documentId, {
      document_id: documentId,
      key_version: 1,
      device_id: deviceC.device_id,
      wrap_algorithm: "AES-256-GCM",
      suite: "P-256/HKDF-SHA-256/AES-256-GCM",
      context: "enrollment",
      sender_device_id: deviceA.device_id,
      sender_public_key: deviceA.public_key,
      recipient_device_id: deviceC.device_id,
      recipient_public_key: deviceC.public_key,
      ephemeral_public_key: fixture.identifiers.ephemeral_enrollment,
      hkdf_salt: enrollment.hkdf_salt,
      nonce: enrollment.nonce,
      wrapped_key: enrollment.wrapped_key,
      pairing_id: fixture.identifiers.pairing_id,
      sas_transcript_binding: enrollment.sas_transcript_binding,
    }),
  ).rejects.toMatchObject({ code: "device_revoked" });
});

it("stores memberships, confirmations, transitions, pairings, and grant snapshots", async () => {
  await seededEpochOne();
  await createDevice({
    device: deviceB,
    credentialDigest: bytes(0xe1, 32),
    registrationRecoveryDigest: bytes(0xe2, 32),
  });
  const repository = sideRecordRepository();
  const membershipB = membershipFor(deviceB, {
    role: "enrolled",
    approver_device_id: deviceA.device_id,
    pairing_id: pairingId,
    mac: b64url(bytes(0xe3, 32)),
  });
  expect(
    await repository.putMembership("dev-alice", documentId, membershipB),
  ).toEqual(membershipB);
  expect(
    await repository.putMembership("dev-alice", documentId, membershipB),
  ).toEqual(membershipB);
  await expect(
    repository.putMembership("dev-alice", documentId, {
      ...membershipB,
      mac: b64url(bytes(0xe4, 32)),
    }),
  ).rejects.toMatchObject({ code: "key_state_conflict" });
  expect(
    await repository.listMemberships("dev-alice", documentId, 1),
  ).toHaveLength(2);

  await deviceRepository().markDeviceActive("dev-alice", deviceB.device_id);
  const confirmationB = confirmationFor(deviceB, {
    rosterHash: digestText(0x11),
    cutoff: 3,
    prefixDigest: digestText(0x22),
    context: "enrollment",
    mac: b64url(bytes(0xe6, 32)),
  });
  expect(
    await repository.putConfirmation("dev-alice", documentId, confirmationB),
  ).toEqual(confirmationB);
  await expect(
    repository.putConfirmation("dev-alice", documentId, {
      ...confirmationB,
      mac: b64url(bytes(0xe7, 32)),
    }),
  ).rejects.toMatchObject({ code: "key_state_conflict" });
  expect(
    await repository.listConfirmations("dev-alice", documentId, 1),
  ).toHaveLength(2);

  await keyStateRepository().advanceEpoch("dev-alice", documentId, {
    expectedActiveKeyVersion: 1,
    expectedRotationId: "",
    expectedRosterHash: digestText(0x11),
    keyVersion: 2,
    rotationId: fixture.identifiers.rotation_id,
    rosterHash: digestText(0x33),
  });
  const transition = transitionFor();
  expect(
    await repository.putTransition("dev-alice", documentId, transition),
  ).toEqual(transition);
  expect(await repository.findTransition("dev-alice", documentId, 2)).toEqual(
    transition,
  );
  await expect(
    repository.putTransition("dev-alice", documentId, {
      ...transition,
      mac_to: b64url(bytes(0xe8, 32)),
    }),
  ).rejects.toMatchObject({ code: "rotation_conflict" });
  expect(
    await repository.listTransitions("dev-alice", documentId),
  ).toHaveLength(1);

  const pairingDevice = {
    device_id: b64url(bytes(0xec, 32)),
    public_key: deviceC.public_key,
  };
  await createDevice({ device: pairingDevice });
  const pairing = await repository.reservePairing({
    ownerId: "dev-alice",
    documentId,
    pairingId,
    newDeviceId: pairingDevice.device_id,
  });
  expect(pairing).toMatchObject({
    pairingId,
    documentId,
    ownerId: "dev-alice",
    newDeviceId: pairingDevice.device_id,
    trustedDeviceId: null,
    state: "reserved",
    round: 1,
    attempts: 0,
    expiresAt: NOW + 600_000,
  });
  expect(
    await repository.readPairing("dev-alice", documentId, pairingId),
  ).toEqual(pairing);
  await expect(
    repository.reservePairing({
      ownerId: "dev-alice",
      documentId,
      pairingId: fixture.identifiers.pairing_id_two,
      newDeviceId: pairingDevice.device_id,
    }),
  ).rejects.toMatchObject({ code: "pairing_replayed" });
  await expect(
    repository.reservePairing({
      ownerId: "dev-alice",
      documentId,
      pairingId: fixture.identifiers.pairing_id_two,
      newDeviceId: deviceA.device_id,
    }),
  ).rejects.toMatchObject({ code: "device_pending" });

  const manifest = new TextEncoder().encode("fictional manifest");
  const roster = new TextEncoder().encode("fictional roster");
  const snapshot = await repository.storeGrantSnapshot({
    ownerId: "dev-alice",
    documentId,
    pairingId,
    grantId,
    baseKeyVersion: 2,
    baseRotationId: fixture.identifiers.rotation_id,
    baseRosterHash: digestText(0x33),
    proposedRosterHash: digestText(0x35),
    manifest,
    manifestMac: digestText(0x36),
    proposedRoster: roster,
  });
  expect(snapshot).toMatchObject({
    grantId,
    pairingId,
    documentId,
    baseKeyVersion: 2,
    baseRotationId: fixture.identifiers.rotation_id,
    expiresAt: pairing.expiresAt + 600_000,
  });
  expect(new TextDecoder().decode(snapshot.manifest)).toBe(
    "fictional manifest",
  );
  expect(
    await repository.readGrantSnapshot("dev-alice", documentId, pairingId),
  ).toEqual(snapshot);
  expect(
    await repository.storeGrantSnapshot({
      ownerId: "dev-alice",
      documentId,
      pairingId,
      grantId,
      baseKeyVersion: 2,
      baseRotationId: fixture.identifiers.rotation_id,
      baseRosterHash: digestText(0x33),
      proposedRosterHash: digestText(0x35),
      manifest,
      manifestMac: digestText(0x36),
      proposedRoster: roster,
    }),
  ).toEqual(snapshot);
  await expect(
    repository.storeGrantSnapshot({
      ownerId: "dev-alice",
      documentId,
      pairingId,
      grantId: b64url(bytes(0xe9, 16)),
      baseKeyVersion: 2,
      baseRotationId: fixture.identifiers.rotation_id,
      baseRosterHash: digestText(0x33),
      proposedRosterHash: digestText(0x35),
      manifest,
      manifestMac: digestText(0x36),
      proposedRoster: roster,
    }),
  ).rejects.toMatchObject({ code: "key_state_conflict" });
});

it("rejects foreign, missing, and non-active approvers and replaces confirmations", async () => {
  await seededEpochOne();
  await createDevice({ device: deviceB });
  await createDevice({
    device: deviceC,
    credentialDigest: bytes(0x9b, 32),
    registrationRecoveryDigest: bytes(0x9c, 32),
  });
  await seedAccount(foreignOwnerId);
  const foreignDevice = {
    device_id: b64url(bytes(0x9d, 32)),
    public_key: deviceB.public_key,
  };
  await createDevice({ owner: foreignOwnerId, device: foreignDevice });
  const repository = sideRecordRepository();

  await expect(
    repository.putMembership(
      ownerId,
      documentId,
      enrolledMembership(foreignDevice.device_id),
    ),
  ).rejects.toMatchObject({ code: "not_found" });
  await expect(
    repository.putMembership(
      ownerId,
      documentId,
      enrolledMembership(b64url(bytes(0x9e, 32))),
    ),
  ).rejects.toMatchObject({ code: "not_found" });
  await expect(
    repository.putMembership(
      ownerId,
      documentId,
      enrolledMembership(deviceC.device_id),
    ),
  ).rejects.toMatchObject({ code: "device_pending" });
  await deviceRepository().markDeviceActive(ownerId, deviceC.device_id);
  await deviceRepository().markDeviceRevoked(ownerId, deviceC.device_id, {
    revokedAtKeyVersion: 1,
  });
  await expect(
    repository.putMembership(
      ownerId,
      documentId,
      enrolledMembership(deviceC.device_id),
    ),
  ).rejects.toMatchObject({ code: "device_revoked" });
  await expect(
    repository.putMembership(
      ownerId,
      documentId,
      membershipFor(deviceB, { public_key: deviceA.public_key }),
    ),
  ).rejects.toMatchObject({ code: "device_key_conflict" });

  const valid = enrolledMembership(deviceA.device_id);
  expect(await repository.putMembership(ownerId, documentId, valid)).toEqual(
    valid,
  );
  const rotating = {
    device_id: b64url(bytes(0xa2, 32)),
    public_key: deviceC.public_key,
  };
  await createDevice({ device: rotating });
  await deviceRepository().markDeviceActive(ownerId, rotating.device_id);
  const rotationMembership = membershipFor(rotating, {
    role: "rotation",
    approver_device_id: deviceA.device_id,
    mac: b64url(bytes(0xa3, 32)),
  });
  expect(
    await repository.putMembership(ownerId, documentId, rotationMembership),
  ).toEqual(rotationMembership);

  await deviceRepository().markDeviceActive(ownerId, deviceB.device_id);
  const confirmation = confirmationFor(deviceB, {
    rosterHash: digestText(0x11),
    cutoff: 3,
    prefixDigest: digestText(0x22),
    context: "enrollment",
    mac: b64url(bytes(0x94, 32)),
  });
  expect(
    await repository.putConfirmation(ownerId, documentId, confirmation),
  ).toEqual(confirmation);
  const reissued = { ...confirmation, mac: b64url(bytes(0x95, 32)) };
  await expect(
    repository.putConfirmation(ownerId, documentId, reissued),
  ).rejects.toMatchObject({ code: "key_state_conflict" });
  expect(
    await repository.putConfirmation(ownerId, documentId, reissued, {
      replace: true,
    }),
  ).toEqual(reissued);
  await expect(
    repository.putConfirmation(
      ownerId,
      documentId,
      {
        ...reissued,
        roster_hash: digestText(0x94),
        mac: b64url(bytes(0x99, 32)),
      },
      { replace: true },
    ),
  ).rejects.toMatchObject({ code: "roster_mismatch" });
  expect(
    (await repository.listConfirmations(ownerId, documentId, 1)).find(
      (row) => row.device_id === deviceB.device_id,
    ),
  ).toEqual(reissued);
  const freshDevice = {
    device_id: b64url(bytes(0x9a, 32)),
    public_key: deviceC.public_key,
  };
  await createDevice({ device: freshDevice });
  await expect(
    repository.putConfirmation(
      ownerId,
      documentId,
      confirmationFor(freshDevice, {
        rosterHash: digestText(0x94),
        cutoff: 3,
        prefixDigest: digestText(0x22),
        context: "enrollment",
        mac: b64url(bytes(0x9b, 32)),
      }),
    ),
  ).rejects.toMatchObject({ code: "roster_mismatch" });
  await expect(
    repository.putConfirmation(
      ownerId,
      documentId,
      confirmationFor(freshDevice, {
        rosterHash: digestText(0x11),
        cutoff: 3,
        prefixDigest: digestText(0x22),
        context: "enrollment",
        mac: b64url(bytes(0x9e, 32)),
      }),
    ),
  ).rejects.toMatchObject({ code: "device_pending" });
  await expect(
    repository.putConfirmation(ownerId, documentId, {
      ...confirmation,
      device_id: deviceC.device_id,
      public_key: deviceA.public_key,
    }),
  ).rejects.toMatchObject({ code: "device_key_conflict" });

  await expect(
    repository.putConfirmation(
      ownerId,
      documentId,
      {
        ...reissued,
        plaintext_prefix_digest: digestText(0x24),
        mac: b64url(bytes(0xa8, 32)),
      },
      { replace: true },
    ),
  ).rejects.toMatchObject({ code: "malformed_request" });

  await deviceRepository().markDeviceRevoked(ownerId, deviceB.device_id, {
    revokedAtKeyVersion: 1,
  });
  await expect(
    repository.putConfirmation(
      ownerId,
      documentId,
      { ...reissued, mac: b64url(bytes(0xa6, 32)) },
      { replace: true },
    ),
  ).rejects.toMatchObject({ code: "device_revoked" });

  await keyStateRepository().advanceEpoch(ownerId, documentId, {
    expectedActiveKeyVersion: 1,
    expectedRotationId: "",
    expectedRosterHash: digestText(0x11),
    keyVersion: 2,
    rotationId: fixture.identifiers.rotation_id,
    rosterHash: digestText(0x33),
  });
  const historical = {
    ...confirmationFor(deviceA, {
      rosterHash: digestText(0x11),
      cutoff: 3,
      prefixDigest: digestText(0x22),
    }),
    mac: b64url(bytes(0xa7, 32)),
  };
  await expect(
    repository.putConfirmation(ownerId, documentId, historical, {
      replace: true,
    }),
  ).rejects.toMatchObject({ code: "epoch_superseded" });
  await expect(
    repository.putMembership(
      ownerId,
      documentId,
      membershipFor(freshDevice, {
        role: "enrolled",
        approver_device_id: deviceA.device_id,
        pairing_id: pairingId,
        mac: b64url(bytes(0x9c, 32)),
      }),
    ),
  ).rejects.toMatchObject({ code: "epoch_superseded" });
  await expect(
    repository.putConfirmation(
      ownerId,
      documentId,
      confirmationFor(freshDevice, {
        rosterHash: digestText(0x11),
        cutoff: 3,
        prefixDigest: digestText(0x22),
        context: "enrollment",
        mac: b64url(bytes(0x9d, 32)),
      }),
    ),
  ).rejects.toMatchObject({ code: "epoch_superseded" });
  expect(await countRows("device_memberships")).toBe(3);
  expect(await countRows("key_confirmations")).toBe(2);
  const historicalMembership = membershipFor(deviceA);
  expect(
    await repository.putMembership(ownerId, documentId, historicalMembership),
  ).toEqual(historicalMembership);
  const historicalConfirmation = confirmationFor(deviceA, {
    rosterHash: digestText(0x11),
    cutoff: 3,
    prefixDigest: digestText(0x22),
  });
  expect(
    await repository.putConfirmation(
      ownerId,
      documentId,
      historicalConfirmation,
    ),
  ).toEqual(historicalConfirmation);
});

it("classifies revoked target and approver states at the write boundary", async () => {
  await seededEpochOne();
  await createDevice({ device: deviceB });
  await createDevice({
    device: deviceC,
    credentialDigest: bytes(0xc1, 32),
    registrationRecoveryDigest: bytes(0xc2, 32),
  });
  const approver = {
    device_id: b64url(bytes(0xc3, 32)),
    public_key: deviceC.public_key,
  };
  await createDevice({ device: approver });
  await deviceRepository().markDeviceActive(ownerId, approver.device_id);
  await deviceRepository().markDeviceActive(ownerId, deviceB.device_id);

  const repository = sideRecordRepository();

  await deviceRepository().markDeviceRevoked(ownerId, deviceB.device_id, {
    revokedAtKeyVersion: 1,
  });
  await expect(
    repository.putMembership(
      ownerId,
      documentId,
      revokedTargetMembership(deviceB, deviceA.device_id, 0xc4),
    ),
  ).rejects.toMatchObject({ code: "device_revoked" });
  await expect(
    repository.putConfirmation(
      ownerId,
      documentId,
      confirmationFor(deviceB, {
        rosterHash: digestText(0x11),
        cutoff: 3,
        prefixDigest: digestText(0x22),
        context: "enrollment",
        mac: b64url(bytes(0xc5, 32)),
      }),
    ),
  ).rejects.toMatchObject({ code: "device_revoked" });

  const database = {
    prepare(sql) {
      const statement = env.DB.prepare(sql);
      return {
        bind(...args) {
          const bound = statement.bind(...args);
          return {
            [RAW_D1]: bound,
            first: () => bound.first(),
            all: () => bound.all(),
            run: async () => {
              if (sql.startsWith("INSERT INTO device_memberships")) {
                await env.DB.prepare(
                  "UPDATE devices SET state = 'revoked', revoked_at = ?2, revoked_at_key_version = 1 WHERE device_id = ?1 AND state = 'active'",
                )
                  .bind(approver.device_id, NOW)
                  .run();
              }
              return bound.run();
            },
          };
        },
        first: () => statement.first(),
        all: () => statement.all(),
        run: () => statement.run(),
      };
    },
    batch: (statements) =>
      env.DB.batch(
        statements.map((statement) => statement[RAW_D1] ?? statement),
      ),
  };
  const raced = createE2eeSideRecordRepository(database, { now: () => NOW });
  await expect(
    raced.putMembership(
      ownerId,
      documentId,
      revokedTargetMembership(deviceC, approver.device_id, 0xc6),
    ),
  ).rejects.toMatchObject({ code: "device_revoked" });
  expect(
    await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM device_memberships WHERE device_id = ?1",
    )
      .bind(deviceC.device_id)
      .first(),
  ).toEqual({ count: 0 });
});

it("replaces the active confirmation set through the guarded helper", async () => {
  await seededEpochOne();
  await createDevice({ device: deviceB });
  const repository = sideRecordRepository();
  expect(
    await repository.putMembership(
      ownerId,
      documentId,
      membershipFor(deviceB, {
        role: "rotation",
        approver_device_id: deviceA.device_id,
        mac: b64url(bytes(0xc6, 32)),
      }),
    ),
  ).toMatchObject({ device_id: deviceB.device_id, role: "rotation" });
  const rosterHash = digestText(0x44);
  const confirmations = [
    confirmationFor(deviceA, {
      rosterHash,
      cutoff: 3,
      prefixDigest: digestText(0x22),
      context: "self",
      mac: b64url(bytes(0xc7, 32)),
    }),
    confirmationFor(deviceB, {
      rosterHash,
      cutoff: 3,
      prefixDigest: digestText(0x22),
      context: "rotation",
      mac: b64url(bytes(0xc8, 32)),
    }),
  ];
  const replacement = await repository.confirmationSetReplacementStatements({
    ownerId,
    documentId,
    keyVersion: 1,
    expectedRosterHash: digestText(0x11),
    rosterHash,
    confirmations,
  });
  const results = await env.DB.batch(replacement.statements);
  expect(results[replacement.casIndex].meta.changes).toBe(1);
  expect(
    await keyStateRepository().readKeyState(ownerId, documentId),
  ).toMatchObject({ roster_hash: rosterHash });
  expect(
    await keyStateRepository().readEpoch(ownerId, documentId, 1),
  ).toMatchObject({ rosterHash });
  const stored = await repository.listConfirmations(ownerId, documentId, 1);
  expect(stored).toHaveLength(2);
  expect(stored.every((row) => row.roster_hash === rosterHash)).toBe(true);
  const priorState = await keyStateRepository().readKeyState(
    ownerId,
    documentId,
  );
  const priorEpoch = await keyStateRepository().readEpoch(
    ownerId,
    documentId,
    1,
  );

  const staleSame = await repository.confirmationSetReplacementStatements({
    ownerId,
    documentId,
    keyVersion: 1,
    expectedRosterHash: digestText(0x11),
    rosterHash,
    confirmations: [
      confirmationFor(deviceA, {
        rosterHash,
        cutoff: 3,
        prefixDigest: digestText(0x22),
        context: "self",
        mac: b64url(bytes(0xc9, 32)),
      }),
    ],
  });
  await expect(env.DB.batch(staleSame.statements)).rejects.toThrow(
    /NOT NULL constraint failed: document_key_state\.roster_revision/u,
  );
  expect(await keyStateRepository().readKeyState(ownerId, documentId)).toEqual(
    priorState,
  );
  expect(await keyStateRepository().readEpoch(ownerId, documentId, 1)).toEqual(
    priorEpoch,
  );
  expect(await repository.listConfirmations(ownerId, documentId, 1)).toEqual(
    confirmations,
  );

  const staleRoster = digestText(0x45);
  const stale = await repository.confirmationSetReplacementStatements({
    ownerId,
    documentId,
    keyVersion: 1,
    expectedRosterHash: digestText(0x11),
    rosterHash: staleRoster,
    confirmations: [
      confirmationFor(deviceA, {
        rosterHash: staleRoster,
        cutoff: 3,
        prefixDigest: digestText(0x22),
        context: "self",
      }),
    ],
  });
  await expect(env.DB.batch(stale.statements)).rejects.toThrow(
    /NOT NULL constraint failed: document_key_state\.roster_revision/u,
  );
  expect(await repository.listConfirmations(ownerId, documentId, 1)).toEqual(
    confirmations,
  );

  const partialRoster = digestText(0x46);
  const partial = await repository.confirmationSetReplacementStatements({
    ownerId,
    documentId,
    keyVersion: 1,
    expectedRosterHash: rosterHash,
    rosterHash: partialRoster,
    confirmations: [
      confirmationFor(deviceA, {
        rosterHash: partialRoster,
        cutoff: 3,
        prefixDigest: digestText(0x22),
        context: "self",
        mac: b64url(bytes(0xca, 32)),
      }),
      confirmationFor(deviceB, {
        rosterHash: partialRoster,
        cutoff: 3,
        prefixDigest: digestText(0x24),
        context: "rotation",
        mac: b64url(bytes(0xcb, 32)),
      }),
    ],
  });
  await expect(env.DB.batch(partial.statements)).rejects.toThrow(
    /NOT NULL constraint failed: document_key_state\.roster_revision/u,
  );
  expect(await keyStateRepository().readKeyState(ownerId, documentId)).toEqual(
    priorState,
  );
  expect(await keyStateRepository().readEpoch(ownerId, documentId, 1)).toEqual(
    priorEpoch,
  );
  expect(await repository.listConfirmations(ownerId, documentId, 1)).toEqual(
    confirmations,
  );

  // Two batches prepared from the same revision and targeting the same proposed
  // hash. The first commits; the second must abort on its own zero-row CAS.
  const concurrentRoster = digestText(0x47);
  const concurrentConfirmations = [
    confirmationFor(deviceA, {
      rosterHash: concurrentRoster,
      cutoff: 3,
      prefixDigest: digestText(0x22),
      context: "self",
      mac: b64url(bytes(0xcc, 32)),
    }),
    confirmationFor(deviceB, {
      rosterHash: concurrentRoster,
      cutoff: 3,
      prefixDigest: digestText(0x22),
      context: "rotation",
      mac: b64url(bytes(0xcd, 32)),
    }),
  ];
  const winner = await repository.confirmationSetReplacementStatements({
    ownerId,
    documentId,
    keyVersion: 1,
    expectedRosterHash: rosterHash,
    rosterHash: concurrentRoster,
    confirmations: concurrentConfirmations,
  });
  const loser = await repository.confirmationSetReplacementStatements({
    ownerId,
    documentId,
    keyVersion: 1,
    expectedRosterHash: rosterHash,
    rosterHash: concurrentRoster,
    confirmations: concurrentConfirmations,
  });
  await env.DB.batch(winner.statements);
  const winnerState = await keyStateRepository().readKeyState(
    ownerId,
    documentId,
  );
  const winnerEpoch = await keyStateRepository().readEpoch(
    ownerId,
    documentId,
    1,
  );
  const winnerSet = await repository.listConfirmations(ownerId, documentId, 1);
  await expect(env.DB.batch(loser.statements)).rejects.toThrow(
    /NOT NULL constraint failed: document_key_state\.roster_revision/u,
  );
  expect(await keyStateRepository().readKeyState(ownerId, documentId)).toEqual(
    winnerState,
  );
  expect(await keyStateRepository().readEpoch(ownerId, documentId, 1)).toEqual(
    winnerEpoch,
  );
  expect(await repository.listConfirmations(ownerId, documentId, 1)).toEqual(
    winnerSet,
  );

  const omittedRoster = digestText(0x48);
  const omitted = await repository.confirmationSetReplacementStatements({
    ownerId,
    documentId,
    keyVersion: 1,
    expectedRosterHash: concurrentRoster,
    rosterHash: omittedRoster,
    confirmations: [
      confirmationFor(deviceA, {
        rosterHash: omittedRoster,
        cutoff: 3,
        prefixDigest: digestText(0x22),
        context: "self",
        mac: b64url(bytes(0xce, 32)),
      }),
    ],
  });
  await expect(env.DB.batch(omitted.statements)).rejects.toThrow(
    /NOT NULL constraint failed: document_key_state\.updated_at/u,
  );
  expect(await keyStateRepository().readKeyState(ownerId, documentId)).toEqual(
    winnerState,
  );
  expect(await repository.listConfirmations(ownerId, documentId, 1)).toEqual(
    winnerSet,
  );

  const substituteDevice = {
    device_id: b64url(bytes(0xcf, 32)),
    public_key: deviceC.public_key,
  };
  await createDevice({ device: substituteDevice });
  const substitutedRoster = digestText(0x49);
  const substituted = await repository.confirmationSetReplacementStatements({
    ownerId,
    documentId,
    keyVersion: 1,
    expectedRosterHash: concurrentRoster,
    rosterHash: substitutedRoster,
    confirmations: [
      confirmationFor(deviceA, {
        rosterHash: substitutedRoster,
        cutoff: 3,
        prefixDigest: digestText(0x22),
        context: "self",
        mac: b64url(bytes(0xd0, 32)),
      }),
      confirmationFor(substituteDevice, {
        rosterHash: substitutedRoster,
        cutoff: 3,
        prefixDigest: digestText(0x22),
        context: "enrollment",
        mac: b64url(bytes(0xd1, 32)),
      }),
    ],
  });
  await expect(env.DB.batch(substituted.statements)).rejects.toThrow(
    /NOT NULL constraint failed: document_key_state\.updated_at/u,
  );
  expect(await keyStateRepository().readKeyState(ownerId, documentId)).toEqual(
    winnerState,
  );
  expect(await repository.listConfirmations(ownerId, documentId, 1)).toEqual(
    winnerSet,
  );
});

it("binds committed credential operations to the candidate installation", async () => {
  await seededEpochOne();
  const repository = deviceRepository();
  const operationId = b64url(bytes(0x96, 16));
  const wrongOperationId = b64url(bytes(0x97, 16));
  const newDigest = bytes(0x98, 32);
  const newDigestTwo = bytes(0x99, 32);
  const sessionDigest = bytes(0x9a, 32);
  const sessionDigestTwo = bytes(0x9b, 32);
  const readBackExpiresAt = NOW + 1_000;
  for (const digest of [sessionDigest, sessionDigestTwo]) {
    await insertRow("sessions", {
      digest,
      user_id: ownerId,
      csrf_digest: bytes(0x9c, 32),
      created_at: NOW,
      last_seen_at: NOW,
      expires_at: NOW + 43_200_000,
      idle_expires_at: NOW + 1_800_000,
      recent_auth_at: NOW,
    });
  }

  await expect(
    repository.recordCommittedCredentialOperation({
      ownerId,
      deviceId: deviceA.device_id,
      purpose: "renewal",
      operationId,
      credentialDigest: bytes(9, 32),
      credentialRevision: 0,
      recoveryKeyRevision: 0,
      readBackExpiresAt,
    }),
  ).rejects.toMatchObject({ code: "credential_rotation_stale" });
  await expect(
    repository.recordCommittedCredentialOperation({
      ownerId,
      deviceId: deviceA.device_id,
      purpose: "renewal",
      operationId: wrongOperationId,
      credentialDigest: newDigest,
      credentialRevision: 1,
      recoveryKeyRevision: 0,
      readBackExpiresAt,
    }),
  ).rejects.toMatchObject({ code: "credential_rotation_stale" });

  await insertRow(
    "device_credential_candidates",
    candidateRow({
      operation_id: operationId,
      credential_digest: newDigest,
      session_digest: sessionDigest,
      created_at: NOW,
      expires_at: NOW + 600_000,
    }),
  );
  const wrongInstall = repository.credentialCandidateInstallationStatements({
    ownerId,
    deviceId: deviceA.device_id,
    purpose: "renewal",
    operationId: wrongOperationId,
    sessionDigest,
    expectedCandidateDigest: newDigest,
    expectedCredentialRevision: 0,
    expectedRecoveryKeyRevision: 0,
    credentialExpiresAt: NOW + 31_536_000_000,
    graceExpiresAt: NOW + 600_000,
    readBackExpiresAt,
  });
  await expect(env.DB.batch(wrongInstall.statements)).rejects.toThrow(
    /NOT NULL constraint failed: devices\.credential_revision/u,
  );
  expect(
    await env.DB.prepare(
      "SELECT credential_revision, last_credential_operation_id FROM devices WHERE device_id = ?1",
    )
      .bind(deviceA.device_id)
      .first(),
  ).toEqual({ credential_revision: 0, last_credential_operation_id: null });
  expect(await countRows("device_credential_candidates")).toBe(1);

  const wrongDigestInstall =
    repository.credentialCandidateInstallationStatements({
      ownerId,
      deviceId: deviceA.device_id,
      purpose: "renewal",
      operationId,
      sessionDigest,
      expectedCandidateDigest: bytes(0xaa, 32),
      expectedCredentialRevision: 0,
      expectedRecoveryKeyRevision: 0,
      credentialExpiresAt: NOW + 31_536_000_000,
      graceExpiresAt: NOW + 600_000,
      readBackExpiresAt,
    });
  await expect(env.DB.batch(wrongDigestInstall.statements)).rejects.toThrow(
    /NOT NULL constraint failed: devices\.credential_revision/u,
  );
  expect(
    await env.DB.prepare(
      "SELECT credential_revision, last_credential_operation_id FROM devices WHERE device_id = ?1",
    )
      .bind(deviceA.device_id)
      .first(),
  ).toEqual({ credential_revision: 0, last_credential_operation_id: null });
  expect(await countRows("device_credential_candidates")).toBe(1);
  expect(await countRows("device_credential_operations")).toBe(0);

  const install = repository.credentialCandidateInstallationStatements({
    ownerId,
    deviceId: deviceA.device_id,
    purpose: "renewal",
    operationId,
    sessionDigest,
    expectedCandidateDigest: newDigest,
    expectedCredentialRevision: 0,
    expectedRecoveryKeyRevision: 0,
    credentialExpiresAt: NOW + 31_536_000_000,
    graceExpiresAt: NOW + 600_000,
    readBackExpiresAt,
  });
  const installed = await env.DB.batch(install.statements);
  expect(installed[install.installIndex].meta.changes).toBe(1);
  expect(install.revision).toBe(1);
  expect(await countRows("device_credential_candidates")).toBe(0);
  expect(
    await env.DB.prepare(
      "SELECT credential_revision, last_credential_operation_id, last_credential_operation_purpose FROM devices WHERE device_id = ?1",
    )
      .bind(deviceA.device_id)
      .first(),
  ).toEqual({
    credential_revision: 1,
    last_credential_operation_id: operationId,
    last_credential_operation_purpose: "renewal",
  });

  const recorded = await repository.recordCommittedCredentialOperation({
    ownerId,
    deviceId: deviceA.device_id,
    purpose: "renewal",
    operationId,
    credentialDigest: newDigest,
    credentialRevision: 1,
    recoveryKeyRevision: 0,
    readBackExpiresAt,
  });
  expect(recorded).toMatchObject({
    purpose: "renewal",
    operationId,
    credentialRevision: 1,
    expiresAt: readBackExpiresAt,
  });
  expect(
    await repository.findCommittedCredentialOperation({
      ownerId,
      deviceId: deviceA.device_id,
      purpose: "renewal",
      operationId,
    }),
  ).toEqual(recorded);
  expect(
    await repository.recordCommittedCredentialOperation({
      ownerId,
      deviceId: deviceA.device_id,
      purpose: "renewal",
      operationId,
      credentialDigest: newDigest,
      credentialRevision: 1,
      recoveryKeyRevision: 0,
      readBackExpiresAt,
    }),
  ).toEqual(recorded);
  await expect(
    repository.recordCommittedCredentialOperation({
      ownerId,
      deviceId: deviceA.device_id,
      purpose: "renewal",
      operationId: wrongOperationId,
      credentialDigest: newDigest,
      credentialRevision: 1,
      recoveryKeyRevision: 0,
      readBackExpiresAt,
    }),
  ).rejects.toMatchObject({ code: "credential_rotation_stale" });
  expect(
    await repository.findCommittedCredentialOperation({
      ownerId,
      deviceId: deviceA.device_id,
      purpose: "renewal",
      operationId: wrongOperationId,
    }),
  ).toBeNull();
  await expect(
    repository.recordCommittedCredentialOperation({
      ownerId,
      deviceId: deviceA.device_id,
      purpose: "renewal",
      operationId,
      credentialDigest: newDigest,
      credentialRevision: 1,
      recoveryKeyRevision: 0,
      readBackExpiresAt: readBackExpiresAt + 1,
    }),
  ).rejects.toMatchObject({ code: "credential_rotation_stale" });

  const late = createDeviceRepository(env.DB, { now: () => NOW + 2_000 });
  expect(
    await late.findCommittedCredentialOperation({
      ownerId,
      deviceId: deviceA.device_id,
      purpose: "renewal",
      operationId,
    }),
  ).toBeNull();
  await expect(
    late.recordCommittedCredentialOperation({
      ownerId,
      deviceId: deviceA.device_id,
      purpose: "renewal",
      operationId,
      credentialDigest: newDigest,
      credentialRevision: 1,
      recoveryKeyRevision: 0,
      readBackExpiresAt,
    }),
  ).rejects.toMatchObject({ code: "credential_rotation_stale" });

  await env.DB.prepare("DELETE FROM device_credential_operations").run();
  await expect(
    repository.recordCommittedCredentialOperation({
      ownerId,
      deviceId: deviceA.device_id,
      purpose: "renewal",
      operationId,
      credentialDigest: newDigest,
      credentialRevision: 1,
      recoveryKeyRevision: 0,
      readBackExpiresAt,
    }),
  ).rejects.toMatchObject({ code: "credential_rotation_stale" });
  await expect(
    repository.recordCommittedCredentialOperation({
      ownerId,
      deviceId: deviceA.device_id,
      purpose: "renewal",
      operationId: wrongOperationId,
      credentialDigest: newDigest,
      credentialRevision: 1,
      recoveryKeyRevision: 0,
      readBackExpiresAt,
    }),
  ).rejects.toMatchObject({ code: "credential_rotation_stale" });

  await insertRow(
    "device_credential_candidates",
    candidateRow({
      operation_id: wrongOperationId,
      credential_digest: newDigestTwo,
      session_digest: sessionDigestTwo,
      credential_revision: 1,
      created_at: NOW,
      expires_at: NOW + 600_000,
    }),
  );
  const second = repository.credentialCandidateInstallationStatements({
    ownerId,
    deviceId: deviceA.device_id,
    purpose: "renewal",
    operationId: wrongOperationId,
    sessionDigest: sessionDigestTwo,
    expectedCandidateDigest: newDigestTwo,
    expectedCredentialRevision: 1,
    expectedRecoveryKeyRevision: 0,
    credentialExpiresAt: NOW + 31_536_000_000,
    graceExpiresAt: NOW + 600_000,
    readBackExpiresAt: NOW + 1_200_000,
  });
  const installedSecond = await env.DB.batch(second.statements);
  expect(installedSecond[second.installIndex].meta.changes).toBe(1);
  expect(
    await env.DB.prepare(
      "SELECT credential_revision, last_credential_operation_id FROM devices WHERE device_id = ?1",
    )
      .bind(deviceA.device_id)
      .first(),
  ).toEqual({
    credential_revision: 2,
    last_credential_operation_id: wrongOperationId,
  });
  expect(
    await repository.findCommittedCredentialOperation({
      ownerId,
      deviceId: deviceA.device_id,
      purpose: "renewal",
      operationId,
    }),
  ).toBeNull();
  expect(
    await repository.recordCommittedCredentialOperation({
      ownerId,
      deviceId: deviceA.device_id,
      purpose: "renewal",
      operationId: wrongOperationId,
      credentialDigest: newDigestTwo,
      credentialRevision: 2,
      recoveryKeyRevision: 0,
      readBackExpiresAt: NOW + 1_200_000,
    }),
  ).toMatchObject({ credentialRevision: 2 });
  expect(
    await repository.findCommittedCredentialOperation({
      ownerId: foreignOwnerId,
      deviceId: deviceA.device_id,
      purpose: "renewal",
      operationId: wrongOperationId,
    }),
  ).toBeNull();

  await createDevice({ device: deviceB });
  const expiredPairingId = b64url(bytes(0x9a, 16));
  await insertRow(
    "pairings",
    pairingRow({
      pairing_id: expiredPairingId,
      new_device_id: deviceB.device_id,
      created_at: NOW - 1_200_000,
      updated_at: NOW - 1_200_000,
      expires_at: NOW - 600_000,
    }),
  );
  const reserved = await sideRecordRepository().reservePairing({
    ownerId,
    documentId,
    pairingId: b64url(bytes(0x9d, 16)),
    newDeviceId: deviceB.device_id,
  });
  expect(reserved).toMatchObject({
    newDeviceId: deviceB.device_id,
    state: "reserved",
    expiresAt: NOW + 600_000,
  });
  expect(
    await sideRecordRepository().readPairing(
      ownerId,
      documentId,
      expiredPairingId,
    ),
  ).toMatchObject({ state: "expired" });
});

it("cleans only expired pairings, snapshots, staging rows, and operations", async () => {
  await seededEpochOne();
  await createDevice({
    device: deviceB,
    credentialDigest: bytes(0xf1, 32),
    registrationRecoveryDigest: bytes(0xf2, 32),
  });
  const repository = sideRecordRepository();
  await keyStateRepository().advanceEpoch("dev-alice", documentId, {
    expectedActiveKeyVersion: 1,
    expectedRotationId: "",
    expectedRosterHash: digestText(0x11),
    keyVersion: 2,
    rotationId: fixture.identifiers.rotation_id,
    rosterHash: digestText(0x33),
  });
  await insertRow("epoch_transitions", {
    document_id: documentId,
    from_key_version: 1,
    to_key_version: 2,
    rotation_id: fixture.identifiers.rotation_id,
    roster_hash_from: bytes(0x11, 32),
    roster_hash_to: bytes(0x33, 32),
    successor_key_commitment: bytes(5, 32),
    mac_from: bytes(6, 32),
    mac_to: bytes(7, 32),
    created_at: NOW,
  });

  const expiredPairingId = b64url(bytes(0x10, 16));
  const deadlinePairingId = b64url(bytes(0x1f, 16));
  const livePairingId = b64url(bytes(0x20, 16));
  const windowPairingId = b64url(bytes(0x30, 16));
  await insertRow(
    "pairings",
    pairingRow({
      pairing_id: expiredPairingId,
      state: "expired",
      created_at: NOW - 2_400_000,
      updated_at: NOW - 2_400_000,
      expires_at: NOW - 1_800_000,
    }),
  );
  await insertRow(
    "pairings",
    pairingRow({
      pairing_id: deadlinePairingId,
      state: "expired",
      created_at: NOW - 1_200_000,
      updated_at: NOW - 1_200_000,
      expires_at: NOW - 600_000,
    }),
  );
  await insertRow(
    "pairings",
    pairingRow({
      pairing_id: livePairingId,
      created_at: NOW,
      updated_at: NOW,
      expires_at: NOW + 600_000,
    }),
  );
  await insertRow(
    "pairings",
    pairingRow({
      pairing_id: windowPairingId,
      state: "canceled",
      created_at: NOW - 900_000,
      updated_at: NOW - 900_000,
      expires_at: NOW - 300_000,
    }),
  );
  await insertRow(
    "pairing_grant_snapshots",
    snapshotRow({
      grant_id: b64url(bytes(0x11, 16)),
      pairing_id: expiredPairingId,
      created_at: NOW - 2_400_000,
      expires_at: NOW - 1_200_000,
    }),
  );
  await insertRow(
    "pairing_grant_snapshots",
    snapshotRow({
      grant_id: b64url(bytes(0x1e, 16)),
      pairing_id: deadlinePairingId,
      created_at: NOW - 1_200_000,
      expires_at: NOW,
    }),
  );
  await insertRow(
    "pairing_grant_snapshots",
    snapshotRow({
      grant_id: b64url(bytes(0x12, 16)),
      pairing_id: livePairingId,
      created_at: NOW,
      expires_at: NOW + 1_200_000,
    }),
  );
  await insertRow(
    "pairing_grant_snapshots",
    snapshotRow({
      grant_id: b64url(bytes(0x13, 16)),
      pairing_id: windowPairingId,
      created_at: NOW - 900_000,
      expires_at: NOW + 300_000,
    }),
  );
  await insertRow(
    "device_credential_candidates",
    candidateRow({ created_at: NOW - 600_001, expires_at: NOW - 1 }),
  );
  await insertRow(
    "device_credential_candidates",
    candidateRow({
      purpose: "recovery",
      operation_id: b64url(bytes(0x14, 16)),
      expires_at: NOW + 600_000,
    }),
  );
  await insertRow(
    "device_recovery_challenges",
    recoveryChallengeRow({
      created_at: NOW - 300_001,
      expires_at: NOW - 1,
      consumed_at: NOW - 2,
    }),
  );
  await insertRow(
    "device_recovery_challenges",
    recoveryChallengeRow({
      challenge_id: b64url(bytes(0x15, 16)),
      created_at: NOW,
      expires_at: NOW + 300_000,
    }),
  );
  await insertRow(
    "device_credential_operations",
    credentialOperationRow({
      operation_id: b64url(bytes(0x16, 16)),
      created_at: NOW - 1_200_001,
      expires_at: NOW - 1,
    }),
  );
  await insertRow(
    "device_credential_operations",
    credentialOperationRow({
      operation_id: b64url(bytes(0x17, 16)),
      credential_revision: 2,
      created_at: NOW,
      expires_at: NOW + 1_200_000,
    }),
  );

  const protectedBefore = {
    changes: await countRows("changes"),
    epochs: await countRows("document_epochs"),
    envelopes: await countRows("device_key_envelopes"),
    memberships: await countRows("device_memberships"),
    confirmations: await countRows("key_confirmations"),
    transitions: await countRows("epoch_transitions"),
    devices: await countRows("devices"),
  };
  const result = await repository.cleanupExpired();
  expect(result).toEqual({
    grantSnapshots: 2,
    pairings: 2,
    credentialCandidates: 1,
    recoveryChallenges: 1,
    credentialOperations: 1,
  });
  expect(
    (
      await env.DB.prepare(
        "SELECT pairing_id FROM pairings ORDER BY pairing_id",
      ).all()
    ).results.map((row) => row.pairing_id),
  ).toEqual([livePairingId, windowPairingId].toSorted());
  expect(
    (
      await env.DB.prepare(
        "SELECT pairing_id FROM pairing_grant_snapshots ORDER BY pairing_id",
      ).all()
    ).results.map((row) => row.pairing_id),
  ).toEqual([livePairingId, windowPairingId].toSorted());
  expect(await countRows("device_credential_candidates")).toBe(1);
  expect(await countRows("device_recovery_challenges")).toBe(1);
  expect(await countRows("device_credential_operations")).toBe(1);
  for (const [table, count] of Object.entries(protectedBefore)) {
    const actual = await countRows(
      {
        changes: "changes",
        epochs: "document_epochs",
        envelopes: "device_key_envelopes",
        memberships: "device_memberships",
        confirmations: "key_confirmations",
        transitions: "epoch_transitions",
        devices: "devices",
      }[table],
    );
    expect(actual).toBe(count);
  }
  expect(await countRows("epoch_transitions")).toBe(1);
  expect(protectedBefore.transitions).toBe(1);
  expect(protectedBefore.changes).toBe(3);
});

it("keeps putTransition owner-fenced inside the insert", async () => {
  await seededEpochOne();
  await seedAccount(foreignOwnerId);
  await keyStateRepository().advanceEpoch(ownerId, documentId, {
    expectedActiveKeyVersion: 1,
    expectedRotationId: "",
    expectedRosterHash: digestText(0x11),
    keyVersion: 2,
    rotationId: fixture.identifiers.rotation_id,
    rosterHash: digestText(0x33),
  });
  const database = {
    prepare(sql) {
      const statement = env.DB.prepare(sql);
      return {
        bind(...args) {
          const bound = statement.bind(...args);
          return {
            first: () => bound.first(),
            all: () => bound.all(),
            run: async () => {
              if (sql.startsWith("INSERT INTO epoch_transitions")) {
                await env.DB.prepare(
                  "UPDATE documents SET owner_id = ?2 WHERE id = ?1",
                )
                  .bind(documentId, foreignOwnerId)
                  .run();
              }
              return bound.run();
            },
          };
        },
        first: () => statement.first(),
        all: () => statement.all(),
        run: () => statement.run(),
      };
    },
  };
  const repository = createE2eeSideRecordRepository(database, {
    now: () => NOW,
  });
  await expect(
    repository.putTransition(ownerId, documentId, transitionFor()),
  ).rejects.toMatchObject({ code: "not_found" });
  expect(await countRows("epoch_transitions")).toBe(0);
});

it("deletes a bounded paired cleanup set without orphaning a snapshot", async () => {
  await seededEpochOne();
  await createDevice({ device: deviceB });
  const firstPairingId = b64url(bytes(0xb0, 16));
  const secondPairingId = b64url(bytes(0xb1, 16));
  await insertRow(
    "pairings",
    pairingRow({
      pairing_id: firstPairingId,
      new_device_id: deviceB.device_id,
      state: "expired",
      created_at: NOW - 1_600_000,
      updated_at: NOW - 1_600_000,
      expires_at: NOW - 1_000_000,
    }),
  );
  await insertRow(
    "pairings",
    pairingRow({
      pairing_id: secondPairingId,
      new_device_id: deviceB.device_id,
      state: "expired",
      created_at: NOW - 1_500_000,
      updated_at: NOW - 1_500_000,
      expires_at: NOW - 900_000,
    }),
  );
  await insertRow(
    "pairing_grant_snapshots",
    snapshotRow({
      grant_id: b64url(bytes(0xb2, 16)),
      pairing_id: secondPairingId,
      created_at: NOW - 1_500_000,
      expires_at: NOW - 300_000,
    }),
  );
  const repository = sideRecordRepository();
  expect(await repository.cleanupExpired({ limit: 1 })).toMatchObject({
    grantSnapshots: 0,
    pairings: 1,
  });
  expect(
    (
      await env.DB.prepare(
        "SELECT pairing_id FROM pairings ORDER BY pairing_id",
      ).all()
    ).results.map((row) => row.pairing_id),
  ).toEqual([secondPairingId]);
  expect(await countRows("pairing_grant_snapshots")).toBe(1);
  expect(await repository.cleanupExpired({ limit: 1 })).toMatchObject({
    grantSnapshots: 1,
    pairings: 1,
  });
  expect(await countRows("pairings")).toBe(0);
  expect(await countRows("pairing_grant_snapshots")).toBe(0);
});

it("returns not_found when ownership changes before the side-record preflight", async () => {
  await seededEpochOne();
  await seedAccount(foreignOwnerId);
  await createDevice({ device: deviceB });
  const database = {
    prepare: (sql) => env.DB.prepare(sql),
    batch: async (statements) => {
      await env.DB.prepare("UPDATE documents SET owner_id = ?2 WHERE id = ?1")
        .bind(documentId, foreignOwnerId)
        .run();
      return env.DB.batch(statements);
    },
  };
  const repository = createE2eeSideRecordRepository(database, {
    now: () => NOW,
  });
  await expect(
    repository.putMembership(ownerId, documentId, membershipFor(deviceB)),
  ).rejects.toMatchObject({ code: "not_found" });
  expect(
    await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM device_memberships WHERE device_id = ?1",
    )
      .bind(deviceB.device_id)
      .first(),
  ).toEqual({ count: 0 });
});

it("scopes key-state reads to the owner and returns null before initialization", async () => {
  await seedAccount();
  await seedDocument({ noneRows: 0, lastSeq: 0 });
  const repository = keyStateRepository();
  expect(await repository.readKeyState("dev-alice", documentId)).toBeNull();
  await seedAccount(foreignOwnerId);
  await expect(
    repository.readKeyState(foreignOwnerId, documentId),
  ).rejects.toMatchObject({ code: "not_found" });
  await expect(
    repository.listEpochs("dev-alice", foreignDocumentId),
  ).rejects.toMatchObject({ code: "not_found" });
  expect(await repository.listEpochs("dev-alice", documentId)).toEqual([]);
});

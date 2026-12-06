import { applyD1Migrations, env, reset } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import { createAuthRateLimiter } from "../rate-limits/limiter.mjs";
import { E2EE_RATE_LIMIT_POLICIES } from "../rate-limits/policy.mjs";
import { createSessionChangeRepository } from "../repositories/changes.mjs";
import { createE2eeTransactionRepository } from "../repositories/e2ee-transactions.mjs";
import { createE2eeSideRecordRepository } from "../repositories/side-records.mjs";
import {
  NOW,
  aesEnvelope,
  b64url,
  bytes,
  captureError,
  confirmationFor,
  countRows,
  createDevice,
  deviceA,
  deviceB,
  deviceC,
  deviceRow,
  digestText,
  documentId,
  fixture,
  foreignDocumentId,
  foreignOwnerId,
  hexId,
  initializeEpochOne,
  insertRow,
  membershipFor,
  ownerId,
  pairingId,
  seedAccountAndDocument,
} from "./e2ee-fixtures.mts";

const encoder = new TextEncoder();
const pairingIdTwo = fixture.identifiers.pairing_id_two;
const pairingIdThree = b64url(bytes(0xc0, 16));
const pairingIdFour = b64url(bytes(0xc1, 16));
const grantId = b64url(bytes(0x44, 16));
const rotationIdOne = fixture.identifiers.rotation_id;
const rotationIdTwo = b64url(bytes(0xc5, 16));
const rotationIdThree = b64url(bytes(0xc6, 16));

function limiter(at = NOW) {
  return createAuthRateLimiter({
    db: env.DB,
    request: new Request("https://localhost:4300/"),
    key: new Uint8Array(32).fill(0x51),
    now: () => at,
  });
}

async function context(at = NOW) {
  const rateLimit = await limiter(at);
  return {
    at,
    rateLimit,
    repository: createE2eeTransactionRepository(env.DB, {
      now: () => at,
      rateLimit: rateLimit.enforce,
    }),
  };
}

async function seedEpochOne({ device = deviceB } = {}) {
  await seedAccountAndDocument({ noneRows: 3, lastSeq: 3 });
  await createDevice({ device: deviceA });
  await initializeEpochOne({ cutoff: 3 });
  if (device) await createDevice({ device });
}

async function liveKeyState() {
  return env.DB.prepare(
    "SELECT * FROM document_key_state WHERE document_id = ?1",
  )
    .bind(documentId)
    .first();
}

async function pairingState(pairing = pairingId) {
  return env.DB.prepare("SELECT * FROM pairings WHERE pairing_id = ?1")
    .bind(pairing)
    .first();
}

async function epochByVersion(keyVersion) {
  return env.DB.prepare(
    "SELECT * FROM document_epochs WHERE document_id = ?1 AND key_version = ?2",
  )
    .bind(documentId, keyVersion)
    .first();
}

async function deviceBy(deviceId) {
  return env.DB.prepare("SELECT * FROM devices WHERE device_id = ?1")
    .bind(deviceId)
    .first();
}

async function rows(sql, ...binds) {
  return (
    await env.DB.prepare(sql)
      .bind(...binds)
      .all()
  ).results;
}

function blobText(value) {
  return b64url(new Uint8Array(value));
}

const commitment = (fill) => b64url(bytes(fill, 32));
const nonce = (fill) => b64url(bytes(fill, 32));
const mac = (fill) => b64url(bytes(fill, 32));

async function reserve(repository, pairing = pairingId, device = deviceB) {
  return repository.reservePairing({
    ownerId,
    documentId,
    pairingId: pairing,
    newDeviceId: device.device_id,
  });
}

async function commitBoth(repository, pairing = pairingId) {
  await repository.commitPairing({
    ownerId,
    documentId,
    pairingId: pairing,
    expectedRound: 1,
    deviceId: deviceB.device_id,
    commitment: commitment(0x11),
  });
  await repository.commitPairing({
    ownerId,
    documentId,
    pairingId: pairing,
    expectedRound: 1,
    deviceId: deviceA.device_id,
    commitment: commitment(0x12),
  });
}

async function revealBoth(repository, pairing = pairingId) {
  await repository.revealPairing({
    ownerId,
    documentId,
    pairingId: pairing,
    expectedRound: 1,
    deviceId: deviceB.device_id,
    nonce: nonce(0x21),
    revealMac: mac(0x22),
  });
  await repository.revealPairing({
    ownerId,
    documentId,
    pairingId: pairing,
    expectedRound: 1,
    deviceId: deviceA.device_id,
    nonce: nonce(0x23),
    revealMac: mac(0x24),
  });
}

async function revealedPairing(repository, pairing = pairingId) {
  await reserve(repository, pairing);
  await commitBoth(repository, pairing);
  await revealBoth(repository, pairing);
}

function enrollmentWrap({
  version,
  newDevice = deviceB,
  trusted = deviceA,
  pairing = pairingId,
}) {
  return {
    document_id: documentId,
    key_version: version,
    device_id: newDevice.device_id,
    wrap_algorithm: "AES-256-GCM",
    suite: "P-256/HKDF-SHA-256/AES-256-GCM",
    context: "enrollment",
    sender_device_id: trusted.device_id,
    sender_public_key: trusted.public_key,
    recipient_device_id: newDevice.device_id,
    recipient_public_key: newDevice.public_key,
    ephemeral_public_key: fixture.identifiers.ephemeral_enrollment,
    hkdf_salt: digestText(0x41),
    nonce: b64url(bytes(0x42 + version, 12)),
    wrapped_key: b64url(bytes(0x50 + version, 48)),
    pairing_id: pairing,
    sas_transcript_binding: digestText(0x43),
  };
}

// Builds the frozen grant's parsed record sets from the live base epoch. The
// proposed set adds exactly one enrolled membership for the new device and one
// re-issued confirmation per proposed member under the proposed roster hash.
async function enrollmentGrant({
  newDevice = deviceB,
  trusted = deviceA,
  pairing = pairingId,
  proposedRosterHash = digestText(0x33),
} = {}) {
  const keyState = await liveKeyState();
  const baseVersion = keyState.active_key_version;
  const baseRosterHash = blobText(keyState.roster_hash);
  const cutoff = keyState.plaintext_cutoff_seq;
  const prefixDigest = blobText(keyState.plaintext_prefix_digest);
  const sideRecords = createE2eeSideRecordRepository(env.DB, {
    now: () => NOW,
  });
  const baseMemberships = await sideRecords.listMemberships(
    ownerId,
    documentId,
    baseVersion,
  );
  const baseConfirmations = await sideRecords.listConfirmations(
    ownerId,
    documentId,
    baseVersion,
  );
  const memberships = [
    ...baseMemberships,
    membershipFor(newDevice, {
      key_version: baseVersion,
      role: "enrolled",
      approver_device_id: trusted.device_id,
      pairing_id: pairing,
      mac: mac(0x61),
    }),
  ];
  const confirmations = memberships.map((record, index) =>
    confirmationFor(record, {
      keyVersion: baseVersion,
      rosterHash: proposedRosterHash,
      cutoff,
      prefixDigest,
      context: "enrollment",
      mac: mac(0x70 + index),
    }),
  );
  const wraps = [];
  for (let version = 1; version <= baseVersion; version += 1) {
    wraps.push(enrollmentWrap({ version, newDevice, trusted, pairing }));
  }
  return {
    baseKeyVersion: baseVersion,
    baseRotationId: keyState.rotation_id,
    baseRosterHash,
    proposedRosterHash,
    manifest: encoder.encode("fictional grant manifest"),
    manifestMac: mac(0x36),
    grantMac: mac(0x36),
    proposedRoster: encoder.encode("fictional proposed roster"),
    baseMemberships,
    baseConfirmations,
    memberships,
    confirmations,
    wraps,
  };
}

function approve(repository, grant, pairing = pairingId) {
  return repository.approvePairing({
    ownerId,
    documentId,
    pairingId: pairing,
    expectedRound: 1,
    deviceId: deviceA.device_id,
    grantId,
    ...grant,
  });
}

function activate(
  repository,
  grant,
  { pairing = pairingId, credentialDigest = bytes(9, 32) } = {},
) {
  return repository.activateDeviceFromGrant({
    ownerId,
    documentId,
    pairingId: pairing,
    expectedRound: 1,
    deviceId: deviceB.device_id,
    credentialDigest,
    grantId,
    ...grant,
  });
}

function rotationWrap({ version, recipient, caller, fill }) {
  return {
    document_id: documentId,
    key_version: version,
    device_id: recipient.device_id,
    wrap_algorithm: "AES-256-GCM",
    suite: "P-256/HKDF-SHA-256/AES-256-GCM",
    context: "rotation",
    sender_device_id: caller.device_id,
    sender_public_key: caller.public_key,
    recipient_device_id: recipient.device_id,
    recipient_public_key: recipient.public_key,
    ephemeral_public_key: fixture.identifiers.ephemeral_rotation,
    hkdf_salt: digestText(0xb0 + fill),
    nonce: b64url(bytes(0xb1 + fill, 12)),
    wrapped_key: b64url(bytes(0xb2 + fill, 48)),
    pairing_id: "",
    sas_transcript_binding: "",
  };
}

async function rotationRequest({
  rotationId = rotationIdOne,
  survivors = [deviceA],
  rosterHash = digestText(0x33),
  caller = deviceA,
  expectedRosterHash,
} = {}) {
  const keyState = await liveKeyState();
  const fromVersion = keyState.active_key_version;
  const toVersion = fromVersion + 1;
  const fromRosterHash = expectedRosterHash ?? blobText(keyState.roster_hash);
  const cutoff = keyState.plaintext_cutoff_seq;
  const prefixDigest = blobText(keyState.plaintext_prefix_digest);
  return {
    expectedActiveKeyVersion: fromVersion,
    expectedRotationId: keyState.rotation_id,
    expectedRosterHash: fromRosterHash,
    rotationId,
    rosterHash,
    survivors: survivors.map((device) => device.device_id),
    wraps: survivors.map((device, index) =>
      rotationWrap({
        version: toVersion,
        recipient: device,
        caller,
        fill: index,
      }),
    ),
    memberships: survivors.map((device, index) =>
      membershipFor(device, {
        key_version: toVersion,
        role: "rotation",
        approver_device_id: caller.device_id,
        pairing_id: "",
        mac: mac(0x80 + index),
      }),
    ),
    confirmations: survivors.map((device, index) =>
      confirmationFor(device, {
        keyVersion: toVersion,
        rosterHash,
        cutoff,
        prefixDigest,
        context: "rotation",
        mac: mac(0x90 + index),
      }),
    ),
    transition: {
      document_id: documentId,
      from_key_version: fromVersion,
      to_key_version: toVersion,
      rotation_id: rotationId,
      roster_hash_from: fromRosterHash,
      roster_hash_to: rosterHash,
      successor_key_commitment: mac(0xa0),
      mac_from: mac(0xa1),
      mac_to: mac(0xa2),
    },
  };
}

function rotate(repository, request) {
  return repository.rotateDocumentEpoch({
    ownerId,
    documentId,
    deviceId: deviceA.device_id,
    ...request,
  });
}

async function enrollSecondDevice(repository) {
  await reserve(repository);
  await commitBoth(repository);
  await revealBoth(repository);
  const grant = await enrollmentGrant();
  await approve(repository, grant);
  await activate(repository, grant);
  return grant;
}

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

describe("pairing state machine", () => {
  it("walks reserved, committed, revealed, approved, and activated once", async () => {
    await seedEpochOne();
    const { repository } = await context();
    const reserved = await reserve(repository);
    expect(reserved).toMatchObject({
      state: "reserved",
      round: 1,
      attempts: 0,
      newDeviceId: deviceB.device_id,
      trustedDeviceId: null,
      newCommitment: null,
    });
    const newCommitted = await repository.commitPairing({
      ownerId,
      documentId,
      pairingId,
      expectedRound: 1,
      deviceId: deviceB.device_id,
      commitment: commitment(0x11),
    });
    expect(newCommitted.status).toBe("committed");
    expect(newCommitted.pairing.state).toBe("new_committed");
    expect(newCommitted.pairing.newCommitment).toBe(commitment(0x11));
    const trustedCommitted = await repository.commitPairing({
      ownerId,
      documentId,
      pairingId,
      expectedRound: 1,
      deviceId: deviceA.device_id,
      commitment: commitment(0x12),
    });
    expect(trustedCommitted.pairing.state).toBe("trusted_committed");
    expect(trustedCommitted.pairing.trustedDeviceId).toBe(deviceA.device_id);
    const firstReveal = await repository.revealPairing({
      ownerId,
      documentId,
      pairingId,
      expectedRound: 1,
      deviceId: deviceB.device_id,
      nonce: nonce(0x21),
      revealMac: mac(0x22),
    });
    expect(firstReveal.pairing.state).toBe("revealed");
    const secondReveal = await repository.revealPairing({
      ownerId,
      documentId,
      pairingId,
      expectedRound: 1,
      deviceId: deviceA.device_id,
      nonce: nonce(0x23),
      revealMac: mac(0x24),
    });
    expect(secondReveal.pairing.trustedNonce).toBe(nonce(0x23));

    const grant = await enrollmentGrant();
    const approved = await approve(repository, grant);
    expect(approved.status).toBe("approved");
    expect(approved.pairing.state).toBe("approved");
    expect(approved.snapshot.expiresAt).toBe(
      approved.pairing.expiresAt + 600_000,
    );
    expect(approved.epoch.shareCount).toBe(2);
    const activated = await activate(repository, grant);
    expect(activated.status).toBe("activated");
    expect(activated.pairing.state).toBe("activated");
    expect(activated.device.state).toBe("active");
    expect(activated.keyState.roster_hash).toBe(digestText(0x33));
    expect(activated.memberships).toHaveLength(2);
    expect(activated.confirmations).toHaveLength(2);
    expect(activated.wraps).toHaveLength(1);
    expect((await epochByVersion(1)).share_count).toBe(2);
    expect(await countRows("device_memberships")).toBe(2);
    expect(await countRows("device_key_envelopes")).toBe(2);
  });

  it("checks server-time expiry at commit, reveal, reject, and cancel", async () => {
    await seedEpochOne();
    const early = (await context(NOW)).repository;
    const late = (await context(NOW + 600_001)).repository;
    await reserve(early, pairingId);
    const expiredCommit = await captureError(() =>
      late.commitPairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: 1,
        deviceId: deviceB.device_id,
        commitment: commitment(0x11),
      }),
    );
    expect(expiredCommit).toMatchObject({ code: "pairing_expired" });
    expect((await pairingState()).state).toBe("expired");

    await reserve(early, pairingIdTwo);
    await commitBoth(early, pairingIdTwo);
    const expiredReveal = await captureError(() =>
      late.revealPairing({
        ownerId,
        documentId,
        pairingId: pairingIdTwo,
        expectedRound: 1,
        deviceId: deviceB.device_id,
        nonce: nonce(0x21),
        revealMac: mac(0x22),
      }),
    );
    expect(expiredReveal).toMatchObject({ code: "pairing_expired" });
    expect((await pairingState(pairingIdTwo)).state).toBe("expired");

    await reserve(early, pairingIdThree);
    const expiredReject = await captureError(() =>
      late.rejectPairing({
        ownerId,
        documentId,
        pairingId: pairingIdThree,
        expectedRound: 1,
        deviceId: deviceA.device_id,
        rejectId: b64url(bytes(0x58, 16)),
      }),
    );
    expect(expiredReject).toMatchObject({ code: "pairing_expired" });
    expect((await pairingState(pairingIdThree)).state).toBe("expired");

    await reserve(early, pairingIdFour);
    const expiredCancel = await captureError(() =>
      late.cancelPairing({
        ownerId,
        documentId,
        pairingId: pairingIdFour,
        expectedRound: 1,
        deviceId: deviceB.device_id,
        reason: "user_cancel",
      }),
    );
    expect(expiredCancel).toMatchObject({ code: "pairing_expired" });
    expect((await pairingState(pairingIdFour)).state).toBe("expired");
  });

  it("checks server-time expiry at approval and activation", async () => {
    await seedEpochOne();
    const early = (await context(NOW)).repository;
    const late = (await context(NOW + 600_001)).repository;
    await revealedPairing(early, pairingId);
    const unrevealedGrant = await enrollmentGrant();
    const expiredApprove = await captureError(() =>
      approve(late, unrevealedGrant, pairingId),
    );
    expect(expiredApprove).toMatchObject({ code: "pairing_expired" });

    await revealedPairing(early, pairingIdTwo);
    const grant = await enrollmentGrant({ pairing: pairingIdTwo });
    await approve(early, grant, pairingIdTwo);
    const expiredActivate = await captureError(() =>
      activate(late, grant, { pairing: pairingIdTwo }),
    );
    expect(expiredActivate).toMatchObject({ code: "pairing_expired" });
    expect((await deviceBy(deviceB.device_id)).state).toBe("pending");
    expect(await countRows("device_memberships")).toBe(1);
  });

  it("fences a stale expected round on commit, reveal, and approval", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const before = await pairingState();
    const staleCommit = await captureError(() =>
      repository.commitPairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: 2,
        deviceId: deviceB.device_id,
        commitment: commitment(0x31),
      }),
    );
    expect(staleCommit).toMatchObject({ code: "pairing_round_stale" });
    const staleReveal = await captureError(() =>
      repository.revealPairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: 2,
        deviceId: deviceB.device_id,
        nonce: nonce(0x31),
        revealMac: mac(0x32),
      }),
    );
    expect(staleReveal).toMatchObject({ code: "pairing_round_stale" });
    const grant = await enrollmentGrant();
    const staleApprove = await captureError(() =>
      repository.approvePairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: 2,
        deviceId: deviceA.device_id,
        grantId,
        ...grant,
      }),
    );
    expect(staleApprove).toMatchObject({ code: "pairing_round_stale" });
    expect(await pairingState()).toEqual(before);
    expect(before.state).toBe("revealed");
    expect(before.attempts).toBe(0);
    expect(await countRows("pairing_grant_snapshots")).toBe(0);
  });

  it("returns the recorded reset for an exact reject retry before the stale fence", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const rejectId = b64url(bytes(0x58, 16));
    const committedReset = await repository.rejectPairing({
      ownerId,
      documentId,
      pairingId,
      expectedRound: 1,
      deviceId: deviceA.device_id,
      rejectId,
    });
    expect(committedReset.status).toBe("reset");
    expect(committedReset.reset).toEqual({
      fromRound: 1,
      toRound: 2,
      rejectId,
      createdAt: NOW,
    });
    expect(committedReset.pairing).toMatchObject({
      state: "reserved",
      round: 2,
      attempts: 1,
      newCommitment: null,
      trustedCommitment: null,
      newNonce: null,
      trustedNonce: null,
    });
    const retry = await repository.rejectPairing({
      ownerId,
      documentId,
      pairingId,
      expectedRound: 1,
      deviceId: deviceA.device_id,
      rejectId,
    });
    expect(retry.reset).toEqual(committedReset.reset);
    expect(retry.pairing).toMatchObject({ round: 2, attempts: 1 });
    const stale = await captureError(() =>
      repository.commitPairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: 1,
        deviceId: deviceB.device_id,
        commitment: commitment(0x11),
      }),
    );
    expect(stale).toMatchObject({ code: "pairing_round_stale" });
    expect(await countRows("pairing_round_resets")).toBe(1);
  });

  it("destroys the pairing on the third human rejection with its reject identity", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const first = await repository.rejectPairing({
      ownerId,
      documentId,
      pairingId,
      expectedRound: 1,
      deviceId: deviceA.device_id,
      rejectId: b64url(bytes(0x58, 16)),
    });
    expect(first.pairing).toMatchObject({ round: 2, attempts: 1 });
    const second = await repository.rejectPairing({
      ownerId,
      documentId,
      pairingId,
      expectedRound: 2,
      deviceId: deviceA.device_id,
      rejectId: b64url(bytes(0x59, 16)),
    });
    expect(second.pairing).toMatchObject({ round: 3, attempts: 2 });
    const terminalId = b64url(bytes(0x5a, 16));
    const terminal = await captureError(() =>
      repository.rejectPairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: 3,
        deviceId: deviceA.device_id,
        rejectId: terminalId,
      }),
    );
    expect(terminal).toMatchObject({ code: "attempts_exceeded" });
    expect(await pairingState()).toMatchObject({
      state: "failed_attempts",
      attempts: 3,
      round: 3,
      terminal_reject_id: terminalId,
    });
    const retry = await repository.rejectPairing({
      ownerId,
      documentId,
      pairingId,
      expectedRound: 3,
      deviceId: deviceA.device_id,
      rejectId: terminalId,
    });
    expect(retry.status).toBe("terminal");
    expect(retry.pairing).toMatchObject({
      state: "failed_attempts",
      attempts: 3,
      terminalRejectId: terminalId,
    });
    const other = await captureError(() =>
      repository.rejectPairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: 3,
        deviceId: deviceA.device_id,
        rejectId: b64url(bytes(0x5b, 16)),
      }),
    );
    expect(other).toMatchObject({ code: "attempts_exceeded" });
    expect(await countRows("pairing_round_resets")).toBe(2);
  });

  it("cancels as canceled for a user action and failed for a cryptographic fault", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const canceled = await repository.cancelPairing({
      ownerId,
      documentId,
      pairingId,
      expectedRound: 1,
      deviceId: deviceB.device_id,
      reason: "user_cancel",
    });
    expect(canceled).toMatchObject({
      status: "canceled",
      pairing: { state: "canceled", cancelReason: "user_cancel" },
    });
    const repeat = await repository.cancelPairing({
      ownerId,
      documentId,
      pairingId,
      expectedRound: 1,
      deviceId: deviceB.device_id,
      reason: "user_cancel",
    });
    expect(repeat.pairing).toEqual(canceled.pairing);
    expect(await countRows("pairing_grant_snapshots")).toBe(0);

    await reserve(repository, pairingIdTwo);
    const failed = await repository.cancelPairing({
      ownerId,
      documentId,
      pairingId: pairingIdTwo,
      expectedRound: 1,
      deviceId: deviceB.device_id,
      reason: "sas_mismatch",
    });
    expect(failed).toMatchObject({
      status: "failed",
      pairing: { state: "failed", cancelReason: "sas_mismatch" },
    });
    const otherReason = await captureError(() =>
      repository.cancelPairing({
        ownerId,
        documentId,
        pairingId: pairingIdTwo,
        expectedRound: 1,
        deviceId: deviceB.device_id,
        reason: "grant_unverified",
      }),
    );
    expect(otherReason).toMatchObject({ code: "pairing_replayed" });
    expect((await pairingState(pairingIdTwo)).cancel_reason).toBe(
      "sas_mismatch",
    );
  });

  it("observes a peer round reset through the pairing status read", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const rejectId = b64url(bytes(0x58, 16));
    await repository.rejectPairing({
      ownerId,
      documentId,
      pairingId,
      expectedRound: 1,
      deviceId: deviceA.device_id,
      rejectId,
    });
    const observed = await repository.readPairingStatus({
      ownerId,
      documentId,
      pairingId,
      deviceId: deviceB.device_id,
    });
    expect(observed.pairing).toMatchObject({
      state: "reserved",
      round: 2,
      attempts: 1,
    });
    expect(observed.lastReset).toEqual({
      fromRound: 1,
      toRound: 2,
      rejectId,
      createdAt: NOW,
    });
    const missing = await captureError(() =>
      repository.readPairingStatus({
        ownerId,
        documentId,
        pairingId: pairingIdThree,
        deviceId: deviceB.device_id,
      }),
    );
    expect(missing).toMatchObject({ code: "not_found" });
    await createDevice({ device: deviceC, credentialDigest: bytes(0x9b, 32) });
    const outsider = await captureError(() =>
      repository.readPairingStatus({
        ownerId,
        documentId,
        pairingId,
        deviceId: deviceC.device_id,
      }),
    );
    expect(outsider).toMatchObject({ code: "not_found" });
  });

  it("lets a candidate active trusted device read the pairing before pinning", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await reserve(repository);
    const candidate = {
      device_id: b64url(bytes(0xe0, 32)),
      public_key: deviceC.public_key,
    };
    await insertRow(
      "devices",
      deviceRow({
        device_id: candidate.device_id,
        state: "active",
        activated_at: NOW,
        public_key_x: deviceC.public_key.x,
        public_key_y: deviceC.public_key.y,
      }),
    );
    const observed = await repository.readPairingStatus({
      ownerId,
      documentId,
      pairingId,
      deviceId: candidate.device_id,
    });
    expect(observed.pairing).toMatchObject({
      state: "reserved",
      newDeviceId: deviceB.device_id,
      trustedDeviceId: null,
    });
    await commitBoth(repository);
    const pinnedOut = await captureError(() =>
      repository.readPairingStatus({
        ownerId,
        documentId,
        pairingId,
        deviceId: candidate.device_id,
      }),
    );
    expect(pinnedOut).toMatchObject({ code: "not_found" });
  });

  it("never replaces a committed commitment or a revealed nonce", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await reserve(repository);
    await repository.commitPairing({
      ownerId,
      documentId,
      pairingId,
      expectedRound: 1,
      deviceId: deviceB.device_id,
      commitment: commitment(0x11),
    });
    const exact = await repository.commitPairing({
      ownerId,
      documentId,
      pairingId,
      expectedRound: 1,
      deviceId: deviceB.device_id,
      commitment: commitment(0x11),
    });
    expect(exact.pairing.newCommitment).toBe(commitment(0x11));
    const replaced = await captureError(() =>
      repository.commitPairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: 1,
        deviceId: deviceB.device_id,
        commitment: commitment(0x13),
      }),
    );
    expect(replaced).toMatchObject({ code: "pairing_replayed" });
    expect(blobText((await pairingState()).new_commitment)).toBe(
      commitment(0x11),
    );

    await repository.commitPairing({
      ownerId,
      documentId,
      pairingId,
      expectedRound: 1,
      deviceId: deviceA.device_id,
      commitment: commitment(0x12),
    });
    await repository.revealPairing({
      ownerId,
      documentId,
      pairingId,
      expectedRound: 1,
      deviceId: deviceB.device_id,
      nonce: nonce(0x21),
      revealMac: mac(0x22),
    });
    const exactReveal = await repository.revealPairing({
      ownerId,
      documentId,
      pairingId,
      expectedRound: 1,
      deviceId: deviceB.device_id,
      nonce: nonce(0x21),
      revealMac: mac(0x22),
    });
    expect(exactReveal.status).toBe("revealed");
    const replacedReveal = await captureError(() =>
      repository.revealPairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: 1,
        deviceId: deviceB.device_id,
        nonce: nonce(0x25),
        revealMac: mac(0x26),
      }),
    );
    expect(replacedReveal).toMatchObject({ code: "pairing_replayed" });
  });

  it("refuses a second live reservation and a consumed pairing replay", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await reserve(repository);
    const replay = await captureError(() =>
      repository.reservePairing({
        ownerId,
        documentId,
        pairingId: pairingIdTwo,
        newDeviceId: deviceB.device_id,
      }),
    );
    expect(replay).toMatchObject({ code: "pairing_replayed" });
    await repository.cancelPairing({
      ownerId,
      documentId,
      pairingId,
      expectedRound: 1,
      deviceId: deviceB.device_id,
      reason: "user_cancel",
    });
    const consumed = await captureError(() =>
      repository.commitPairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: 1,
        deviceId: deviceB.device_id,
        commitment: commitment(0x11),
      }),
    );
    expect(consumed).toMatchObject({ code: "pairing_replayed" });
  });
});

describe("approval staging", () => {
  it("stages one immutable snapshot and one share, and an exact retry spends nothing", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const grant = await enrollmentGrant();
    const approved = await approve(repository, grant);
    expect(approved.status).toBe("approved");
    expect(approved.snapshot).toMatchObject({
      grantId,
      pairingId,
      baseKeyVersion: 1,
      baseRotationId: "",
      manifestMac: mac(0x36),
    });
    expect(new TextDecoder().decode(approved.snapshot.manifest)).toBe(
      "fictional grant manifest",
    );
    expect(approved.epoch.shareCount).toBe(2);
    const retry = await approve(repository, grant);
    expect(retry.status).toBe("read_back");
    expect(retry.snapshot).toEqual(approved.snapshot);
    expect((await epochByVersion(1)).share_count).toBe(2);
    expect(await countRows("pairing_grant_snapshots")).toBe(1);
    expect((await pairingState()).state).toBe("approved");
    const different = await captureError(() =>
      approve(repository, {
        ...grant,
        manifestMac: mac(0x37),
        grantMac: mac(0x37),
      }),
    );
    expect(different).toMatchObject({ code: "key_state_conflict" });
    expect((await epochByVersion(1)).share_count).toBe(2);
  });

  it("rejects a stale base with the current key state", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const grant = await enrollmentGrant();
    const stale = await captureError(() =>
      approve(repository, { ...grant, baseRosterHash: digestText(0x44) }),
    );
    expect(stale).toMatchObject({ code: "key_state_conflict" });
    expect(stale.keyState).toMatchObject({
      active_key_version: 1,
      roster_hash: digestText(0x11),
    });
    expect(await countRows("pairing_grant_snapshots")).toBe(0);
    expect((await pairingState()).state).toBe("revealed");
  });

  it("fails approval while a cutover is pending and at the 64-share cap", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const grant = await enrollmentGrant();
    await env.DB.prepare(
      "UPDATE document_key_state SET write_paused = 1, pending_cutover = 1 WHERE document_id = ?1",
    )
      .bind(documentId)
      .run();
    const paused = await captureError(() => approve(repository, grant));
    expect(paused).toMatchObject({ code: "write_paused" });
    await env.DB.prepare(
      "UPDATE document_key_state SET write_paused = 0, pending_cutover = 0 WHERE document_id = ?1",
    )
      .bind(documentId)
      .run();
    await env.DB.prepare(
      "UPDATE document_epochs SET share_count = 64 WHERE document_id = ?1 AND key_version = 1",
    )
      .bind(documentId)
      .run();
    const capped = await captureError(() => approve(repository, grant));
    expect(capped).toMatchObject({ code: "epoch_budget_exhausted" });
    expect(await countRows("pairing_grant_snapshots")).toBe(0);
  });

  it("races two approvals into exactly one share debit", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const grant = await enrollmentGrant();
    const results = await Promise.all([
      approve(repository, grant),
      approve(repository, grant),
    ]);
    expect(results.map((result) => result.status).toSorted()).toEqual([
      "approved",
      "read_back",
    ]);
    expect(results[0].snapshot.grantId).toBe(results[1].snapshot.grantId);
    expect((await epochByVersion(1)).share_count).toBe(2);
    expect(await countRows("pairing_grant_snapshots")).toBe(1);
  });
});

describe("activation", () => {
  it("activates in one batch with membership, confirmation, wrap, and consumption", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const grant = await enrollmentGrant();
    await approve(repository, grant);
    const activated = await activate(repository, grant);
    expect(activated.status).toBe("activated");
    expect(activated.device).toMatchObject({
      deviceId: deviceB.device_id,
      state: "active",
    });
    expect(activated.pairing.state).toBe("activated");
    const keyState = await liveKeyState();
    expect(blobText(keyState.roster_hash)).toBe(digestText(0x33));
    expect(keyState.roster_revision).toBe(1);
    expect(keyState.write_paused).toBe(0);
    expect((await epochByVersion(1)).share_count).toBe(2);
    expect(blobText((await epochByVersion(1)).roster_hash)).toBe(
      digestText(0x33),
    );
    const confirmations = await rows(
      "SELECT context, roster_hash FROM key_confirmations WHERE document_id = ?1 ORDER BY device_id",
      documentId,
    );
    expect(confirmations).toHaveLength(2);
    for (const record of confirmations) {
      expect(record.context).toBe("enrollment");
      expect(blobText(record.roster_hash)).toBe(digestText(0x33));
    }
    const wraps = await rows(
      "SELECT device_id FROM device_key_envelopes WHERE document_id = ?1 AND key_version = 1",
      documentId,
    );
    expect(wraps.map((row) => row.device_id).toSorted()).toEqual(
      [deviceA.device_id, deviceB.device_id].toSorted(),
    );
  });

  it("reads the committed activation back for an exact retry", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const grant = await enrollmentGrant();
    await approve(repository, grant);
    const activated = await activate(repository, grant);
    const retry = await activate(repository, grant);
    expect(retry.status).toBe("read_back");
    expect(retry.device).toEqual(activated.device);
    expect(retry.keyState).toEqual(activated.keyState);
    expect(retry.memberships).toEqual(activated.memberships);
    expect(await countRows("device_memberships")).toBe(2);
    expect(await countRows("key_confirmations")).toBe(2);
    expect(await countRows("device_key_envelopes")).toBe(2);
    expect((await liveKeyState()).roster_revision).toBe(1);
  });

  it("rolls the whole activation back on a failing step", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const grant = await enrollmentGrant();
    await approve(repository, grant);

    await env.DB.prepare(
      "UPDATE devices SET state = 'revoked', revoked_at = ?2, revoked_at_key_version = 1 WHERE device_id = ?1",
    )
      .bind(deviceA.device_id, NOW)
      .run();
    const revokedApprover = await captureError(() =>
      activate(repository, grant),
    );
    expect(revokedApprover).toMatchObject({ code: "device_revoked" });
    await env.DB.prepare(
      "UPDATE devices SET state = 'active', revoked_at = NULL, revoked_at_key_version = NULL WHERE device_id = ?1",
    )
      .bind(deviceA.device_id)
      .run();

    await insertRow("device_key_envelopes", {
      document_id: documentId,
      key_version: 1,
      device_id: deviceB.device_id,
      wrap_algorithm: "AES-256-GCM",
      suite: "P-256/HKDF-SHA-256/AES-256-GCM",
      context: "enrollment",
      sender_device_id: deviceA.device_id,
      sender_public_key_crv: "P-256",
      sender_public_key_x: deviceA.public_key.x,
      sender_public_key_y: deviceA.public_key.y,
      recipient_device_id: deviceB.device_id,
      recipient_public_key_crv: "P-256",
      recipient_public_key_x: deviceB.public_key.x,
      recipient_public_key_y: deviceB.public_key.y,
      ephemeral_public_key_crv: "P-256",
      ephemeral_public_key_x: fixture.identifiers.ephemeral_enrollment.x,
      ephemeral_public_key_y: fixture.identifiers.ephemeral_enrollment.y,
      hkdf_salt: bytes(0x61, 32),
      nonce: bytes(0x62, 12),
      wrapped_key: bytes(0x63, 48),
      pairing_id: pairingId,
      sas_transcript_binding: bytes(0x64, 32),
      created_at: NOW,
    });
    const conflictingWrap = await captureError(() =>
      activate(repository, grant),
    );
    expect(conflictingWrap).toMatchObject({ code: "key_state_conflict" });
    expect(await countRows("device_memberships")).toBe(1);
    expect(await countRows("key_confirmations")).toBe(1);
    expect((await deviceBy(deviceB.device_id)).state).toBe("pending");
    expect(blobText((await liveKeyState()).roster_hash)).toBe(digestText(0x11));
    await env.DB.prepare(
      "DELETE FROM device_key_envelopes WHERE document_id = ?1 AND device_id = ?2 AND key_version = 1 AND context = 'enrollment'",
    )
      .bind(documentId, deviceB.device_id)
      .run();

    await env.DB.prepare(
      "UPDATE document_epochs SET closed_at = ?2 WHERE document_id = ?1 AND key_version = 1",
    )
      .bind(documentId, NOW)
      .run();
    const closedEpoch = await captureError(() => activate(repository, grant));
    expect(closedEpoch).toMatchObject({ code: "key_state_conflict" });
    expect(await countRows("device_memberships")).toBe(1);
    expect((await deviceBy(deviceB.device_id)).state).toBe("pending");
  });

  it("loses an activation whose batch is beaten by a competing roster write", async () => {
    await seedEpochOne();
    const { rateLimit } = await context();
    const approved = (await context()).repository;
    await revealedPairing(approved);
    const grant = await enrollmentGrant();
    await approve(approved, grant);
    let injected = false;
    const racingDb = {
      prepare: (sql) => env.DB.prepare(sql),
      batch: async (statements) => {
        if (!injected) {
          injected = true;
          await env.DB.prepare(
            "UPDATE document_key_state SET roster_hash = ?2, roster_revision = 1 WHERE document_id = ?1",
          )
            .bind(documentId, bytes(0x77, 32))
            .run();
        }
        return env.DB.batch(statements);
      },
    };
    const racing = createE2eeTransactionRepository(racingDb, {
      now: () => NOW,
      rateLimit: rateLimit.enforce,
    });
    const lost = await captureError(() => activate(racing, grant));
    expect(lost).toMatchObject({ code: "key_state_conflict" });
    expect(lost.keyState.roster_hash).toBe(b64url(bytes(0x77, 32)));
    expect(await countRows("device_memberships")).toBe(1);
    expect(await countRows("key_confirmations")).toBe(1);
    expect((await deviceBy(deviceB.device_id)).state).toBe("pending");
    expect((await pairingState()).state).toBe("approved");
  });

  it("loses a concurrent activation cleanly and keeps one committed winner", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const grant = await enrollmentGrant();
    await approve(repository, grant);
    const results = await Promise.all([
      activate(repository, grant),
      activate(repository, grant),
    ]);
    expect(results.map((result) => result.status).toSorted()).toEqual([
      "activated",
      "read_back",
    ]);
    expect(await countRows("device_memberships")).toBe(2);
    expect(await countRows("device_key_envelopes")).toBe(2);
    expect((await deviceBy(deviceB.device_id)).state).toBe("active");
    expect((await liveKeyState()).roster_revision).toBe(1);
  });

  it("rejects a mismatched or expired device credential without writing", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const grant = await enrollmentGrant();
    await approve(repository, grant);
    const mismatched = await captureError(() =>
      activate(repository, grant, { credentialDigest: bytes(0x9c, 32) }),
    );
    expect(mismatched).toMatchObject({ code: "device_session_invalid" });
    await env.DB.prepare(
      "UPDATE devices SET credential_expires_at = ?2 WHERE device_id = ?1",
    )
      .bind(deviceB.device_id, NOW)
      .run();
    const expired = await captureError(() => activate(repository, grant));
    expect(expired).toMatchObject({ code: "device_session_invalid" });
    expect(await countRows("device_memberships")).toBe(1);
    expect((await deviceBy(deviceB.device_id)).state).toBe("pending");
  });

  it("rejects a pre-approval activation as pending and a paused document", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const grant = await enrollmentGrant();
    const beforeApproval = await captureError(() =>
      activate(repository, grant),
    );
    expect(beforeApproval).toMatchObject({ code: "device_pending" });
    await approve(repository, grant);
    await env.DB.prepare(
      "UPDATE document_key_state SET write_paused = 1, pending_cutover = 1 WHERE document_id = ?1",
    )
      .bind(documentId)
      .run();
    const paused = await captureError(() => activate(repository, grant));
    expect(paused).toMatchObject({ code: "write_paused" });
    expect(await countRows("device_memberships")).toBe(1);
  });
});

describe("rotation", () => {
  it("rotates the epoch atomically with one share per survivor", async () => {
    await seedEpochOne();
    const { repository } = await context();
    const request = await rotationRequest();
    const committed = await rotate(repository, request);
    expect(committed.status).toBe("committed");
    expect(committed.keyState).toMatchObject({
      active_key_version: 2,
      rotation_id: rotationIdOne,
      roster_hash: digestText(0x33),
      write_paused: false,
      pending_cutover: false,
    });
    expect(committed.epoch).toMatchObject({
      keyVersion: 2,
      closedAt: null,
      shareCount: 1,
    });
    expect(committed.wraps).toHaveLength(1);
    expect(committed.memberships).toHaveLength(1);
    expect(committed.confirmations).toHaveLength(1);
    const previous = await epochByVersion(1);
    expect(previous.closed_at).toBe(NOW);
    expect(blobText(previous.roster_hash)).toBe(digestText(0x11));
    expect(await countRows("epoch_transitions")).toBe(1);
    expect((await liveKeyState()).roster_revision).toBe(1);
  });

  it("reads back an exact rotation_id retry and rejects regenerated records", async () => {
    await seedEpochOne();
    const { repository } = await context();
    const request = await rotationRequest();
    const committed = await rotate(repository, request);
    const retry = await rotate(repository, request);
    expect(retry.status).toBe("read_back");
    expect(retry.keyState).toEqual(committed.keyState);
    expect(retry.epoch).toEqual(committed.epoch);
    expect(retry.wraps).toEqual(committed.wraps);
    expect(await countRows("document_epochs")).toBe(2);
    const regenerated = await captureError(() =>
      rotate(repository, {
        ...request,
        wraps: [
          rotationWrap({
            version: 2,
            recipient: deviceA,
            caller: deviceA,
            fill: 5,
          }),
        ],
      }),
    );
    expect(regenerated).toMatchObject({ code: "rotation_conflict" });
    expect(await countRows("device_key_envelopes")).toBe(2);
  });

  it("loses a rotation whose batch is beaten by a competing writer", async () => {
    await seedEpochOne();
    const { rateLimit } = await context();
    let injected = false;
    const racingDb = {
      prepare: (sql) => env.DB.prepare(sql),
      batch: async (statements) => {
        if (!injected) {
          injected = true;
          await env.DB.prepare(
            "UPDATE document_key_state SET active_key_version = 2, rotation_id = ?2 WHERE document_id = ?1",
          )
            .bind(documentId, rotationIdTwo)
            .run();
        }
        return env.DB.batch(statements);
      },
    };
    const racing = createE2eeTransactionRepository(racingDb, {
      now: () => NOW,
      rateLimit: rateLimit.enforce,
    });
    const request = await rotationRequest();
    const lost = await captureError(() => rotate(racing, request));
    expect(lost).toMatchObject({ code: "rotation_conflict" });
    expect(lost.keyState).toMatchObject({
      active_key_version: 2,
      rotation_id: rotationIdTwo,
    });
    expect(await countRows("document_epochs")).toBe(1);
    expect(await countRows("device_key_envelopes")).toBe(1);
  });

  it("races two rotations into one committed winner with a distinct conflict", async () => {
    await seedEpochOne();
    const { repository } = await context();
    const first = await rotationRequest({ rotationId: rotationIdOne });
    const second = await rotationRequest({ rotationId: rotationIdTwo });
    const results = await Promise.all([
      rotate(repository, first).catch((error) => error),
      rotate(repository, second).catch((error) => error),
    ]);
    const committed = results.filter(
      (result) => result?.status === "committed",
    );
    const conflicts = results.filter(
      (result) =>
        result instanceof Error && result.code === "rotation_conflict",
    );
    expect(committed).toHaveLength(1);
    expect(conflicts).toHaveLength(1);
    const open = await rows(
      "SELECT key_version FROM document_epochs WHERE document_id = ?1 AND closed_at IS NULL",
      documentId,
    );
    expect(open).toHaveLength(1);
    expect((await liveKeyState()).rotation_id).toBe(
      committed[0].keyState.rotation_id,
    );
    expect((await epochByVersion(1)).closed_at).toBe(NOW);
  });

  it("rejects an incomplete, unrevoked, or inactive survivor set", async () => {
    await seedEpochOne();
    const { repository } = await context();
    const complete = await rotationRequest();
    const incomplete = await captureError(() =>
      rotate(repository, {
        ...complete,
        wraps: [],
        memberships: [],
        confirmations: [],
      }),
    );
    expect(incomplete).toMatchObject({ code: "roster_mismatch" });

    await enrollSecondDevice(repository);
    const keyState = await liveKeyState();
    const expectedRosterHash = blobText(keyState.roster_hash);
    const omittedRequest = await rotationRequest({
      survivors: [deviceA],
      expectedRosterHash,
    });
    const omitted = await captureError(() =>
      rotate(repository, omittedRequest),
    );
    expect(omitted).toMatchObject({ code: "roster_mismatch" });

    await env.DB.prepare(
      "UPDATE devices SET state = 'revoked', revoked_at = ?2, revoked_at_key_version = 1 WHERE device_id = ?1",
    )
      .bind(deviceB.device_id, NOW)
      .run();
    const inactiveRequest = await rotationRequest({
      survivors: [deviceA, deviceB],
      expectedRosterHash,
    });
    const inactive = await captureError(() =>
      rotate(repository, inactiveRequest),
    );
    expect(inactive).toMatchObject({ code: "roster_mismatch" });

    const staleRosterRequest = await rotationRequest({
      survivors: [deviceA],
      expectedRosterHash: digestText(0x48),
    });
    const staleRoster = await captureError(() =>
      rotate(repository, staleRosterRequest),
    );
    expect(staleRoster).toMatchObject({ code: "roster_mismatch" });
    expect(staleRoster.keyState).toMatchObject({ active_key_version: 1 });
    expect(await epochByVersion(2)).toBeNull();
  });

  it("enforces rotation spacing and the hourly window", async () => {
    await seedEpochOne();
    await rotate((await context()).repository, await rotationRequest());
    const immediateRequest = await rotationRequest({
      rotationId: rotationIdTwo,
    });
    const immediateRepository = (await context(NOW + 1_000)).repository;
    const immediate = await captureError(() =>
      rotate(immediateRepository, immediateRequest),
    );
    expect(immediate).toMatchObject({ code: "rate_limited" });
    expect(immediate.retryAfter).toBeGreaterThan(0);
    expect(immediate.retryAfter).toBeLessThanOrEqual(60);
    const later = await context(NOW + 61_000);
    for (let index = 0; index < 3; index += 1) {
      await later.rateLimit.enforce(
        [E2EE_RATE_LIMIT_POLICIES.epochRotationDocument],
        { account: documentId },
      );
    }
    const limitedRequest = await rotationRequest({
      rotationId: rotationIdThree,
    });
    const limited = await captureError(() =>
      rotate(later.repository, limitedRequest),
    );
    expect(limited).toMatchObject({ code: "rate_limited" });
    expect(limited.retryAfter).toBeGreaterThan(0);
  });
});

describe("revocation", () => {
  it("cuts over in one batch and gives the target no new-epoch wrap", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    const request = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA],
      rosterHash: digestText(0x35),
      expectedRosterHash: rosterHash,
    });
    const revoked = await repository.revokeDevice({
      ownerId,
      documentId,
      deviceId: deviceB.device_id,
      revocationId: b64url(bytes(0x99, 16)),
      expectedActiveKeyVersion: 1,
      expectedRotationId: "",
      expectedRosterHash: rosterHash,
      cutover: {
        callerDeviceId: deviceA.device_id,
        rotationId: rotationIdOne,
        rosterHash: request.rosterHash,
        survivors: request.survivors,
        wraps: request.wraps,
        memberships: request.memberships,
        confirmations: request.confirmations,
        transition: request.transition,
      },
    });
    expect(revoked.status).toBe("revoked");
    expect(revoked.device).toMatchObject({
      deviceId: deviceB.device_id,
      state: "revoked",
      revokedAtKeyVersion: 1,
    });
    expect(revoked.keyState).toMatchObject({
      active_key_version: 2,
      rotation_id: rotationIdOne,
      write_paused: false,
      roster_hash: digestText(0x35),
    });
    const targetWraps = await rows(
      "SELECT key_version FROM device_key_envelopes WHERE document_id = ?1 AND device_id = ?2",
      documentId,
      deviceB.device_id,
    );
    expect(targetWraps.map((row) => row.key_version)).toEqual([1]);
    expect(await countRows("document_epochs")).toBe(2);
    expect((await epochByVersion(1)).closed_at).toBe(NOW);
  });

  it("rejects a cutover that keeps the revoked target in the survivor set", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    const request = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA, deviceB],
      rosterHash: digestText(0x35),
      expectedRosterHash: rosterHash,
    });
    const included = await captureError(() =>
      repository.revokeDevice({
        ownerId,
        documentId,
        deviceId: deviceB.device_id,
        revocationId: b64url(bytes(0x99, 16)),
        expectedActiveKeyVersion: 1,
        expectedRotationId: "",
        expectedRosterHash: rosterHash,
        cutover: {
          callerDeviceId: deviceA.device_id,
          rotationId: rotationIdOne,
          rosterHash: request.rosterHash,
          survivors: request.survivors,
          wraps: request.wraps,
          memberships: request.memberships,
          confirmations: request.confirmations,
          transition: request.transition,
        },
      }),
    );
    expect(included).toMatchObject({ code: "roster_mismatch" });
    expect((await deviceBy(deviceB.device_id)).state).toBe("active");
    expect(await countRows("document_epochs")).toBe(1);
  });

  it("pauses writes in one batch and clears the pause only through rotation", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    const revoked = await repository.revokeDevice({
      ownerId,
      documentId,
      deviceId: deviceB.device_id,
      revocationId: b64url(bytes(0x9a, 16)),
      expectedActiveKeyVersion: 1,
      expectedRotationId: "",
      expectedRosterHash: rosterHash,
    });
    expect(revoked).toMatchObject({
      status: "revoked",
      cutover: null,
      keyState: { write_paused: true, pending_cutover: true },
    });
    const paused = await liveKeyState();
    expect(blobText(paused.roster_hash)).toBe(rosterHash);
    expect(await countRows("document_epochs")).toBe(1);
    expect(await countRows("key_confirmations")).toBe(2);
    const appends = createSessionChangeRepository(env.DB, {
      now: () => NOW + 1,
    });
    const appendError = await captureError(() =>
      appends.append(ownerId, documentId, [
        aesEnvelope({ changeId: hexId(0x300), nonceFill: 0x31 }),
      ]),
    );
    expect(appendError).toMatchObject({ code: "write_paused" });
    const rotation = await rotate(
      repository,
      await rotationRequest({
        survivors: [deviceA],
        rosterHash: digestText(0x36),
        expectedRosterHash: rosterHash,
      }),
    );
    expect(rotation.status).toBe("committed");
    expect(rotation.keyState).toMatchObject({
      active_key_version: 2,
      write_paused: false,
      pending_cutover: false,
    });
  });

  it("guards the last active device and keeps every key-material row", async () => {
    await seedEpochOne();
    const { repository } = await context();
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    const unacknowledged = await captureError(() =>
      repository.revokeDevice({
        ownerId,
        documentId,
        deviceId: deviceA.device_id,
        revocationId: b64url(bytes(0x9b, 16)),
        expectedActiveKeyVersion: 1,
        expectedRotationId: "",
        expectedRosterHash: rosterHash,
      }),
    );
    expect(unacknowledged).toMatchObject({ code: "last_device_revocation" });
    const acknowledged = await repository.revokeDevice({
      ownerId,
      documentId,
      deviceId: deviceA.device_id,
      revocationId: b64url(bytes(0x9b, 16)),
      expectedActiveKeyVersion: 1,
      expectedRotationId: "",
      expectedRosterHash: rosterHash,
      acknowledgeUnrecoverable: true,
    });
    expect(acknowledged).toMatchObject({
      status: "revoked",
      keyState: { write_paused: true, pending_cutover: true },
    });
    expect(await countRows("device_memberships")).toBe(1);
    expect(await countRows("key_confirmations")).toBe(1);
    expect(await countRows("device_key_envelopes")).toBe(1);
    expect(await countRows("document_epochs")).toBe(1);
  });

  it("returns the committed result for a repeated revocation", async () => {
    await seedEpochOne();
    const { repository } = await context();
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    await repository.revokeDevice({
      ownerId,
      documentId,
      deviceId: deviceA.device_id,
      revocationId: b64url(bytes(0x9c, 16)),
      expectedActiveKeyVersion: 1,
      expectedRotationId: "",
      expectedRosterHash: rosterHash,
      acknowledgeUnrecoverable: true,
    });
    const repeated = await repository.revokeDevice({
      ownerId,
      documentId,
      deviceId: deviceA.device_id,
      revocationId: b64url(bytes(0x9c, 16)),
      expectedActiveKeyVersion: 1,
      expectedRotationId: "",
      expectedRosterHash: rosterHash,
      acknowledgeUnrecoverable: true,
    });
    expect(repeated.status).toBe("read_back");
    expect(repeated.device).toMatchObject({ state: "revoked" });
    expect(repeated.keyState.write_paused).toBe(true);
    expect(await countRows("document_epochs")).toBe(1);
  });
});

describe("isolation, caps, and rate limits", () => {
  it("isolates a foreign owner from every pairing and key transaction", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await seedAccountAndDocument({
      owner: foreignOwnerId,
      document: foreignDocumentId,
      noneRows: 0,
      lastSeq: 0,
    });
    const foreignDevice = {
      device_id: b64url(bytes(0xd8, 32)),
      public_key: deviceC.public_key,
    };
    await createDevice({
      owner: foreignOwnerId,
      device: foreignDevice,
      credentialDigest: bytes(0x9d, 32),
    });
    const foreignPairing = b64url(bytes(0xd9, 16));
    await insertRow("pairings", {
      pairing_id: foreignPairing,
      document_id: foreignDocumentId,
      owner_id: foreignOwnerId,
      new_device_id: foreignDevice.device_id,
      trusted_device_id: null,
      state: "reserved",
      round: 1,
      attempts: 0,
      created_at: NOW,
      updated_at: NOW,
      expires_at: NOW + 600_000,
    });
    const foreignOperations = [
      () =>
        repository.commitPairing({
          ownerId,
          documentId,
          pairingId: foreignPairing,
          expectedRound: 1,
          deviceId: foreignDevice.device_id,
          commitment: commitment(0x11),
        }),
      () =>
        repository.readPairingStatus({
          ownerId,
          documentId,
          pairingId: foreignPairing,
          deviceId: foreignDevice.device_id,
        }),
      () =>
        repository.reservePairing({
          ownerId,
          documentId: foreignDocumentId,
          pairingId: b64url(bytes(0xda, 16)),
          newDeviceId: deviceB.device_id,
        }),
      () =>
        repository.rotateDocumentEpoch({
          ownerId,
          documentId: foreignDocumentId,
          deviceId: foreignDevice.device_id,
          expectedActiveKeyVersion: 1,
          expectedRotationId: "",
          expectedRosterHash: digestText(0x11),
          rotationId: rotationIdOne,
          rosterHash: digestText(0x33),
          survivors: [foreignDevice.device_id],
          wraps: [],
          memberships: [],
          confirmations: [],
          transition: {},
        }),
      () =>
        repository.revokeDevice({
          ownerId,
          documentId: foreignDocumentId,
          deviceId: foreignDevice.device_id,
          revocationId: b64url(bytes(0xdb, 16)),
          expectedActiveKeyVersion: 1,
          expectedRotationId: "",
          expectedRosterHash: digestText(0x11),
        }),
      () =>
        repository.activateDeviceFromGrant({
          ownerId,
          documentId,
          pairingId: foreignPairing,
          expectedRound: 1,
          deviceId: foreignDevice.device_id,
          credentialDigest: bytes(0x9d, 32),
          grantId,
          grantMac: mac(0x36),
        }),
      () =>
        repository.cancelPairing({
          ownerId,
          documentId,
          pairingId: foreignPairing,
          expectedRound: 1,
          deviceId: foreignDevice.device_id,
          reason: "user_cancel",
        }),
    ];
    for (const operation of foreignOperations) {
      const error = await captureError(operation);
      expect(error).toMatchObject({ code: "not_found" });
    }
    expect((await pairingState(foreignPairing)).state).toBe("reserved");
  });

  it("enforces the account device cap and the pairing creation window", async () => {
    await seedEpochOne();
    const { repository } = await context();
    for (let index = 0; index < 10; index += 1) {
      await insertRow(
        "devices",
        deviceRow({
          device_id: b64url(bytes(0xd0 + index, 32)),
          public_key_x: deviceC.public_key.x,
          public_key_y: deviceC.public_key.y,
        }),
      );
    }
    const overCap = await captureError(() => reserve(repository));
    expect(overCap).toMatchObject({ code: "device_limit_exceeded" });
    await env.DB.prepare(
      "UPDATE devices SET state = 'revoked', revoked_at = ?2, revoked_at_key_version = 1 WHERE state = 'pending' AND device_id <> ?1",
    )
      .bind(deviceB.device_id, NOW)
      .run();
    for (let index = 0; index < 5; index += 1) {
      const pairing = b64url(bytes(0xc8 + index, 16));
      await reserve(repository, pairing);
      await repository.cancelPairing({
        ownerId,
        documentId,
        pairingId: pairing,
        expectedRound: 1,
        deviceId: deviceB.device_id,
        reason: "user_cancel",
      });
    }
    const limited = await captureError(() =>
      reserve(repository, b64url(bytes(0xcf, 16))),
    );
    expect(limited).toMatchObject({ code: "rate_limited" });
    expect(limited.retryAfter).toBeGreaterThan(0);
    expect(limited.retryAfter).toBeLessThanOrEqual(600);
  });

  it("enforces the approval window", async () => {
    await seedEpochOne();
    const { repository, rateLimit } = await context();
    await revealedPairing(repository);
    const grant = await enrollmentGrant();
    for (let index = 0; index < 10; index += 1) {
      await rateLimit.enforce(
        [E2EE_RATE_LIMIT_POLICIES.pairingApprovalAccount],
        { account: ownerId },
      );
    }
    const limited = await captureError(() => approve(repository, grant));
    expect(limited).toMatchObject({ code: "rate_limited" });
    expect(limited.retryAfter).toBeGreaterThan(0);
    expect(await countRows("pairing_grant_snapshots")).toBe(0);
  });
});

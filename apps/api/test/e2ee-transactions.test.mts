import { applyD1Migrations, env, reset } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import contractFixture from "../../../docs/contracts/e2ee-v1.json";
import {
  decodeBase64Url,
  encodeBase64Url,
  encodeGrantManifest,
  encodeRoster,
} from "../../../packages/sync-contract/e2ee.mjs";
import { createAuthRateLimiter } from "../rate-limits/limiter.mjs";
import { E2EE_RATE_LIMIT_POLICIES } from "../rate-limits/policy.mjs";
import { createSessionChangeRepository } from "../repositories/changes.mjs";
import {
  createE2eeTransactionRepository,
  E2EE_TRANSACTION_CLOCK_SQL,
} from "../repositories/e2ee-transactions.mjs";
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

const pairingIdTwo = contractFixture.identifiers.pairing_id_two;
const pairingIdThree = b64url(bytes(0xc0, 16));
const pairingIdFour = b64url(bytes(0xc1, 16));
const rotationIdOne = contractFixture.identifiers.rotation_id;
const rotationIdTwo = b64url(bytes(0xc5, 16));
const rotationIdThree = b64url(bytes(0xc6, 16));
const sessionDigest = bytes(0xd1, 32);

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

function repositoryFor(db, at = NOW) {
  return createE2eeTransactionRepository(db, {
    now: () => at,
    rateLimit: async () => {},
  });
}

async function sha256(value) {
  const hash = await crypto.subtle.digest("SHA-256", value);
  return encodeBase64Url(new Uint8Array(hash));
}

function blobText(value) {
  return b64url(new Uint8Array(value));
}

async function rosterHashOf(keyVersion, members) {
  return sha256(
    encodeRoster({
      document_id: documentId,
      key_version: keyVersion,
      members: members.map((record) => ({
        device_id: record.device_id,
        public_key: record.public_key,
        mac: record.mac,
      })),
    }),
  );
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

const commitment = (fill) => b64url(bytes(fill, 32));
const nonce = (fill) => b64url(bytes(fill, 32));
const mac = (fill) => b64url(bytes(fill, 32));

async function resetDatabase() {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
}

async function seedSession({
  digest = sessionDigest,
  revokedAt = null,
  owner = ownerId,
  expiresAt = NOW + 43_200_000,
  idleExpiresAt = NOW + 1_800_000,
  recentAuthAt = NOW,
} = {}) {
  await insertRow("sessions", {
    digest,
    user_id: owner,
    csrf_digest: bytes(0xd2, 32),
    created_at: NOW,
    last_seen_at: NOW,
    expires_at: expiresAt,
    idle_expires_at: idleExpiresAt,
    recent_auth_at: recentAuthAt,
    revoked_at: revokedAt,
    revoke_reason: revokedAt === null ? null : "logout",
  });
}

async function seedEpochOne({ device = deviceB } = {}) {
  await seedAccountAndDocument({ noneRows: 3, lastSeq: 3 });
  await createDevice({ device: deviceA });
  const membership = membershipFor(deviceA);
  const rosterHash = await rosterHashOf(1, [membership]);
  await initializeEpochOne({ cutoff: 3, rosterHash });
  await seedSession();
  if (device) await createDevice({ device });
}

async function reserve(repository, pairing = pairingId, device = deviceB) {
  return repository.reservePairing({
    ownerId,
    documentId,
    pairingId: pairing,
    newDeviceId: device.device_id,
  });
}

async function commitBoth(repository, pairing = pairingId, round = 1) {
  await repository.commitPairing({
    ownerId,
    documentId,
    pairingId: pairing,
    expectedRound: round,
    deviceId: deviceB.device_id,
    commitment: commitment(0x10 + round),
  });
  await repository.commitPairing({
    ownerId,
    documentId,
    pairingId: pairing,
    expectedRound: round,
    deviceId: deviceA.device_id,
    commitment: commitment(0x20 + round),
  });
}

async function revealBoth(repository, pairing = pairingId, round = 1) {
  await repository.revealPairing({
    ownerId,
    documentId,
    pairingId: pairing,
    expectedRound: round,
    deviceId: deviceB.device_id,
    nonce: nonce(0x30 + round),
    revealMac: mac(0x40 + round),
  });
  await repository.revealPairing({
    ownerId,
    documentId,
    pairingId: pairing,
    expectedRound: round,
    deviceId: deviceA.device_id,
    nonce: nonce(0x50 + round),
    revealMac: mac(0x60 + round),
  });
}

async function revealedPairing(repository, pairing = pairingId, round = 1) {
  await reserve(repository, pairing);
  await commitBoth(repository, pairing, round);
  await revealBoth(repository, pairing, round);
}

// Builds a parsed canonical grant manifest from the live committed base epoch.
// The encoder is the single source of the record layout, so a test that stages
// a manifest stages exactly the records the server will validate and store.
let grantSerial = 0;

async function grantFixture({
  grantId: requestedGrantId = null,
  newDevice = deviceB,
  trusted = deviceA,
  pairing = pairingId,
  round = 1,
  sasBinding = digestText(0x43),
  proposedRosterHash = null,
  manifestMac = mac(0x36),
  wrapOverrides = {},
  membershipOverrides = {},
} = {}) {
  const keyState = await liveKeyState();
  const baseVersion = keyState.active_key_version;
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
  const baseRosterHash = blobText(keyState.roster_hash);
  const cutoff = keyState.plaintext_cutoff_seq;
  const prefixDigest = blobText(keyState.plaintext_prefix_digest);
  const memberships = [
    ...baseMemberships,
    {
      ...membershipFor(newDevice, {
        key_version: baseVersion,
        role: "enrolled",
        approver_device_id: trusted.device_id,
        pairing_id: pairing,
        mac: mac(0x61),
      }),
      ...membershipOverrides.enrolled,
    },
  ].toSorted((left, right) => (left.device_id < right.device_id ? -1 : 1));
  const proposedHash =
    proposedRosterHash ?? (await rosterHashOf(baseVersion, memberships));
  const confirmations = memberships.map((record, index) =>
    confirmationFor(record, {
      keyVersion: baseVersion,
      rosterHash: proposedHash,
      cutoff,
      prefixDigest,
      context: "enrollment",
      mac: mac(0x70 + index),
    }),
  );
  const wraps = [];
  for (let version = 1; version <= baseVersion; version += 1) {
    wraps.push({
      key_version: version,
      ephemeral_public_key: contractFixture.identifiers.ephemeral_enrollment,
      hkdf_salt: digestText(0x41),
      nonce: b64url(bytes(0x42 + version, 12)),
      wrapped_key: wrapOverrides[version] ?? b64url(bytes(0x50 + version, 48)),
    });
  }
  const side = createE2eeSideRecordRepository(env.DB, { now: () => NOW });
  const baseTransition =
    baseVersion === 1
      ? []
      : await side.findTransition(ownerId, documentId, baseVersion);
  const manifest = {
    document_id: documentId,
    pairing_id: pairing,
    round,
    base_key_version: baseVersion,
    base_rotation_id: keyState.rotation_id,
    base_roster_hash: baseRosterHash,
    proposed_roster_hash: proposedHash,
    new_device_id: newDevice.device_id,
    new_public_key: newDevice.public_key,
    trusted_device_id: trusted.device_id,
    trusted_public_key: trusted.public_key,
    sas_transcript_binding: sasBinding,
    wraps,
    memberships,
    confirmations,
    base_memberships: baseMemberships,
    base_confirmations: baseConfirmations,
    base_transition: baseTransition,
  };
  const grantId =
    requestedGrantId ?? b64url(bytes(0x44 + (grantSerial += 1), 16));
  return {
    grantId,
    grant: { manifest, mac: manifestMac },
    manifest,
    manifestBytes: encodeGrantManifest(manifest),
    proposedRosterBytes: encodeRoster({
      document_id: documentId,
      key_version: baseVersion,
      members: memberships.map((record) => ({
        device_id: record.device_id,
        public_key: record.public_key,
        mac: record.mac,
      })),
    }),
  };
}

function withManifest(fixture, mutate) {
  const manifest = mutate(fixture.manifest);
  return { ...fixture, manifest, grant: { manifest, mac: fixture.grant.mac } };
}

function approve(repository, fixture, { pairing = pairingId, round = 1 } = {}) {
  return repository.approvePairing({
    ownerId,
    documentId,
    pairingId: pairing,
    expectedRound: round,
    deviceId: deviceA.device_id,
    sessionDigest,
    credentialDigest: bytes(9, 32),
    grantId: fixture.grantId,
    grant: fixture.grant,
  });
}

function activate(
  repository,
  fixture,
  {
    pairing = pairingId,
    round = 1,
    credentialDigest = bytes(9, 32),
    session = sessionDigest,
  } = {},
) {
  return repository.activateDeviceFromGrant({
    ownerId,
    documentId,
    pairingId: pairing,
    expectedRound: round,
    deviceId: deviceB.device_id,
    credentialDigest,
    sessionDigest: session,
    grantId: fixture.grantId,
    grant: fixture.grant,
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
    ephemeral_public_key: contractFixture.identifiers.ephemeral_rotation,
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
  rosterHash = null,
  caller = deviceA,
  expectedRosterHash = null,
  transformMembership = null,
  transformConfirmation = null,
  transformWrap = null,
} = {}) {
  const keyState = await liveKeyState();
  const fromVersion = keyState.active_key_version;
  const toVersion = fromVersion + 1;
  const fromRosterHash = expectedRosterHash ?? blobText(keyState.roster_hash);
  const cutoff = keyState.plaintext_cutoff_seq;
  const prefixDigest = blobText(keyState.plaintext_prefix_digest);
  let memberships = survivors.map((device, index) =>
    membershipFor(device, {
      key_version: toVersion,
      role: "rotation",
      approver_device_id: caller.device_id,
      pairing_id: "",
      mac: mac(0x80 + index),
    }),
  );
  if (transformMembership) memberships = memberships.map(transformMembership);
  // The canonical roster encoding requires ascending device ids.
  memberships = memberships.toSorted((left, right) =>
    left.device_id < right.device_id ? -1 : 1,
  );
  const proposedHash =
    rosterHash ?? (await rosterHashOf(toVersion, memberships));
  let confirmations = survivors.map((device, index) =>
    confirmationFor(device, {
      keyVersion: toVersion,
      rosterHash: proposedHash,
      cutoff,
      prefixDigest,
      context: "rotation",
      mac: mac(0x90 + index),
    }),
  );
  if (transformConfirmation)
    confirmations = confirmations.map(transformConfirmation);
  confirmations = confirmations.toSorted((left, right) =>
    left.device_id < right.device_id ? -1 : 1,
  );
  let wraps = survivors.map((device, index) =>
    rotationWrap({
      version: toVersion,
      recipient: device,
      caller,
      fill: index,
    }),
  );
  if (transformWrap) wraps = wraps.map(transformWrap);
  wraps = wraps.toSorted((left, right) =>
    left.device_id < right.device_id ? -1 : 1,
  );
  return {
    expectedActiveKeyVersion: fromVersion,
    expectedRotationId: keyState.rotation_id,
    expectedRosterHash: fromRosterHash,
    rotationId,
    rosterHash: proposedHash,
    survivors: survivors.map((device) => device.device_id),
    wraps,
    memberships,
    confirmations,
    transition: {
      document_id: documentId,
      from_key_version: fromVersion,
      to_key_version: toVersion,
      rotation_id: rotationId,
      roster_hash_from: fromRosterHash,
      roster_hash_to: proposedHash,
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

async function enrollSecondDevice(repository = null) {
  const target = repository ?? (await context()).repository;
  await reserve(target);
  await commitBoth(target);
  await revealBoth(target);
  const fixture = await grantFixture();
  await approve(target, fixture);
  await activate(target, fixture);
  return fixture;
}

// Runs one transaction with a recording clock and returns how many times the
// server time was sampled. The write boundary is the last sample, so a caller
// can advance the clock exactly there.
async function measureTimeSamples(run) {
  let calls = 0;
  const repository = createE2eeTransactionRepository(env.DB, {
    now: () => {
      calls += 1;
      return NOW;
    },
    rateLimit: async () => {},
  });
  await run(repository).catch(() => {});
  return calls;
}

// Runs reserve, both commits, and both reveals for one device against its own
// pairing identifier.
async function pairingCeremony({ repository, device, pairing }) {
  await repository.reservePairing({
    ownerId,
    documentId,
    pairingId: pairing,
    newDeviceId: device.device_id,
  });
  await repository.commitPairing({
    ownerId,
    documentId,
    pairingId: pairing,
    expectedRound: 1,
    deviceId: device.device_id,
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
  await repository.revealPairing({
    ownerId,
    documentId,
    pairingId: pairing,
    expectedRound: 1,
    deviceId: device.device_id,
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

// Enrolls an additional device through the full ceremony at the current base
// epoch, using its own pairing identifier.
async function enrollDevice({
  device,
  pairing,
  credentialDigest,
  repository = null,
}) {
  const target = repository ?? (await context()).repository;
  await pairingCeremony({ repository: target, device, pairing });
  const fixture = await grantFixture({ newDevice: device, pairing });
  await target.approvePairing({
    ownerId,
    documentId,
    pairingId: pairing,
    expectedRound: 1,
    deviceId: deviceA.device_id,
    sessionDigest,
    credentialDigest: bytes(9, 32),
    grantId: fixture.grantId,
    grant: fixture.grant,
  });
  return target.activateDeviceFromGrant({
    ownerId,
    documentId,
    pairingId: pairing,
    expectedRound: 1,
    deviceId: device.device_id,
    credentialDigest,
    sessionDigest,
    grantId: fixture.grantId,
    grant: fixture.grant,
  });
}

// Advances a document to `count` retained epochs (epoch 1 closed, epochs 2..count
// - 1 closed, epoch `count` active) with one active member (device A) and a
// single entering transition, so the retained-epoch wrap path can be proven
// without hundreds of real rotations.
function rotationMembership(version) {
  return membershipFor(deviceA, {
    key_version: version,
    role: "rotation",
    approver_device_id: deviceA.device_id,
    pairing_id: "",
    mac: mac(0x31),
  });
}

async function seedRetainedEpochs(count) {
  const rosterHash = await rosterHashOf(count, [rotationMembership(count)]);
  await env.DB.prepare(
    "UPDATE document_epochs SET closed_at = ?2 WHERE document_id = ?1 AND key_version = 1",
  )
    .bind(documentId, NOW + 1)
    .run();
  for (let version = 2; version < count; version += 1) {
    await insertRow("document_epochs", {
      document_id: documentId,
      key_version: version,
      created_at: NOW,
      closed_at: NOW + version,
      change_count: 0,
      roster_hash: decodeBase64Url(
        await rosterHashOf(version, [rotationMembership(version)]),
        32,
      ),
      share_count: 1,
    });
  }
  await insertRow("document_epochs", {
    document_id: documentId,
    key_version: count,
    created_at: NOW,
    closed_at: null,
    change_count: 0,
    roster_hash: decodeBase64Url(rosterHash, 32),
    share_count: 1,
  });
  await insertRow("device_memberships", {
    document_id: documentId,
    key_version: count,
    device_id: deviceA.device_id,
    public_key_crv: "P-256",
    public_key_x: deviceA.public_key.x,
    public_key_y: deviceA.public_key.y,
    role: "rotation",
    approver_device_id: deviceA.device_id,
    pairing_id: "",
    mac: bytes(0x31, 32),
    created_at: NOW,
  });
  const keyState = await liveKeyState();
  await insertRow("key_confirmations", {
    document_id: documentId,
    key_version: count,
    device_id: deviceA.device_id,
    public_key_crv: "P-256",
    public_key_x: deviceA.public_key.x,
    public_key_y: deviceA.public_key.y,
    context: "rotation",
    roster_hash: decodeBase64Url(rosterHash, 32),
    plaintext_cutoff_seq: keyState.plaintext_cutoff_seq,
    plaintext_prefix_digest: new Uint8Array(keyState.plaintext_prefix_digest),
    mac: bytes(0x32, 32),
    created_at: NOW,
  });
  await insertRow("epoch_transitions", {
    document_id: documentId,
    from_key_version: count - 1,
    to_key_version: count,
    rotation_id: rotationIdThree,
    roster_hash_from: decodeBase64Url(
      await rosterHashOf(count - 1, [rotationMembership(count - 1)]),
      32,
    ),
    roster_hash_to: decodeBase64Url(rosterHash, 32),
    successor_key_commitment: bytes(0x33, 32),
    mac_from: bytes(0x34, 32),
    mac_to: bytes(0x35, 32),
    created_at: NOW,
  });
  await env.DB.prepare(
    "UPDATE document_key_state SET active_key_version = ?2, rotation_id = ?3, roster_hash = ?4, roster_revision = 1 WHERE document_id = ?1",
  )
    .bind(documentId, count, rotationIdThree, decodeBase64Url(rosterHash, 32))
    .run();
  return rosterHash;
}

async function prepareFirstReject() {
  await resetDatabase();
  await seedEpochOne();
  const repository = (await context()).repository;
  await revealedPairing(repository);
  return repository;
}

function rotationArgs(request) {
  return {
    ownerId,
    documentId,
    deviceId: deviceA.device_id,
    ...request,
  };
}

async function prepareRevealedPairing() {
  await resetDatabase();
  await seedEpochOne();
  const repository = (await context()).repository;
  await revealedPairing(repository);
  return repository;
}

async function prepareApprovedActivation() {
  await resetDatabase();
  await seedEpochOne();
  const repository = (await context()).repository;
  await revealedPairing(repository);
  const fixture = await grantFixture();
  await approve(repository, fixture);
  return fixture;
}

// A D1 proxy that runs a hook immediately before a selected read, so a competing
// request can commit between two preflight reads. Each hook fires once, after
// `skip` earlier matches of its statement marker.
const ROTATION_CLAIM_SQL = "operation_kind = 'rotation'";
const ACTIVE_COUNT_SQL =
  "SELECT m.device_id FROM device_memberships m JOIN devices v";
const MEMBERSHIP_READ_SQL = "FROM device_memberships WHERE document_id = ?1";
const EPOCH_READ_SQL = "FROM document_epochs WHERE document_id = ?1";

async function fireHookOnce(counts, marker, skip, hook) {
  const count = (counts.get(marker) ?? 0) + 1;
  counts.set(marker, count);
  if (count === skip + 1) await hook();
}

function hookedDb({
  onRotationClaim = null,
  onActiveCount = null,
  onMembershipRead = null,
  membershipSkip = 0,
  onEpochRead = null,
} = {}) {
  const hooks = [
    [ROTATION_CLAIM_SQL, onRotationClaim, 0],
    [ACTIVE_COUNT_SQL, onActiveCount, 0],
    [MEMBERSHIP_READ_SQL, onMembershipRead, membershipSkip],
    [EPOCH_READ_SQL, onEpochRead, 0],
  ].filter(([, hook]) => hook !== null);
  const counts = new Map();
  return {
    prepare(sql) {
      const statement = env.DB.prepare(sql);
      const entry = hooks.find(([marker]) => sql.includes(marker));
      if (!entry) return statement;
      const [marker, hook, skip] = entry;
      return {
        bind(...binds) {
          const bound = statement.bind(...binds);
          return {
            async first(...args) {
              await fireHookOnce(counts, marker, skip, hook);
              return bound.first(...args);
            },
            async all(...args) {
              await fireHookOnce(counts, marker, skip, hook);
              return bound.all(...args);
            },
            run: (...args) => bound.run(...args),
          };
        },
      };
    },
    batch: (statements) => env.DB.batch(statements),
  };
}

// Sends one repository call to a test-only auxiliary Worker. The Worker runs in
// its own isolate against the same local D1 database.
async function runInWorker(worker, operation, args, now = NOW) {
  const response = await worker.fetch("https://transaction/run", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ operation, args, now }),
  });
  return response.json();
}

// A second independent D1 client over the same local database. `beforeBatch`
// makes the competing write land between the caller's preflight and its batch;
// `failAt` inserts a failing statement at that index of the batch, so the whole
// atomic batch rolls back exactly as a real mid-batch failure would.
function faultyDb({ beforeBatch = null, failAt = null } = {}) {
  let calls = 0;
  return {
    prepare(sql) {
      return env.DB.prepare(sql);
    },
    async batch(statements) {
      calls += 1;
      if (beforeBatch && calls === 1) await beforeBatch();
      if (failAt === null) return env.DB.batch(statements);
      const index = Math.min(failAt, statements.length);
      return env.DB.batch([
        ...statements.slice(0, index),
        env.DB.prepare(
          "INSERT INTO users (id, created_at) VALUES (NULL, NULL)",
        ),
        ...statements.slice(index),
      ]);
    },
  };
}

async function transactionalState() {
  const keyState = await liveKeyState();
  return {
    keyState: keyState && {
      active_key_version: keyState.active_key_version,
      rotation_id: keyState.rotation_id,
      roster_hash: blobText(keyState.roster_hash),
      roster_revision: keyState.roster_revision,
      write_paused: keyState.write_paused,
      pending_cutover: keyState.pending_cutover,
    },
    epochs: (
      await rows(
        "SELECT key_version, closed_at, share_count, roster_hash FROM document_epochs WHERE document_id = ?1 ORDER BY key_version",
        documentId,
      )
    ).map((row) => ({
      key_version: row.key_version,
      closed_at: row.closed_at,
      share_count: row.share_count,
      roster_hash: blobText(row.roster_hash),
    })),
    devices: (
      await rows(
        "SELECT device_id, state, activated_at, revoked_at, revoked_at_key_version FROM devices WHERE owner_id = ?1 ORDER BY device_id",
        ownerId,
      )
    ).map((row) => ({
      device_id: row.device_id,
      state: row.state,
      activated_at: row.activated_at,
      revoked_at: row.revoked_at,
      revoked_at_key_version: row.revoked_at_key_version,
    })),
    counts: {
      pairings: await countRows("pairings"),
      snapshots: await countRows("pairing_grant_snapshots"),
      memberships: await countRows("device_memberships"),
      confirmations: await countRows("key_confirmations"),
      envelopes: await countRows("device_key_envelopes"),
      transitions: await countRows("epoch_transitions"),
      ledger: await countRows("e2ee_operation_ledger"),
    },
  };
}

async function revokeDeviceRow(deviceId) {
  await env.DB.prepare(
    "UPDATE devices SET state = 'revoked', revoked_at = ?2, revoked_at_key_version = 1 WHERE device_id = ?1",
  )
    .bind(deviceId, NOW)
    .run();
}

async function prepareApprovalRollback() {
  await resetDatabase();
  await seedEpochOne();
  const repository = (await context()).repository;
  await revealedPairing(repository);
  const fixture = await grantFixture();
  return { fixture, before: await transactionalState() };
}

async function prepareActivationRollback() {
  await resetDatabase();
  await seedEpochOne();
  const repository = (await context()).repository;
  await revealedPairing(repository);
  const fixture = await grantFixture();
  await approve(repository, fixture);
  return { fixture, before: await transactionalState() };
}

async function prepareRotationRollback() {
  await resetDatabase();
  await seedEpochOne();
  const repository = (await context()).repository;
  const request = await rotationRequest();
  return { repository, request, before: await transactionalState() };
}

async function preparePausedRevocationRollback() {
  await resetDatabase();
  await seedEpochOne();
  const repository = (await context()).repository;
  await enrollSecondDevice(repository);
  const keyState = await liveKeyState();
  const rosterHash = blobText(keyState.roster_hash);
  return { repository, rosterHash, before: await transactionalState() };
}

async function prepareCutoverRevocationRollback() {
  await resetDatabase();
  await seedEpochOne();
  const repository = (await context()).repository;
  await enrollSecondDevice(repository);
  const keyState = await liveKeyState();
  const rosterHash = blobText(keyState.roster_hash);
  const request = await rotationRequest({
    rotationId: rotationIdOne,
    survivors: [deviceA],
    expectedRosterHash: rosterHash,
  });
  return { rosterHash, request, before: await transactionalState() };
}

beforeEach(async () => {
  await resetDatabase();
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
    expect(firstReveal.pairing.state).toBe("trusted_committed");
    expect(firstReveal.pairing.trustedNonce).toBeNull();
    const secondReveal = await repository.revealPairing({
      ownerId,
      documentId,
      pairingId,
      expectedRound: 1,
      deviceId: deviceA.device_id,
      nonce: nonce(0x23),
      revealMac: mac(0x24),
    });
    expect(secondReveal.pairing.state).toBe("revealed");
    expect(secondReveal.pairing.trustedNonce).toBe(nonce(0x23));

    const fixture = await grantFixture();
    const approved = await approve(repository, fixture);
    expect(approved.status).toBe("approved");
    expect(approved.pairing.state).toBe("approved");
    expect(approved.snapshot.expiresAt).toBe(
      approved.pairing.expiresAt + 600_000,
    );
    expect(approved.epoch.shareCount).toBe(2);
    const activated = await activate(repository, fixture);
    expect(activated.status).toBe("activated");
    expect(activated.pairing.state).toBe("activated");
    expect(activated.device.state).toBe("active");
    expect(activated.keyState.roster_hash).toBe(
      fixture.manifest.proposed_roster_hash,
    );
    expect(activated.memberships).toHaveLength(2);
    expect(activated.confirmations).toHaveLength(2);
    expect(activated.wraps).toHaveLength(1);
    expect((await epochByVersion(1)).share_count).toBe(2);
    expect(await countRows("device_memberships")).toBe(2);
    expect(await countRows("device_key_envelopes")).toBe(2);
  });

  it("purges expired pairings and snapshots opportunistically without reclaiming shares", async () => {
    await seedEpochOne();
    await createDevice({ device: deviceC });
    const { repository } = await context();
    const expiredAt = NOW - 700_000;
    await insertRow("pairings", {
      pairing_id: pairingIdTwo,
      document_id: documentId,
      owner_id: ownerId,
      new_device_id: deviceC.device_id,
      trusted_device_id: deviceA.device_id,
      state: "approved",
      round: 1,
      attempts: 0,
      created_at: expiredAt - 600_000,
      updated_at: expiredAt - 600_000,
      expires_at: expiredAt,
      cancel_reason: null,
      terminal_reject_id: null,
    });
    await insertRow("pairing_grant_snapshots", {
      grant_id: b64url(bytes(0x11, 16)),
      pairing_id: pairingIdTwo,
      document_id: documentId,
      owner_id: ownerId,
      base_key_version: 1,
      base_rotation_id: "",
      base_roster_hash: bytes(0x11, 32),
      proposed_roster_hash: bytes(0x22, 32),
      manifest: encodeGrantManifest(
        contractFixture.vectors.grant_manifest.record,
      ),
      manifest_mac: bytes(0x33, 32),
      proposed_roster: encodeRoster({
        document_id: documentId,
        key_version: 1,
        members: [
          {
            device_id: deviceA.device_id,
            public_key: deviceA.public_key,
            mac: mac(0x44),
          },
        ],
      }),
      created_at: expiredAt - 600_000,
      expires_at: expiredAt + 600_000,
    });
    await reserve(repository, pairingIdThree, deviceB);
    expect(
      (
        await rows(
          "SELECT 1 AS found FROM pairings WHERE pairing_id = ?1",
          pairingIdTwo,
        )
      ).length,
    ).toBe(0);
    expect(
      (
        await rows(
          "SELECT 1 AS found FROM pairing_grant_snapshots WHERE pairing_id = ?1",
          pairingIdTwo,
        )
      ).length,
    ).toBe(0);
    expect((await epochByVersion(1)).share_count).toBe(1);
  });

  it("does not run opportunistic cleanup for a rate-limited reservation", async () => {
    await seedEpochOne();
    await createDevice({ device: deviceC });
    const expiredAt = NOW - 700_000;
    await insertRow("pairings", {
      pairing_id: pairingIdTwo,
      document_id: documentId,
      owner_id: ownerId,
      new_device_id: deviceC.device_id,
      trusted_device_id: deviceA.device_id,
      state: "approved",
      round: 1,
      attempts: 0,
      created_at: expiredAt - 600_000,
      updated_at: expiredAt - 600_000,
      expires_at: expiredAt,
      cancel_reason: null,
      terminal_reject_id: null,
    });
    const bucket = await limiter(NOW);
    for (
      let index = 0;
      index < E2EE_RATE_LIMIT_POLICIES.pairingCreationAccount.limit;
      index += 1
    )
      await bucket.enforce([E2EE_RATE_LIMIT_POLICIES.pairingCreationAccount], {
        account: ownerId,
      });
    const repository = createE2eeTransactionRepository(env.DB, {
      now: () => NOW,
      rateLimit: bucket.enforce,
    });
    const failure = await captureError(() =>
      reserve(repository, pairingIdThree, deviceB),
    );
    expect(failure).toMatchObject({ code: "rate_limited" });
    expect(
      (
        await rows(
          "SELECT 1 AS found FROM pairings WHERE pairing_id = ?1",
          pairingIdTwo,
        )
      ).length,
    ).toBe(1);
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

    await revealedPairing(early, pairingIdThree);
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
    const unrevealedFixture = await grantFixture();
    const expiredApprove = await captureError(() =>
      approve(late, unrevealedFixture, { pairing: pairingId }),
    );
    expect(expiredApprove).toMatchObject({ code: "pairing_expired" });

    await revealedPairing(early, pairingIdTwo);
    const fixture = await grantFixture({ pairing: pairingIdTwo });
    await approve(early, fixture, { pairing: pairingIdTwo });
    const expiredActivate = await captureError(() =>
      activate(late, fixture, { pairing: pairingIdTwo }),
    );
    expect(expiredActivate).toMatchObject({ code: "pairing_expired" });
    expect((await deviceBy(deviceB.device_id)).state).toBe("pending");
    expect(await countRows("device_memberships")).toBe(1);
  });

  it("fences a stale expected round before writing an expiration transition", async () => {
    await seedEpochOne();
    const early = (await context(NOW)).repository;
    await revealedPairing(early);
    const before = await pairingState();
    const staleAtExpiry = (await context(NOW + 600_001)).repository;
    const stale = await captureError(() =>
      staleAtExpiry.commitPairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: 2,
        deviceId: deviceB.device_id,
        commitment: commitment(0x31),
      }),
    );
    expect(stale).toMatchObject({ code: "pairing_round_stale" });
    expect(await pairingState()).toEqual(before);
    expect((await pairingState()).state).toBe("revealed");

    const staleReveal = await captureError(() =>
      early.revealPairing({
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
    const fixture = await grantFixture();
    const staleApprove = await captureError(() =>
      approve(early, fixture, { round: 2 }),
    );
    expect(staleApprove).toMatchObject({ code: "pairing_round_stale" });
    expect(await pairingState()).toEqual(before);
    expect(await countRows("pairing_grant_snapshots")).toBe(0);
    expect((await epochByVersion(1)).share_count).toBe(1);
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
    await revealedPairing(repository, pairingId, 1);
    const first = await repository.rejectPairing({
      ownerId,
      documentId,
      pairingId,
      expectedRound: 1,
      deviceId: deviceA.device_id,
      rejectId: b64url(bytes(0x58, 16)),
    });
    expect(first.pairing).toMatchObject({ round: 2, attempts: 1 });
    await commitBoth(repository, pairingId, 2);
    await revealBoth(repository, pairingId, 2);
    const second = await repository.rejectPairing({
      ownerId,
      documentId,
      pairingId,
      expectedRound: 2,
      deviceId: deviceA.device_id,
      rejectId: b64url(bytes(0x59, 16)),
    });
    expect(second.pairing).toMatchObject({ round: 3, attempts: 2 });
    await commitBoth(repository, pairingId, 3);
    await revealBoth(repository, pairingId, 3);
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
    const wrongRound = await captureError(() =>
      repository.rejectPairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: 2,
        deviceId: deviceA.device_id,
        rejectId: terminalId,
      }),
    );
    expect(wrongRound).toMatchObject({ code: "pairing_round_stale" });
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

  it("returns the recorded reset when an exact duplicate loses the batch fence", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const rejectId = b64url(bytes(0x58, 16));
    const args = {
      ownerId,
      documentId,
      pairingId,
      expectedRound: 1,
      deviceId: deviceA.device_id,
      rejectId,
    };
    const racing = repositoryFor(
      faultyDb({
        beforeBatch: async () => void (await repository.rejectPairing(args)),
      }),
    );
    const loser = await racing.rejectPairing(args);
    expect(loser.status).toBe("reset");
    expect(loser.reset.rejectId).toBe(rejectId);
    expect((await pairingState()).round).toBe(2);
    expect(await countRows("pairing_round_resets")).toBe(1);
  });

  it("rejects a caller that is not the pinned trusted device before any read-back", async () => {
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
    const newDeviceCaller = await captureError(() =>
      repository.rejectPairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: 1,
        deviceId: deviceB.device_id,
        rejectId,
      }),
    );
    expect(newDeviceCaller).toMatchObject({ code: "not_found" });
    await createDevice({ device: deviceC, credentialDigest: bytes(0x9b, 32) });
    const outsider = await captureError(() =>
      repository.rejectPairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: 1,
        deviceId: deviceC.device_id,
        rejectId,
      }),
    );
    expect(outsider).toMatchObject({ code: "not_found" });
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
      newCommitment: null,
      newNonce: null,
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

  it("refuses approval and rejection until both peers reveal", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await reserve(repository);
    await commitBoth(repository);
    const fixture = await grantFixture();
    const noRevealApprove = await captureError(() =>
      approve(repository, fixture),
    );
    expect(noRevealApprove).toMatchObject({ code: "malformed_request" });
    const noRevealReject = await captureError(() =>
      repository.rejectPairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: 1,
        deviceId: deviceA.device_id,
        rejectId: b64url(bytes(0x58, 16)),
      }),
    );
    expect(noRevealReject).toMatchObject({ code: "malformed_request" });

    await repository.revealPairing({
      ownerId,
      documentId,
      pairingId,
      expectedRound: 1,
      deviceId: deviceB.device_id,
      nonce: nonce(0x21),
      revealMac: mac(0x22),
    });
    const oneRevealApprove = await captureError(() =>
      approve(repository, fixture),
    );
    expect(oneRevealApprove).toMatchObject({ code: "malformed_request" });
    const oneRevealReject = await captureError(() =>
      repository.rejectPairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: 1,
        deviceId: deviceA.device_id,
        rejectId: b64url(bytes(0x58, 16)),
      }),
    );
    expect(oneRevealReject).toMatchObject({ code: "malformed_request" });
    expect(await pairingState()).toMatchObject({
      state: "trusted_committed",
      attempts: 0,
    });
    expect(await countRows("pairing_grant_snapshots")).toBe(0);
    expect(await countRows("pairing_round_resets")).toBe(0);
  });

  it("completes the reveal from either order and approves only after both", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await reserve(repository);
    await commitBoth(repository);
    const results = await Promise.all([
      repository.revealPairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: 1,
        deviceId: deviceA.device_id,
        nonce: nonce(0x23),
        revealMac: mac(0x24),
      }),
      repository.revealPairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: 1,
        deviceId: deviceB.device_id,
        nonce: nonce(0x21),
        revealMac: mac(0x22),
      }),
    ]);
    expect(results).toHaveLength(2);
    const state = await pairingState();
    expect(state.state).toBe("revealed");
    expect(state.new_nonce).not.toBeNull();
    expect(state.trusted_nonce).not.toBeNull();
    const fixture = await grantFixture();
    const approved = await approve(repository, fixture);
    expect(approved.status).toBe("approved");
  });
});

describe("approval staging", () => {
  it("stores the canonical manifest and one share, and an exact retry spends nothing", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const fixture = await grantFixture();
    const approved = await approve(repository, fixture);
    expect(approved.status).toBe("approved");
    expect(approved.snapshot).toMatchObject({
      grantId: fixture.grantId,
      pairingId,
      baseKeyVersion: 1,
      baseRotationId: "",
      manifestMac: mac(0x36),
    });
    expect(blobText(approved.snapshot.manifest)).toBe(
      b64url(fixture.manifestBytes),
    );
    expect(blobText(approved.snapshot.proposedRoster)).toBe(
      b64url(fixture.proposedRosterBytes),
    );
    expect(approved.epoch.shareCount).toBe(2);
    const retry = await approve(repository, fixture);
    expect(retry.status).toBe("read_back");
    expect(retry.snapshot).toEqual(approved.snapshot);
    expect((await epochByVersion(1)).share_count).toBe(2);
    expect(await countRows("pairing_grant_snapshots")).toBe(1);
    expect((await pairingState()).state).toBe("approved");
    const different = await captureError(() =>
      approve(repository, {
        ...fixture,
        grant: { manifest: fixture.manifest, mac: mac(0x37) },
      }),
    );
    expect(different).toMatchObject({ code: "key_state_conflict" });
    expect((await epochByVersion(1)).share_count).toBe(2);
  });

  it("rejects an activated approval receipt past its read-back deadline", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const fixture = await grantFixture();
    expect((await approve(repository, fixture)).status).toBe("approved");
    expect((await activate(repository, fixture)).status).toBe("activated");
    const later = NOW + 1_300_000;
    await env.DB.prepare(
      "UPDATE sessions SET recent_auth_at = ?2 WHERE digest = ?1",
    )
      .bind(sessionDigest, later)
      .run();
    const late = createE2eeTransactionRepository(env.DB, {
      now: () => later,
      rateLimit: async () => {},
    });
    const failure = await captureError(() => approve(late, fixture));
    expect(failure).toMatchObject({ code: "pairing_expired" });
    expect(await countRows("pairing_grant_snapshots")).toBe(1);
    expect((await epochByVersion(1)).share_count).toBe(2);
  });

  it("rejects read-back after the approver is revoked following preflight", async () => {
    await seedEpochOne();
    await revealedPairing((await context()).repository);
    const fixture = await grantFixture();
    const racing = faultyDb({
      beforeBatch: () => revokeDeviceRow(deviceA.device_id),
    });
    const failure = await captureError(() =>
      approve(repositoryFor(racing), fixture),
    );
    expect(failure).toMatchObject({ code: "device_revoked" });
    expect(await countRows("pairing_grant_snapshots")).toBe(0);
    expect((await epochByVersion(1)).share_count).toBe(1);
    expect((await deviceBy(deviceA.device_id)).state).toBe("revoked");
  });

  it("returns the exact snapshot when a batch race reaches diagnosis after activation", async () => {
    await seedEpochOne();
    const normal = repositoryFor(env.DB);
    await revealedPairing(normal);
    const fixture = await grantFixture();
    const racing = faultyDb({
      beforeBatch: async () => {
        await approve(normal, fixture);
        await activate(normal, fixture);
      },
    });
    const result = await approve(repositoryFor(racing), fixture);
    expect(result.status).toBe("read_back");
    expect(result.snapshot.grantId).toBe(fixture.grantId);
    expect(await countRows("pairing_grant_snapshots")).toBe(1);
    expect((await epochByVersion(1)).share_count).toBe(2);
    expect((await deviceBy(deviceB.device_id)).state).toBe("active");
  });

  it("uses a fresh clock for a recent-auth deadline crossed after preflight", async () => {
    await seedEpochOne();
    await revealedPairing((await context()).repository);
    const fixture = await grantFixture();
    let clock = NOW;
    const racing = faultyDb({
      beforeBatch: () => {
        clock = NOW + 300_001;
      },
      failAt: 0,
    });
    const repository = createE2eeTransactionRepository(racing, {
      now: () => clock,
      rateLimit: async () => {},
    });
    const failure = await captureError(() => approve(repository, fixture));
    expect(failure).toMatchObject({ code: "recent_auth_required" });
    expect(await countRows("pairing_grant_snapshots")).toBe(0);
    expect((await epochByVersion(1)).share_count).toBe(1);
  });

  it("does not expire a newer round from a stale approval diagnosis", async () => {
    await seedEpochOne();
    const normal = repositoryFor(env.DB);
    await revealedPairing(normal);
    const fixture = await grantFixture();
    let clock = NOW;
    const racing = faultyDb({
      beforeBatch: async () => {
        await normal.rejectPairing({
          ownerId,
          documentId,
          pairingId,
          expectedRound: 1,
          deviceId: deviceA.device_id,
          rejectId: b64url(bytes(0x11, 16)),
        });
        clock = NOW + 600_001;
      },
      failAt: 0,
    });
    const repository = createE2eeTransactionRepository(racing, {
      now: () => clock,
      rateLimit: async () => {},
    });
    const failure = await captureError(() => approve(repository, fixture));
    expect(failure).toMatchObject({ code: "pairing_round_stale" });
    const row = await pairingState();
    expect(row.state).toBe("reserved");
    expect(row.round).toBe(2);
  });

  it("reads back an exact approval after the recipient activates", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const fixture = await grantFixture();
    expect((await approve(repository, fixture)).status).toBe("approved");
    expect(
      (await activate(repository, fixture, { credentialDigest: bytes(9, 32) }))
        .status,
    ).toBe("activated");
    const readBack = await approve(repository, fixture);
    expect(readBack.status).toBe("read_back");
    expect(readBack.snapshot.grantId).toBe(fixture.grantId);
    expect(await countRows("pairing_grant_snapshots")).toBe(1);
    expect((await epochByVersion(1)).share_count).toBe(2);
    expect((await deviceBy(deviceB.device_id)).state).toBe("active");
  });

  it("classifies authority lost between preflight and the D1 batch", async () => {
    for (const scenario of ["session", "recent", "credential"]) {
      await resetDatabase();
      await seedEpochOne();
      const { repository: base } = await context();
      await revealedPairing(base);
      const fixture = await grantFixture();
      let expected;
      const racing = faultyDb({
        beforeBatch: async () => {
          if (scenario === "session")
            await env.DB.prepare(
              "UPDATE sessions SET revoked_at = ?2, revoke_reason = 'logout' WHERE digest = ?1",
            )
              .bind(sessionDigest, NOW)
              .run();
          else if (scenario === "recent")
            await env.DB.prepare(
              "UPDATE sessions SET recent_auth_at = ?2 WHERE digest = ?1",
            )
              .bind(sessionDigest, NOW - 300_001)
              .run();
          else
            await env.DB.prepare(
              "UPDATE devices SET credential_digest = ?2 WHERE device_id = ?1",
            )
              .bind(deviceA.device_id, bytes(0xee, 32))
              .run();
        },
      });
      expected =
        scenario === "session"
          ? "unauthorized"
          : scenario === "recent"
            ? "recent_auth_required"
            : "device_session_invalid";
      const repository = repositoryFor(racing);
      const failure = await captureError(() => approve(repository, fixture));
      expect(failure).toMatchObject({ code: expected });
      expect(await countRows("pairing_grant_snapshots")).toBe(0);
      expect((await epochByVersion(1)).share_count).toBe(1);
      expect((await pairingState()).state).toBe("revealed");
    }
  });

  it("rechecks session, recent auth, and the approver credential in the approval batch", async () => {
    for (const scenario of ["session", "recent", "credential"]) {
      await resetDatabase();
      await seedEpochOne();
      const { repository } = await context();
      await revealedPairing(repository);
      const fixture = await grantFixture();
      let expected;
      if (scenario === "session") {
        expected = "unauthorized";
        await env.DB.prepare(
          "UPDATE sessions SET revoked_at = ?2, revoke_reason = 'logout' WHERE digest = ?1",
        )
          .bind(sessionDigest, NOW)
          .run();
      } else if (scenario === "recent") {
        expected = "recent_auth_required";
        await env.DB.prepare(
          "UPDATE sessions SET recent_auth_at = ?2 WHERE digest = ?1",
        )
          .bind(sessionDigest, NOW - 300_001)
          .run();
      } else {
        expected = "device_session_invalid";
        await env.DB.prepare(
          "UPDATE devices SET credential_digest = ?2 WHERE device_id = ?1",
        )
          .bind(deviceA.device_id, bytes(0xee, 32))
          .run();
      }
      const failure = await captureError(() => approve(repository, fixture));
      expect(failure).toMatchObject({ code: expected });
      expect(await countRows("pairing_grant_snapshots")).toBe(0);
      expect((await epochByVersion(1)).share_count).toBe(1);
      expect((await pairingState()).state).toBe("revealed");
    }
  });

  it("rejects a stale base and a manifest that disagrees with the pairing", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const fixture = await grantFixture();
    const stale = await captureError(() =>
      approve(
        repository,
        withManifest(fixture, (manifest) => ({
          ...manifest,
          base_roster_hash: digestText(0x44),
          base_confirmations: manifest.base_confirmations.map((record) => ({
            ...record,
            roster_hash: digestText(0x44),
          })),
        })),
      ),
    );
    expect(stale).toMatchObject({ code: "key_state_conflict" });
    expect(await countRows("pairing_grant_snapshots")).toBe(0);

    const wrongRound = await captureError(() =>
      approve(
        repository,
        withManifest(fixture, (manifest) => ({ ...manifest, round: 2 })),
      ),
    );
    expect(wrongRound).toMatchObject({ code: "malformed_request" });
    const wrongPairing = await captureError(() =>
      approve(
        repository,
        withManifest(fixture, (manifest) => ({
          ...manifest,
          pairing_id: pairingIdTwo,
        })),
      ),
    );
    expect(wrongPairing).toMatchObject({ code: "malformed_request" });
    expect((await pairingState()).state).toBe("revealed");
    const approved = await approve(repository, fixture);
    expect(approved.status).toBe("approved");
  });

  it("rejects a manifest whose records do not match the committed base", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const fixture = await grantFixture();
    const wrongBaseMember = await captureError(() =>
      approve(
        repository,
        withManifest(fixture, (manifest) => ({
          ...manifest,
          base_memberships: [
            { ...manifest.base_memberships[0], mac: mac(0x99) },
          ],
          memberships: manifest.memberships.map((record) =>
            record.device_id === manifest.base_memberships[0].device_id
              ? { ...record, mac: mac(0x99) }
              : record,
          ),
        })),
      ),
    );
    expect(wrongBaseMember).toMatchObject({ code: "roster_mismatch" });
    const wrongDigest = await captureError(() =>
      approve(
        repository,
        withManifest(fixture, (manifest) => ({
          ...manifest,
          proposed_roster_hash: digestText(0x77),
          confirmations: manifest.confirmations.map((record) => ({
            ...record,
            roster_hash: digestText(0x77),
          })),
        })),
      ),
    );
    expect(wrongDigest).toMatchObject({ code: "roster_mismatch" });
    expect(await countRows("pairing_grant_snapshots")).toBe(0);
  });

  it("rejects a mismatched sealed prefix", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const fixture = await grantFixture();
    const wrongPrefix = await captureError(() =>
      approve(
        repository,
        withManifest(fixture, (manifest) => ({
          ...manifest,
          base_confirmations: manifest.base_confirmations.map((record) => ({
            ...record,
            plaintext_prefix_digest: digestText(0x98),
          })),
          confirmations: manifest.confirmations.map((record) => ({
            ...record,
            plaintext_prefix_digest: digestText(0x98),
          })),
        })),
      ),
    );
    expect(wrongPrefix).toMatchObject({ code: "roster_mismatch" });
    expect(await countRows("pairing_grant_snapshots")).toBe(0);
  });

  it("fails approval while a cutover is pending and at the 64-share cap", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const fixture = await grantFixture();
    await env.DB.prepare(
      "UPDATE document_key_state SET write_paused = 1, pending_cutover = 1 WHERE document_id = ?1",
    )
      .bind(documentId)
      .run();
    const paused = await captureError(() => approve(repository, fixture));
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
    const capped = await captureError(() => approve(repository, fixture));
    expect(capped).toMatchObject({ code: "epoch_budget_exhausted" });
    expect(await countRows("pairing_grant_snapshots")).toBe(0);
  });

  it("races two approvals into exactly one share debit", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const fixture = await grantFixture();
    const results = await Promise.all([
      approve(repository, fixture),
      approve(repository, fixture),
    ]);
    expect(results.map((result) => result.status).toSorted()).toEqual([
      "approved",
      "read_back",
    ]);
    expect(results[0].snapshot.grantId).toBe(results[1].snapshot.grantId);
    expect((await epochByVersion(1)).share_count).toBe(2);
    expect(await countRows("pairing_grant_snapshots")).toBe(1);
  });

  it("gives a competing different grant key_state_conflict, never a false read-back", async () => {
    await seedEpochOne();
    const { rateLimit } = await context();
    await revealedPairing((await context()).repository);
    const grantA = await grantFixture();
    const grantB = await grantFixture({
      sasBinding: digestText(0x47),
      manifestMac: mac(0x48),
    });
    const racing = repositoryFor(
      faultyDb({
        beforeBatch: async () => {
          await approve(repositoryFor(env.DB), grantA);
        },
      }),
    );
    const lost = await captureError(() => approve(racing, grantB));
    expect(lost).toMatchObject({ code: "key_state_conflict" });
    expect(await countRows("pairing_grant_snapshots")).toBe(1);
    expect((await epochByVersion(1)).share_count).toBe(2);
    const stored = await env.DB.prepare(
      "SELECT grant_id, manifest_mac FROM pairing_grant_snapshots WHERE pairing_id = ?1",
    )
      .bind(pairingId)
      .first();
    expect(blobText(stored.manifest_mac)).toBe(mac(0x36));
    void rateLimit;
  });
});

describe("activation", () => {
  it("activates in one batch from the canonical manifest", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const fixture = await grantFixture();
    await approve(repository, fixture);
    const activated = await activate(repository, fixture);
    expect(activated.status).toBe("activated");
    expect(activated.device).toMatchObject({
      deviceId: deviceB.device_id,
      state: "active",
    });
    expect(activated.pairing.state).toBe("activated");
    const keyState = await liveKeyState();
    expect(blobText(keyState.roster_hash)).toBe(
      fixture.manifest.proposed_roster_hash,
    );
    expect(keyState.roster_revision).toBe(1);
    expect(keyState.write_paused).toBe(0);
    expect((await epochByVersion(1)).share_count).toBe(2);
    const confirmations = await rows(
      "SELECT context, roster_hash FROM key_confirmations WHERE document_id = ?1 ORDER BY device_id",
      documentId,
    );
    expect(confirmations).toHaveLength(2);
    for (const record of confirmations) {
      expect(record.context).toBe("enrollment");
      expect(blobText(record.roster_hash)).toBe(
        fixture.manifest.proposed_roster_hash,
      );
    }
    const wraps = await rows(
      "SELECT device_id FROM device_key_envelopes WHERE document_id = ?1 AND key_version = 1",
      documentId,
    );
    expect(wraps.map((row) => row.device_id).toSorted()).toEqual(
      [deviceA.device_id, deviceB.device_id].toSorted(),
    );
  });

  it("reads the committed activation back inside the snapshot window only", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const fixture = await grantFixture();
    await approve(repository, fixture);
    const activated = await activate(repository, fixture);
    const retry = await activate(repository, fixture);
    expect(retry.status).toBe("read_back");
    expect(retry.device).toEqual(activated.device);
    expect(retry.keyState).toEqual(activated.keyState);
    expect(retry.memberships).toEqual(activated.memberships);
    expect(await countRows("device_memberships")).toBe(2);
    expect(await countRows("key_confirmations")).toBe(2);
    expect(await countRows("device_key_envelopes")).toBe(2);
    expect((await liveKeyState()).roster_revision).toBe(1);
    const late = (await context(NOW + 1_200_001)).repository;
    const bounded = await captureError(() => activate(late, fixture));
    expect(bounded).toMatchObject({ code: "key_state_conflict" });
  });

  it("rolls the whole activation back on a failing step", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const enrollment = await grantFixture();
    await approve(repository, enrollment);

    await env.DB.prepare(
      "UPDATE devices SET state = 'revoked', revoked_at = ?2, revoked_at_key_version = 1 WHERE device_id = ?1",
    )
      .bind(deviceA.device_id, NOW)
      .run();
    const revokedApprover = await captureError(() =>
      activate(repository, enrollment),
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
      ephemeral_public_key_x:
        contractFixture.identifiers.ephemeral_enrollment.x,
      ephemeral_public_key_y:
        contractFixture.identifiers.ephemeral_enrollment.y,
      hkdf_salt: bytes(0x61, 32),
      nonce: bytes(0x62, 12),
      wrapped_key: bytes(0x63, 48),
      pairing_id: pairingId,
      sas_transcript_binding: bytes(0x64, 32),
      created_at: NOW,
    });
    const conflictingWrap = await captureError(() =>
      activate(repository, enrollment),
    );
    expect(conflictingWrap).toMatchObject({ code: "key_state_conflict" });
    expect(await countRows("device_memberships")).toBe(1);
    expect(await countRows("key_confirmations")).toBe(1);
    expect((await deviceBy(deviceB.device_id)).state).toBe("pending");
    const epochOne = await epochByVersion(1);
    expect(blobText((await liveKeyState()).roster_hash)).toBe(
      blobText(epochOne.roster_hash),
    );
  });

  it("rejects a substituted wrap under the stored grant identity", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const fixture = await grantFixture();
    await approve(repository, fixture);
    const substituted = await grantFixture({
      wrapOverrides: { 1: b64url(bytes(0x77, 48)) },
    });
    const rejected = await captureError(() =>
      activate(repository, substituted),
    );
    expect(rejected).toMatchObject({ code: "key_state_conflict" });
    expect(await countRows("device_memberships")).toBe(1);
    expect((await deviceBy(deviceB.device_id)).state).toBe("pending");
    const committed = await activate(repository, fixture);
    expect(committed.status).toBe("activated");
  });

  it("loses a concurrent activation cleanly and keeps one committed winner", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const fixture = await grantFixture();
    await approve(repository, fixture);
    const results = await Promise.all([
      activate(repository, fixture),
      activate(repository, fixture),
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

  it("rejects a mismatched or expired credential and a missing or revoked session", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const fixture = await grantFixture();
    await approve(repository, fixture);
    const mismatched = await captureError(() =>
      activate(repository, fixture, { credentialDigest: bytes(0x9c, 32) }),
    );
    expect(mismatched).toMatchObject({ code: "device_session_invalid" });
    const noSession = await captureError(() =>
      activate(repository, fixture, { session: bytes(0xdd, 32) }),
    );
    expect(noSession).toMatchObject({ code: "unauthorized" });
    await env.DB.prepare(
      "UPDATE sessions SET revoked_at = ?2, revoke_reason = 'logout' WHERE digest = ?1",
    )
      .bind(sessionDigest, NOW)
      .run();
    const revokedSession = await captureError(() =>
      activate(repository, fixture),
    );
    expect(revokedSession).toMatchObject({ code: "unauthorized" });
    await env.DB.prepare(
      "UPDATE sessions SET revoked_at = NULL, revoke_reason = NULL WHERE digest = ?1",
    )
      .bind(sessionDigest)
      .run();
    await env.DB.prepare(
      "UPDATE devices SET credential_expires_at = ?2 WHERE device_id = ?1",
    )
      .bind(deviceB.device_id, NOW)
      .run();
    const expired = await captureError(() => activate(repository, fixture));
    expect(expired).toMatchObject({ code: "device_session_invalid" });
    expect(await countRows("device_memberships")).toBe(1);
    expect((await deviceBy(deviceB.device_id)).state).toBe("pending");
  });

  it("rejects a pre-approval activation as pending and a paused document", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const fixture = await grantFixture();
    const beforeApproval = await captureError(() =>
      activate(repository, fixture),
    );
    expect(beforeApproval).toMatchObject({ code: "device_pending" });
    await approve(repository, fixture);
    await env.DB.prepare(
      "UPDATE document_key_state SET write_paused = 1, pending_cutover = 1 WHERE document_id = ?1",
    )
      .bind(documentId)
      .run();
    const paused = await captureError(() => activate(repository, fixture));
    expect(paused).toMatchObject({ code: "write_paused" });
    expect(await countRows("device_memberships")).toBe(1);
  });

  it("enrolls after a rotation and leaves the historical epoch untouched", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const rotated = await rotate(
      repository,
      await rotationRequest({
        rotationId: rotationIdOne,
        survivors: [deviceA, deviceB],
      }),
    );
    expect(rotated.status).toBe("committed");
    const epochOneBefore = await epochByVersion(1);
    const epochTwoBefore = await epochByVersion(2);
    expect(epochOneBefore.share_count).toBe(2);
    expect(epochTwoBefore.share_count).toBe(2);

    await createDevice({ device: deviceC, credentialDigest: bytes(0xf1, 32) });
    await reserve(repository, pairingIdTwo, deviceC);
    await repository.commitPairing({
      ownerId,
      documentId,
      pairingId: pairingIdTwo,
      expectedRound: 1,
      deviceId: deviceC.device_id,
      commitment: commitment(0x71),
    });
    await repository.commitPairing({
      ownerId,
      documentId,
      pairingId: pairingIdTwo,
      expectedRound: 1,
      deviceId: deviceA.device_id,
      commitment: commitment(0x72),
    });
    await repository.revealPairing({
      ownerId,
      documentId,
      pairingId: pairingIdTwo,
      expectedRound: 1,
      deviceId: deviceC.device_id,
      nonce: nonce(0x73),
      revealMac: mac(0x74),
    });
    await repository.revealPairing({
      ownerId,
      documentId,
      pairingId: pairingIdTwo,
      expectedRound: 1,
      deviceId: deviceA.device_id,
      nonce: nonce(0x75),
      revealMac: mac(0x76),
    });
    const fixture = await grantFixture({
      newDevice: deviceC,
      pairing: pairingIdTwo,
    });
    expect(fixture.manifest.wraps.map((wrap) => wrap.key_version)).toEqual([
      1, 2,
    ]);
    const approved = await approve(repository, fixture, {
      pairing: pairingIdTwo,
    });
    expect(approved.pairing.state).toBe("approved");
    const activated = await repository.activateDeviceFromGrant({
      ownerId,
      documentId,
      pairingId: pairingIdTwo,
      expectedRound: 1,
      deviceId: deviceC.device_id,
      credentialDigest: bytes(0xf1, 32),
      sessionDigest: sessionDigest,
      grantId: fixture.grantId,
      grant: fixture.grant,
    });
    expect(activated.status).toBe("activated");
    const wraps = await rows(
      "SELECT key_version FROM device_key_envelopes WHERE document_id = ?1 AND device_id = ?2 ORDER BY key_version",
      documentId,
      deviceC.device_id,
    );
    expect(wraps.map((row) => row.key_version)).toEqual([1, 2]);
    const epochOneAfter = await epochByVersion(1);
    const epochTwoAfter = await epochByVersion(2);
    expect(epochOneAfter).toEqual(epochOneBefore);
    expect(epochTwoAfter.share_count).toBe(3);
    expect(epochTwoAfter.closed_at).toBeNull();
    const memberships = await rows(
      "SELECT device_id FROM device_memberships WHERE document_id = ?1 AND key_version = 2 ORDER BY device_id",
      documentId,
    );
    expect(memberships.map((row) => row.device_id).toSorted()).toEqual(
      [deviceA.device_id, deviceB.device_id, deviceC.device_id].toSorted(),
    );
  });

  it("fails closed when a preflight is overtaken by expiry or logout", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const fixture = await grantFixture();
    await approve(repository, fixture);

    // The request is admitted at NOW; the server clock has advanced past the
    // pairing and snapshot deadlines by the time the batch is written.
    let reads = 0;
    const expiring = createE2eeTransactionRepository(faultyDb(), {
      now: () => {
        reads += 1;
        return reads >= 2 ? NOW + 1_200_001 : NOW;
      },
      rateLimit: async () => {},
    });
    const expiredAtBatch = await captureError(() =>
      activate(expiring, fixture),
    );
    expect(expiredAtBatch).toMatchObject({ code: "pairing_expired" });
    expect(await countRows("device_memberships")).toBe(1);
    expect((await deviceBy(deviceB.device_id)).state).toBe("pending");

    await resetDatabase();
    await seedEpochOne();
    const second = (await context()).repository;
    await revealedPairing(second);
    const secondFixture = await grantFixture();
    await approve(second, secondFixture);
    const loggingOut = repositoryFor(
      faultyDb({
        beforeBatch: async () => {
          await env.DB.prepare(
            "UPDATE sessions SET revoked_at = ?2, revoke_reason = 'logout' WHERE digest = ?1",
          )
            .bind(sessionDigest, NOW)
            .run();
        },
      }),
    );
    const loggedOutAtBatch = await captureError(() =>
      activate(loggingOut, secondFixture),
    );
    expect(loggedOutAtBatch).toMatchObject({ code: "unauthorized" });
    expect(await countRows("device_memberships")).toBe(1);
    expect((await deviceBy(deviceB.device_id)).state).toBe("pending");
  });
});

describe("rotation", () => {
  it("rotates the epoch atomically with a canonical roster digest", async () => {
    await seedEpochOne();
    const { repository } = await context();
    const request = await rotationRequest();
    const committed = await rotate(repository, request);
    expect(committed.status).toBe("committed");
    expect(committed.keyState).toMatchObject({
      active_key_version: 2,
      rotation_id: rotationIdOne,
      write_paused: false,
      pending_cutover: false,
    });
    expect(committed.keyState.roster_hash).toBe(request.rosterHash);
    expect(committed.epoch).toMatchObject({
      keyVersion: 2,
      closedAt: null,
      shareCount: 1,
    });
    const previous = await epochByVersion(1);
    expect(previous.closed_at).toBe(NOW);
    expect(await countRows("epoch_transitions")).toBe(1);
    expect((await liveKeyState()).roster_revision).toBe(1);
    expect(await countRows("e2ee_operation_ledger")).toBe(1);
    const transition = await env.DB.prepare(
      "SELECT rotation_id, roster_hash_to FROM epoch_transitions WHERE document_id = ?1 AND to_key_version = 2",
    )
      .bind(documentId)
      .first();
    expect(transition.rotation_id).toBe(rotationIdOne);
    expect(blobText(transition.roster_hash_to)).toBe(request.rosterHash);
  });

  it("reads back an exact rotation_id retry after later roster growth", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await createDevice({ device: deviceC, credentialDigest: bytes(0xe1, 32) });
    const request = await rotationRequest();
    const committed = await rotate(repository, request);
    await insertRow("device_memberships", {
      document_id: documentId,
      key_version: 2,
      device_id: deviceC.device_id,
      public_key_crv: "P-256",
      public_key_x: deviceC.public_key.x,
      public_key_y: deviceC.public_key.y,
      role: "rotation",
      approver_device_id: deviceA.device_id,
      pairing_id: "",
      mac: bytes(0x81, 32),
      created_at: NOW,
    });
    const retry = await rotate(repository, request);
    expect(retry.status).toBe("read_back");
    expect(retry.keyState).toEqual(committed.keyState);
    expect(retry.epoch).toEqual(committed.epoch);
    expect(retry.memberships).toEqual(committed.memberships);
    expect(retry.memberships).toHaveLength(1);
  });

  it("reads back an exact rotation_id retry after a subsequent rotation", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const first = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA, deviceB],
    });
    const committed = await rotate(repository, first);
    const later = (await context(NOW + 61_000)).repository;
    const second = await rotationRequest({
      rotationId: rotationIdTwo,
      survivors: [deviceA, deviceB],
    });
    const next = await rotate(later, second);
    expect(next.status).toBe("committed");
    expect(next.keyState.active_key_version).toBe(3);
    const retry = await rotate(later, first);
    expect(retry.status).toBe("read_back");
    expect(retry.keyState).toEqual(committed.keyState);
    expect(retry.keyState.active_key_version).toBe(2);
    expect(await countRows("document_epochs")).toBe(3);
  });

  it("rejects a reused rotation_id with regenerated records", async () => {
    await seedEpochOne();
    const { repository } = await context();
    const request = await rotationRequest();
    await rotate(repository, request);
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
    const retry = await rotate(repository, request);
    expect(retry.status).toBe("read_back");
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
    expect(await epochByVersion(2)).toBeNull();
  });

  it("rejects survivor records that do not match the pinned keys, prefix, or roster digest", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const keyState = await liveKeyState();
    const expectedRosterHash = blobText(keyState.roster_hash);
    const membershipRequest = await rotationRequest({
      expectedRosterHash,
      survivors: [deviceA, deviceB],
      transformMembership: (record) =>
        record.device_id === deviceB.device_id
          ? { ...record, public_key: deviceC.public_key }
          : record,
    });
    const mismatchedMembership = await captureError(() =>
      rotate(repository, membershipRequest),
    );
    expect(mismatchedMembership).toMatchObject({ code: "device_key_conflict" });
    const wrapRequest = await rotationRequest({
      expectedRosterHash,
      survivors: [deviceA, deviceB],
      transformWrap: (record) =>
        record.device_id === deviceB.device_id
          ? { ...record, recipient_public_key: deviceC.public_key }
          : record,
    });
    const mismatchedWrap = await captureError(() =>
      rotate(repository, wrapRequest),
    );
    expect(mismatchedWrap).toMatchObject({ code: "device_key_conflict" });
    const confirmationRequest = await rotationRequest({
      expectedRosterHash,
      survivors: [deviceA, deviceB],
      transformConfirmation: (record) =>
        record.device_id === deviceB.device_id
          ? { ...record, public_key: deviceC.public_key }
          : record,
    });
    const mismatchedConfirmation = await captureError(() =>
      rotate(repository, confirmationRequest),
    );
    expect(mismatchedConfirmation).toMatchObject({
      code: "device_key_conflict",
    });
    const prefixRequest = await rotationRequest({
      expectedRosterHash,
      survivors: [deviceA, deviceB],
      transformConfirmation: (record) => ({
        ...record,
        plaintext_prefix_digest: digestText(0x99),
      }),
    });
    const wrongPrefix = await captureError(() =>
      rotate(repository, prefixRequest),
    );
    expect(wrongPrefix).toMatchObject({ code: "malformed_request" });
    const digestRequest = await rotationRequest({
      expectedRosterHash,
      survivors: [deviceA, deviceB],
      rosterHash: digestText(0x77),
    });
    const wrongDigest = await captureError(() =>
      rotate(repository, digestRequest),
    );
    expect(wrongDigest).toMatchObject({ code: "roster_mismatch" });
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
    });
    expect(revoked.cutover.rotationId).toBe(rotationIdOne);
    const targetWraps = await rows(
      "SELECT key_version FROM device_key_envelopes WHERE document_id = ?1 AND device_id = ?2",
      documentId,
      deviceB.device_id,
    );
    expect(targetWraps.map((row) => row.key_version)).toEqual([1]);
    expect(await countRows("document_epochs")).toBe(2);
    expect((await epochByVersion(1)).closed_at).toBe(NOW);
  });

  it("returns the committed cutover for an exact revocation retry", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    const request = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA],
      expectedRosterHash: rosterHash,
    });
    const cutover = {
      callerDeviceId: deviceA.device_id,
      rotationId: rotationIdOne,
      rosterHash: request.rosterHash,
      survivors: request.survivors,
      wraps: request.wraps,
      memberships: request.memberships,
      confirmations: request.confirmations,
      transition: request.transition,
    };
    const revocationId = b64url(bytes(0x99, 16));
    const revoked = await repository.revokeDevice({
      ownerId,
      documentId,
      deviceId: deviceB.device_id,
      callerDeviceId: deviceA.device_id,
      revocationId,
      expectedActiveKeyVersion: 1,
      expectedRotationId: "",
      expectedRosterHash: rosterHash,
      cutover,
    });
    const retry = await repository.revokeDevice({
      ownerId,
      documentId,
      deviceId: deviceB.device_id,
      callerDeviceId: deviceA.device_id,
      revocationId,
      expectedActiveKeyVersion: 1,
      expectedRotationId: "",
      expectedRosterHash: rosterHash,
      cutover,
    });
    expect(retry.status).toBe("read_back");
    expect(retry.device).toEqual(revoked.device);
    expect(retry.keyState).toEqual(revoked.keyState);
    expect(retry.cutover).toEqual(revoked.cutover);
    const altered = await captureError(() =>
      repository.revokeDevice({
        ownerId,
        documentId,
        deviceId: deviceB.device_id,
        revocationId,
        expectedActiveKeyVersion: 1,
        expectedRotationId: "",
        expectedRosterHash: rosterHash,
        cutover: { ...cutover, rotationId: rotationIdTwo },
      }),
    );
    expect(altered).toMatchObject({ code: "rotation_conflict" });
    const sameRotation = await captureError(() =>
      repository.revokeDevice({
        ownerId,
        documentId,
        deviceId: deviceB.device_id,
        callerDeviceId: deviceA.device_id,
        revocationId: b64url(bytes(0x9a, 16)),
        expectedActiveKeyVersion: 1,
        expectedRotationId: "",
        expectedRosterHash: rosterHash,
        cutover,
      }),
    );
    expect(sameRotation).toMatchObject({ code: "rotation_conflict" });
    const differentId = await captureError(() =>
      repository.revokeDevice({
        ownerId,
        documentId,
        deviceId: deviceB.device_id,
        revocationId: b64url(bytes(0x9a, 16)),
        expectedActiveKeyVersion: 1,
        expectedRotationId: "",
        expectedRosterHash: rosterHash,
        cutover: { ...cutover, rotationId: rotationIdTwo },
      }),
    );
    expect(differentId).toMatchObject({ code: "roster_mismatch" });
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
      callerDeviceId: deviceA.device_id,
      revocationId: b64url(bytes(0x9b, 16)),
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

  it("refuses a paused-only revocation whose caller is revoked before the batch", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    const before = await transactionalState();
    const error = await captureError(() =>
      repositoryFor(
        faultyDb({ beforeBatch: () => revokeDeviceRow(deviceA.device_id) }),
      ).revokeDevice({
        ownerId,
        documentId,
        callerDeviceId: deviceA.device_id,
        deviceId: deviceB.device_id,
        revocationId: b64url(bytes(0x9d, 16)),
        expectedActiveKeyVersion: 1,
        expectedRotationId: "",
        expectedRosterHash: rosterHash,
      }),
    );
    expect(error).toMatchObject({ code: "device_revoked" });
    const after = await transactionalState();
    expect(after.keyState).toEqual(before.keyState);
    expect(after.epochs).toEqual(before.epochs);
    expect(after.counts).toEqual(before.counts);
    expect((await deviceBy(deviceB.device_id)).state).toBe("active");
    expect(await countRows("e2ee_operation_ledger")).toBe(0);
  });

  it("rejects a paused-only revocation from an active caller outside the epoch roster", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    await createDevice({ device: deviceC, credentialDigest: bytes(0xf3, 32) });
    await env.DB.prepare(
      "UPDATE devices SET state = 'active', activated_at = ?2 WHERE device_id = ?1",
    )
      .bind(deviceC.device_id, NOW)
      .run();
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    const before = await transactionalState();
    const error = await captureError(() =>
      repository.revokeDevice({
        ownerId,
        documentId,
        callerDeviceId: deviceC.device_id,
        deviceId: deviceB.device_id,
        revocationId: b64url(bytes(0x9e, 16)),
        expectedActiveKeyVersion: 1,
        expectedRotationId: "",
        expectedRosterHash: rosterHash,
      }),
    );
    expect(error).toMatchObject({ code: "roster_mismatch" });
    expect(error.keyState).toBeDefined();
    expect(await transactionalState()).toEqual(before);
  });

  it("reports a revoked caller before an already revoked target", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    await repository.revokeDevice({
      ownerId,
      documentId,
      callerDeviceId: deviceA.device_id,
      deviceId: deviceB.device_id,
      revocationId: b64url(bytes(0x9f, 16)),
      expectedActiveKeyVersion: 1,
      expectedRotationId: "",
      expectedRosterHash: rosterHash,
    });
    await revokeDeviceRow(deviceA.device_id);
    const error = await captureError(() =>
      repository.revokeDevice({
        ownerId,
        documentId,
        callerDeviceId: deviceA.device_id,
        deviceId: deviceB.device_id,
        revocationId: b64url(bytes(0xa0, 16)),
        expectedActiveKeyVersion: 1,
        expectedRotationId: "",
        expectedRosterHash: rosterHash,
      }),
    );
    // The target is already revoked; the caller authority still wins.
    expect(error).toMatchObject({ code: "device_revoked" });
    expect(await countRows("e2ee_operation_ledger")).toBe(1);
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
        callerDeviceId: deviceA.device_id,
        revocationId: b64url(bytes(0x9c, 16)),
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
      callerDeviceId: deviceA.device_id,
      revocationId: b64url(bytes(0x9c, 16)),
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
    const retry = await repository.revokeDevice({
      ownerId,
      documentId,
      deviceId: deviceA.device_id,
      callerDeviceId: deviceA.device_id,
      revocationId: b64url(bytes(0x9c, 16)),
      expectedActiveKeyVersion: 1,
      expectedRotationId: "",
      expectedRosterHash: rosterHash,
      acknowledgeUnrecoverable: true,
    });
    expect(retry.status).toBe("read_back");
    expect(retry.device).toEqual(acknowledged.device);
    expect(retry.keyState).toEqual(acknowledged.keyState);
  });

  it("rejects a cutover that keeps the target or carries inconsistent records", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    const revocation = {
      ownerId,
      documentId,
      deviceId: deviceB.device_id,
      callerDeviceId: deviceA.device_id,
      revocationId: b64url(bytes(0x9d, 16)),
      expectedActiveKeyVersion: 1,
      expectedRotationId: "",
      expectedRosterHash: rosterHash,
    };
    const included = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA, deviceB],
      expectedRosterHash: rosterHash,
    });
    const includedCutover = await captureError(() =>
      repository.revokeDevice({
        ...revocation,
        cutover: {
          callerDeviceId: deviceA.device_id,
          rotationId: rotationIdOne,
          rosterHash: included.rosterHash,
          survivors: included.survivors,
          wraps: included.wraps,
          memberships: included.memberships,
          confirmations: included.confirmations,
          transition: included.transition,
        },
      }),
    );
    expect(includedCutover).toMatchObject({ code: "roster_mismatch" });

    const mismatched = await rotationRequest({
      rotationId: rotationIdTwo,
      survivors: [deviceA],
      expectedRosterHash: rosterHash,
      transformWrap: (record) => ({
        ...record,
        recipient_public_key: deviceC.public_key,
      }),
    });
    const mismatchedCutover = await captureError(() =>
      repository.revokeDevice({
        ...revocation,
        cutover: {
          callerDeviceId: deviceA.device_id,
          rotationId: rotationIdTwo,
          rosterHash: mismatched.rosterHash,
          survivors: mismatched.survivors,
          wraps: mismatched.wraps,
          memberships: mismatched.memberships,
          confirmations: mismatched.confirmations,
          transition: mismatched.transition,
        },
      }),
    );
    expect(mismatchedCutover).toMatchObject({ code: "malformed_request" });
    expect((await deviceBy(deviceB.device_id)).state).toBe("active");
    expect(await countRows("document_epochs")).toBe(1);
    expect(await countRows("e2ee_operation_ledger")).toBe(0);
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
          callerDeviceId: deviceA.device_id,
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
          sessionDigest,
          grantId: b64url(bytes(0x44, 16)),
          grant: { manifest: {}, mac: mac(0x36) },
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
    const fixture = await grantFixture();
    for (let index = 0; index < 10; index += 1) {
      await rateLimit.enforce(
        [E2EE_RATE_LIMIT_POLICIES.pairingApprovalAccount],
        { account: ownerId },
      );
    }
    const limited = await captureError(() => approve(repository, fixture));
    expect(limited).toMatchObject({ code: "rate_limited" });
    expect(limited.retryAfter).toBeGreaterThan(0);
    expect(await countRows("pairing_grant_snapshots")).toBe(0);
  });
});

describe("two independent D1 clients and per-step rollback", () => {
  // The Cloudflare Vitest pool exposes one D1 service to an isolate and #206 adds
  // no HTTP route, so two separately constructed repository clients issuing
  // concurrent batches against that service are the closest faithful harness to
  // two Workers sharing one database. Each call is its own D1 transaction.
  it("serializes two independent clients on one local database", async () => {
    await seedEpochOne();
    const first = (await context()).repository;
    const second = repositoryFor(faultyDb());
    await revealedPairing(first);
    const fixture = await grantFixture();
    const results = await Promise.all([
      approve(first, fixture),
      approve(second, fixture),
    ]);
    expect(results.map((result) => result.status).toSorted()).toEqual([
      "approved",
      "read_back",
    ]);
    expect((await epochByVersion(1)).share_count).toBe(2);
    expect(await countRows("pairing_grant_snapshots")).toBe(1);

    const activateFirst = (await context()).repository;
    const activateSecond = repositoryFor(faultyDb());
    const activations = await Promise.all([
      activate(activateFirst, fixture),
      activate(activateSecond, fixture),
    ]);
    expect(activations.map((result) => result.status).toSorted()).toEqual([
      "activated",
      "read_back",
    ]);
    expect(await countRows("device_memberships")).toBe(2);

    const rotationFirst = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA, deviceB],
    });
    const rotationSecond = await rotationRequest({
      rotationId: rotationIdTwo,
      survivors: [deviceA, deviceB],
    });
    const rotations = await Promise.all([
      rotate((await context()).repository, rotationFirst).catch(
        (error) => error,
      ),
      rotate(repositoryFor(faultyDb()), rotationSecond).catch((error) => error),
    ]);
    expect(
      rotations.filter((result) => result?.status === "committed"),
    ).toHaveLength(1);
    expect(
      rotations.filter(
        (result) =>
          result instanceof Error && result.code === "rotation_conflict",
      ),
    ).toHaveLength(1);
    expect(await countRows("document_epochs")).toBe(2);
    expect(await countRows("e2ee_operation_ledger")).toBe(1);
  });

  it("rolls the whole approval back at every write boundary", async () => {
    const first = await prepareApprovalRollback();
    await approve(repositoryFor(env.DB), first.fixture);
    for (let index = 0; index <= 6; index += 1) {
      const state = await prepareApprovalRollback();
      const error = await captureError(() =>
        approve(repositoryFor(faultyDb({ failAt: index })), state.fixture),
      );
      expect(error.code).toEqual(expect.any(String));
      expect(await transactionalState()).toEqual(state.before);
    }
  });

  it("rolls the whole activation back at every write boundary", async () => {
    const first = await prepareActivationRollback();
    await activate(repositoryFor(env.DB), first.fixture);
    for (let index = 0; index <= 24; index += 1) {
      const state = await prepareActivationRollback();
      const error = await captureError(() =>
        activate(repositoryFor(faultyDb({ failAt: index })), state.fixture),
      );
      expect(error.code).toEqual(expect.any(String));
      expect(await transactionalState()).toEqual(state.before);
    }
  });

  it("rolls the whole rotation and both revocation paths back at every write boundary", async () => {
    {
      const first = await prepareRotationRollback();
      await rotate(first.repository, first.request);
    }
    for (let index = 0; index <= 22; index += 1) {
      const state = await prepareRotationRollback();
      const error = await captureError(() =>
        rotate(repositoryFor(faultyDb({ failAt: index })), state.request),
      );
      expect(error.code).toEqual(expect.any(String));
      expect(await transactionalState()).toEqual(state.before);
      expect(await countRows("e2ee_operation_ledger")).toBe(0);
    }

    {
      const first = await preparePausedRevocationRollback();
      await first.repository.revokeDevice({
        ownerId,
        documentId,
        deviceId: deviceB.device_id,
        callerDeviceId: deviceA.device_id,
        revocationId: b64url(bytes(0x9e, 16)),
        expectedActiveKeyVersion: 1,
        expectedRotationId: "",
        expectedRosterHash: first.rosterHash,
      });
    }
    for (let index = 0; index <= 8; index += 1) {
      const state = await preparePausedRevocationRollback();
      const error = await captureError(() =>
        repositoryFor(faultyDb({ failAt: index })).revokeDevice({
          ownerId,
          documentId,
          deviceId: deviceB.device_id,
          callerDeviceId: deviceA.device_id,
          revocationId: b64url(bytes(0x9e, 16)),
          expectedActiveKeyVersion: 1,
          expectedRotationId: "",
          expectedRosterHash: state.rosterHash,
        }),
      );
      expect(error.code).toEqual(expect.any(String));
      expect(await transactionalState()).toEqual(state.before);
      expect(await countRows("e2ee_operation_ledger")).toBe(0);
    }

    {
      const first = await prepareCutoverRevocationRollback();
      await repositoryFor(env.DB).revokeDevice({
        ownerId,
        documentId,
        deviceId: deviceB.device_id,
        revocationId: b64url(bytes(0x9f, 16)),
        expectedActiveKeyVersion: 1,
        expectedRotationId: "",
        expectedRosterHash: first.rosterHash,
        cutover: {
          callerDeviceId: deviceA.device_id,
          rotationId: rotationIdOne,
          rosterHash: first.request.rosterHash,
          survivors: first.request.survivors,
          wraps: first.request.wraps,
          memberships: first.request.memberships,
          confirmations: first.request.confirmations,
          transition: first.request.transition,
        },
      });
    }
    for (let index = 0; index <= 24; index += 1) {
      const state = await prepareCutoverRevocationRollback();
      const error = await captureError(() =>
        repositoryFor(faultyDb({ failAt: index })).revokeDevice({
          ownerId,
          documentId,
          deviceId: deviceB.device_id,
          revocationId: b64url(bytes(0x9f, 16)),
          expectedActiveKeyVersion: 1,
          expectedRotationId: "",
          expectedRosterHash: state.rosterHash,
          cutover: {
            callerDeviceId: deviceA.device_id,
            rotationId: rotationIdOne,
            rosterHash: state.request.rosterHash,
            survivors: state.request.survivors,
            wraps: state.request.wraps,
            memberships: state.request.memberships,
            confirmations: state.request.confirmations,
            transition: state.request.transition,
          },
        }),
      );
      expect(error.code).toEqual(expect.any(String));
      expect(await transactionalState()).toEqual(state.before);
      expect(await countRows("e2ee_operation_ledger")).toBe(0);
    }
  });

  it("guards reveal and cancel against a participant revoked after admission", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await reserve(repository);
    await commitBoth(repository);
    const revealError = await captureError(() =>
      repositoryFor(
        faultyDb({ beforeBatch: () => revokeDeviceRow(deviceB.device_id) }),
      ).revealPairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: 1,
        deviceId: deviceB.device_id,
        nonce: nonce(0x21),
        revealMac: mac(0x22),
      }),
    );
    expect(revealError).toMatchObject({ code: "device_revoked" });
    expect((await pairingState()).new_nonce).toBeNull();
    const cancelError = await captureError(() =>
      repositoryFor(
        faultyDb({ beforeBatch: () => revokeDeviceRow(deviceB.device_id) }),
      ).cancelPairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: 1,
        deviceId: deviceB.device_id,
        reason: "user_cancel",
      }),
    );
    expect(cancelError).toMatchObject({ code: "device_revoked" });
    expect((await pairingState()).state).toBe("trusted_committed");
  });
});

describe("round 2 regressions", () => {
  it("does not stage a grant when the deadline passes inside the rate limiter", async () => {
    await seedEpochOne();
    await revealedPairing((await context()).repository);
    const fixture = await grantFixture();
    let clock = NOW;
    const late = createE2eeTransactionRepository(faultyDb(), {
      now: () => clock,
      rateLimit: async () => {
        clock = NOW + 600_001;
      },
    });
    const error = await captureError(() => approve(late, fixture));
    expect(error).toMatchObject({ code: "pairing_expired" });
    expect(await countRows("pairing_grant_snapshots")).toBe(0);
    expect((await epochByVersion(1)).share_count).toBe(1);
    expect((await pairingState()).state).toBe("expired");
  });

  it("fences expiry at the write boundary of a pairing mutation", async () => {
    await prepareRevealedPairing();
    const samples = await measureTimeSamples((repository) =>
      repository.cancelPairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: 1,
        deviceId: deviceB.device_id,
        reason: "user_cancel",
      }),
    );
    await prepareRevealedPairing();
    let seen = 0;
    const late = createE2eeTransactionRepository(faultyDb(), {
      now: () => {
        seen += 1;
        return seen >= samples ? NOW + 600_001 : NOW;
      },
      rateLimit: async () => {},
    });
    const error = await captureError(() =>
      late.cancelPairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: 1,
        deviceId: deviceB.device_id,
        reason: "user_cancel",
      }),
    );
    expect(error).toMatchObject({ code: "pairing_expired" });
    expect((await pairingState()).state).toBe("expired");
  });

  it("fences expiry at the activation write boundary after the confirmation builder", async () => {
    const first = await prepareApprovedActivation();
    const samples = await measureTimeSamples((repository) =>
      activate(repository, first),
    );
    const fixture = await prepareApprovedActivation();
    let seen = 0;
    const late = createE2eeTransactionRepository(faultyDb(), {
      now: () => {
        seen += 1;
        return seen >= samples ? NOW + 1_200_001 : NOW;
      },
      rateLimit: async () => {},
    });
    const error = await captureError(() => activate(late, fixture));
    expect(error).toMatchObject({ code: "pairing_expired" });
    expect(await countRows("device_memberships")).toBe(1);
    expect((await deviceBy(deviceB.device_id)).state).toBe("pending");
  });

  it("reads an approved grant back after the base epoch moved", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const fixture = await grantFixture();
    const approved = await approve(repository, fixture);
    const rotation = await rotate(
      repository,
      await rotationRequest({
        rotationId: rotationIdOne,
        survivors: [deviceA],
      }),
    );
    expect(rotation.status).toBe("committed");
    const retry = await approve(repository, fixture);
    expect(retry.status).toBe("read_back");
    expect(retry.snapshot).toEqual(approved.snapshot);
    expect(await countRows("pairing_grant_snapshots")).toBe(1);
    expect((await epochByVersion(2)).share_count).toBe(1);
  });

  it("reads an approved grant back after another enrollment changed the roster", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const fixture = await grantFixture();
    const approved = await approve(repository, fixture);
    await createDevice({ device: deviceC, credentialDigest: bytes(0xf1, 32) });
    await enrollDevice({
      device: deviceC,
      pairing: pairingIdTwo,
      credentialDigest: bytes(0xf1, 32),
      repository,
    });
    const retry = await approve(repository, fixture);
    expect(retry.status).toBe("read_back");
    expect(retry.snapshot).toEqual(approved.snapshot);
  });

  it("shares one document-scoped rotation id between rotation and cutover", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const first = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA, deviceB],
    });
    await rotate(repository, first);
    const moved = await liveKeyState();
    const request = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA],
      expectedRosterHash: blobText(moved.roster_hash),
    });
    const reuse = await captureError(() =>
      repository.revokeDevice({
        ownerId,
        documentId,
        deviceId: deviceB.device_id,
        revocationId: b64url(bytes(0xa1, 16)),
        expectedActiveKeyVersion: 2,
        expectedRotationId: rotationIdOne,
        expectedRosterHash: blobText(moved.roster_hash),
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
    expect(reuse).toMatchObject({ code: "rotation_conflict" });
    expect((await deviceBy(deviceB.device_id)).state).toBe("active");
    expect(await countRows("document_epochs")).toBe(2);
  });

  it("refuses a standalone rotation that reuses a cutover rotation id", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    const request = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA],
      expectedRosterHash: rosterHash,
    });
    await repository.revokeDevice({
      ownerId,
      documentId,
      deviceId: deviceB.device_id,
      revocationId: b64url(bytes(0xa2, 16)),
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
    const moved = await liveKeyState();
    const reuse = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA],
      expectedRosterHash: blobText(moved.roster_hash),
    });
    const error = await captureError(() => rotate(repository, reuse));
    expect(error).toMatchObject({ code: "rotation_conflict" });
    expect(await countRows("document_epochs")).toBe(2);
  });

  it("returns a conflict when a different revocation id loses a paused race", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    const loserId = b64url(bytes(0xa3, 16));
    const winnerId = b64url(bytes(0xa4, 16));
    const racing = repositoryFor(
      faultyDb({
        beforeBatch: async () => {
          await repository.revokeDevice({
            ownerId,
            documentId,
            deviceId: deviceB.device_id,
            callerDeviceId: deviceA.device_id,
            revocationId: winnerId,
            expectedActiveKeyVersion: 1,
            expectedRotationId: "",
            expectedRosterHash: rosterHash,
          });
        },
      }),
    );
    const loser = await captureError(() =>
      racing.revokeDevice({
        ownerId,
        documentId,
        deviceId: deviceB.device_id,
        callerDeviceId: deviceA.device_id,
        revocationId: loserId,
        expectedActiveKeyVersion: 1,
        expectedRotationId: "",
        expectedRosterHash: rosterHash,
      }),
    );
    expect(loser).toMatchObject({ code: "roster_mismatch" });
    const ledger = await rows(
      "SELECT operation_id FROM e2ee_operation_ledger WHERE document_id = ?1 ORDER BY operation_id",
      documentId,
    );
    expect(ledger.map((row) => row.operation_id)).toEqual([winnerId]);
  });

  it("returns a conflict when a different revocation id loses a cutover race", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    const request = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA],
      expectedRosterHash: rosterHash,
    });
    const cutover = {
      callerDeviceId: deviceA.device_id,
      rotationId: rotationIdOne,
      rosterHash: request.rosterHash,
      survivors: request.survivors,
      wraps: request.wraps,
      memberships: request.memberships,
      confirmations: request.confirmations,
      transition: request.transition,
    };
    const loserId = b64url(bytes(0xa5, 16));
    const racing = repositoryFor(
      faultyDb({
        beforeBatch: async () => {
          await repository.revokeDevice({
            ownerId,
            documentId,
            deviceId: deviceB.device_id,
            callerDeviceId: deviceA.device_id,
            revocationId: b64url(bytes(0xa6, 16)),
            expectedActiveKeyVersion: 1,
            expectedRotationId: "",
            expectedRosterHash: rosterHash,
          });
        },
      }),
    );
    const loser = await captureError(() =>
      racing.revokeDevice({
        ownerId,
        documentId,
        deviceId: deviceB.device_id,
        callerDeviceId: deviceA.device_id,
        revocationId: loserId,
        expectedActiveKeyVersion: 1,
        expectedRotationId: "",
        expectedRosterHash: rosterHash,
        cutover,
      }),
    );
    expect(loser).toMatchObject({ code: "roster_mismatch" });
    expect((await liveKeyState()).write_paused).toBe(1);
    const ledger = await rows(
      "SELECT operation_kind, operation_id FROM e2ee_operation_ledger WHERE document_id = ?1",
      documentId,
    );
    expect(ledger).toHaveLength(1);
    expect(ledger[0].operation_kind).toBe("revocation");
  });

  it("refuses a second paused-only revocation that rides an existing pause", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    await createDevice({ device: deviceC, credentialDigest: bytes(0xf2, 32) });
    await enrollDevice({
      device: deviceC,
      pairing: pairingIdTwo,
      credentialDigest: bytes(0xf2, 32),
      repository,
    });
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    const loserId = b64url(bytes(0xa7, 16));
    const racing = repositoryFor(
      faultyDb({
        beforeBatch: async () => {
          await repository.revokeDevice({
            ownerId,
            documentId,
            deviceId: deviceB.device_id,
            callerDeviceId: deviceA.device_id,
            revocationId: b64url(bytes(0xa8, 16)),
            expectedActiveKeyVersion: 1,
            expectedRotationId: "",
            expectedRosterHash: rosterHash,
          });
        },
      }),
    );
    const loser = await captureError(() =>
      racing.revokeDevice({
        ownerId,
        documentId,
        deviceId: deviceC.device_id,
        callerDeviceId: deviceA.device_id,
        revocationId: loserId,
        expectedActiveKeyVersion: 1,
        expectedRotationId: "",
        expectedRosterHash: rosterHash,
      }),
    );
    expect(loser).toMatchObject({ code: "write_paused" });
    expect((await deviceBy(deviceC.device_id)).state).toBe("active");
    const ledger = await rows(
      "SELECT operation_id FROM e2ee_operation_ledger WHERE document_id = ?1",
      documentId,
    );
    expect(ledger.some((row) => row.operation_id === loserId)).toBe(false);
  });

  it("does not read activation records back to a session revoked during the batch", async () => {
    const secondSession = bytes(0xd3, 32);
    await seedEpochOne();
    await seedSession({ digest: secondSession });
    const { repository } = await context();
    await revealedPairing(repository);
    const fixture = await grantFixture();
    await approve(repository, fixture);
    const loserRepository = repositoryFor(
      faultyDb({
        beforeBatch: async () => {
          await activate(repositoryFor(env.DB), fixture, {
            session: secondSession,
          });
          await env.DB.prepare(
            "UPDATE sessions SET revoked_at = ?2, revoke_reason = 'logout' WHERE digest = ?1",
          )
            .bind(sessionDigest, NOW)
            .run();
        },
      }),
    );
    const loser = await captureError(() =>
      activate(loserRepository, fixture, { session: sessionDigest }),
    );
    expect(loser).toMatchObject({ code: "unauthorized" });
    expect(await countRows("device_memberships")).toBe(2);
  });

  it("classifies a lost reject fence as a stale round", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const otherId = b64url(bytes(0xa9, 16));
    const mineId = b64url(bytes(0xaa, 16));
    const racing = repositoryFor(
      faultyDb({
        beforeBatch: async () => {
          await repository.rejectPairing({
            ownerId,
            documentId,
            pairingId,
            expectedRound: 1,
            deviceId: deviceA.device_id,
            rejectId: otherId,
          });
        },
      }),
    );
    const loser = await captureError(() =>
      racing.rejectPairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: 1,
        deviceId: deviceA.device_id,
        rejectId: mineId,
      }),
    );
    expect(loser).toMatchObject({ code: "pairing_round_stale" });
    expect((await pairingState()).round).toBe(2);
    expect(await countRows("pairing_round_resets")).toBe(1);
  });

  it("refuses a rotation read-back for a caller that lost authority", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const request = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA, deviceB],
    });
    const committed = await rotate(repository, request);
    expect(committed.status).toBe("committed");
    const otherCaller = await captureError(() =>
      repository.rotateDocumentEpoch({
        ownerId,
        documentId,
        deviceId: deviceB.device_id,
        ...request,
      }),
    );
    expect(otherCaller).toMatchObject({ code: "rotation_conflict" });
    await createDevice({ device: deviceC, credentialDigest: bytes(0xf3, 32) });
    const pendingCaller = await captureError(() =>
      repository.rotateDocumentEpoch({
        ownerId,
        documentId,
        deviceId: deviceC.device_id,
        ...request,
      }),
    );
    expect(pendingCaller).toMatchObject({ code: "device_pending" });
    await revokeDeviceRow(deviceB.device_id);
    const revokedCaller = await captureError(() =>
      repository.rotateDocumentEpoch({
        ownerId,
        documentId,
        deviceId: deviceB.device_id,
        ...request,
      }),
    );
    expect(revokedCaller).toMatchObject({ code: "device_revoked" });
  });

  it("reports a survivor revoked inside the batch as roster_mismatch", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const keyState = await liveKeyState();
    const request = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA, deviceB],
      expectedRosterHash: blobText(keyState.roster_hash),
    });
    const racing = repositoryFor(
      faultyDb({
        beforeBatch: () => revokeDeviceRow(deviceB.device_id),
      }),
    );
    const error = await captureError(() => rotate(racing, request));
    expect(error).toMatchObject({ code: "roster_mismatch" });
    expect(await epochByVersion(2)).toBeNull();
    expect(await countRows("e2ee_operation_ledger")).toBe(0);
  });

  it("reports a non-caller cutover survivor revoked inside the batch as roster_mismatch", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    await createDevice({ device: deviceC, credentialDigest: bytes(0xf5, 32) });
    await enrollDevice({
      device: deviceC,
      pairing: pairingIdTwo,
      credentialDigest: bytes(0xf5, 32),
      repository,
    });
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    const request = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA, deviceC],
      expectedRosterHash: rosterHash,
    });
    const racing = repositoryFor(
      faultyDb({
        beforeBatch: () => revokeDeviceRow(deviceC.device_id),
      }),
    );
    const error = await captureError(() =>
      racing.revokeDevice({
        ownerId,
        documentId,
        deviceId: deviceB.device_id,
        revocationId: b64url(bytes(0xab, 16)),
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
    expect(error).toMatchObject({ code: "roster_mismatch" });
    expect((await deviceBy(deviceB.device_id)).state).toBe("active");
    expect(await countRows("document_epochs")).toBe(1);
  });

  it("inserts every retained-epoch wrap from one canonical manifest", async () => {
    await seedEpochOne();
    await createDevice({ device: deviceC, credentialDigest: bytes(0xf4, 32) });
    await seedRetainedEpochs(16);
    const { repository } = await context();
    await pairingCeremony({
      repository,
      device: deviceC,
      pairing: pairingIdTwo,
    });
    const fixture = await grantFixture({
      newDevice: deviceC,
      pairing: pairingIdTwo,
    });
    expect(fixture.manifest.wraps).toHaveLength(16);
    await repository.approvePairing({
      ownerId,
      documentId,
      pairingId: pairingIdTwo,
      expectedRound: 1,
      deviceId: deviceA.device_id,
      sessionDigest,
      credentialDigest: bytes(9, 32),
      grantId: fixture.grantId,
      grant: fixture.grant,
    });
    const activated = await repository.activateDeviceFromGrant({
      ownerId,
      documentId,
      pairingId: pairingIdTwo,
      expectedRound: 1,
      deviceId: deviceC.device_id,
      credentialDigest: bytes(0xf4, 32),
      sessionDigest,
      grantId: fixture.grantId,
      grant: fixture.grant,
    });
    expect(activated.status).toBe("activated");
    const wraps = await rows(
      "SELECT key_version FROM device_key_envelopes WHERE document_id = ?1 AND device_id = ?2 ORDER BY key_version",
      documentId,
      deviceC.device_id,
    );
    expect(wraps.map((row) => row.key_version)).toEqual(
      Array.from({ length: 16 }, (_, index) => index + 1),
    );
    expect((await epochByVersion(15)).closed_at).not.toBeNull();
    expect((await epochByVersion(16)).share_count).toBe(2);
  });
});

describe("round 3 regressions", () => {
  it("keeps every earlier round's exact reject reset readable", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const firstId = b64url(bytes(0xc1, 16));
    const secondId = b64url(bytes(0xc2, 16));
    const terminalId = b64url(bytes(0xc3, 16));
    const reject = (round, rejectId) =>
      repository.rejectPairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: round,
        deviceId: deviceA.device_id,
        rejectId,
      });
    await reject(1, firstId);
    await commitBoth(repository, pairingId, 2);
    await revealBoth(repository, pairingId, 2);
    await reject(2, secondId);
    const firstRetry = await reject(1, firstId);
    expect(firstRetry).toMatchObject({
      status: "reset",
      reset: { fromRound: 1, toRound: 2, rejectId: firstId },
    });
    const secondRetry = await reject(2, secondId);
    expect(secondRetry).toMatchObject({
      status: "reset",
      reset: { fromRound: 2, toRound: 3, rejectId: secondId },
    });
    await commitBoth(repository, pairingId, 3);
    await revealBoth(repository, pairingId, 3);
    expect(await captureError(() => reject(3, terminalId))).toMatchObject({
      code: "attempts_exceeded",
    });
    expect((await reject(3, terminalId)).status).toBe("terminal");
    const afterTerminal = await reject(1, firstId);
    expect(afterTerminal).toMatchObject({
      status: "reset",
      reset: { fromRound: 1, rejectId: firstId },
    });
    expect(await countRows("pairing_round_resets")).toBe(2);
  });

  it("reads an exact cutover back when it loses during preflight", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    const request = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA],
      expectedRosterHash: rosterHash,
    });
    const args = {
      ownerId,
      documentId,
      deviceId: deviceB.device_id,
      revocationId: b64url(bytes(0xd1, 16)),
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
    };
    const racing = repositoryFor(
      hookedDb({
        onRotationClaim: async () => {
          await repository.revokeDevice(args);
        },
      }),
    );
    const result = await racing.revokeDevice(args);
    expect(result.status).toBe("read_back");
    expect(result.cutover?.rotationId).toBe(rotationIdOne);
    expect((await liveKeyState()).active_key_version).toBe(2);
    expect(await countRows("e2ee_operation_ledger")).toBe(2);
  });

  it("reads an exact cutover back when it loses before the last-device count", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    const request = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA],
      expectedRosterHash: rosterHash,
    });
    const args = {
      ownerId,
      documentId,
      deviceId: deviceB.device_id,
      revocationId: b64url(bytes(0xd6, 16)),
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
    };
    const racing = repositoryFor(
      hookedDb({
        onActiveCount: async () => {
          await repository.revokeDevice(args);
        },
      }),
    );
    const result = await racing.revokeDevice(args);
    expect(result.status).toBe("read_back");
    expect(result.cutover?.rotationId).toBe(rotationIdOne);
    expect(await countRows("e2ee_operation_ledger")).toBe(2);
  });

  it("reads an exact paused revocation back when it loses before the last-device count", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    const args = {
      ownerId,
      documentId,
      deviceId: deviceB.device_id,
      callerDeviceId: deviceA.device_id,
      revocationId: b64url(bytes(0xd7, 16)),
      expectedActiveKeyVersion: 1,
      expectedRotationId: "",
      expectedRosterHash: rosterHash,
    };
    const racing = repositoryFor(
      hookedDb({
        onActiveCount: async () => {
          await repository.revokeDevice(args);
        },
      }),
    );
    const result = await racing.revokeDevice(args);
    expect(result.status).toBe("read_back");
    expect(result.cutover).toBe(null);
    expect(await countRows("e2ee_operation_ledger")).toBe(1);
  });

  it("reads an exact cutover back when admission is already rate limited", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const at = NOW + 61_000;
    const later = await context(at);
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    const request = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA],
      expectedRosterHash: rosterHash,
    });
    const args = {
      ownerId,
      documentId,
      deviceId: deviceB.device_id,
      revocationId: b64url(bytes(0xe1, 16)),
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
    };
    for (let index = 0; index < 4; index += 1) {
      await later.rateLimit.enforce(
        [E2EE_RATE_LIMIT_POLICIES.epochRotationDocument],
        { account: documentId },
      );
    }
    // The winner commits after the ledger, target, roster, and count reads but
    // before admission, so only the admission guard can return the result.
    const racing = createE2eeTransactionRepository(
      hookedDb({
        membershipSkip: 2,
        onMembershipRead: async () => {
          await later.repository.revokeDevice(args);
        },
      }),
      { now: () => at, rateLimit: later.rateLimit.enforce },
    );
    const result = await racing.revokeDevice(args);
    expect(result.status).toBe("read_back");
    expect(result.cutover?.rotationId).toBe(rotationIdOne);
    expect(await countRows("e2ee_operation_ledger")).toBe(2);
  });

  it("reads an exact rotation back when admission is already rate limited", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const at = NOW + 61_000;
    const later = await context(at);
    const keyState = await liveKeyState();
    const request = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA, deviceB],
      expectedRosterHash: blobText(keyState.roster_hash),
    });
    for (let index = 0; index < 4; index += 1) {
      await later.rateLimit.enforce(
        [E2EE_RATE_LIMIT_POLICIES.epochRotationDocument],
        { account: documentId },
      );
    }
    const racing = createE2eeTransactionRepository(
      hookedDb({
        membershipSkip: 1,
        onMembershipRead: async () => {
          await rotate(later.repository, request);
        },
      }),
      { now: () => at, rateLimit: later.rateLimit.enforce },
    );
    const result = await rotate(racing, request);
    expect(result.status).toBe("read_back");
    expect(await countRows("document_epochs")).toBe(2);
    expect(await countRows("e2ee_operation_ledger")).toBe(1);
  });

  it("returns roster_mismatch when a different paused revocation loses before the count", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    const args = (revocationId) => ({
      ownerId,
      documentId,
      deviceId: deviceB.device_id,
      callerDeviceId: deviceA.device_id,
      revocationId,
      expectedActiveKeyVersion: 1,
      expectedRotationId: "",
      expectedRosterHash: rosterHash,
    });
    const winner = args(b64url(bytes(0xe2, 16)));
    const loser = args(b64url(bytes(0xe3, 16)));
    const racing = repositoryFor(
      hookedDb({
        onActiveCount: async () => {
          await repository.revokeDevice(winner);
        },
      }),
    );
    const error = await captureError(() => racing.revokeDevice(loser));
    expect(error).toMatchObject({ code: "roster_mismatch" });
    expect((await deviceBy(deviceB.device_id)).state).toBe("revoked");
    expect(await countRows("e2ee_operation_ledger")).toBe(1);
  });

  it("returns roster_mismatch when a different cutover id loses before the count", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    const request = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA],
      expectedRosterHash: rosterHash,
    });
    const winner = {
      ownerId,
      documentId,
      deviceId: deviceB.device_id,
      callerDeviceId: deviceA.device_id,
      revocationId: b64url(bytes(0xe4, 16)),
      expectedActiveKeyVersion: 1,
      expectedRotationId: "",
      expectedRosterHash: rosterHash,
    };
    const loser = {
      ...winner,
      revocationId: b64url(bytes(0xe5, 16)),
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
    };
    const racing = repositoryFor(
      hookedDb({
        onActiveCount: async () => {
          await repository.revokeDevice(winner);
        },
      }),
    );
    const error = await captureError(() => racing.revokeDevice(loser));
    expect(error).toMatchObject({ code: "roster_mismatch" });
    expect(await countRows("document_epochs")).toBe(1);
  });

  it("returns roster_mismatch when a different revocation wins before cutover admission", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const at = NOW + 61_000;
    const later = await context(at);
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    const request = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA],
      expectedRosterHash: rosterHash,
    });
    const loser = {
      ownerId,
      documentId,
      deviceId: deviceB.device_id,
      revocationId: b64url(bytes(0xe6, 16)),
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
    };
    const winner = {
      ownerId,
      documentId,
      deviceId: deviceB.device_id,
      callerDeviceId: deviceA.device_id,
      revocationId: b64url(bytes(0xe7, 16)),
      expectedActiveKeyVersion: 1,
      expectedRotationId: "",
      expectedRosterHash: rosterHash,
    };
    for (let index = 0; index < 5; index += 1) {
      await later.rateLimit.enforce(
        [E2EE_RATE_LIMIT_POLICIES.epochRotationDocument],
        { account: documentId },
      );
    }
    const racing = createE2eeTransactionRepository(
      hookedDb({
        membershipSkip: 2,
        onMembershipRead: async () => {
          await later.repository.revokeDevice(winner);
        },
      }),
      { now: () => at, rateLimit: later.rateLimit.enforce },
    );
    const error = await captureError(() => racing.revokeDevice(loser));
    expect(error).toMatchObject({ code: "roster_mismatch" });
    expect((await deviceBy(deviceB.device_id)).state).toBe("revoked");
    expect(await countRows("e2ee_operation_ledger")).toBe(1);
  });

  it("returns rotation_conflict when a different rotation wins before cutover admission", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const at = NOW + 61_000;
    const later = await context(at);
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    const request = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA],
      expectedRosterHash: rosterHash,
    });
    const winnerRequest = await rotationRequest({
      rotationId: rotationIdTwo,
      survivors: [deviceA, deviceB],
      expectedRosterHash: rosterHash,
    });
    for (let index = 0; index < 4; index += 1) {
      await later.rateLimit.enforce(
        [E2EE_RATE_LIMIT_POLICIES.epochRotationDocument],
        { account: documentId },
      );
    }
    const racing = createE2eeTransactionRepository(
      hookedDb({
        membershipSkip: 2,
        onMembershipRead: async () => {
          await rotate(later.repository, winnerRequest);
        },
      }),
      { now: () => at, rateLimit: later.rateLimit.enforce },
    );
    const error = await captureError(() =>
      racing.revokeDevice({
        ownerId,
        documentId,
        deviceId: deviceB.device_id,
        revocationId: b64url(bytes(0xe9, 16)),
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
    expect(error).toMatchObject({ code: "rotation_conflict" });
    expect((await liveKeyState()).active_key_version).toBe(2);
    expect((await deviceBy(deviceB.device_id)).state).toBe("active");
  });

  it("returns roster_mismatch when an enrollment moves the roster before cutover admission", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    await createDevice({ device: deviceC, credentialDigest: bytes(0xf6, 32) });
    const at = NOW + 61_000;
    const later = await context(at);
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    const request = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA],
      expectedRosterHash: rosterHash,
    });
    for (let index = 0; index < 5; index += 1) {
      await later.rateLimit.enforce(
        [E2EE_RATE_LIMIT_POLICIES.epochRotationDocument],
        { account: documentId },
      );
    }
    const racing = createE2eeTransactionRepository(
      hookedDb({
        membershipSkip: 2,
        onMembershipRead: async () => {
          await enrollDevice({
            device: deviceC,
            pairing: pairingIdTwo,
            credentialDigest: bytes(0xf6, 32),
            repository: later.repository,
          });
        },
      }),
      { now: () => at, rateLimit: later.rateLimit.enforce },
    );
    const error = await captureError(() =>
      racing.revokeDevice({
        ownerId,
        documentId,
        deviceId: deviceB.device_id,
        revocationId: b64url(bytes(0xea, 16)),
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
    expect(error).toMatchObject({ code: "roster_mismatch" });
    expect((await liveKeyState()).active_key_version).toBe(1);
    expect(await countRows("device_memberships")).toBe(3);
  });

  it("reads an exact cutover back when the winner commits before the limit snapshot", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const at = NOW + 61_000;
    const later = await context(at);
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    const request = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA],
      expectedRosterHash: rosterHash,
    });
    const args = {
      ownerId,
      documentId,
      deviceId: deviceB.device_id,
      revocationId: b64url(bytes(0xeb, 16)),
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
    };
    // Five slots are spent before the duplicate, so only its admission fails.
    for (let index = 0; index < 5; index += 1) {
      await later.rateLimit.enforce(
        [E2EE_RATE_LIMIT_POLICIES.epochRotationDocument],
        { account: documentId },
      );
    }
    // The winner commits immediately before the duplicate's snapshot batch, the
    // only batch the rejected request performs.
    const racing = createE2eeTransactionRepository(
      faultyDb({
        beforeBatch: async () => {
          await repositoryFor(env.DB, at).revokeDevice(args);
        },
      }),
      { now: () => at, rateLimit: later.rateLimit.enforce },
    );
    const result = await racing.revokeDevice(args);
    expect(result.status).toBe("read_back");
    expect(result.cutover?.rotationId).toBe(rotationIdOne);
    expect(await countRows("e2ee_operation_ledger")).toBe(2);
  });

  it("reads an exact rotation back when the winner commits before the limit snapshot", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const at = NOW + 61_000;
    const later = await context(at);
    const keyState = await liveKeyState();
    const request = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA, deviceB],
      expectedRosterHash: blobText(keyState.roster_hash),
    });
    for (let index = 0; index < 5; index += 1) {
      await later.rateLimit.enforce(
        [E2EE_RATE_LIMIT_POLICIES.epochRotationDocument],
        { account: documentId },
      );
    }
    const racing = createE2eeTransactionRepository(
      faultyDb({
        beforeBatch: async () => {
          await rotate(repositoryFor(env.DB, at), request);
        },
      }),
      { now: () => at, rateLimit: later.rateLimit.enforce },
    );
    const result = await rotate(racing, request);
    expect(result.status).toBe("read_back");
    expect(await countRows("document_epochs")).toBe(2);
    expect(await countRows("e2ee_operation_ledger")).toBe(1);
  });

  it("returns roster_mismatch with the committed key state before the limit snapshot", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const at = NOW + 61_000;
    const later = await context(at);
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    const request = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA],
      expectedRosterHash: rosterHash,
    });
    const build = (revocationId) => ({
      ownerId,
      documentId,
      deviceId: deviceB.device_id,
      revocationId: b64url(bytes(revocationId, 16)),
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
    const loser = build(0xec);
    const winner = build(0xed);
    for (let index = 0; index < 5; index += 1) {
      await later.rateLimit.enforce(
        [E2EE_RATE_LIMIT_POLICIES.epochRotationDocument],
        { account: documentId },
      );
    }
    const racing = createE2eeTransactionRepository(
      faultyDb({
        beforeBatch: async () => {
          await repositoryFor(env.DB, at).revokeDevice(winner);
        },
      }),
      { now: () => at, rateLimit: later.rateLimit.enforce },
    );
    const error = await captureError(() => racing.revokeDevice(loser));
    expect(error).toMatchObject({ code: "roster_mismatch" });
    expect(error.keyState.active_key_version).toBe(2);
    expect((await deviceBy(deviceB.device_id)).state).toBe("revoked");
  });

  it("normalizes a failed cutover limit snapshot to temporarily_unavailable", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const at = NOW + 61_000;
    const later = await context(at);
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    const request = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA],
      expectedRosterHash: rosterHash,
    });
    for (let index = 0; index < 5; index += 1) {
      await later.rateLimit.enforce(
        [E2EE_RATE_LIMIT_POLICIES.epochRotationDocument],
        { account: documentId },
      );
    }
    const racing = createE2eeTransactionRepository(faultyDb({ failAt: 0 }), {
      now: () => at,
      rateLimit: later.rateLimit.enforce,
    });
    const error = await captureError(() =>
      racing.revokeDevice({
        ownerId,
        documentId,
        deviceId: deviceB.device_id,
        revocationId: b64url(bytes(0xee, 16)),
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
    expect(error).toMatchObject({ code: "temporarily_unavailable" });
    expect((await deviceBy(deviceB.device_id)).state).toBe("active");
    expect(await countRows("e2ee_operation_ledger")).toBe(0);
  });

  it("normalizes a failed rotation limit snapshot to temporarily_unavailable", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const at = NOW + 61_000;
    const later = await context(at);
    const keyState = await liveKeyState();
    const request = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA, deviceB],
      expectedRosterHash: blobText(keyState.roster_hash),
    });
    for (let index = 0; index < 5; index += 1) {
      await later.rateLimit.enforce(
        [E2EE_RATE_LIMIT_POLICIES.epochRotationDocument],
        { account: documentId },
      );
    }
    const racing = createE2eeTransactionRepository(faultyDb({ failAt: 0 }), {
      now: () => at,
      rateLimit: later.rateLimit.enforce,
    });
    const error = await captureError(() => rotate(racing, request));
    expect(error).toMatchObject({ code: "temporarily_unavailable" });
    expect(await countRows("document_epochs")).toBe(1);
    expect(await countRows("e2ee_operation_ledger")).toBe(0);
  });

  it("preserves the cutover limit when nothing committed or moved", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const at = NOW + 61_000;
    const later = await context(at);
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    const request = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA],
      expectedRosterHash: rosterHash,
    });
    for (let index = 0; index < 5; index += 1) {
      await later.rateLimit.enforce(
        [E2EE_RATE_LIMIT_POLICIES.epochRotationDocument],
        { account: documentId },
      );
    }
    const error = await captureError(() =>
      later.repository.revokeDevice({
        ownerId,
        documentId,
        deviceId: deviceB.device_id,
        revocationId: b64url(bytes(0xe8, 16)),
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
    expect(error).toMatchObject({ code: "rate_limited" });
    expect(error.retryAfter).toBeGreaterThan(0);
    expect((await deviceBy(deviceB.device_id)).state).toBe("active");
    expect(await countRows("e2ee_operation_ledger")).toBe(0);
  });

  it("returns rotation_conflict when a different rotation wins before admission", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const at = NOW + 61_000;
    const later = await context(at);
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    const loserRequest = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA, deviceB],
      expectedRosterHash: rosterHash,
    });
    const winnerRequest = await rotationRequest({
      rotationId: rotationIdTwo,
      survivors: [deviceA, deviceB],
      expectedRosterHash: rosterHash,
    });
    for (let index = 0; index < 4; index += 1) {
      await later.rateLimit.enforce(
        [E2EE_RATE_LIMIT_POLICIES.epochRotationDocument],
        { account: documentId },
      );
    }
    const racing = createE2eeTransactionRepository(
      hookedDb({
        membershipSkip: 1,
        onMembershipRead: async () => {
          await rotate(later.repository, winnerRequest);
        },
      }),
      { now: () => at, rateLimit: later.rateLimit.enforce },
    );
    const error = await captureError(() => rotate(racing, loserRequest));
    expect(error).toMatchObject({ code: "rotation_conflict" });
    expect(await countRows("document_epochs")).toBe(2);
    expect(await countRows("e2ee_operation_ledger")).toBe(1);
  });

  it("evaluates the transaction clock at the exact millisecond", async () => {
    // The epoch-millisecond expression used by every deadline predicate is
    // evaluated at a fixed boundary. The truncating float cast this replaced
    // reports the previous millisecond, which would admit a write exactly at
    // the expiry instant.
    const boundary = E2EE_TRANSACTION_CLOCK_SQL.replaceAll("'now'", "?1");
    const [row] = await rows(
      `SELECT ${boundary} AS clock_ms,
              CAST((julianday('2026-12-06 09:00:00.004') - 2440587.5) * 86400000 AS INTEGER) AS truncated,
              CAST(strftime('%s', '2026-12-06 09:00:00.004') AS INTEGER) * 1000 + CAST(substr(strftime('%f', '2026-12-06 09:00:00.004'), 4, 3) AS INTEGER) AS exact`,
      "2026-12-06 09:00:00.004",
    );
    expect(row.clock_ms).toBe(1_796_547_600_004);
    expect(row.exact).toBe(1_796_547_600_004);
    expect(row.truncated).toBe(1_796_547_600_003);
    // The real statement clock stays within the current wall clock.
    const [live] = await rows(
      `SELECT ${E2EE_TRANSACTION_CLOCK_SQL} AS clock_ms`,
    );
    expect(Number.isSafeInteger(live.clock_ms)).toBe(true);
    expect(Math.abs(live.clock_ms - Date.now())).toBeLessThan(5_000);
  });

  it("returns roster_mismatch when a different cutover id loses to a completed cutover", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    const build = async (rotationId, revocationId) => {
      const request = await rotationRequest({
        rotationId,
        survivors: [deviceA],
        expectedRosterHash: rosterHash,
      });
      return {
        ownerId,
        documentId,
        deviceId: deviceB.device_id,
        revocationId,
        expectedActiveKeyVersion: 1,
        expectedRotationId: "",
        expectedRosterHash: rosterHash,
        cutover: {
          callerDeviceId: deviceA.device_id,
          rotationId,
          rosterHash: request.rosterHash,
          survivors: request.survivors,
          wraps: request.wraps,
          memberships: request.memberships,
          confirmations: request.confirmations,
          transition: request.transition,
        },
      };
    };
    const winner = await build(rotationIdOne, b64url(bytes(0xd2, 16)));
    const loser = await build(rotationIdTwo, b64url(bytes(0xd3, 16)));
    const racing = repositoryFor(
      faultyDb({
        beforeBatch: async () => {
          await repository.revokeDevice(winner);
        },
      }),
    );
    const error = await captureError(() => racing.revokeDevice(loser));
    expect(error).toMatchObject({ code: "roster_mismatch" });
    expect((await deviceBy(deviceB.device_id)).state).toBe("revoked");
    expect((await liveKeyState()).active_key_version).toBe(2);
  });

  it("returns pairing_expired for the first and terminal rejection at the deadline", async () => {
    await prepareFirstReject();
    const firstSamples = await measureTimeSamples((repository) =>
      repository.rejectPairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: 1,
        deviceId: deviceA.device_id,
        rejectId: b64url(bytes(0xc4, 16)),
      }),
    );
    await prepareFirstReject();
    let seen = 0;
    const firstLate = createE2eeTransactionRepository(faultyDb(), {
      now: () => {
        seen += 1;
        return seen >= firstSamples ? NOW + 600_001 : NOW;
      },
      rateLimit: async () => {},
    });
    const first = await captureError(() =>
      firstLate.rejectPairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: 1,
        deviceId: deviceA.device_id,
        rejectId: b64url(bytes(0xc5, 16)),
      }),
    );
    expect(first).toMatchObject({ code: "pairing_expired" });
    expect((await pairingState()).state).toBe("expired");
    expect(await countRows("pairing_round_resets")).toBe(0);

    const prepareTerminal = async () => {
      const repository = await prepareFirstReject();
      await repository.rejectPairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: 1,
        deviceId: deviceA.device_id,
        rejectId: b64url(bytes(0xc6, 16)),
      });
      await commitBoth(repository, pairingId, 2);
      await revealBoth(repository, pairingId, 2);
      await repository.rejectPairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: 2,
        deviceId: deviceA.device_id,
        rejectId: b64url(bytes(0xc7, 16)),
      });
      await commitBoth(repository, pairingId, 3);
      await revealBoth(repository, pairingId, 3);
      return repository;
    };
    const terminalSamples = await measureTimeSamples((repository) =>
      repository
        .rejectPairing({
          ownerId,
          documentId,
          pairingId,
          expectedRound: 3,
          deviceId: deviceA.device_id,
          rejectId: b64url(bytes(0xc8, 16)),
        })
        .catch(() => {}),
    );
    await prepareTerminal();
    let terminalSeen = 0;
    const terminalLate = createE2eeTransactionRepository(faultyDb(), {
      now: () => {
        terminalSeen += 1;
        return terminalSeen >= terminalSamples ? NOW + 600_001 : NOW;
      },
      rateLimit: async () => {},
    });
    const terminal = await captureError(() =>
      terminalLate.rejectPairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: 3,
        deviceId: deviceA.device_id,
        rejectId: b64url(bytes(0xc9, 16)),
      }),
    );
    expect(terminal).toMatchObject({ code: "pairing_expired" });
    expect((await pairingState()).state).toBe("expired");
    expect(await countRows("pairing_round_resets")).toBe(2);
  });

  it("reports a revoked reporter from a lost reject fence", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const racing = repositoryFor(
      faultyDb({
        beforeBatch: () => revokeDeviceRow(deviceA.device_id),
      }),
    );
    const error = await captureError(() =>
      racing.rejectPairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: 1,
        deviceId: deviceA.device_id,
        rejectId: b64url(bytes(0xca, 16)),
      }),
    );
    expect(error).toMatchObject({ code: "device_revoked" });
    expect((await pairingState()).state).toBe("revealed");
    expect(await countRows("pairing_round_resets")).toBe(0);
  });

  it("refuses a committed cutover retry after the caller's revocation", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    const request = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA],
      expectedRosterHash: rosterHash,
    });
    const cutover = {
      callerDeviceId: deviceA.device_id,
      rotationId: rotationIdOne,
      rosterHash: request.rosterHash,
      survivors: request.survivors,
      wraps: request.wraps,
      memberships: request.memberships,
      confirmations: request.confirmations,
      transition: request.transition,
    };
    const args = {
      ownerId,
      documentId,
      deviceId: deviceB.device_id,
      callerDeviceId: deviceA.device_id,
      revocationId: b64url(bytes(0xd4, 16)),
      expectedActiveKeyVersion: 1,
      expectedRotationId: "",
      expectedRosterHash: rosterHash,
      cutover,
    };
    await repository.revokeDevice(args);
    await repository.revokeDevice({
      ownerId,
      documentId,
      deviceId: deviceA.device_id,
      callerDeviceId: deviceA.device_id,
      revocationId: b64url(bytes(0xd5, 16)),
      expectedActiveKeyVersion: 2,
      expectedRotationId: rotationIdOne,
      expectedRosterHash: request.rosterHash,
      acknowledgeUnrecoverable: true,
    });
    const retry = await captureError(() => repository.revokeDevice(args));
    expect(retry).toMatchObject({ code: "device_revoked" });
  });

  it("refuses a rotation retry whose caller is revoked before the lost-batch diagnosis", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const keyState = await liveKeyState();
    const request = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA, deviceB],
      expectedRosterHash: blobText(keyState.roster_hash),
    });
    const racing = repositoryFor(
      faultyDb({
        beforeBatch: async () => {
          await rotate(repository, request);
          await revokeDeviceRow(deviceA.device_id);
        },
      }),
    );
    const error = await captureError(() => rotate(racing, request));
    expect(error).toMatchObject({ code: "device_revoked" });
    expect(await countRows("document_epochs")).toBe(2);
  });

  it("fails closed when the deadline passes after the final host-side sample", async () => {
    await seedEpochOne();
    await reserve((await context()).repository);
    const createdAt = Date.now() - 599_000;
    await env.DB.prepare(
      "UPDATE pairings SET created_at = ?2, updated_at = ?2, expires_at = ?3 WHERE pairing_id = ?1",
    )
      .bind(pairingId, createdAt, createdAt + 600_000)
      .run();
    let attempted = false;
    const production = createE2eeTransactionRepository(
      faultyDb({
        beforeBatch: async () => {
          attempted = true;
          await new Promise((resolve) => {
            setTimeout(resolve, 1_300);
          });
        },
      }),
      { rateLimit: async () => {} },
    );
    const error = await captureError(() =>
      production.commitPairing({
        ownerId,
        documentId,
        pairingId,
        expectedRound: 1,
        deviceId: deviceB.device_id,
        commitment: commitment(0x71),
      }),
    );
    expect(attempted).toBe(true);
    expect(error).toMatchObject({ code: "pairing_expired" });
    const [row] = await rows(
      "SELECT state, new_commitment FROM pairings WHERE pairing_id = ?1",
      pairingId,
    );
    expect(row.state).toBe("expired");
    expect(row.new_commitment).toBe(null);
  });

  it("races an approval across two Workers sharing one D1 database", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await revealedPairing(repository);
    const fixture = await grantFixture();
    const args = {
      ownerId,
      documentId,
      pairingId,
      expectedRound: 1,
      deviceId: deviceA.device_id,
      sessionDigest: Array.from(sessionDigest),
      credentialDigest: Array.from(bytes(9, 32)),
      grantId: fixture.grantId,
      grant: fixture.grant,
    };
    const [first, second] = await Promise.all([
      runInWorker(env.E2EE_WORKER_A, "approvePairing", args),
      runInWorker(env.E2EE_WORKER_B, "approvePairing", args),
    ]);
    expect([first.status, second.status].toSorted()).toEqual([
      "approved",
      "read_back",
    ]);
    expect(await countRows("pairing_grant_snapshots")).toBe(1);
    expect((await epochByVersion(1)).share_count).toBe(2);
  });

  it("races a rotation across two Workers sharing one D1 database", async () => {
    await seedEpochOne();
    const { repository } = await context();
    await enrollSecondDevice(repository);
    const keyState = await liveKeyState();
    const rosterHash = blobText(keyState.roster_hash);
    const first = await rotationRequest({
      rotationId: rotationIdOne,
      survivors: [deviceA, deviceB],
      expectedRosterHash: rosterHash,
    });
    const second = await rotationRequest({
      rotationId: rotationIdTwo,
      survivors: [deviceA, deviceB],
      expectedRosterHash: rosterHash,
    });
    const [left, right] = await Promise.all([
      runInWorker(
        env.E2EE_WORKER_A,
        "rotateDocumentEpoch",
        rotationArgs(first),
      ),
      runInWorker(
        env.E2EE_WORKER_B,
        "rotateDocumentEpoch",
        rotationArgs(second),
      ),
    ]);
    expect(
      [left, right]
        .map((result) => (result.ok ? result.status : result.code))
        .toSorted(),
    ).toEqual(["committed", "rotation_conflict"]);
    expect(await countRows("document_epochs")).toBe(2);
    expect(await countRows("e2ee_operation_ledger")).toBe(1);
  });
});

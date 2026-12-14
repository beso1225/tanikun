import { applyD1Migrations, env, reset } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import e2eeFixture from "../../../docs/contracts/e2ee-v1.json";
import {
  encodeBase64Url,
  encodeRoster,
} from "../../../packages/sync-contract/e2ee.mjs";
import { handleApiRequest } from "../http/api.mjs";
import { createDeviceRepository } from "../repositories/devices.mjs";
import { toBytes } from "../repositories/e2ee-data.mjs";
import { createKeyEnvelopeRepository } from "../repositories/key-envelopes.mjs";
import { createE2eeSideRecordRepository } from "../repositories/side-records.mjs";
import { base64Url, bytes, queryFirst } from "./auth-fixtures.mts";
import {
  NOW,
  b64url,
  confirmationFor,
  createDevice,
  deviceA,
  deviceB,
  deviceC,
  digestText,
  documentId as DOCUMENT,
  initializeEpochOne,
  macText,
  membershipFor,
  seedDocument,
} from "./e2ee-fixtures.mts";
import {
  buildRegistrationResponse,
  createCredential,
} from "./webauthn-ceremony-fixtures.mjs";

const ORIGIN = "https://localhost:4300";
const SESSION = "__Host-tanikun_session";
const BINDING = "__Host-tanikun_binding";
const RATE_KEY = base64Url(bytes(32, 0x7a));
const CUTOFF = 3;
const PREFIX_DIGEST = digestText(0x22);
const ROTATION_ONE = e2eeFixture.identifiers.rotation_id;
const ROTATION_TWO = b64url(bytes(16, 0x51));
const REVOCATION_ONE = b64url(bytes(16, 0x61));
const WRAP_ALGORITHM = "AES-256-GCM";
const WRAP_SUITE = "P-256/HKDF-SHA-256/AES-256-GCM";

function sessionEnv(overrides = {}) {
  return {
    ...env,
    DB: env.DB,
    AUTH_MODE: "session",
    APP_ENV: "test",
    DEV_AUTH: undefined,
    DEV_AUTH_IDENTITIES: undefined,
    AUTH_ORIGIN: ORIGIN,
    RP_ID: "localhost",
    AUTH_RATE_LIMIT_KEY: RATE_KEY,
    TEST_NEW_DOCUMENT_ID: undefined,
    PHASE6_DEVICE_GATE: "enabled",
    ...overrides,
  };
}

function request(
  path,
  { method = "GET", body, cookie, csrf, device, origin = ORIGIN } = {},
) {
  const headers = new Headers();
  if (origin !== null) headers.set("Origin", origin);
  if (cookie !== undefined) headers.set("Cookie", cookie);
  if (csrf !== undefined) headers.set("X-CSRF-Token", csrf);
  if (device !== undefined) headers.set("X-Tanikun-Device", device);
  if (body !== undefined) headers.set("Content-Type", "application/json");
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers,
    ...(body === undefined
      ? {}
      : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
}

function setCookies(response) {
  return typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : (response.headers.get("Set-Cookie") ?? "")
        .split(/,\s*(?=__Host-)/u)
        .filter(Boolean);
}

function cookieValue(response, name) {
  const prefix = `${name}=`;
  for (const header of setCookies(response)) {
    if (!header.startsWith(prefix)) continue;
    return header.slice(prefix.length).split(";", 1)[0];
  }
  return null;
}

async function registerAccount({ idFill = 1 } = {}) {
  const environment = sessionEnv();
  const optionsResponse = await handleApiRequest(
    request("/api/v1/auth/register/options", {
      method: "POST",
      body: { display_name: "Epoch" },
    }),
    environment,
  );
  expect(optionsResponse.status).toBe(200);
  const options = await optionsResponse.json();
  const binding = cookieValue(optionsResponse, BINDING);
  const credential = await createCredential({ idFill, idLength: 16 });
  const registration = await buildRegistrationResponse({
    challenge: options.publicKey.challenge,
    rpID: "localhost",
    origin: ORIGIN,
    credential,
  });
  const verifyResponse = await handleApiRequest(
    request("/api/v1/auth/register/verify", {
      method: "POST",
      body: { challenge_id: options.challenge_id, credential: registration },
      cookie: `${BINDING}=${binding}`,
    }),
    environment,
  );
  expect(verifyResponse.status).toBe(200);
  const verifyBody = await verifyResponse.json();
  const session = cookieValue(verifyResponse, SESSION);
  const handle = verifyBody.session.account.handle;
  const userId = (
    await queryFirst("SELECT id FROM users WHERE handle = ?1", handle)
  ).id;
  return {
    userId,
    handle,
    cookie: `${SESSION}=${session}; ${BINDING}=${binding}`,
    csrf: verifyBody.session.csrf_token,
  };
}

async function seedAccountDocument(account, { noneRows = CUTOFF } = {}) {
  await env.DB.prepare("DELETE FROM documents WHERE owner_id = ?1")
    .bind(account.userId)
    .run();
  await seedDocument({
    owner: account.userId,
    document: DOCUMENT,
    noneRows,
    lastSeq: noneRows,
  });
}

async function sha256Bytes(value) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", value));
}

function blobText(value) {
  if (typeof value === "string") return value;
  const decoded = toBytes(value);
  if (!decoded) throw new Error("Expected bytes");
  return encodeBase64Url(decoded);
}

async function rosterHashOf(keyVersion, members) {
  const sorted = members.toSorted((left, right) =>
    left.device_id < right.device_id ? -1 : 1,
  );
  return encodeBase64Url(
    await sha256Bytes(
      encodeRoster({
        document_id: DOCUMENT,
        key_version: keyVersion,
        members: sorted.map((record) => ({
          device_id: record.device_id,
          public_key: record.public_key,
          mac: record.mac,
        })),
      }),
    ),
  );
}

async function rosterHashBytesOf(keyVersion, members) {
  return Uint8Array.from(
    Buffer.from(await rosterHashOf(keyVersion, members), "base64url"),
  );
}

// Seeds a pending device credential row. The Worker stores only the digest, so
// the test installs the digest for the bytes it presents on the wire.
async function seedDevice(account, device, fill, { now = NOW } = {}) {
  const credential = bytes(32, fill);
  await createDevice({
    owner: account.userId,
    device,
    now,
    credentialDigest: await sha256Bytes(credential),
    registrationRecoveryDigest: bytes(32, fill + 1),
  });
  return {
    credential: base64Url(credential),
    digest: await sha256Bytes(credential),
  };
}

async function seedEpochOne(account, { trustedFill = 0x11 } = {}) {
  await seedAccountDocument(account);
  const trusted = await seedDevice(account, deviceA, trustedFill);
  const membership = membershipFor(deviceA);
  const rosterHash = await rosterHashOf(1, [membership]);
  await initializeEpochOne({
    owner: account.userId,
    device: deviceA,
    cutoff: CUTOFF,
    rosterHash,
  });
  return { trusted, rosterHash };
}

function enrollmentWrap(recipient, fill) {
  return {
    document_id: DOCUMENT,
    key_version: 1,
    device_id: recipient.device_id,
    wrap_algorithm: WRAP_ALGORITHM,
    suite: WRAP_SUITE,
    context: "enrollment",
    sender_device_id: deviceA.device_id,
    sender_public_key: deviceA.public_key,
    recipient_device_id: recipient.device_id,
    recipient_public_key: recipient.public_key,
    ephemeral_public_key: e2eeFixture.identifiers.ephemeral_enrollment,
    hkdf_salt: digestText(0x30 + fill),
    nonce: b64url(bytes(12, 0x40 + fill)),
    wrapped_key: b64url(bytes(48, 0x50 + fill)),
    pairing_id: b64url(bytes(16, 0x60 + fill)),
    sas_transcript_binding: digestText(0x70 + fill),
  };
}

// Adds a second active member to epoch 1 the way an approval plus activation
// would: membership, canonical roster hash, rewritten confirmation set, and the
// new member's live wrap.
async function addSecondMember(account) {
  const peer = await seedDevice(account, deviceB, 0x21);
  const devices = createDeviceRepository(env.DB, { now: () => NOW });
  await devices.markDeviceActive(account.userId, deviceB.device_id, {
    activatedAt: NOW,
  });
  const records = createE2eeSideRecordRepository(env.DB, { now: () => NOW });
  const ownMembership = membershipFor(deviceA);
  const peerMembership = membershipFor(deviceB, {
    role: "enrolled",
    approver_device_id: deviceA.device_id,
    pairing_id: b64url(bytes(16, 0x81)),
    mac: macText(0x31),
  });
  const roster = [ownMembership, peerMembership];
  const rosterHash = await rosterHashOf(1, roster);
  await records.putMembership(account.userId, DOCUMENT, peerMembership);
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE document_key_state SET roster_hash = ?2 WHERE document_id = ?1",
    ).bind(DOCUMENT, await rosterHashBytesOf(1, roster)),
    env.DB.prepare(
      "UPDATE document_epochs SET roster_hash = ?2 WHERE document_id = ?1 AND key_version = 1",
    ).bind(DOCUMENT, await rosterHashBytesOf(1, roster)),
  ]);
  const rewrite = (record) =>
    confirmationFor(record, {
      rosterHash,
      cutoff: CUTOFF,
      prefixDigest: PREFIX_DIGEST,
      context: deviceA.device_id === record.device_id ? "self" : "enrollment",
    });
  await records.putConfirmation(account.userId, DOCUMENT, rewrite(deviceA), {
    replace: true,
  });
  await records.putConfirmation(account.userId, DOCUMENT, rewrite(deviceB));
  const envelopes = createKeyEnvelopeRepository(env.DB, { now: () => NOW });
  await envelopes.addKeyEnvelope(
    account.userId,
    DOCUMENT,
    enrollmentWrap(deviceB, 0x01),
  );
  return { peer, rosterHash };
}

async function liveKeyState() {
  return queryFirst(
    "SELECT active_key_version, rotation_id, roster_hash, plaintext_cutoff_seq, plaintext_prefix_digest, write_paused, pending_cutover FROM document_key_state WHERE document_id = ?1",
    DOCUMENT,
  );
}

function rotationWrap({ version, recipient, caller, fill }) {
  return {
    document_id: DOCUMENT,
    key_version: version,
    device_id: recipient.device_id,
    wrap_algorithm: WRAP_ALGORITHM,
    suite: WRAP_SUITE,
    context: "rotation",
    sender_device_id: caller.device_id,
    sender_public_key: caller.public_key,
    recipient_device_id: recipient.device_id,
    recipient_public_key: recipient.public_key,
    ephemeral_public_key: e2eeFixture.identifiers.ephemeral_rotation,
    hkdf_salt: digestText(0xa0 + fill),
    nonce: b64url(bytes(12, 0xa1 + fill)),
    wrapped_key: b64url(bytes(48, 0xa2 + fill)),
    pairing_id: "",
    sas_transcript_binding: "",
  };
}

// Builds the rotation wire from the committed key state, mirroring the #206
// transaction fixtures. `expectedVersion`/`expectedRotationId` can be overridden
// to prepare a request against a state that has already moved.
async function rotationBody({
  rotationId = ROTATION_ONE,
  survivors = [deviceA],
  caller = deviceA,
  expectedVersion = null,
  expectedRotationId = null,
  expectedRosterHash = null,
  proposedRosterHash = null,
  transformMembership = null,
  transformConfirmation = null,
  transformWrap = null,
} = {}) {
  const keyState = await liveKeyState();
  const fromVersion = expectedVersion ?? keyState.active_key_version;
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
      mac: macText(0x82 + index),
    }),
  );
  if (transformMembership) memberships = memberships.map(transformMembership);
  memberships = memberships.toSorted((left, right) =>
    left.device_id < right.device_id ? -1 : 1,
  );
  const rosterHash =
    proposedRosterHash ?? (await rosterHashOf(toVersion, memberships));
  let confirmations = survivors.map((device, index) =>
    confirmationFor(device, {
      keyVersion: toVersion,
      rosterHash,
      cutoff,
      prefixDigest,
      context: "rotation",
      mac: macText(0x92 + index),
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
    expected_active_key_version: fromVersion,
    expected_rotation_id:
      expectedRotationId ?? (expectedVersion === 1 ? "" : keyState.rotation_id),
    expected_roster_hash: fromRosterHash,
    rotation_id: rotationId,
    roster_hash: rosterHash,
    survivors: survivors.map((device) => device.device_id),
    wraps,
    memberships,
    confirmations,
    transition: {
      document_id: DOCUMENT,
      from_key_version: fromVersion,
      to_key_version: toVersion,
      rotation_id: rotationId,
      roster_hash_from: fromRosterHash,
      roster_hash_to: rosterHash,
      successor_key_commitment: macText(0xa4),
      mac_from: macText(0xa5),
      mac_to: macText(0xa6),
    },
  };
}

function cutoverOf(rotation) {
  return {
    rotation_id: rotation.rotation_id,
    roster_hash: rotation.roster_hash,
    survivors: rotation.survivors,
    wraps: rotation.wraps,
    memberships: rotation.memberships,
    confirmations: rotation.confirmations,
    transition: rotation.transition,
  };
}

async function revocationBody({
  revocationId = REVOCATION_ONE,
  target = deviceB,
  acknowledge = false,
  cutover = null,
  expectedVersion = null,
  expectedRotationId = null,
  expectedRosterHash = null,
} = {}) {
  const keyState = await liveKeyState();
  return {
    revocation_id: revocationId,
    device_id: target.device_id,
    expected_active_key_version: expectedVersion ?? keyState.active_key_version,
    expected_rotation_id:
      expectedRotationId === null ? keyState.rotation_id : expectedRotationId,
    expected_roster_hash: expectedRosterHash ?? blobText(keyState.roster_hash),
    ...(acknowledge ? { acknowledge_unrecoverable: true } : {}),
    ...(cutover === null ? {} : { cutover }),
  };
}

function keyStatePath(documentId = DOCUMENT) {
  return `/api/v1/sync/documents/${documentId}/key-state`;
}

function rotationPath(documentId = DOCUMENT) {
  return `/api/v1/sync/documents/${documentId}/rotations`;
}

function revocationPath(documentId = DOCUMENT) {
  return `/api/v1/sync/documents/${documentId}/revocations`;
}

async function call(
  account,
  {
    method = "POST",
    path,
    body,
    device,
    environment = sessionEnv(),
    now = NOW,
  },
) {
  return handleApiRequest(
    request(path, {
      method,
      body,
      cookie: account.cookie,
      ...(method === "POST" ? { csrf: account.csrf } : {}),
      ...(device === undefined ? {} : { device }),
    }),
    environment,
    { now: () => now },
  );
}

function rotate(account, device, body, { now = NOW, environment } = {}) {
  return call(account, {
    path: rotationPath(),
    body,
    device,
    now,
    environment,
  });
}

function revoke(account, device, body, { now = NOW, environment } = {}) {
  return call(account, {
    path: revocationPath(),
    body,
    device,
    now,
    environment,
  });
}

async function refreshRecentAuth(account, at = NOW) {
  await env.DB.prepare(
    "UPDATE sessions SET recent_auth_at = ?2 WHERE user_id = ?1",
  )
    .bind(account.userId, at)
    .run();
}

async function rows(sql, ...binds) {
  return (
    await env.DB.prepare(sql)
      .bind(...binds)
      .all()
  ).results;
}

// A byte-level state fingerprint for the atomicity assertions. ArrayBuffers are
// normalised so blob equality is compared, not an opaque object identity.
function normalize(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.every((item) => typeof item === "number")
      ? encodeBase64Url(Uint8Array.from(value))
      : value.map(normalize);
  }
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value))
    return blobText(value);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .toSorted()
        .map((key) => [key, normalize(value[key])]),
    );
  }
  return value;
}

async function stateFingerprint() {
  return normalize({
    keyState: await rows(
      "SELECT active_key_version, rotation_id, roster_hash, roster_revision, plaintext_cutoff_seq, plaintext_prefix_digest, write_paused, pending_cutover FROM document_key_state WHERE document_id = ?1",
      DOCUMENT,
    ),
    epochs: await rows(
      "SELECT key_version, closed_at, roster_hash, share_count FROM document_epochs WHERE document_id = ?1 ORDER BY key_version",
      DOCUMENT,
    ),
    devices: await rows(
      "SELECT device_id, state, revoked_at_key_version FROM devices ORDER BY device_id",
    ),
    wraps: await rows(
      "SELECT key_version, device_id, nonce, wrapped_key FROM device_key_envelopes WHERE document_id = ?1 ORDER BY key_version, device_id",
      DOCUMENT,
    ),
    memberships: await rows(
      "SELECT key_version, device_id, mac FROM device_memberships WHERE document_id = ?1 ORDER BY key_version, device_id",
      DOCUMENT,
    ),
    confirmations: await rows(
      "SELECT key_version, device_id, roster_hash, mac FROM key_confirmations WHERE document_id = ?1 ORDER BY key_version, device_id",
      DOCUMENT,
    ),
    transitions: await rows(
      "SELECT to_key_version, rotation_id, mac_from, mac_to FROM epoch_transitions WHERE document_id = ?1 ORDER BY to_key_version",
      DOCUMENT,
    ),
    ledger: await rows(
      "SELECT operation_kind, operation_id FROM e2ee_operation_ledger WHERE document_id = ?1 ORDER BY operation_kind, operation_id",
      DOCUMENT,
    ),
    pairings: await rows(
      "SELECT pairing_id, state FROM pairings WHERE document_id = ?1 ORDER BY pairing_id",
      DOCUMENT,
    ),
  });
}

function appendPath(documentId = DOCUMENT) {
  return `/api/v1/sync/documents/${documentId}/changes`;
}

function aesEnvelope(changeId, nonceFill, keyVersion = 1) {
  return {
    document_id: DOCUMENT,
    change_id: changeId,
    envelope_version: 1,
    payload_encoding: "base64",
    crypto_algorithm: "AES-256-GCM",
    key_version: keyVersion,
    nonce: base64Url(bytes(12, nonceFill)),
    aad: {
      api_version: 1,
      document_id: DOCUMENT,
      change_id: changeId,
      envelope_version: 1,
      key_version: keyVersion,
    },
    payload: "AAAAAAAAAAAAAAAAAAAAAAA=",
  };
}

function append(account, changeId, nonceFill, { keyVersion = 1 } = {}) {
  return handleApiRequest(
    request(appendPath(), {
      method: "POST",
      body: { changes: [aesEnvelope(changeId, nonceFill, keyVersion)] },
      cookie: account.cookie,
      csrf: account.csrf,
    }),
    sessionEnv(),
  );
}

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

describe("Phase 6 epoch rotation routes", () => {
  it("commits a valid rotation and returns the committed wire", async () => {
    const alice = await registerAccount({ idFill: 0x11 });
    const { trusted } = await seedEpochOne(alice);
    const body = await rotationBody({ rotationId: ROTATION_ONE });
    const response = await rotate(alice, trusted.credential, body);
    expect(response.status).toBe(200);
    const committed = await response.json();
    expect(committed).toMatchObject({
      status: "committed",
      key_state: {
        document_id: DOCUMENT,
        active_key_version: 2,
        rotation_id: ROTATION_ONE,
        write_paused: false,
        pending_cutover: false,
      },
      epoch: { key_version: 2, share_count: 1 },
    });
    expect(committed.wraps.map((wrap) => wrap.device_id)).toEqual([
      deviceA.device_id,
    ]);
    expect(committed.memberships.map((record) => record.device_id)).toEqual([
      deviceA.device_id,
    ]);
    expect(committed.transition.rotation_id).toBe(ROTATION_ONE);

    expect(
      (
        await rows(
          "SELECT key_version, closed_at FROM document_epochs WHERE document_id = ?1 ORDER BY key_version",
          DOCUMENT,
        )
      ).map((row) => [row.key_version, row.closed_at === null]),
    ).toEqual([
      [1, false],
      [2, true],
    ]);
    expect(
      (
        await rows(
          "SELECT operation_kind, operation_id FROM e2ee_operation_ledger WHERE document_id = ?1",
          DOCUMENT,
        )
      ).map((row) => [row.operation_kind, row.operation_id]),
    ).toEqual([["rotation", ROTATION_ONE]]);
  });

  it("returns the exact committed read-back and conflicts on a regenerated payload", async () => {
    const alice = await registerAccount({ idFill: 0x12 });
    const { trusted } = await seedEpochOne(alice);
    const body = await rotationBody({ rotationId: ROTATION_ONE });
    const first = await rotate(alice, trusted.credential, body);
    expect(first.status).toBe(200);
    const committed = await first.json();

    const retry = await rotate(
      alice,
      trusted.credential,
      structuredClone(body),
    );
    expect(retry.status).toBe(200);
    const repeated = await retry.json();
    expect(repeated.status).toBe("read_back");
    expect(repeated.key_state).toEqual(committed.key_state);
    expect(repeated.epoch).toEqual(committed.epoch);
    expect(repeated.transition).toEqual(committed.transition);

    // A regenerated wrap under the same rotation id is not the committed batch.
    const regenerated = structuredClone(body);
    regenerated.wraps[0].hkdf_salt = digestText(0xee);
    const conflict = await rotate(alice, trusted.credential, regenerated);
    expect(conflict.status).toBe(409);
    const conflictBody = await conflict.json();
    expect(conflictBody.error.code).toBe("rotation_conflict");
    expect(conflictBody.key_state).toEqual(committed.key_state);
    expect(
      (
        await rows(
          "SELECT key_version FROM document_epochs WHERE document_id = ?1",
          DOCUMENT,
        )
      ).length,
    ).toBe(2);
  });

  it("loses a concurrent rotation compare-and-set with rotation_conflict and the current key_state", async () => {
    const alice = await registerAccount({ idFill: 0x13 });
    const { trusted, rosterHash } = await seedEpochOne(alice);
    expect(
      (await rotate(alice, trusted.credential, await rotationBody())).status,
    ).toBe(200);

    // Prepared against epoch 1 and committed after the winner closed it.
    const stale = await rotationBody({
      rotationId: ROTATION_TWO,
      expectedVersion: 1,
      expectedRotationId: "",
      expectedRosterHash: rosterHash,
    });
    const loser = await rotate(alice, trusted.credential, stale, {
      now: NOW + 61_000,
    });
    expect(loser.status).toBe(409);
    const body = await loser.json();
    expect(body.error.code).toBe("rotation_conflict");
    expect(body.key_state).toMatchObject({
      active_key_version: 2,
      rotation_id: ROTATION_ONE,
    });
    expect(
      await queryFirst(
        "SELECT active_key_version FROM document_key_state WHERE document_id = ?1",
        DOCUMENT,
      ),
    ).toEqual({ active_key_version: 2 });
  });

  it("rejects a stale roster with roster_mismatch and leaves the state byte-identical", async () => {
    const alice = await registerAccount({ idFill: 0x14 });
    const { trusted } = await seedEpochOne(alice);
    const before = await stateFingerprint();
    const stale = await rotationBody({
      expectedRosterHash: digestText(0xdd),
    });
    const response = await rotate(alice, trusted.credential, stale);
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.error.code).toBe("roster_mismatch");
    expect(body.key_state).toMatchObject({
      active_key_version: 1,
      rotation_id: "",
    });
    expect(await stateFingerprint()).toEqual(before);

    // Malformed and partial bodies are rejected before any write.
    const malformed = await rotate(alice, trusted.credential, {
      ...(await rotationBody()),
      unexpected: true,
    });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({
      error: { code: "malformed_request" },
    });
    const partial = structuredClone(await rotationBody());
    delete partial.wraps;
    const partialResponse = await rotate(alice, trusted.credential, partial);
    expect(partialResponse.status).toBe(400);
    expect(await stateFingerprint()).toEqual(before);
  });

  it("enforces the repository rotation rate limit through the route", async () => {
    const alice = await registerAccount({ idFill: 0x16 });
    const { trusted } = await seedEpochOne(alice);
    const ids = [
      ROTATION_ONE,
      b64url(bytes(16, 0x53)),
      b64url(bytes(16, 0x54)),
      b64url(bytes(16, 0x55)),
      b64url(bytes(16, 0x56)),
    ];
    await rotateThrough(alice, trusted.credential, ids);
    const limited = await rotate(
      alice,
      trusted.credential,
      await rotationBody({ rotationId: b64url(bytes(16, 0x57)) }),
      { now: NOW + 5 * 61_000 },
    );
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toMatch(/^[0-9]+$/u);
    expect(await limited.json()).toEqual({
      error: { code: "rate_limited" },
    });
    expect(
      (
        await rows(
          "SELECT key_version FROM document_epochs WHERE document_id = ?1",
          DOCUMENT,
        )
      ).length,
    ).toBe(6);
  });

  it("requires the exact contract authentication for rotation and revocation", async () => {
    const alice = await registerAccount({ idFill: 0x15 });
    const { trusted } = await seedEpochOne(alice);
    await addSecondMember(alice);
    const before = await stateFingerprint();

    const missingCsrf = await handleApiRequest(
      request(rotationPath(), {
        method: "POST",
        body: await rotationBody(),
        cookie: alice.cookie,
        device: trusted.credential,
      }),
      sessionEnv(),
    );
    expect(missingCsrf.status).toBe(403);
    expect(await missingCsrf.json()).toEqual({
      error: { code: "csrf_forbidden" },
    });

    const wrongMedia = await handleApiRequest(
      new Request(`${ORIGIN}${rotationPath()}`, {
        method: "POST",
        headers: {
          Origin: ORIGIN,
          Cookie: alice.cookie,
          "X-CSRF-Token": alice.csrf,
          "X-Tanikun-Device": trusted.credential,
          "Content-Type": "text/plain",
        },
        body: "{}",
      }),
      sessionEnv(),
    );
    expect(wrongMedia.status).toBe(415);

    const missingDevice = await rotate(alice, undefined, await rotationBody());
    expect(missingDevice.status).toBe(403);
    expect(await missingDevice.json()).toEqual({
      error: { code: "device_session_invalid" },
    });

    // Rotation deliberately carries no recent-auth requirement.
    await env.DB.prepare(
      "UPDATE sessions SET recent_auth_at = NULL WHERE user_id = ?1",
    )
      .bind(alice.userId)
      .run();
    const rotated = await rotate(
      alice,
      trusted.credential,
      await rotationBody({ survivors: [deviceA, deviceB] }),
    );
    expect(rotated.status).toBe(200);

    // A revocation does require recent auth.
    const noRecent = await revoke(
      alice,
      trusted.credential,
      await revocationBody({ target: deviceB }),
    );
    expect(noRecent.status).toBe(403);
    expect(await noRecent.json()).toEqual({
      error: { code: "recent_auth_required" },
    });
    await refreshRecentAuth(alice);
    expect(await stateFingerprint()).not.toEqual(before);
  });
});

describe("Phase 6 device revocation routes", () => {
  it("commits a revocation and cutover atomically", async () => {
    const alice = await registerAccount({ idFill: 0x21 });
    const { trusted } = await seedEpochOne(alice);
    await addSecondMember(alice);
    await refreshRecentAuth(alice);

    const rotation = await rotationBody({
      rotationId: ROTATION_TWO,
      survivors: [deviceA],
      caller: deviceA,
    });

    // A cutover that keeps the target in the survivor set is a roster conflict
    // and writes nothing.
    const before = await stateFingerprint();
    const includingTarget = await rotationBody({
      rotationId: ROTATION_TWO,
      survivors: [deviceA, deviceB],
      caller: deviceA,
    });
    const refused = await revoke(
      alice,
      trusted.credential,
      await revocationBody({
        revocationId: REVOCATION_ONE,
        target: deviceB,
        cutover: cutoverOf(includingTarget),
      }),
    );
    expect(refused.status).toBe(409);
    expect((await refused.json()).error.code).toBe("roster_mismatch");
    expect(await stateFingerprint()).toEqual(before);

    const body = await revocationBody({
      revocationId: REVOCATION_ONE,
      target: deviceB,
      cutover: cutoverOf(rotation),
    });
    const response = await revoke(alice, trusted.credential, body);
    expect(response.status).toBe(200);
    const committed = await response.json();
    expect(committed).toMatchObject({
      status: "revoked",
      device: {
        device_id: deviceB.device_id,
        state: "revoked",
        revoked_at_key_version: 1,
      },
      key_state: {
        active_key_version: 2,
        rotation_id: ROTATION_TWO,
        write_paused: false,
        pending_cutover: false,
      },
      epoch: { key_version: 2, share_count: 1 },
      cutover: {
        rotation_id: ROTATION_TWO,
      },
    });
    expect(committed.cutover.wraps.map((wrap) => wrap.device_id)).toEqual([
      deviceA.device_id,
    ]);
    expect(
      await queryFirst(
        "SELECT state FROM devices WHERE device_id = ?1",
        deviceB.device_id,
      ),
    ).toEqual({ state: "revoked" });
    expect(
      (
        await rows(
          "SELECT operation_kind FROM e2ee_operation_ledger WHERE document_id = ?1 ORDER BY operation_kind",
          DOCUMENT,
        )
      ).map((row) => row.operation_kind),
    ).toEqual(["revocation", "rotation"]);

    // The revoked device receives no new-epoch wrap.
    expect(
      (
        await rows(
          "SELECT device_id FROM device_key_envelopes WHERE document_id = ?1 AND key_version = 2",
          DOCUMENT,
        )
      ).map((row) => row.device_id),
    ).toEqual([deviceA.device_id]);

    // The retired epoch cannot accept a new change after the cutover.
    const superseded = await append(alice, "1".repeat(64), 0x11);
    expect(superseded.status).toBe(409);
    expect((await superseded.json()).error.code).toBe("epoch_superseded");
  });

  it("commits the intentional pause-only revocation and blocks appends under the old epoch", async () => {
    const alice = await registerAccount({ idFill: 0x22 });
    const { trusted } = await seedEpochOne(alice);
    await addSecondMember(alice);
    await refreshRecentAuth(alice);

    const body = await revocationBody({ target: deviceB });
    const response = await revoke(alice, trusted.credential, body);
    expect(response.status).toBe(200);
    const committed = await response.json();
    expect(committed).toMatchObject({
      status: "revoked",
      device: { device_id: deviceB.device_id, state: "revoked" },
      key_state: {
        active_key_version: 1,
        rotation_id: "",
        write_paused: true,
        pending_cutover: true,
      },
      cutover: null,
    });
    expect(committed.epoch).toBeUndefined();
    // Revocation without cutover leaves the epoch roster and its records intact.
    expect(
      (
        await rows(
          "SELECT device_id FROM device_memberships WHERE document_id = ?1 AND key_version = 1 ORDER BY device_id",
          DOCUMENT,
        )
      ).map((row) => row.device_id),
    ).toEqual([deviceA.device_id, deviceB.device_id].toSorted());
    expect(
      (
        await rows(
          "SELECT key_version FROM document_epochs WHERE document_id = ?1",
          DOCUMENT,
        )
      ).map((row) => row.key_version),
    ).toEqual([1]);

    const paused = await append(alice, "2".repeat(64), 0x12);
    expect(paused.status).toBe(409);
    expect(await paused.json()).toEqual({
      error: { code: "write_paused" },
    });
    expect(
      (
        await rows("SELECT seq FROM changes WHERE document_id = ?1", DOCUMENT)
      ).map((row) => row.seq),
    ).toEqual([1, 2, 3]);

    // Only a rotation clears the pause. The reduced roster comes from current
    // device state, not from the frozen epoch roster.
    const cleared = await rotate(
      alice,
      trusted.credential,
      await rotationBody({
        rotationId: ROTATION_TWO,
        survivors: [deviceA],
      }),
      { now: NOW + 61_000 },
    );
    expect(cleared.status).toBe(200);
    expect(await (await cleared.json()).key_state).toMatchObject({
      active_key_version: 2,
      write_paused: false,
      pending_cutover: false,
    });
  });

  it("rejects a last-device revocation without the explicit acknowledgement and keeps all key material", async () => {
    const alice = await registerAccount({ idFill: 0x23 });
    const { trusted } = await seedEpochOne(alice);
    await refreshRecentAuth(alice);
    const before = await stateFingerprint();

    const refused = await revoke(
      alice,
      trusted.credential,
      await revocationBody({ target: deviceA }),
    );
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
      error: { code: "last_device_revocation" },
    });
    expect(await stateFingerprint()).toEqual(before);

    const acknowledged = await revoke(
      alice,
      trusted.credential,
      await revocationBody({ target: deviceA, acknowledge: true }),
    );
    expect(acknowledged.status).toBe(200);
    const committed = await acknowledged.json();
    expect(committed.key_state).toMatchObject({
      active_key_version: 1,
      write_paused: true,
      pending_cutover: true,
    });
    // A last-device revocation never deletes key state, epochs, or envelopes.
    expect(
      (
        await rows(
          "SELECT key_version FROM document_epochs WHERE document_id = ?1",
          DOCUMENT,
        )
      ).length,
    ).toBe(1);
    expect(
      (
        await rows(
          "SELECT device_id FROM device_key_envelopes WHERE document_id = ?1",
          DOCUMENT,
        )
      ).length,
    ).toBe(1);
  });

  it("returns the committed revocation read-back and rejects a regenerated revocation", async () => {
    const alice = await registerAccount({ idFill: 0x24 });
    const { trusted } = await seedEpochOne(alice);
    await addSecondMember(alice);
    await refreshRecentAuth(alice);
    const body = await revocationBody({ target: deviceB });
    const first = await revoke(alice, trusted.credential, body);
    expect(first.status).toBe(200);
    const committed = await first.json();
    const before = await stateFingerprint();

    const retry = await revoke(
      alice,
      trusted.credential,
      structuredClone(body),
    );
    expect(retry.status).toBe(200);
    const repeated = await retry.json();
    expect(repeated.status).toBe("read_back");
    expect(repeated.key_state).toEqual(committed.key_state);
    expect(repeated.device).toEqual(committed.device);
    expect(await stateFingerprint()).toEqual(before);

    // The same revocation id with a different body is not a read-back.
    const regenerated = {
      ...structuredClone(body),
      acknowledge_unrecoverable: true,
    };
    const conflict = await revoke(alice, trusted.credential, regenerated);
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).error.code).toBe("rotation_conflict");
    expect(await stateFingerprint()).toEqual(before);
  });

  it("denies revoked and pending callers with no side effects", async () => {
    const alice = await registerAccount({ idFill: 0x25 });
    const { trusted } = await seedEpochOne(alice);
    const { peer } = await addSecondMember(alice);
    await refreshRecentAuth(alice);
    expect(
      (
        await revoke(
          alice,
          trusted.credential,
          await revocationBody({ target: deviceB }),
        )
      ).status,
    ).toBe(200);

    // A revoked device is denied rotation, pairing creation, registration with
    // a different key, and a new append under the still-open epoch.
    const revokedBefore = await stateFingerprint();
    const revokedRotation = await rotate(
      alice,
      peer.credential,
      await rotationBody(),
    );
    expect(revokedRotation.status).toBe(403);
    expect(await revokedRotation.json()).toEqual({
      error: { code: "device_revoked" },
    });
    const revokedPairing = await call(alice, {
      path: `/api/v1/sync/documents/${DOCUMENT}/pairings`,
      device: peer.credential,
    });
    expect(revokedPairing.status).toBe(403);
    expect(await revokedPairing.json()).toEqual({
      error: { code: "device_revoked" },
    });
    const differentKey = await call(alice, {
      path: `/api/v1/sync/documents/${DOCUMENT}/devices`,
      device: peer.credential,
      body: {
        device_id: deviceB.device_id,
        public_key: deviceC.public_key,
        recovery_public_key: deviceC.public_key,
      },
    });
    expect(differentKey.status).toBe(409);
    expect((await differentKey.json()).error.code).toBe("device_key_conflict");
    const pausedAppend = await append(alice, "3".repeat(64), 0x13);
    expect(pausedAppend.status).toBe(409);
    expect((await pausedAppend.json()).error.code).toBe("write_paused");
    expect(await stateFingerprint()).toEqual(revokedBefore);

    // A pending device is denied active-device rotation, approval, and device
    // management before any write.
    const pending = await seedDevice(alice, deviceC, 0x31);
    const pendingBefore = await stateFingerprint();
    const pendingRotation = await rotate(
      alice,
      pending.credential,
      await rotationBody(),
    );
    expect(pendingRotation.status).toBe(409);
    expect(await pendingRotation.json()).toEqual({
      error: { code: "device_pending" },
    });
    const pendingApproval = await call(alice, {
      path: `/api/v1/sync/documents/${DOCUMENT}/pairings/${e2eeFixture.identifiers.pairing_id}/reject`,
      device: pending.credential,
      body: {
        expected_round: 1,
        reject_id: "reject-one",
      },
    });
    expect(pendingApproval.status).toBe(409);
    expect(await pendingApproval.json()).toEqual({
      error: { code: "device_pending" },
    });
    const pendingRenew = await call(alice, {
      path: `/api/v1/sync/documents/${DOCUMENT}/devices/${deviceC.device_id}/renew/options`,
      device: pending.credential,
    });
    expect(pendingRenew.status).toBe(409);
    expect(await pendingRenew.json()).toEqual({
      error: { code: "device_pending" },
    });
    expect(await stateFingerprint()).toEqual(pendingBefore);
  });

  it("closes both routes with an indistinguishable 404 when the Phase 6 gate is off", async () => {
    const alice = await registerAccount({ idFill: 0x26 });
    const { trusted } = await seedEpochOne(alice);
    const closed = sessionEnv({ PHASE6_DEVICE_GATE: undefined });
    const unknown = await handleApiRequest(
      request(`/api/v1/sync/documents/${DOCUMENT}/unknown-route`, {
        method: "POST",
        cookie: alice.cookie,
        csrf: alice.csrf,
      }),
      closed,
    );
    const unknownBody = await unknown.json();

    for (const path of [rotationPath(), revocationPath()]) {
      const response = await handleApiRequest(
        request(path, {
          method: "POST",
          body: await rotationBody(),
          cookie: alice.cookie,
          csrf: alice.csrf,
          device: trusted.credential,
        }),
        closed,
      );
      expect(response.status).toBe(unknown.status);
      expect(await response.json()).toEqual(unknownBody);
    }
    expect(
      (
        await rows(
          "SELECT key_version FROM document_epochs WHERE document_id = ?1",
          DOCUMENT,
        )
      ).length,
    ).toBe(1);
  });
});

async function readKeyStatePage(account, device, query, at = NOW) {
  return call(account, {
    method: "GET",
    path: `${keyStatePath()}${query === undefined ? "" : `?${query}`}`,
    device,
    now: at,
  });
}

async function rotateThrough(account, device, versions, startAt = NOW) {
  let now = startAt;
  for (const rotationId of versions) {
    const response = await rotate(
      account,
      device,
      await rotationBody({ rotationId }),
      { now },
    );
    expect(response.status).toBe(200);
    now += 61_000;
  }
}

describe("Phase 6 key-state paging", () => {
  it("pages epochs without dropping the caller wraps or transitions", async () => {
    const alice = await registerAccount({ idFill: 0x31 });
    const { trusted } = await seedEpochOne(alice);
    await rotateThrough(alice, trusted.credential, [
      ROTATION_ONE,
      ROTATION_TWO,
    ]);

    // No-query behavior still returns the complete key state in one response.
    const full = await readKeyStatePage(alice, trusted.credential, undefined);
    expect(full.status).toBe(200);
    const fullBody = await full.json();
    expect(fullBody.epochs.map((epoch) => epoch.key_version)).toEqual([
      1, 2, 3,
    ]);
    expect(fullBody.wraps.map((wrap) => wrap.key_version)).toEqual([1, 2, 3]);
    expect(
      fullBody.transitions.map((transition) => transition.to_key_version),
    ).toEqual([2, 3]);
    expect(fullBody.page).toMatchObject({
      has_more: false,
      next: null,
      after_key_version: 3,
      limit: 16,
    });

    // A one-epoch page keeps each epoch's records and its own wrap together, and
    // the next cursor collects the complete chain.
    const epochs = [];
    const wraps = [];
    const transitions = [];
    const memberships = [];
    const confirmations = [];
    let query = "after_key_version=0&limit=1";
    let pages = 0;
    while (query !== null) {
      const response = await readKeyStatePage(alice, trusted.credential, query);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.epochs.length).toBeLessThanOrEqual(1);
      epochs.push(...body.epochs);
      wraps.push(...body.wraps);
      transitions.push(...body.transitions);
      memberships.push(...body.memberships);
      confirmations.push(...body.confirmations);
      query = body.page.next;
      pages += 1;
      expect(pages).toBeLessThan(10);
    }
    expect(pages).toBe(3);
    expect(epochs.map((epoch) => epoch.key_version)).toEqual([1, 2, 3]);
    expect(wraps.map((wrap) => wrap.key_version)).toEqual([1, 2, 3]);
    expect(transitions.map((entry) => entry.to_key_version)).toEqual([2, 3]);
    expect(memberships.map((record) => record.key_version)).toEqual([1, 2, 3]);
    expect(confirmations.map((record) => record.key_version)).toEqual([
      1, 2, 3,
    ]);
    // Every returned record belongs to the page's own epoch range.
    expect(new Set(wraps.map((wrap) => wrap.device_id)).size).toBe(1);

    // A continuation cursor is refused without its snapshot token.
    const unverified = await readKeyStatePage(
      alice,
      trusted.credential,
      "after_key_version=1",
    );
    expect(unverified.status).toBe(400);
  });

  it("aborts paging cleanly when a rotation lands between pages", async () => {
    const alice = await registerAccount({ idFill: 0x32 });
    const { trusted } = await seedEpochOne(alice);
    await rotateThrough(alice, trusted.credential, [ROTATION_ONE]);

    const first = await readKeyStatePage(
      alice,
      trusted.credential,
      "after_key_version=0&limit=1",
    );
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(firstBody.epochs.map((epoch) => epoch.key_version)).toEqual([1]);
    expect(firstBody.page.next).toEqual(expect.any(String));

    // The chain moves before the client asks for page two.
    await rotateThrough(
      alice,
      trusted.credential,
      [ROTATION_TWO],
      NOW + 61_000,
    );

    const stale = await readKeyStatePage(
      alice,
      trusted.credential,
      firstBody.page.next,
    );
    expect(stale.status).toBe(409);
    const staleBody = await stale.json();
    expect(staleBody.error.code).toBe("key_state_conflict");
    expect(staleBody.key_state).toMatchObject({
      active_key_version: 3,
      rotation_id: ROTATION_TWO,
    });
    // The abort never mixes pages: it carries no partially assembled chain.
    expect(staleBody.epochs).toBeUndefined();
    expect(staleBody.transitions).toBeUndefined();

    // A forged snapshot is a conflict too, never a torn page.
    const forged = await readKeyStatePage(
      alice,
      trusted.credential,
      "after_key_version=1&limit=1&snapshot=v1.1..AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA.0.0",
    );
    expect(forged.status).toBe(409);
    expect((await forged.json()).error.code).toBe("key_state_conflict");

    // Reloading from the start produces the complete, consistent chain.
    const reload = await readKeyStatePage(
      alice,
      trusted.credential,
      "after_key_version=0&limit=16",
    );
    expect(reload.status).toBe(200);
    const reloadBody = await reload.json();
    expect(reloadBody.epochs.map((epoch) => epoch.key_version)).toEqual([
      1, 2, 3,
    ]);
    expect(reloadBody.transitions.map((entry) => entry.to_key_version)).toEqual(
      [2, 3],
    );
  });
});

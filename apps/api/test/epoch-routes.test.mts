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
import { createE2eeTransactionRepository } from "../repositories/e2ee-transactions.mjs";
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

function textBytes(text) {
  return Uint8Array.from(Buffer.from(text, "base64url"));
}

// A shape-valid epoch-1 grant manifest. The Worker validates the manifest's
// canonical encoding only; the grant MAC and the client key proof stay
// client-side, so a revoked caller reaches the pairing state check.
async function validGrantBody(pairingId) {
  const baseRosterHash = digestText(0x91);
  const prefixDigest = digestText(0x92);
  const baseMembership = membershipFor(deviceA, {
    role: "self",
    approver_device_id: "",
    pairing_id: "",
    mac: macText(0x93),
  });
  const baseConfirmation = confirmationFor(deviceA, {
    rosterHash: baseRosterHash,
    cutoff: 0,
    prefixDigest,
    context: "self",
    mac: macText(0x94),
  });
  const newMembership = membershipFor(deviceB, {
    role: "enrolled",
    approver_device_id: deviceA.device_id,
    pairing_id: pairingId,
    mac: macText(0x95),
  });
  const memberships = [baseMembership, newMembership].toSorted((left, right) =>
    left.device_id < right.device_id ? -1 : 1,
  );
  const proposedRosterHash = await rosterHashOf(1, memberships);
  const confirmations = memberships.map((record, index) =>
    confirmationFor(record, {
      rosterHash: proposedRosterHash,
      cutoff: 0,
      prefixDigest,
      context: "enrollment",
      mac: macText(0xa0 + index),
    }),
  );
  return {
    grant_id: b64url(bytes(16, 0xa6)),
    grant: {
      manifest: {
        document_id: DOCUMENT,
        pairing_id: pairingId,
        round: 1,
        base_key_version: 1,
        base_rotation_id: "",
        base_roster_hash: baseRosterHash,
        proposed_roster_hash: proposedRosterHash,
        new_device_id: deviceB.device_id,
        new_public_key: deviceB.public_key,
        trusted_device_id: deviceA.device_id,
        trusted_public_key: deviceA.public_key,
        sas_transcript_binding: digestText(0xa2),
        wraps: [
          {
            key_version: 1,
            ephemeral_public_key: e2eeFixture.identifiers.ephemeral_enrollment,
            hkdf_salt: digestText(0xa3),
            nonce: b64url(bytes(12, 0xa4)),
            wrapped_key: b64url(bytes(48, 0xa5)),
          },
        ],
        memberships,
        confirmations,
        base_memberships: [baseMembership],
        base_confirmations: [baseConfirmation],
        base_transition: [],
      },
      mac: macText(0xa7),
    },
  };
}

async function seedActiveDevice(account, device, fill) {
  const seeded = await seedDevice(account, device, fill);
  const repository = createDeviceRepository(env.DB, { now: () => NOW });
  await repository.markDeviceActive(account.userId, device.device_id, {
    activatedAt: NOW,
  });
  return seeded;
}

// Revokes the caller from inside the first revocation transaction batch, after
// every route and repository pre-check has already read it as active.
function revokeCallerBeforeTransaction(deviceId) {
  let armed = false;
  let fired = false;
  return {
    prepare(sql) {
      if (!fired && sql.includes("INSERT INTO e2ee_operation_ledger"))
        armed = true;
      return env.DB.prepare(sql);
    },
    async batch(statements) {
      if (armed && !fired) {
        fired = true;
        await env.DB.prepare(
          "UPDATE devices SET state = 'revoked', revoked_at = ?2, revoked_at_key_version = 1 WHERE device_id = ?1",
        )
          .bind(deviceId, NOW)
          .run();
      }
      return env.DB.batch(statements);
    },
  };
}

// Revokes the caller when the repository first reads it, which is after route
// admission and the route's own active-state check.
function revokeCallerOnDeviceRead(deviceId) {
  let fired = false;
  const sqlMatch = "FROM devices WHERE device_id = ?1 AND owner_id = ?2";
  return {
    prepare(sql) {
      const statement = env.DB.prepare(sql);
      if (!sql.includes(sqlMatch)) return statement;
      return {
        bind(...args) {
          const bound = statement.bind(...args);
          return {
            first: async () => {
              if (!fired) {
                fired = true;
                await env.DB.prepare(
                  "UPDATE devices SET state = 'revoked', revoked_at = ?2, revoked_at_key_version = 1 WHERE device_id = ?1",
                )
                  .bind(deviceId, NOW)
                  .run();
              }
              return bound.first();
            },
            run: () => bound.run(),
            all: () => bound.all(),
          };
        },
        first: () => statement.first(),
        run: () => statement.run(),
      };
    },
    async batch(statements) {
      return env.DB.batch(statements);
    },
  };
}

// Commits a rotation when the page assembles its transition query, which is
// after the route's first snapshot read and before its second one.
function rotateOnTransitionRead(account, rotation) {
  let fired = false;
  const fire = async () => {
    if (fired) return;
    fired = true;
    const repository = createE2eeTransactionRepository(env.DB, {
      now: () => NOW,
      rateLimit: async () => {},
    });
    await repository.rotateDocumentEpoch({
      ownerId: account.userId,
      documentId: DOCUMENT,
      deviceId: deviceA.device_id,
      expectedActiveKeyVersion: rotation.expected_active_key_version,
      expectedRotationId: rotation.expected_rotation_id,
      expectedRosterHash: textBytes(rotation.expected_roster_hash),
      rotationId: rotation.rotation_id,
      rosterHash: textBytes(rotation.roster_hash),
      survivors: rotation.survivors,
      wraps: rotation.wraps,
      memberships: rotation.memberships,
      confirmations: rotation.confirmations,
      transition: rotation.transition,
    });
  };
  return {
    prepare(sql) {
      const statement = env.DB.prepare(sql);
      if (!sql.includes("FROM epoch_transitions")) return statement;
      return {
        bind(...args) {
          const bound = statement.bind(...args);
          return {
            first: () => bound.first(),
            run: () => bound.run(),
            all: async () => {
              await fire();
              return bound.all();
            },
          };
        },
        first: () => statement.first(),
        run: () => statement.run(),
      };
    },
    async batch(statements) {
      return env.DB.batch(statements);
    },
  };
}

// Read-only fixture for paging and response-size bounds. Epoch 1 already exists
// from initialization; every later epoch gets its transition, the caller's wrap,
// and a full per-epoch membership and confirmation set. The rows are inserted
// directly because the contract caps an epoch roster at 10 devices and creating
// them through enrollment would need 16 rotations.
async function seedRetainedEpochs(count, { devices = 1 } = {}) {
  const keyState = await liveKeyState();
  const rosterHashBytes = textBytes(blobText(keyState.roster_hash)).slice();
  const prefixDigest = textBytes(blobText(keyState.plaintext_prefix_digest));
  const generated = Array.from({ length: devices }, (_, index) =>
    b64url(bytes(32, 0x40 + index)),
  );
  const owner = (
    await queryFirst("SELECT owner_id FROM documents WHERE id = ?1", DOCUMENT)
  ).owner_id;
  const statements = [
    env.DB.prepare(
      "UPDATE document_epochs SET closed_at = ?2 WHERE document_id = ?1 AND key_version = 1",
    ).bind(DOCUMENT, NOW + 1),
  ];
  // Memberships and confirmations reference devices, so the full-roster rows
  // need device rows first. They are revoked so they do not consume the account
  // device cap and the read path does not filter on device state.
  for (const [index, deviceId] of generated.entries()) {
    statements.push(
      env.DB.prepare(
        "INSERT INTO devices (device_id, owner_id, key_algorithm, public_key_crv, public_key_x, public_key_y, recovery_public_key_crv, recovery_public_key_x, recovery_public_key_y, state, credential_digest, credential_expires_at, registration_recovery_digest, credential_revision, recovery_key_revision, created_at, activated_at, revoked_at, revoked_at_key_version) VALUES (?1, ?2, 'ECDH-P-256', 'P-256', ?3, ?4, 'P-256', ?3, ?4, 'revoked', ?5, ?6, ?5, 0, 0, ?7, ?7, ?7, 1)",
      ).bind(
        deviceId,
        owner,
        deviceA.public_key.x,
        deviceA.public_key.y,
        bytes(32, 0xf0 + index),
        NOW + 1,
        NOW,
      ),
    );
  }
  let lastRotationId = "";
  for (let version = 2; version <= count; version += 1) {
    const rotationId = b64url(bytes(16, 0x10 + version));
    lastRotationId = rotationId;
    statements.push(
      env.DB.prepare(
        "INSERT INTO document_epochs (document_id, key_version, created_at, closed_at, change_count, roster_hash, share_count) VALUES (?1, ?2, ?3, ?4, 0, ?5, ?6)",
      ).bind(
        DOCUMENT,
        version,
        NOW + version,
        version === count ? null : NOW + version + 1,
        rosterHashBytes,
        devices,
      ),
      env.DB.prepare(
        "INSERT INTO epoch_transitions (document_id, from_key_version, to_key_version, rotation_id, roster_hash_from, roster_hash_to, successor_key_commitment, mac_from, mac_to, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?6, ?6, ?6, ?7)",
      ).bind(
        DOCUMENT,
        version - 1,
        version,
        rotationId,
        rosterHashBytes,
        textBytes(digestText(0xb0 + version)),
        NOW + version,
      ),
      env.DB.prepare(
        "INSERT INTO device_key_envelopes (document_id, key_version, device_id, wrap_algorithm, suite, context, sender_device_id, sender_public_key_crv, sender_public_key_x, sender_public_key_y, recipient_device_id, recipient_public_key_crv, recipient_public_key_x, recipient_public_key_y, ephemeral_public_key_crv, ephemeral_public_key_x, ephemeral_public_key_y, hkdf_salt, nonce, wrapped_key, pairing_id, sas_transcript_binding, created_at) VALUES (?1, ?2, ?3, 'AES-256-GCM', 'P-256/HKDF-SHA-256/AES-256-GCM', 'rotation', ?3, 'P-256', ?4, ?5, ?3, 'P-256', ?4, ?5, 'P-256', ?4, ?5, ?6, ?7, ?8, '', NULL, ?9)",
      ).bind(
        DOCUMENT,
        version,
        deviceA.device_id,
        deviceA.public_key.x,
        deviceA.public_key.y,
        textBytes(digestText(0xc0 + version)),
        bytes(12, 0xc1 + version),
        bytes(48, 0xc2 + version),
        NOW + version,
      ),
    );
    for (const [index, deviceId] of generated.entries()) {
      statements.push(
        env.DB.prepare(
          "INSERT INTO device_memberships (document_id, key_version, device_id, public_key_crv, public_key_x, public_key_y, role, approver_device_id, pairing_id, mac, created_at) VALUES (?1, ?2, ?3, 'P-256', ?4, ?5, 'rotation', ?6, '', ?7, ?8)",
        ).bind(
          DOCUMENT,
          version,
          deviceId,
          deviceA.public_key.x,
          deviceA.public_key.y,
          deviceA.device_id,
          textBytes(digestText(0xd0 + index)),
          NOW + version,
        ),
        env.DB.prepare(
          "INSERT INTO key_confirmations (document_id, key_version, device_id, public_key_crv, public_key_x, public_key_y, context, roster_hash, plaintext_cutoff_seq, plaintext_prefix_digest, mac, created_at) VALUES (?1, ?2, ?3, 'P-256', ?4, ?5, 'rotation', ?6, ?7, ?8, ?9, ?10)",
        ).bind(
          DOCUMENT,
          version,
          deviceId,
          deviceA.public_key.x,
          deviceA.public_key.y,
          rosterHashBytes,
          keyState.plaintext_cutoff_seq,
          prefixDigest,
          textBytes(digestText(0xe0 + index)),
          NOW + version,
        ),
      );
    }
  }
  await env.DB.batch(statements);
  await env.DB.prepare(
    "UPDATE document_key_state SET active_key_version = ?2, rotation_id = ?3 WHERE document_id = ?1",
  )
    .bind(DOCUMENT, count, lastRotationId)
    .run();
  return { lastRotationId };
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

  it("rejects a second paused-only revocation with write_paused", async () => {
    const alice = await registerAccount({ idFill: 0x27 });
    const { trusted } = await seedEpochOne(alice);
    await addSecondMember(alice);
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
    const before = await stateFingerprint();

    // The paused document has one active member left. With the explicit
    // acknowledgement the last-device guard passes and the pause guard refuses
    // the second revocation instead of letting it ride the existing pause.
    const second = await revoke(
      alice,
      trusted.credential,
      await revocationBody({
        revocationId: b64url(bytes(16, 0x62)),
        target: deviceA,
        acknowledge: true,
      }),
    );
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({
      error: { code: "write_paused" },
    });
    expect(await stateFingerprint()).toEqual(before);
  });

  it("denies a paused-only revocation whose caller is revoked before the commit", async () => {
    const alice = await registerAccount({ idFill: 0x28 });
    const { trusted } = await seedEpochOne(alice);
    await addSecondMember(alice);
    await refreshRecentAuth(alice);
    const before = await stateFingerprint();

    // The route and repository both read the caller as active; the injected
    // revoke lands inside the transaction batch, so only the atomic guard can
    // stop the commit.
    const response = await call(alice, {
      path: revocationPath(),
      body: await revocationBody({ target: deviceB }),
      device: trusted.credential,
      environment: sessionEnv({
        DB: revokeCallerBeforeTransaction(deviceA.device_id),
      }),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: { code: "device_revoked" },
    });

    const after = await stateFingerprint();
    const { devices: beforeDevices, ...beforeRest } = before;
    const { devices: afterDevices, ...afterRest } = after;
    expect(beforeDevices).not.toEqual(afterDevices);
    expect(afterRest).toEqual(beforeRest);
    expect(
      await queryFirst(
        "SELECT state FROM devices WHERE device_id = ?1",
        deviceB.device_id,
      ),
    ).toEqual({ state: "active" });
  });

  it("rejects a paused-only revocation from an active caller outside the epoch roster", async () => {
    const alice = await registerAccount({ idFill: 0x29 });
    await seedEpochOne(alice);
    await addSecondMember(alice);
    const outsider = await seedActiveDevice(alice, deviceC, 0x41);
    await refreshRecentAuth(alice);
    const before = await stateFingerprint();

    const response = await revoke(
      alice,
      outsider.credential,
      await revocationBody({ target: deviceB }),
    );
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.error.code).toBe("roster_mismatch");
    expect(body.key_state).toBeDefined();
    expect(await stateFingerprint()).toEqual(before);
  });

  it("reports the caller authority before the target's state", async () => {
    const alice = await registerAccount({ idFill: 0x2c });
    const { trusted } = await seedEpochOne(alice);
    await addSecondMember(alice);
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
    const before = await stateFingerprint();

    // A new request targets the already revoked deviceB, but the caller is
    // revoked after admission: the caller code wins over the target state.
    const response = await call(alice, {
      path: revocationPath(),
      body: await revocationBody({
        revocationId: b64url(bytes(16, 0x63)),
        target: deviceB,
      }),
      device: trusted.credential,
      environment: sessionEnv({
        DB: revokeCallerOnDeviceRead(deviceA.device_id),
      }),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: { code: "device_revoked" },
    });

    // The injected caller revoke is the only change this request can cause.
    const after = await stateFingerprint();
    const { devices: beforeDevices, ...beforeRest } = before;
    const { devices: afterDevices, ...afterRest } = after;
    expect(afterDevices).toHaveLength(beforeDevices.length);
    expect(afterRest).toEqual(beforeRest);
    expect(
      await queryFirst(
        "SELECT state FROM devices WHERE device_id = ?1",
        deviceA.device_id,
      ),
    ).toEqual({ state: "revoked" });
  });

  it("reports a removed caller before a pending target's state", async () => {
    const alice = await registerAccount({ idFill: 0x2d });
    await seedEpochOne(alice);
    await addSecondMember(alice);
    const outsider = await seedActiveDevice(alice, deviceC, 0x71);
    const pendingTargetId = b64url(bytes(32, 0x72));
    await createDevice({
      owner: alice.userId,
      device: { device_id: pendingTargetId, public_key: deviceB.public_key },
      now: NOW,
      credentialDigest: bytes(32, 0xf5),
    });
    await refreshRecentAuth(alice);
    const before = await stateFingerprint();

    // The target is pending, which used to answer device_pending; the active
    // caller is not in the epoch, so the caller roster conflict wins.
    const response = await revoke(
      alice,
      outsider.credential,
      await revocationBody({ target: { device_id: pendingTargetId } }),
    );
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.error.code).toBe("roster_mismatch");
    expect(body.key_state).toBeDefined();
    expect(await stateFingerprint()).toEqual(before);
  });

  it("denies a revoked caller's pairing approval", async () => {
    const alice = await registerAccount({ idFill: 0x2a });
    const { trusted } = await seedEpochOne(alice);
    await refreshRecentAuth(alice);
    expect(
      (
        await revoke(
          alice,
          trusted.credential,
          await revocationBody({ target: deviceA, acknowledge: true }),
        )
      ).status,
    ).toBe(200);
    const pairingId = e2eeFixture.identifiers.pairing_id;
    const grant = await validGrantBody(pairingId);
    const before = await stateFingerprint();

    // The body is a shape-valid grant, so the denial is the device state and
    // not a request-shape failure.
    const response = await call(alice, {
      path: `/api/v1/sync/documents/${DOCUMENT}/pairings/${pairingId}/approve`,
      device: trusted.credential,
      body: {
        expected_round: 1,
        grant_id: grant.grant_id,
        grant: grant.grant,
      },
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: { code: "device_revoked" },
    });
    expect(await stateFingerprint()).toEqual(before);
  });

  it("denies the caller state before parsing the body", async () => {
    const alice = await registerAccount({ idFill: 0x2b });
    const { trusted } = await seedEpochOne(alice);
    const pending = await seedDevice(alice, deviceC, 0x51);
    await refreshRecentAuth(alice);
    expect(
      (
        await revoke(
          alice,
          trusted.credential,
          await revocationBody({ target: deviceA, acknowledge: true }),
        )
      ).status,
    ).toBe(200);
    const before = await stateFingerprint();

    // A revoked caller with malformed JSON gets the state denial, not 400.
    const revokedMalformed = await handleApiRequest(
      new Request(`${ORIGIN}${revocationPath()}`, {
        method: "POST",
        headers: {
          Origin: ORIGIN,
          Cookie: alice.cookie,
          "X-CSRF-Token": alice.csrf,
          "X-Tanikun-Device": trusted.credential,
          "Content-Type": "application/json",
        },
        body: "{not-json",
      }),
      sessionEnv(),
      { now: () => NOW },
    );
    expect(revokedMalformed.status).toBe(403);
    expect(await revokedMalformed.json()).toEqual({
      error: { code: "device_revoked" },
    });

    // A pending caller with an unsupported media type gets device_pending, not
    // 415.
    const pendingWrongMedia = await handleApiRequest(
      new Request(`${ORIGIN}${rotationPath()}`, {
        method: "POST",
        headers: {
          Origin: ORIGIN,
          Cookie: alice.cookie,
          "X-CSRF-Token": alice.csrf,
          "X-Tanikun-Device": pending.credential,
          "Content-Type": "text/plain",
        },
        body: "{}",
      }),
      sessionEnv(),
      { now: () => NOW },
    );
    expect(pendingWrongMedia.status).toBe(409);
    expect(await pendingWrongMedia.json()).toEqual({
      error: { code: "device_pending" },
    });
    expect(await stateFingerprint()).toEqual(before);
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

  it("denies revoked and pending callers on key mutations with no side effects", async () => {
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

    // A revoked device is denied every key mutation. Registration with a
    // different key is refused as an identifier rebind (`device_key_conflict`),
    // and an append is denied by the document pause, not by caller attribution,
    // because the append envelope stays device-blind.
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
    // Credential maintenance is the one mutation a revoked device keeps, so it
    // is refused by the renewal window rather than by the device state.
    const revokedRenew = await call(alice, {
      path: `/api/v1/sync/documents/${DOCUMENT}/devices/${deviceB.device_id}/renew/options`,
      device: peer.credential,
    });
    expect(revokedRenew.status).toBe(409);
    expect((await revokedRenew.json()).error.code).toBe(
      "credential_rotation_stale",
    );
    expect(await stateFingerprint()).toEqual(revokedBefore);

    // A pending device is denied active-device rotation, a trusted-only pairing
    // action, and device management before any write.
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

    // No-query behavior keeps the legacy complete response: every epoch, the
    // caller's wraps, and every transition, with no page cursor.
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
    expect(fullBody.page).toBeUndefined();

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

  it("keeps the legacy no-query response complete beyond one page and bounds a page", async () => {
    const alice = await registerAccount({ idFill: 0x33 });
    const { trusted } = await seedEpochOne(alice);
    await seedRetainedEpochs(17, { devices: 10 });

    // A client that never sends a cursor receives every retained epoch, its own
    // wrap for each epoch, and every transition, with no page object.
    const legacy = await readKeyStatePage(alice, trusted.credential, undefined);
    expect(legacy.status).toBe(200);
    const legacyBody = await legacy.json();
    expect(legacyBody.key_state.active_key_version).toBe(17);
    expect(legacyBody.page).toBeUndefined();
    expect(legacyBody.epochs.map((epoch) => epoch.key_version)).toEqual(
      Array.from({ length: 17 }, (_, index) => index + 1),
    );
    expect(legacyBody.wraps.map((wrap) => wrap.key_version)).toEqual(
      Array.from({ length: 17 }, (_, index) => index + 1),
    );
    expect(legacyBody.transitions.map((entry) => entry.to_key_version)).toEqual(
      Array.from({ length: 16 }, (_, index) => index + 2),
    );
    // The no-query response also keeps every retained membership and
    // confirmation: epoch 1 holds the initialized self record and epochs 2
    // through 17 each hold the seeded 10-device roster.
    expect(legacyBody.memberships).toHaveLength(16 * 10 + 1);
    expect(legacyBody.confirmations).toHaveLength(16 * 10 + 1);

    // A full 16-epoch page with the contract's 10-device roster on every epoch
    // and the caller's wrap for each stays far under the 8 MiB response cap.
    const first = await readKeyStatePage(
      alice,
      trusted.credential,
      "after_key_version=0&limit=16",
    );
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(firstBody.epochs).toHaveLength(16);
    expect(firstBody.wraps).toHaveLength(16);
    expect(firstBody.transitions).toHaveLength(15);
    // Epoch 1 keeps only the initialized self membership; epochs 2 through 16
    // each carry the seeded 10-device roster.
    expect(firstBody.memberships).toHaveLength(15 * 10 + 1);
    expect(firstBody.confirmations).toHaveLength(15 * 10 + 1);
    expect(firstBody.page).toMatchObject({
      after_key_version: 16,
      has_more: true,
    });
    const serializedBytes = new TextEncoder().encode(
      JSON.stringify(firstBody),
    ).length;
    expect(serializedBytes).toBeLessThan(8 * 1024 * 1024);

    const second = await readKeyStatePage(
      alice,
      trusted.credential,
      firstBody.page.next,
    );
    expect(second.status).toBe(200);
    const secondBody = await second.json();
    expect(secondBody.epochs.map((epoch) => epoch.key_version)).toEqual([17]);
    expect(secondBody.wraps.map((wrap) => wrap.key_version)).toEqual([17]);
    expect(secondBody.transitions.map((entry) => entry.to_key_version)).toEqual(
      [17],
    );
    expect(secondBody.page).toMatchObject({ has_more: false, next: null });
  });

  it("aborts a page when a rotation commits between the snapshot reads", async () => {
    const alice = await registerAccount({ idFill: 0x34 });
    const { trusted } = await seedEpochOne(alice);
    const rotation = await rotationBody({ rotationId: ROTATION_ONE });
    const racing = sessionEnv({
      DB: rotateOnTransitionRead(alice, rotation),
    });

    const response = await call(alice, {
      method: "GET",
      path: `${keyStatePath()}?after_key_version=0&limit=1`,
      device: trusted.credential,
      environment: racing,
    });
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.error.code).toBe("key_state_conflict");
    expect(body.key_state).toMatchObject({
      active_key_version: 2,
      rotation_id: ROTATION_ONE,
    });
    // The abort carries no partially assembled chain.
    expect(body.epochs).toBeUndefined();
    expect(body.transitions).toBeUndefined();
    expect(
      (
        await rows(
          "SELECT key_version FROM document_epochs WHERE document_id = ?1",
          DOCUMENT,
        )
      ).length,
    ).toBe(2);
  });
});

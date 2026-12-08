import { applyD1Migrations, env, reset } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import e2eeFixture from "../../../docs/contracts/e2ee-v1.json";
import {
  decodeBase64Url,
  encodeBase64Url,
  encodeGrantManifest,
  encodeRoster,
} from "../../../packages/sync-contract/e2ee.mjs";
import { handleApiRequest } from "../http/api.mjs";
import { createAuthRateLimiter } from "../rate-limits/limiter.mjs";
import { E2EE_RATE_LIMIT_POLICIES } from "../rate-limits/policy.mjs";
import { createDeviceRepository } from "../repositories/devices.mjs";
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
      body: { display_name: "Pairing" },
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

async function seedAccountDocument(
  account,
  { noneRows = CUTOFF, documentId = DOCUMENT } = {},
) {
  await env.DB.prepare("DELETE FROM documents WHERE owner_id = ?1")
    .bind(account.userId)
    .run();
  await seedDocument({
    owner: account.userId,
    document: documentId,
    noneRows,
    lastSeq: noneRows,
  });
}

async function sha256Bytes(value) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", value));
}

async function rosterHashOf(keyVersion: number, members: unknown[]) {
  return encodeBase64Url(
    await sha256Bytes(
      encodeRoster({
        document_id: DOCUMENT,
        key_version: keyVersion,
        members: members.map((record: any) => ({
          device_id: record.device_id,
          public_key: record.public_key,
          mac: record.mac,
        })),
      }),
    ),
  );
}

async function seedDevice(account, device, fill: number) {
  const credential = bytes(32, fill);
  await createDevice({
    owner: account.userId,
    device,
    now: NOW,
    credentialDigest: await sha256Bytes(credential),
    registrationRecoveryDigest: bytes(32, fill + 1),
  });
  return {
    credential: base64Url(credential),
    digest: await sha256Bytes(credential),
  };
}

async function activateTrusted(account) {
  const repository = createDeviceRepository(env.DB, { now: () => NOW });
  await repository.markDeviceActive(account.userId, deviceA.device_id, {
    activatedAt: NOW,
  });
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
  await activateTrusted(account);
  return { trusted };
}

async function refreshRecentAuth(account) {
  await env.DB.prepare(
    "UPDATE sessions SET recent_auth_at = ?2 WHERE user_id = ?1",
  )
    .bind(account.userId, NOW)
    .run();
}

function pairingPath(documentId = DOCUMENT, pairingId = null) {
  const base = `/api/v1/sync/documents/${documentId}/pairings`;
  return pairingId === null ? base : `${base}/${pairingId}`;
}

function actionPath(action, pairingId) {
  return `${pairingPath(DOCUMENT, pairingId)}/${action}`;
}

async function call(
  account,
  {
    method = "GET",
    path,
    body,
    device,
    csrf = method !== "GET",
    environment = sessionEnv(),
    now = NOW,
    origin = ORIGIN,
  }: any,
) {
  return handleApiRequest(
    request(path, {
      method,
      body,
      cookie: account.cookie,
      ...(csrf ? { csrf: account.csrf } : {}),
      ...(device === undefined ? {} : { device }),
      origin,
    }),
    environment,
    { now: () => now },
  );
}

async function reserve(account, deviceCredential, now = NOW) {
  return call(account, {
    method: "POST",
    path: pairingPath(),
    device: deviceCredential,
    now,
  });
}

async function pairingIdFrom(response) {
  const body = await response.json();
  return body.pairing.pairing_id;
}

async function commit(
  account,
  pairingId,
  deviceCredential,
  { expectedRound = 1, commitment = b64url(bytes(32, 0x21)) } = {},
) {
  return call(account, {
    method: "POST",
    path: actionPath("commit", pairingId),
    device: deviceCredential,
    body: { expected_round: expectedRound, commitment },
  });
}

async function reveal(
  account,
  pairingId,
  deviceCredential,
  {
    expectedRound = 1,
    nonce = b64url(bytes(32, 0x31)),
    revealMac = b64url(bytes(32, 0x41)),
  } = {},
) {
  return call(account, {
    method: "POST",
    path: actionPath("reveal", pairingId),
    device: deviceCredential,
    body: {
      expected_round: expectedRound,
      nonce,
      reveal_mac: revealMac,
    },
  });
}

async function reject(
  account,
  pairingId,
  deviceCredential,
  rejectId,
  round = 1,
) {
  return call(account, {
    method: "POST",
    path: actionPath("reject", pairingId),
    device: deviceCredential,
    body: { expected_round: round, reject_id: rejectId },
  });
}

async function cancel(
  account,
  pairingId,
  deviceCredential,
  { round = 1, reason = "user_cancel" } = {},
) {
  return call(account, {
    method: "POST",
    path: actionPath("cancel", pairingId),
    device: deviceCredential,
    body: { expected_round: round, reason },
  });
}

async function status(account, pairingId, deviceCredential) {
  return call(account, {
    path: pairingPath(DOCUMENT, pairingId),
    device: deviceCredential,
  });
}

async function keyMaterial(account, pairingId, deviceCredential, query = "") {
  return call(account, {
    path: `${actionPath("key-material", pairingId)}${query}`,
    device: deviceCredential,
  });
}

async function revealedPairing(
  account,
  newCredential,
  trustedCredential,
  { round = 1 } = {},
) {
  const reservation = await reserve(account, newCredential);
  expect(reservation.status).toBe(200);
  const pairingId = await pairingIdFrom(reservation);
  expect(
    (
      await commit(account, pairingId, newCredential, {
        expectedRound: round,
        commitment: b64url(bytes(32, 0x10 + round)),
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await commit(account, pairingId, trustedCredential, {
        expectedRound: round,
        commitment: b64url(bytes(32, 0x20 + round)),
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await reveal(account, pairingId, newCredential, {
        expectedRound: round,
        nonce: b64url(bytes(32, 0x30 + round)),
        revealMac: b64url(bytes(32, 0x40 + round)),
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await reveal(account, pairingId, trustedCredential, {
        expectedRound: round,
        nonce: b64url(bytes(32, 0x50 + round)),
        revealMac: b64url(bytes(32, 0x60 + round)),
      })
    ).status,
  ).toBe(200);
  return pairingId;
}

let grantSerial = 0;

async function grantFixture(
  account,
  {
    newDevice = deviceB,
    trusted = deviceA,
    pairing = null,
    round = 1,
    manifestMac = macText(0x36),
    sasBinding = digestText(0x43),
  }: any = {},
) {
  const keyState = await queryFirst(
    "SELECT * FROM document_key_state WHERE document_id = ?1",
    DOCUMENT,
  );
  const baseVersion = keyState.active_key_version;
  const side = createE2eeSideRecordRepository(env.DB, { now: () => NOW });
  const baseMemberships = await side.listMemberships(
    account.userId,
    DOCUMENT,
    baseVersion,
  );
  const baseConfirmations = await side.listConfirmations(
    account.userId,
    DOCUMENT,
    baseVersion,
  );
  const baseRosterHash = b64url(new Uint8Array(keyState.roster_hash));
  const cutoff = keyState.plaintext_cutoff_seq;
  const prefixDigest = b64url(new Uint8Array(keyState.plaintext_prefix_digest));
  const memberships = [
    ...baseMemberships,
    {
      ...membershipFor(newDevice, {
        key_version: baseVersion,
        role: "enrolled",
        approver_device_id: trusted.device_id,
        pairing_id: pairing,
        mac: macText(0x61),
      }),
    },
  ].toSorted((left: any, right: any) =>
    left.device_id < right.device_id ? -1 : 1,
  );
  const proposedHash = await rosterHashOf(baseVersion, memberships);
  const confirmations = memberships.map((record: any, index: number) =>
    confirmationFor(record, {
      keyVersion: baseVersion,
      rosterHash: proposedHash,
      cutoff,
      prefixDigest,
      context: "enrollment",
      mac: macText(0x70 + index),
    }),
  );
  const wraps = [];
  for (let version = 1; version <= baseVersion; version += 1)
    wraps.push({
      key_version: version,
      ephemeral_public_key: e2eeFixture.identifiers.ephemeral_enrollment,
      hkdf_salt: digestText(0x41),
      nonce: b64url(bytes(12, 0x42 + version)),
      wrapped_key: b64url(bytes(48, 0x50 + version)),
    });
  const baseTransition =
    baseVersion === 1
      ? []
      : await side.findTransition(account.userId, DOCUMENT, baseVersion);
  const manifest = {
    document_id: DOCUMENT,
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
  const grantId = b64url(bytes(16, 0x44 + (grantSerial += 1)));
  return {
    grantId,
    grant: { manifest, mac: manifestMac },
    manifest,
    manifestBytes: encodeGrantManifest(manifest),
  };
}

// A canonical manifest for an account whose key state does not exist yet. It
// exists only to drive approval past the canonical validator to the
// `key_not_initialized` state check.
async function grantFixtureWithoutKeyState({
  pairing,
  round = 1,
  trusted = deviceA,
  newDevice = deviceB,
}) {
  const baseRosterHash = digestText(0x91);
  const prefixDigest = digestText(0x92);
  const baseMembership = membershipFor(trusted, {
    role: "self",
    approver_device_id: "",
    pairing_id: "",
    mac: macText(0x93),
  });
  const baseConfirmation = confirmationFor(trusted, {
    rosterHash: baseRosterHash,
    cutoff: 0,
    prefixDigest,
    context: "self",
    mac: macText(0x94),
  });
  const newMembership = membershipFor(newDevice, {
    role: "enrolled",
    approver_device_id: trusted.device_id,
    pairing_id: pairing,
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
  const manifest = {
    document_id: DOCUMENT,
    pairing_id: pairing,
    round,
    base_key_version: 1,
    base_rotation_id: "",
    base_roster_hash: baseRosterHash,
    proposed_roster_hash: proposedRosterHash,
    new_device_id: newDevice.device_id,
    new_public_key: newDevice.public_key,
    trusted_device_id: trusted.device_id,
    trusted_public_key: trusted.public_key,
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
  };
  return {
    grantId: b64url(bytes(16, 0xa6)),
    grant: { manifest, mac: macText(0xa7) },
    manifest,
  };
}

function approve(account, pairingId, fixture, { round = 1 } = {}) {
  return call(account, {
    method: "POST",
    path: actionPath("approve", pairingId),
    device: account.trustedCredential,
    body: {
      expected_round: round,
      grant_id: fixture.grantId,
      grant: fixture.grant,
    },
  });
}

function activate(
  account,
  pairingId,
  fixture,
  { round = 1, device = account.newCredential } = {},
) {
  return call(account, {
    method: "POST",
    path: actionPath("activate", pairingId),
    device,
    body: {
      expected_round: round,
      grant_id: fixture.grantId,
      grant: fixture.grant,
    },
  });
}

async function pairingRow(pairingId) {
  return queryFirst("SELECT * FROM pairings WHERE pairing_id = ?1", pairingId);
}

async function seedRotatedBase(account) {
  const side = createE2eeSideRecordRepository(env.DB, { now: () => NOW });
  const baseOne = await side.listMemberships(account.userId, DOCUMENT, 1);
  const confirmationOne = await side.listConfirmations(
    account.userId,
    DOCUMENT,
    1,
  );
  await env.DB.prepare(
    "UPDATE document_epochs SET closed_at = ?2 WHERE document_id = ?1 AND key_version = 1",
  )
    .bind(DOCUMENT, NOW)
    .run();
  await env.DB.prepare(
    "INSERT INTO document_epochs (document_id, key_version, created_at, closed_at, change_count, roster_hash, share_count) VALUES (?1, 2, ?2, NULL, 0, ?3, 1)",
  )
    .bind(DOCUMENT, NOW, new Uint8Array(await sha256Bytes(bytes(32, 0x99))))
    .run();
  const membershipTwo = membershipFor(deviceA, {
    key_version: 2,
    role: "rotation",
    approver_device_id: deviceA.device_id,
    mac: macText(0x62),
  });
  const rosterHash = new Uint8Array(
    decodeBase64Url(await rosterHashOf(2, [membershipTwo]), 32),
  );
  const rotationId = e2eeFixture.identifiers.rotation_id;
  await env.DB.prepare(
    "UPDATE document_epochs SET roster_hash = ?2 WHERE document_id = ?1 AND key_version = 2",
  )
    .bind(DOCUMENT, rosterHash)
    .run();
  await env.DB.prepare(
    "UPDATE document_key_state SET active_key_version = 2, rotation_id = ?2, roster_hash = ?3 WHERE document_id = ?1",
  )
    .bind(DOCUMENT, rotationId, rosterHash)
    .run();
  await side.putMembership(account.userId, DOCUMENT, membershipTwo);
  await side.putConfirmation(
    account.userId,
    DOCUMENT,
    confirmationFor(deviceA, {
      keyVersion: 2,
      rosterHash: b64url(rosterHash),
      cutoff: CUTOFF,
      prefixDigest: digestText(0x22),
      context: "rotation",
      mac: macText(0x63),
    }),
  );
  await side.putTransition(account.userId, DOCUMENT, {
    document_id: DOCUMENT,
    from_key_version: 1,
    to_key_version: 2,
    rotation_id: rotationId,
    roster_hash_from: b64url(bytes(32, 0x11)),
    roster_hash_to: b64url(rosterHash),
    successor_key_commitment: macText(0x64),
    mac_from: macText(0x65),
    mac_to: macText(0x66),
  });
  return { baseOne, confirmationOne, membershipTwo, rosterHash };
}

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  grantSerial = 0;
});

describe("Phase 6 pairing routes", () => {
  it("closes the entire pairing namespace indistinguishably when the gate is off", async () => {
    const alice = await registerAccount({ idFill: 0x31 });
    await seedAccountDocument(alice);
    const credential = await seedDevice(alice, deviceB, 0x51);
    for (const environment of [
      sessionEnv({ PHASE6_DEVICE_GATE: undefined }),
      sessionEnv({ APP_ENV: "production" }),
      sessionEnv({ AUTH_MODE: "dev_bearer" }),
    ]) {
      const closed = await call(alice, {
        method: "POST",
        path: pairingPath(),
        device: credential.credential,
        environment,
      });
      const unknown = await call(alice, {
        method: "POST",
        path: "/api/v1/sync/documents/nope/unknown",
        device: credential.credential,
        environment,
      });
      expect(closed.status).toBe(unknown.status);
      expect(await closed.text()).toBe(await unknown.text());
      expect(closed.headers.get("Content-Type")).toBe(
        unknown.headers.get("Content-Type"),
      );
    }
    // A wrong Origin keeps the active mode's ordinary Origin handling.
    const wrong = await call(alice, {
      method: "POST",
      path: pairingPath(),
      device: credential.credential,
      environment: sessionEnv({ PHASE6_DEVICE_GATE: undefined }),
      origin: "https://evil.example",
    });
    expect(wrong.status).toBe(403);
    expect(await wrong.json()).toEqual({ error: { code: "origin_forbidden" } });
  });

  it("reserves one live pairing, commits and reveals both roles, and reads last reset state", async () => {
    const alice = await registerAccount({ idFill: 0x32 });
    const { trusted } = await seedEpochOne(alice);
    alice.trustedCredential = trusted.credential;
    const pending = await seedDevice(alice, deviceB, 0x22);
    alice.newCredential = pending.credential;

    const first = await reserve(alice, pending.credential);
    expect(first.status).toBe(200);
    const pairingId = await pairingIdFrom(first);
    expect(pairingId).toMatch(/^[A-Za-z0-9_-]{22}$/u);

    const second = await reserve(alice, pending.credential);
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({
      error: { code: "pairing_replayed" },
    });

    expect((await commit(alice, pairingId, pending.credential)).status).toBe(
      200,
    );
    const trustedCommit = await commit(alice, pairingId, trusted.credential);
    expect(trustedCommit.status).toBe(200);
    expect(
      (
        await reveal(alice, pairingId, pending.credential, {
          nonce: b64url(bytes(32, 0x31)),
          revealMac: b64url(bytes(32, 0x41)),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await reveal(alice, pairingId, trusted.credential, {
          nonce: b64url(bytes(32, 0x51)),
          revealMac: b64url(bytes(32, 0x61)),
        })
      ).status,
    ).toBe(200);

    const read = await status(alice, pairingId, pending.credential);
    expect(read.status).toBe(200);
    const body = await read.json();
    expect(body.pairing).toMatchObject({
      pairing_id: pairingId,
      state: "revealed",
      round: 1,
      attempts: 0,
      new_device_id: deviceB.device_id,
      trusted_device_id: deviceA.device_id,
    });
    expect(body.pairing.new_nonce).toBe(b64url(bytes(32, 0x31)));
    expect(body.pairing.trusted_nonce).toBe(b64url(bytes(32, 0x51)));
    expect(body.last_reset).toBeNull();
    expect(body.new_device).toEqual({
      device_id: deviceB.device_id,
      state: "pending",
      public_key: deviceB.public_key,
    });
    expect(body.trusted_device).toEqual({
      device_id: deviceA.device_id,
      state: "active",
      public_key: deviceA.public_key,
    });
  });

  it("resets a rejected round, exposes last_reset, retries the exact reject, and exhausts three attempts", async () => {
    const alice = await registerAccount({ idFill: 0x33 });
    const { trusted } = await seedEpochOne(alice);
    alice.trustedCredential = trusted.credential;
    const pending = await seedDevice(alice, deviceB, 0x24);
    alice.newCredential = pending.credential;
    const pairingId = await revealedPairing(
      alice,
      pending.credential,
      trusted.credential,
    );
    const rejectId = b64url(bytes(16, 0x71));
    const first = await reject(alice, pairingId, trusted.credential, rejectId);
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(firstBody).toMatchObject({
      status: "reset",
      reset: { from_round: 1, to_round: 2, reject_id: rejectId },
      pairing: { state: "reserved", round: 2, attempts: 1 },
    });

    const retry = await reject(alice, pairingId, trusted.credential, rejectId);
    expect(retry.status).toBe(200);
    const retryBody = await retry.json();
    expect(retryBody.status).toBe("reset");
    expect(retryBody.reset).toEqual(firstBody.reset);

    const observed = await status(alice, pairingId, pending.credential);
    expect((await observed.json()).last_reset).toEqual(firstBody.reset);

    // A delayed mutation from round 1 is stale and changes nothing.
    const stale = await commit(alice, pairingId, pending.credential, {
      expectedRound: 1,
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({
      error: { code: "pairing_round_stale" },
    });

    // Round 2 and round 3 use fresh commitments and reveals.
    await commit(alice, pairingId, pending.credential, {
      expectedRound: 2,
      commitment: b64url(bytes(32, 0x12)),
    });
    await commit(alice, pairingId, trusted.credential, {
      expectedRound: 2,
      commitment: b64url(bytes(32, 0x22)),
    });
    await reveal(alice, pairingId, pending.credential, {
      expectedRound: 2,
      nonce: b64url(bytes(32, 0x32)),
      revealMac: b64url(bytes(32, 0x42)),
    });
    await reveal(alice, pairingId, trusted.credential, {
      expectedRound: 2,
      nonce: b64url(bytes(32, 0x52)),
      revealMac: b64url(bytes(32, 0x62)),
    });
    const second = await reject(
      alice,
      pairingId,
      trusted.credential,
      b64url(bytes(16, 0x72)),
      2,
    );
    expect(second.status).toBe(200);
    expect((await second.json()).pairing).toMatchObject({
      state: "reserved",
      round: 3,
      attempts: 2,
    });

    await commit(alice, pairingId, pending.credential, {
      expectedRound: 3,
      commitment: b64url(bytes(32, 0x13)),
    });
    await commit(alice, pairingId, trusted.credential, {
      expectedRound: 3,
      commitment: b64url(bytes(32, 0x23)),
    });
    await reveal(alice, pairingId, pending.credential, {
      expectedRound: 3,
      nonce: b64url(bytes(32, 0x33)),
      revealMac: b64url(bytes(32, 0x43)),
    });
    await reveal(alice, pairingId, trusted.credential, {
      expectedRound: 3,
      nonce: b64url(bytes(32, 0x53)),
      revealMac: b64url(bytes(32, 0x63)),
    });
    const thirdId = b64url(bytes(16, 0x73));
    const third = await reject(
      alice,
      pairingId,
      trusted.credential,
      thirdId,
      3,
    );
    expect(third.status).toBe(409);
    expect(await third.json()).toEqual({
      error: { code: "attempts_exceeded" },
    });
    expect((await pairingRow(pairingId)).state).toBe("failed_attempts");
    expect((await pairingRow(pairingId)).attempts).toBe(3);

    const retryThird = await reject(
      alice,
      pairingId,
      trusted.credential,
      thirdId,
      3,
    );
    expect(retryThird.status).toBe(200);
    expect((await retryThird.json()).status).toBe("terminal");
  });

  it("burns the pairing on a cryptographic cancel without charging an attempt", async () => {
    const alice = await registerAccount({ idFill: 0x34 });
    const { trusted } = await seedEpochOne(alice);
    alice.trustedCredential = trusted.credential;
    const pending = await seedDevice(alice, deviceB, 0x26);
    alice.newCredential = pending.credential;
    const pairingId = await revealedPairing(
      alice,
      pending.credential,
      trusted.credential,
    );
    const burned = await cancel(alice, pairingId, pending.credential, {
      reason: "sas_mismatch",
    });
    expect(burned.status).toBe(200);
    const body = await burned.json();
    expect(body).toMatchObject({
      status: "failed",
      pairing: {
        state: "failed",
        cancel_reason: "sas_mismatch",
        attempts: 0,
      },
    });
    const replay = await commit(alice, pairingId, pending.credential);
    expect(replay.status).toBe(409);
    expect(await replay.json()).toEqual({
      error: { code: "pairing_replayed" },
    });
  });

  it("approves one immutable grant, serves key material only to the new device, and activates atomically", async () => {
    const alice = await registerAccount({ idFill: 0x35 });
    const { trusted } = await seedEpochOne(alice);
    alice.trustedCredential = trusted.credential;
    const pending = await seedDevice(alice, deviceB, 0x28);
    alice.newCredential = pending.credential;
    const pairingId = await revealedPairing(
      alice,
      pending.credential,
      trusted.credential,
    );
    const fixture = await grantFixture(alice, { pairing: pairingId });
    await refreshRecentAuth(alice);

    // A pending device cannot read key material before approval.
    const early = await keyMaterial(alice, pairingId, pending.credential);
    expect(early.status).toBe(409);
    expect(await early.json()).toEqual({
      error: { code: "device_pending" },
    });
    const approverRead = await keyMaterial(
      alice,
      pairingId,
      trusted.credential,
    );
    expect(approverRead.status).toBe(404);

    const approved = await approve(alice, pairingId, fixture);
    expect(approved.status).toBe(200);
    const approvedBody = await approved.json();
    expect(approvedBody).toMatchObject({
      status: "approved",
      grant: { grant_id: fixture.grantId },
      key_state: { active_key_version: 1 },
      epoch: { key_version: 1, share_count: 2 },
    });
    expect(approvedBody.pairing.state).toBe("approved");
    expect(
      Uint8Array.from(Buffer.from(approvedBody.grant.manifest, "base64url")),
    ).toEqual(fixture.manifestBytes);

    // The exact approved retry returns the same snapshot and spends no share.
    const retry = await approve(alice, pairingId, fixture);
    expect(retry.status).toBe(200);
    const retryBody = await retry.json();
    expect(retryBody.status).toBe("read_back");
    expect(retryBody.grant).toEqual(approvedBody.grant);
    expect(
      (
        await queryFirst(
          "SELECT share_count FROM document_epochs WHERE document_id = ?1 AND key_version = 1",
          DOCUMENT,
        )
      ).share_count,
    ).toBe(2);

    // A different manifest for the same pairing is a key-state conflict and
    // never replaces the snapshot.
    const other = await grantFixture(alice, { pairing: pairingId });
    const conflict = await approve(alice, pairingId, other);
    expect(conflict.status).toBe(409);
    const conflictBody = await conflict.json();
    expect(conflictBody.error.code).toBe("key_state_conflict");
    expect(conflictBody.key_state.active_key_version).toBe(1);

    const material = await keyMaterial(alice, pairingId, pending.credential);
    expect(material.status).toBe(200);
    const materialBody = await material.json();
    expect(materialBody.grant.grant_id).toBe(fixture.grantId);
    expect(materialBody.base).toMatchObject({
      key_version: 1,
      rotation_id: "",
    });
    expect(materialBody.wraps).toHaveLength(1);
    expect(materialBody.wraps[0]).toMatchObject({
      key_version: 1,
      context: "enrollment",
      sender_device_id: deviceA.device_id,
      recipient_device_id: deviceB.device_id,
      pairing_id: pairingId,
    });
    expect(materialBody.epochs).toEqual([]);
    // Another device never sees the new device's wraps.
    expect(
      (await keyMaterial(alice, pairingId, trusted.credential)).status,
    ).toBe(404);

    const activated = await activate(alice, pairingId, fixture);
    expect(activated.status).toBe(200);
    const activatedBody = await activated.json();
    expect(activatedBody).toMatchObject({
      status: "activated",
      device: { device_id: deviceB.device_id, state: "active" },
      key_state: { active_key_version: 1 },
    });
    expect((await pairingRow(pairingId)).state).toBe("activated");
    expect(
      (
        await queryFirst(
          "SELECT state FROM devices WHERE device_id = ?1",
          deviceB.device_id,
        )
      ).state,
    ).toBe("active");
    expect(
      (
        await queryFirst(
          "SELECT COUNT(*) AS count FROM device_key_envelopes WHERE document_id = ?1 AND device_id = ?2",
          DOCUMENT,
          deviceB.device_id,
        )
      ).count,
    ).toBe(1);

    // The lost-response activation retry reads back the committed state.
    const readBack = await activate(alice, pairingId, fixture);
    expect(readBack.status).toBe(200);
    const readBackBody = await readBack.json();
    expect(readBackBody.status).toBe("read_back");
    expect(readBackBody.key_state).toEqual(activatedBody.key_state);
    expect(readBackBody.device).toMatchObject({
      device_id: deviceB.device_id,
      state: "active",
    });
  });

  it("serializes concurrent approvals of the same grant onto one snapshot and one share", async () => {
    const alice = await registerAccount({ idFill: 0x3e });
    const { trusted } = await seedEpochOne(alice);
    alice.trustedCredential = trusted.credential;
    const pending = await seedDevice(alice, deviceB, 0x38);
    alice.newCredential = pending.credential;
    const pairingId = await revealedPairing(
      alice,
      pending.credential,
      trusted.credential,
    );
    const fixture = await grantFixture(alice, { pairing: pairingId });
    await refreshRecentAuth(alice);
    const [left, right] = await Promise.all([
      approve(alice, pairingId, fixture),
      approve(alice, pairingId, fixture),
    ]);
    expect([left.status, right.status]).toEqual([200, 200]);
    const bodies = await Promise.all([left.json(), right.json()]);
    expect(bodies.map((body) => body.status).toSorted()).toEqual([
      "approved",
      "read_back",
    ]);
    expect(bodies[0].grant).toEqual(bodies[1].grant);
    expect(
      (
        await queryFirst(
          "SELECT share_count FROM document_epochs WHERE document_id = ?1 AND key_version = 1",
          DOCUMENT,
        )
      ).share_count,
    ).toBe(2);
    expect(
      (
        await queryFirst(
          "SELECT COUNT(*) AS count FROM pairing_grant_snapshots WHERE pairing_id = ?1",
          pairingId,
        )
      ).count,
    ).toBe(1);
  });

  it("keeps a failed activation atomic, frees no live wrap slot, and reports a stale base", async () => {
    const alice = await registerAccount({ idFill: 0x36 });
    const { trusted } = await seedEpochOne(alice);
    alice.trustedCredential = trusted.credential;
    const pending = await seedDevice(alice, deviceB, 0x2a);
    alice.newCredential = pending.credential;
    const pairingId = await revealedPairing(
      alice,
      pending.credential,
      trusted.credential,
    );
    const fixture = await grantFixture(alice, { pairing: pairingId });
    await refreshRecentAuth(alice);
    expect((await approve(alice, pairingId, fixture)).status).toBe(200);

    // A revoked approver cannot activate the grant it staged.
    await env.DB.prepare(
      "UPDATE devices SET state = 'revoked', revoked_at = ?2, revoked_at_key_version = 1 WHERE device_id = ?1",
    )
      .bind(deviceA.device_id, NOW)
      .run();
    const revokedAttempt = await activate(alice, pairingId, fixture);
    expect(revokedAttempt.status).toBe(403);
    expect(await revokedAttempt.json()).toEqual({
      error: { code: "device_revoked" },
    });
    await env.DB.prepare(
      "UPDATE devices SET state = 'active', revoked_at = NULL, revoked_at_key_version = NULL WHERE device_id = ?1",
    )
      .bind(deviceA.device_id)
      .run();

    // A moved base roster is a key-state conflict; no live row is left.
    await env.DB.prepare(
      "UPDATE document_key_state SET roster_hash = ?2 WHERE document_id = ?1",
    )
      .bind(DOCUMENT, bytes(32, 0xaa))
      .run();
    const stale = await activate(alice, pairingId, fixture);
    expect(stale.status).toBe(409);
    const staleBody = await stale.json();
    expect(staleBody.error.code).toBe("key_state_conflict");
    expect(staleBody.key_state).toBeDefined();
    expect(
      (
        await queryFirst(
          "SELECT COUNT(*) AS count FROM device_key_envelopes WHERE document_id = ?1 AND device_id = ?2",
          DOCUMENT,
          deviceB.device_id,
        )
      ).count,
    ).toBe(0);
    expect(
      (
        await queryFirst(
          "SELECT COUNT(*) AS count FROM device_memberships WHERE document_id = ?1 AND device_id = ?2",
          DOCUMENT,
          deviceB.device_id,
        )
      ).count,
    ).toBe(0);
  });

  it("requires session, Origin, CSRF, recent auth, the device credential, and exact body shapes", async () => {
    const alice = await registerAccount({ idFill: 0x37 });
    const { trusted } = await seedEpochOne(alice);
    alice.trustedCredential = trusted.credential;
    const pending = await seedDevice(alice, deviceB, 0x2d);
    alice.newCredential = pending.credential;
    const pairingId = await revealedPairing(
      alice,
      pending.credential,
      trusted.credential,
    );
    const fixture = await grantFixture(alice, { pairing: pairingId });

    const noOrigin = await handleApiRequest(
      request(pairingPath(), {
        method: "POST",
        cookie: alice.cookie,
        csrf: alice.csrf,
        device: pending.credential,
        origin: null,
      }),
      sessionEnv(),
      { now: () => NOW },
    );
    expect(noOrigin.status).toBe(403);
    expect(await noOrigin.json()).toEqual({
      error: { code: "origin_forbidden" },
    });

    const missingCsrf = await call(alice, {
      method: "POST",
      path: pairingPath(),
      device: pending.credential,
      csrf: false,
    });
    expect(missingCsrf.status).toBe(403);
    expect(await missingCsrf.json()).toEqual({
      error: { code: "csrf_forbidden" },
    });

    const missingDevice = await call(alice, {
      method: "POST",
      path: actionPath("commit", pairingId),
      body: { expected_round: 1, commitment: b64url(bytes(32, 1)) },
    });
    expect(missingDevice.status).toBe(403);
    expect(await missingDevice.json()).toEqual({
      error: { code: "device_session_invalid" },
    });

    const pendingApprove = await call(alice, {
      method: "POST",
      path: actionPath("approve", pairingId),
      device: pending.credential,
      body: {
        expected_round: 1,
        grant_id: fixture.grantId,
        grant: fixture.grant,
      },
    });
    expect(pendingApprove.status).toBe(409);
    expect(await pendingApprove.json()).toEqual({
      error: { code: "device_pending" },
    });

    await env.DB.prepare(
      "UPDATE sessions SET recent_auth_at = NULL WHERE user_id = ?1",
    )
      .bind(alice.userId)
      .run();
    const noRecent = await approve(alice, pairingId, fixture);
    expect(noRecent.status).toBe(403);
    expect(await noRecent.json()).toEqual({
      error: { code: "recent_auth_required" },
    });
    await refreshRecentAuth(alice);

    const badMedia = await call(alice, {
      method: "POST",
      path: actionPath("commit", pairingId),
      device: pending.credential,
      body: "{",
    });
    expect(badMedia.status).toBe(400);

    const extraField = await call(alice, {
      method: "POST",
      path: actionPath("commit", pairingId),
      device: pending.credential,
      body: {
        expected_round: 1,
        commitment: b64url(bytes(32, 1)),
        extra: true,
      },
    });
    expect(extraField.status).toBe(400);

    const wrongMedia = await handleApiRequest(
      new Request(`${ORIGIN}${actionPath("commit", pairingId)}`, {
        method: "POST",
        headers: {
          Origin: ORIGIN,
          Cookie: alice.cookie,
          "X-CSRF-Token": alice.csrf,
          "X-Tanikun-Device": pending.credential,
          "Content-Type": "text/plain",
        },
        body: JSON.stringify({
          expected_round: 1,
          commitment: b64url(bytes(32, 1)),
        }),
      }),
      sessionEnv(),
      { now: () => NOW },
    );
    expect(wrongMedia.status).toBe(415);
    expect(await wrongMedia.json()).toEqual({
      error: { code: "unsupported_media_type" },
    });

    const missingMedia = await handleApiRequest(
      request(actionPath("commit", pairingId), {
        method: "POST",
        cookie: alice.cookie,
        csrf: alice.csrf,
        device: pending.credential,
        body: undefined,
        origin: ORIGIN,
      }),
      sessionEnv(),
      { now: () => NOW },
    );
    expect(missingMedia.status).toBe(415);

    const wrongMethod = await call(alice, {
      method: "DELETE",
      path: pairingPath(DOCUMENT, pairingId),
      device: pending.credential,
      csrf: false,
    });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("Allow")).toBe("GET");
  });

  it("fences expiry, stale rounds, foreign accounts, and replayed primary keys", async () => {
    const alice = await registerAccount({ idFill: 0x38 });
    const { trusted } = await seedEpochOne(alice);
    alice.trustedCredential = trusted.credential;
    const pending = await seedDevice(alice, deviceB, 0x2f);
    alice.newCredential = pending.credential;
    const pairingId = await revealedPairing(
      alice,
      pending.credential,
      trusted.credential,
    );

    // A foreign session never sees Alice's pairing or document.
    const bob = await registerAccount({ idFill: 0x39 });
    const bobCredential = await seedDevice(bob, deviceC, 0x30);
    const foreign = await status(bob, pairingId, bobCredential.credential);
    expect(foreign.status).toBe(404);
    const foreignReserve = await call(bob, {
      method: "POST",
      path: pairingPath(),
      device: bobCredential.credential,
    });
    expect(foreignReserve.status).toBe(404);
    expect((await foreignReserve.json()).error.code).toBe("not_found");

    const stale = await commit(alice, pairingId, pending.credential, {
      expectedRound: 2,
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({
      error: { code: "pairing_round_stale" },
    });

    const expired = await call(alice, {
      method: "POST",
      path: actionPath("commit", pairingId),
      device: pending.credential,
      body: {
        expected_round: 1,
        commitment: b64url(bytes(32, 0x77)),
      },
      now: NOW + 600_001,
    });
    expect(expired.status).toBe(409);
    expect(await expired.json()).toEqual({
      error: { code: "pairing_expired" },
    });
    expect((await pairingRow(pairingId)).state).toBe("expired");
  });

  it("enforces both creation windows and the approval window with Retry-After", async () => {
    const alice = await registerAccount({ idFill: 0x3a });
    const { trusted } = await seedEpochOne(alice);
    alice.trustedCredential = trusted.credential;
    const pending = await seedDevice(alice, deviceB, 0x32);
    alice.newCredential = pending.credential;

    const limiter = await createAuthRateLimiter({
      db: env.DB,
      request: new Request(`${ORIGIN}/`),
      key: decodeBase64Url(RATE_KEY, 32, "rate_key"),
      now: () => NOW,
    });
    for (
      let index = 0;
      index < E2EE_RATE_LIMIT_POLICIES.pairingCreationDevice.limit;
      index += 1
    )
      await limiter.enforce([E2EE_RATE_LIMIT_POLICIES.pairingCreationDevice], {
        account: `${alice.userId}\u0000${deviceB.device_id}`,
      });
    const limited = await reserve(alice, pending.credential);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: { code: "rate_limited" } });
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);

    await env.DB.prepare("DELETE FROM auth_rate_limit_counters").run();
    for (
      let index = 0;
      index < E2EE_RATE_LIMIT_POLICIES.pairingApprovalAccount.limit;
      index += 1
    )
      await limiter.enforce([E2EE_RATE_LIMIT_POLICIES.pairingApprovalAccount], {
        account: alice.userId,
      });
    const pairingId = await revealedPairing(
      alice,
      pending.credential,
      trusted.credential,
    );
    const fixture = await grantFixture(alice, { pairing: pairingId });
    await refreshRecentAuth(alice);
    const approvalLimited = await approve(alice, pairingId, fixture);
    expect(approvalLimited.status).toBe(429);
    expect(Number(approvalLimited.headers.get("Retry-After"))).toBeGreaterThan(
      0,
    );
  });

  it("enforces the account-wide pairing-creation window independently of the per-device window", async () => {
    const alice = await registerAccount({ idFill: 0x3f });
    const { trusted } = await seedEpochOne(alice);
    alice.trustedCredential = trusted.credential;
    const pending = await seedDevice(alice, deviceB, 0x39);
    alice.newCredential = pending.credential;

    const limiter = await createAuthRateLimiter({
      db: env.DB,
      request: new Request(`${ORIGIN}/`),
      key: decodeBase64Url(RATE_KEY, 32, "rate_key"),
      now: () => NOW,
    });
    for (
      let index = 0;
      index < E2EE_RATE_LIMIT_POLICIES.pairingCreationAccount.limit;
      index += 1
    )
      await limiter.enforce([E2EE_RATE_LIMIT_POLICIES.pairingCreationAccount], {
        account: alice.userId,
      });
    const limited = await reserve(alice, pending.credential);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: { code: "rate_limited" } });
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
  });

  it("maps a manifest public-key mismatch to 409 device_key_conflict", async () => {
    const alice = await registerAccount({ idFill: 0x40 });
    const { trusted } = await seedEpochOne(alice);
    alice.trustedCredential = trusted.credential;
    const pending = await seedDevice(alice, deviceB, 0x3a);
    alice.newCredential = pending.credential;
    const pairingId = await revealedPairing(
      alice,
      pending.credential,
      trusted.credential,
    );
    const fixture = await grantFixture(alice, { pairing: pairingId });
    const substituted = JSON.parse(JSON.stringify(fixture.grant));
    substituted.manifest.new_public_key = deviceC.public_key;
    const enrolled = substituted.manifest.memberships.find(
      (record: any) => record.device_id === deviceB.device_id,
    );
    enrolled.public_key = deviceC.public_key;
    const enrolledConfirmation = substituted.manifest.confirmations.find(
      (record: any) => record.device_id === deviceB.device_id,
    );
    enrolledConfirmation.public_key = deviceC.public_key;
    await refreshRecentAuth(alice);
    const response = await call(alice, {
      method: "POST",
      path: actionPath("approve", pairingId),
      device: trusted.credential,
      body: {
        expected_round: 1,
        grant_id: fixture.grantId,
        grant: substituted,
      },
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: { code: "device_key_conflict" },
    });
    expect(
      (
        await queryFirst(
          "SELECT COUNT(*) AS count FROM pairing_grant_snapshots WHERE pairing_id = ?1",
          pairingId,
        )
      ).count,
    ).toBe(0);
  });

  it("maps approval before key-state initialization to 409 key_not_initialized", async () => {
    const alice = await registerAccount({ idFill: 0x41 });
    await seedAccountDocument(alice);
    const trusted = await seedDevice(alice, deviceA, 0x3b);
    alice.trustedCredential = trusted.credential;
    await activateTrusted(alice);
    const pending = await seedDevice(alice, deviceB, 0x3c);
    alice.newCredential = pending.credential;
    const pairingId = await revealedPairing(
      alice,
      pending.credential,
      trusted.credential,
    );
    const fixture = await grantFixtureWithoutKeyState({ pairing: pairingId });
    await refreshRecentAuth(alice);
    const response = await call(alice, {
      method: "POST",
      path: actionPath("approve", pairingId),
      device: trusted.credential,
      body: {
        expected_round: 1,
        grant_id: fixture.grantId,
        grant: fixture.grant,
      },
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: { code: "key_not_initialized" },
    });
  });

  it("serves closed historical epochs below the base through bounded grant-bound pages", async () => {
    const alice = await registerAccount({ idFill: 0x3b });
    const { trusted } = await seedEpochOne(alice);
    const rotated = await seedRotatedBase(alice);
    alice.trustedCredential = trusted.credential;
    const pending = await seedDevice(alice, deviceB, 0x34);
    alice.newCredential = pending.credential;
    const pairingId = await revealedPairing(
      alice,
      pending.credential,
      trusted.credential,
    );
    const fixture = await grantFixture(alice, { pairing: pairingId });
    expect(fixture.manifest.base_key_version).toBe(2);
    expect(fixture.manifest.wraps).toHaveLength(2);
    expect(fixture.manifest.base_transition).toBeTruthy();
    await refreshRecentAuth(alice);
    expect((await approve(alice, pairingId, fixture)).status).toBe(200);

    const material = await keyMaterial(
      alice,
      pairingId,
      pending.credential,
      "?after=0&limit=1",
    );
    expect(material.status).toBe(200);
    const body = await material.json();
    expect(body.base.key_version).toBe(2);
    expect(body.wraps.map((wrap: any) => wrap.key_version)).toEqual([1, 2]);
    expect(body.epochs).toHaveLength(1);
    expect(body.epochs[0].key_version).toBe(1);
    expect(body.page.has_more).toBe(false);
    expect(body.memberships.length).toBe(rotated.baseOne.length);
    expect(body.confirmations.length).toBe(1);
    expect(body.transitions).toEqual([]);
    expect(body.grant.manifest.base_transition.to_key_version).toBe(2);

    const beyond = await keyMaterial(
      alice,
      pairingId,
      pending.credential,
      "?after=1",
    );
    expect(beyond.status).toBe(200);
    const beyondBody = await beyond.json();
    expect(beyondBody.epochs).toEqual([]);
    expect(beyondBody.page.has_more).toBe(false);
    expect(beyondBody).not.toHaveProperty("grant");
    expect(beyondBody).not.toHaveProperty("base");
    expect(beyondBody).not.toHaveProperty("wraps");

    const badPage = await keyMaterial(
      alice,
      pairingId,
      pending.credential,
      "?limit=17",
    );
    expect(badPage.status).toBe(400);
  });

  it("rejects a manifest whose proposed membership changes a base record or targets another device", async () => {
    const alice = await registerAccount({ idFill: 0x3c });
    const { trusted } = await seedEpochOne(alice);
    alice.trustedCredential = trusted.credential;
    const pending = await seedDevice(alice, deviceB, 0x36);
    alice.newCredential = pending.credential;
    const pairingId = await revealedPairing(
      alice,
      pending.credential,
      trusted.credential,
    );
    const fixture = await grantFixture(alice, { pairing: pairingId });
    await refreshRecentAuth(alice);

    const forged = JSON.parse(JSON.stringify(fixture.grant));
    forged.manifest.memberships[0].mac = macText(0x7f);
    const forgedResponse = await call(alice, {
      method: "POST",
      path: actionPath("approve", pairingId),
      device: trusted.credential,
      body: {
        expected_round: 1,
        grant_id: fixture.grantId,
        grant: forged,
      },
    });
    expect(forgedResponse.status).toBe(400);

    const substituted = structuredClone(fixture.grant);
    substituted.manifest.new_device_id = deviceC.device_id;
    const substitutedResponse = await call(alice, {
      method: "POST",
      path: actionPath("approve", pairingId),
      device: trusted.credential,
      body: {
        expected_round: 1,
        grant_id: fixture.grantId,
        grant: substituted,
      },
    });
    expect(substitutedResponse.status).toBe(400);

    const stalePendingAction = await call(alice, {
      method: "POST",
      path: actionPath("commit", pairingId),
      device: pending.credential,
      body: { expected_round: 2, commitment: b64url(bytes(32, 1)) },
    });
    expect(stalePendingAction.status).toBe(409);
  });

  it("returns 404 for a missing document or pairing and 400 for malformed identifiers", async () => {
    const alice = await registerAccount({ idFill: 0x3d });
    await seedEpochOne(alice);
    const pending = await seedDevice(alice, deviceB, 0x37);
    const missing = await call(alice, {
      method: "POST",
      path: "/api/v1/sync/documents/22222222-2222-4222-8222-222222222222/pairings",
      device: pending.credential,
    });
    expect(missing.status).toBe(404);
    const malformed = await call(alice, {
      method: "POST",
      path: "/api/v1/sync/documents/not-a-document/pairings",
      device: pending.credential,
    });
    expect(malformed.status).toBe(400);
    const missingPairing = await status(
      alice,
      b64url(bytes(16, 0xee)),
      pending.credential,
    );
    expect(missingPairing.status).toBe(404);
  });
});

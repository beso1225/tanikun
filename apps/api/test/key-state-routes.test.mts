import { applyD1Migrations, env, reset } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import e2eeFixture from "../../../docs/contracts/e2ee-v1.json";
import { handleApiRequest } from "../http/api.mjs";
import { createDeviceRepository } from "../repositories/devices.mjs";
import { createKeyEnvelopeRepository } from "../repositories/key-envelopes.mjs";
import { sha256 } from "../webauthn/session-material.mjs";
import { base64Url, bytes, queryFirst } from "./auth-fixtures.mts";
import { deviceA, deviceB, seedDocument, selfWrap } from "./e2ee-fixtures.mts";
import {
  buildRegistrationResponse,
  createCredential,
} from "./webauthn-ceremony-fixtures.mjs";

const ORIGIN = "https://localhost:4300";
const SESSION = "__Host-tanikun_session";
const BINDING = "__Host-tanikun_binding";
const RATE_KEY = base64Url(bytes(32, 0x7a));
const DOCUMENT = e2eeFixture.identifiers.document_id;
const PREFIX_CUTOFF = 3;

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
      body: { display_name: "Key State" },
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

// A device credential the Worker never returns. The route stores only its
// digest, so the test installs the digest on a row created by the repository.
async function seedDevice(account, device, fill) {
  const credential = bytes(32, fill);
  const repository = createDeviceRepository(env.DB, { now: () => Date.now() });
  await repository.createPendingDevice({
    ownerId: account.userId,
    deviceId: device.device_id,
    publicKey: device.public_key,
    recoveryPublicKey: deviceB.public_key,
    credentialDigest: await sha256(credential),
    registrationRecoveryDigest: bytes(32, fill + 1),
    credentialExpiresAt: Date.now() + 86_400_000,
  });
  return { credential: base64Url(credential) };
}

function keyStatePath(documentId = DOCUMENT) {
  return `/api/v1/sync/documents/${documentId}/key-state`;
}

function epochOneBody({ documentId = DOCUMENT, cutoff = PREFIX_CUTOFF } = {}) {
  const vectors = e2eeFixture.vectors;
  const membership = vectors.membership_self_epoch_1.wire;
  const confirmation = vectors.confirmation_epoch_1_self.wire;
  return {
    expected_cutoff: cutoff,
    roster_hash: confirmation.roster_hash,
    plaintext_prefix_digest: confirmation.plaintext_prefix_digest,
    wrap: vectors.key_envelope_self_epoch_1.record,
    membership: { ...membership, document_id: documentId },
    confirmation: {
      ...confirmation,
      document_id: documentId,
      plaintext_cutoff_seq: cutoff,
    },
  };
}

function selfRecordsFor(
  device,
  { documentId = DOCUMENT, cutoff = PREFIX_CUTOFF } = {},
) {
  const vectors = e2eeFixture.vectors;
  const wrap = {
    ...vectors.key_envelope_self_epoch_1.record,
    document_id: documentId,
    device_id: device.device_id,
    sender_device_id: device.device_id,
    sender_public_key: device.public_key,
    recipient_device_id: device.device_id,
    recipient_public_key: device.public_key,
  };
  const confirmation = {
    ...vectors.confirmation_epoch_1_self.wire,
    document_id: documentId,
    device_id: device.device_id,
    public_key: device.public_key,
  };
  const membership = {
    ...vectors.membership_self_epoch_1.wire,
    document_id: documentId,
    device_id: device.device_id,
    public_key: device.public_key,
  };
  return {
    expected_cutoff: cutoff,
    roster_hash: confirmation.roster_hash,
    plaintext_prefix_digest: confirmation.plaintext_prefix_digest,
    wrap,
    membership,
    confirmation,
  };
}

async function call(
  account,
  {
    method = "GET",
    body,
    device,
    environment = sessionEnv(),
    documentId = DOCUMENT,
  },
) {
  const response = await handleApiRequest(
    request(keyStatePath(documentId), {
      method,
      body,
      cookie: account.cookie,
      ...(method === "POST" ? { csrf: account.csrf } : {}),
      ...(device === undefined ? {} : { device }),
    }),
    environment,
  );
  return response;
}

async function seedAccountDocument(
  account,
  { noneRows = PREFIX_CUTOFF, aesRows = 0, documentId = DOCUMENT } = {},
) {
  // Registration provisions the account's one document. Replace that empty
  // row with the fixture document and its retained plaintext prefix so the
  // sealed-prefix cutoff matches the fixture vectors.
  await env.DB.prepare("DELETE FROM documents WHERE owner_id = ?1")
    .bind(account.userId)
    .run();
  await seedDocument({
    owner: account.userId,
    document: documentId,
    noneRows,
    aesRows,
    lastSeq: noneRows + aesRows,
  });
}

let deviceCounter = 0x11;

async function initialize(account, options = {}) {
  const device = options.device ?? deviceA;
  const credential =
    options.credential ??
    (await seedDevice(account, device, (deviceCounter += 7)));
  const response = await call(account, {
    method: "POST",
    body: options.body ?? epochOneBody(options),
    device: credential.credential,
    environment: options.environment,
    documentId: options.documentId ?? DOCUMENT,
  });
  return { response, credential };
}

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

describe("Phase 6 key-state routes", () => {
  it("initializes epoch 1, returns only the caller's records, and reads the committed state", async () => {
    const alice = await registerAccount({ idFill: 0x21 });
    await seedAccountDocument(alice);
    const { response, credential } = await initialize(alice);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      status: "initialized",
      key_state: {
        document_id: DOCUMENT,
        active_key_version: 1,
        plaintext_cutoff_seq: PREFIX_CUTOFF,
        write_paused: false,
        pending_cutover: false,
        rotation_id: "",
      },
      epoch: { document_id: DOCUMENT, key_version: 1, share_count: 1 },
    });
    expect(body.wrap.device_id).toBe(deviceA.device_id);
    expect(body.confirmation.mac).toBe(
      e2eeFixture.vectors.confirmation_epoch_1_self.wire.mac,
    );

    const read = await call(alice, { device: credential.credential });
    expect(read.status).toBe(200);
    const readBody = await read.json();
    expect(readBody.key_state).toEqual(body.key_state);
    expect(readBody.epochs).toHaveLength(1);
    expect(readBody.wraps.map((wrap) => wrap.device_id)).toEqual([
      deviceA.device_id,
    ]);
    expect(readBody.memberships).toHaveLength(1);
    expect(readBody.confirmations).toHaveLength(1);
    expect(readBody.transitions).toEqual([]);
  });

  it("returns 200 read-back for the exact retry even after the confirmation set is reissued", async () => {
    const alice = await registerAccount({ idFill: 0x22 });
    await seedAccountDocument(alice);
    const device = deviceA;
    const credential = await seedDevice(alice, device, 0x31);
    const body = epochOneBody();
    const first = await call(alice, {
      method: "POST",
      body,
      device: credential.credential,
    });
    expect(first.status).toBe(200);
    const committed = await first.json();

    // A later enrollment reissues the confirmation set. The operation identity
    // is the self wrap plus membership, so the exact retry still read-backs.
    await env.DB.prepare(
      "UPDATE key_confirmations SET mac = ?2 WHERE document_id = ?1 AND key_version = 1 AND device_id = ?3",
    )
      .bind(DOCUMENT, bytes(32, 0x7e), device.device_id)
      .run();
    const retry = await call(alice, {
      method: "POST",
      body,
      device: credential.credential,
    });
    expect(retry.status).toBe(200);
    const repeated = await retry.json();
    expect(repeated.status).toBe("read_back");
    expect(repeated.key_state).toEqual(committed.key_state);
    expect(repeated.confirmation.mac).not.toEqual(committed.confirmation.mac);
  });

  it("returns key_state_conflict with the current state when another device's epoch 1 won", async () => {
    const alice = await registerAccount({ idFill: 0x23 });
    await seedAccountDocument(alice);
    const winner = await initialize(alice, { device: deviceA });
    expect(winner.response.status).toBe(200);
    const current = (await winner.response.json()).key_state;

    const loserCredential = await seedDevice(alice, deviceB, 0x41);
    const loserBody = selfRecordsFor(deviceB);
    const loser = await call(alice, {
      method: "POST",
      body: loserBody,
      device: loserCredential.credential,
    });
    expect(loser.status).toBe(409);
    expect(await loser.json()).toEqual({
      error: { code: "key_state_conflict" },
      key_state: current,
    });

    // The loser stays pending and commits no second row.
    const row = await queryFirst(
      "SELECT state FROM devices WHERE device_id = ?1",
      deviceB.device_id,
    );
    expect(row.state).toBe("pending");
    expect(
      (await queryFirst("SELECT COUNT(*) AS count FROM document_key_state"))
        .count,
    ).toBe(1);
    expect(
      (
        await queryFirst(
          "SELECT COUNT(*) AS count FROM device_key_envelopes WHERE device_id = ?1",
          deviceB.device_id,
        )
      ).count,
    ).toBe(0);
  });

  it("returns cutoff_conflict with the current cutoff for a stale expected cutoff", async () => {
    const bob = await registerAccount({ idFill: 0x24 });
    await seedAccountDocument(bob, { noneRows: 2 });
    const credential = await seedDevice(bob, deviceA, 0x51);
    const response = await call(bob, {
      method: "POST",
      body: epochOneBody({ cutoff: 3 }),
      device: credential.credential,
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: { code: "cutoff_conflict" },
      cutoff: 2,
    });
  });

  it("fails closed with temporarily_unavailable when an AES row exists without key state", async () => {
    const alice = await registerAccount({ idFill: 0x25 });
    await seedAccountDocument(alice, { noneRows: 3, aesRows: 1 });
    const credential = await seedDevice(alice, deviceA, 0x61);
    const response = await call(alice, {
      method: "POST",
      body: epochOneBody({ cutoff: 4 }),
      device: credential.credential,
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: { code: "temporarily_unavailable" },
    });
  });

  it("distinguishes malformed ids (400) from missing and foreign ids (404)", async () => {
    const alice = await registerAccount({ idFill: 0x26 });
    const bob = await registerAccount({ idFill: 0x27 });
    const foreignDocument = "55555555-5555-4555-8555-555555555555";
    await seedAccountDocument(alice);
    await seedAccountDocument(bob, { documentId: foreignDocument });
    const credential = await seedDevice(alice, deviceA, 0x71);

    const malformed = await call(alice, {
      device: credential.credential,
      documentId: "not-a-uuid",
    });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({
      error: { code: "malformed_request" },
    });

    const missing = await call(alice, {
      device: credential.credential,
      documentId: "33333333-3333-4333-8333-333333333333",
    });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: { code: "not_found" } });

    // Bob's document exists but is not Alice's.
    const foreign = await call(alice, {
      device: credential.credential,
      documentId: foreignDocument,
    });
    expect(foreign.status).toBe(404);
  });

  it("requires a current device credential and rejects a pending device read", async () => {
    const alice = await registerAccount({ idFill: 0x28 });
    await seedAccountDocument(alice);
    const credential = await seedDevice(alice, deviceA, 0x81);

    for (const presented of [undefined, "short", base64Url(bytes(32, 0xfe))]) {
      const response = await call(alice, { device: presented });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: { code: "device_session_invalid" },
      });
    }
    // The valid credential on a still-pending device cannot read key state.
    const pending = await call(alice, { device: credential.credential });
    expect(pending.status).toBe(403);
    expect(await pending.json()).toEqual({
      error: { code: "device_session_invalid" },
    });
  });

  it("lets a revoked device read its committed key state but not initialize", async () => {
    const alice = await registerAccount({ idFill: 0x29 });
    await seedAccountDocument(alice);
    const { response, credential } = await initialize(alice);
    expect(response.status).toBe(200);
    const committed = (await response.json()).key_state;

    const now = Date.now();
    const repository = createDeviceRepository(env.DB, { now: () => now });
    await repository.markDeviceRevoked(alice.userId, deviceA.device_id, {
      revokedAt: now,
      revokedAtKeyVersion: 1,
    });
    const read = await call(alice, { device: credential.credential });
    expect(read.status).toBe(200);
    expect((await read.json()).key_state).toEqual(committed);

    const retry = await call(alice, {
      method: "POST",
      body: epochOneBody(),
      device: credential.credential,
    });
    expect(retry.status).toBe(403);
    expect(await retry.json()).toEqual({
      error: { code: "device_revoked" },
    });

    const bob = await registerAccount({ idFill: 0x2a });
    const bobDocument = "66666666-6666-4666-8666-666666666666";
    await seedAccountDocument(bob, { documentId: bobDocument });
    const bobCredential = await seedDevice(bob, deviceB, 0x91);
    const repository2 = createDeviceRepository(env.DB, { now: () => now });
    await repository2.markDeviceActive(bob.userId, deviceB.device_id, {
      activatedAt: Date.now() + 1,
    });
    await repository2.markDeviceRevoked(bob.userId, deviceB.device_id, {
      revokedAt: Date.now() + 2,
      revokedAtKeyVersion: 1,
    });
    const denied = await call(bob, {
      method: "POST",
      body: selfRecordsFor(deviceB, { documentId: bobDocument }),
      device: bobCredential.credential,
      documentId: bobDocument,
    });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({
      error: { code: "device_revoked" },
    });
    // A revoked device keeps its GET read but cannot use the active read-back.
    const revokedRead = await call(bob, {
      device: bobCredential.credential,
      documentId: bobDocument,
    });
    expect(revokedRead.status).toBe(200);
  });

  it("rejects an expired or foreign device credential and leaks no other wrap", async () => {
    const alice = await registerAccount({ idFill: 0x2d });
    await seedAccountDocument(alice);
    const credential = await seedDevice(alice, deviceA, 0xa1);
    await env.DB.prepare(
      "UPDATE devices SET created_at = 1, credential_expires_at = 2 WHERE device_id = ?1",
    )
      .bind(deviceA.device_id)
      .run();
    for (const method of ["GET", "POST"]) {
      const response = await call(alice, {
        method,
        ...(method === "POST" ? { body: epochOneBody() } : {}),
        device: credential.credential,
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: { code: "device_session_invalid" },
      });
    }

    // A current credential from another account is foreign to this document.
    const bob = await registerAccount({ idFill: 0x2e });
    await seedAccountDocument(bob, {
      documentId: "77777777-7777-4777-8777-777777777777",
    });
    const bobCredential = await seedDevice(bob, deviceB, 0xb1);
    await env.DB.prepare(
      "UPDATE devices SET credential_expires_at = ?2 WHERE device_id = ?1",
    )
      .bind(deviceB.device_id, Date.now() + 86_400_000)
      .run();
    for (const method of ["GET", "POST"]) {
      const response = await call(alice, {
        method,
        ...(method === "POST" ? { body: epochOneBody() } : {}),
        device: bobCredential.credential,
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: { code: "device_session_invalid" },
      });
    }
  });

  it("returns only the calling device's wrap when two devices have wraps", async () => {
    const alice = await registerAccount({ idFill: 0x2f });
    await seedAccountDocument(alice);
    const { response, credential } = await initialize(alice);
    expect(response.status).toBe(200);
    await seedDevice(alice, deviceB, 0xc1);
    await createKeyEnvelopeRepository(env.DB).addKeyEnvelope(
      alice.userId,
      DOCUMENT,
      selfWrap(deviceB, { document_id: DOCUMENT }),
    );
    const read = await call(alice, { device: credential.credential });
    expect(read.status).toBe(200);
    const body = await read.json();
    expect(body.wraps).toHaveLength(1);
    expect(body.wraps[0].device_id).toBe(deviceA.device_id);
    expect(JSON.stringify(body)).not.toContain(deviceB.device_id);
  });

  it("rejects missing CSRF, recent auth, JSON media type, query, and body shape", async () => {
    const alice = await registerAccount({ idFill: 0x2b });
    await seedAccountDocument(alice);
    const credential = await seedDevice(alice, deviceA, 0xa1);

    const noCsrf = await handleApiRequest(
      request(keyStatePath(), {
        method: "POST",
        body: epochOneBody(),
        cookie: alice.cookie,
        device: credential.credential,
      }),
      sessionEnv(),
    );
    expect(noCsrf.status).toBe(403);
    expect(await noCsrf.json()).toEqual({
      error: { code: "csrf_forbidden" },
    });

    const notJson = await handleApiRequest(
      new Request(`${ORIGIN}${keyStatePath()}`, {
        method: "POST",
        headers: {
          Origin: ORIGIN,
          Cookie: alice.cookie,
          "X-CSRF-Token": alice.csrf,
          "X-Tanikun-Device": credential.credential,
          "Content-Type": "text/plain",
        },
        body: "{}",
      }),
      sessionEnv(),
    );
    expect(notJson.status).toBe(415);

    await env.DB.prepare(
      "UPDATE sessions SET recent_auth_at = NULL WHERE user_id = ?1",
    )
      .bind(alice.userId)
      .run();
    const stale = await call(alice, {
      method: "POST",
      body: epochOneBody(),
      device: credential.credential,
    });
    expect(stale.status).toBe(403);
    expect(await stale.json()).toEqual({
      error: { code: "recent_auth_required" },
    });
    await env.DB.prepare(
      "UPDATE sessions SET recent_auth_at = ?2 WHERE user_id = ?1",
    )
      .bind(alice.userId, Date.now())
      .run();

    const query = await handleApiRequest(
      request(`${keyStatePath()}?x=1`, {
        cookie: alice.cookie,
        device: credential.credential,
      }),
      sessionEnv(),
    );
    expect(query.status).toBe(400);

    const wrongShape = await call(alice, {
      method: "POST",
      body: { ...epochOneBody(), extra: true },
      device: credential.credential,
    });
    expect(wrongShape.status).toBe(400);
    expect(await wrongShape.json()).toEqual({
      error: { code: "malformed_request" },
    });
  });

  it("maps a public-key mismatch on the epoch-1 self records to 409", async () => {
    const alice = await registerAccount({ idFill: 0x31 });
    await seedAccountDocument(alice);
    const credential = await seedDevice(alice, deviceA, 0xd1);
    const body = epochOneBody();
    body.wrap = {
      ...body.wrap,
      sender_public_key: deviceB.public_key,
      recipient_public_key: deviceB.public_key,
    };
    const response = await call(alice, {
      method: "POST",
      body,
      device: credential.credential,
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: { code: "device_key_conflict" },
    });
    expect(
      (await queryFirst("SELECT COUNT(*) AS count FROM document_key_state"))
        .count,
    ).toBe(0);
  });

  it("limits epoch-1 initialization to five attempts per account per hour", async () => {
    const alice = await registerAccount({ idFill: 0x30 });
    await seedAccountDocument(alice);
    const credential = await seedDevice(alice, deviceA, 0xf1);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const conflict = await call(alice, {
        method: "POST",
        body: epochOneBody({ cutoff: 9 }),
        device: credential.credential,
      });
      expect(conflict.status).toBe(409);
      expect((await conflict.json()).error.code).toBe("cutoff_conflict");
    }
    const limited = await call(alice, {
      method: "POST",
      body: epochOneBody({ cutoff: 9 }),
      device: credential.credential,
    });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toMatch(/^[0-9]+$/u);
    expect(await limited.json()).toEqual({ error: { code: "rate_limited" } });
    expect(
      (await queryFirst("SELECT COUNT(*) AS count FROM document_key_state"))
        .count,
    ).toBe(0);
  });

  it("closes the route with an indistinguishable 404 when the Phase 6 gate is off", async () => {
    const alice = await registerAccount({ idFill: 0x2c });
    await seedAccountDocument(alice);
    const credential = await seedDevice(alice, deviceA, 0xb1);
    const closed = sessionEnv({ PHASE6_DEVICE_GATE: undefined });

    const get = await call(alice, {
      device: credential.credential,
      environment: closed,
    });
    expect(get.status).toBe(404);
    expect(await get.json()).toEqual({ error: { code: "not_found" } });

    const post = await call(alice, {
      method: "POST",
      body: epochOneBody(),
      device: credential.credential,
      environment: closed,
    });
    expect(post.status).toBe(404);
    expect(await post.json()).toEqual({ error: { code: "not_found" } });
    // A wrong Origin keeps the active mode's ordinary unknown-route parity:
    // 403 while the gate is open, and the same 403 while it is closed.
    for (const environment of [sessionEnv(), closed]) {
      const wrongOrigin = await handleApiRequest(
        request(keyStatePath(), {
          cookie: alice.cookie,
          device: credential.credential,
          origin: "https://evil.example",
        }),
        environment,
      );
      expect(wrongOrigin.status).toBe(403);
      expect(await wrongOrigin.json()).toEqual({
        error: { code: "origin_forbidden" },
      });
    }
    expect(
      (await queryFirst("SELECT COUNT(*) AS count FROM document_key_state"))
        .count,
    ).toBe(0);
  });
});

function changesPath(documentId = DOCUMENT) {
  return `/api/v1/sync/documents/${documentId}/changes`;
}

function aesEnvelope(changeId, nonceFill) {
  return {
    document_id: DOCUMENT,
    change_id: changeId,
    envelope_version: 1,
    payload_encoding: "base64",
    crypto_algorithm: "AES-256-GCM",
    key_version: 1,
    nonce: btoa(String.fromCharCode(...bytes(12, nonceFill))),
    aad: {
      api_version: 1,
      document_id: DOCUMENT,
      change_id: changeId,
      envelope_version: 1,
      key_version: 1,
    },
    payload: "AAAAAAAAAAAAAAAAAAAAAAA=",
  };
}

describe("Phase 6 session sync policy routes", () => {
  it("requires key state for every session append and then accepts AES only", async () => {
    const alice = await registerAccount({ idFill: 0x2d });
    await seedAccountDocument(alice, { noneRows: 1 });
    const credential = await seedDevice(alice, deviceA, 0xc1);

    const before = await handleApiRequest(
      request(changesPath(), {
        method: "POST",
        body: { changes: [aesEnvelope("a".repeat(64), 0x31)] },
        cookie: alice.cookie,
        csrf: alice.csrf,
      }),
      sessionEnv(),
    );
    expect(before.status).toBe(409);
    expect(await before.json()).toEqual({
      error: { code: "key_not_initialized" },
    });

    expect(
      (
        await call(alice, {
          method: "POST",
          body: epochOneBody({ cutoff: 1 }),
          device: credential.credential,
        })
      ).status,
    ).toBe(200);

    const none = await handleApiRequest(
      request(changesPath(), {
        method: "POST",
        body: {
          changes: [
            {
              document_id: DOCUMENT,
              change_id: "b".repeat(64),
              envelope_version: 1,
              payload_encoding: "base64",
              crypto_algorithm: "none",
              key_version: 0,
              nonce: null,
              aad: {
                api_version: 1,
                document_id: DOCUMENT,
                change_id: "b".repeat(64),
                envelope_version: 1,
                key_version: 0,
              },
              payload: "AQIDBA==",
            },
          ],
        },
        cookie: alice.cookie,
        csrf: alice.csrf,
      }),
      sessionEnv(),
    );
    expect(none.status).toBe(409);
    expect(await none.json()).toEqual({
      error: { code: "plaintext_not_allowed" },
    });

    const accepted = await handleApiRequest(
      request(changesPath(), {
        method: "POST",
        body: { changes: [aesEnvelope("c".repeat(64), 0x32)] },
        cookie: alice.cookie,
        csrf: alice.csrf,
      }),
      sessionEnv(),
    );
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ cursor: 2 });
  });

  it("never returns a post-cutoff plaintext row in a session pull page", async () => {
    const alice = await registerAccount({ idFill: 0x2e });
    await seedAccountDocument(alice, { noneRows: 1 });
    const credential = await seedDevice(alice, deviceA, 0xd1);
    expect(
      (
        await call(alice, {
          method: "POST",
          body: epochOneBody({ cutoff: 1 }),
          device: credential.credential,
        })
      ).status,
    ).toBe(200);

    const envelope = {
      document_id: DOCUMENT,
      change_id: "d".repeat(64),
      envelope_version: 1,
      payload_encoding: "base64",
      crypto_algorithm: "none",
      key_version: 0,
      nonce: null,
      aad: {
        api_version: 1,
        document_id: DOCUMENT,
        change_id: "d".repeat(64),
        envelope_version: 1,
        key_version: 0,
      },
      payload: "AQIDBA==",
    };
    const canonical = new TextEncoder().encode(
      JSON.stringify([
        DOCUMENT,
        envelope.change_id,
        1,
        "base64",
        "none",
        0,
        null,
        [1, DOCUMENT, envelope.change_id, 1, 0],
        envelope.payload,
      ]),
    );
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO changes (document_id, seq, change_id, payload, envelope_version, crypto_alg, key_version, nonce, envelope, created_at) VALUES (?1, 2, ?2, x'01020304', 1, 'none', 0, NULL, ?3, 1)",
      ).bind(DOCUMENT, envelope.change_id, canonical),
      env.DB.prepare("UPDATE documents SET last_seq = 2 WHERE id = ?1").bind(
        DOCUMENT,
      ),
    ]);

    const pulled = await handleApiRequest(
      request(`${changesPath()}?after=0&limit=100`, {
        cookie: alice.cookie,
      }),
      sessionEnv(),
    );
    expect(pulled.status).toBe(409);
    expect(await pulled.json()).toEqual({
      error: { code: "plaintext_not_allowed" },
    });

    // At or below the cutoff the retained plaintext page is still readable.
    await env.DB.prepare("UPDATE documents SET last_seq = 1 WHERE id = ?1")
      .bind(DOCUMENT)
      .run();
    await env.DB.prepare(
      "DELETE FROM changes WHERE document_id = ?1 AND seq = 2",
    )
      .bind(DOCUMENT)
      .run();
    const prefix = await handleApiRequest(
      request(`${changesPath()}?after=0&limit=100`, {
        cookie: alice.cookie,
      }),
      sessionEnv(),
    );
    expect(prefix.status).toBe(200);
    expect((await prefix.json()).changes).toHaveLength(1);
  });

  it("keeps the 413 ciphertext and batch body backstops", async () => {
    const alice = await registerAccount({ idFill: 0x2f });
    await seedAccountDocument(alice, { noneRows: 1 });
    const credential = await seedDevice(alice, deviceA, 0xe1);
    expect(
      (
        await call(alice, {
          method: "POST",
          body: epochOneBody({ cutoff: 1 }),
          device: credential.credential,
        })
      ).status,
    ).toBe(200);

    const oversized = {
      ...aesEnvelope("e".repeat(64), 0x41),
      payload: btoa("x".repeat(262145)),
    };
    const tooLarge = await handleApiRequest(
      request(changesPath(), {
        method: "POST",
        body: { changes: [oversized] },
        cookie: alice.cookie,
        csrf: alice.csrf,
      }),
      sessionEnv(),
    );
    expect(tooLarge.status).toBe(413);
    expect(await tooLarge.json()).toEqual({
      error: { code: "request_too_large" },
    });

    const maximum = {
      ...aesEnvelope("f".repeat(64), 0x42),
      payload: btoa("x".repeat(262144)),
    };
    const batch = Array.from({ length: 20 }, (_, index) => ({
      ...maximum,
      change_id: `${index.toString(16).padStart(2, "0")}${"0".repeat(62)}`,
      aad: {
        ...maximum.aad,
        change_id: `${index.toString(16).padStart(2, "0")}${"0".repeat(62)}`,
      },
    }));
    const capped = await handleApiRequest(
      request(changesPath(), {
        method: "POST",
        body: { changes: batch },
        cookie: alice.cookie,
        csrf: alice.csrf,
      }),
      sessionEnv(),
    );
    expect(capped.status).toBe(413);
    expect(await capped.json()).toEqual({
      error: { code: "request_too_large" },
    });
  });
});

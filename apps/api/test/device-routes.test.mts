import { applyD1Migrations, env, reset } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import * as e2ee from "../../../packages/sync-contract/e2ee.mjs";
import { handleApiRequest } from "../http/api.mjs";
import { createDeviceRepository } from "../repositories/devices.mjs";
import { deriveCsrfToken } from "../webauthn/session-material.mjs";
import { base64Url, bytes, fakeClock, queryFirst } from "./auth-fixtures.mts";
import {
  buildRegistrationResponse,
  createCredential,
} from "./webauthn-ceremony-fixtures.mjs";

const ORIGIN = "https://localhost:4300";
const SESSION = "__Host-tanikun_session";
const BINDING = "__Host-tanikun_binding";
const RATE_KEY = base64Url(bytes(32, 0x7a));
const NOW = 1_767_225_600_000;
const DAY = 24 * 60 * 60 * 1000;
const YEAR = 365 * DAY;

function deviceEnv(overrides = {}) {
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

function devEnv(overrides = {}) {
  return {
    DB: env.DB,
    AUTH_MODE: "dev_bearer",
    APP_ENV: "local",
    DEV_AUTH: "true",
    DEV_AUTH_IDENTITIES: JSON.stringify({
      "local-fixture-token-alice": "dev-alice",
      "local-fixture-token-bob": "dev-bob",
    }),
    AUTH_ORIGIN: undefined,
    RP_ID: undefined,
    AUTH_RATE_LIMIT_KEY: undefined,
    TEST_NEW_DOCUMENT_ID: undefined,
    PHASE6_DEVICE_GATE: undefined,
    ...overrides,
  };
}

function makeDependencies(clock) {
  let sequence = 0;
  const next = (length) => () => bytes(length, (0x31 + sequence++) & 0xff);
  return {
    now: clock.now,
    newCredential: next(32),
    newRotationId: next(16),
    // The auth repository expects a canonical base64url string, while the
    // device recovery options generator returns raw bytes.
    newChallengeId: () => base64Url(next(16)()),
    newDeviceChallengeId: next(16),
    newChallenge: next(32),
    newRecoveryId: next(16),
  };
}

function request(
  path,
  {
    method = "GET",
    body,
    cookie,
    csrf,
    device,
    origin = ORIGIN,
    headers = {},
  } = {},
) {
  const requestHeaders = new Headers(headers);
  if (origin !== null) requestHeaders.set("Origin", origin);
  if (cookie !== undefined) requestHeaders.set("Cookie", cookie);
  if (csrf !== undefined) requestHeaders.set("X-CSRF-Token", csrf);
  if (device !== undefined) requestHeaders.set("X-Tanikun-Device", device);
  if (body !== undefined)
    requestHeaders.set("Content-Type", "application/json");
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers: requestHeaders,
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

async function registerAccount(
  accountEnv,
  dependencies,
  { idFill = 1, displayName = "Alice Example" } = {},
) {
  const optionsResponse = await handleApiRequest(
    request("/api/v1/auth/register/options", {
      method: "POST",
      body: { display_name: displayName },
    }),
    accountEnv,
    dependencies,
  );
  expect(optionsResponse.status).toBe(200);
  const options = await optionsResponse.json();
  const binding = cookieValue(optionsResponse, BINDING);
  expect(binding).toHaveLength(43);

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
      body: {
        challenge_id: options.challenge_id,
        credential: registration,
      },
      cookie: `${BINDING}=${binding}`,
    }),
    accountEnv,
    dependencies,
  );
  expect(verifyResponse.status).toBe(200);
  const verifyBody = await verifyResponse.json();
  const session = cookieValue(verifyResponse, SESSION);
  expect(session).toHaveLength(43);
  return {
    cookie: `${SESSION}=${session}; ${BINDING}=${binding}`,
    csrf: verifyBody.session.csrf_token,
    handle: verifyBody.session.account.handle,
    userId: await ownerIdFor(verifyBody.session.account.handle),
  };
}

async function ownerIdFor(handle) {
  return (await queryFirst("SELECT id FROM users WHERE handle = ?1", handle))
    .id;
}

async function bootstrap(account, dependencies) {
  const response = await handleApiRequest(
    request("/api/v1/sync/document", {
      method: "POST",
      cookie: account.cookie,
      csrf: account.csrf,
    }),
    deviceEnv(),
    dependencies,
  );
  expect(response.status).toBe(200);
  return (await response.json()).document_id;
}

function deviceRequest(account, documentId, action = "", options = {}) {
  const device = options.deviceId;
  const suffix = device === undefined ? "" : `/${device}`;
  const leaf = action === "" ? "" : `/${action}`;
  return request(
    `/api/v1/sync/documents/${documentId}/devices${suffix}${leaf}`,
    {
      cookie: account.cookie,
      ...(options.method === "POST" || options.body !== undefined
        ? { csrf: account.csrf }
        : {}),
      ...options,
    },
  );
}

async function callDevice(
  account,
  documentId,
  action,
  options = {},
  dependencies,
  environment = deviceEnv(),
) {
  return handleApiRequest(
    deviceRequest(account, documentId, action, options),
    environment,
    dependencies,
  );
}

async function newDeviceMaterial() {
  const devicePair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveKey", "deriveBits"],
  );
  const deviceJwk = await crypto.subtle.exportKey("jwk", devicePair.publicKey);
  const publicKey = { crv: "P-256", x: deviceJwk.x, y: deviceJwk.y };
  const digest = await crypto.subtle.digest(
    "SHA-256",
    e2ee.encodeDeviceIdPreimage({ public_key: publicKey }),
  );
  const recoveryPair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const recoveryJwk = await crypto.subtle.exportKey(
    "jwk",
    recoveryPair.publicKey,
  );
  return {
    deviceId: e2ee.encodeBase64Url(new Uint8Array(digest)),
    publicKey,
    recoveryPublicKey: {
      crv: "P-256",
      x: recoveryJwk.x,
      y: recoveryJwk.y,
    },
    recoveryPrivateKey: recoveryPair.privateKey,
  };
}

async function registerDevice(
  account,
  documentId,
  dependencies,
  {
    material,
    recoveryFill = 0x51,
    environment = deviceEnv(),
    withBootstrap = true,
  } = {},
) {
  const keys = material ?? (await newDeviceMaterial());
  const body = {
    device_id: keys.deviceId,
    public_key: keys.publicKey,
    recovery_public_key: keys.recoveryPublicKey,
    ...(withBootstrap
      ? { registration_recovery: base64Url(bytes(32, recoveryFill)) }
      : {}),
  };
  const response = await callDevice(
    account,
    documentId,
    "",
    { method: "POST", body },
    dependencies,
    environment,
  );
  return { keys, response };
}

async function responseSnapshot(response) {
  return {
    status: response.status,
    body: await response.text(),
    headers: [...response.headers].toSorted(),
  };
}

async function sessionDigestFor(account) {
  const match = /__Host-tanikun_session=([A-Za-z0-9_-]{43})/u.exec(
    account.cookie,
  );
  const token = e2ee.decodeBase64Url(match[1], 32);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", token));
}

function expectRateLimited(response) {
  expect(response.status).toBe(429);
  expect(response.headers.get("Retry-After")).toMatch(/^[0-9]+$/u);
}

async function deviceRow(deviceId) {
  return queryFirst("SELECT * FROM devices WHERE device_id = ?1", deviceId);
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", value);
  return base64Url(new Uint8Array(digest));
}

async function activateDevice(userId, deviceId, clock, now = clock.current()) {
  const repository = createDeviceRepository(env.DB, { now: () => now });
  return repository.markDeviceActive(userId, deviceId, { activatedAt: now });
}

async function revokeDevice(userId, deviceId, clock) {
  const now = clock.current();
  const repository = createDeviceRepository(env.DB, { now: () => now });
  return repository.markDeviceRevoked(userId, deviceId, {
    revokedAt: now,
    revokedAtKeyVersion: 1,
  });
}

async function setCredentialExpiry(deviceId, expiresAt) {
  await env.DB.prepare(
    "UPDATE devices SET credential_expires_at = ?2 WHERE device_id = ?1",
  )
    .bind(deviceId, expiresAt)
    .run();
}

async function refreshRecentAuth(userId, clock) {
  await env.DB.prepare(
    "UPDATE sessions SET recent_auth_at = ?2 WHERE user_id = ?1",
  )
    .bind(userId, clock.current())
    .run();
}

// A second live session for the same account: same owner, different session
// digest. It proves a renewal candidate is bound to the session that staged it.
async function addSession(account, clock, fill) {
  const token = bytes(32, fill);
  const digest = await crypto.subtle.digest("SHA-256", token);
  const csrfBytes = await deriveCsrfToken(token);
  const csrfDigest = await crypto.subtle.digest("SHA-256", csrfBytes);
  const now = clock.current();
  await env.DB.prepare(
    "INSERT INTO sessions (digest, user_id, csrf_digest, created_at, last_seen_at, expires_at, idle_expires_at, recent_auth_at) VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?6, ?4)",
  )
    .bind(
      new Uint8Array(digest),
      account.userId,
      new Uint8Array(csrfDigest),
      now,
      now + 12 * 60 * 60 * 1000,
      now + 30 * 60 * 1000,
    )
    .run();
  return {
    ...account,
    cookie: `${SESSION}=${base64Url(token)}`,
    csrf: base64Url(new Uint8Array(csrfBytes)),
  };
}

async function signRecovery(material, handle, deviceId, challenge) {
  const preimage = e2ee.encodeDeviceRecoveryPreimage({
    account_handle: handle,
    device_id: deviceId,
    challenge,
  });
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      material.recoveryPrivateKey,
      preimage,
    ),
  );
  return base64Url(signature);
}

async function recoveryOptions(account, documentId, deviceId, dependencies) {
  return callDevice(
    account,
    documentId,
    "recovery/options",
    { method: "POST", deviceId },
    dependencies,
  );
}

async function recoveryVerify(
  account,
  documentId,
  deviceId,
  body,
  dependencies,
) {
  return callDevice(
    account,
    documentId,
    "recovery/verify",
    { method: "POST", deviceId, body },
    dependencies,
  );
}

async function recoveryConfirm(
  account,
  documentId,
  deviceId,
  body,
  dependencies,
) {
  return callDevice(
    account,
    documentId,
    "recovery/confirm",
    { method: "POST", deviceId, body },
    dependencies,
  );
}

async function completeRecovery(account, documentId, material, dependencies) {
  const options = await recoveryOptions(
    account,
    documentId,
    material.keys.deviceId,
    dependencies,
  );
  expect(options.status).toBe(200);
  const issued = await options.json();
  const signature = await signRecovery(
    material.keys,
    account.handle,
    material.keys.deviceId,
    issued.challenge,
  );
  const verified = await recoveryVerify(
    account,
    documentId,
    material.keys.deviceId,
    { challenge_id: issued.challenge_id, signature },
    dependencies,
  );
  expect(verified.status).toBe(200);
  const candidate = await verified.json();
  const confirmed = await recoveryConfirm(
    account,
    documentId,
    material.keys.deviceId,
    {
      recovery_id: candidate.recovery_id,
      credential: candidate.credential,
    },
    dependencies,
  );
  return { options: issued, candidate, confirmed };
}

async function activeDevice() {
  const { account, documentId, dependencies, clock } = context;
  const registered = await registerDevice(account, documentId, dependencies);
  const issued = await registered.response.json();
  await activateDevice(account.userId, registered.keys.deviceId, clock);
  return { ...registered, issued };
}

async function activeRenewableDevice() {
  const { account, documentId, dependencies, clock } = context;
  const registered = await registerDevice(account, documentId, dependencies);
  const issued = await registered.response.json();
  await activateDevice(account.userId, registered.keys.deviceId, clock);
  await setCredentialExpiry(
    registered.keys.deviceId,
    clock.current() + 20 * DAY,
  );
  return { ...registered, issued };
}

const WIRE_KEYS = [
  "device_id",
  "created_at",
  "state",
  "activated_at",
  "revoked_at",
  "credential_expires_at",
];

let context;

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  const clock = fakeClock(NOW);
  const dependencies = makeDependencies(clock);
  const accountEnv = deviceEnv();
  const account = await registerAccount(accountEnv, dependencies);
  const documentId = await bootstrap(account, dependencies);
  context = { clock, dependencies, accountEnv, account, documentId };
});

describe("Phase 6 device registration and listing", () => {
  it("registers a pending device once and returns a one-time credential", async () => {
    const { account, documentId, dependencies, clock } = context;
    const { keys, response } = await registerDevice(
      account,
      documentId,
      dependencies,
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.device).toEqual({
      device_id: keys.deviceId,
      created_at: clock.current(),
      state: "pending",
      activated_at: null,
      revoked_at: null,
      credential_expires_at: clock.current() + YEAR,
    });
    e2ee.validateDeviceCredential(body.credential);

    const row = await deviceRow(keys.deviceId);
    expect(row.owner_id).toBe(account.userId);
    expect(row.state).toBe("pending");
    expect(row.created_at).toBe(clock.current());
    expect(row.activated_at).toBeNull();
    expect(row.revoked_at).toBeNull();
    expect(base64Url(new Uint8Array(row.credential_digest))).toBe(
      await sha256Hex(e2ee.decodeBase64Url(body.credential, 32)),
    );
    expect(row.registration_recovery_digest).not.toBeNull();
  });

  it("never recomputes the device identifier from the public key", async () => {
    const { account, documentId, dependencies } = context;
    const keys = await newDeviceMaterial();
    const mismatchedId = base64Url(bytes(32, 0x7e));
    const response = await callDevice(
      account,
      documentId,
      "",
      {
        method: "POST",
        body: {
          device_id: mismatchedId,
          public_key: keys.publicKey,
          recovery_public_key: keys.recoveryPublicKey,
          registration_recovery: base64Url(bytes(32, 0x52)),
        },
      },
      dependencies,
    );
    expect(response.status).toBe(200);
    expect((await response.json()).device.device_id).toBe(mismatchedId);
  });

  it("refuses a plain session-only re-registration of an existing row", async () => {
    const { account, documentId, dependencies, clock } = context;
    const { keys } = await registerDevice(account, documentId, dependencies);
    const before = await deviceRow(keys.deviceId);
    const again = await registerDevice(account, documentId, dependencies, {
      material: keys,
      recoveryFill: 0x53,
    });
    expect(again.response.status).toBe(403);
    expect(await again.response.json()).toEqual({
      error: { code: "device_session_invalid" },
    });
    const after = await deviceRow(keys.deviceId);
    expect(after.credential_digest).toEqual(before.credential_digest);
    expect(after.credential_revision).toBe(before.credential_revision);
    expect(after.credential_expires_at).toBe(before.credential_expires_at);
    expect(clock.current()).toBe(NOW);
  });

  it("re-registers the same device and key idempotently with its current credential", async () => {
    const { account, documentId, dependencies } = context;
    const { keys, response } = await registerDevice(
      account,
      documentId,
      dependencies,
    );
    const issued = await response.json();
    const row = await deviceRow(keys.deviceId);
    const again = await callDevice(
      account,
      documentId,
      "",
      {
        method: "POST",
        device: issued.credential,
        body: {
          device_id: keys.deviceId,
          public_key: keys.publicKey,
          recovery_public_key: keys.recoveryPublicKey,
          registration_recovery: base64Url(bytes(32, 0x54)),
        },
      },
      dependencies,
    );
    expect(again.status).toBe(200);
    const body = await again.json();
    expect(body.device.device_id).toBe(keys.deviceId);
    expect(Object.hasOwn(body, "credential")).toBe(false);
    const unchanged = await deviceRow(keys.deviceId);
    expect(unchanged.credential_digest).toEqual(row.credential_digest);
    expect(unchanged.credential_expires_at).toBe(row.credential_expires_at);
    expect(unchanged.credential_revision).toBe(0);
  });

  it("recovers a lost first response once with the browser bootstrap secret", async () => {
    const { account, documentId, dependencies } = context;
    const { keys } = await registerDevice(account, documentId, dependencies);
    const bootstrapSecret = base64Url(bytes(32, 0x51));
    const retry = await callDevice(
      account,
      documentId,
      "",
      {
        method: "POST",
        body: {
          device_id: keys.deviceId,
          public_key: keys.publicKey,
          recovery_public_key: keys.recoveryPublicKey,
          registration_recovery: bootstrapSecret,
        },
      },
      dependencies,
    );
    expect(retry.status).toBe(200);
    const retried = await retry.json();
    e2ee.validateDeviceCredential(retried.credential);
    const row = await deviceRow(keys.deviceId);
    expect(row.registration_recovery_digest).toBeNull();
    expect(base64Url(new Uint8Array(row.credential_digest))).toBe(
      await sha256Hex(e2ee.decodeBase64Url(retried.credential, 32)),
    );

    // The bootstrap secret is single-use: a second presentation is refused and
    // never re-issues.
    const replay = await callDevice(
      account,
      documentId,
      "",
      {
        method: "POST",
        body: {
          device_id: keys.deviceId,
          public_key: keys.publicKey,
          recovery_public_key: keys.recoveryPublicKey,
          registration_recovery: bootstrapSecret,
        },
      },
      dependencies,
    );
    expect(replay.status).toBe(403);
    expect(await replay.json()).toEqual({
      error: { code: "device_session_invalid" },
    });
  });

  it("rejects a different public key under the same identifier", async () => {
    const { account, documentId, dependencies } = context;
    const { keys } = await registerDevice(account, documentId, dependencies);
    const other = await newDeviceMaterial();
    const response = await callDevice(
      account,
      documentId,
      "",
      {
        method: "POST",
        body: {
          device_id: keys.deviceId,
          public_key: other.publicKey,
          recovery_public_key: other.recoveryPublicKey,
          registration_recovery: base64Url(bytes(32, 0x55)),
        },
      },
      dependencies,
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: { code: "device_key_conflict" },
    });
    expect(await deviceRow(keys.deviceId)).not.toBeNull();
  });

  it("caps non-revoked devices at ten without writing the rejected row", async () => {
    const { account, documentId, dependencies, clock } = context;
    const repository = createDeviceRepository(env.DB, { now: clock.now });
    for (let index = 0; index < 10; index += 1) {
      const material = await newDeviceMaterial();
      await repository.registerPendingDevice({
        ownerId: account.userId,
        deviceId: material.deviceId,
        publicKey: material.publicKey,
        recoveryPublicKey: material.recoveryPublicKey,
        credentialDigest: bytes(32, 0x60 + index),
        registrationRecoveryDigest: bytes(32, 0x70 + index),
        credentialExpiresAt: clock.current() + YEAR,
      });
    }
    const before = (
      await queryFirst(
        "SELECT COUNT(*) AS count FROM devices WHERE owner_id = ?1",
        account.userId,
      )
    ).count;
    const rejected = await registerDevice(account, documentId, dependencies);
    expect(rejected.response.status).toBe(409);
    expect(await rejected.response.json()).toEqual({
      error: { code: "device_limit_exceeded" },
    });
    const after = (
      await queryFirst(
        "SELECT COUNT(*) AS count FROM devices WHERE owner_id = ?1",
        account.userId,
      )
    ).count;
    expect(after).toBe(before);
    expect(await deviceRow(rejected.keys.deviceId)).toBeNull();
  });

  it("returns 429 with Retry-After on registration abuse", async () => {
    const { account, documentId, dependencies } = context;
    for (let index = 0; index < 10; index += 1) {
      const registered = await registerDevice(
        account,
        documentId,
        dependencies,
        { recoveryFill: 0x80 + index },
      );
      expect(registered.response.status).toBe(200);
    }
    const rejected = await registerDevice(account, documentId, dependencies, {
      recoveryFill: 0x90,
    });
    expect(rejected.response.status).toBe(429);
    expect(rejected.response.headers.get("Retry-After")).toMatch(/^[0-9]+$/u);
    expect(await rejected.response.json()).toEqual({
      error: { code: "rate_limited" },
    });
    expect(await deviceRow(rejected.keys.deviceId)).toBeNull();
  });

  it("lists only server-derivable metadata and never another account's device", async () => {
    const { account, documentId, dependencies, accountEnv, clock } = context;
    await registerDevice(account, documentId, dependencies);
    await registerDevice(account, documentId, dependencies, {
      recoveryFill: 0x56,
    });
    const list = await callDevice(account, documentId, "", {}, dependencies);
    expect(list.status).toBe(200);
    const body = await list.json();
    expect(body.devices).toHaveLength(2);
    for (const device of body.devices) {
      expect(Object.keys(device).toSorted()).toEqual(WIRE_KEYS.toSorted());
      expect(Object.hasOwn(device, "last_seen")).toBe(false);
      expect(device.state).toBe("pending");
      expect(device.activated_at).toBeNull();
      expect(device.revoked_at).toBeNull();
    }

    const bob = await registerAccount(accountEnv, dependencies, {
      idFill: 2,
      displayName: "Bob Example",
    });
    const bobDocument = await bootstrap(bob, dependencies);
    const bobList = await callDevice(bob, bobDocument, "", {}, dependencies);
    expect(bobList.status).toBe(200);
    expect((await bobList.json()).devices).toEqual([]);
    expect(clock.current()).toBe(NOW);
  });

  it("keeps foreign and missing documents indistinguishable 404", async () => {
    const { account, documentId, dependencies, accountEnv } = context;
    const bob = await registerAccount(accountEnv, dependencies, {
      idFill: 2,
      displayName: "Bob Example",
    });
    const bobDocument = await bootstrap(bob, dependencies);
    const foreign = await registerDevice(account, bobDocument, dependencies);
    expect(foreign.response.status).toBe(404);
    expect(await foreign.response.json()).toEqual({
      error: { code: "not_found" },
    });
    const missing = await registerDevice(
      account,
      "22222222-2222-4222-8222-222222222222",
      dependencies,
    );
    expect(missing.response.status).toBe(404);
    expect(await missing.response.json()).toEqual({
      error: { code: "not_found" },
    });
    expect(await deviceRow(foreign.keys.deviceId)).toBeNull();
    expect(documentId).toBeDefined();
  });

  it("treats a disabled device path exactly like an unknown route in every mode and Origin", async () => {
    const { account, documentId, dependencies } = context;
    const closedSession = deviceEnv({ PHASE6_DEVICE_GATE: undefined });
    const modes = [
      { name: "session", env: closedSession, origin: ORIGIN },
      { name: "dev_bearer", env: devEnv(), origin: "http://127.0.0.1:4300" },
      {
        name: "default",
        env: { DB: env.DB, AUTH_MODE: undefined },
        origin: ORIGIN,
      },
    ];
    const origins = [
      (mode) => mode.origin,
      () => "https://evil.example",
      () => null,
    ];
    for (const mode of modes) {
      for (const pickOrigin of origins) {
        const origin = pickOrigin(mode);
        const unknown = await handleApiRequest(
          request(`/api/v1/sync/documents/${documentId}/unknown`, {
            method: "POST",
            body: {},
            cookie: account.cookie,
            csrf: account.csrf,
            origin,
          }),
          mode.env,
          dependencies,
        );
        const device = await handleApiRequest(
          deviceRequest(account, documentId, "", {
            method: "POST",
            body: {
              device_id: base64Url(bytes(32, mode.name.length)),
              public_key: (await newDeviceMaterial()).publicKey,
              recovery_public_key: (await newDeviceMaterial())
                .recoveryPublicKey,
              registration_recovery: base64Url(bytes(32, 0x31)),
            },
            origin,
          }),
          mode.env,
          dependencies,
        );
        expect(await responseSnapshot(device)).toEqual(
          await responseSnapshot(unknown),
        );
        expect([403, 404]).toContain(unknown.status);
      }
    }
  });

  it("refuses a revoked profile presenting another device's identity", async () => {
    const { account, documentId, dependencies, clock } = context;
    const target = await registerDevice(account, documentId, dependencies);
    const revoked = await registerDevice(account, documentId, dependencies, {
      recoveryFill: 0x57,
    });
    await activateDevice(account.userId, revoked.keys.deviceId, clock);
    await revokeDevice(account.userId, revoked.keys.deviceId, clock);

    // Presenting the other device's identifier and key through a plain session
    // gains nothing: the row is active and the bootstrap proof is absent.
    const present = await registerDevice(account, documentId, dependencies, {
      material: target.keys,
      recoveryFill: 0x58,
    });
    expect(present.response.status).toBe(403);
    expect(await present.response.json()).toEqual({
      error: { code: "device_session_invalid" },
    });

    // A revoked profile's credential cannot authenticate another device's row.
    const renew = await callDevice(
      account,
      documentId,
      "renew/options",
      {
        method: "POST",
        deviceId: target.keys.deviceId,
        device: "A".repeat(43),
      },
      dependencies,
    );
    expect(renew.status).toBe(403);
    expect(await renew.json()).toEqual({
      error: { code: "device_session_invalid" },
    });
    const targetRow = await deviceRow(target.keys.deviceId);
    expect(targetRow.state).toBe("pending");
    expect(targetRow.activated_at).toBeNull();
  });
});

describe("Phase 6 two-phase credential renewal", () => {
  it("returns a candidate while the current credential still works and installs it", async () => {
    const { account, documentId, dependencies, clock } = context;
    const device = await activeRenewableDevice();
    const options = await callDevice(
      account,
      documentId,
      "renew/options",
      {
        method: "POST",
        deviceId: device.keys.deviceId,
        device: device.issued.credential,
      },
      dependencies,
    );
    expect(options.status).toBe(200);
    const candidate = await options.json();
    e2ee.decodeBase64Url(candidate.rotation_id, 16, "rotation_id");
    e2ee.validateDeviceCredential(candidate.credential);
    expect(candidate.expires_at).toBe(clock.current() + 600_000);

    // The old credential remains valid until confirm.
    const row = await deviceRow(device.keys.deviceId);
    expect(base64Url(new Uint8Array(row.credential_digest))).toBe(
      await sha256Hex(e2ee.decodeBase64Url(device.issued.credential, 32)),
    );

    const confirm = await callDevice(
      account,
      documentId,
      "renew/confirm",
      {
        method: "POST",
        deviceId: device.keys.deviceId,
        device: device.issued.credential,
        body: {
          rotation_id: candidate.rotation_id,
          credential: candidate.credential,
        },
      },
      dependencies,
    );
    expect(confirm.status).toBe(200);
    const updated = await deviceRow(device.keys.deviceId);
    expect(updated.credential_revision).toBe(1);
    expect(base64Url(new Uint8Array(updated.credential_digest))).toBe(
      await sha256Hex(e2ee.decodeBase64Url(candidate.credential, 32)),
    );
    expect(base64Url(new Uint8Array(updated.grace_credential_digest))).toBe(
      await sha256Hex(e2ee.decodeBase64Url(device.issued.credential, 32)),
    );
    expect(updated.grace_expires_at).toBe(clock.current() + 600_000);
    expect(updated.credential_expires_at).toBe(clock.current() + YEAR);
  });

  it("replaces a pending candidate on a second options call", async () => {
    const { account, documentId, dependencies } = context;
    const device = await activeRenewableDevice();
    const first = await (
      await callDevice(
        account,
        documentId,
        "renew/options",
        {
          method: "POST",
          deviceId: device.keys.deviceId,
          device: device.issued.credential,
        },
        dependencies,
      )
    ).json();
    const second = await (
      await callDevice(
        account,
        documentId,
        "renew/options",
        {
          method: "POST",
          deviceId: device.keys.deviceId,
          device: device.issued.credential,
        },
        dependencies,
      )
    ).json();
    expect(second.rotation_id).not.toBe(first.rotation_id);

    const stale = await callDevice(
      account,
      documentId,
      "renew/confirm",
      {
        method: "POST",
        deviceId: device.keys.deviceId,
        device: device.issued.credential,
        body: { rotation_id: first.rotation_id, credential: first.credential },
      },
      dependencies,
    );
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({
      error: { code: "credential_rotation_stale" },
    });

    const latest = await callDevice(
      account,
      documentId,
      "renew/confirm",
      {
        method: "POST",
        deviceId: device.keys.deviceId,
        device: device.issued.credential,
        body: {
          rotation_id: second.rotation_id,
          credential: second.credential,
        },
      },
      dependencies,
    );
    expect(latest.status).toBe(200);
    expect((await deviceRow(device.keys.deviceId)).credential_revision).toBe(1);
  });

  it("refuses a wrong candidate and a grace predecessor outside the committed read-back", async () => {
    const { account, documentId, dependencies } = context;
    const device = await activeRenewableDevice();
    const candidate = await (
      await callDevice(
        account,
        documentId,
        "renew/options",
        {
          method: "POST",
          deviceId: device.keys.deviceId,
          device: device.issued.credential,
        },
        dependencies,
      )
    ).json();
    const wrong = await callDevice(
      account,
      documentId,
      "renew/confirm",
      {
        method: "POST",
        deviceId: device.keys.deviceId,
        device: device.issued.credential,
        body: {
          rotation_id: candidate.rotation_id,
          credential: base64Url(bytes(32, 0x99)),
        },
      },
      dependencies,
    );
    expect(wrong.status).toBe(409);
    expect(await wrong.json()).toEqual({
      error: { code: "credential_rotation_stale" },
    });
    expect((await deviceRow(device.keys.deviceId)).credential_revision).toBe(0);

    await callDevice(
      account,
      documentId,
      "renew/confirm",
      {
        method: "POST",
        deviceId: device.keys.deviceId,
        device: device.issued.credential,
        body: {
          rotation_id: candidate.rotation_id,
          credential: candidate.credential,
        },
      },
      dependencies,
    );

    // The predecessor may authenticate only the exact committed read-back.
    const graceDifferent = await callDevice(
      account,
      documentId,
      "renew/confirm",
      {
        method: "POST",
        deviceId: device.keys.deviceId,
        device: device.issued.credential,
        body: {
          rotation_id: base64Url(bytes(16, 0xaa)),
          credential: base64Url(bytes(32, 0xab)),
        },
      },
      dependencies,
    );
    expect(graceDifferent.status).toBe(403);
    expect(await graceDifferent.json()).toEqual({
      error: { code: "device_session_invalid" },
    });
    const graceOptions = await callDevice(
      account,
      documentId,
      "renew/options",
      {
        method: "POST",
        deviceId: device.keys.deviceId,
        device: device.issued.credential,
      },
      dependencies,
    );
    expect(graceOptions.status).toBe(403);
    expect(await graceOptions.json()).toEqual({
      error: { code: "device_session_invalid" },
    });
  });

  it("returns 200 to an exact committed retry with either the installed candidate or the grace predecessor", async () => {
    const { account, documentId, dependencies } = context;
    const device = await activeRenewableDevice();
    const candidate = await (
      await callDevice(
        account,
        documentId,
        "renew/options",
        {
          method: "POST",
          deviceId: device.keys.deviceId,
          device: device.issued.credential,
        },
        dependencies,
      )
    ).json();
    const body = {
      rotation_id: candidate.rotation_id,
      credential: candidate.credential,
    };
    const first = await callDevice(
      account,
      documentId,
      "renew/confirm",
      {
        method: "POST",
        deviceId: device.keys.deviceId,
        device: device.issued.credential,
        body,
      },
      dependencies,
    );
    expect(first.status).toBe(200);

    for (const credential of [candidate.credential, device.issued.credential]) {
      const retry = await callDevice(
        account,
        documentId,
        "renew/confirm",
        {
          method: "POST",
          deviceId: device.keys.deviceId,
          device: credential,
          body,
        },
        dependencies,
      );
      expect(retry.status).toBe(200);
      expect((await deviceRow(device.keys.deviceId)).credential_revision).toBe(
        1,
      );
    }
  });

  it("refuses renewal outside the thirty-day window and after expiry", async () => {
    const { account, documentId, dependencies, clock } = context;
    const registered = await registerDevice(account, documentId, dependencies);
    const issued = await registered.response.json();
    await activateDevice(account.userId, registered.keys.deviceId, clock);
    const early = await callDevice(
      account,
      documentId,
      "renew/options",
      {
        method: "POST",
        deviceId: registered.keys.deviceId,
        device: issued.credential,
      },
      dependencies,
    );
    expect(early.status).toBe(409);
    expect(await early.json()).toEqual({
      error: { code: "credential_rotation_stale" },
    });

    clock.advance(90_000);
    await setCredentialExpiry(registered.keys.deviceId, NOW);
    const expired = await callDevice(
      account,
      documentId,
      "renew/options",
      {
        method: "POST",
        deviceId: registered.keys.deviceId,
        device: issued.credential,
      },
      dependencies,
    );
    expect(expired.status).toBe(403);
    expect(await expired.json()).toEqual({
      error: { code: "device_session_invalid" },
    });
  });

  it("refuses a pending device and allows a revoked device to renew", async () => {
    const { account, documentId, dependencies, clock } = context;
    const pending = await registerDevice(account, documentId, dependencies);
    const pendingIssued = await pending.response.json();
    const refused = await callDevice(
      account,
      documentId,
      "renew/options",
      {
        method: "POST",
        deviceId: pending.keys.deviceId,
        device: pendingIssued.credential,
      },
      dependencies,
    );
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: { code: "device_pending" } });

    await activateDevice(account.userId, pending.keys.deviceId, clock);
    await revokeDevice(account.userId, pending.keys.deviceId, clock);
    await setCredentialExpiry(
      pending.keys.deviceId,
      clock.current() + 20 * DAY,
    );
    const allowed = await callDevice(
      account,
      documentId,
      "renew/options",
      {
        method: "POST",
        deviceId: pending.keys.deviceId,
        device: pendingIssued.credential,
      },
      dependencies,
    );
    expect(allowed.status).toBe(200);
  });

  it("fails a confirm whose candidate expired and a candidate from another session", async () => {
    const { account, documentId, dependencies, clock } = context;
    const device = await activeRenewableDevice();
    const candidate = await (
      await callDevice(
        account,
        documentId,
        "renew/options",
        {
          method: "POST",
          deviceId: device.keys.deviceId,
          device: device.issued.credential,
        },
        dependencies,
      )
    ).json();
    clock.advance(600_001);
    const expired = await callDevice(
      account,
      documentId,
      "renew/confirm",
      {
        method: "POST",
        deviceId: device.keys.deviceId,
        device: device.issued.credential,
        body: {
          rotation_id: candidate.rotation_id,
          credential: candidate.credential,
        },
      },
      dependencies,
    );
    expect(expired.status).toBe(409);
    expect(await expired.json()).toEqual({
      error: { code: "credential_rotation_stale" },
    });

    const secondSession = await addSession(account, clock, 0x5b);
    const fresh = await (
      await callDevice(
        account,
        documentId,
        "renew/options",
        {
          method: "POST",
          deviceId: device.keys.deviceId,
          device: device.issued.credential,
        },
        dependencies,
      )
    ).json();
    // A different session of the same account cannot confirm a candidate bound
    // to the original session digest.
    const crossSession = await callDevice(
      secondSession,
      documentId,
      "renew/confirm",
      {
        method: "POST",
        deviceId: device.keys.deviceId,
        device: device.issued.credential,
        body: { rotation_id: fresh.rotation_id, credential: fresh.credential },
      },
      dependencies,
    );
    expect(crossSession.status).toBe(409);
    expect(await crossSession.json()).toEqual({
      error: { code: "credential_rotation_stale" },
    });
  });
});

describe("Phase 6 ECDSA credential recovery", () => {
  it("verifies a real P-256 ECDSA signature and installs the recovered credential", async () => {
    const { account, documentId, dependencies, clock } = context;
    const device = await activeDevice();
    const { candidate, confirmed } = await completeRecovery(
      account,
      documentId,
      device,
      dependencies,
    );
    expect(confirmed.status).toBe(200);
    const row = await deviceRow(device.keys.deviceId);
    expect(row.credential_revision).toBe(1);
    expect(base64Url(new Uint8Array(row.credential_digest))).toBe(
      await sha256Hex(e2ee.decodeBase64Url(candidate.credential, 32)),
    );
    expect(row.credential_expires_at).toBe(clock.current() + YEAR);
  });

  it("consumes a recovery challenge on replay and rejects a bad signature", async () => {
    const { account, documentId, dependencies } = context;
    const device = await activeDevice();
    const options = await recoveryOptions(
      account,
      documentId,
      device.keys.deviceId,
      dependencies,
    );
    const issued = await options.json();
    const signature = await signRecovery(
      device.keys,
      account.handle,
      device.keys.deviceId,
      issued.challenge,
    );
    const first = await recoveryVerify(
      account,
      documentId,
      device.keys.deviceId,
      { challenge_id: issued.challenge_id, signature },
      dependencies,
    );
    expect(first.status).toBe(200);
    const replay = await recoveryVerify(
      account,
      documentId,
      device.keys.deviceId,
      { challenge_id: issued.challenge_id, signature },
      dependencies,
    );
    expect(replay.status).toBe(401);
    expect(await replay.json()).toEqual({
      error: { code: "device_recovery_failed" },
    });

    const secondOptions = await (
      await recoveryOptions(
        account,
        documentId,
        device.keys.deviceId,
        dependencies,
      )
    ).json();
    const badSignature = base64Url(bytes(64, 0x33));
    const bad = await recoveryVerify(
      account,
      documentId,
      device.keys.deviceId,
      {
        challenge_id: secondOptions.challenge_id,
        signature: badSignature,
      },
      dependencies,
    );
    expect(bad.status).toBe(401);
    expect(await bad.json()).toEqual({
      error: { code: "device_recovery_failed" },
    });
    // A failed signature also consumes the challenge.
    const goodSignature = await signRecovery(
      device.keys,
      account.handle,
      device.keys.deviceId,
      secondOptions.challenge,
    );
    const afterFailure = await recoveryVerify(
      account,
      documentId,
      device.keys.deviceId,
      {
        challenge_id: secondOptions.challenge_id,
        signature: goodSignature,
      },
      dependencies,
    );
    expect(afterFailure.status).toBe(401);
    expect((await deviceRow(device.keys.deviceId)).credential_revision).toBe(0);
  });

  it("has exactly one winner for a concurrent challenge verification", async () => {
    const { account, documentId, dependencies } = context;
    const device = await activeDevice();
    const issued = await (
      await recoveryOptions(
        account,
        documentId,
        device.keys.deviceId,
        dependencies,
      )
    ).json();
    const signature = await signRecovery(
      device.keys,
      account.handle,
      device.keys.deviceId,
      issued.challenge,
    );
    const results = await Promise.all([
      recoveryVerify(
        account,
        documentId,
        device.keys.deviceId,
        { challenge_id: issued.challenge_id, signature },
        dependencies,
      ),
      recoveryVerify(
        account,
        documentId,
        device.keys.deviceId,
        { challenge_id: issued.challenge_id, signature },
        dependencies,
      ),
    ]);
    const statuses = results.map((response) => response.status).toSorted();
    expect(statuses).toEqual([200, 401]);
    const failures = results.filter((response) => response.status === 401);
    expect(await failures[0].json()).toEqual({
      error: { code: "device_recovery_failed" },
    });
  });

  it("retries a lost recovery confirm response exactly", async () => {
    const { account, documentId, dependencies } = context;
    const device = await activeDevice();
    const { candidate, confirmed } = await completeRecovery(
      account,
      documentId,
      device,
      dependencies,
    );
    expect(confirmed.status).toBe(200);
    const retry = await recoveryConfirm(
      account,
      documentId,
      device.keys.deviceId,
      {
        recovery_id: candidate.recovery_id,
        credential: candidate.credential,
      },
      dependencies,
    );
    expect(retry.status).toBe(200);
    expect((await deviceRow(device.keys.deviceId)).credential_revision).toBe(1);
  });

  it("refuses a stale or cross-account recovery attempt", async () => {
    const { account, accountEnv, documentId, dependencies } = context;
    const device = await activeDevice();
    const stale = await recoveryConfirm(
      account,
      documentId,
      device.keys.deviceId,
      {
        recovery_id: base64Url(bytes(16, 0x77)),
        credential: base64Url(bytes(32, 0x78)),
      },
      dependencies,
    );
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({
      error: { code: "credential_rotation_stale" },
    });

    const bob = await registerAccount(accountEnv, dependencies, {
      idFill: 2,
      displayName: "Bob Example",
    });
    const bobDocument = await bootstrap(bob, dependencies);
    const foreign = await recoveryOptions(
      bob,
      bobDocument,
      device.keys.deviceId,
      dependencies,
    );
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual({ error: { code: "not_found" } });
  });

  it("serializes renewal and recovery: the first confirm wins and the other is stale", async () => {
    const { account, documentId, dependencies, clock } = context;
    const device = await activeDevice();
    await setCredentialExpiry(device.keys.deviceId, clock.current() + 20 * DAY);
    const renewal = await (
      await callDevice(
        account,
        documentId,
        "renew/options",
        {
          method: "POST",
          deviceId: device.keys.deviceId,
          device: device.issued.credential,
        },
        dependencies,
      )
    ).json();

    const options = await (
      await recoveryOptions(
        account,
        documentId,
        device.keys.deviceId,
        dependencies,
      )
    ).json();
    const signature = await signRecovery(
      device.keys,
      account.handle,
      device.keys.deviceId,
      options.challenge,
    );
    const verified = await (
      await recoveryVerify(
        account,
        documentId,
        device.keys.deviceId,
        { challenge_id: options.challenge_id, signature },
        dependencies,
      )
    ).json();

    const renewalBody = {
      rotation_id: renewal.rotation_id,
      credential: renewal.credential,
    };
    const winner = await callDevice(
      account,
      documentId,
      "renew/confirm",
      {
        method: "POST",
        deviceId: device.keys.deviceId,
        device: device.issued.credential,
        body: renewalBody,
      },
      dependencies,
    );
    expect(winner.status).toBe(200);

    const loser = await recoveryConfirm(
      account,
      documentId,
      device.keys.deviceId,
      { recovery_id: verified.recovery_id, credential: verified.credential },
      dependencies,
    );
    expect(loser.status).toBe(409);
    expect(await loser.json()).toEqual({
      error: { code: "credential_rotation_stale" },
    });
    const retry = await callDevice(
      account,
      documentId,
      "renew/confirm",
      {
        method: "POST",
        deviceId: device.keys.deviceId,
        device: renewal.credential,
        body: renewalBody,
      },
      dependencies,
    );
    expect(retry.status).toBe(200);
  });

  it("recovers a sole active device after credential expiry", async () => {
    const { account, documentId, dependencies, clock } = context;
    const device = await activeDevice();
    clock.advance(90_000);
    await setCredentialExpiry(device.keys.deviceId, NOW);
    await refreshRecentAuth(account.userId, clock);
    const { confirmed } = await completeRecovery(
      account,
      documentId,
      device,
      dependencies,
    );
    expect(confirmed.status).toBe(200);
    const row = await deviceRow(device.keys.deviceId);
    expect(row.credential_revision).toBe(1);
    expect(row.credential_expires_at).toBe(clock.current() + YEAR);
  });

  it("fails an expired challenge and a pending device", async () => {
    const { account, documentId, dependencies, clock } = context;
    const device = await activeDevice();
    const issued = await (
      await recoveryOptions(
        account,
        documentId,
        device.keys.deviceId,
        dependencies,
      )
    ).json();
    const signature = await signRecovery(
      device.keys,
      account.handle,
      device.keys.deviceId,
      issued.challenge,
    );
    clock.advance(300_001);
    await refreshRecentAuth(account.userId, clock);
    const expired = await recoveryVerify(
      account,
      documentId,
      device.keys.deviceId,
      { challenge_id: issued.challenge_id, signature },
      dependencies,
    );
    expect(expired.status).toBe(401);
    expect(await expired.json()).toEqual({
      error: { code: "device_recovery_failed" },
    });

    const pending = await registerDevice(account, documentId, dependencies, {
      recoveryFill: 0x59,
    });
    await refreshRecentAuth(account.userId, clock);
    const refused = await recoveryOptions(
      account,
      documentId,
      pending.keys.deviceId,
      dependencies,
    );
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: { code: "device_pending" } });
  });
});

describe("Phase 6 recovery-key replacement", () => {
  it("replaces a lost recovery key and is idempotent by operation id", async () => {
    const { account, documentId, dependencies, clock } = context;
    const device = await activeDevice();
    const replacement = await newDeviceMaterial();
    const operationId = base64Url(bytes(16, 0x61));
    const body = {
      operation_id: operationId,
      recovery_public_key: replacement.recoveryPublicKey,
    };
    const replaced = await callDevice(
      account,
      documentId,
      "recovery-key",
      {
        method: "POST",
        deviceId: device.keys.deviceId,
        device: device.issued.credential,
        body,
      },
      dependencies,
    );
    expect(replaced.status).toBe(200);
    const row = await deviceRow(device.keys.deviceId);
    expect(row.recovery_key_revision).toBe(1);
    expect(row.recovery_public_key_x).toBe(replacement.recoveryPublicKey.x);
    expect(row.recovery_public_key_y).toBe(replacement.recoveryPublicKey.y);

    const retry = await callDevice(
      account,
      documentId,
      "recovery-key",
      {
        method: "POST",
        deviceId: device.keys.deviceId,
        device: device.issued.credential,
        body,
      },
      dependencies,
    );
    expect(retry.status).toBe(200);
    expect((await deviceRow(device.keys.deviceId)).recovery_key_revision).toBe(
      1,
    );
    expect(clock.current()).toBe(NOW);
  });

  it("refuses a reused operation id with a different key and a grace credential", async () => {
    const { account, documentId, dependencies, clock } = context;
    const device = await activeDevice();
    const replacement = await newDeviceMaterial();
    const other = await newDeviceMaterial();
    const operationId = base64Url(bytes(16, 0x62));
    await callDevice(
      account,
      documentId,
      "recovery-key",
      {
        method: "POST",
        deviceId: device.keys.deviceId,
        device: device.issued.credential,
        body: {
          operation_id: operationId,
          recovery_public_key: replacement.recoveryPublicKey,
        },
      },
      dependencies,
    );
    const conflicting = await callDevice(
      account,
      documentId,
      "recovery-key",
      {
        method: "POST",
        deviceId: device.keys.deviceId,
        device: device.issued.credential,
        body: {
          operation_id: operationId,
          recovery_public_key: other.recoveryPublicKey,
        },
      },
      dependencies,
    );
    expect(conflicting.status).toBe(409);
    expect(await conflicting.json()).toEqual({
      error: { code: "device_key_conflict" },
    });

    await setCredentialExpiry(device.keys.deviceId, clock.current() + 20 * DAY);
    const candidate = await (
      await callDevice(
        account,
        documentId,
        "renew/options",
        {
          method: "POST",
          deviceId: device.keys.deviceId,
          device: device.issued.credential,
        },
        dependencies,
      )
    ).json();
    await callDevice(
      account,
      documentId,
      "renew/confirm",
      {
        method: "POST",
        deviceId: device.keys.deviceId,
        device: device.issued.credential,
        body: {
          rotation_id: candidate.rotation_id,
          credential: candidate.credential,
        },
      },
      dependencies,
    );
    const grace = await callDevice(
      account,
      documentId,
      "recovery-key",
      {
        method: "POST",
        deviceId: device.keys.deviceId,
        device: device.issued.credential,
        body: {
          operation_id: base64Url(bytes(16, 0x63)),
          recovery_public_key: other.recoveryPublicKey,
        },
      },
      dependencies,
    );
    expect(grace.status).toBe(403);
    expect(await grace.json()).toEqual({
      error: { code: "device_session_invalid" },
    });
  });

  it("requires recent auth and invalidates pending renewal and recovery candidates", async () => {
    const { account, documentId, dependencies, clock } = context;
    const device = await activeDevice();
    await setCredentialExpiry(device.keys.deviceId, clock.current() + 20 * DAY);
    const renewal = await (
      await callDevice(
        account,
        documentId,
        "renew/options",
        {
          method: "POST",
          deviceId: device.keys.deviceId,
          device: device.issued.credential,
        },
        dependencies,
      )
    ).json();
    const recovery = await (
      await recoveryOptions(
        account,
        documentId,
        device.keys.deviceId,
        dependencies,
      )
    ).json();
    clock.advance(300_001);
    const staleAuth = await callDevice(
      account,
      documentId,
      "recovery-key",
      {
        method: "POST",
        deviceId: device.keys.deviceId,
        device: device.issued.credential,
        body: {
          operation_id: base64Url(bytes(16, 0x64)),
          recovery_public_key: (await newDeviceMaterial()).recoveryPublicKey,
        },
      },
      dependencies,
    );
    expect(staleAuth.status).toBe(403);
    expect(await staleAuth.json()).toEqual({
      error: { code: "recent_auth_required" },
    });

    await refreshRecentAuth(account.userId, clock);
    const replaced = await callDevice(
      account,
      documentId,
      "recovery-key",
      {
        method: "POST",
        deviceId: device.keys.deviceId,
        device: device.issued.credential,
        body: {
          operation_id: base64Url(bytes(16, 0x65)),
          recovery_public_key: (await newDeviceMaterial()).recoveryPublicKey,
        },
      },
      dependencies,
    );
    expect(replaced.status).toBe(200);

    const renewalConfirm = await callDevice(
      account,
      documentId,
      "renew/confirm",
      {
        method: "POST",
        deviceId: device.keys.deviceId,
        device: device.issued.credential,
        body: {
          rotation_id: renewal.rotation_id,
          credential: renewal.credential,
        },
      },
      dependencies,
    );
    expect(renewalConfirm.status).toBe(409);
    expect(await renewalConfirm.json()).toEqual({
      error: { code: "credential_rotation_stale" },
    });

    const replay = await recoveryVerify(
      account,
      documentId,
      device.keys.deviceId,
      {
        challenge_id: recovery.challenge_id,
        signature: base64Url(bytes(64, 0x44)),
      },
      dependencies,
    );
    expect(replay.status).toBe(401);
    expect(await replay.json()).toEqual({
      error: { code: "device_recovery_failed" },
    });
  });
});

async function sha256Bytes(value) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", value));
}

describe("Phase 6 staging time, authorization guards, and retry races", () => {
  it("samples staging time once and returns the persisted expiry", async () => {
    const { account, documentId, dependencies, clock } = context;
    const registered = await registerDevice(account, documentId, dependencies);
    const issued = await registered.response.json();
    await activateDevice(account.userId, registered.keys.deviceId, clock);
    await setCredentialExpiry(
      registered.keys.deviceId,
      clock.current() + 20 * DAY,
    );
    const start = clock.current();
    let tick = 0;
    const advancing = () => start + tick++ * 3;
    const advancingDependencies = { ...dependencies, now: advancing };
    const options = await callDevice(
      account,
      documentId,
      "renew/options",
      {
        method: "POST",
        deviceId: registered.keys.deviceId,
        device: issued.credential,
      },
      advancingDependencies,
    );
    expect(options.status).toBe(200);
    const candidate = await options.json();
    const renewalRow = await queryFirst(
      "SELECT created_at, expires_at FROM device_credential_candidates WHERE device_id = ?1 AND purpose = 'renewal'",
      registered.keys.deviceId,
    );
    expect(renewalRow.expires_at - renewalRow.created_at).toBe(600_000);
    expect(candidate.expires_at).toBe(renewalRow.expires_at);

    const recoveryDependencies = { ...dependencies, now: advancing };
    const recovery = await callDevice(
      account,
      documentId,
      "recovery/options",
      { method: "POST", deviceId: registered.keys.deviceId },
      recoveryDependencies,
    );
    expect(recovery.status).toBe(200);
    const challenge = await recovery.json();
    const challengeRow = await queryFirst(
      "SELECT created_at, expires_at FROM device_recovery_challenges WHERE challenge_id = ?1",
      challenge.challenge_id,
    );
    expect(challengeRow.expires_at - challengeRow.created_at).toBe(300_000);
    expect(challenge.expires_at).toBe(challengeRow.expires_at);

    const signature = await signRecovery(
      registered.keys,
      account.handle,
      registered.keys.deviceId,
      challenge.challenge,
    );
    const verify = await recoveryVerify(
      account,
      documentId,
      registered.keys.deviceId,
      { challenge_id: challenge.challenge_id, signature },
      { ...dependencies, now: advancing },
    );
    expect(verify.status).toBe(200);
    const candidateBody = await verify.json();
    const recoveryRow = await queryFirst(
      "SELECT created_at, expires_at FROM device_credential_candidates WHERE device_id = ?1 AND purpose = 'recovery'",
      registered.keys.deviceId,
    );
    expect(recoveryRow.expires_at - recoveryRow.created_at).toBe(600_000);
    expect(candidateBody.expires_at).toBe(recoveryRow.expires_at);
  });

  it("rejects staging when the device revision changed after admission", async () => {
    const { account, documentId, dependencies, clock } = context;
    const registered = await registerDevice(account, documentId, dependencies);
    const issued = await registered.response.json();
    await activateDevice(account.userId, registered.keys.deviceId, clock);
    const repository = createDeviceRepository(env.DB, { now: clock.now });
    const view = await repository.findDeviceCredentials(
      account.userId,
      registered.keys.deviceId,
    );
    const sessionDigest = await sessionDigestFor(account);
    const presentedDigest = await sha256Bytes(
      e2ee.decodeBase64Url(issued.credential, 32),
    );
    const candidateDigest = await sha256Bytes(bytes(32, 0x71));
    await env.DB.prepare(
      "UPDATE devices SET credential_revision = credential_revision + 1 WHERE device_id = ?1",
    )
      .bind(registered.keys.deviceId)
      .run();
    await expect(
      repository.stageCredentialCandidate({
        ownerId: account.userId,
        deviceId: registered.keys.deviceId,
        purpose: "renewal",
        operationId: base64Url(bytes(16, 0x72)),
        credentialDigest: candidateDigest,
        sessionDigest,
        expectedCredentialRevision: view.credentialRevision,
        expectedRecoveryKeyRevision: view.recoveryKeyRevision,
        expectedCredentialDigest: presentedDigest,
      }),
    ).rejects.toMatchObject({ code: "credential_rotation_stale" });
    expect(
      await queryFirst(
        "SELECT 1 AS found FROM device_credential_candidates WHERE device_id = ?1",
        registered.keys.deviceId,
      ),
    ).toBeNull();

    await expect(
      repository.stageRecoveryChallenge({
        ownerId: account.userId,
        deviceId: registered.keys.deviceId,
        challengeId: base64Url(bytes(16, 0x73)),
        challenge: base64Url(bytes(32, 0x74)),
        sessionDigest,
        expectedCredentialRevision: view.credentialRevision,
        expectedRecoveryKeyRevision: view.recoveryKeyRevision,
      }),
    ).rejects.toMatchObject({ code: "credential_rotation_stale" });
  });

  it("rejects a recovery candidate when the revision changed after signature verification", async () => {
    const { account, documentId, dependencies, clock } = context;
    const registered = await registerDevice(account, documentId, dependencies);
    const issued = await registered.response.json();
    await activateDevice(account.userId, registered.keys.deviceId, clock);
    const repository = createDeviceRepository(env.DB, { now: clock.now });
    const sessionDigest = await sessionDigestFor(account);
    const view = await repository.findDeviceCredentials(
      account.userId,
      registered.keys.deviceId,
    );
    const challenge = await repository.stageRecoveryChallenge({
      ownerId: account.userId,
      deviceId: registered.keys.deviceId,
      challengeId: base64Url(bytes(16, 0x75)),
      challenge: base64Url(bytes(32, 0x76)),
      sessionDigest,
      expectedCredentialRevision: view.credentialRevision,
      expectedRecoveryKeyRevision: view.recoveryKeyRevision,
    });
    await env.DB.prepare(
      "UPDATE devices SET credential_revision = credential_revision + 1 WHERE device_id = ?1",
    )
      .bind(registered.keys.deviceId)
      .run();
    await expect(
      repository.stageRecoveryCandidate({
        ownerId: account.userId,
        deviceId: registered.keys.deviceId,
        challengeId: challenge.challengeId,
        recoveryId: base64Url(bytes(16, 0x77)),
        credentialDigest: await sha256Bytes(bytes(32, 0x78)),
        sessionDigest,
        expectedCredentialRevision: view.credentialRevision,
        expectedRecoveryKeyRevision: view.recoveryKeyRevision,
      }),
    ).rejects.toMatchObject({ code: "device_recovery_failed" });
    expect(issued.credential).toHaveLength(43);
  });

  it("clears the bootstrap digest with an authenticated completion acknowledgement", async () => {
    const { account, documentId, dependencies } = context;
    const registered = await registerDevice(account, documentId, dependencies);
    const issued = await registered.response.json();
    const before = await deviceRow(registered.keys.deviceId);
    expect(before.registration_recovery_digest).not.toBeNull();

    const ack = await callDevice(
      account,
      documentId,
      "",
      {
        method: "POST",
        device: issued.credential,
        body: {
          device_id: registered.keys.deviceId,
          public_key: registered.keys.publicKey,
          recovery_public_key: registered.keys.recoveryPublicKey,
        },
      },
      dependencies,
    );
    expect(ack.status).toBe(200);
    const ackBody = await ack.json();
    expect(Object.hasOwn(ackBody, "credential")).toBe(false);
    expect(
      (await deviceRow(registered.keys.deviceId)).registration_recovery_digest,
    ).toBeNull();

    const replay = await registerDevice(account, documentId, dependencies, {
      material: registered.keys,
      recoveryFill: 0x51,
    });
    expect(replay.response.status).toBe(403);
    expect(await replay.response.json()).toEqual({
      error: { code: "device_session_invalid" },
    });
  });

  it("rechecks the live session and recent auth in the install batch", async () => {
    const { account, documentId, dependencies, clock } = context;
    const registered = await registerDevice(account, documentId, dependencies);
    const issued = await registered.response.json();
    await activateDevice(account.userId, registered.keys.deviceId, clock);
    await setCredentialExpiry(
      registered.keys.deviceId,
      clock.current() + 20 * DAY,
    );
    const repository = createDeviceRepository(env.DB, { now: clock.now });
    const sessionDigest = await sessionDigestFor(account);
    const options = await callDevice(
      account,
      documentId,
      "renew/options",
      {
        method: "POST",
        deviceId: registered.keys.deviceId,
        device: issued.credential,
      },
      dependencies,
    );
    const candidate = await options.json();
    const view = await repository.findDeviceCredentials(
      account.userId,
      registered.keys.deviceId,
    );
    const installArguments = {
      ownerId: account.userId,
      deviceId: registered.keys.deviceId,
      purpose: "renewal",
      operationId: candidate.rotation_id,
      sessionDigest,
      expectedCandidateDigest: await sha256Bytes(
        e2ee.decodeBase64Url(candidate.credential, 32),
      ),
      expectedCredentialRevision: view.credentialRevision,
      expectedRecoveryKeyRevision: view.recoveryKeyRevision,
      credentialExpiresAt: clock.current() + YEAR,
      graceExpiresAt: clock.current() + 600_000,
      readBackExpiresAt: clock.current() + YEAR,
    };
    await env.DB.prepare(
      "UPDATE sessions SET revoked_at = ?2, revoke_reason = 'logout' WHERE user_id = ?1",
    )
      .bind(account.userId, clock.current())
      .run();
    await expect(
      repository.installCredentialCandidate(installArguments),
    ).rejects.toMatchObject({ code: "unauthorized" });
    expect(
      (await deviceRow(registered.keys.deviceId)).credential_revision,
    ).toBe(0);

    // Recent-auth window on the recovery install.
    const second = await registerAccount(deviceEnv(), dependencies, {
      idFill: 2,
      displayName: "Bob Example",
    });
    const secondDocument = await bootstrap(second, dependencies);
    const recoveryDevice = await registerDevice(
      second,
      secondDocument,
      dependencies,
    );
    const recoveryIssued = await recoveryDevice.response.json();
    await activateDevice(second.userId, recoveryDevice.keys.deviceId, clock);
    const recoveryOptionsResponse = await recoveryOptions(
      second,
      secondDocument,
      recoveryDevice.keys.deviceId,
      dependencies,
    );
    const challenge = await recoveryOptionsResponse.json();
    const signature = await signRecovery(
      recoveryDevice.keys,
      second.handle,
      recoveryDevice.keys.deviceId,
      challenge.challenge,
    );
    const verified = await recoveryVerify(
      second,
      secondDocument,
      recoveryDevice.keys.deviceId,
      { challenge_id: challenge.challenge_id, signature },
      dependencies,
    );
    const recoveryCandidate = await verified.json();
    const secondRepository = createDeviceRepository(env.DB, {
      now: clock.now,
    });
    const secondView = await secondRepository.findDeviceCredentials(
      second.userId,
      recoveryDevice.keys.deviceId,
    );
    await env.DB.prepare(
      "UPDATE sessions SET recent_auth_at = ?2 WHERE user_id = ?1",
    )
      .bind(second.userId, clock.current() - 301_000)
      .run();
    await expect(
      secondRepository.installCredentialCandidate({
        ownerId: second.userId,
        deviceId: recoveryDevice.keys.deviceId,
        purpose: "recovery",
        operationId: recoveryCandidate.recovery_id,
        sessionDigest: await sessionDigestFor(second),
        expectedCandidateDigest: await sha256Bytes(
          e2ee.decodeBase64Url(recoveryCandidate.credential, 32),
        ),
        expectedCredentialRevision: secondView.credentialRevision,
        expectedRecoveryKeyRevision: secondView.recoveryKeyRevision,
        credentialExpiresAt: clock.current() + YEAR,
        graceExpiresAt: clock.current() + 600_000,
        readBackExpiresAt: clock.current() + YEAR,
        requireRecentAuth: true,
      }),
    ).rejects.toMatchObject({ code: "recent_auth_required" });
    expect(
      (await deviceRow(recoveryDevice.keys.deviceId)).credential_revision,
    ).toBe(0);
    expect(recoveryIssued.credential).toHaveLength(43);
  });

  it("rechecks the live session and recent auth in recovery-key replacement", async () => {
    const { account, documentId, dependencies, clock } = context;
    const registered = await registerDevice(account, documentId, dependencies);
    const issued = await registered.response.json();
    await activateDevice(account.userId, registered.keys.deviceId, clock);
    const repository = createDeviceRepository(env.DB, { now: clock.now });
    const view = await repository.findDeviceCredentials(
      account.userId,
      registered.keys.deviceId,
    );
    const sessionDigest = await sessionDigestFor(account);
    const replacement = await newDeviceMaterial();
    const replacementArguments = {
      ownerId: account.userId,
      deviceId: registered.keys.deviceId,
      operationId: base64Url(bytes(16, 0x79)),
      recoveryPublicKey: replacement.recoveryPublicKey,
      expectedCredentialRevision: view.credentialRevision,
      expectedRecoveryKeyRevision: view.recoveryKeyRevision,
      credentialDigest: await sha256Bytes(
        e2ee.decodeBase64Url(issued.credential, 32),
      ),
      sessionDigest,
    };
    await env.DB.prepare(
      "UPDATE sessions SET recent_auth_at = ?2 WHERE user_id = ?1",
    )
      .bind(account.userId, clock.current() - 301_000)
      .run();
    await expect(
      repository.replaceRecoveryKey(replacementArguments),
    ).rejects.toMatchObject({ code: "recent_auth_required" });
    expect(
      (await deviceRow(registered.keys.deviceId)).recovery_key_revision,
    ).toBe(0);

    await refreshRecentAuth(account.userId, clock);
    await env.DB.prepare(
      "UPDATE sessions SET revoked_at = ?2, revoke_reason = 'logout' WHERE user_id = ?1",
    )
      .bind(account.userId, clock.current())
      .run();
    await expect(
      repository.replaceRecoveryKey({
        ...replacementArguments,
        operationId: base64Url(bytes(16, 0x7a)),
      }),
    ).rejects.toMatchObject({ code: "unauthorized" });
    expect(
      (await deviceRow(registered.keys.deviceId)).recovery_key_revision,
    ).toBe(0);
  });

  it("resolves concurrent duplicate renewal confirms to one commit and two 200s", async () => {
    const { account, documentId, dependencies, clock } = context;
    const registered = await registerDevice(account, documentId, dependencies);
    const issued = await registered.response.json();
    await activateDevice(account.userId, registered.keys.deviceId, clock);
    await setCredentialExpiry(
      registered.keys.deviceId,
      clock.current() + 20 * DAY,
    );
    const options = await callDevice(
      account,
      documentId,
      "renew/options",
      {
        method: "POST",
        deviceId: registered.keys.deviceId,
        device: issued.credential,
      },
      dependencies,
    );
    const candidate = await options.json();
    const body = {
      rotation_id: candidate.rotation_id,
      credential: candidate.credential,
    };
    const confirm = () =>
      callDevice(
        account,
        documentId,
        "renew/confirm",
        {
          method: "POST",
          deviceId: registered.keys.deviceId,
          device: issued.credential,
          body,
        },
        dependencies,
      );
    const results = await Promise.all([confirm(), confirm()]);
    expect(results.map((response) => response.status).toSorted()).toEqual([
      200, 200,
    ]);
    const confirmedRow = await deviceRow(registered.keys.deviceId);
    expect(confirmedRow.credential_revision).toBe(1);
    for (const response of results) {
      const confirmed = await response.json();
      expect(confirmed.device.credential_expires_at).toBe(
        confirmedRow.credential_expires_at,
      );
      expect(confirmed.grace_expires_at).toBe(confirmedRow.grace_expires_at);
      expect(confirmed.credential_revision).toBe(
        confirmedRow.credential_revision,
      );
    }
  });

  it("resolves concurrent duplicate recovery confirms and recovery-key retries", async () => {
    const { account, documentId, dependencies, clock } = context;
    const registered = await registerDevice(account, documentId, dependencies);
    await activateDevice(account.userId, registered.keys.deviceId, clock);
    const options = await recoveryOptions(
      account,
      documentId,
      registered.keys.deviceId,
      dependencies,
    );
    const challenge = await options.json();
    const signature = await signRecovery(
      registered.keys,
      account.handle,
      registered.keys.deviceId,
      challenge.challenge,
    );
    const verified = await recoveryVerify(
      account,
      documentId,
      registered.keys.deviceId,
      { challenge_id: challenge.challenge_id, signature },
      dependencies,
    );
    const candidate = await verified.json();
    const recoveryBody = {
      recovery_id: candidate.recovery_id,
      credential: candidate.credential,
    };
    const confirm = () =>
      recoveryConfirm(
        account,
        documentId,
        registered.keys.deviceId,
        recoveryBody,
        dependencies,
      );
    const results = await Promise.all([confirm(), confirm()]);
    expect(results.map((response) => response.status).toSorted()).toEqual([
      200, 200,
    ]);
    const recoveredRow = await deviceRow(registered.keys.deviceId);
    expect(recoveredRow.credential_revision).toBe(1);
    for (const response of results) {
      const recoveredBody = await response.json();
      expect(recoveredBody.device.credential_expires_at).toBe(
        recoveredRow.credential_expires_at,
      );
      expect(recoveredBody.grace_expires_at).toBe(
        recoveredRow.grace_expires_at,
      );
      expect(recoveredBody.credential_revision).toBe(
        recoveredRow.credential_revision,
      );
    }

    const second = await registerDevice(account, documentId, dependencies, {
      recoveryFill: 0x61,
    });
    const secondIssued = await second.response.json();
    await activateDevice(account.userId, second.keys.deviceId, clock);
    const replacement = await newDeviceMaterial();
    const operationId = base64Url(bytes(16, 0x62));
    const replace = () =>
      callDevice(
        account,
        documentId,
        "recovery-key",
        {
          method: "POST",
          deviceId: second.keys.deviceId,
          device: secondIssued.credential,
          body: {
            operation_id: operationId,
            recovery_public_key: replacement.recoveryPublicKey,
          },
        },
        dependencies,
      );
    const replaced = await Promise.all([replace(), replace()]);
    expect(replaced.map((response) => response.status).toSorted()).toEqual([
      200, 200,
    ]);
    const secondRow = await deviceRow(second.keys.deviceId);
    expect(secondRow.recovery_key_revision).toBe(1);
    for (const response of replaced) {
      const body = await response.json();
      expect(body.device.credential_expires_at).toBe(
        secondRow.credential_expires_at,
      );
      expect(body.device.state).toBe(secondRow.state);
    }
  });

  it("validates request shape before charging the rate bucket", async () => {
    const { account, documentId, dependencies } = context;
    for (let index = 0; index < 10; index += 1) {
      const registered = await registerDevice(
        account,
        documentId,
        dependencies,
        { recoveryFill: 0x90 + index },
      );
      expect(registered.response.status).toBe(200);
    }
    const malformed = await callDevice(
      account,
      documentId,
      "",
      { method: "POST", body: {} },
      dependencies,
    );
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({
      error: { code: "malformed_request" },
    });
    const valid = await registerDevice(account, documentId, dependencies, {
      recoveryFill: 0xa1,
    });
    expectRateLimited(valid.response);
  });

  it("applies each credential-maintenance rate bucket", async () => {
    const { account, documentId, dependencies, clock } = context;
    const registered = await registerDevice(account, documentId, dependencies);
    const issued = await registered.response.json();
    await activateDevice(account.userId, registered.keys.deviceId, clock);
    await setCredentialExpiry(
      registered.keys.deviceId,
      clock.current() + 20 * DAY,
    );
    const option = () =>
      callDevice(
        account,
        documentId,
        "renew/options",
        {
          method: "POST",
          deviceId: registered.keys.deviceId,
          device: issued.credential,
        },
        dependencies,
      );
    for (let index = 0; index < 10; index += 1)
      expect((await option()).status).toBe(200);
    expectRateLimited(await option());

    const bogusConfirm = () =>
      callDevice(
        account,
        documentId,
        "renew/confirm",
        {
          method: "POST",
          deviceId: registered.keys.deviceId,
          device: issued.credential,
          body: {
            rotation_id: base64Url(bytes(16, 0xb1)),
            credential: base64Url(bytes(32, 0xb2)),
          },
        },
        dependencies,
      );
    for (let index = 0; index < 20; index += 1)
      expect((await bogusConfirm()).status).toBe(409);
    expectRateLimited(await bogusConfirm());

    const recoveryOption = () =>
      callDevice(
        account,
        documentId,
        "recovery/options",
        { method: "POST", deviceId: registered.keys.deviceId },
        dependencies,
      );
    for (let index = 0; index < 5; index += 1)
      expect((await recoveryOption()).status).toBe(200);
    expectRateLimited(await recoveryOption());

    const bogusVerify = () =>
      callDevice(
        account,
        documentId,
        "recovery/verify",
        {
          method: "POST",
          deviceId: registered.keys.deviceId,
          body: {
            challenge_id: base64Url(bytes(16, 0xb3)),
            signature: base64Url(bytes(64, 0xb4)),
          },
        },
        dependencies,
      );
    for (let index = 0; index < 10; index += 1)
      expect((await bogusVerify()).status).toBe(401);
    expectRateLimited(await bogusVerify());

    const bogusRecoveryConfirm = () =>
      callDevice(
        account,
        documentId,
        "recovery/confirm",
        {
          method: "POST",
          deviceId: registered.keys.deviceId,
          body: {
            recovery_id: base64Url(bytes(16, 0xb5)),
            credential: base64Url(bytes(32, 0xb6)),
          },
        },
        dependencies,
      );
    for (let index = 0; index < 20; index += 1)
      expect((await bogusRecoveryConfirm()).status).toBe(409);
    expectRateLimited(await bogusRecoveryConfirm());

    const recoveryKey = async (index) =>
      callDevice(
        account,
        documentId,
        "recovery-key",
        {
          method: "POST",
          deviceId: registered.keys.deviceId,
          device: issued.credential,
          body: {
            operation_id: base64Url(bytes(16, 0xc0 + index)),
            recovery_public_key: (await newDeviceMaterial()).recoveryPublicKey,
          },
        },
        dependencies,
      );
    for (let index = 0; index < 5; index += 1)
      expect((await recoveryKey(index)).status).toBe(200);
    expectRateLimited(await recoveryKey(5));
  });

  it("returns the server-derived grace deadline on confirm", async () => {
    const { account, documentId, dependencies, clock } = context;
    const registered = await registerDevice(account, documentId, dependencies);
    const issued = await registered.response.json();
    await activateDevice(account.userId, registered.keys.deviceId, clock);
    await setCredentialExpiry(
      registered.keys.deviceId,
      clock.current() + 20 * DAY,
    );
    const options = await callDevice(
      account,
      documentId,
      "renew/options",
      {
        method: "POST",
        deviceId: registered.keys.deviceId,
        device: issued.credential,
      },
      dependencies,
    );
    const candidate = await options.json();
    const confirm = await callDevice(
      account,
      documentId,
      "renew/confirm",
      {
        method: "POST",
        deviceId: registered.keys.deviceId,
        device: issued.credential,
        body: {
          rotation_id: candidate.rotation_id,
          credential: candidate.credential,
        },
      },
      dependencies,
    );
    expect(confirm.status).toBe(200);
    const body = await confirm.json();
    expect(body.grace_expires_at).toBe(clock.current() + 600_000);
    expect((await deviceRow(registered.keys.deviceId)).grace_expires_at).toBe(
      body.grace_expires_at,
    );
  });

  it("scopes recovery-key operation lookups by owner", async () => {
    const { account, accountEnv, documentId, dependencies, clock } = context;
    const registered = await registerDevice(account, documentId, dependencies);
    const issued = await registered.response.json();
    await activateDevice(account.userId, registered.keys.deviceId, clock);
    const operationId = base64Url(bytes(16, 0xd1));
    const replaced = await callDevice(
      account,
      documentId,
      "recovery-key",
      {
        method: "POST",
        deviceId: registered.keys.deviceId,
        device: issued.credential,
        body: {
          operation_id: operationId,
          recovery_public_key: (await newDeviceMaterial()).recoveryPublicKey,
        },
      },
      dependencies,
    );
    expect(replaced.status).toBe(200);
    const bob = await registerAccount(accountEnv, dependencies, {
      idFill: 2,
      displayName: "Bob Example",
    });
    const repository = createDeviceRepository(env.DB, { now: clock.now });
    expect(
      await repository.findRecoveryKeyOperation(bob.userId, operationId),
    ).toBeNull();
    expect(
      (await repository.findRecoveryKeyOperation(account.userId, operationId))
        .operationId,
    ).toBe(operationId);
  });
});

describe("Phase 6 Round 2 review regressions", () => {
  it("increments the registration revision on the one-shot replacement and guards the acknowledgement", async () => {
    const { account, documentId, dependencies, clock } = context;
    const registered = await registerDevice(account, documentId, dependencies);
    const first = await registered.response.json();
    expect(first.credential_revision).toBe(0);
    const retried = await registerDevice(account, documentId, dependencies, {
      material: registered.keys,
      recoveryFill: 0x51,
    });
    const replacement = await retried.response.json();
    expect(replacement.credential_revision).toBe(1);
    expect(
      (await deviceRow(registered.keys.deviceId)).credential_revision,
    ).toBe(1);
    // The old credential is no longer the installed one, so clearing with it
    // must not report a successful acknowledgement.
    const repository = createDeviceRepository(env.DB, { now: clock.now });
    const oldAck = await repository.clearRegistrationRecoveryDigest({
      ownerId: account.userId,
      deviceId: registered.keys.deviceId,
      credentialDigest: await sha256Bytes(
        e2ee.decodeBase64Url(first.credential, 32),
      ),
      sessionDigest: await sessionDigestFor(account),
    });
    expect(oldAck.acknowledged).toBe(false);
    const currentAck = await repository.clearRegistrationRecoveryDigest({
      ownerId: account.userId,
      deviceId: registered.keys.deviceId,
      credentialDigest: await sha256Bytes(
        e2ee.decodeBase64Url(replacement.credential, 32),
      ),
      sessionDigest: await sessionDigestFor(account),
    });
    expect(currentAck.acknowledged).toBe(true);
    expect(
      (await deviceRow(registered.keys.deviceId)).registration_recovery_digest,
    ).toBeNull();
  });

  it("refuses a completion acknowledgement after the session is revoked", async () => {
    const { account, documentId, dependencies, clock } = context;
    const registered = await registerDevice(account, documentId, dependencies);
    const issued = await registered.response.json();
    const repository = createDeviceRepository(env.DB, { now: clock.now });
    const sessionDigest = await sessionDigestFor(account);
    await env.DB.prepare(
      "UPDATE sessions SET revoked_at = ?2, revoke_reason = 'logout' WHERE user_id = ?1",
    )
      .bind(account.userId, clock.current())
      .run();
    await expect(
      repository.clearRegistrationRecoveryDigest({
        ownerId: account.userId,
        deviceId: registered.keys.deviceId,
        credentialDigest: await sha256Bytes(
          e2ee.decodeBase64Url(issued.credential, 32),
        ),
        sessionDigest,
      }),
    ).rejects.toMatchObject({ code: "unauthorized" });
    expect(
      (await deviceRow(registered.keys.deviceId)).registration_recovery_digest,
    ).not.toBeNull();
  });

  it("returns 400 for a literal JSON null before and after bucket exhaustion", async () => {
    const { account, documentId, dependencies } = context;
    const before = await callDevice(
      account,
      documentId,
      "",
      { method: "POST", body: "null" },
      dependencies,
    );
    expect(before.status).toBe(400);
    expect(await before.json()).toEqual({
      error: { code: "malformed_request" },
    });
    for (let index = 0; index < 10; index += 1) {
      const registered = await registerDevice(
        account,
        documentId,
        dependencies,
        { recoveryFill: 0xe0 + index },
      );
      expect(registered.response.status).toBe(200);
    }
    const after = await callDevice(
      account,
      documentId,
      "",
      { method: "POST", body: "null" },
      dependencies,
    );
    expect(after.status).toBe(400);
    expect(await after.json()).toEqual({
      error: { code: "malformed_request" },
    });
    const valid = await registerDevice(account, documentId, dependencies, {
      recoveryFill: 0xf1,
    });
    expectRateLimited(valid.response);
  });

  it("guards staging and bad-signature consumption with the live session and recent auth", async () => {
    const { account, documentId, dependencies, clock } = context;
    const registered = await registerDevice(account, documentId, dependencies);
    const issued = await registered.response.json();
    await activateDevice(account.userId, registered.keys.deviceId, clock);
    await setCredentialExpiry(
      registered.keys.deviceId,
      clock.current() + 20 * DAY,
    );
    const repository = createDeviceRepository(env.DB, { now: clock.now });
    const sessionDigest = await sessionDigestFor(account);
    const view = await repository.findDeviceCredentials(
      account.userId,
      registered.keys.deviceId,
    );
    const presentedDigest = await sha256Bytes(
      e2ee.decodeBase64Url(issued.credential, 32),
    );
    await env.DB.prepare(
      "UPDATE sessions SET recent_auth_at = ?2 WHERE user_id = ?1",
    )
      .bind(account.userId, clock.current() - 301_000)
      .run();
    await expect(
      repository.stageRecoveryChallenge({
        ownerId: account.userId,
        deviceId: registered.keys.deviceId,
        challengeId: base64Url(bytes(16, 0x81)),
        challenge: base64Url(bytes(32, 0x82)),
        sessionDigest,
        expectedCredentialRevision: view.credentialRevision,
        expectedRecoveryKeyRevision: view.recoveryKeyRevision,
      }),
    ).rejects.toMatchObject({ code: "recent_auth_required" });
    expect(
      await queryFirst(
        "SELECT 1 AS found FROM device_recovery_challenges WHERE device_id = ?1",
        registered.keys.deviceId,
      ),
    ).toBeNull();

    await refreshRecentAuth(account.userId, clock);
    const challenge = await repository.stageRecoveryChallenge({
      ownerId: account.userId,
      deviceId: registered.keys.deviceId,
      challengeId: base64Url(bytes(16, 0x83)),
      challenge: base64Url(bytes(32, 0x84)),
      sessionDigest,
      expectedCredentialRevision: view.credentialRevision,
      expectedRecoveryKeyRevision: view.recoveryKeyRevision,
    });
    await env.DB.prepare(
      "UPDATE sessions SET revoked_at = ?2, revoke_reason = 'logout' WHERE user_id = ?1",
    )
      .bind(account.userId, clock.current())
      .run();
    await expect(
      repository.stageCredentialCandidate({
        ownerId: account.userId,
        deviceId: registered.keys.deviceId,
        purpose: "renewal",
        operationId: base64Url(bytes(16, 0x85)),
        credentialDigest: await sha256Bytes(bytes(32, 0x86)),
        sessionDigest,
        expectedCredentialRevision: view.credentialRevision,
        expectedRecoveryKeyRevision: view.recoveryKeyRevision,
        expectedCredentialDigest: presentedDigest,
      }),
    ).rejects.toMatchObject({ code: "unauthorized" });
    await expect(
      repository.stageRecoveryCandidate({
        ownerId: account.userId,
        deviceId: registered.keys.deviceId,
        challengeId: challenge.challengeId,
        recoveryId: base64Url(bytes(16, 0x87)),
        credentialDigest: await sha256Bytes(bytes(32, 0x88)),
        sessionDigest,
        expectedCredentialRevision: view.credentialRevision,
        expectedRecoveryKeyRevision: view.recoveryKeyRevision,
      }),
    ).rejects.toMatchObject({ code: "unauthorized" });
    const unconsumed = await queryFirst(
      "SELECT consumed_at FROM device_recovery_challenges WHERE challenge_id = ?1",
      challenge.challengeId,
    );
    expect(unconsumed.consumed_at).toBeNull();
    await expect(
      repository.consumeRecoveryChallenge({
        ownerId: account.userId,
        deviceId: registered.keys.deviceId,
        challengeId: challenge.challengeId,
        sessionDigest,
      }),
    ).rejects.toMatchObject({ code: "unauthorized" });
    expect(
      await queryFirst(
        "SELECT 1 AS found FROM device_credential_candidates WHERE device_id = ?1",
        registered.keys.deviceId,
      ),
    ).toBeNull();
  });

  it("refuses a renewal install when the predecessor expired after admission", async () => {
    const { account, documentId, dependencies, clock } = context;
    const registered = await registerDevice(account, documentId, dependencies);
    const issued = await registered.response.json();
    await activateDevice(account.userId, registered.keys.deviceId, clock);
    await setCredentialExpiry(
      registered.keys.deviceId,
      clock.current() + 1_000,
    );
    const options = await callDevice(
      account,
      documentId,
      "renew/options",
      {
        method: "POST",
        deviceId: registered.keys.deviceId,
        device: issued.credential,
      },
      dependencies,
    );
    expect(options.status).toBe(200);
    const candidate = await options.json();
    const repository = createDeviceRepository(env.DB, {
      now: () => clock.current() + 2_000,
    });
    const view = await createDeviceRepository(env.DB, {
      now: clock.now,
    }).findDeviceCredentials(account.userId, registered.keys.deviceId);
    await expect(
      repository.installCredentialCandidate({
        ownerId: account.userId,
        deviceId: registered.keys.deviceId,
        purpose: "renewal",
        operationId: candidate.rotation_id,
        sessionDigest: await sessionDigestFor(account),
        expectedCandidateDigest: await sha256Bytes(
          e2ee.decodeBase64Url(candidate.credential, 32),
        ),
        expectedCredentialRevision: view.credentialRevision,
        expectedRecoveryKeyRevision: view.recoveryKeyRevision,
        credentialExpiresAt: clock.current() + YEAR,
        graceExpiresAt: clock.current() + 600_000,
        readBackExpiresAt: clock.current() + YEAR,
      }),
    ).rejects.toMatchObject({ code: "credential_rotation_stale" });
    expect(
      (await deviceRow(registered.keys.deviceId)).credential_revision,
    ).toBe(0);
  });

  it("pins the account-level recovery options bucket separately from the device bucket", async () => {
    const { account, documentId, dependencies, clock } = context;
    const devices = [];
    for (let index = 0; index < 5; index += 1) {
      const registered = await registerDevice(
        account,
        documentId,
        dependencies,
        { recoveryFill: 0xa0 + index },
      );
      await activateDevice(account.userId, registered.keys.deviceId, clock);
      devices.push(registered.keys.deviceId);
    }
    for (const deviceId of devices.slice(0, 4)) {
      for (let index = 0; index < 5; index += 1) {
        const response = await recoveryOptions(
          account,
          documentId,
          deviceId,
          dependencies,
        );
        expect(response.status).toBe(200);
      }
    }
    // The 21st account-level call comes from a device still below its own
    // 5-per-10-minutes bucket.
    expectRateLimited(
      await recoveryOptions(account, documentId, devices[4], dependencies),
    );
  });

  it("covers a new row without a bootstrap proof", async () => {
    const { account, documentId, dependencies } = context;
    const missing = await registerDevice(account, documentId, dependencies, {
      withBootstrap: false,
    });
    expect(missing.response.status).toBe(400);
    expect(await missing.response.json()).toEqual({
      error: { code: "malformed_request" },
    });
    expect(await deviceRow(missing.keys.deviceId)).toBeNull();

    const registered = await registerDevice(account, documentId, dependencies);
    const plain = await registerDevice(account, documentId, dependencies, {
      material: registered.keys,
      withBootstrap: false,
    });
    expect(plain.response.status).toBe(403);
    expect(await plain.response.json()).toEqual({
      error: { code: "device_session_invalid" },
    });
  });
});

describe("Phase 6 Round 3 review regressions", () => {
  it("authorizes a recovery-key retry only while the joined view credential is current", async () => {
    const { account, documentId, dependencies, clock } = context;
    const registered = await registerDevice(account, documentId, dependencies);
    const issued = await registered.response.json();
    await activateDevice(account.userId, registered.keys.deviceId, clock);
    const replacement = await newDeviceMaterial();
    const operationId = base64Url(bytes(16, 0x97));
    const body = {
      operation_id: operationId,
      recovery_public_key: replacement.recoveryPublicKey,
    };
    const first = await callDevice(
      account,
      documentId,
      "recovery-key",
      {
        method: "POST",
        deviceId: registered.keys.deviceId,
        device: issued.credential,
        body,
      },
      dependencies,
    );
    expect(first.status).toBe(200);
    expect(
      (await deviceRow(registered.keys.deviceId)).recovery_key_revision,
    ).toBe(1);

    const newCredential = base64Url(bytes(32, 0x98));
    const newDigest = await sha256Bytes(
      e2ee.decodeBase64Url(newCredential, 32),
    );
    const hooked = await handleApiRequest(
      deviceRequest(account, documentId, "recovery-key", {
        method: "POST",
        deviceId: registered.keys.deviceId,
        device: issued.credential,
        body,
      }),
      deviceEnv(),
      {
        ...dependencies,
        beforeRecoveryKeyLookup: async () => {
          await env.DB.prepare(
            "UPDATE devices SET credential_digest = ?2, grace_credential_digest = credential_digest, grace_expires_at = ?3, credential_revision = credential_revision + 1 WHERE device_id = ?1 AND owner_id = ?4",
          )
            .bind(
              registered.keys.deviceId,
              newDigest,
              clock.current() + 600_000,
              account.userId,
            )
            .run();
        },
      },
    );
    expect(hooked.status).toBe(403);
    expect(await hooked.json()).toEqual({
      error: { code: "device_session_invalid" },
    });
    const row = await deviceRow(registered.keys.deviceId);
    expect(row.recovery_key_revision).toBe(1);
    expect(base64Url(new Uint8Array(row.credential_digest))).toBe(
      base64Url(newDigest),
    );

    // The same exact retry is authorized by the new current credential.
    const retry = await callDevice(
      account,
      documentId,
      "recovery-key",
      {
        method: "POST",
        deviceId: registered.keys.deviceId,
        device: newCredential,
        body,
      },
      dependencies,
    );
    expect(retry.status).toBe(200);
    expect(
      (await deviceRow(registered.keys.deviceId)).recovery_key_revision,
    ).toBe(1);
  });
});

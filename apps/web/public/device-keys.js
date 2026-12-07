/*
 * Phase 6 device identity and E2EE local store (#207).
 *
 * One account, one browser profile, and one planner document get one ECDH
 * P-256 device key and one ECDSA P-256 recovery key. Both keypairs are
 * generated non-extractable; the public point is exported and the private
 * `CryptoKey` objects are persisted directly through structured clone. Only
 * the public P-256 point and the derived device identifier ever leave this
 * module.
 *
 * Storage is a separate database, `tanikun-e2ee`, so it never reuses the Phase
 * 5 `tanikun-planner` account key scope. Records are keyed by account handle,
 * normalized API origin, planner document id, and profile id. The database is
 * also partitioned by the browser profile, so a new profile starts empty and
 * becomes a new pending device rather than silently replacing a registered
 * one.
 *
 * Every session continuation takes the shared Phase 5 auth mutation lock
 * (`tanikun-auth-v1`, the same lock `auth-state.js` and `sync-coordinator.js`
 * use), rechecks the caller's account-generation fence inside that lock, and
 * commits its IndexedDB transaction before releasing it. A full registration,
 * renewal, or recovery continuation additionally holds the per-device flow lock
 * `tanikun-e2ee-flow:<scope>` for its whole request ordering, durable staging,
 * confirm/read-back, and installation. Concurrent tabs of one account therefore
 * create the keypair and the bootstrap proof exactly once and cannot overwrite
 * each other's durable slot or winning credential. Session mutations require
 * the Web Locks API and fail closed with `locks_unavailable` without it.
 *
 * The exported `registerDeviceFlow`, `renewDeviceFlow`, `recoverDeviceFlow`, and
 * `maintainDeviceFlow` entry points own the HTTP ordering through an injected
 * transport. That transport receives the device identifier, the current
 * credential where the route needs `X-Tanikun-Device`, and semantic request
 * bodies; it returns the parsed success JSON and rejects non-success responses
 * with `{status, code}`. The flow derives a domain-separated SHA-256 session
 * discriminator from the raw Phase 5 CSRF token and stores only that discriminator;
 * the raw token never enters IndexedDB.
 *
 * This module does no payload encryption, no key-state initialization, and no
 * pairing. It never logs, serializes, or returns private key material.
 */

import {
  decodeBase64Url,
  encodeBase64Url,
  encodeDeviceIdPreimage,
  encodeDeviceRecoveryPreimage,
  validateDeviceId,
} from "./sync-contract-e2ee.mjs";

// Matches the Worker's credential renewal window (30 days). The browser starts
// proactive renewal inside this window, before the credential expires.
export const CREDENTIAL_RENEWAL_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
export const CREDENTIAL_RENEWAL_MARGIN_MS = 60 * 60 * 1000;

export const E2EE_DEVICE_DATABASE = "tanikun-e2ee";
export const E2EE_DEVICE_VERSION = 1;

// The Phase 5 auth mutation lock. Sign-in, sign-out, and account switch take
// this lock before writing a new generation; every device session write takes
// it while it checks the generation and commits.
export const AUTH_MUTATION_LOCK = "tanikun-auth-v1";

// Layout from docs/PHASE_6.md. #207 writes `keys`, `credentials`, `recoveries`,
// `recovery_keys`, and `recovery`; the other stores stay empty until #208 and
// #209 add epoch, wrap, counter, pairing, and grant records.
export const E2EE_DEVICE_STORES = Object.freeze([
  "keys",
  "wraps",
  "counters",
  "pairings",
  "grants",
  "credentials",
  "recoveries",
  "recovery_keys",
  "recovery",
]);

export const SESSION_DISCRIMINATOR_LABEL =
  "tanikun-e2ee-session-discriminator-v1:";

export const DEVICE_KEY_LOCK_PREFIX = "tanikun-e2ee-device:";
export const DEVICE_CREDENTIAL_LOCK_PREFIX = "tanikun-e2ee-credential:";
export const DEVICE_FLOW_LOCK_PREFIX = "tanikun-e2ee-flow:";

const DEVICE_RECORD_VERSION = 1;
const CREDENTIAL_RECORD_VERSION = 1;
const HANDLE = /^[A-Za-z0-9_-]{43}$/u;
const DOCUMENT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const PROFILE = /^[A-Za-z0-9_-]{1,64}$/u;

export class DeviceKeyError extends Error {
  constructor(code) {
    super(code);
    this.name = "DeviceKeyError";
    this.code = code;
  }
}

// A definitive transport failure from a device flow. `status` is the HTTP
// status, or 0 when the response was lost or the network failed.
export class DeviceFlowError extends DeviceKeyError {
  constructor(code, { status = 0 } = {}) {
    super(code);
    this.name = "DeviceFlowError";
    this.status = status;
  }
}

const textEncoder = new TextEncoder();

// The raw Phase 5 CSRF token is never persisted. The durable slots bind a
// domain-separated SHA-256 discriminator with the same reload and re-sign-in
// behavior as the token itself.
export async function deriveSessionDiscriminator(cryptoProvider, token) {
  if (!cryptoProvider?.subtle) throw new DeviceKeyError("crypto_unavailable");
  try {
    decodeBase64Url(token, 32, "invalid_session");
  } catch {
    throw new DeviceKeyError("invalid_session");
  }
  let digest;
  try {
    digest = await cryptoProvider.subtle.digest(
      "SHA-256",
      textEncoder.encode(`${SESSION_DISCRIMINATOR_LABEL}${token}`),
    );
  } catch {
    throw new DeviceKeyError("crypto_unavailable");
  }
  return encodeBase64Url(new Uint8Array(digest));
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireHandle(value, code = "invalid_account_handle") {
  if (typeof value !== "string" || !HANDLE.test(value))
    throw new DeviceKeyError(code);
  return value;
}

function requireDeviceId(value) {
  try {
    validateDeviceId(value);
  } catch {
    throw new DeviceKeyError("invalid_device_id");
  }
  return value;
}

function normalizeOrigin(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new DeviceKeyError("invalid_scope");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new DeviceKeyError("invalid_scope");
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "")
    throw new DeviceKeyError("invalid_scope");
  return url.origin;
}

function requireProfile(value) {
  if (typeof value !== "string" || !PROFILE.test(value))
    throw new DeviceKeyError("invalid_scope");
  return value;
}

function requireScope(scope, profileId) {
  if (!isRecord(scope)) throw new DeviceKeyError("invalid_scope");
  if (
    typeof scope.documentId !== "string" ||
    !DOCUMENT_ID.test(scope.documentId)
  )
    throw new DeviceKeyError("invalid_scope");
  return {
    accountHandle: requireHandle(scope.accountHandle),
    apiOrigin: normalizeOrigin(scope.apiOrigin),
    documentId: scope.documentId,
    profileId: requireProfile(scope.profileId ?? profileId),
  };
}

function scopeKey(scope) {
  // A JSON array, not a `:`-joined string, so no account handle, origin, or
  // document id can absorb another field. The `tanikun-planner` scope strings
  // never collide with this database or these keys.
  return JSON.stringify([
    "tanikun-e2ee-device-v1",
    scope.accountHandle,
    scope.apiOrigin,
    scope.documentId,
    scope.profileId,
  ]);
}

function deviceLockName(scope) {
  return `${DEVICE_KEY_LOCK_PREFIX}${scopeKey(scope)}`;
}

function credentialLockName(scope) {
  return `${DEVICE_CREDENTIAL_LOCK_PREFIX}${scopeKey(scope)}`;
}

function flowLockName(scope) {
  return `${DEVICE_FLOW_LOCK_PREFIX}${scopeKey(scope)}`;
}

function requirePublicKey(value) {
  if (!isRecord(value)) throw new DeviceKeyError("invalid_record");
  const keys = Object.keys(value);
  if (
    keys.length !== 3 ||
    value.crv !== "P-256" ||
    typeof value.x !== "string" ||
    typeof value.y !== "string"
  )
    throw new DeviceKeyError("invalid_record");
  decodeBase64Url(value.x, 32, "public_key.x");
  decodeBase64Url(value.y, 32, "public_key.y");
  return { crv: value.crv, x: value.x, y: value.y };
}

function requireBytes(value, length, code) {
  if (typeof value !== "string") throw new DeviceKeyError(code);
  try {
    return decodeBase64Url(value, length, code);
  } catch {
    throw new DeviceKeyError(code);
  }
}

function requireToken(value, code) {
  if (typeof value !== "string") throw new DeviceKeyError(code);
  try {
    decodeBase64Url(value, 32, code);
  } catch {
    throw new DeviceKeyError(code);
  }
  return value;
}

function requireTimestamp(value, code = "invalid_record") {
  if (!Number.isSafeInteger(value) || value < 0) throw new DeviceKeyError(code);
  return value;
}

function requireRotationId(value) {
  return requireBytes(value, 16, "invalid_rotation_id");
}

function requestDone(request) {
  return new Promise((resolve, reject) => {
    request.addEventListener("success", () => resolve(request.result), {
      once: true,
    });
    request.addEventListener(
      "error",
      () => reject(request.error ?? new DeviceKeyError("unavailable")),
      { once: true },
    );
  });
}

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.addEventListener("complete", resolve, { once: true });
    transaction.addEventListener(
      "abort",
      () => reject(transaction.error ?? new DeviceKeyError("unavailable")),
      { once: true },
    );
  });
}

// Session mutations require the Web Locks API. Without it there is no
// cross-tab coordination for generation fencing, proof creation, or the
// durable slots, so the module fails closed instead of running unlocked.
function withLock(locks, name, operation) {
  if (!locks?.request)
    return Promise.reject(new DeviceKeyError("locks_unavailable"));
  return locks.request(name, { mode: "exclusive" }, operation);
}

async function checkFence(fence) {
  await fence();
}

// Every session continuation is bound to the caller's account generation via
// the fence, and serialized with sign-in and sign-out on the shared auth lock.
// The fence runs before the operation and again immediately before the lock is
// released. A switch cannot commit in between because it needs the same lock.
function withAuthMutation(locks, authLock, fence, operation) {
  if (!locks?.request)
    return Promise.reject(new DeviceKeyError("locks_unavailable"));
  const run = async () => {
    await checkFence(fence);
    const result = await operation();
    await checkFence(fence);
    return result;
  };
  return locks.request(authLock, { mode: "exclusive" }, run);
}

function randomBytes(cryptoProvider, length) {
  const bytes = new Uint8Array(length);
  if (!cryptoProvider?.getRandomValues)
    throw new DeviceKeyError("crypto_unavailable");
  cryptoProvider.getRandomValues(bytes);
  return bytes;
}

// Generate a non-extractable P-256 keypair. A generated asymmetric pair keeps
// an exportable public key even when the pair is non-extractable, so the public
// point can be exported without ever materializing the private scalar. The
// persisted private `CryptoKey` is the generated key itself.
async function generateKeypair(cryptoProvider, algorithm, usages) {
  let pair;
  let publicJwk;
  try {
    pair = await cryptoProvider.subtle.generateKey(
      { name: algorithm, namedCurve: "P-256" },
      false,
      [...usages],
    );
    publicJwk = await cryptoProvider.subtle.exportKey("jwk", pair.publicKey);
  } catch {
    throw new DeviceKeyError("crypto_unavailable");
  }
  const publicKey = requirePublicKey({
    crv: "P-256",
    x: publicJwk.x,
    y: publicJwk.y,
  });
  return { publicKey, privateKey: pair.privateKey };
}

async function deriveDeviceId(cryptoProvider, publicKey) {
  let digest;
  try {
    digest = await cryptoProvider.subtle.digest(
      "SHA-256",
      encodeDeviceIdPreimage({ public_key: publicKey }),
    );
  } catch {
    throw new DeviceKeyError("crypto_unavailable");
  }
  const deviceId = encodeBase64Url(new Uint8Array(digest));
  validateDeviceId(deviceId);
  return deviceId;
}

function publicIdentity(record) {
  // Only public protocol fields. The CryptoKey members stay inside the store.
  return {
    deviceId: record.deviceId,
    publicKey: { ...record.publicKey },
    recoveryPublicKey: { ...record.recoveryPublicKey },
    createdAt: record.createdAt,
  };
}

function validateKeyRecord(value) {
  if (!isRecord(value)) throw new DeviceKeyError("invalid_record");
  if (value.version !== DEVICE_RECORD_VERSION)
    throw new DeviceKeyError("invalid_record");
  if (typeof value.deviceId !== "string")
    throw new DeviceKeyError("invalid_record");
  validateDeviceId(value.deviceId);
  const publicKey = requirePublicKey(value.publicKey);
  const recoveryPublicKey = requirePublicKey(value.recoveryPublicKey);
  const createdAt = requireTimestamp(value.createdAt);
  if (
    !(value.devicePrivateKey instanceof CryptoKey) ||
    !(value.recoveryPrivateKey instanceof CryptoKey)
  )
    throw new DeviceKeyError("invalid_record");
  return {
    version: DEVICE_RECORD_VERSION,
    deviceId: value.deviceId,
    publicKey,
    recoveryPublicKey,
    devicePrivateKey: value.devicePrivateKey,
    recoveryPrivateKey: value.recoveryPrivateKey,
    createdAt,
  };
}

function validateCredentialRecord(value) {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) throw new DeviceKeyError("invalid_record");
  if (
    value.version !== undefined &&
    value.version !== CREDENTIAL_RECORD_VERSION
  )
    throw new DeviceKeyError("invalid_record");
  const record = {
    version: CREDENTIAL_RECORD_VERSION,
    deviceId: requireHandle(value.deviceId, "invalid_device_id"),
    credential: requireToken(value.credential, "invalid_credential"),
    expiresAt: requireTimestamp(value.expiresAt),
    revision: requireTimestamp(value.revision ?? 0),
  };
  if (
    value.graceCredential !== undefined ||
    value.graceExpiresAt !== undefined
  ) {
    record.graceCredential = requireToken(
      value.graceCredential,
      "invalid_credential",
    );
    record.graceExpiresAt = requireTimestamp(value.graceExpiresAt);
  }
  const hasCandidate =
    value.rotationId !== undefined ||
    value.candidate !== undefined ||
    value.candidateExpiresAt !== undefined ||
    value.candidateSessionDigest !== undefined ||
    value.candidatePredecessor !== undefined;
  if (hasCandidate) {
    record.rotationId = encodeBase64Url(requireRotationId(value.rotationId));
    record.candidate = requireToken(value.candidate, "invalid_credential");
    record.candidateExpiresAt = requireTimestamp(value.candidateExpiresAt);
    record.candidateSessionDigest = requireToken(
      value.candidateSessionDigest,
      "invalid_session",
    );
    record.candidatePredecessor = requireToken(
      value.candidatePredecessor,
      "invalid_credential",
    );
  }
  return record;
}

function validateCandidateRecord(value) {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) throw new DeviceKeyError("invalid_record");
  if (value.version !== CREDENTIAL_RECORD_VERSION)
    throw new DeviceKeyError("invalid_record");
  const record = {
    version: CREDENTIAL_RECORD_VERSION,
    deviceId: requireHandle(value.deviceId, "invalid_device_id"),
    recoveryId: encodeBase64Url(requireRotationId(value.recoveryId)),
    credential: requireToken(value.credential, "invalid_credential"),
    expiresAt: requireTimestamp(value.expiresAt),
    sessionDigest: requireToken(value.sessionDigest, "invalid_session"),
  };
  if (value.predecessor !== undefined) {
    record.predecessor = requireToken(value.predecessor, "invalid_credential");
  }
  return record;
}

function openDatabase(indexedDBProvider) {
  return new Promise((resolve, reject) => {
    let opening;
    try {
      opening = indexedDBProvider.open(
        E2EE_DEVICE_DATABASE,
        E2EE_DEVICE_VERSION,
      );
    } catch {
      reject(new DeviceKeyError("unavailable"));
      return;
    }
    opening.addEventListener(
      "upgradeneeded",
      () => {
        for (const store of E2EE_DEVICE_STORES) {
          if (!opening.result.objectStoreNames.contains(store))
            opening.result.createObjectStore(store);
        }
      },
      { once: true },
    );
    opening.addEventListener("success", () => resolve(opening.result), {
      once: true,
    });
    opening.addEventListener(
      "error",
      () => reject(opening.error ?? new DeviceKeyError("unavailable")),
      { once: true },
    );
  });
}

// Pure restart decision from docs/PHASE_6.md: a committed candidate proves
// success through an authenticated read; the matching grace predecessor may
// perform the exact read-back; a still-current predecessor may complete the
// pending mutation; a different session or a dead slot drops the slot and
// restarts. The caller owns the HTTP sends; this module owns the durable slot.
export function planCredentialMaintenance({
  now,
  sessionDigest,
  current = null,
  renewalSlot = null,
  recoverySlot = null,
}) {
  if (renewalSlot !== null) {
    if (renewalSlot.sessionDigest !== sessionDigest)
      return { action: "restart_renewal", discard: "renewal" };
    // A committed candidate can already be the local current credential.
    if (current !== null && current.credential === renewalSlot.credential)
      return { action: "installed_read_back", discard: "renewal" };
    if (current !== null && current.credential === renewalSlot.predecessor) {
      if (renewalSlot.expiresAt > now) return { action: "complete_pending" };
      // The server may have committed the confirm that the browser never
      // received. Keep the durable slot and resolve the exact committed
      // read-back with the persisted candidate as the header before any
      // discard, even after the staging and grace deadlines.
      return { action: "committed_read_back" };
    }
    if (
      current !== null &&
      current.graceCredential === renewalSlot.predecessor &&
      current.graceExpiresAt > now
    )
      return { action: "grace_read_back" };
    return { action: "restart_recovery", discard: "renewal" };
  }
  if (recoverySlot !== null) {
    if (
      recoverySlot.sessionDigest !== sessionDigest ||
      recoverySlot.expiresAt <= now
    )
      return { action: "restart_recovery", discard: "recovery" };
    return { action: "recovery_confirm" };
  }
  return { action: "none" };
}

function requireTransport(transport) {
  if (!isRecord(transport)) throw new DeviceKeyError("invalid_transport");
  for (const method of [
    "register",
    "renewOptions",
    "renewConfirm",
    "recoveryOptions",
    "recoveryVerify",
    "recoveryConfirm",
  ]) {
    if (typeof transport[method] !== "function")
      throw new DeviceKeyError("invalid_transport");
  }
  return transport;
}

const RETRYABLE_FLOW_CODES = new Set([
  "rate_limited",
  "recent_auth_required",
  "origin_forbidden",
  "csrf_forbidden",
  "unauthorized",
  "request_timeout",
  "too_early",
  "temporarily_unavailable",
]);

const DEFINITIVE_FLOW_CODES = new Set([
  "credential_rotation_stale",
  "device_session_invalid",
  "device_recovery_failed",
  "device_pending",
  "challenge_expired",
  "challenge_replayed",
  "invalid_signature",
]);

// Registration-only dispositions. They must not erase a possibly committed
// renewal or recovery candidate: session admission can return
// `400 malformed_request` before it evaluates the candidate.
const REGISTRATION_DEFINITIVE_FLOW_CODES = new Set([
  "device_limit_exceeded",
  "device_key_conflict",
  "malformed_request",
]);

function flowFailure(error) {
  const status = Number.isInteger(error?.status)
    ? error.status
    : Number.isInteger(error?.statusCode)
      ? error.statusCode
      : 0;
  const code =
    typeof error?.code === "string" && /^[a-z0-9_]{1,64}$/u.test(error.code)
      ? error.code
      : "network";
  const retryAfter = Number.isSafeInteger(error?.retryAfter)
    ? error.retryAfter
    : Number.isSafeInteger(error?.retry_after)
      ? error.retry_after
      : undefined;
  return {
    status,
    code,
    ...(retryAfter === undefined ? {} : { retryAfter }),
  };
}

// A 429/408/425/5xx, a lost response, a session or recent-auth admission
// failure, or any unknown 4xx establishes nothing about the exact operation.
// Those outcomes must keep the only durable proof of a possibly committed
// candidate. Only the route's definitive candidate/proof dispositions may
// discard the slot.
function isUnconfirmed(failure, { registration = false } = {}) {
  // A definitive code wins over the HTTP class: `401 device_recovery_failed`
  // is a rejected ECDSA proof, while `401 unauthorized` is a session admission
  // failure that must preserve any staged state.
  if (DEFINITIVE_FLOW_CODES.has(failure.code)) return false;
  if (registration && REGISTRATION_DEFINITIVE_FLOW_CODES.has(failure.code))
    return false;
  if (
    failure.status === 0 ||
    failure.status === 401 ||
    failure.status === 408 ||
    failure.status === 425 ||
    failure.status === 429 ||
    failure.status >= 500
  )
    return true;
  if (RETRYABLE_FLOW_CODES.has(failure.code)) return true;
  return failure.status >= 400;
}

function pendingResult(failure, extra) {
  return {
    status: "pending",
    reason: failure.code,
    ...(failure.retryAfter === undefined
      ? {}
      : { retryAfterSeconds: failure.retryAfter }),
    ...extra,
  };
}

function flowError(failure) {
  return new DeviceFlowError(failure.code, { status: failure.status });
}

function requireServerValue(value, length) {
  try {
    decodeBase64Url(value, length, "malformed_response");
  } catch {
    throw new DeviceFlowError("malformed_response");
  }
  return value;
}

function requireServerEnvelope(result, { grace = false } = {}) {
  if (!isRecord(result) || !isRecord(result.device))
    throw new DeviceFlowError("malformed_response");
  const credentialExpiresAt = requireTimestamp(
    result.device.credential_expires_at,
    "malformed_response",
  );
  const credentialRevision = requireTimestamp(
    result.credential_revision,
    "malformed_response",
  );
  if (!grace) return { credentialExpiresAt, credentialRevision };
  const graceExpiresAt = requireTimestamp(
    result.grace_expires_at,
    "malformed_response",
  );
  return { credentialExpiresAt, graceExpiresAt, credentialRevision };
}

export function createDeviceKeyStore({
  indexedDB: indexedDBProvider = globalThis.indexedDB,
  crypto: cryptoProvider = globalThis.crypto,
  locks = globalThis.navigator?.locks,
  authLock = AUTH_MUTATION_LOCK,
  profileId = "default",
  now = Date.now,
  fence: defaultFence = null,
} = {}) {
  if (!indexedDBProvider) throw new DeviceKeyError("unavailable");
  if (!cryptoProvider?.subtle) throw new DeviceKeyError("crypto_unavailable");
  requireProfile(profileId);
  let opening;
  let closed = false;

  function requireFence(fence) {
    const checked = fence ?? defaultFence;
    if (typeof checked !== "function")
      throw new DeviceKeyError("generation_required");
    return checked;
  }

  function open() {
    if (closed) return Promise.reject(new DeviceKeyError("closed"));
    if (!opening) {
      opening = openDatabase(indexedDBProvider).catch((error) => {
        opening = undefined;
        throw error;
      });
    }
    return opening;
  }

  async function readStore(store, key) {
    const database = await open();
    const transaction = database.transaction(store, "readonly");
    const value = await requestDone(transaction.objectStore(store).get(key));
    await transactionDone(transaction);
    return value;
  }

  async function writeStore(store, key, value) {
    const database = await open();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(store, "readwrite");
      const objectStore = transaction.objectStore(store);
      try {
        if (value === undefined) objectStore.delete(key);
        else objectStore.put(value, key);
      } catch (error) {
        reject(error);
        try {
          transaction.abort();
        } catch {
          // The transaction may already be inactive.
        }
        return;
      }
      transaction.addEventListener("complete", resolve, { once: true });
      transaction.addEventListener(
        "abort",
        () => reject(transaction.error ?? new DeviceKeyError("unavailable")),
        { once: true },
      );
    });
  }

  async function readKeyRecord(scope) {
    const value = await readStore("keys", scopeKey(scope));
    if (value === undefined) return null;
    return validateKeyRecord(value);
  }

  // A new keypair means a new pending device. The same transaction drops the
  // old scope's credential, candidate, recovery-key, and bootstrap records so
  // a partially cleared profile never presents a registered device's
  // credential beside a new public key. The server row is never replaced: the
  // new key registers as its own pending device.
  async function createKeyRecord(scope, record) {
    const database = await open();
    const key = scopeKey(scope);
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(
        ["keys", "credentials", "recoveries", "recovery_keys", "recovery"],
        "readwrite",
      );
      try {
        transaction.objectStore("keys").add(record, key);
        transaction.objectStore("credentials").delete(key);
        transaction.objectStore("recoveries").delete(key);
        transaction.objectStore("recovery_keys").delete(key);
        transaction.objectStore("recovery").delete(key);
      } catch (error) {
        reject(error);
        try {
          transaction.abort();
        } catch {
          // The transaction may already be inactive.
        }
        return;
      }
      transaction.addEventListener("complete", resolve, { once: true });
      transaction.addEventListener(
        "abort",
        () => reject(transaction.error ?? new DeviceKeyError("unavailable")),
        { once: true },
      );
    });
  }

  async function readRegistrationRecoveryLocked(scope) {
    const value = await readStore("recovery", scopeKey(scope));
    if (value === undefined || value === null) return null;
    if (!isRecord(value)) throw new DeviceKeyError("invalid_record");
    return {
      secret: requireToken(value.secret, "invalid_recovery_secret"),
      createdAt: requireTimestamp(value.createdAt),
    };
  }

  async function ensureDeviceLocked(scope) {
    const existing = await readKeyRecord(scope);
    if (existing !== null) {
      const expected = await deriveDeviceId(cryptoProvider, existing.publicKey);
      if (expected !== existing.deviceId)
        throw new DeviceKeyError("invalid_record");
      return { ...publicIdentity(existing), created: false };
    }
    const deviceKeys = await generateKeypair(cryptoProvider, "ECDH", [
      "deriveKey",
      "deriveBits",
    ]);
    const recoveryKeys = await generateKeypair(cryptoProvider, "ECDSA", [
      "sign",
      "verify",
    ]);
    const deviceId = await deriveDeviceId(cryptoProvider, deviceKeys.publicKey);
    const record = {
      version: DEVICE_RECORD_VERSION,
      deviceId,
      publicKey: deviceKeys.publicKey,
      recoveryPublicKey: recoveryKeys.publicKey,
      devicePrivateKey: deviceKeys.privateKey,
      recoveryPrivateKey: recoveryKeys.privateKey,
      createdAt: now(),
    };
    requireTimestamp(record.createdAt);
    try {
      await createKeyRecord(scope, record);
    } catch (error) {
      // Without Web Locks, a concurrent tab can win the `add`. Adopt the
      // winner instead of generating a second device identity.
      const winner = await readKeyRecord(scope);
      if (error?.name !== "ConstraintError" || winner === null) throw error;
      return { ...publicIdentity(winner), created: false };
    }
    return { ...publicIdentity(record), created: true };
  }

  async function ensureDeviceLockedWithBootstrap(scope) {
    const device = await ensureDeviceLocked(scope);
    let recovery = await readRegistrationRecoveryLocked(scope);
    if (recovery === null) {
      recovery = {
        secret: encodeBase64Url(randomBytes(cryptoProvider, 32)),
        createdAt: now(),
      };
      await writeStore("recovery", scopeKey(scope), recovery);
    }
    return { ...device, registrationRecovery: recovery.secret };
  }

  async function credentialLocked(scope, operation) {
    return withLock(locks, credentialLockName(scope), operation);
  }

  async function deviceLocked(scope, operation) {
    return withLock(locks, deviceLockName(scope), operation);
  }

  async function ensureDevice(scopeInput, options = {}) {
    const scope = requireScope(scopeInput, profileId);
    const fence = requireFence(options.fence);
    return withAuthMutation(locks, authLock, fence, () =>
      deviceLocked(scope, () => ensureDeviceLocked(scope)),
    );
  }

  // Hold the per-device flow lock across a complete continuation: options or
  // verify, durable staging, confirm or committed read-back, and installation.
  // A second tab cannot overwrite the durable slot while an earlier confirm has
  // committed on the server. Individual stores still take the short
  // tanikun-auth-v1 fence around their IndexedDB writes.
  async function withDeviceFlow(scopeInput, options = {}, operation) {
    const scope = requireScope(scopeInput, profileId);
    const fence = requireFence(options.fence);
    if (typeof operation !== "function")
      throw new DeviceKeyError("invalid_operation");
    if (!locks?.request) throw new DeviceKeyError("locks_unavailable");
    return locks.request(
      flowLockName(scope),
      { mode: "exclusive" },
      async () => {
        await checkFence(fence);
        const result = await operation();
        await checkFence(fence);
        return result;
      },
    );
  }

  async function readDevice(scopeInput) {
    const scope = requireScope(scopeInput, profileId);
    const record = await readKeyRecord(scope);
    return record === null ? null : publicIdentity(record);
  }

  // #208 payload encryption needs the non-extractable device private key for
  // one ECDH unwrap of the device's own epoch wrap. The handle stays in memory
  // only: it is never serialized, returned as JSON, logged, or placed in a URL.
  // Callers drop the reference on sign-out, account switch, or generation
  // change; JavaScript cannot guarantee zeroization.
  async function readDeviceKeyMaterial(scopeInput) {
    const scope = requireScope(scopeInput, profileId);
    const record = await readKeyRecord(scope);
    if (record === null) return null;
    return {
      deviceId: record.deviceId,
      publicKey: { ...record.publicKey },
      devicePrivateKey: record.devicePrivateKey,
    };
  }

  async function readKeyRecordOrThrow(scope) {
    const record = await readKeyRecord(scope);
    if (record === null) throw new DeviceKeyError("device_missing");
    return record;
  }

  async function signRecoveryChallenge(
    scopeInput,
    { accountHandle, deviceId, challenge },
    options = {},
  ) {
    const scope = requireScope(scopeInput, profileId);
    const fence = requireFence(options.fence);
    const handle = requireHandle(accountHandle);
    if (handle !== scope.accountHandle)
      throw new DeviceKeyError("invalid_account_handle");
    requireDeviceId(deviceId);
    const challengeBytes = requireBytes(challenge, 32, "invalid_challenge");
    const preimage = encodeDeviceRecoveryPreimage({
      account_handle: handle,
      device_id: deviceId,
      challenge: encodeBase64Url(challengeBytes),
    });
    return withAuthMutation(locks, authLock, fence, () =>
      credentialLocked(scope, async () => {
        const record = await readKeyRecordOrThrow(scope);
        if (record.deviceId !== deviceId)
          throw new DeviceKeyError("invalid_device_id");
        let signature;
        try {
          signature = await cryptoProvider.subtle.sign(
            { name: "ECDSA", hash: "SHA-256" },
            record.recoveryPrivateKey,
            preimage,
          );
        } catch {
          throw new DeviceKeyError("crypto_unavailable");
        }
        const bytes = new Uint8Array(signature);
        if (bytes.length !== 64) throw new DeviceKeyError("invalid_signature");
        return { signature: encodeBase64Url(bytes) };
      }),
    );
  }

  async function readCredential(scopeInput) {
    const scope = requireScope(scopeInput, profileId);
    return validateCredentialRecord(
      await readStore("credentials", scopeKey(scope)),
    );
  }

  async function writeCredential(scopeInput, record, options = {}) {
    const scope = requireScope(scopeInput, profileId);
    const fence = requireFence(options.fence);
    const checked = validateCredentialRecord(record);
    if (checked === null) throw new DeviceKeyError("invalid_credential");
    return withAuthMutation(locks, authLock, fence, () =>
      credentialLocked(scope, async () => {
        await writeStore("credentials", scopeKey(scope), checked);
        return { ...checked };
      }),
    );
  }

  // A candidate is persisted durably before its confirm request. The slot
  // carries the staging expiry, the bound session, and the predecessor it was
  // staged against; the installed lifetime only arrives with the confirm
  // response.
  async function stageRenewalCandidate(
    scopeInput,
    { rotationId, credential, expiresAt, sessionDigest },
    options = {},
  ) {
    const scope = requireScope(scopeInput, profileId);
    const fence = requireFence(options.fence);
    const checkedRotationId = encodeBase64Url(requireRotationId(rotationId));
    const checkedCredential = requireToken(credential, "invalid_credential");
    const checkedExpiry = requireTimestamp(expiresAt);
    const checkedSession = requireToken(sessionDigest, "invalid_session");
    return withAuthMutation(locks, authLock, fence, () =>
      credentialLocked(scope, async () => {
        const current = validateCredentialRecord(
          await readStore("credentials", scopeKey(scope)),
        );
        if (current === null) throw new DeviceKeyError("credential_missing");
        const next = {
          ...current,
          rotationId: checkedRotationId,
          candidate: checkedCredential,
          candidateExpiresAt: checkedExpiry,
          candidateSessionDigest: checkedSession,
          candidatePredecessor: current.credential,
        };
        await writeStore("credentials", scopeKey(scope), next);
        return {
          rotationId: checkedRotationId,
          candidate: checkedCredential,
          candidateExpiresAt: checkedExpiry,
          sessionDigest: checkedSession,
          predecessor: current.credential,
        };
      }),
    );
  }

  async function readRenewalCandidate(scopeInput) {
    const scope = requireScope(scopeInput, profileId);
    const current = await readCredential(scope);
    if (current === null || current.rotationId === undefined) return null;
    return {
      rotationId: current.rotationId,
      candidate: current.candidate,
      candidateExpiresAt: current.candidateExpiresAt,
      sessionDigest: current.candidateSessionDigest,
      predecessor: current.candidatePredecessor,
    };
  }

  // Install the confirmed candidate. The caller must present the exact
  // operation identity and the credential lifetime from the confirm response;
  // the staging expiry is never promoted to the installed credential. The
  // record write clears the candidate fields atomically.
  async function installRenewalCandidate(
    scopeInput,
    confirmation,
    options = {},
  ) {
    const scope = requireScope(scopeInput, profileId);
    const fence = requireFence(options.fence);
    const rotationId = encodeBase64Url(
      requireRotationId(confirmation.rotationId),
    );
    const credential = requireToken(
      confirmation.credential,
      "invalid_credential",
    );
    const credentialExpiresAt = requireTimestamp(
      confirmation.credentialExpiresAt,
    );
    const graceExpiresAt = requireTimestamp(confirmation.graceExpiresAt);
    return withAuthMutation(locks, authLock, fence, () =>
      credentialLocked(scope, async () => {
        const current = validateCredentialRecord(
          await readStore("credentials", scopeKey(scope)),
        );
        if (
          current === null ||
          current.rotationId !== rotationId ||
          current.candidate !== credential
        )
          throw new DeviceKeyError("candidate_mismatch");
        const next = {
          version: CREDENTIAL_RECORD_VERSION,
          deviceId: current.deviceId,
          credential,
          expiresAt: credentialExpiresAt,
          revision:
            confirmation.credentialRevision ?? (current.revision ?? 0) + 1,
          graceCredential: current.credential,
          graceExpiresAt,
        };
        await writeStore("credentials", scopeKey(scope), next);
        return { ...next };
      }),
    );
  }

  async function clearRenewalCandidate(scopeInput, options = {}) {
    const scope = requireScope(scopeInput, profileId);
    const fence = requireFence(options.fence);
    return withAuthMutation(locks, authLock, fence, () =>
      credentialLocked(scope, async () => {
        const current = validateCredentialRecord(
          await readStore("credentials", scopeKey(scope)),
        );
        if (current === null || current.rotationId === undefined) return;
        const next = {
          version: CREDENTIAL_RECORD_VERSION,
          deviceId: current.deviceId,
          credential: current.credential,
          expiresAt: current.expiresAt,
          revision: current.revision,
          ...(current.graceCredential === undefined
            ? {}
            : {
                graceCredential: current.graceCredential,
                graceExpiresAt: current.graceExpiresAt,
              }),
        };
        await writeStore("credentials", scopeKey(scope), next);
      }),
    );
  }

  async function readRecoveryCandidate(scopeInput) {
    const scope = requireScope(scopeInput, profileId);
    return validateCandidateRecord(
      await readStore("recoveries", scopeKey(scope)),
    );
  }

  async function stageRecoveryCandidate(
    scopeInput,
    { recoveryId, credential, expiresAt, sessionDigest },
    options = {},
  ) {
    const scope = requireScope(scopeInput, profileId);
    const fence = requireFence(options.fence);
    const checkedRecoveryId = encodeBase64Url(requireRotationId(recoveryId));
    const checkedCredential = requireToken(credential, "invalid_credential");
    const checkedExpiry = requireTimestamp(expiresAt);
    const checkedSession = requireToken(sessionDigest, "invalid_session");
    return withAuthMutation(locks, authLock, fence, () =>
      credentialLocked(scope, async () => {
        const device = await readKeyRecordOrThrow(scope);
        const current = validateCredentialRecord(
          await readStore("credentials", scopeKey(scope)),
        );
        const record = {
          version: CREDENTIAL_RECORD_VERSION,
          deviceId: device.deviceId,
          recoveryId: checkedRecoveryId,
          credential: checkedCredential,
          expiresAt: checkedExpiry,
          sessionDigest: checkedSession,
          ...(current === null ? {} : { predecessor: current.credential }),
        };
        await writeStore("recoveries", scopeKey(scope), record);
        return { ...record };
      }),
    );
  }

  // Install the confirmed recovery candidate and remove its staged record in
  // one transaction. The operation identity must match exactly.
  async function installRecoveryCandidate(
    scopeInput,
    confirmation,
    options = {},
  ) {
    const scope = requireScope(scopeInput, profileId);
    const fence = requireFence(options.fence);
    const recoveryId = encodeBase64Url(
      requireRotationId(confirmation.recoveryId),
    );
    const credential = requireToken(
      confirmation.credential,
      "invalid_credential",
    );
    const credentialExpiresAt = requireTimestamp(
      confirmation.credentialExpiresAt,
    );
    const graceExpiresAt = requireTimestamp(confirmation.graceExpiresAt);
    return withAuthMutation(locks, authLock, fence, () =>
      credentialLocked(scope, async () => {
        const candidate = validateCandidateRecord(
          await readStore("recoveries", scopeKey(scope)),
        );
        if (
          candidate === null ||
          candidate.recoveryId !== recoveryId ||
          candidate.credential !== credential
        )
          throw new DeviceKeyError("candidate_mismatch");
        const previous = validateCredentialRecord(
          await readStore("credentials", scopeKey(scope)),
        );
        const next = {
          version: CREDENTIAL_RECORD_VERSION,
          deviceId: candidate.deviceId,
          credential,
          expiresAt: credentialExpiresAt,
          revision:
            confirmation.credentialRevision ?? (previous?.revision ?? 0) + 1,
          ...(previous === null
            ? {}
            : {
                graceCredential: previous.credential,
                graceExpiresAt,
              }),
        };
        const database = await open();
        const key = scopeKey(scope);
        await new Promise((resolve, reject) => {
          const transaction = database.transaction(
            ["credentials", "recoveries"],
            "readwrite",
          );
          transaction.objectStore("credentials").put(next, key);
          transaction.objectStore("recoveries").delete(key);
          transaction.addEventListener("complete", resolve, { once: true });
          transaction.addEventListener(
            "abort",
            () =>
              reject(transaction.error ?? new DeviceKeyError("unavailable")),
            { once: true },
          );
        });
        return { ...next };
      }),
    );
  }

  async function clearRecoveryCandidate(scopeInput, options = {}) {
    const scope = requireScope(scopeInput, profileId);
    const fence = requireFence(options.fence);
    return withAuthMutation(locks, authLock, fence, () =>
      credentialLocked(scope, async () => {
        await writeStore("recoveries", scopeKey(scope), undefined);
      }),
    );
  }

  async function clearRenewalSlotLocked(scope) {
    const current = validateCredentialRecord(
      await readStore("credentials", scopeKey(scope)),
    );
    if (current === null || current.rotationId === undefined) return;
    await writeStore("credentials", scopeKey(scope), {
      version: CREDENTIAL_RECORD_VERSION,
      deviceId: current.deviceId,
      credential: current.credential,
      expiresAt: current.expiresAt,
      revision: current.revision,
      ...(current.graceCredential === undefined
        ? {}
        : {
            graceCredential: current.graceCredential,
            graceExpiresAt: current.graceExpiresAt,
          }),
    });
  }

  async function clearRecoverySlotLocked(scope) {
    await writeStore("recoveries", scopeKey(scope), undefined);
  }

  // Read the durable slots, apply the restart decision's local discard, and
  // return the action plus the data the caller needs for its next HTTP send.
  async function resolveCredentialMaintenance(scopeInput, options = {}) {
    const scope = requireScope(scopeInput, profileId);
    const fence = requireFence(options.fence);
    const sessionDigest = requireToken(
      options.sessionDigest,
      "invalid_session",
    );
    const currentNow = requireTimestamp(options.now ?? now());
    return withAuthMutation(locks, authLock, fence, () =>
      credentialLocked(scope, async () => {
        const current = validateCredentialRecord(
          await readStore("credentials", scopeKey(scope)),
        );
        const renewal =
          current !== null && current.rotationId !== undefined
            ? {
                rotationId: current.rotationId,
                credential: current.candidate,
                expiresAt: current.candidateExpiresAt,
                sessionDigest: current.candidateSessionDigest,
                predecessor: current.candidatePredecessor,
              }
            : null;
        const recovery = validateCandidateRecord(
          await readStore("recoveries", scopeKey(scope)),
        );
        const plan = planCredentialMaintenance({
          now: currentNow,
          sessionDigest,
          current: current === null ? null : { ...current },
          renewalSlot: renewal,
          recoverySlot: recovery === null ? null : { ...recovery },
        });
        if (plan.discard === "renewal") await clearRenewalSlotLocked(scope);
        if (plan.discard === "recovery") await clearRecoverySlotLocked(scope);
        return {
          ...plan,
          current: current === null ? null : { ...current },
          renewalSlot: renewal,
          recoverySlot: recovery === null ? null : { ...recovery },
        };
      }),
    );
  }

  async function readRecoveryKeyOperation(scopeInput) {
    const scope = requireScope(scopeInput, profileId);
    const value = await readStore("recovery_keys", scopeKey(scope));
    if (value === undefined || value === null) return null;
    if (!isRecord(value)) throw new DeviceKeyError("invalid_record");
    return {
      operationId: encodeBase64Url(requireRotationId(value.operationId)),
      recoveryPublicKey: requirePublicKey(value.recoveryPublicKey),
      createdAt: requireTimestamp(value.createdAt),
      ...(value.sessionDigest === undefined
        ? {}
        : {
            sessionDigest: requireToken(value.sessionDigest, "invalid_session"),
          }),
    };
  }

  async function stageRecoveryKeyOperation(
    scopeInput,
    { operationId, recoveryPublicKey, sessionDigest },
    options = {},
  ) {
    const scope = requireScope(scopeInput, profileId);
    const fence = requireFence(options.fence);
    const record = {
      operationId: encodeBase64Url(requireRotationId(operationId)),
      recoveryPublicKey: requirePublicKey(recoveryPublicKey),
      createdAt: requireTimestamp(now()),
      ...(sessionDigest === undefined
        ? {}
        : { sessionDigest: requireToken(sessionDigest, "invalid_session") }),
    };
    return withAuthMutation(locks, authLock, fence, () =>
      credentialLocked(scope, async () => {
        await writeStore("recovery_keys", scopeKey(scope), record);
        return {
          ...record,
          recoveryPublicKey: { ...record.recoveryPublicKey },
        };
      }),
    );
  }

  async function clearRecoveryKeyOperation(scopeInput, options = {}) {
    const scope = requireScope(scopeInput, profileId);
    const fence = requireFence(options.fence);
    return withAuthMutation(locks, authLock, fence, () =>
      credentialLocked(scope, async () => {
        await writeStore("recovery_keys", scopeKey(scope), undefined);
      }),
    );
  }

  async function readRegistrationRecovery(scopeInput) {
    const scope = requireScope(scopeInput, profileId);
    return readRegistrationRecoveryLocked(scope);
  }

  async function writeRegistrationRecovery(
    scopeInput,
    { secret },
    options = {},
  ) {
    const scope = requireScope(scopeInput, profileId);
    const fence = requireFence(options.fence);
    const checked = requireToken(secret, "invalid_recovery_secret");
    const record = { secret: checked, createdAt: requireTimestamp(now()) };
    return withAuthMutation(locks, authLock, fence, () =>
      deviceLocked(scope, async () => {
        await writeStore("recovery", scopeKey(scope), record);
        return { ...record };
      }),
    );
  }

  async function clearRegistrationRecovery(scopeInput, options = {}) {
    const scope = requireScope(scopeInput, profileId);
    const fence = requireFence(options.fence);
    return withAuthMutation(locks, authLock, fence, () =>
      deviceLocked(scope, async () => {
        await writeStore("recovery", scopeKey(scope), undefined);
      }),
    );
  }

  // Registration continuation. The device key, the bootstrap recovery secret,
  // and the returned identity are created under one auth+device lock, so two
  // tabs cannot produce different proofs for the same device. The caller keeps
  // the proof until the authenticated completion acknowledgement.
  async function prepareRegistration(scopeInput, options = {}) {
    const scope = requireScope(scopeInput, profileId);
    const fence = requireFence(options.fence);
    return withAuthMutation(locks, authLock, fence, () =>
      deviceLocked(scope, async () => {
        const device = await ensureDeviceLockedWithBootstrap(scope);
        return { ...device };
      }),
    );
  }

  // Persist the installed credential and pin the prepared device identity.
  // The bootstrap proof is retained through durable installation; the caller
  // clears it only after the authenticated completion acknowledgement.
  async function completeRegistration(scopeInput, confirmation, options = {}) {
    const scope = requireScope(scopeInput, profileId);
    const fence = requireFence(options.fence);
    requireDeviceId(confirmation.deviceId);
    const credential = requireToken(
      confirmation.credential,
      "invalid_credential",
    );
    const expiresAt = requireTimestamp(confirmation.expiresAt);
    const credentialRevision = requireTimestamp(
      confirmation.credentialRevision,
      "invalid_registration",
    );
    return withAuthMutation(locks, authLock, fence, () =>
      credentialLocked(scope, async () => {
        const device = await readKeyRecordOrThrow(scope);
        if (device.deviceId !== confirmation.deviceId)
          throw new DeviceKeyError("device_changed");
        const current = validateCredentialRecord(
          await readStore("credentials", scopeKey(scope)),
        );
        // Reordered responses across tabs: a late initial response (revision
        // 0) must not overwrite the one-shot replacement (revision 1) or a
        // later renewal. Reject only the lower revision; an equal revision is
        // the same installation (or a safe idempotent retry).
        if (current !== null && credentialRevision < current.revision)
          return { ...current, stale: true };
        const record = {
          version: CREDENTIAL_RECORD_VERSION,
          deviceId: device.deviceId,
          credential,
          expiresAt,
          revision: credentialRevision,
        };
        await writeStore("credentials", scopeKey(scope), record);
        return { ...record };
      }),
    );
  }

  // The authenticated re-registration with the current credential is the
  // server completion acknowledgement; after it succeeds the local bootstrap
  // proof is spent.
  async function acknowledgeRegistration(scopeInput, options = {}) {
    const scope = requireScope(scopeInput, profileId);
    const fence = requireFence(options.fence);
    return withAuthMutation(locks, authLock, fence, () =>
      deviceLocked(scope, async () => {
        if (options.deviceId !== undefined) {
          const device = await readKeyRecordOrThrow(scope);
          if (device.deviceId !== requireDeviceId(options.deviceId))
            throw new DeviceKeyError("device_changed");
        }
        await writeStore("recovery", scopeKey(scope), undefined);
        return { acknowledged: true };
      }),
    );
  }

  // The body for the idempotent re-registration that proves the installed
  // credential and clears the retained server bootstrap digest.
  async function registrationAcknowledgement(scopeInput) {
    const scope = requireScope(scopeInput, profileId);
    const device = await readKeyRecordOrThrow(scope);
    return {
      device_id: device.deviceId,
      public_key: { ...device.publicKey },
      recovery_public_key: { ...device.recoveryPublicKey },
    };
  }

  async function installRenewalEnvelope(scope, result, slot, fence) {
    const envelope = requireServerEnvelope(result, { grace: true });
    const installed = await installRenewalCandidate(
      scope,
      {
        rotationId: slot.rotationId,
        credential: slot.credential,
        credentialExpiresAt: envelope.credentialExpiresAt,
        graceExpiresAt: envelope.graceExpiresAt,
        credentialRevision: envelope.credentialRevision,
      },
      { fence },
    );
    return {
      status: "installed",
      credential: installed.credential,
      expiresAt: installed.expiresAt,
      graceExpiresAt: installed.graceExpiresAt,
      revision: installed.revision,
    };
  }

  async function installRecoveryEnvelope(scope, result, slot, fence) {
    const envelope = requireServerEnvelope(result, { grace: true });
    const installed = await installRecoveryCandidate(
      scope,
      {
        recoveryId: slot.recoveryId,
        credential: slot.credential,
        credentialExpiresAt: envelope.credentialExpiresAt,
        graceExpiresAt: envelope.graceExpiresAt,
        credentialRevision: envelope.credentialRevision,
      },
      { fence },
    );
    return {
      status: "installed",
      credential: installed.credential,
      expiresAt: installed.expiresAt,
      graceExpiresAt: installed.graceExpiresAt,
      revision: installed.revision,
    };
  }

  // Shipped registration continuation: prepare the pinned identity and proof,
  // call the injected transport, install the response in revision order, then
  // run the authenticated completion acknowledgement. The whole continuation
  // holds the per-device flow lock; each storage write keeps the short auth
  // lock.
  async function registerDeviceFlow(scopeInput, options = {}) {
    const scope = requireScope(scopeInput, profileId);
    const fence = requireFence(options.fence);
    const transport = requireTransport(options.transport);
    return withDeviceFlow(scope, { fence }, async () => {
      const prepared = await prepareRegistration(scope, { fence });
      const existing = await readCredential(scope);
      const request = {
        deviceId: prepared.deviceId,
        publicKey: prepared.publicKey,
        recoveryPublicKey: prepared.recoveryPublicKey,
        registrationRecovery: prepared.registrationRecovery,
        ...(existing === null ? {} : { credential: existing.credential }),
      };
      let registration;
      try {
        registration = await transport.register(request);
      } catch (error) {
        const failure = flowFailure(error);
        if (isUnconfirmed(failure, { registration: true }))
          return pendingResult(failure, {
            deviceId: prepared.deviceId,
            registrationRecovery: prepared.registrationRecovery,
          });
        throw flowError(failure);
      }
      if (registration?.credential === undefined) {
        // The current credential already proved installation; the server
        // acknowledged without issuing another credential.
        if (existing === null) throw new DeviceFlowError("malformed_response");
        await acknowledgeRegistration(scope, {
          deviceId: prepared.deviceId,
          fence,
        });
        return {
          status: "installed",
          deviceId: prepared.deviceId,
          credential: existing.credential,
          expiresAt: existing.expiresAt,
          revision: existing.revision,
          acknowledged: true,
        };
      }
      const registrationEnvelope = requireServerEnvelope(registration);
      const installed = await completeRegistration(
        scope,
        {
          deviceId: prepared.deviceId,
          credential: requireServerValue(registration.credential, 32),
          expiresAt: registrationEnvelope.credentialExpiresAt,
          credentialRevision: registrationEnvelope.credentialRevision,
        },
        { fence },
      );
      if (installed.stale)
        return {
          status: "installed",
          stale: true,
          deviceId: prepared.deviceId,
          credential: installed.credential,
          expiresAt: installed.expiresAt,
          revision: installed.revision,
          acknowledged: false,
        };
      try {
        // The completion acknowledgement is an idempotent re-registration
        // with the installed credential. It deliberately omits the bootstrap
        // proof so a concurrent replacement cannot trigger a second issue.
        await transport.register({
          deviceId: prepared.deviceId,
          publicKey: prepared.publicKey,
          recoveryPublicKey: prepared.recoveryPublicKey,
          credential: installed.credential,
        });
      } catch (error) {
        const failure = flowFailure(error);
        if (isUnconfirmed(failure))
          return pendingResult(failure, {
            deviceId: prepared.deviceId,
            credential: installed.credential,
            acknowledged: false,
          });
        if (failure.status === 401) throw flowError(failure);
        // A replaced credential or a lost race keeps the durable winner; the
        // local proof is retained because the server did not acknowledge it.
        return {
          status: "installed",
          deviceId: prepared.deviceId,
          credential: installed.credential,
          expiresAt: installed.expiresAt,
          revision: installed.revision,
          acknowledged: false,
        };
      }
      await acknowledgeRegistration(scope, {
        deviceId: prepared.deviceId,
        fence,
      });
      return {
        status: "installed",
        deviceId: prepared.deviceId,
        credential: installed.credential,
        expiresAt: installed.expiresAt,
        revision: installed.revision,
        acknowledged: true,
      };
    });
  }

  // Renewal body. The caller holds the per-device flow lock; the plan was
  // computed inside that lock. The exact committed read-back is attempted
  // through the transport with the persisted candidate (then the predecessor)
  // before any slot is discarded.
  async function renewDeviceFlowLocked(
    scope,
    { fence, transport, discriminator, plan },
  ) {
    if (plan.action === "restart_recovery")
      return recoverDeviceFlowLocked(scope, {
        fence,
        transport,
        discriminator,
      });
    const device = await readKeyRecordOrThrow(scope);
    const deviceId = device.deviceId;
    if (plan.action === "installed_read_back")
      return {
        status: "installed",
        deviceId,
        credential: plan.current.credential,
        expiresAt: plan.current.expiresAt,
        revision: plan.current.revision,
        ...(plan.current.graceCredential === undefined
          ? {}
          : { graceExpiresAt: plan.current.graceExpiresAt }),
      };
    const slot = plan.renewalSlot;
    const headers = [];
    if (slot !== null) {
      if (plan.action === "complete_pending")
        headers.push(plan.current.credential);
      else if (
        plan.action === "grace_read_back" &&
        plan.current.graceCredential !== undefined
      )
        headers.push(plan.current.graceCredential);
      else if (plan.action === "committed_read_back")
        headers.push(slot.credential, slot.predecessor);
    }
    for (const header of headers) {
      try {
        const result = await transport.renewConfirm({
          deviceId,
          credential: header,
          rotationId: slot.rotationId,
          candidate: slot.credential,
        });
        return {
          deviceId,
          ...(await installRenewalEnvelope(scope, result, slot, fence)),
        };
      } catch (error) {
        const failure = flowFailure(error);
        if (isUnconfirmed(failure))
          return pendingResult(failure, {
            deviceId,
            rotationId: slot.rotationId,
            credential: slot.credential,
          });
        // A definitive rejection means this header is not the authorized
        // proof; try the next current/grace header before restarting.
      }
    }
    if (slot !== null) await clearRenewalCandidate(scope, { fence });
    const current = await readCredential(scope);
    if (current === null) throw new DeviceKeyError("credential_missing");
    let renewed;
    try {
      renewed = await transport.renewOptions({
        deviceId,
        credential: current.credential,
      });
    } catch (error) {
      const failure = flowFailure(error);
      if (isUnconfirmed(failure))
        return pendingResult(failure, {
          deviceId,
          phase: "renew_options",
        });
      // The candidate and predecessor read-backs were definitively rejected,
      // and the predecessor can no longer start a renewal. The ECDSA recovery
      // key is now the only proof; dispatch the recovery branch under the same
      // flow lock instead of leaving maintenance idle.
      if (failure.code === "device_session_invalid")
        return recoverDeviceFlowLocked(scope, {
          fence,
          transport,
          discriminator,
        });
      throw flowError(failure);
    }
    const rotationId = requireServerValue(renewed.rotation_id, 16);
    const candidate = requireServerValue(renewed.credential, 32);
    const stagingExpiresAt = requireTimestamp(
      renewed.expires_at,
      "malformed_response",
    );
    await stageRenewalCandidate(
      scope,
      {
        rotationId,
        credential: candidate,
        expiresAt: stagingExpiresAt,
        sessionDigest: discriminator,
      },
      { fence },
    );
    try {
      const result = await transport.renewConfirm({
        deviceId,
        credential: current.credential,
        rotationId,
        candidate,
      });
      return {
        deviceId,
        ...(await installRenewalEnvelope(
          scope,
          result,
          { rotationId, credential: candidate },
          fence,
        )),
      };
    } catch (error) {
      const failure = flowFailure(error);
      if (isUnconfirmed(failure))
        return pendingResult(failure, {
          deviceId,
          rotationId,
          credential: candidate,
        });
      await clearRenewalCandidate(scope, { fence });
      throw flowError(failure);
    }
  }

  // Recovery body. The caller holds the per-device flow lock.
  async function recoverDeviceFlowLocked(
    scope,
    { fence, transport, discriminator },
  ) {
    const device = await readKeyRecordOrThrow(scope);
    const deviceId = device.deviceId;
    const slot = await readRecoveryCandidate(scope);
    if (slot !== null) {
      if (slot.sessionDigest === discriminator && slot.expiresAt > now()) {
        try {
          const result = await transport.recoveryConfirm({
            deviceId,
            recoveryId: slot.recoveryId,
            credential: slot.credential,
          });
          return {
            deviceId,
            ...(await installRecoveryEnvelope(scope, result, slot, fence)),
          };
        } catch (error) {
          const failure = flowFailure(error);
          if (isUnconfirmed(failure))
            return pendingResult(failure, {
              deviceId,
              recoveryId: slot.recoveryId,
              credential: slot.credential,
            });
          await clearRecoveryCandidate(scope, { fence });
        }
      } else {
        await clearRecoveryCandidate(scope, { fence });
      }
    }
    let optionsResponse;
    try {
      optionsResponse = await transport.recoveryOptions({ deviceId });
    } catch (error) {
      const failure = flowFailure(error);
      if (isUnconfirmed(failure))
        return pendingResult(failure, {
          deviceId,
          phase: "recovery_options",
        });
      throw flowError(failure);
    }
    const challengeId = requireServerValue(optionsResponse.challenge_id, 16);
    const challenge = requireServerValue(optionsResponse.challenge, 32);
    const signed = await signRecoveryChallenge(
      scope,
      { accountHandle: scope.accountHandle, deviceId, challenge },
      { fence },
    );
    let verified;
    try {
      verified = await transport.recoveryVerify({
        deviceId,
        challengeId,
        signature: signed.signature,
      });
    } catch (error) {
      const failure = flowFailure(error);
      if (isUnconfirmed(failure))
        return pendingResult(failure, {
          deviceId,
          phase: "recovery_verify",
        });
      throw flowError(failure);
    }
    const recoveryId = requireServerValue(verified.recovery_id, 16);
    const credential = requireServerValue(verified.credential, 32);
    const stagingExpiresAt = requireTimestamp(
      verified.expires_at,
      "malformed_response",
    );
    await stageRecoveryCandidate(
      scope,
      {
        recoveryId,
        credential,
        expiresAt: stagingExpiresAt,
        sessionDigest: discriminator,
      },
      { fence },
    );
    try {
      const result = await transport.recoveryConfirm({
        deviceId,
        recoveryId,
        credential,
      });
      return {
        deviceId,
        ...(await installRecoveryEnvelope(
          scope,
          result,
          { recoveryId, credential },
          fence,
        )),
      };
    } catch (error) {
      const failure = flowFailure(error);
      if (isUnconfirmed(failure))
        return pendingResult(failure, {
          deviceId,
          recoveryId,
          credential,
        });
      await clearRecoveryCandidate(scope, { fence });
      throw flowError(failure);
    }
  }

  // Shipped renewal continuation. The plan is selected and executed under the
  // same per-device flow lock; a lost-proof plan dispatches to recovery.
  async function renewDeviceFlow(scopeInput, options = {}) {
    const scope = requireScope(scopeInput, profileId);
    const fence = requireFence(options.fence);
    const transport = requireTransport(options.transport);
    const discriminator = await deriveSessionDiscriminator(
      cryptoProvider,
      options.sessionToken,
    );
    return withDeviceFlow(scope, { fence }, async () => {
      const plan = await resolveCredentialMaintenance(scope, {
        now: now(),
        sessionDigest: discriminator,
        fence,
      });
      return renewDeviceFlowLocked(scope, {
        fence,
        transport,
        discriminator,
        plan,
      });
    });
  }

  // Shipped recovery continuation: retry a live same-session candidate first,
  // then options, ECDSA verify, durable staging, and confirm.
  async function recoverDeviceFlow(scopeInput, options = {}) {
    const scope = requireScope(scopeInput, profileId);
    const fence = requireFence(options.fence);
    const transport = requireTransport(options.transport);
    const discriminator = await deriveSessionDiscriminator(
      cryptoProvider,
      options.sessionToken,
    );
    return withDeviceFlow(scope, { fence }, () =>
      recoverDeviceFlowLocked(scope, { fence, transport, discriminator }),
    );
  }

  // The same-session restart entry point. Selection and execution happen under
  // ONE flow lock: a second tab that queues behind an installation sees no
  // slot and returns idle instead of starting a spurious new renewal. A
  // definitively lost renewal proof dispatches the recovery branch.
  async function maintainDeviceFlow(scopeInput, options = {}) {
    const scope = requireScope(scopeInput, profileId);
    const fence = requireFence(options.fence);
    const transport = requireTransport(options.transport);
    const discriminator = await deriveSessionDiscriminator(
      cryptoProvider,
      options.sessionToken,
    );
    return withDeviceFlow(scope, { fence }, async () => {
      const plan = await resolveCredentialMaintenance(scope, {
        now: now(),
        sessionDigest: discriminator,
        fence,
      });
      if (plan.action === "none") return { status: "idle" };
      if (
        plan.action === "recovery_confirm" ||
        plan.action === "restart_recovery"
      )
        return recoverDeviceFlowLocked(scope, {
          fence,
          transport,
          discriminator,
        });
      return renewDeviceFlowLocked(scope, {
        fence,
        transport,
        discriminator,
        plan,
      });
    });
  }

  return Object.freeze({
    ensureDevice,
    withDeviceFlow,
    readDevice,
    readDeviceKeyMaterial,
    deriveDeviceId: (publicKey) =>
      deriveDeviceId(cryptoProvider, requirePublicKey(publicKey)),
    signRecoveryChallenge,
    readCredential,
    writeCredential,
    stageRenewalCandidate,
    readRenewalCandidate,
    installRenewalCandidate,
    clearRenewalCandidate,
    readRecoveryCandidate,
    stageRecoveryCandidate,
    installRecoveryCandidate,
    clearRecoveryCandidate,
    resolveCredentialMaintenance,
    readRecoveryKeyOperation,
    stageRecoveryKeyOperation,
    clearRecoveryKeyOperation,
    readRegistrationRecovery,
    writeRegistrationRecovery,
    clearRegistrationRecovery,
    prepareRegistration,
    completeRegistration,
    acknowledgeRegistration,
    registrationAcknowledgement,
    registerDeviceFlow,
    renewDeviceFlow,
    recoverDeviceFlow,
    maintainDeviceFlow,
    sessionDiscriminator: (token) =>
      deriveSessionDiscriminator(cryptoProvider, token),
    scopeKey: (scope) => scopeKey(requireScope(scope, profileId)),
    deviceLockName: (scope) => deviceLockName(requireScope(scope, profileId)),
    credentialLockName: (scope) =>
      credentialLockName(requireScope(scope, profileId)),
    flowLockName: (scope) => flowLockName(requireScope(scope, profileId)),
    close() {
      closed = true;
      opening?.then((database) => database.close()).catch(() => {});
      opening = undefined;
    },
  });
}

if (typeof globalThis === "object" && globalThis !== null) {
  globalThis.tanikunDeviceKeysModule = Object.freeze({
    createDeviceKeyStore,
    planCredentialMaintenance,
    deriveSessionDiscriminator,
    DeviceKeyError,
    DeviceFlowError,
    SESSION_DISCRIMINATOR_LABEL,
    E2EE_DEVICE_DATABASE,
    E2EE_DEVICE_VERSION,
    E2EE_DEVICE_STORES,
    AUTH_MUTATION_LOCK,
    DEVICE_KEY_LOCK_PREFIX,
    DEVICE_CREDENTIAL_LOCK_PREFIX,
    DEVICE_FLOW_LOCK_PREFIX,
  });
}

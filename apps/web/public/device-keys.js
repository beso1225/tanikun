/*
 * Phase 6 device identity and E2EE local store (#207).
 *
 * One account, one browser profile, and one planner document get one ECDH
 * P-256 device key and one ECDSA P-256 recovery key. The persisted private
 * keys are non-extractable `CryptoKey` objects: IndexedDB stores them through
 * structured clone, and script can only use them through `crypto.subtle`.
 * Only the public P-256 point and the derived device identifier ever leave
 * this module.
 *
 * Storage is a separate database, `tanikun-e2ee`, so it never reuses the Phase
 * 5 `tanikun-planner` account key scope. Records are keyed by account handle,
 * normalized API origin, planner document id, and profile id. The database is
 * also partitioned by the browser profile, so a new profile starts empty and
 * becomes a new pending device rather than silently replacing a registered
 * one.
 *
 * Counting tabs of the same account use the Web Locks API, and every write
 * takes a caller-supplied `fence` callback (the account generation check) both
 * before and after the commit. A stale continuation throws before it can
 * write, so a sign-in switch cannot adopt or overwrite the wrong scope.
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

export const E2EE_DEVICE_DATABASE = "tanikun-e2ee";
export const E2EE_DEVICE_VERSION = 1;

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

export const DEVICE_KEY_LOCK_PREFIX = "tanikun-e2ee-device:";
export const DEVICE_CREDENTIAL_LOCK_PREFIX = "tanikun-e2ee-credential:";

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
    profileId: requireHandleScopeProfile(scope.profileId ?? profileId),
  };
}

function requireHandleScopeProfile(value) {
  if (typeof value !== "string" || !PROFILE.test(value))
    throw new DeviceKeyError("invalid_scope");
  return value;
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

async function checkFence(fence) {
  if (typeof fence === "function") await fence();
}

function withLock(locks, name, operation) {
  if (locks?.request)
    return locks.request(name, { mode: "exclusive" }, operation);
  return operation();
}

function randomBytes(cryptoProvider, length) {
  const bytes = new Uint8Array(length);
  if (!cryptoProvider?.getRandomValues)
    throw new DeviceKeyError("crypto_unavailable");
  cryptoProvider.getRandomValues(bytes);
  return bytes;
}

// Generate a P-256 private key that cannot be exported. The pair is created
// extractable only long enough to export the public point once; the persisted
// private key is a fresh non-extractable import and the original pair is
// dropped. No code path returns, logs, or serializes the private JWK.
async function generateKeypair(
  cryptoProvider,
  algorithm,
  pairUsages,
  privateUsages,
) {
  let pair;
  let publicJwk;
  let privateJwk;
  try {
    pair = await cryptoProvider.subtle.generateKey(
      { name: algorithm, namedCurve: "P-256" },
      true,
      [...pairUsages],
    );
    publicJwk = await cryptoProvider.subtle.exportKey("jwk", pair.publicKey);
    privateJwk = await cryptoProvider.subtle.exportKey("jwk", pair.privateKey);
  } catch {
    throw new DeviceKeyError("crypto_unavailable");
  }
  const publicKey = requirePublicKey({
    crv: "P-256",
    x: publicJwk.x,
    y: publicJwk.y,
  });
  let privateKey;
  try {
    privateKey = await cryptoProvider.subtle.importKey(
      "jwk",
      {
        kty: "EC",
        crv: "P-256",
        x: publicKey.x,
        y: publicKey.y,
        d: privateJwk.d,
      },
      { name: algorithm, namedCurve: "P-256" },
      false,
      [...privateUsages],
    );
  } catch {
    throw new DeviceKeyError("crypto_unavailable");
  }
  return { publicKey, privateKey };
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
    credential: encodeBase64Url(
      requireBytes(value.credential, 32, "invalid_credential"),
    ),
    expiresAt: requireTimestamp(value.expiresAt),
  };
  if (value.graceCredential !== undefined) {
    record.graceCredential = encodeBase64Url(
      requireBytes(value.graceCredential, 32, "invalid_credential"),
    );
    record.graceExpiresAt = requireTimestamp(value.graceExpiresAt);
  }
  if (value.rotationId !== undefined) {
    record.rotationId = encodeBase64Url(requireRotationId(value.rotationId));
    record.candidate = encodeBase64Url(
      requireBytes(value.candidate, 32, "invalid_credential"),
    );
    record.candidateExpiresAt = requireTimestamp(value.candidateExpiresAt);
  }
  return record;
}

function validateCandidateRecord(value) {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) throw new DeviceKeyError("invalid_record");
  if (value.version !== CREDENTIAL_RECORD_VERSION)
    throw new DeviceKeyError("invalid_record");
  return {
    version: CREDENTIAL_RECORD_VERSION,
    deviceId: requireHandle(value.deviceId, "invalid_device_id"),
    recoveryId: encodeBase64Url(requireRotationId(value.recoveryId)),
    credential: encodeBase64Url(
      requireBytes(value.credential, 32, "invalid_credential"),
    ),
    expiresAt: requireTimestamp(value.expiresAt),
  };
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

export function createDeviceKeyStore({
  indexedDB: indexedDBProvider = globalThis.indexedDB,
  crypto: cryptoProvider = globalThis.crypto,
  locks = globalThis.navigator?.locks,
  profileId = "default",
  now = Date.now,
} = {}) {
  if (!indexedDBProvider) throw new DeviceKeyError("unavailable");
  if (!cryptoProvider?.subtle) throw new DeviceKeyError("crypto_unavailable");
  requireHandleScopeProfile(profileId);
  let opening;
  let closed = false;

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
  // old scope's credential, candidate, and bootstrap records so a partially
  // cleared profile never presents a registered device's credential beside a
  // new public key. The server row is never replaced: the new key registers as
  // its own pending device.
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

  async function ensureDevice(scopeInput, { fence } = {}) {
    const scope = requireScope(scopeInput, profileId);
    return withLock(locks, deviceLockName(scope), async () => {
      await checkFence(fence);
      const existing = await readKeyRecord(scope);
      if (existing !== null) {
        const expected = await deriveDeviceId(
          cryptoProvider,
          existing.publicKey,
        );
        if (expected !== existing.deviceId)
          throw new DeviceKeyError("invalid_record");
        return { ...publicIdentity(existing), created: false };
      }
      const deviceKeys = await generateKeypair(
        cryptoProvider,
        "ECDH",
        ["deriveKey", "deriveBits"],
        ["deriveKey", "deriveBits"],
      );
      const recoveryKeys = await generateKeypair(
        cryptoProvider,
        "ECDSA",
        ["sign", "verify"],
        ["sign"],
      );
      const deviceId = await deriveDeviceId(
        cryptoProvider,
        deviceKeys.publicKey,
      );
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
      await checkFence(fence);
      try {
        await createKeyRecord(scope, record);
      } catch (error) {
        // Without Web Locks, a concurrent tab can win the `add`. Adopt the
        // winner instead of generating a second device identity.
        const winner = await readKeyRecord(scope);
        if (error?.name !== "ConstraintError" || winner === null) throw error;
        return { ...publicIdentity(winner), created: false };
      }
      await checkFence(fence);
      return { ...publicIdentity(record), created: true };
    });
  }

  async function readDevice(scopeInput) {
    const scope = requireScope(scopeInput, profileId);
    const record = await readKeyRecord(scope);
    return record === null ? null : publicIdentity(record);
  }

  async function readKeyRecordOrThrow(scope) {
    const record = await readKeyRecord(scope);
    if (record === null) throw new DeviceKeyError("device_missing");
    return record;
  }

  async function signRecoveryChallenge(
    scopeInput,
    { accountHandle, deviceId, challenge },
    { fence } = {},
  ) {
    const scope = requireScope(scopeInput, profileId);
    const handle = requireHandle(accountHandle);
    if (handle !== scope.accountHandle)
      throw new DeviceKeyError("invalid_account_handle");
    requireDeviceId(deviceId);
    const challengeBytes = requireBytes(challenge, 32, "invalid_challenge");
    return withLock(locks, credentialLockName(scope), async () => {
      await checkFence(fence);
      const record = await readKeyRecordOrThrow(scope);
      if (record.deviceId !== deviceId)
        throw new DeviceKeyError("invalid_device_id");
      let preimage;
      try {
        preimage = encodeDeviceRecoveryPreimage({
          account_handle: handle,
          device_id: deviceId,
          challenge: encodeBase64Url(challengeBytes),
        });
      } catch {
        throw new DeviceKeyError("invalid_challenge");
      }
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
      await checkFence(fence);
      return { signature: encodeBase64Url(bytes) };
    });
  }

  async function readCredential(scopeInput) {
    const scope = requireScope(scopeInput, profileId);
    return validateCredentialRecord(
      await readStore("credentials", scopeKey(scope)),
    );
  }

  async function writeCredential(scopeInput, record, { fence } = {}) {
    const scope = requireScope(scopeInput, profileId);
    const checked = validateCredentialRecord(record);
    if (checked === null) throw new DeviceKeyError("invalid_credential");
    return withLock(locks, credentialLockName(scope), async () => {
      await checkFence(fence);
      await writeStore("credentials", scopeKey(scope), checked);
      await checkFence(fence);
      return { ...checked };
    });
  }

  // A candidate is persisted before its confirm request, fenced by the
  // per-device lock. The installed candidate never extends the predecessor's
  // authority; the caller keeps the grace fields explicit.
  async function stageRenewalCandidate(
    scopeInput,
    { rotationId, credential, expiresAt },
    { fence } = {},
  ) {
    const scope = requireScope(scopeInput, profileId);
    const checkedRotationId = encodeBase64Url(requireRotationId(rotationId));
    const checkedCredential = encodeBase64Url(
      requireBytes(credential, 32, "invalid_credential"),
    );
    const checkedExpiry = requireTimestamp(expiresAt);
    return withLock(locks, credentialLockName(scope), async () => {
      await checkFence(fence);
      const current = validateCredentialRecord(
        await readStore("credentials", scopeKey(scope)),
      );
      if (current === null) throw new DeviceKeyError("credential_missing");
      const next = {
        ...current,
        rotationId: checkedRotationId,
        candidate: checkedCredential,
        candidateExpiresAt: checkedExpiry,
      };
      await writeStore("credentials", scopeKey(scope), next);
      await checkFence(fence);
      return {
        rotationId: checkedRotationId,
        candidate: checkedCredential,
        candidateExpiresAt: checkedExpiry,
      };
    });
  }

  async function readRenewalCandidate(scopeInput) {
    const scope = requireScope(scopeInput, profileId);
    const current = await readCredential(scope);
    if (current === null || current.rotationId === undefined) return null;
    return {
      rotationId: current.rotationId,
      candidate: current.candidate,
      candidateExpiresAt: current.candidateExpiresAt,
    };
  }

  async function installRenewalCandidate(
    scopeInput,
    { graceExpiresAt },
    { fence } = {},
  ) {
    const scope = requireScope(scopeInput, profileId);
    const checkedGrace = requireTimestamp(graceExpiresAt);
    return withLock(locks, credentialLockName(scope), async () => {
      await checkFence(fence);
      const current = validateCredentialRecord(
        await readStore("credentials", scopeKey(scope)),
      );
      if (current === null || current.rotationId === undefined)
        throw new DeviceKeyError("candidate_missing");
      const next = {
        version: CREDENTIAL_RECORD_VERSION,
        deviceId: current.deviceId,
        credential: current.candidate,
        expiresAt: current.candidateExpiresAt,
        graceCredential: current.credential,
        graceExpiresAt: checkedGrace,
      };
      await writeStore("credentials", scopeKey(scope), next);
      await checkFence(fence);
      return { ...next };
    });
  }

  async function clearRenewalCandidate(scopeInput, { fence } = {}) {
    const scope = requireScope(scopeInput, profileId);
    return withLock(locks, credentialLockName(scope), async () => {
      await checkFence(fence);
      const current = validateCredentialRecord(
        await readStore("credentials", scopeKey(scope)),
      );
      if (current === null) return;
      const next = { ...current };
      delete next.rotationId;
      delete next.candidate;
      delete next.candidateExpiresAt;
      await writeStore("credentials", scopeKey(scope), next);
      await checkFence(fence);
    });
  }

  async function readRecoveryCandidate(scopeInput) {
    const scope = requireScope(scopeInput, profileId);
    return validateCandidateRecord(
      await readStore("recoveries", scopeKey(scope)),
    );
  }

  async function stageRecoveryCandidate(
    scopeInput,
    { recoveryId, credential, expiresAt },
    { fence } = {},
  ) {
    const scope = requireScope(scopeInput, profileId);
    const checkedRecoveryId = encodeBase64Url(requireRotationId(recoveryId));
    const checkedCredential = encodeBase64Url(
      requireBytes(credential, 32, "invalid_credential"),
    );
    const checkedExpiry = requireTimestamp(expiresAt);
    return withLock(locks, credentialLockName(scope), async () => {
      await checkFence(fence);
      const device = await readKeyRecordOrThrow(scope);
      const record = {
        version: CREDENTIAL_RECORD_VERSION,
        deviceId: device.deviceId,
        recoveryId: checkedRecoveryId,
        credential: checkedCredential,
        expiresAt: checkedExpiry,
      };
      await writeStore("recoveries", scopeKey(scope), record);
      await checkFence(fence);
      return { ...record };
    });
  }

  async function installRecoveryCandidate(
    scopeInput,
    { graceExpiresAt },
    { fence } = {},
  ) {
    const scope = requireScope(scopeInput, profileId);
    const checkedGrace = requireTimestamp(graceExpiresAt);
    return withLock(locks, credentialLockName(scope), async () => {
      await checkFence(fence);
      const candidate = validateCandidateRecord(
        await readStore("recoveries", scopeKey(scope)),
      );
      if (candidate === null) throw new DeviceKeyError("candidate_missing");
      const previous = validateCredentialRecord(
        await readStore("credentials", scopeKey(scope)),
      );
      const next = {
        version: CREDENTIAL_RECORD_VERSION,
        deviceId: candidate.deviceId,
        credential: candidate.credential,
        expiresAt: candidate.expiresAt,
        ...(previous === null
          ? {}
          : {
              graceCredential: previous.credential,
              graceExpiresAt: checkedGrace,
            }),
      };
      await writeStore("credentials", scopeKey(scope), next);
      await writeStore("recoveries", scopeKey(scope), undefined);
      await checkFence(fence);
      return { ...next };
    });
  }

  async function clearRecoveryCandidate(scopeInput, { fence } = {}) {
    const scope = requireScope(scopeInput, profileId);
    return withLock(locks, credentialLockName(scope), async () => {
      await checkFence(fence);
      await writeStore("recoveries", scopeKey(scope), undefined);
      await checkFence(fence);
    });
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
    };
  }

  async function stageRecoveryKeyOperation(
    scopeInput,
    { operationId, recoveryPublicKey },
    { fence } = {},
  ) {
    const scope = requireScope(scopeInput, profileId);
    const record = {
      operationId: encodeBase64Url(requireRotationId(operationId)),
      recoveryPublicKey: requirePublicKey(recoveryPublicKey),
      createdAt: requireTimestamp(now()),
    };
    return withLock(locks, credentialLockName(scope), async () => {
      await checkFence(fence);
      await writeStore("recovery_keys", scopeKey(scope), record);
      await checkFence(fence);
      return {
        ...record,
        recoveryPublicKey: { ...record.recoveryPublicKey },
      };
    });
  }

  async function clearRecoveryKeyOperation(scopeInput, { fence } = {}) {
    const scope = requireScope(scopeInput, profileId);
    return withLock(locks, credentialLockName(scope), async () => {
      await checkFence(fence);
      await writeStore("recovery_keys", scopeKey(scope), undefined);
      await checkFence(fence);
    });
  }

  async function readRegistrationRecovery(scopeInput) {
    const scope = requireScope(scopeInput, profileId);
    const value = await readStore("recovery", scopeKey(scope));
    if (value === undefined || value === null) return null;
    if (!isRecord(value)) throw new DeviceKeyError("invalid_record");
    return {
      secret: encodeBase64Url(
        requireBytes(value.secret, 32, "invalid_recovery_secret"),
      ),
      createdAt: requireTimestamp(value.createdAt),
    };
  }

  async function writeRegistrationRecovery(
    scopeInput,
    { secret },
    { fence } = {},
  ) {
    const scope = requireScope(scopeInput, profileId);
    const checked = encodeBase64Url(
      requireBytes(secret, 32, "invalid_recovery_secret"),
    );
    const record = {
      secret: checked,
      createdAt: requireTimestamp(now()),
    };
    return withLock(locks, deviceLockName(scope), async () => {
      await checkFence(fence);
      await writeStore("recovery", scopeKey(scope), record);
      await checkFence(fence);
      return { ...record };
    });
  }

  async function clearRegistrationRecovery(scopeInput, { fence } = {}) {
    const scope = requireScope(scopeInput, profileId);
    return withLock(locks, deviceLockName(scope), async () => {
      await checkFence(fence);
      await writeStore("recovery", scopeKey(scope), undefined);
      await checkFence(fence);
    });
  }

  // Registration continuation. The device key is created exactly once and the
  // bootstrap recovery secret is written before the HTTP request, both under
  // the device lock and the account-generation fence.
  async function prepareRegistration(scopeInput, { fence } = {}) {
    const scope = requireScope(scopeInput, profileId);
    const device = await ensureDevice(scope, { fence });
    let recovery = await readRegistrationRecovery(scope);
    if (recovery === null) {
      recovery = await writeRegistrationRecovery(
        scope,
        { secret: encodeBase64Url(randomBytes(cryptoProvider, 32)) },
        { fence },
      );
    }
    await checkFence(fence);
    return { ...device, registrationRecovery: recovery.secret };
  }

  // Persist the installed credential and delete the spent bootstrap secret in
  // one transaction. The fence runs before the transaction and again after it;
  // a switched account throws instead of adopting the response.
  async function completeRegistration(
    scopeInput,
    { credential, expiresAt },
    { fence } = {},
  ) {
    const scope = requireScope(scopeInput, profileId);
    const device = await readKeyRecordOrThrow(scope);
    const record = {
      version: CREDENTIAL_RECORD_VERSION,
      deviceId: device.deviceId,
      credential: encodeBase64Url(
        requireBytes(credential, 32, "invalid_credential"),
      ),
      expiresAt: requireTimestamp(expiresAt),
    };
    return withLock(locks, credentialLockName(scope), async () => {
      await checkFence(fence);
      const database = await open();
      await new Promise((resolve, reject) => {
        const transaction = database.transaction(
          ["credentials", "recovery"],
          "readwrite",
        );
        transaction.objectStore("credentials").put(record, scopeKey(scope));
        transaction.objectStore("recovery").delete(scopeKey(scope));
        transaction.addEventListener("complete", resolve, { once: true });
        transaction.addEventListener(
          "abort",
          () => reject(transaction.error ?? new DeviceKeyError("unavailable")),
          { once: true },
        );
      });
      await checkFence(fence);
      return { ...record };
    });
  }

  return Object.freeze({
    ensureDevice,
    readDevice,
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
    readRecoveryKeyOperation,
    stageRecoveryKeyOperation,
    clearRecoveryKeyOperation,
    readRegistrationRecovery,
    writeRegistrationRecovery,
    clearRegistrationRecovery,
    prepareRegistration,
    completeRegistration,
    scopeKey: (scope) => scopeKey(requireScope(scope, profileId)),
    deviceLockName: (scope) => deviceLockName(requireScope(scope, profileId)),
    credentialLockName: (scope) =>
      credentialLockName(requireScope(scope, profileId)),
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
    DeviceKeyError,
    E2EE_DEVICE_DATABASE,
    E2EE_DEVICE_VERSION,
    E2EE_DEVICE_STORES,
    DEVICE_KEY_LOCK_PREFIX,
    DEVICE_CREDENTIAL_LOCK_PREFIX,
  });
}

/*
 * Phase 6 session payload encryption and epoch state (#208).
 *
 * This module is the browser-side owner of the epoch-1 key state, the sealed
 * plaintext prefix, the persisted nonce counter, and the AES-256-GCM change
 * envelopes. The Worker never receives a DEK, a device private key, a wrap key,
 * an ECDH secret, a membership key, or a confirmation key. All key derivation,
 * authenticated encryption, MAC verification, and digest computation happens
 * here through Web Crypto, using the shared canonical encoders in
 * `sync-contract-e2ee.mjs`.
 *
 * Storage is the existing `tanikun-e2ee` database at version 1. No store is
 * added: epoch handles live in `keys`, own wraps in `wraps`, counters in
 * `counters`, and the sealed-prefix staging record plus a pending epoch-1
 * request in `grants`, each under a namespaced key.
 *
 * The module does no UI and no device registration. The sync shell owns sign-in,
 * device registration, and the account-generation fence; this module consumes
 * an injected device store and key-state transport and drops every in-memory
 * handle on clear().
 */

import {
  CREDENTIAL_RENEWAL_MARGIN_MS,
  CREDENTIAL_RENEWAL_WINDOW_MS,
  E2EE_DEVICE_DATABASE,
  E2EE_DEVICE_STORES,
  E2EE_DEVICE_VERSION,
} from "./device-keys.js";
import {
  decodeBase64Url,
  encodeBase64Url,
  encodeDeviceIdPreimage,
  encodeEpochConfirmation,
  encodeMembershipRecord,
  encodePlaintextPrefix,
  encodeRoster,
  encodeWrapAad,
  confirmationHkdfInfo,
  membershipHkdfInfo,
  validateEpochConfirmation,
  validateKeyEnvelope,
  validateKeyState,
  validateMembershipRecord,
  wrapHkdfInfo,
} from "./sync-contract-e2ee.mjs";
import {
  SYNC_LIMITS,
  bytesToBase64,
  validateStoredEnvelope,
} from "./sync-contract.mjs";

const textEncoder = new TextEncoder();
const SESSION_RECORD_VERSION = 1;
const ZERO_SALT = new Uint8Array(32);
const EPOCH_RECORD = "tanikun-e2ee-epoch-v1";
const WRAP_RECORD = "tanikun-e2ee-wrap-v1";
const COUNTER_RECORD = "tanikun-e2ee-counter-v1";
const PREFIX_RECORD = "tanikun-e2ee-prefix-v1";
const INIT_RECORD = "tanikun-e2ee-init-v1";
const PAIRING_RECORD = "tanikun-e2ee-pairing-v1";
const GRANT_RECORD = "tanikun-e2ee-grant-v1";
const APPROVAL_RECORD = "tanikun-e2ee-approval-v1";
const CANCEL_RECORD = "tanikun-e2ee-cancel-v1";
const RESET_RECORD = "tanikun-e2ee-reset-v1";
const HANDLE = /^[A-Za-z0-9_-]{43}$/u;
const DOCUMENT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const PROFILE = /^[A-Za-z0-9_-]{1,64}$/u;

export const E2EE_SHARE_LIMIT = 16_777_216;
export const E2EE_MAX_PLAINTEXT_BYTES = SYNC_LIMITS.maxPlaintextBytes;

export class E2eeSessionError extends Error {
  constructor(code, { status = 0, retryAfter, cause } = {}) {
    super(code, cause === undefined ? undefined : { cause });
    this.name = "E2eeSessionError";
    this.code = code;
    this.status = status;
    if (Number.isSafeInteger(retryAfter)) this.retryAfter = retryAfter;
  }
}

const fail = (code, options) => {
  throw new E2eeSessionError(code, options);
};

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeOrigin(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    fail("invalid_scope");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    fail("invalid_scope");
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "")
    fail("invalid_scope");
  return url.origin;
}

function requireScope(scope) {
  if (!isRecord(scope)) fail("invalid_scope");
  if (
    typeof scope.accountHandle !== "string" ||
    !HANDLE.test(scope.accountHandle)
  )
    fail("invalid_scope");
  if (
    typeof scope.documentId !== "string" ||
    !DOCUMENT_ID.test(scope.documentId)
  )
    fail("invalid_scope");
  const profileId = scope.profileId ?? "default";
  if (typeof profileId !== "string" || !PROFILE.test(profileId))
    fail("invalid_scope");
  return Object.freeze({
    accountHandle: scope.accountHandle,
    apiOrigin: normalizeOrigin(scope.apiOrigin),
    documentId: scope.documentId,
    profileId,
  });
}

function prefixMap(record) {
  const map = new Map();
  record.changeIds.forEach((changeId, index) => map.set(changeId, index + 1));
  return map;
}

function scopeKey(scope) {
  return JSON.stringify([
    "tanikun-e2ee-session-v1",
    scope.accountHandle,
    scope.apiOrigin,
    scope.documentId,
    scope.profileId,
  ]);
}

const keyName = (prefix, scope, suffix = "") =>
  `${prefix}:${scopeKey(scope)}${suffix === "" ? "" : `:${suffix}`}`;

function randomBytes(cryptoProvider, length) {
  const bytes = new Uint8Array(length);
  cryptoProvider.getRandomValues(bytes);
  return bytes;
}

function base64Bytes(value, field) {
  try {
    const binary = atob(value);
    if (btoa(binary) !== value) fail("malformed_request");
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    fail("malformed_request", { cause: field });
  }
}

async function sha256(cryptoProvider, bytes) {
  return new Uint8Array(await cryptoProvider.subtle.digest("SHA-256", bytes));
}

async function sha256Base64Url(cryptoProvider, bytes) {
  return encodeBase64Url(await sha256(cryptoProvider, bytes));
}

async function importAes(cryptoProvider, raw, usages, extractable = false) {
  return cryptoProvider.subtle.importKey(
    "raw",
    raw,
    { name: "AES-GCM", length: 256 },
    extractable,
    usages,
  );
}

async function deriveHmacKey(cryptoProvider, ikm, info) {
  const hkdf = await cryptoProvider.subtle.importKey(
    "raw",
    ikm,
    "HKDF",
    false,
    ["deriveKey"],
  );
  return cryptoProvider.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: ZERO_SALT,
      info,
    },
    hkdf,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
}

function publicJwk(publicKey) {
  return { kty: "EC", crv: "P-256", x: publicKey.x, y: publicKey.y };
}

async function importPublicKey(cryptoProvider, publicKey) {
  return cryptoProvider.subtle.importKey(
    "jwk",
    publicJwk(publicKey),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
}

async function ecdhWrapKey(cryptoProvider, privateKey, publicKey, salt, info) {
  const shared = await cryptoProvider.subtle.deriveBits(
    { name: "ECDH", public: publicKey },
    privateKey,
    256,
  );
  const hkdf = await cryptoProvider.subtle.importKey(
    "raw",
    shared,
    "HKDF",
    false,
    ["deriveKey"],
  );
  return cryptoProvider.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info },
    hkdf,
    { name: "AES-GCM", length: 256 },
    false,
    ["wrapKey", "unwrapKey"],
  );
}

async function hmacSign(cryptoProvider, key, bytes) {
  return new Uint8Array(await cryptoProvider.subtle.sign("HMAC", key, bytes));
}

async function hmacVerify(cryptoProvider, key, signature, bytes) {
  try {
    return await cryptoProvider.subtle.verify("HMAC", key, signature, bytes);
  } catch {
    return false;
  }
}

async function deviceIdFor(cryptoProvider, publicKey) {
  return sha256Base64Url(
    cryptoProvider,
    encodeDeviceIdPreimage({ public_key: publicKey }),
  );
}

function adr0013Aad(documentId, changeId, keyVersion) {
  return textEncoder.encode(
    JSON.stringify([1, documentId, changeId, 1, keyVersion]),
  );
}

// ---------------------------------------------------------------------------
// IndexedDB store
// ---------------------------------------------------------------------------

function openDatabase(indexedDBProvider) {
  return new Promise((resolve, reject) => {
    let opening;
    try {
      opening = indexedDBProvider.open(
        E2EE_DEVICE_DATABASE,
        E2EE_DEVICE_VERSION,
      );
    } catch {
      reject(new E2eeSessionError("unavailable"));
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
      () => reject(new E2eeSessionError("unavailable")),
      { once: true },
    );
  });
}

const requestDone = (request) =>
  new Promise((resolve, reject) => {
    request.addEventListener("success", () => resolve(request.result), {
      once: true,
    });
    request.addEventListener(
      "error",
      () => reject(new E2eeSessionError("unavailable")),
      { once: true },
    );
  });

const transactionDone = (transaction) =>
  new Promise((resolve, reject) => {
    transaction.addEventListener("complete", () => resolve(), { once: true });
    transaction.addEventListener(
      "error",
      () => reject(new E2eeSessionError("unavailable")),
      { once: true },
    );
    transaction.addEventListener(
      "abort",
      () => reject(new E2eeSessionError("unavailable")),
      { once: true },
    );
  });

export function createE2eeStore({ indexedDB, crypto, now = Date.now } = {}) {
  if (!indexedDB) throw new E2eeSessionError("unavailable");
  if (!crypto?.subtle) throw new E2eeSessionError("crypto_unavailable");
  let opening;

  function open() {
    opening ??= openDatabase(indexedDB).catch((error) => {
      opening = undefined;
      throw error;
    });
    return opening;
  }

  async function read(store, key) {
    const database = await open();
    const transaction = database.transaction(store, "readonly");
    const value = await requestDone(transaction.objectStore(store).get(key));
    await transactionDone(transaction);
    return value;
  }

  async function write(store, key, value) {
    const database = await open();
    const transaction = database.transaction(store, "readwrite");
    const objectStore = transaction.objectStore(store);
    if (value === undefined) objectStore.delete(key);
    else objectStore.put(value, key);
    await transactionDone(transaction);
  }

  async function readEpoch(scope) {
    return (await read("keys", keyName(EPOCH_RECORD, scope))) ?? null;
  }

  async function updateEpoch(scope, record) {
    const keysKey = keyName(EPOCH_RECORD, scope);
    const database = await open();
    const transaction = database.transaction("keys", "readwrite");
    transaction.objectStore("keys").put(record, keysKey);
    await transactionDone(transaction);
  }

  async function readWrap(scope, keyVersion) {
    return (
      (await read("wraps", keyName(WRAP_RECORD, scope, String(keyVersion)))) ??
      null
    );
  }

  async function writeWrap(scope, keyVersion, wrap) {
    await write("wraps", keyName(WRAP_RECORD, scope, String(keyVersion)), {
      version: SESSION_RECORD_VERSION,
      keyVersion,
      wrap,
    });
  }

  async function clearWrap(scope, keyVersion) {
    await write(
      "wraps",
      keyName(WRAP_RECORD, scope, String(keyVersion)),
      undefined,
    );
  }

  // The epoch handle and its share claim are created exactly once, in one
  // transaction. A missing counter beside an existing claim is a lost counter,
  // never a fresh epoch.
  async function persistEpoch(scope, record, { createClaim = false } = {}) {
    const keysKey = keyName(EPOCH_RECORD, scope);
    const counterKey = keyName(
      COUNTER_RECORD,
      scope,
      String(record.keyVersion),
    );
    const database = await open();
    const transaction = database.transaction(["keys", "counters"], "readwrite");
    const keys = transaction.objectStore("keys");
    const counters = transaction.objectStore("counters");
    const existingKeys = await requestDone(keys.get(keysKey));
    const existingCounter = await requestDone(counters.get(counterKey));
    // A replaceable epoch-handle row must never decide whether the durable
    // claim exists. Handle loss with a surviving counter recovers the handle;
    // handle presence without a counter is a lost counter.
    if (existingKeys !== undefined && existingCounter === undefined)
      fail("nonce_counter_lost");
    if (existingCounter === undefined) {
      // Only an authenticated first installation may create the claim. A
      // surviving wrap, or any other installation evidence, means the epoch was
      // already in use; recreating the counter at zero would reuse nonces.
      if (!createClaim) fail("nonce_counter_lost");
      counters.put(
        {
          version: SESSION_RECORD_VERSION,
          keyVersion: record.keyVersion,
          counter: 0,
          highWater: 0,
          claim: true,
          compromised: false,
          createdAt: now(),
        },
        counterKey,
      );
    }
    keys.put(
      {
        version: SESSION_RECORD_VERSION,
        ...record,
        createdAt: existingKeys?.createdAt ?? now(),
      },
      keysKey,
    );
    await transactionDone(transaction);
  }

  async function readCounter(scope, keyVersion) {
    return (
      (await read(
        "counters",
        keyName(COUNTER_RECORD, scope, String(keyVersion)),
      )) ?? null
    );
  }

  // Counter accounting, not IV derivation. The persisted count increments in
  // one transaction BEFORE the AES-GCM call. A missing claimed counter, a
  // counter below its persisted high-water, or a per-device share overflow
  // stops the epoch and preserves local data.
  async function takeNonce(scope, keyVersion) {
    const counterKey = keyName(COUNTER_RECORD, scope, String(keyVersion));
    const database = await open();
    const transaction = database.transaction("counters", "readwrite");
    const store = transaction.objectStore("counters");
    const current = await requestDone(store.get(counterKey));
    requireCounterIntegrity(current === undefined ? null : current);
    if (current.counter >= E2EE_SHARE_LIMIT) fail("epoch_share_exhausted");
    const next = current.counter + 1;
    store.put({ ...current, counter: next, highWater: next }, counterKey);
    await transactionDone(transaction);
    return current.counter;
  }

  // The nonce_reuse stop lives with the durable claim, not in the replaceable
  // epoch-handle row. It survives handle loss, a losing initialization, and a
  // reload without inventing a second claim.
  async function markCompromised(scope, keyVersion) {
    const counterKey = keyName(COUNTER_RECORD, scope, String(keyVersion));
    const database = await open();
    const transaction = database.transaction("counters", "readwrite");
    const counters = transaction.objectStore("counters");
    const current = await requestDone(counters.get(counterKey));
    counters.put(
      current === undefined
        ? {
            version: SESSION_RECORD_VERSION,
            keyVersion,
            counter: 0,
            highWater: 0,
            claim: true,
            compromised: true,
            createdAt: now(),
          }
        : { ...current, compromised: true },
      counterKey,
    );
    await transactionDone(transaction);
  }

  async function readPrefix(scope) {
    return (await read("grants", keyName(PREFIX_RECORD, scope))) ?? null;
  }

  async function writePrefix(scope, record) {
    await write("grants", keyName(PREFIX_RECORD, scope), record);
  }

  async function readPendingInit(scope) {
    return (await read("grants", keyName(INIT_RECORD, scope))) ?? null;
  }

  async function writePendingInit(scope, record) {
    await write("grants", keyName(INIT_RECORD, scope), record);
  }

  async function clearPendingInit(scope) {
    await write("grants", keyName(INIT_RECORD, scope), undefined);
  }

  async function readPairingPin(scope) {
    return (await read("grants", keyName(PAIRING_RECORD, scope))) ?? null;
  }

  async function writePairingPin(scope, record) {
    await write("grants", keyName(PAIRING_RECORD, scope), record);
  }

  async function clearPairingPin(scope) {
    await write("grants", keyName(PAIRING_RECORD, scope), undefined);
  }

  async function readGrant(scope, pairingId) {
    return (
      (await read("grants", keyName(GRANT_RECORD, scope, pairingId))) ?? null
    );
  }

  async function writeGrant(scope, pairingId, record) {
    await write("grants", keyName(GRANT_RECORD, scope, pairingId), record);
  }

  async function clearGrant(scope, pairingId) {
    await write("grants", keyName(GRANT_RECORD, scope, pairingId), undefined);
  }

  async function readApproval(scope, pairingId) {
    return (
      (await read("grants", keyName(APPROVAL_RECORD, scope, pairingId))) ?? null
    );
  }

  async function writeApproval(scope, pairingId, record) {
    await write("grants", keyName(APPROVAL_RECORD, scope, pairingId), record);
  }

  async function clearApproval(scope, pairingId) {
    await write(
      "grants",
      keyName(APPROVAL_RECORD, scope, pairingId),
      undefined,
    );
  }

  async function readCancel(scope) {
    return (await read("grants", keyName(CANCEL_RECORD, scope))) ?? null;
  }

  async function writeCancel(scope, record) {
    await write("grants", keyName(CANCEL_RECORD, scope), record);
  }

  async function clearCancel(scope) {
    await write("grants", keyName(CANCEL_RECORD, scope), undefined);
  }

  async function readReset(scope) {
    return (await read("grants", keyName(RESET_RECORD, scope))) ?? null;
  }

  async function writeReset(scope, record) {
    await write("grants", keyName(RESET_RECORD, scope), record);
  }

  async function clearReset(scope) {
    await write("grants", keyName(RESET_RECORD, scope), undefined);
  }

  async function clearAll(scope) {
    const database = await open();
    const transaction = database.transaction(
      ["keys", "wraps", "counters", "grants"],
      "readwrite",
    );
    const prefix = scopeKey(scope);
    for (const name of ["keys", "wraps", "counters", "grants"]) {
      const store = transaction.objectStore(name);
      const keys = await requestDone(store.getAllKeys());
      for (const key of keys)
        if (String(key).includes(prefix)) store.delete(key);
    }
    await transactionDone(transaction);
  }

  return {
    readEpoch,
    persistEpoch,
    updateEpoch,
    readWrap,
    writeWrap,
    clearWrap,
    readCounter,
    takeNonce,
    markCompromised,
    readPrefix,
    writePrefix,
    readPendingInit,
    writePendingInit,
    clearPendingInit,
    readPairingPin,
    writePairingPin,
    clearPairingPin,
    readGrant,
    writeGrant,
    clearGrant,
    readApproval,
    writeApproval,
    clearApproval,
    readCancel,
    writeCancel,
    clearCancel,
    readReset,
    writeReset,
    clearReset,
    clearAll,
    close() {
      opening?.then((database) => database.close()).catch(() => {});
      opening = undefined;
    },
  };
}

// ---------------------------------------------------------------------------
// Crypto construction
// ---------------------------------------------------------------------------

// One epoch-1 self wrap: a fresh ephemeral ECDH keypair, a random 32-byte HKDF
// salt, and a random 12-byte AES-GCM nonce. The ephemeral private key is dropped
// when this function returns.
export async function createEpochRecords(
  cryptoProvider,
  { documentId, keyVersion = 1, device },
) {
  const dekBytes = randomBytes(cryptoProvider, 32);
  const documentHandle = await importAes(cryptoProvider, dekBytes, [
    "encrypt",
    "decrypt",
  ]);
  const membershipKey = await deriveHmacKey(
    cryptoProvider,
    dekBytes,
    membershipHkdfInfo({ document_id: documentId, key_version: keyVersion }),
  );
  const confirmationKey = await deriveHmacKey(
    cryptoProvider,
    dekBytes,
    confirmationHkdfInfo({
      document_id: documentId,
      key_version: keyVersion,
    }),
  );

  const membershipPreimage = {
    document_id: documentId,
    key_version: keyVersion,
    device_id: device.deviceId,
    public_key: device.publicKey,
    role: "self",
    approver_device_id: "",
    pairing_id: "",
  };
  const membershipMac = await hmacSign(
    cryptoProvider,
    membershipKey,
    encodeMembershipRecord(membershipPreimage),
  );
  const membership = {
    ...membershipPreimage,
    mac: encodeBase64Url(membershipMac),
  };
  const roster = {
    document_id: documentId,
    key_version: keyVersion,
    members: [
      {
        device_id: device.deviceId,
        public_key: device.publicKey,
        mac: membership.mac,
      },
    ],
  };
  const rosterHash = await sha256Base64Url(
    cryptoProvider,
    encodeRoster(roster),
  );

  const ephemeral = await cryptoProvider.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"],
  );
  const ephemeralJwk = await cryptoProvider.subtle.exportKey(
    "jwk",
    ephemeral.publicKey,
  );
  const ephemeralPublicKey = {
    crv: "P-256",
    x: ephemeralJwk.x,
    y: ephemeralJwk.y,
  };
  const salt = randomBytes(cryptoProvider, 32);
  const wrapNonce = randomBytes(cryptoProvider, 12);
  const wrapAad = encodeWrapAad({
    document_id: documentId,
    key_version: keyVersion,
    context: "self",
    sender_device_id: device.deviceId,
    sender_public_key: device.publicKey,
    recipient_device_id: device.deviceId,
    recipient_public_key: device.publicKey,
    ephemeral_public_key: ephemeralPublicKey,
    pairing_id: "",
    sas_transcript_binding: "",
  });
  const recipientKey = await importPublicKey(cryptoProvider, device.publicKey);
  const wrapKey = await ecdhWrapKey(
    cryptoProvider,
    ephemeral.privateKey,
    recipientKey,
    salt,
    wrapHkdfInfo({ document_id: documentId, key_version: keyVersion }),
  );
  const temporary = await importAes(
    cryptoProvider,
    dekBytes,
    ["encrypt"],
    true,
  );
  const wrapped = new Uint8Array(
    await cryptoProvider.subtle.wrapKey("raw", temporary, wrapKey, {
      name: "AES-GCM",
      iv: wrapNonce,
      additionalData: wrapAad,
      tagLength: 128,
    }),
  );
  const wrap = {
    document_id: documentId,
    key_version: keyVersion,
    device_id: device.deviceId,
    wrap_algorithm: "AES-256-GCM",
    suite: "P-256/HKDF-SHA-256/AES-256-GCM",
    context: "self",
    sender_device_id: device.deviceId,
    sender_public_key: { ...device.publicKey },
    recipient_device_id: device.deviceId,
    recipient_public_key: { ...device.publicKey },
    ephemeral_public_key: ephemeralPublicKey,
    hkdf_salt: encodeBase64Url(salt),
    nonce: encodeBase64Url(wrapNonce),
    wrapped_key: encodeBase64Url(wrapped),
    pairing_id: "",
    sas_transcript_binding: "",
  };

  return {
    documentHandle,
    membershipKey,
    confirmationKey,
    membership,
    confirmation: {
      document_id: documentId,
      key_version: keyVersion,
      device_id: device.deviceId,
      public_key: { ...device.publicKey },
      context: "self",
      roster_hash: rosterHash,
      // The caller binds the sealed-prefix cutoff and digest before the MAC.
      plaintext_cutoff_seq: 0,
      plaintext_prefix_digest: "",
    },
    wrap,
    rosterHash,
  };
}

export async function sealConfirmation(
  cryptoProvider,
  { confirmationKey, record },
) {
  const mac = await hmacSign(
    cryptoProvider,
    confirmationKey,
    encodeEpochConfirmation(record),
  );
  return { ...record, mac: encodeBase64Url(mac) };
}

// Unwrap this device's own epoch wrap. The result handle is extractable for the
// duration of this function only, because membership and confirmation subkeys
// are derived from the DEK bytes. The returned document handle is
// non-extractable. This path is the reload recovery path; it is also the one an
// authorized device uses before wrapping a retained epoch for another device.
// Recover the exact DEK bytes of one epoch from this device's own wrap. The
// handle is intentionally extractable for one operation only: Phase 6 permits
// re-wrapping a retained epoch into an enrollment wrap, and nothing else needs
// raw DEK bytes. The caller must drop the reference immediately after use.
export async function unwrapEpochDek(
  cryptoProvider,
  { documentId, keyVersion, devicePrivateKey, wrap },
) {
  validateKeyEnvelope(wrap);
  if (wrap.document_id !== documentId || wrap.key_version !== keyVersion)
    fail("decrypt_failed");
  const ephemeral = await importPublicKey(
    cryptoProvider,
    wrap.ephemeral_public_key,
  );
  const salt = decodeBase64Url(wrap.hkdf_salt, 32, "hkdf_salt");
  const nonce = decodeBase64Url(wrap.nonce, 12, "nonce");
  const wrapped = decodeBase64Url(wrap.wrapped_key, 48, "wrapped_key");
  const wrapAad = encodeWrapAad({
    document_id: wrap.document_id,
    key_version: wrap.key_version,
    context: wrap.context,
    sender_device_id: wrap.sender_device_id,
    sender_public_key: wrap.sender_public_key,
    recipient_device_id: wrap.recipient_device_id,
    recipient_public_key: wrap.recipient_public_key,
    ephemeral_public_key: wrap.ephemeral_public_key,
    pairing_id: wrap.pairing_id,
    sas_transcript_binding: wrap.sas_transcript_binding,
  });
  let extractable;
  try {
    const wrapKey = await ecdhWrapKey(
      cryptoProvider,
      devicePrivateKey,
      ephemeral,
      salt,
      wrapHkdfInfo({ document_id: documentId, key_version: keyVersion }),
    );
    extractable = await cryptoProvider.subtle.unwrapKey(
      "raw",
      wrapped,
      wrapKey,
      {
        name: "AES-GCM",
        iv: nonce,
        additionalData: wrapAad,
        tagLength: 128,
      },
      { name: "AES-GCM", length: 256 },
      true,
      ["decrypt"],
    );
  } catch {
    fail("decrypt_failed");
  }
  let dekBytes;
  try {
    dekBytes = new Uint8Array(
      await cryptoProvider.subtle.exportKey("raw", extractable),
    );
  } catch {
    fail("decrypt_failed");
  }
  const documentHandle = await importAes(cryptoProvider, dekBytes, [
    "encrypt",
    "decrypt",
  ]);
  return {
    dekBytes,
    documentHandle,
    membershipKey: await deriveHmacKey(
      cryptoProvider,
      dekBytes,
      membershipHkdfInfo({ document_id: documentId, key_version: keyVersion }),
    ),
    confirmationKey: await deriveHmacKey(
      cryptoProvider,
      dekBytes,
      confirmationHkdfInfo({
        document_id: documentId,
        key_version: keyVersion,
      }),
    ),
  };
}

// The reload path keeps no raw DEK bytes: only the non-extractable document
// handle and the two derived HMAC keys survive.
export async function unwrapEpochRecords(cryptoProvider, options) {
  const { dekBytes: _dekBytes, ...records } = await unwrapEpochDek(
    cryptoProvider,
    options,
  );
  return records;
}

export async function encryptSessionChange(
  cryptoProvider,
  { documentHandle, keyVersion, documentId, changeId, plaintext },
) {
  if (!(plaintext instanceof Uint8Array)) fail("malformed_request");
  if (plaintext.byteLength > E2EE_MAX_PLAINTEXT_BYTES)
    fail("payload_too_large");
  const nonce = randomBytes(cryptoProvider, 12);
  const ciphertext = new Uint8Array(
    await cryptoProvider.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: nonce,
        additionalData: adr0013Aad(documentId, changeId, keyVersion),
        tagLength: 128,
      },
      documentHandle,
      plaintext,
    ),
  );
  return {
    document_id: documentId,
    change_id: changeId,
    envelope_version: 1,
    payload_encoding: "base64",
    crypto_algorithm: "AES-256-GCM",
    key_version: keyVersion,
    nonce: bytesToBase64(nonce),
    aad: {
      api_version: 1,
      document_id: documentId,
      change_id: changeId,
      envelope_version: 1,
      key_version: keyVersion,
    },
    payload: bytesToBase64(ciphertext),
  };
}

export async function decryptSessionEnvelope(
  cryptoProvider,
  { documentHandle, keyVersion, envelope },
) {
  if (envelope.crypto_algorithm !== "AES-256-GCM")
    fail("plaintext_not_allowed");
  if (envelope.key_version !== keyVersion) fail("epoch_unknown");
  const payload = base64Bytes(envelope.payload, "payload");
  if (payload.length < 17) fail("payload_truncated");
  const nonce = base64Bytes(envelope.nonce, "nonce");
  if (nonce.length !== 12) fail("decrypt_failed");
  try {
    return new Uint8Array(
      await cryptoProvider.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: nonce,
          additionalData: adr0013Aad(
            envelope.document_id,
            envelope.change_id,
            envelope.key_version,
          ),
          tagLength: 128,
        },
        documentHandle,
        payload,
      ),
    );
  } catch {
    fail("decrypt_failed");
  }
}

export async function sealedPrefixDigest(
  cryptoProvider,
  { documentId, cutoff, changeIds },
) {
  return sha256Base64Url(
    cryptoProvider,
    encodePlaintextPrefix({
      document_id: documentId,
      plaintext_cutoff_seq: cutoff,
      change_ids: changeIds,
    }),
  );
}

// ---------------------------------------------------------------------------
// HTTP transports
// ---------------------------------------------------------------------------

async function readErrorBody(response) {
  let text;
  try {
    text = await response.text();
  } catch {
    return { code: "network", retryable: true };
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return { code: "malformed_response", retryable: false };
  }
  const code =
    typeof body?.error?.code === "string" &&
    /^[a-z0-9_]{1,64}$/u.test(body.error.code)
      ? body.error.code
      : "malformed_response";
  return {
    code,
    retryable: response.status === 429 || response.status >= 500,
    body,
  };
}

function transportFailure(error, fallback = "network") {
  if (error instanceof E2eeSessionError) return error;
  if (error?.name === "AbortError")
    return new E2eeSessionError("aborted", { status: 0 });
  const status = Number.isInteger(error?.status) ? error.status : 0;
  let code =
    typeof error?.code === "string" && /^[a-z0-9_]{1,64}$/u.test(error.code)
      ? error.code
      : fallback;
  // A lost connection is the offline state the sync shell already reports, not
  // a permanent encryption failure.
  if (status === 0 && code === "network") code = "offline";
  return new E2eeSessionError(code, {
    status,
    ...(Number.isSafeInteger(error?.retryAfter)
      ? { retryAfter: error.retryAfter }
      : {}),
  });
}

// Key-state GET and POST. The caller supplies the current device credential and
// CSRF token from memory; this transport never persists either value.
export function createKeyStateTransport({
  fetch,
  baseUrl,
  getCsrfToken = () => "",
  getDeviceCredential = () => "",
  timeoutMs = 15_000,
} = {}) {
  if (typeof fetch !== "function") throw new TypeError("fetch is required");
  let base;
  try {
    base = new URL(baseUrl);
  } catch {
    throw new TypeError("baseUrl must be absolute");
  }
  const path = (documentId) =>
    new URL(`/api/v1/sync/documents/${documentId}/key-state`, base.origin).href;
  let credential = getDeviceCredential;

  async function call(documentId, { method, body, signal } = {}) {
    const controller = new AbortController();
    if (signal?.aborted) controller.abort();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const headers = {
      Accept: "application/json",
      "X-Tanikun-Device": credential(),
    };
    if (method === "POST") {
      headers["Content-Type"] = "application/json";
      headers["X-CSRF-Token"] = getCsrfToken();
    }
    try {
      const response = await fetch(path(documentId), {
        method,
        cache: "no-store",
        credentials: "same-origin",
        headers,
        ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
      if (!response.ok) {
        const failure = await readErrorBody(response);
        const error = new E2eeSessionError(failure.code, {
          status: response.status,
          retryAfter: Number(response.headers.get("Retry-After")) || undefined,
        });
        if (isRecord(failure.body?.key_state))
          error.keyState = failure.body.key_state;
        if (Number.isSafeInteger(failure.body?.cutoff))
          error.cutoff = failure.body.cutoff;
        throw error;
      }
      try {
        return await response.json();
      } catch (error) {
        if (error?.name === "AbortError") throw error;
        throw new E2eeSessionError("malformed_response", {
          status: response.status,
        });
      }
    } catch (error) {
      if (error instanceof E2eeSessionError) throw error;
      throw transportFailure(error);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  return Object.freeze({
    get: (documentId, options) =>
      call(documentId, { ...options, method: "GET" }),
    initialize: (documentId, body, options) =>
      call(documentId, { ...options, method: "POST", body }),
    setCredential(value) {
      const next = typeof value === "string" ? value : "";
      credential = () => next;
    },
  });
}

// Device registration transport for the #207 flow. The request body carries the
// idempotency credential where the flow re-registers; the header carries it too
// for the authenticated acknowledgement path.
export function createDeviceHttpTransport({
  fetch,
  baseUrl,
  documentId = null,
  getCsrfToken = () => "",
  getDeviceCredential = () => "",
  timeoutMs = 15_000,
} = {}) {
  if (typeof fetch !== "function") throw new TypeError("fetch is required");
  const base = new URL(baseUrl);
  let credential = getDeviceCredential;
  const path = (id) =>
    new URL(`/api/v1/sync/documents/${id}/devices`, base.origin).href;

  // oxlint-disable-next-line unicorn/consistent-function-scoping
  async function parseJson(response) {
    try {
      return await response.json();
    } catch (error) {
      if (error?.name === "AbortError") throw error;
      throw new E2eeSessionError("malformed_response", {
        status: response.status,
      });
    }
  }

  async function send(id, body) {
    const target = id ?? documentId;
    if (typeof target !== "string") throw new E2eeSessionError("invalid_scope");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const headerCredential = body.credential ?? credential();
    try {
      const response = await fetch(path(target), {
        method: "POST",
        cache: "no-store",
        credentials: "same-origin",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-CSRF-Token": getCsrfToken(),
          ...(headerCredential === ""
            ? {}
            : { "X-Tanikun-Device": headerCredential }),
        },
        body: JSON.stringify({
          device_id: body.deviceId,
          public_key: body.publicKey,
          recovery_public_key: body.recoveryPublicKey,
          ...(body.registrationRecovery === undefined
            ? {}
            : { registration_recovery: body.registrationRecovery }),
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        const failure = await readErrorBody(response);
        throw new E2eeSessionError(failure.code, {
          status: response.status,
        });
      }
      return await parseJson(response);
    } catch (error) {
      if (error instanceof E2eeSessionError) throw error;
      throw transportFailure(error);
    } finally {
      clearTimeout(timer);
    }
  }

  async function state(id, deviceId) {
    const target = id ?? documentId;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(path(target), {
        method: "GET",
        cache: "no-store",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      if (!response.ok) {
        const failure = await readErrorBody(response);
        throw new E2eeSessionError(failure.code, {
          status: response.status,
        });
      }
      const body = await parseJson(response);
      const row = (body.devices ?? []).find(
        (candidate) => candidate.device_id === deviceId,
      );
      return row?.state ?? null;
    } catch (error) {
      if (error instanceof E2eeSessionError) throw error;
      throw transportFailure(error);
    } finally {
      clearTimeout(timer);
    }
  }

  async function action(deviceId, suffix, body = null, headerOverride) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const headerCredential =
      typeof headerOverride === "string" ? headerOverride : credential();
    try {
      const response = await fetch(
        new URL(
          `/api/v1/sync/documents/${documentId}/devices/${deviceId}/${suffix}`,
          base.origin,
        ).href,
        {
          method: "POST",
          cache: "no-store",
          credentials: "same-origin",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            "X-CSRF-Token": getCsrfToken(),
            ...(headerCredential === ""
              ? {}
              : { "X-Tanikun-Device": headerCredential }),
          },
          ...(body === null ? {} : { body: JSON.stringify(body) }),
          signal: controller.signal,
        },
      );
      if (!response.ok) {
        const failure = await readErrorBody(response);
        throw new E2eeSessionError(failure.code, {
          status: response.status,
        });
      }
      return await parseJson(response);
    } catch (error) {
      if (error instanceof E2eeSessionError) throw error;
      throw transportFailure(error);
    } finally {
      clearTimeout(timer);
    }
  }

  return Object.freeze({
    register: ({ documentId: id, ...body }) => send(id, body),
    renewOptions: ({ deviceId, credential: presented }) =>
      action(deviceId, "renew/options", null, presented),
    renewConfirm: ({
      deviceId,
      credential: presented,
      rotationId,
      candidate,
    }) =>
      action(
        deviceId,
        "renew/confirm",
        { rotation_id: rotationId, credential: candidate },
        presented,
      ),
    recoveryOptions: ({ deviceId }) => action(deviceId, "recovery/options"),
    recoveryVerify: ({ deviceId, challengeId, signature }) =>
      action(deviceId, "recovery/verify", {
        challenge_id: challengeId,
        signature,
      }),
    recoveryConfirm: ({ deviceId, recoveryId, credential: candidate }) =>
      action(deviceId, "recovery/confirm", {
        recovery_id: recoveryId,
        credential: candidate,
      }),
    state,
    setCredential(value) {
      const next = typeof value === "string" ? value : "";
      credential = () => next;
    },
  });
}

// ---------------------------------------------------------------------------
// Session controller
// ---------------------------------------------------------------------------

const ADMISSION_RETRY_CODES = new Set([
  "rate_limited",
  "recent_auth_required",
  "unauthorized",
  "csrf_forbidden",
  "temporarily_unavailable",
]);

const DEFINITIVE_PREPARATION_CODES = new Set([
  "device_revoked",
  "key_state_conflict",
  "cutoff_conflict",
  "device_pending",
  "device_key_conflict",
  "write_paused",
  "nonce_reuse",
  "nonce_counter_lost",
  "decrypt_failed",
  "plaintext_prefix_mismatch",
  "plaintext_not_allowed",
  "payload_truncated",
]);

function isAdmissionRetryFailure(failure) {
  if (DEFINITIVE_PREPARATION_CODES.has(failure.code)) return false;
  return (
    ADMISSION_RETRY_CODES.has(failure.code) ||
    failure.status === 429 ||
    failure.status === 401 ||
    failure.status === 403
  );
}

function requireCounterIntegrity(counter) {
  if (counter === null) fail("nonce_counter_lost");
  if (
    !Number.isSafeInteger(counter.counter) ||
    !Number.isSafeInteger(counter.highWater) ||
    counter.counter < 0 ||
    counter.highWater < 0 ||
    counter.counter < counter.highWater ||
    counter.claim !== true
  )
    fail("nonce_counter_lost");
  if (counter.compromised === true) fail("nonce_reuse");
}

function isAmbiguousFailure(failure) {
  // The server may have committed whenever no definitive response was
  // received: a transport failure, a timeout/abort, a 5xx, or a 200 whose
  // body was truncated or not JSON. Keep the exact request body for all of
  // them and recover through the server's authenticated read-back.
  if (
    failure.code === "key_state_conflict" ||
    failure.code === "cutoff_conflict" ||
    failure.code === "device_revoked" ||
    failure.code === "device_pending" ||
    failure.code === "device_session_invalid" ||
    failure.code === "device_key_conflict" ||
    failure.code === "write_paused" ||
    failure.code === "epoch_unknown" ||
    failure.code === "epoch_superseded" ||
    failure.code === "nonce_reuse" ||
    failure.code === "nonce_counter_lost"
  )
    return false;
  return (
    failure.status === 0 ||
    failure.status >= 500 ||
    failure.code === "aborted" ||
    failure.code === "timeout" ||
    failure.code === "offline" ||
    failure.code === "network" ||
    (failure.status === 200 && failure.code === "malformed_response")
  );
}

export function createE2eeSession({
  scope: scopeInput,
  crypto = globalThis.crypto,
  indexedDB = globalThis.indexedDB,
  deviceStore,
  keyState,
  transport = null,
  verifySession = null,
  deviceState = null,
  ensureDevice = null,
  refreshDevice = null,
  fence = null,
  locks = globalThis.navigator?.locks,
  authLock = "tanikun-auth-v1",
  now = Date.now,
} = {}) {
  if (!crypto?.subtle) throw new E2eeSessionError("crypto_unavailable");
  const scope = requireScope(scopeInput);
  if (!deviceStore) throw new E2eeSessionError("invalid_device_store");
  if (!keyState) throw new E2eeSessionError("invalid_key_state_transport");
  const store = createE2eeStore({ indexedDB, crypto, now });
  let prepared = null;
  let device = null;
  let pending = false;
  // Every identity change invalidates work that started under the previous
  // scope. In-flight crypto must not republish handles or commit storage.
  let operationGeneration = 0;
  // One monotonic observed high-water bound shared by staging and regular sync.
  let observedBound = 0;

  const guard = (generation, signal) => {
    if (signal?.aborted) throw new E2eeSessionError("aborted");
    if (generation !== operationGeneration)
      throw new E2eeSessionError("aborted");
  };

  const recheck = async () => {
    if (verifySession) await verifySession();
  };

  // Durable E2EE writes that must be ordered against an account-generation
  // change take the same Phase 5 auth mutation lock the device store uses.
  const withIdentityMutation = async (generation, signal, operation) => {
    const run = async () => {
      guard(generation, signal);
      if (fence) await fence();
      guard(generation, signal);
      return operation();
    };
    if (locks?.request)
      return locks.request(authLock, { mode: "exclusive" }, run);
    return run();
  };

  async function readState(signal, generation = operationGeneration) {
    guard(generation, signal);
    await recheck();
    guard(generation, signal);
    let response;
    try {
      response = await keyState.get(scope.documentId, { signal });
    } catch (error) {
      guard(generation, signal);
      // The shared continuation covers both the first GET and any retry after
      // credential repair.
      await recheck();
      guard(generation, signal);
      throw transportFailure(error);
    }
    guard(generation, signal);
    await recheck();
    guard(generation, signal);
    if (!isRecord(response) || !Object.hasOwn(response, "key_state"))
      fail("malformed_response");
    return response;
  }

  // The credential is refreshed from IndexedDB on every admission. An expired
  // local record routes through the #207 maintenance lifecycle before sync
  // gives up; a request rejected as device_session_invalid does the same once.
  async function ensureDeviceIdentity(generation, signal) {
    guard(generation, signal);
    if (ensureDevice) await ensureDevice({ documentId: scope.documentId });
    guard(generation, signal);
    const material = device ?? (await deviceStore.readDeviceKeyMaterial(scope));
    if (material === null) fail("device_missing");
    let credential = await deviceStore.readCredential(scope);
    if (credential === null) fail("device_missing");
    const remaining = credential.expiresAt - now();
    if (
      device?.credential !== credential.credential &&
      typeof refreshDevice === "function" &&
      remaining <= CREDENTIAL_RENEWAL_WINDOW_MS - CREDENTIAL_RENEWAL_MARGIN_MS
    ) {
      await refreshDevice({
        documentId: scope.documentId,
        deviceId: material.deviceId,
        expired: remaining <= 0,
      });
      guard(generation, signal);
      await recheck();
      guard(generation, signal);
      credential = await deviceStore.readCredential(scope);
      if (credential === null) fail("device_missing");
    }
    guard(generation, signal);
    await withIdentityMutation(generation, signal, async () => {
      guard(generation, signal);
      device = { ...material, credential: credential.credential };
      keyState.setCredential?.(credential.credential);
    });
    guard(generation, signal);
    return device;
  }

  async function refreshOnce(generation, signal) {
    if (typeof refreshDevice !== "function" || device === null) return false;
    await refreshDevice({
      documentId: scope.documentId,
      deviceId: device.deviceId,
      expired: false,
    });
    guard(generation, signal);
    await recheck();
    guard(generation, signal);
    const credential = await deviceStore.readCredential(scope);
    guard(generation, signal);
    if (credential === null) return false;
    await withIdentityMutation(generation, signal, async () => {
      guard(generation, signal);
      device = { ...device, credential: credential.credential };
      keyState.setCredential?.(credential.credential);
    });
    guard(generation, signal);
    return true;
  }

  const RETRYABLE_PREPARATION_CODES = new Set([
    "offline",
    "timeout",
    "aborted",
    "network",
    "rate_limited",
    "temporarily_unavailable",
    "server_error",
    "recent_auth_required",
    "unauthorized",
    "csrf_forbidden",
  ]);

  function isRetryablePreparationFailure(error) {
    if (!error || typeof error !== "object") return false;
    if (error.status === 429) return true;
    if (Number.isInteger(error.status) && error.status >= 500) return true;
    if (
      (error.status === 401 || error.status === 403) &&
      RETRYABLE_PREPARATION_CODES.has(error.code)
    )
      return true;
    return RETRYABLE_PREPARATION_CODES.has(error.code);
  }

  function requirePrepared() {
    if (!prepared) fail("key_not_initialized");
    if (prepared.stopped) fail(prepared.stoppedCode ?? "nonce_reuse");
    return prepared;
  }

  // Stage the sealed prefix 1..cutoff from a separate staging cursor. An
  // interrupted staging record resumes from its saved cursor and candidate IDs;
  // only a completed map is sealed. The observed high-water is persisted before
  // a page is validated, so a later bad page leaves the evidence behind while
  // the merged cursor and planner stay unchanged.
  async function stagePrefix({
    cutoff,
    digest,
    signal,
    transport: syncTransport,
    observedHighWater = 0,
    generation = operationGeneration,
  }) {
    guard(generation, signal);
    const recordFloor = (existing) =>
      Math.max(
        observedHighWater,
        observedBound,
        existing?.observedHighWater ?? 0,
      );
    if (cutoff === 0) {
      const existing = await store.readPrefix(scope);
      const emptyDigest = await sealedPrefixDigest(crypto, {
        documentId: scope.documentId,
        cutoff: 0,
        changeIds: [],
      });
      if (digest !== undefined && digest !== emptyDigest)
        fail("plaintext_prefix_mismatch");
      const record = {
        version: SESSION_RECORD_VERSION,
        cutoff: 0,
        changeIds: [],
        cursor: 0,
        observedHighWater: recordFloor(existing),
        complete: true,
        digest: emptyDigest,
      };
      observedBound = record.observedHighWater;
      await withIdentityMutation(generation, signal, () =>
        store.writePrefix(scope, record),
      );
      return record;
    }
    const existing = await store.readPrefix(scope);
    if (
      cutoff !== undefined &&
      existing?.complete === true &&
      existing.cutoff === cutoff &&
      Array.isArray(existing.changeIds) &&
      existing.changeIds.length === cutoff
    ) {
      if (digest !== undefined && existing.digest !== digest)
        fail("plaintext_prefix_mismatch");
      observedBound = Math.max(observedBound, recordFloor(existing));
      return existing;
    }
    const resumable =
      existing !== undefined &&
      existing !== null &&
      existing.complete !== true &&
      (cutoff === undefined ||
        existing.cutoff === null ||
        existing.cutoff === cutoff);
    const record = {
      version: SESSION_RECORD_VERSION,
      cutoff: cutoff ?? existing?.cutoff ?? null,
      changeIds:
        resumable && Array.isArray(existing.changeIds)
          ? [...existing.changeIds]
          : [],
      cursor: resumable ? (existing.cursor ?? 0) : 0,
      observedHighWater: recordFloor(existing),
      complete: false,
      digest: null,
    };
    observedBound = record.observedHighWater;
    for (let pages = 0; pages < 10_000; pages += 1) {
      guard(generation, signal);
      await recheck();
      guard(generation, signal);
      let result;
      try {
        result = await syncTransport.pull(scope.documentId, {
          after: record.cursor,
          limit: 100,
          signal,
        });
      } catch (error) {
        guard(generation, signal);
        throw transportFailure(error);
      }
      guard(generation, signal);
      if (!isRecord(result) || result.kind !== "pulled") {
        const observed = Number.isSafeInteger(result?.observedCursor)
          ? result.observedCursor
          : Number.isSafeInteger(result?.cursor)
            ? result.cursor
            : null;
        if (observed !== null) {
          if (observed < record.observedHighWater) fail("rollback");
          record.observedHighWater = Math.max(
            record.observedHighWater,
            observed,
          );
          observedBound = Math.max(observedBound, record.observedHighWater);
          await withIdentityMutation(generation, signal, () =>
            store.writePrefix(scope, { ...record }),
          );
        }
        await recheck();
        guard(generation, signal);
        let failureCode = result?.code ?? result?.kind ?? "malformed_response";
        if (
          failureCode === "malformed_response" ||
          failureCode === "inconsistent_cursor" ||
          failureCode === "invalid_response"
        )
          failureCode = "plaintext_prefix_mismatch";
        throw new E2eeSessionError(failureCode, {
          status: result?.status,
          retryAfter: result?.retry_after ?? result?.retryAfter,
        });
      }
      if (
        !Number.isSafeInteger(result.cursor) ||
        !Number.isSafeInteger(result.next_cursor) ||
        !Array.isArray(result.changes)
      )
        fail("malformed_response");
      if (result.next_cursor < record.cursor) fail("plaintext_prefix_mismatch");
      record.observedHighWater = Math.max(
        record.observedHighWater,
        result.cursor,
      );
      observedBound = Math.max(observedBound, record.observedHighWater);
      if (record.cutoff === null) {
        // An actual network response below the floor is a rollback, even when
        // it reports cursor 0 and would otherwise become the cutoff.
        if (result.cursor < record.observedHighWater) fail("rollback");
        record.cutoff = result.cursor;
      }
      cutoff = record.cutoff;
      if (result.cursor < record.observedHighWater) fail("rollback");
      // Persist the high-water evidence before validating this page or
      // rechecking the session.
      await withIdentityMutation(generation, signal, () =>
        store.writePrefix(scope, { ...record }),
      );
      await recheck();
      guard(generation, signal);
      if (result.changes.length === 0) {
        if (record.changeIds.length !== cutoff)
          fail("plaintext_prefix_mismatch");
        break;
      }
      for (const envelope of result.changes) {
        let stored;
        try {
          stored = validateStoredEnvelope(envelope, scope.documentId);
        } catch {
          fail("plaintext_prefix_mismatch");
        }
        const sequence = stored.server_sequence;
        if (sequence > cutoff) break;
        if (sequence !== record.changeIds.length + 1)
          fail("plaintext_prefix_mismatch");
        if (stored.wire.crypto_algorithm !== "none")
          fail("plaintext_prefix_mismatch");
        record.changeIds.push(stored.wire.change_id);
      }
      record.cursor = result.next_cursor;
      await withIdentityMutation(generation, signal, () =>
        store.writePrefix(scope, { ...record }),
      );
      if (record.changeIds.length === cutoff) break;
      if (result.has_more !== true) fail("plaintext_prefix_mismatch");
    }
    if (record.changeIds.length !== cutoff) fail("plaintext_prefix_mismatch");
    const computed = await sealedPrefixDigest(crypto, {
      documentId: scope.documentId,
      cutoff,
      changeIds: record.changeIds,
    });
    if (digest !== undefined && digest !== computed) {
      // The candidate map is incompatible with the authenticated digest. Keep
      // the observed high-water, but discard the cursor and candidates so the
      // next attempt restages from sequence zero.
      record.changeIds = [];
      record.cursor = 0;
      record.complete = false;
      record.digest = null;
      await withIdentityMutation(generation, signal, () =>
        store.writePrefix(scope, { ...record }),
      );
      fail("plaintext_prefix_mismatch");
    }
    guard(generation, signal);
    record.complete = true;
    record.digest = computed;
    await withIdentityMutation(generation, signal, () =>
      store.writePrefix(scope, record),
    );
    guard(generation, signal);
    return record;
  }

  async function verifyEpoch({
    state,
    device: identity,
    keyVersion,
    cutoff,
    digest,
    generation = operationGeneration,
  }) {
    const epoch = state.epochs?.find((row) => row.key_version === keyVersion);
    if (!epoch) fail("epoch_unknown");
    const wraps = (state.wraps ?? []).filter(
      (wrap) =>
        wrap.key_version === keyVersion && wrap.device_id === identity.deviceId,
    );
    if (wraps.length !== 1) fail("membership_unverified");
    const wrap = wraps[0];
    try {
      validateKeyEnvelope(wrap);
    } catch {
      fail("membership_unverified");
    }
    if (
      wrap.recipient_device_id !== identity.deviceId ||
      wrap.recipient_public_key.x !== identity.publicKey.x ||
      wrap.recipient_public_key.y !== identity.publicKey.y
    )
      fail("membership_unverified");

    let keys = await store.readEpoch(scope);
    if (keys !== null && keys.keyVersion !== keyVersion) keys = null;
    if (keys === null) {
      try {
        const unwrapped = await unwrapEpochRecords(crypto, {
          documentId: scope.documentId,
          keyVersion,
          devicePrivateKey: identity.devicePrivateKey,
          wrap,
        });
        keys = {
          keyVersion,
          ...unwrapped,
          rosterHash: null,
          cutoff,
          digest,
        };
      } catch (error) {
        throw error instanceof E2eeSessionError
          ? error
          : new E2eeSessionError("decrypt_failed");
      }
    }
    // The claim and its compromise stop are independent of the handle row.
    const counter = await store.readCounter(scope, keyVersion);
    requireCounterIntegrity(counter);
    if (keys.compromised === true) fail("nonce_reuse");

    const memberships = (state.memberships ?? []).filter(
      (record) => record.key_version === keyVersion,
    );
    if (memberships.length === 0) fail("membership_unverified");
    const rosterMembers = [];
    for (const membership of memberships) {
      try {
        validateMembershipRecord(membership);
      } catch {
        fail("membership_unverified");
      }
      if (
        (await deviceIdFor(crypto, membership.public_key)) !==
        membership.device_id
      )
        fail("membership_unverified");
      if (
        !(await hmacVerify(
          crypto,
          keys.membershipKey,
          decodeBase64Url(membership.mac, 32, "membership.mac"),
          encodeMembershipRecord({
            document_id: membership.document_id,
            key_version: membership.key_version,
            device_id: membership.device_id,
            public_key: membership.public_key,
            role: membership.role,
            approver_device_id: membership.approver_device_id,
            pairing_id: membership.pairing_id,
          }),
        ))
      )
        fail("membership_unverified");
      rosterMembers.push({
        device_id: membership.device_id,
        public_key: membership.public_key,
        mac: membership.mac,
      });
    }
    const rosterHash = await sha256Base64Url(
      crypto,
      encodeRoster({
        document_id: scope.documentId,
        key_version: keyVersion,
        members: rosterMembers,
      }),
    );
    if (rosterHash !== state.key_state.roster_hash) fail("roster_mismatch");

    const confirmations = (state.confirmations ?? []).filter(
      (record) => record.key_version === keyVersion,
    );
    const rosterIds = rosterMembers
      .map((member) => member.device_id)
      .toSorted();
    const confirmationIds = confirmations
      .map((record) => record.device_id)
      .toSorted();
    if (
      rosterIds.length !== confirmationIds.length ||
      rosterIds.some((id, index) => id !== confirmationIds[index])
    )
      fail("key_not_confirmed");
    let own = null;
    for (const confirmation of confirmations) {
      try {
        validateEpochConfirmation(confirmation);
      } catch {
        fail("key_not_confirmed");
      }
      if (
        !(await hmacVerify(
          crypto,
          keys.confirmationKey,
          decodeBase64Url(confirmation.mac, 32, "confirmation.mac"),
          encodeEpochConfirmation({
            document_id: confirmation.document_id,
            key_version: confirmation.key_version,
            device_id: confirmation.device_id,
            public_key: confirmation.public_key,
            context: confirmation.context,
            roster_hash: confirmation.roster_hash,
            plaintext_cutoff_seq: confirmation.plaintext_cutoff_seq,
            plaintext_prefix_digest: confirmation.plaintext_prefix_digest,
          }),
        ))
      )
        fail("key_not_confirmed");
      if (
        confirmation.roster_hash !== rosterHash ||
        confirmation.plaintext_cutoff_seq !== cutoff ||
        confirmation.plaintext_prefix_digest !== digest
      )
        fail("key_not_confirmed");
      if (confirmation.device_id === identity.deviceId) own = confirmation;
    }
    if (own === null) fail("key_not_confirmed");

    await withIdentityMutation(generation, undefined, async () => {
      if (generation !== operationGeneration) fail("aborted");
      await store.persistEpoch(scope, keys, { createClaim: false });
      if (generation !== operationGeneration) fail("aborted");
      await store.writeWrap(scope, keyVersion, wrap);
    });
    if (generation !== operationGeneration) fail("aborted");
    return { keys, wrap, membership: memberships, confirmations, own };
  }

  let preparedTransport = transport;

  async function adoptState(
    state,
    syncTransport,
    signal,
    generation = operationGeneration,
  ) {
    guard(generation, signal);
    if (!isRecord(state.key_state)) fail("malformed_response");
    try {
      validateKeyState(state.key_state);
    } catch {
      fail("malformed_response");
    }
    const caller = state.caller ?? null;
    if (caller?.state === "pending") fail("device_pending");
    if (caller?.state === "revoked") fail("device_revoked");
    const keyVersion = state.key_state.active_key_version;
    const cutoff = state.key_state.plaintext_cutoff_seq;
    const digest = state.key_state.plaintext_prefix_digest;
    if (state.key_state.write_paused) fail("write_paused");
    const epoch = await verifyEpoch({
      state,
      device,
      keyVersion,
      cutoff,
      digest,
      generation,
    });
    guard(generation, signal);
    preparedTransport = syncTransport ?? preparedTransport;
    const prefix = await stagePrefix({
      cutoff,
      digest,
      signal,
      transport: preparedTransport,
      generation,
    });
    guard(generation, signal);
    await withIdentityMutation(generation, signal, async () => {
      guard(generation, signal);
      prepared = {
        keyVersion,
        documentHandle: epoch.keys.documentHandle,
        membershipKey: epoch.keys.membershipKey,
        confirmationKey: epoch.keys.confirmationKey,
        rosterHash: state.key_state.roster_hash,
        cutoff,
        digest,
        prefix,
        prefixMap: prefixMap(prefix),
        keyState: state.key_state,
        stopped: false,
      };
    });
    guard(generation, signal);
    return {
      kind: "ready",
      device_id: device.deviceId,
      key_version: keyVersion,
      plaintext_cutoff_seq: cutoff,
    };
  }

  // A pending device that reaches initialization but loses to an existing key
  // state is waiting for #209 enrollment, not recovering a key conflict. One
  // cheap read-only pull detects an already-encrypted log before prefix staging
  // turns that fact into `plaintext_prefix_mismatch`; a plaintext-only log still
  // falls through to the epoch-1 compare-and-set, which answers the same
  // question authoritatively.
  async function initializePending({ syncTransport, signal }) {
    let incomplete = false;
    try {
      let cursor = 0;
      let highWater = null;
      let pages = 0;
      for (;;) {
        const peek = await syncTransport.pull(scope.documentId, {
          after: cursor,
          limit: 100,
          signal,
        });
        if (!isRecord(peek) || !Array.isArray(peek.changes)) break;
        if (
          peek.changes.some(
            (change) =>
              change?.crypto_algorithm !== undefined &&
              change.crypto_algorithm !== "none",
          )
        )
          fail("device_pending");
        if (peek.has_more !== true) break;
        if (
          !Number.isSafeInteger(peek.cursor) ||
          !Number.isSafeInteger(peek.next_cursor) ||
          peek.next_cursor <= cursor
        )
          break;
        if (highWater === null) highWater = peek.cursor;
        if (peek.cursor < highWater) break;
        highWater = Math.max(highWater, peek.cursor);
        cursor = peek.next_cursor;
        pages += 1;
        if (pages >= 10_000) {
          incomplete = true;
          break;
        }
      }
    } catch (error) {
      if (error?.code === "device_pending") throw error;
      // A transient or malformed peek is not the decision. Initialization's
      // own compare-and-set and read-back remain authoritative.
    }
    if (incomplete) fail("temporarily_unavailable");
    try {
      return await initialize({ syncTransport, signal });
    } catch (error) {
      if (error?.code === "key_state_conflict") fail("device_pending");
      throw error;
    }
  }

  async function initialize({ syncTransport, signal }) {
    const generation = operationGeneration;
    // Retry an exact pending request first. A lost success response is
    // recovered by the server's read-back branch, not by generating a second
    // DEK. The record is cleared only after local verification and durable
    // installation have fully succeeded.
    const pendingRecord = await store.readPendingInit(scope);
    guard(generation, signal);
    if (pendingRecord !== null) {
      let response;
      for (let attempt = 0; ; attempt += 1) {
        try {
          response = await keyState.initialize(
            scope.documentId,
            pendingRecord.body,
            { signal },
          );
          break;
        } catch (error) {
          guard(generation, signal);
          await recheck();
          guard(generation, signal);
          const failure = transportFailure(error);
          if (
            failure.code === "device_session_invalid" &&
            attempt === 0 &&
            (await refreshOnce(generation, signal))
          )
            continue;
          if (isAmbiguousFailure(failure)) {
            pending = true;
            fail("key_not_initialized", { status: failure.status });
          }
          if (isAdmissionRetryFailure(failure)) {
            // A lost POST success may be waiting behind 429/403/401 admission.
            // Keep the exact body so a later retry can read it back.
            pending = true;
            throw failure;
          }
          if (failure.code === "cutoff_conflict") {
            await withIdentityMutation(generation, signal, async () => {
              await store.clearPendingInit(scope);
              // Invalidate the stale candidate map and cutoff, but keep the
              // durable rollback floor. A fresh session may not have imported
              // the higher staging observation into planner metadata yet.
              const existing = await store.readPrefix(scope);
              const floor = Math.max(
                existing?.observedHighWater ?? 0,
                observedBound,
              );
              observedBound = floor;
              await store.writePrefix(scope, {
                version: SESSION_RECORD_VERSION,
                cutoff: null,
                changeIds: [],
                cursor: 0,
                observedHighWater: floor,
                complete: false,
                digest: null,
              });
            });
            // The stale cutoff is not resubmitted. Fall through to the bounded
            // fresh-prefix staging and new-cutoff initialization path.
            break;
          } else if (failure.code === "key_state_conflict") {
            await withIdentityMutation(generation, signal, () =>
              store.clearPendingInit(scope),
            );
            fail("key_state_conflict", { status: failure.status });
          } else {
            await withIdentityMutation(generation, signal, () =>
              store.clearPendingInit(scope),
            );
            throw failure;
          }
        }
      }
      if (response !== undefined) {
        guard(generation, signal);
        await recheck();
        guard(generation, signal);
        const installed = await finishInitialization(
          response,
          syncTransport,
          signal,
          null,
          { expectedWrap: pendingRecord.body.wrap, generation },
        );
        guard(generation, signal);
        await withIdentityMutation(generation, signal, () =>
          store.clearPendingInit(scope),
        );
        return installed;
      }
    }

    let cutoff;
    let digest;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      guard(generation, signal);
      const prefix = await stagePrefix({
        cutoff,
        digest: undefined,
        signal,
        transport: syncTransport,
        generation,
      });
      guard(generation, signal);
      cutoff = prefix.cutoff;
      digest = prefix.digest;
      const epoch = await createEpochRecords(crypto, {
        documentId: scope.documentId,
        keyVersion: 1,
        device,
      });
      guard(generation, signal);
      const confirmation = await sealConfirmation(crypto, {
        confirmationKey: epoch.confirmationKey,
        record: {
          ...epoch.confirmation,
          plaintext_cutoff_seq: cutoff,
          plaintext_prefix_digest: digest,
        },
      });
      guard(generation, signal);
      const body = {
        expected_cutoff: cutoff,
        roster_hash: epoch.rosterHash,
        plaintext_prefix_digest: digest,
        wrap: epoch.wrap,
        membership: epoch.membership,
        confirmation,
      };
      await withIdentityMutation(generation, signal, () =>
        store.writePendingInit(scope, {
          version: SESSION_RECORD_VERSION,
          body,
          createdAt: now(),
        }),
      );
      let response;
      try {
        response = await keyState.initialize(scope.documentId, body, {
          signal,
        });
      } catch (error) {
        guard(generation, signal);
        await recheck();
        guard(generation, signal);
        const failure = transportFailure(error);
        if (failure.code === "cutoff_conflict") {
          await withIdentityMutation(generation, signal, () =>
            store.clearPendingInit(scope),
          );
          cutoff = Number.isSafeInteger(failure.cutoff)
            ? failure.cutoff
            : (
                await stagePrefix({
                  cutoff: undefined,
                  digest: undefined,
                  signal,
                  transport: syncTransport,
                  generation,
                })
              ).cutoff;
          continue;
        }
        if (failure.code === "key_state_conflict") {
          await withIdentityMutation(generation, signal, () =>
            store.clearPendingInit(scope),
          );
          fail("key_state_conflict", { status: failure.status });
        }
        if (isAmbiguousFailure(failure)) {
          // Keep the exact pending body. A later sync retries the read-back.
          pending = true;
          fail("key_not_initialized", { status: failure.status });
        }
        if (isAdmissionRetryFailure(failure)) {
          pending = true;
          throw failure;
        }
        await withIdentityMutation(generation, signal, () =>
          store.clearPendingInit(scope),
        );
        throw failure;
      }
      guard(generation, signal);
      await recheck();
      guard(generation, signal);
      const installed = await finishInitialization(
        response,
        syncTransport,
        signal,
        { epoch, cutoff, digest, prefix },
        { expectedWrap: epoch.wrap, generation },
      );
      guard(generation, signal);
      await withIdentityMutation(generation, signal, () =>
        store.clearPendingInit(scope),
      );
      return installed;
    }
    fail("cutoff_conflict");
  }

  async function finishInitialization(
    response,
    syncTransport,
    signal,
    generated = null,
    { expectedWrap = null, generation = operationGeneration } = {},
  ) {
    guard(generation, signal);
    if (!isRecord(response) || !isRecord(response.key_state))
      fail("malformed_response");
    try {
      validateKeyState(response.key_state);
    } catch {
      fail("malformed_response");
    }
    const confirmation = response.confirmation;
    if (!isRecord(confirmation)) fail("key_not_confirmed");
    // The committed self wrap is part of the operation identity. A relay that
    // substitutes a different wrap must not poison the local wrap slot.
    if (
      expectedWrap !== null &&
      JSON.stringify(response.wrap) !== JSON.stringify(expectedWrap)
    )
      fail("malformed_response");
    const keyVersion = response.key_state.active_key_version;
    if (
      !isRecord(response.wrap) ||
      response.wrap.key_version !== keyVersion ||
      response.wrap.device_id !== device.deviceId ||
      !isRecord(response.epoch) ||
      response.epoch.key_version !== keyVersion ||
      confirmation.key_version !== keyVersion ||
      confirmation.device_id !== device.deviceId ||
      !["self", "enrollment", "rotation"].includes(confirmation.context)
    )
      fail("key_not_confirmed");
    let keys = generated?.epoch ?? null;
    let cutoff = generated?.cutoff ?? response.key_state.plaintext_cutoff_seq;
    let digest =
      generated?.digest ?? response.key_state.plaintext_prefix_digest;
    let prefix = generated?.prefix ?? null;
    if (keys === null) {
      if (!isRecord(response.wrap)) fail("malformed_response");
      if (!device) await ensureDeviceIdentity(generation, signal);
      try {
        keys = {
          keyVersion,
          ...(await unwrapEpochRecords(crypto, {
            documentId: scope.documentId,
            keyVersion,
            devicePrivateKey: device.devicePrivateKey,
            wrap: response.wrap,
          })),
        };
      } catch {
        fail("key_not_confirmed");
      }
    }
    // Verify the returned confirmation locally before allowing any append. The
    // operation identity is the self wrap plus membership, but the local
    // confirmation check is what proves key possession.
    try {
      validateEpochConfirmation(confirmation);
    } catch {
      fail("key_not_confirmed");
    }
    const valid = await hmacVerify(
      crypto,
      keys.confirmationKey,
      decodeBase64Url(confirmation.mac, 32, "confirmation.mac"),
      encodeEpochConfirmation({
        document_id: confirmation.document_id,
        key_version: confirmation.key_version,
        device_id: confirmation.device_id,
        public_key: confirmation.public_key,
        context: confirmation.context,
        roster_hash: confirmation.roster_hash,
        plaintext_cutoff_seq: confirmation.plaintext_cutoff_seq,
        plaintext_prefix_digest: confirmation.plaintext_prefix_digest,
      }),
    );
    if (!valid) fail("key_not_confirmed");
    if (
      confirmation.roster_hash !== response.key_state.roster_hash ||
      confirmation.plaintext_cutoff_seq !==
        response.key_state.plaintext_cutoff_seq ||
      confirmation.plaintext_prefix_digest !==
        response.key_state.plaintext_prefix_digest
    )
      fail("key_not_confirmed");
    guard(generation, signal);
    const survivingWrap = await store.readWrap(scope, keyVersion);
    const survivingCounter = await store.readCounter(scope, keyVersion);
    guard(generation, signal);
    if (survivingCounter !== null) requireCounterIntegrity(survivingCounter);
    else if (survivingWrap !== null) fail("nonce_counter_lost");
    const storedEpoch = await store.readEpoch(scope);
    guard(generation, signal);
    if (storedEpoch?.compromised === true) fail("nonce_reuse");
    await withIdentityMutation(generation, signal, async () => {
      guard(generation, signal);
      await store.persistEpoch(
        scope,
        {
          keyVersion,
          documentHandle: keys.documentHandle,
          membershipKey: keys.membershipKey,
          confirmationKey: keys.confirmationKey,
          rosterHash: response.key_state.roster_hash,
          cutoff,
          digest,
        },
        { createClaim: survivingWrap === null && survivingCounter === null },
      );
      guard(generation, signal);
      await store.writeWrap(scope, keyVersion, response.wrap);
    });
    guard(generation, signal);
    preparedTransport = syncTransport ?? preparedTransport;
    if (prefix === null) {
      prefix = await stagePrefix({
        cutoff,
        digest,
        signal,
        transport: preparedTransport,
        generation,
      });
      guard(generation, signal);
    }
    guard(generation, signal);
    prepared = {
      keyVersion,
      documentHandle: keys.documentHandle,
      membershipKey: keys.membershipKey,
      confirmationKey: keys.confirmationKey,
      rosterHash: response.key_state.roster_hash,
      cutoff,
      digest,
      prefix,
      prefixMap: prefixMap(prefix),
      keyState: response.key_state,
      stopped: false,
    };
    pending = false;
    return {
      kind: "initialized",
      device_id: device.deviceId,
      key_version: keyVersion,
      plaintext_cutoff_seq: cutoff,
    };
  }

  return {
    async prepare({
      syncTransport = transport,
      signal,
      observedHighWater = 0,
    } = {}) {
      const generation = operationGeneration;
      if (!syncTransport) fail("invalid_sync_transport");
      observedBound = Math.max(observedBound, observedHighWater ?? 0);
      try {
        guard(generation, signal);
        await ensureDeviceIdentity(generation, signal);
        guard(generation, signal);
        // A durable pending request is the only proof of the exact epoch-1
        // operation. Retry it before any GET/device-list shortcut can adopt a
        // state that is equivalent but not the committed operation.
        if ((await store.readPendingInit(scope)) !== null) {
          guard(generation, signal);
          return await initialize({ syncTransport, signal });
        }
        const hasEpoch = (await store.readEpoch(scope)) !== null;
        guard(generation, signal);

        if (!hasEpoch) {
          // A surviving claim means this device is not fresh. Try the
          // authenticated GET and own-wrap recovery before any initialization.
          const survivor = await store.readCounter(scope, 1);
          guard(generation, signal);
          let deviceStateValue = null;
          if (typeof deviceState === "function") {
            deviceStateValue = await deviceState({
              documentId: scope.documentId,
              deviceId: device.deviceId,
            });
            guard(generation, signal);
            await recheck();
            guard(generation, signal);
            if (deviceStateValue === "revoked") fail("device_revoked");
            if (deviceStateValue === "pending")
              return await initializePending({ syncTransport, signal });
          }
          let state;
          try {
            state = await readState(signal, generation);
          } catch (error) {
            guard(generation, signal);
            await recheck();
            guard(generation, signal);
            if (
              error instanceof E2eeSessionError &&
              error.code === "device_session_invalid" &&
              (await refreshOnce(generation, signal))
            ) {
              state = await readState(signal, generation);
            } else if (
              error instanceof E2eeSessionError &&
              error.code === "device_session_invalid" &&
              typeof deviceState !== "function"
            ) {
              // Without the optional device-list probe, a pending first device
              // is still the only caller that can reach this branch. Let the
              // CAS decide between initialization, read-back, and conflict.
              return await initializePending({ syncTransport, signal });
            } else if (
              error instanceof E2eeSessionError &&
              error.code === "device_session_invalid" &&
              typeof deviceState === "function"
            ) {
              const observed = await deviceState({
                documentId: scope.documentId,
                deviceId: device.deviceId,
              });
              guard(generation, signal);
              await recheck();
              guard(generation, signal);
              if (observed === "pending")
                return await initializePending({ syncTransport, signal });
              if (observed === "revoked") fail("device_revoked");
              throw error;
            } else {
              throw error;
            }
          }
          guard(generation, signal);
          if (state.key_state)
            return await adoptState(state, syncTransport, signal, generation);
          // No key state exists. A surviving durable claim cannot be reset by
          // inventing a new epoch; fail closed instead.
          if (survivor !== null) fail("nonce_counter_lost");
          return await initialize({ syncTransport, signal });
        }

        let state;
        try {
          state = await readState(signal, generation);
        } catch (error) {
          guard(generation, signal);
          await recheck();
          guard(generation, signal);
          if (
            error instanceof E2eeSessionError &&
            error.code === "device_session_invalid" &&
            (await refreshOnce(generation, signal))
          ) {
            state = await readState(signal, generation);
          } else {
            throw error;
          }
        }
        guard(generation, signal);
        if (!state.key_state)
          return await initialize({ syncTransport, signal });
        return await adoptState(state, syncTransport, signal, generation);
      } catch (error) {
        // A definitive server rejection invalidates the previous encryption
        // handle; legitimate offline failures leave it usable.
        if (!isRetryablePreparationFailure(error)) {
          // A definitive rejection invalidates every in-flight encryption, not
          // only future calls to the cleared slot.
          operationGeneration += 1;
          prepared = null;
        }
        throw error;
      }
    },

    // Async envelope construction. The counter increments before encryption,
    // and the plaintext cap is enforced locally so an oversized change never
    // becomes an HTTP 413.
    async envelopeFor(change, { changeId, signal } = {}) {
      const generation = operationGeneration;
      guard(generation, signal);
      const current = requirePrepared();
      if (!(change instanceof Uint8Array)) fail("malformed_request");
      if (change.byteLength > E2EE_MAX_PLAINTEXT_BYTES)
        fail("payload_too_large");
      guard(generation, signal);
      await store.takeNonce(scope, current.keyVersion);
      guard(generation, signal);
      const envelope = await encryptSessionChange(crypto, {
        documentHandle: current.documentHandle,
        keyVersion: current.keyVersion,
        documentId: scope.documentId,
        changeId,
        plaintext: change,
      });
      guard(generation, signal);
      return envelope;
    },

    // Decode one pulled page. The observed high-water is already persisted by
    // the coordinator before this call; a failure here never advances the
    // merged cursor or overwrites the planner.
    async decodePage({ changes, signal } = {}) {
      const generation = operationGeneration;
      guard(generation, signal);
      const current = requirePrepared();
      const decoded = [];
      for (const envelope of changes) {
        guard(generation, signal);
        if (envelope?.crypto_algorithm === "AES-256-GCM") {
          let payloadLength;
          try {
            payloadLength = atob(envelope.payload ?? "").length;
          } catch {
            fail("malformed_response");
          }
          if (payloadLength < 17) fail("payload_truncated");
        }
        let stored;
        try {
          stored = validateStoredEnvelope(envelope, scope.documentId);
        } catch {
          fail("malformed_response");
        }
        if (stored.wire.crypto_algorithm === "none") {
          const sequence = stored.server_sequence;
          if (sequence > current.cutoff) fail("plaintext_not_allowed");
          const mapped = current.prefixMap.get(stored.wire.change_id);
          if (mapped !== sequence) fail("plaintext_prefix_mismatch");
          decoded.push({
            change_id: stored.wire.change_id,
            bytes: base64Bytes(stored.wire.payload, "payload"),
          });
          continue;
        }
        const bytes = await decryptSessionEnvelope(crypto, {
          documentHandle: current.documentHandle,
          keyVersion: current.keyVersion,
          envelope: stored.wire,
        });
        guard(generation, signal);
        decoded.push({ change_id: stored.wire.change_id, bytes });
      }
      guard(generation, signal);
      return decoded;
    },

    // Legacy plaintext outbox reconciliation. Entries inside the sealed prefix
    // are dropped only when the merged cursor proves the planner commit; a
    // missing local change is dropped with a count; anything else is re-encoded
    // once under the active epoch. Plaintext bytes are never uploaded.
    async reconcileOutbox({
      entries,
      localChanges,
      mergedCursor,
      signal,
    } = {}) {
      const generation = operationGeneration;
      guard(generation, signal);
      const current = requirePrepared();
      const legacy = entries.filter(
        (entry) => entry.envelope?.crypto_algorithm === "none",
      );
      if (legacy.length === 0)
        return { dropped: [], reencoded: 0, missing: 0, retained: 0 };
      const local = new Map();
      for (const change of localChanges ?? []) {
        const decoded = globalThis.Automerge?.decodeChange(change);
        if (decoded) local.set(decoded.hash, change);
      }
      const dropped = [];
      let reencoded = 0;
      let missing = 0;
      let retained = 0;
      const oversized = [];
      for (const entry of legacy) {
        guard(generation, signal);
        const sequence = current.prefixMap.get(entry.change_id);
        if (sequence !== undefined) {
          if (sequence <= mergedCursor) dropped.push(entry.change_id);
          else retained += 1;
          continue;
        }
        const bytes = local.get(entry.change_id);
        if (bytes === undefined) {
          dropped.push(entry.change_id);
          missing += 1;
          continue;
        }
        let envelope;
        try {
          envelope = await this.envelopeFor(bytes, {
            changeId: entry.change_id,
            signal,
          });
        } catch (error) {
          if (error?.code !== "payload_too_large") throw error;
          // A retained legacy change above the plaintext cap is not an
          // uploadable entry. Keep it local and let the other entries proceed.
          oversized.push(entry.change_id);
          continue;
        }
        guard(generation, signal);
        await entry.replace(envelope);
        guard(generation, signal);
        reencoded += 1;
      }
      return { dropped, reencoded, missing, retained, oversized };
    },

    assertUploadable(entries) {
      for (const entry of entries)
        if (entry.envelope?.crypto_algorithm === "none")
          fail("plaintext_not_allowed");
    },

    // A Worker nonce_reuse or a suspected counter restore stops the epoch. The
    // pending change and planner are preserved; only a rotation can continue.
    async noteAppendResult(result) {
      if (result?.code !== "nonce_reuse") return;
      if (prepared) {
        prepared.stopped = true;
        prepared.stoppedCode = "nonce_reuse";
        operationGeneration += 1;
        await store.markCompromised(scope, prepared.keyVersion);
      }
    },

    status() {
      if (prepared === null)
        return { state: pending ? "pending" : "unprepared" };
      return {
        state: prepared.stopped ? "stopped" : "ready",
        code: prepared.stoppedCode ?? null,
        key_version: prepared.keyVersion,
        plaintext_cutoff_seq: prepared.cutoff,
      };
    },

    keyVersion() {
      return prepared?.keyVersion ?? null;
    },

    plaintextCutoff() {
      return prepared?.cutoff ?? null;
    },

    observedHighWater() {
      return observedBound;
    },

    async durableObservedHighWater() {
      const record = await store.readPrefix(scope);
      return Number.isSafeInteger(record?.observedHighWater)
        ? record.observedHighWater
        : 0;
    },

    clear() {
      operationGeneration += 1;
      prepared = null;
      device = null;
      pending = false;
      observedBound = 0;
    },

    close() {
      this.clear();
      store.close();
    },
  };
}

// Canonical Phase 6 encoders and validators shared by the browser and the
// Worker. This module is deliberately crypto-free: it produces the exact bytes
// that other code hashes, authenticates, or seals with the platform API, and it
// validates wire records before any of them reach a platform call. It contains
// no platform primitive, no key material, and no randomness.
//
// Every canonical record is the UTF-8 encoding of a fixed-order JSON array.
// Arrays are used because JSON object key order is not part of the value, and
// the contract needs one byte string per binding. Every array element is
// validated before encoding. `JSON.stringify` turns an array hole or an
// `undefined` element into `null`, so validation rejects missing, `undefined`,
// and `null` fields explicitly instead of relying on serialization.

export const E2EE_PROTOCOL = "tanikun-e2ee-v1";

// The suite identifier is bound into the wrap AAD. A different suite needs a
// new protocol version, a new fixture, and a new contract decision.
export const E2EE_SUITE = "P-256/HKDF-SHA-256/AES-256-GCM";
export const E2EE_WRAP_ALGORITHM = "AES-256-GCM";

// Purpose labels. Record labels prefix canonical bytes; key labels prefix HKDF
// info. They are distinct so a MAC preimage can never equal key-derivation
// input.
export const E2EE_RECORD = Object.freeze({
  SAS_COMMITMENT: "sas-commitment",
  SAS_REVEAL: "sas-reveal",
  SAS_TRANSCRIPT: "sas-transcript",
  SAS_TRANSCRIPT_BINDING: "sas-transcript-binding",
  GRANT_MANIFEST: "grant-manifest",
  SUCCESSOR_KEY: "successor-key",
  WRAP_AAD: "key-wrap",
  MEMBERSHIP: "membership",
  CONFIRMATION: "epoch-confirmation",
  TRANSITION: "epoch-transition",
  ROSTER: "roster",
  PLAINTEXT_PREFIX: "plaintext-prefix",
  DEVICE_ID: "device-id",
  DEVICE_RECOVERY: "device-recovery",
});

export const E2EE_KEY_INFO = Object.freeze({
  WRAP: "wrap",
  MEMBERSHIP: "membership-key",
  CONFIRMATION: "confirmation-key",
  SAS: "sas-key",
  GRANT: "grant-key",
});

export const E2EE_CONTEXTS = Object.freeze(["self", "enrollment", "rotation"]);
export const SAS_ROLES = Object.freeze(["new", "trusted"]);
export const MEMBERSHIP_ROLES = Object.freeze(["self", "enrolled", "rotation"]);

export const E2EE_LIMITS = Object.freeze({
  // Effective plaintext cap: 262144 decoded payload bytes minus the 16-byte
  // AES-GCM tag. ADR-0013 keeps the decoded payload cap at 256 KiB.
  maxPlaintextBytes: 262128,
  maxPayloadBytes: 262144,
  maxRequestBytes: 4 * 1024 * 1024,
  maxResponseBytes: 8 * 1024 * 1024,
  maxDevices: 10,
  // Only an epoch that a device can still encrypt under consumes a nonce
  // share. A closed epoch is read-only, so its historical wraps are exempt.
  // The active epoch reserves one share per eligible encryptor, and
  // 64 * 2^24 = 2^30 stays inside the NIST SP 800-38D Section 8.3 bound.
  deviceNonceShare: 16777216,
  maxActiveEpochShares: 64,
  nonceBudgetPerKey: 4294967296,
  epochAppendCap: 1073741824,
  epochAppendRotationThreshold: 805306368,
  maxRetainedEpochs: 4096,
  maxEpochPage: 16,
  pairingLifetimeMs: 600000,
  pairingAttempts: 3,
  sasDigits: 6,
});

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HASH = /^[0-9a-f]{64}$/;
const BASE64URL = /^[A-Za-z0-9_-]*$/;
const ASCII = /^[\x20-\x7e]*$/;
const BASE64URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const encoder = new TextEncoder();

export class E2eeError extends Error {
  constructor(code = "malformed_request", field) {
    super(code);
    this.name = "E2eeError";
    this.code = code;
    if (field !== undefined) this.field = field;
  }
}

function fail(field) {
  throw new E2eeError("malformed_request", field);
}

function exactObject(value, keys, field) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(field);
  const actual = Object.keys(value);
  if (actual.length !== keys.length) fail(field);
  for (const key of actual) {
    if (!keys.includes(key)) fail(`${field}.${key}`);
  }
  for (const key of keys) {
    if (!Object.hasOwn(value, key)) fail(`${field}.${key}`);
  }
}

function requireBoolean(value, field) {
  if (typeof value !== "boolean") fail(field);
}

function requireCount(value, field, maximum) {
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) {
    fail(field);
  }
}

function requireEpoch(value, field) {
  if (!Number.isSafeInteger(value) || value < 1) fail(field);
}

function requireUuid(value, field) {
  if (typeof value !== "string" || !UUID.test(value)) fail(field);
}

function requireHash(value, field) {
  if (typeof value !== "string" || !HASH.test(value)) fail(field);
}

function decodeBase64UrlRaw(text) {
  const bytes = [];
  let buffer = 0;
  let bits = 0;
  for (const character of text) {
    const value = BASE64URL_ALPHABET.indexOf(character);
    if (value < 0) fail();
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return Uint8Array.from(bytes);
}

export function encodeBase64Url(bytes) {
  if (!(bytes instanceof Uint8Array)) fail("bytes");
  let text = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index];
    const second = bytes[index + 1];
    const third = bytes[index + 2];
    const triple = (first << 16) | ((second ?? 0) << 8) | (third ?? 0);
    text += BASE64URL_ALPHABET[(triple >> 18) & 63];
    text += BASE64URL_ALPHABET[(triple >> 12) & 63];
    if (second !== undefined) text += BASE64URL_ALPHABET[(triple >> 6) & 63];
    if (third !== undefined) text += BASE64URL_ALPHABET[triple & 63];
  }
  return text;
}

export function decodeBase64Url(value, expectedBytes, field = "base64url") {
  if (typeof value !== "string" || !BASE64URL.test(value)) fail(field);
  const bytes = decodeBase64UrlRaw(value);
  if (expectedBytes !== undefined && bytes.length !== expectedBytes) {
    fail(field);
  }
  if (encodeBase64Url(bytes) !== value) fail(field);
  return bytes;
}

function requireFixedBase64Url(value, bytes, field) {
  return decodeBase64Url(value, bytes, field);
}

function requirePublicKey(value, field) {
  exactObject(value, ["crv", "x", "y"], field);
  if (value.crv !== "P-256") fail(`${field}.crv`);
  requireFixedBase64Url(value.x, 32, `${field}.x`);
  requireFixedBase64Url(value.y, 32, `${field}.y`);
  return ["P-256", value.x, value.y];
}

function publicKeysEqual(left, right) {
  return left[1] === right[1] && left[2] === right[2];
}

// Rejects every value that JSON cannot encode canonically or that the contract
// does not use. Strings are printable ASCII, so Unicode normalization and lone
// surrogates cannot produce two byte strings for one value.
function assertCanonical(value, field, depth = 0) {
  if (depth > 10) fail(field);
  if (value === undefined || value === null) fail(field);
  const type = typeof value;
  if (type === "string") {
    if (!ASCII.test(value)) fail(field);
    return;
  }
  if (type === "number") {
    if (!Number.isSafeInteger(value) || value < 0) fail(field);
    return;
  }
  if (type === "boolean") return;
  if (Array.isArray(value)) {
    for (const item of value) assertCanonical(item, field, depth + 1);
    return;
  }
  fail(field);
}

// Copies validated strings into a fresh array so a caller-supplied array with a
// custom `toJSON` or a mutated prototype cannot serialize a different list from
// the one that was validated.
function canonicalBytes(array, field) {
  assertCanonical(array, field);
  return encoder.encode(JSON.stringify(array));
}

function copyChangeIds(value, field) {
  if (!Array.isArray(value)) fail(field);
  const changeIds = [];
  for (let index = 0; index < value.length; index += 1) {
    const changeId = value[index];
    requireHash(changeId, `${field}.${index}`);
    changeIds.push(changeId);
  }
  return changeIds;
}

export function encodeDeviceIdPreimage(record) {
  exactObject(record, ["public_key"], "device_id");
  const publicKey = requirePublicKey(record.public_key, "device_id.public_key");
  return canonicalBytes(
    [E2EE_PROTOCOL, E2EE_RECORD.DEVICE_ID, publicKey],
    "device_id",
  );
}

export function validateDeviceId(value, field = "device_id") {
  requireFixedBase64Url(value, 32, field);
}

export function validateDeviceCredential(value) {
  requireFixedBase64Url(value, 32, "device_credential");
}

export function validateDeviceChallenge(value) {
  requireFixedBase64Url(value, 32, "device_challenge");
}

export function validateChallengeId(value) {
  requireFixedBase64Url(value, 16, "challenge_id");
}

export function validateEcdsaSignature(value) {
  requireFixedBase64Url(value, 64, "ecdsa_signature");
}

export function validateDeviceRecoveryKey(value) {
  requirePublicKey(value, "device_recovery_key");
}

export function encodeDeviceRecoveryPreimage(record) {
  const field = "device_recovery";
  exactObject(record, ["account_handle", "device_id", "challenge"], field);
  requireFixedBase64Url(record.account_handle, 32, `${field}.account_handle`);
  requireFixedBase64Url(record.device_id, 32, `${field}.device_id`);
  requireFixedBase64Url(record.challenge, 32, `${field}.challenge`);
  return canonicalBytes(
    [
      E2EE_PROTOCOL,
      E2EE_RECORD.DEVICE_RECOVERY,
      record.account_handle,
      record.device_id,
      record.challenge,
    ],
    field,
  );
}

export function encodeSasCommitment(record) {
  const field = "sas_commitment";
  exactObject(
    record,
    ["document_id", "pairing_id", "role", "device_id", "public_key", "nonce"],
    field,
  );
  requireUuid(record.document_id, `${field}.document_id`);
  requireFixedBase64Url(record.pairing_id, 16, `${field}.pairing_id`);
  if (!SAS_ROLES.includes(record.role)) fail(`${field}.role`);
  requireFixedBase64Url(record.device_id, 32, `${field}.device_id`);
  const publicKey = requirePublicKey(record.public_key, `${field}.public_key`);
  requireFixedBase64Url(record.nonce, 32, `${field}.nonce`);
  return canonicalBytes(
    [
      E2EE_PROTOCOL,
      E2EE_RECORD.SAS_COMMITMENT,
      record.document_id,
      record.pairing_id,
      record.role,
      record.device_id,
      publicKey,
      record.nonce,
    ],
    field,
  );
}

export function encodeSasReveal(record) {
  const field = "sas_reveal";
  exactObject(
    record,
    ["document_id", "pairing_id", "role", "device_id", "nonce"],
    field,
  );
  requireUuid(record.document_id, `${field}.document_id`);
  requireFixedBase64Url(record.pairing_id, 16, `${field}.pairing_id`);
  if (!SAS_ROLES.includes(record.role)) fail(`${field}.role`);
  requireFixedBase64Url(record.device_id, 32, `${field}.device_id`);
  requireFixedBase64Url(record.nonce, 32, `${field}.nonce`);
  return canonicalBytes(
    [
      E2EE_PROTOCOL,
      E2EE_RECORD.SAS_REVEAL,
      record.document_id,
      record.pairing_id,
      record.role,
      record.device_id,
      record.nonce,
    ],
    field,
  );
}

function transcriptArray(record, field) {
  exactObject(
    record,
    [
      "document_id",
      "pairing_id",
      "new_device_id",
      "new_public_key",
      "trusted_device_id",
      "trusted_public_key",
      "new_nonce",
      "trusted_nonce",
    ],
    field,
  );
  requireUuid(record.document_id, `${field}.document_id`);
  requireFixedBase64Url(record.pairing_id, 16, `${field}.pairing_id`);
  requireFixedBase64Url(record.new_device_id, 32, `${field}.new_device_id`);
  const newPublicKey = requirePublicKey(
    record.new_public_key,
    `${field}.new_public_key`,
  );
  requireFixedBase64Url(
    record.trusted_device_id,
    32,
    `${field}.trusted_device_id`,
  );
  const trustedPublicKey = requirePublicKey(
    record.trusted_public_key,
    `${field}.trusted_public_key`,
  );
  requireFixedBase64Url(record.new_nonce, 32, `${field}.new_nonce`);
  requireFixedBase64Url(record.trusted_nonce, 32, `${field}.trusted_nonce`);
  if (record.new_device_id === record.trusted_device_id) {
    fail(`${field}.trusted_device_id`);
  }
  if (
    record.new_public_key.x === record.trusted_public_key.x &&
    record.new_public_key.y === record.trusted_public_key.y
  ) {
    fail(`${field}.trusted_public_key`);
  }
  return [
    record.document_id,
    record.pairing_id,
    record.new_device_id,
    newPublicKey,
    record.trusted_device_id,
    trustedPublicKey,
    record.new_nonce,
    record.trusted_nonce,
  ];
}

// Input to the six-digit code. The code hash is never stored or uploaded.
export function encodeSasTranscript(record) {
  return canonicalBytes(
    [
      E2EE_PROTOCOL,
      E2EE_RECORD.SAS_TRANSCRIPT,
      ...transcriptArray(record, "sas_transcript"),
    ],
    "sas_transcript",
  );
}

// Public binding stored in the wrap AAD and grant manifest. It is a separate
// HMAC under the same SAS key, so publishing it never exposes the code hash.
export function encodeSasTranscriptBinding(record) {
  return canonicalBytes(
    [
      E2EE_PROTOCOL,
      E2EE_RECORD.SAS_TRANSCRIPT_BINDING,
      ...transcriptArray(record, "sas_transcript_binding"),
    ],
    "sas_transcript_binding",
  );
}

// Converts the SAS transcript HMAC into the six digit code. The value is the
// 128-bit MAC prefix modulo 10^6, so the bias is below 2^-100 and is not a
// security parameter. This is arithmetic, not hashing.
export function sasCodeFromTranscriptHash(transcriptHash) {
  if (!(transcriptHash instanceof Uint8Array) || transcriptHash.length !== 32) {
    fail("transcript_hash");
  }
  let hex = "";
  for (const byte of transcriptHash.subarray(0, 16)) {
    hex += byte.toString(16).padStart(2, "0");
  }
  const code = BigInt(`0x${hex}`) % 1000000n;
  return code.toString().padStart(E2EE_LIMITS.sasDigits, "0");
}

export function formatSasCode(code) {
  if (typeof code !== "string" || !/^[0-9]{6}$/.test(code)) fail("sas_code");
  return `${code.slice(0, 3)} ${code.slice(3)}`;
}

export function encodeWrapAad(record) {
  const field = "wrap_aad";
  exactObject(
    record,
    [
      "document_id",
      "key_version",
      "context",
      "sender_device_id",
      "sender_public_key",
      "recipient_device_id",
      "recipient_public_key",
      "ephemeral_public_key",
      "pairing_id",
      "sas_transcript_binding",
    ],
    field,
  );
  requireUuid(record.document_id, `${field}.document_id`);
  requireEpoch(record.key_version, `${field}.key_version`);
  if (!E2EE_CONTEXTS.includes(record.context)) fail(`${field}.context`);
  requireFixedBase64Url(
    record.sender_device_id,
    32,
    `${field}.sender_device_id`,
  );
  const senderPublicKey = requirePublicKey(
    record.sender_public_key,
    `${field}.sender_public_key`,
  );
  requireFixedBase64Url(
    record.recipient_device_id,
    32,
    `${field}.recipient_device_id`,
  );
  const recipientPublicKey = requirePublicKey(
    record.recipient_public_key,
    `${field}.recipient_public_key`,
  );
  const ephemeralPublicKey = requirePublicKey(
    record.ephemeral_public_key,
    `${field}.ephemeral_public_key`,
  );
  if (record.context === "enrollment") {
    requireFixedBase64Url(record.pairing_id, 16, `${field}.pairing_id`);
    requireFixedBase64Url(
      record.sas_transcript_binding,
      32,
      `${field}.sas_transcript_binding`,
    );
    if (
      record.sender_device_id === record.recipient_device_id ||
      publicKeysEqual(senderPublicKey, recipientPublicKey)
    ) {
      fail(`${field}.recipient_device_id`);
    }
  } else {
    if (record.pairing_id !== "") fail(`${field}.pairing_id`);
    if (record.sas_transcript_binding !== "") {
      fail(`${field}.sas_transcript_binding`);
    }
    if (
      record.context === "self" &&
      (record.sender_device_id !== record.recipient_device_id ||
        !publicKeysEqual(senderPublicKey, recipientPublicKey))
    ) {
      fail(`${field}.recipient_device_id`);
    }
    if (
      record.context === "rotation" &&
      record.sender_device_id === record.recipient_device_id &&
      !publicKeysEqual(senderPublicKey, recipientPublicKey)
    ) {
      fail(`${field}.recipient_device_id`);
    }
  }
  return canonicalBytes(
    [
      E2EE_PROTOCOL,
      E2EE_RECORD.WRAP_AAD,
      E2EE_SUITE,
      record.document_id,
      record.key_version,
      record.context,
      record.sender_device_id,
      senderPublicKey,
      record.recipient_device_id,
      recipientPublicKey,
      ephemeralPublicKey,
      record.pairing_id,
      record.sas_transcript_binding,
    ],
    field,
  );
}

export function encodeMembershipRecord(record) {
  const field = "membership";
  exactObject(
    record,
    [
      "document_id",
      "key_version",
      "device_id",
      "public_key",
      "role",
      "approver_device_id",
      "pairing_id",
    ],
    field,
  );
  requireUuid(record.document_id, `${field}.document_id`);
  requireEpoch(record.key_version, `${field}.key_version`);
  requireFixedBase64Url(record.device_id, 32, `${field}.device_id`);
  const publicKey = requirePublicKey(record.public_key, `${field}.public_key`);
  if (!MEMBERSHIP_ROLES.includes(record.role)) fail(`${field}.role`);
  if (record.role === "self") {
    if (record.approver_device_id !== "") fail(`${field}.approver_device_id`);
    if (record.pairing_id !== "") fail(`${field}.pairing_id`);
  } else {
    requireFixedBase64Url(
      record.approver_device_id,
      32,
      `${field}.approver_device_id`,
    );
    if (record.role === "enrolled") {
      if (record.approver_device_id === record.device_id) {
        fail(`${field}.approver_device_id`);
      }
      requireFixedBase64Url(record.pairing_id, 16, `${field}.pairing_id`);
    } else if (record.pairing_id !== "") {
      fail(`${field}.pairing_id`);
    }
  }
  return canonicalBytes(
    [
      E2EE_PROTOCOL,
      E2EE_RECORD.MEMBERSHIP,
      record.document_id,
      record.key_version,
      record.device_id,
      publicKey,
      record.role,
      record.approver_device_id,
      record.pairing_id,
    ],
    field,
  );
}

export function validateMembershipRecord(record) {
  const { mac, ...preimage } = record ?? {};
  exactObject(
    preimage,
    [
      "document_id",
      "key_version",
      "device_id",
      "public_key",
      "role",
      "approver_device_id",
      "pairing_id",
    ],
    "membership",
  );
  encodeMembershipRecord(preimage);
  requireFixedBase64Url(mac, 32, "membership.mac");
  return record;
}

export function encodeEpochConfirmation(record) {
  const field = "confirmation";
  exactObject(
    record,
    [
      "document_id",
      "key_version",
      "device_id",
      "public_key",
      "context",
      "roster_hash",
      "plaintext_cutoff_seq",
      "plaintext_prefix_digest",
    ],
    field,
  );
  requireUuid(record.document_id, `${field}.document_id`);
  requireEpoch(record.key_version, `${field}.key_version`);
  requireFixedBase64Url(record.device_id, 32, `${field}.device_id`);
  const publicKey = requirePublicKey(record.public_key, `${field}.public_key`);
  if (!E2EE_CONTEXTS.includes(record.context)) fail(`${field}.context`);
  requireFixedBase64Url(record.roster_hash, 32, `${field}.roster_hash`);
  requireCount(
    record.plaintext_cutoff_seq,
    `${field}.plaintext_cutoff_seq`,
    Number.MAX_SAFE_INTEGER,
  );
  requireFixedBase64Url(
    record.plaintext_prefix_digest,
    32,
    `${field}.plaintext_prefix_digest`,
  );
  return canonicalBytes(
    [
      E2EE_PROTOCOL,
      E2EE_RECORD.CONFIRMATION,
      record.document_id,
      record.key_version,
      record.device_id,
      publicKey,
      record.context,
      record.roster_hash,
      record.plaintext_cutoff_seq,
      record.plaintext_prefix_digest,
    ],
    field,
  );
}

export function validateEpochConfirmation(record) {
  const { mac, ...preimage } = record ?? {};
  exactObject(
    preimage,
    [
      "document_id",
      "key_version",
      "device_id",
      "public_key",
      "context",
      "roster_hash",
      "plaintext_cutoff_seq",
      "plaintext_prefix_digest",
    ],
    "confirmation",
  );
  encodeEpochConfirmation(preimage);
  requireFixedBase64Url(mac, 32, "confirmation.mac");
  return record;
}

export function encodeEpochTransition(record) {
  const field = "transition";
  exactObject(
    record,
    [
      "document_id",
      "from_key_version",
      "to_key_version",
      "rotation_id",
      "roster_hash_from",
      "roster_hash_to",
      "successor_key_commitment",
    ],
    field,
  );
  requireUuid(record.document_id, `${field}.document_id`);
  requireEpoch(record.from_key_version, `${field}.from_key_version`);
  requireEpoch(record.to_key_version, `${field}.to_key_version`);
  if (record.to_key_version !== record.from_key_version + 1) {
    fail(`${field}.to_key_version`);
  }
  requireFixedBase64Url(record.rotation_id, 16, `${field}.rotation_id`);
  requireFixedBase64Url(
    record.roster_hash_from,
    32,
    `${field}.roster_hash_from`,
  );
  requireFixedBase64Url(record.roster_hash_to, 32, `${field}.roster_hash_to`);
  requireFixedBase64Url(
    record.successor_key_commitment,
    32,
    `${field}.successor_key_commitment`,
  );
  return canonicalBytes(
    [
      E2EE_PROTOCOL,
      E2EE_RECORD.TRANSITION,
      record.document_id,
      record.from_key_version,
      record.to_key_version,
      record.rotation_id,
      record.roster_hash_from,
      record.roster_hash_to,
      record.successor_key_commitment,
    ],
    field,
  );
}

export function validateEpochTransition(record) {
  const { mac_from, mac_to, ...preimage } = record ?? {};
  exactObject(
    preimage,
    [
      "document_id",
      "from_key_version",
      "to_key_version",
      "rotation_id",
      "roster_hash_from",
      "roster_hash_to",
      "successor_key_commitment",
    ],
    "transition",
  );
  encodeEpochTransition(preimage);
  requireFixedBase64Url(mac_from, 32, "transition.mac_from");
  requireFixedBase64Url(mac_to, 32, "transition.mac_to");
  return record;
}

// Old-epoch holders authenticate the exact successor DEK under the membership
// key they already trust. A relay that substitutes the successor key cannot
// produce this commitment, and `mac_from` already covers it.
export function encodeSuccessorKeyCommitment(record) {
  const field = "successor_key";
  exactObject(record, ["document_id", "key_version", "dek"], field);
  requireUuid(record.document_id, `${field}.document_id`);
  requireEpoch(record.key_version, `${field}.key_version`);
  requireFixedBase64Url(record.dek, 32, `${field}.dek`);
  return canonicalBytes(
    [
      E2EE_PROTOCOL,
      E2EE_RECORD.SUCCESSOR_KEY,
      record.document_id,
      record.key_version,
      record.dek,
    ],
    field,
  );
}

export function encodeRoster(record) {
  const field = "roster";
  exactObject(record, ["document_id", "key_version", "members"], field);
  requireUuid(record.document_id, `${field}.document_id`);
  requireEpoch(record.key_version, `${field}.key_version`);
  if (!Array.isArray(record.members)) fail(`${field}.members`);
  if (
    record.members.length < 1 ||
    record.members.length > E2EE_LIMITS.maxDevices
  ) {
    fail(`${field}.members`);
  }
  const members = [];
  let previous = null;
  for (const member of record.members) {
    exactObject(member, ["device_id", "public_key", "mac"], `${field}.member`);
    requireFixedBase64Url(member.device_id, 32, `${field}.member.device_id`);
    const publicKey = requirePublicKey(
      member.public_key,
      `${field}.member.public_key`,
    );
    requireFixedBase64Url(member.mac, 32, `${field}.member.mac`);
    if (previous !== null && member.device_id <= previous) {
      fail(`${field}.member.device_id`);
    }
    previous = member.device_id;
    members.push([member.device_id, publicKey, member.mac]);
  }
  return canonicalBytes(
    [
      E2EE_PROTOCOL,
      E2EE_RECORD.ROSTER,
      record.document_id,
      record.key_version,
      members,
    ],
    field,
  );
}

export function encodePlaintextPrefix(record) {
  const field = "plaintext_prefix";
  exactObject(
    record,
    ["document_id", "plaintext_cutoff_seq", "change_ids"],
    field,
  );
  requireUuid(record.document_id, `${field}.document_id`);
  requireCount(
    record.plaintext_cutoff_seq,
    `${field}.plaintext_cutoff_seq`,
    Number.MAX_SAFE_INTEGER,
  );
  if (!Array.isArray(record.change_ids)) fail(`${field}.change_ids`);
  if (record.change_ids.length !== record.plaintext_cutoff_seq) {
    fail(`${field}.change_ids`);
  }
  const changeIds = copyChangeIds(record.change_ids, `${field}.change_ids`);
  return canonicalBytes(
    [
      E2EE_PROTOCOL,
      E2EE_RECORD.PLAINTEXT_PREFIX,
      record.document_id,
      record.plaintext_cutoff_seq,
      changeIds,
    ],
    field,
  );
}

export function wrapHkdfInfo(record) {
  return keyInfo(E2EE_KEY_INFO.WRAP, record);
}

export function membershipHkdfInfo(record) {
  return keyInfo(E2EE_KEY_INFO.MEMBERSHIP, record);
}

export function confirmationHkdfInfo(record) {
  return keyInfo(E2EE_KEY_INFO.CONFIRMATION, record);
}

export function sasHkdfInfo(record) {
  return pairingKeyInfo(E2EE_KEY_INFO.SAS, record, "sas_key_info");
}

export function grantHkdfInfo(record) {
  return pairingKeyInfo(E2EE_KEY_INFO.GRANT, record, "grant_key_info");
}

function pairingKeyInfo(label, record, field) {
  exactObject(record, ["document_id", "pairing_id"], field);
  requireUuid(record.document_id, `${field}.document_id`);
  requireFixedBase64Url(record.pairing_id, 16, `${field}.pairing_id`);
  return canonicalBytes(
    [E2EE_PROTOCOL, label, record.document_id, record.pairing_id],
    field,
  );
}

function keyInfo(label, record) {
  const field = `${label}_info`;
  exactObject(record, ["document_id", "key_version"], field);
  requireUuid(record.document_id, `${field}.document_id`);
  requireEpoch(record.key_version, `${field}.key_version`);
  return canonicalBytes(
    [E2EE_PROTOCOL, label, record.document_id, record.key_version],
    field,
  );
}

export function validateKeyEnvelope(record) {
  const field = "key_envelope";
  exactObject(
    record,
    [
      "document_id",
      "key_version",
      "device_id",
      "wrap_algorithm",
      "suite",
      "context",
      "sender_device_id",
      "sender_public_key",
      "recipient_device_id",
      "recipient_public_key",
      "ephemeral_public_key",
      "hkdf_salt",
      "nonce",
      "wrapped_key",
      "pairing_id",
      "sas_transcript_binding",
    ],
    field,
  );
  requireUuid(record.document_id, `${field}.document_id`);
  requireEpoch(record.key_version, `${field}.key_version`);
  requireFixedBase64Url(record.device_id, 32, `${field}.device_id`);
  if (record.wrap_algorithm !== E2EE_WRAP_ALGORITHM) {
    fail(`${field}.wrap_algorithm`);
  }
  if (record.suite !== E2EE_SUITE) fail(`${field}.suite`);
  if (record.recipient_device_id !== record.device_id) {
    fail(`${field}.recipient_device_id`);
  }
  encodeWrapAad({
    document_id: record.document_id,
    key_version: record.key_version,
    context: record.context,
    sender_device_id: record.sender_device_id,
    sender_public_key: record.sender_public_key,
    recipient_device_id: record.recipient_device_id,
    recipient_public_key: record.recipient_public_key,
    ephemeral_public_key: record.ephemeral_public_key,
    pairing_id: record.pairing_id,
    sas_transcript_binding: record.sas_transcript_binding,
  });
  requireFixedBase64Url(record.hkdf_salt, 32, `${field}.hkdf_salt`);
  requireFixedBase64Url(record.nonce, 12, `${field}.nonce`);
  requireFixedBase64Url(record.wrapped_key, 48, `${field}.wrapped_key`);
  return record;
}

// The complete ordered grant. The trusted device signs it with the SAS-derived
// grant key; the new device verifies that MAC before it trusts any wrap,
// confirmation, or membership in the grant. A relay that swaps a wrap and its
// records together still fails the MAC.
function sameBytes(left, right) {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function membershipParts(record) {
  const { mac, ...preimage } = record;
  return { preimage: encodeMembershipRecord(preimage), mac };
}

function validateBaseMembershipSet(record, field) {
  if (!Array.isArray(record.base_memberships)) {
    fail(`${field}.base_memberships`);
  }
  if (
    record.base_memberships.length < 1 ||
    record.base_memberships.length >= E2EE_LIMITS.maxDevices
  ) {
    fail(`${field}.base_memberships`);
  }
  const base = [];
  const ids = [];
  for (const membership of record.base_memberships) {
    exactObject(
      membership,
      [
        "document_id",
        "key_version",
        "device_id",
        "public_key",
        "role",
        "approver_device_id",
        "pairing_id",
        "mac",
      ],
      `${field}.base_membership`,
    );
    if (
      membership.document_id !== record.document_id ||
      membership.key_version !== record.base_key_version
    ) {
      fail(`${field}.base_membership`);
    }
    validateMembershipRecord(membership);
    const publicKey = requirePublicKey(
      membership.public_key,
      `${field}.base_membership.public_key`,
    );
    if (ids.length > 0 && membership.device_id <= ids.at(-1)) {
      fail(`${field}.base_membership.device_id`);
    }
    ids.push(membership.device_id);
    base.push({
      record: membership,
      publicKey,
      parts: membershipParts(membership),
    });
  }
  return base;
}

export function encodeGrantManifest(record) {
  const field = "grant_manifest";
  exactObject(
    record,
    [
      "document_id",
      "pairing_id",
      "round",
      "base_key_version",
      "base_rotation_id",
      "base_roster_hash",
      "proposed_roster_hash",
      "new_device_id",
      "new_public_key",
      "trusted_device_id",
      "trusted_public_key",
      "sas_transcript_binding",
      "wraps",
      "memberships",
      "confirmations",
      "base_memberships",
      "base_confirmations",
      "base_transition",
    ],
    field,
  );
  requireUuid(record.document_id, `${field}.document_id`);
  requireFixedBase64Url(record.pairing_id, 16, `${field}.pairing_id`);
  requireCount(record.round, `${field}.round`, 3);
  if (record.round < 1) fail(`${field}.round`);
  requireEpoch(record.base_key_version, `${field}.base_key_version`);
  if (record.base_key_version === 1) {
    if (record.base_rotation_id !== "") fail(`${field}.base_rotation_id`);
  } else {
    requireFixedBase64Url(
      record.base_rotation_id,
      16,
      `${field}.base_rotation_id`,
    );
  }
  requireFixedBase64Url(
    record.base_roster_hash,
    32,
    `${field}.base_roster_hash`,
  );
  requireFixedBase64Url(
    record.proposed_roster_hash,
    32,
    `${field}.proposed_roster_hash`,
  );
  requireFixedBase64Url(record.new_device_id, 32, `${field}.new_device_id`);
  const newPublicKey = requirePublicKey(
    record.new_public_key,
    `${field}.new_public_key`,
  );
  requireFixedBase64Url(
    record.trusted_device_id,
    32,
    `${field}.trusted_device_id`,
  );
  const trustedPublicKey = requirePublicKey(
    record.trusted_public_key,
    `${field}.trusted_public_key`,
  );
  if (
    record.new_device_id === record.trusted_device_id ||
    publicKeysEqual(newPublicKey, trustedPublicKey)
  ) {
    fail(`${field}.trusted_device_id`);
  }
  requireFixedBase64Url(
    record.sas_transcript_binding,
    32,
    `${field}.sas_transcript_binding`,
  );

  // The manifest is the complete retained-epoch set, so its epoch count is
  // bounded before any array walk. A 4097th epoch is never a valid grant.
  if (record.base_key_version > E2EE_LIMITS.maxRetainedEpochs) {
    fail(`${field}.base_key_version`);
  }

  const base = validateBaseMembershipSet(record, field);
  const baseIds = new Set(base.map((member) => member.record.device_id));
  if (!baseIds.has(record.trusted_device_id)) {
    fail(`${field}.trusted_device_id`);
  }
  const baseByDevice = new Map(
    base.map((member) => [member.record.device_id, member]),
  );
  const trustedBase = baseByDevice.get(record.trusted_device_id);
  if (
    trustedBase.publicKey[1] !== trustedPublicKey[1] ||
    trustedBase.publicKey[2] !== trustedPublicKey[2]
  ) {
    fail(`${field}.trusted_public_key`);
  }

  // Base confirmations are pinned with the base state. They are the mutable
  // active-epoch rows that a later grant can reissue, so the approved new
  // device never reads them live.
  if (!Array.isArray(record.base_confirmations)) {
    fail(`${field}.base_confirmations`);
  }
  if (record.base_confirmations.length !== base.length) {
    fail(`${field}.base_confirmations`);
  }
  const baseConfirmations = [];
  const baseConfirmationIds = [];
  for (const confirmation of record.base_confirmations) {
    exactObject(
      confirmation,
      [
        "document_id",
        "key_version",
        "device_id",
        "public_key",
        "context",
        "roster_hash",
        "plaintext_cutoff_seq",
        "plaintext_prefix_digest",
        "mac",
      ],
      `${field}.base_confirmation`,
    );
    if (
      confirmation.document_id !== record.document_id ||
      confirmation.key_version !== record.base_key_version ||
      confirmation.roster_hash !== record.base_roster_hash ||
      confirmation.plaintext_cutoff_seq !==
        record.base_confirmations[0].plaintext_cutoff_seq ||
      confirmation.plaintext_prefix_digest !==
        record.base_confirmations[0].plaintext_prefix_digest
    ) {
      fail(`${field}.base_confirmation`);
    }
    validateEpochConfirmation(confirmation);
    const publicKey = requirePublicKey(
      confirmation.public_key,
      `${field}.base_confirmation.public_key`,
    );
    const member = baseByDevice.get(confirmation.device_id);
    if (
      !member ||
      member.publicKey[1] !== publicKey[1] ||
      member.publicKey[2] !== publicKey[2]
    ) {
      fail(`${field}.base_confirmation.public_key`);
    }
    if (
      baseConfirmationIds.length > 0 &&
      confirmation.device_id <= baseConfirmationIds.at(-1)
    ) {
      fail(`${field}.base_confirmation.device_id`);
    }
    baseConfirmationIds.push(confirmation.device_id);
    baseConfirmations.push([
      confirmation.document_id,
      confirmation.key_version,
      confirmation.device_id,
      publicKey,
      confirmation.context,
      confirmation.roster_hash,
      confirmation.plaintext_cutoff_seq,
      confirmation.plaintext_prefix_digest,
      confirmation.mac,
    ]);
  }
  if (baseConfirmationIds.join() !== [...baseIds].join()) {
    fail(`${field}.base_confirmations`);
  }
  const baseCutoff = record.base_confirmations[0].plaintext_cutoff_seq;
  const baseDigest = record.base_confirmations[0].plaintext_prefix_digest;

  let baseTransition;
  if (record.base_key_version === 1) {
    if (
      !Array.isArray(record.base_transition) ||
      record.base_transition.length !== 0
    ) {
      fail(`${field}.base_transition`);
    }
    baseTransition = [];
  } else {
    exactObject(
      record.base_transition,
      [
        "document_id",
        "from_key_version",
        "to_key_version",
        "rotation_id",
        "roster_hash_from",
        "roster_hash_to",
        "successor_key_commitment",
        "mac_from",
        "mac_to",
      ],
      `${field}.base_transition`,
    );
    if (
      record.base_transition.document_id !== record.document_id ||
      record.base_transition.from_key_version !== record.base_key_version - 1 ||
      record.base_transition.to_key_version !== record.base_key_version ||
      record.base_transition.rotation_id !== record.base_rotation_id
    ) {
      fail(`${field}.base_transition`);
    }
    validateEpochTransition(record.base_transition);
    baseTransition = [
      record.base_transition.document_id,
      record.base_transition.from_key_version,
      record.base_transition.to_key_version,
      record.base_transition.rotation_id,
      record.base_transition.roster_hash_from,
      record.base_transition.roster_hash_to,
      record.base_transition.successor_key_commitment,
      record.base_transition.mac_from,
      record.base_transition.mac_to,
    ];
  }

  // Each entry carries the fields that differ per epoch. The sender, recipient,
  // enrollment context, pairing identifier, and transcript binding are fixed by
  // the header and rebuilt into the wrap AAD by every verifier.
  if (!Array.isArray(record.wraps)) fail(`${field}.wraps`);
  if (record.wraps.length !== record.base_key_version) {
    fail(`${field}.wraps`);
  }
  const wraps = [];
  for (let index = 0; index < record.wraps.length; index += 1) {
    const wrap = record.wraps[index];
    exactObject(
      wrap,
      [
        "key_version",
        "ephemeral_public_key",
        "hkdf_salt",
        "nonce",
        "wrapped_key",
      ],
      `${field}.wrap`,
    );
    if (wrap.key_version !== index + 1) fail(`${field}.wrap.key_version`);
    const ephemeralPublicKey = requirePublicKey(
      wrap.ephemeral_public_key,
      `${field}.wrap.ephemeral_public_key`,
    );
    requireFixedBase64Url(wrap.hkdf_salt, 32, `${field}.wrap.hkdf_salt`);
    requireFixedBase64Url(wrap.nonce, 12, `${field}.wrap.nonce`);
    requireFixedBase64Url(wrap.wrapped_key, 48, `${field}.wrap.wrapped_key`);
    wraps.push([
      wrap.key_version,
      ephemeralPublicKey,
      wrap.hkdf_salt,
      wrap.nonce,
      wrap.wrapped_key,
    ]);
  }

  // The proposed set is the pinned base set plus exactly one new enrolled
  // member. Every base record must be byte-equal, including its old pairing id.
  if (!Array.isArray(record.memberships)) fail(`${field}.memberships`);
  if (record.memberships.length !== base.length + 1) {
    fail(`${field}.memberships`);
  }
  const memberships = [];
  const membershipIds = [];
  let added = 0;
  for (const membership of record.memberships) {
    exactObject(
      membership,
      [
        "document_id",
        "key_version",
        "device_id",
        "public_key",
        "role",
        "approver_device_id",
        "pairing_id",
        "mac",
      ],
      `${field}.membership`,
    );
    if (
      membership.document_id !== record.document_id ||
      membership.key_version !== record.base_key_version
    ) {
      fail(`${field}.membership`);
    }
    validateMembershipRecord(membership);
    const membershipPublicKey = requirePublicKey(
      membership.public_key,
      `${field}.membership.public_key`,
    );
    if (
      membershipIds.length > 0 &&
      membership.device_id <= membershipIds.at(-1)
    ) {
      fail(`${field}.membership.device_id`);
    }
    membershipIds.push(membership.device_id);
    if (membership.device_id === record.new_device_id) {
      if (
        membership.role !== "enrolled" ||
        membership.approver_device_id !== record.trusted_device_id ||
        membership.pairing_id !== record.pairing_id ||
        membershipPublicKey[1] !== newPublicKey[1] ||
        membershipPublicKey[2] !== newPublicKey[2]
      ) {
        fail(`${field}.membership`);
      }
      added += 1;
    } else {
      const baseMember = baseByDevice.get(membership.device_id);
      if (!baseMember) fail(`${field}.membership.device_id`);
      const parts = membershipParts(membership);
      if (
        !sameBytes(parts.preimage, baseMember.parts.preimage) ||
        parts.mac !== baseMember.parts.mac
      ) {
        fail(`${field}.membership`);
      }
    }
    memberships.push([
      membership.document_id,
      membership.key_version,
      membership.device_id,
      membershipPublicKey,
      membership.role,
      membership.approver_device_id,
      membership.pairing_id,
      membership.mac,
    ]);
  }
  if (added !== 1) fail(`${field}.membership.new_device_id`);
  if (membershipIds.length > E2EE_LIMITS.maxDevices) {
    fail(`${field}.memberships`);
  }

  if (!Array.isArray(record.confirmations)) fail(`${field}.confirmations`);
  if (record.confirmations.length !== record.memberships.length) {
    fail(`${field}.confirmations`);
  }
  const confirmations = [];
  const confirmationIds = [];
  const membershipKeys = new Map(
    record.memberships.map((membership) => [
      membership.device_id,
      membership.public_key,
    ]),
  );
  for (const confirmation of record.confirmations) {
    exactObject(
      confirmation,
      [
        "document_id",
        "key_version",
        "device_id",
        "public_key",
        "context",
        "roster_hash",
        "plaintext_cutoff_seq",
        "plaintext_prefix_digest",
        "mac",
      ],
      `${field}.confirmation`,
    );
    if (
      confirmation.document_id !== record.document_id ||
      confirmation.key_version !== record.base_key_version ||
      confirmation.roster_hash !== record.proposed_roster_hash ||
      confirmation.context !== "enrollment" ||
      confirmation.plaintext_cutoff_seq !== baseCutoff ||
      confirmation.plaintext_prefix_digest !== baseDigest
    ) {
      fail(`${field}.confirmation`);
    }
    validateEpochConfirmation(confirmation);
    const confirmationPublicKey = requirePublicKey(
      confirmation.public_key,
      `${field}.confirmation.public_key`,
    );
    const membershipKey = membershipKeys.get(confirmation.device_id);
    if (
      !membershipKey ||
      membershipKey.x !== confirmation.public_key.x ||
      membershipKey.y !== confirmation.public_key.y
    ) {
      fail(`${field}.confirmation.public_key`);
    }
    if (
      confirmationIds.length > 0 &&
      confirmation.device_id <= confirmationIds.at(-1)
    ) {
      fail(`${field}.confirmation.device_id`);
    }
    confirmationIds.push(confirmation.device_id);
    confirmations.push([
      confirmation.document_id,
      confirmation.key_version,
      confirmation.device_id,
      confirmationPublicKey,
      confirmation.context,
      confirmation.roster_hash,
      confirmation.plaintext_cutoff_seq,
      confirmation.plaintext_prefix_digest,
      confirmation.mac,
    ]);
  }
  if (membershipIds.join() !== confirmationIds.join()) {
    fail(`${field}.confirmations`);
  }

  return canonicalBytes(
    [
      E2EE_PROTOCOL,
      E2EE_RECORD.GRANT_MANIFEST,
      record.document_id,
      record.pairing_id,
      record.round,
      record.base_key_version,
      record.base_rotation_id,
      record.base_roster_hash,
      record.proposed_roster_hash,
      record.new_device_id,
      newPublicKey,
      record.trusted_device_id,
      trustedPublicKey,
      record.sas_transcript_binding,
      wraps,
      memberships,
      confirmations,
      base.map((member) => [
        member.record.document_id,
        member.record.key_version,
        member.record.device_id,
        member.publicKey,
        member.record.role,
        member.record.approver_device_id,
        member.record.pairing_id,
        member.record.mac,
      ]),
      baseConfirmations,
      baseTransition,
    ],
    field,
  );
}

export function validateGrantManifest(record) {
  encodeGrantManifest(record);
  return record;
}

// The inverse of `encodeGrantManifest` for the canonical grant bytes a trusted
// device uploaded and the Worker stored. It is deliberately strict: the parsed
// array is rebuilt into the record shape and must re-encode byte-for-byte, so a
// caller can never accept a non-canonical or field-dropping variant. This
// decoder contains no crypto and no randomness; it exists because the frozen
// snapshot stores the canonical bytes, not a second mutable JSON copy.
export function decodeGrantManifest(bytes) {
  if (!(bytes instanceof Uint8Array)) fail("grant_manifest.bytes");
  let array;
  try {
    array = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    fail("grant_manifest.bytes");
  }
  if (!Array.isArray(array) || array.length !== 20)
    fail("grant_manifest.bytes");
  const [
    protocol,
    label,
    documentId,
    pairingId,
    round,
    baseKeyVersion,
    baseRotationId,
    baseRosterHash,
    proposedRosterHash,
    newDeviceId,
    newPublicKey,
    trustedDeviceId,
    trustedPublicKey,
    sasTranscriptBinding,
    wraps,
    memberships,
    confirmations,
    baseMemberships,
    baseConfirmations,
    baseTransition,
  ] = array;
  if (protocol !== E2EE_PROTOCOL || label !== E2EE_RECORD.GRANT_MANIFEST)
    fail("grant_manifest.bytes");
  // The retained-epoch cap and the one-wrap-per-epoch rule are checked before
  // any wrap tuple is walked, matching the encoder's order.
  if (
    !Number.isSafeInteger(baseKeyVersion) ||
    baseKeyVersion < 1 ||
    baseKeyVersion > E2EE_LIMITS.maxRetainedEpochs ||
    !Array.isArray(wraps) ||
    wraps.length !== baseKeyVersion
  )
    fail("grant_manifest.bytes");
  if (!Array.isArray(newPublicKey) || newPublicKey.length !== 3)
    fail("grant_manifest.bytes");
  if (!Array.isArray(trustedPublicKey) || trustedPublicKey.length !== 3)
    fail("grant_manifest.bytes");
  const publicKey = (value) => {
    if (
      !Array.isArray(value) ||
      value.length !== 3 ||
      value[0] !== "P-256" ||
      typeof value[1] !== "string" ||
      typeof value[2] !== "string"
    )
      fail("grant_manifest.bytes");
    return { crv: value[0], x: value[1], y: value[2] };
  };
  const membership = (value) => {
    if (!Array.isArray(value) || value.length !== 8)
      fail("grant_manifest.bytes");
    return {
      document_id: value[0],
      key_version: value[1],
      device_id: value[2],
      public_key: publicKey(value[3]),
      role: value[4],
      approver_device_id: value[5],
      pairing_id: value[6],
      mac: value[7],
    };
  };
  const confirmation = (value) => {
    if (!Array.isArray(value) || value.length !== 9)
      fail("grant_manifest.bytes");
    return {
      document_id: value[0],
      key_version: value[1],
      device_id: value[2],
      public_key: publicKey(value[3]),
      context: value[4],
      roster_hash: value[5],
      plaintext_cutoff_seq: value[6],
      plaintext_prefix_digest: value[7],
      mac: value[8],
    };
  };
  if (!Array.isArray(wraps)) fail("grant_manifest.bytes");
  const wrapRecords = wraps.map((value) => {
    if (!Array.isArray(value) || value.length !== 5)
      fail("grant_manifest.bytes");
    return {
      key_version: value[0],
      ephemeral_public_key: publicKey(value[1]),
      hkdf_salt: value[2],
      nonce: value[3],
      wrapped_key: value[4],
    };
  });
  if (!Array.isArray(memberships) || !Array.isArray(confirmations))
    fail("grant_manifest.bytes");
  if (!Array.isArray(baseMemberships) || !Array.isArray(baseConfirmations))
    fail("grant_manifest.bytes");
  let transition = [];
  if (!Array.isArray(baseTransition)) fail("grant_manifest.bytes");
  if (baseTransition.length !== 0) {
    if (baseTransition.length !== 9) fail("grant_manifest.bytes");
    transition = {
      document_id: baseTransition[0],
      from_key_version: baseTransition[1],
      to_key_version: baseTransition[2],
      rotation_id: baseTransition[3],
      roster_hash_from: baseTransition[4],
      roster_hash_to: baseTransition[5],
      successor_key_commitment: baseTransition[6],
      mac_from: baseTransition[7],
      mac_to: baseTransition[8],
    };
  }
  const record = {
    document_id: documentId,
    pairing_id: pairingId,
    round,
    base_key_version: baseKeyVersion,
    base_rotation_id: baseRotationId,
    base_roster_hash: baseRosterHash,
    proposed_roster_hash: proposedRosterHash,
    new_device_id: newDeviceId,
    new_public_key: publicKey(newPublicKey),
    trusted_device_id: trustedDeviceId,
    trusted_public_key: publicKey(trustedPublicKey),
    sas_transcript_binding: sasTranscriptBinding,
    wraps: wrapRecords,
    memberships: memberships.map(membership),
    confirmations: confirmations.map(confirmation),
    base_memberships: baseMemberships.map(membership),
    base_confirmations: baseConfirmations.map(confirmation),
    base_transition: transition,
  };
  const encoded = encodeGrantManifest(record);
  if (!sameBytes(encoded, bytes)) fail("grant_manifest.bytes");
  return record;
}

// Wire wrapper for the approved grant. The MAC is checked by the new device
// under its grant key; the Worker checks only its canonical shape.
export function validateGrant(record) {
  exactObject(record, ["manifest", "mac"], "grant");
  encodeGrantManifest(record.manifest);
  requireFixedBase64Url(record.mac, 32, "grant.mac");
  return record;
}

export function validateKeyState(record) {
  const field = "key_state";
  exactObject(
    record,
    [
      "document_id",
      "active_key_version",
      "roster_hash",
      "plaintext_cutoff_seq",
      "plaintext_prefix_digest",
      "write_paused",
      "pending_cutover",
      "rotation_id",
      "updated_at",
    ],
    field,
  );
  requireUuid(record.document_id, `${field}.document_id`);
  requireEpoch(record.active_key_version, `${field}.active_key_version`);
  requireFixedBase64Url(record.roster_hash, 32, `${field}.roster_hash`);
  requireCount(
    record.plaintext_cutoff_seq,
    `${field}.plaintext_cutoff_seq`,
    Number.MAX_SAFE_INTEGER,
  );
  requireFixedBase64Url(
    record.plaintext_prefix_digest,
    32,
    `${field}.plaintext_prefix_digest`,
  );
  requireBoolean(record.write_paused, `${field}.write_paused`);
  requireBoolean(record.pending_cutover, `${field}.pending_cutover`);
  // Phase 6 has exactly one pause cause: a revocation committed without its
  // cutover. The flags are therefore written and cleared together.
  if (record.pending_cutover !== record.write_paused) {
    fail(`${field}.write_paused`);
  }
  if (record.active_key_version === 1) {
    if (record.rotation_id !== "") fail(`${field}.rotation_id`);
  } else {
    requireFixedBase64Url(record.rotation_id, 16, `${field}.rotation_id`);
  }
  requireCount(
    record.updated_at,
    `${field}.updated_at`,
    Number.MAX_SAFE_INTEGER,
  );
  return record;
}

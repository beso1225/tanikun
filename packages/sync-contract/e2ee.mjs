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
  WRAP_AAD: "key-wrap",
  MEMBERSHIP: "membership",
  CONFIRMATION: "epoch-confirmation",
  TRANSITION: "epoch-transition",
  ROSTER: "roster",
  PLAINTEXT_PREFIX: "plaintext-prefix",
  DEVICE_ID: "device-id",
});

export const E2EE_KEY_INFO = Object.freeze({
  WRAP: "wrap",
  MEMBERSHIP: "membership-key",
  CONFIRMATION: "confirmation-key",
  SAS: "sas-key",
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
  // Every wrap to a device for an epoch consumes one nonce share. The product
  // of the share size and the share count stays at or below the NIST SP
  // 800-38D Section 8.3 aggregate bound for one key: 64 * 2^24 = 2^30.
  deviceNonceShare: 16777216,
  maxEpochShares: 64,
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

// Rejects every value that JSON cannot encode canonically or that the contract
// does not use. Strings are printable ASCII, so Unicode normalization and lone
// surrogates cannot produce two byte strings for one value.
function assertCanonical(value, field, depth = 0) {
  if (depth > 8) fail(field);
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

function canonicalBytes(array, field) {
  assertCanonical(array, field);
  return encoder.encode(JSON.stringify(array));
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

export function encodeSasTranscript(record) {
  const field = "sas_transcript";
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
  return canonicalBytes(
    [
      E2EE_PROTOCOL,
      E2EE_RECORD.SAS_TRANSCRIPT,
      record.document_id,
      record.pairing_id,
      record.new_device_id,
      newPublicKey,
      record.trusted_device_id,
      trustedPublicKey,
      record.new_nonce,
      record.trusted_nonce,
    ],
    field,
  );
}

// Converts the SAS transcript MAC into the six digit code. The MAC is
// HMAC-SHA-256 under the static-static ECDH SAS key over the canonical
// transcript, so the relay cannot recompute it. The value is the 128-bit MAC
// prefix modulo 10^6, so the bias is below 2^-100 and is not a security
// parameter. This is arithmetic, not hashing.
export function sasCodeFromDigest(digest) {
  if (!(digest instanceof Uint8Array) || digest.length !== 32) {
    fail("sas_digest");
  }
  let hex = "";
  for (const byte of digest.subarray(0, 16)) {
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
      "sas_transcript_hash",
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
      record.sas_transcript_hash,
      32,
      `${field}.sas_transcript_hash`,
    );
    if (record.sender_device_id === record.recipient_device_id) {
      fail(`${field}.recipient_device_id`);
    }
  } else {
    if (record.pairing_id !== "") fail(`${field}.pairing_id`);
    if (record.sas_transcript_hash !== "") {
      fail(`${field}.sas_transcript_hash`);
    }
    if (
      record.context === "self" &&
      (record.sender_device_id !== record.recipient_device_id ||
        senderPublicKey[1] !== recipientPublicKey[1] ||
        senderPublicKey[2] !== recipientPublicKey[2])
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
      record.sas_transcript_hash,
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
    ],
    "transition",
  );
  encodeEpochTransition(preimage);
  requireFixedBase64Url(mac_from, 32, "transition.mac_from");
  requireFixedBase64Url(mac_to, 32, "transition.mac_to");
  return record;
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
  for (const changeId of record.change_ids) {
    requireHash(changeId, `${field}.change_ids`);
  }
  return canonicalBytes(
    [
      E2EE_PROTOCOL,
      E2EE_RECORD.PLAINTEXT_PREFIX,
      record.document_id,
      record.plaintext_cutoff_seq,
      record.change_ids,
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
  const field = "sas_key_info";
  exactObject(record, ["document_id", "pairing_id"], field);
  requireUuid(record.document_id, `${field}.document_id`);
  requireFixedBase64Url(record.pairing_id, 16, `${field}.pairing_id`);
  return canonicalBytes(
    [E2EE_PROTOCOL, E2EE_KEY_INFO.SAS, record.document_id, record.pairing_id],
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
      "sas_transcript_hash",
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
    sas_transcript_hash: record.sas_transcript_hash,
  });
  requireFixedBase64Url(record.hkdf_salt, 32, `${field}.hkdf_salt`);
  requireFixedBase64Url(record.nonce, 12, `${field}.nonce`);
  requireFixedBase64Url(record.wrapped_key, 48, `${field}.wrapped_key`);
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
  if (record.pending_cutover && !record.write_paused) {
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

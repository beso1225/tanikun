/*
 * Phase 6 crypto spike composition.
 *
 * This module is spike evidence, not product encryption. It composes standard
 * Web Crypto operations only: AES-256-GCM, ECDH P-256 key agreement, and
 * HKDF-SHA-256. It adds no primitive, KDF, wire format, or server-side path.
 *
 * The wire shape and AAD come from ADR-0013 and the shared sync contract.
 * Key envelopes, device keys, epochs, and pairing identifiers are proposed for
 * #204 and are not part of the `/api/v1` envelope.
 */

import {
  SYNC_LIMITS,
  bytesToBase64,
  validateEnvelope,
} from "../../packages/sync-contract/contract.mjs";

const encoder = new TextEncoder();

export const CRYPTO_SPIKE = Object.freeze({
  envelopeVersion: 1,
  apiVersion: 1,
  aead: "AES-256-GCM",
  aeadKeyBits: 256,
  nonceBytes: 12,
  tagBytes: 16,
  // Decoded payload cap from `SYNC_LIMITS.maxPayloadBytes`; the payload is
  // ciphertext plus the 16-byte tag, so the plaintext budget is 16 bytes less.
  payloadBytes: SYNC_LIMITS.maxPayloadBytes,
  plaintextBytes: SYNC_LIMITS.maxPayloadBytes - 16,
  requestBytes: SYNC_LIMITS.maxRequestBytes,
  responseBytes: SYNC_LIMITS.maxResponseBytes,
  keyAgreement: "ECDH",
  curve: "P-256",
  kdf: "HKDF",
  kdfHash: "SHA-256",
  wrapSaltBytes: 32,
  wrapIvBytes: 12,
  wrapInfo: "tanikun-v1:device-key-wrap",
  wrapAadLabel: "tanikun-key-envelope-v1",
  // Envelope v1 has no epoch field beyond `key_version`. The spike treats
  // versions above this as an unknown or future epoch.
  supportedKeyVersions: Object.freeze([1]),
});

export class CryptoSpikeError extends Error {
  constructor(code) {
    super(code);
    this.name = "CryptoSpikeError";
    this.code = code;
  }
}

// ADR-0013 authenticates the UTF-8 bytes of this exact JSON array. The array,
// not the wire object, is the AAD input to `crypto.subtle`.
export function changeAad(documentId, changeId, keyVersion) {
  return encoder.encode(
    JSON.stringify([
      CRYPTO_SPIKE.apiVersion,
      documentId,
      changeId,
      CRYPTO_SPIKE.envelopeVersion,
      keyVersion,
    ]),
  );
}

// Spike-only key-envelope AAD. #204 owns the record that carries it. Each field
// is public metadata; the point is that a wrapped DEK cannot be moved to
// another document, epoch, sender, recipient, pairing, or SAS transcript.
export function wrapAad({
  documentId,
  keyVersion,
  senderPublicJwk,
  recipientPublicJwk,
  pairingId,
  sasTranscriptHash,
}) {
  return encoder.encode(
    JSON.stringify([
      CRYPTO_SPIKE.wrapAadLabel,
      documentId,
      keyVersion,
      [senderPublicJwk.crv, senderPublicJwk.x, senderPublicJwk.y],
      [recipientPublicJwk.crv, recipientPublicJwk.x, recipientPublicJwk.y],
      pairingId,
      sasTranscriptHash,
    ]),
  );
}

export function base64Bytes(value) {
  if (typeof value !== "string") throw new CryptoSpikeError("malformed");
  try {
    return Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
  } catch {
    throw new CryptoSpikeError("malformed");
  }
}

function requireBytes(value, { exact, min, max } = {}) {
  if (!(value instanceof Uint8Array)) {
    throw new CryptoSpikeError("malformed");
  }
  if (exact !== undefined && value.length !== exact) {
    throw new CryptoSpikeError("malformed");
  }
  if (min !== undefined && value.length < min) {
    throw new CryptoSpikeError("payload_truncated");
  }
  if (max !== undefined && value.length > max) {
    throw new CryptoSpikeError("payload_too_large");
  }
}

export function buildEnvelope({
  documentId,
  changeId,
  keyVersion,
  nonce,
  payload,
}) {
  requireBytes(nonce, { exact: CRYPTO_SPIKE.nonceBytes });
  requireBytes(payload, { min: CRYPTO_SPIKE.tagBytes + 1 });
  return {
    document_id: documentId,
    change_id: changeId,
    envelope_version: CRYPTO_SPIKE.envelopeVersion,
    payload_encoding: "base64",
    crypto_algorithm: CRYPTO_SPIKE.aead,
    key_version: keyVersion,
    nonce: bytesToBase64(nonce),
    aad: {
      api_version: CRYPTO_SPIKE.apiVersion,
      document_id: documentId,
      change_id: changeId,
      envelope_version: CRYPTO_SPIKE.envelopeVersion,
      key_version: keyVersion,
    },
    payload: bytesToBase64(payload),
  };
}

// Structural validation is the shared contract's job. The spike adds only the
// epoch policy that envelope v1 cannot express.
export function validateSpikeEnvelope(wire, documentId) {
  const validated = validateEnvelope(wire, documentId);
  if (!CRYPTO_SPIKE.supportedKeyVersions.includes(wire.key_version)) {
    throw new CryptoSpikeError("unsupported_key_version");
  }
  return validated;
}

export async function createDocumentKey() {
  return crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
}

export async function importDocumentKey(rawBytes) {
  requireBytes(rawBytes);
  return crypto.subtle.importKey("raw", rawBytes, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

export async function encryptChange({
  key,
  documentId,
  changeId,
  keyVersion,
  plaintext,
}) {
  requireBytes(plaintext, { max: CRYPTO_SPIKE.plaintextBytes });
  const nonce = crypto.getRandomValues(new Uint8Array(CRYPTO_SPIKE.nonceBytes));
  const additionalData = changeAad(documentId, changeId, keyVersion);
  const payload = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce, additionalData, tagLength: 128 },
      key,
      plaintext,
    ),
  );
  return {
    envelope: buildEnvelope({
      documentId,
      changeId,
      keyVersion,
      nonce,
      payload,
    }),
    nonce,
    payload,
    additionalData,
  };
}

// Web Crypto throws `OperationError` for a wrong key, modified ciphertext,
// wrong AAD, or mismatched tag. Collapsing every case to one code keeps the
// failure surface from distinguishing them, and no decrypted bytes escape.
export async function decryptChange({ key, nonce, payload, additionalData }) {
  requireBytes(nonce, { exact: CRYPTO_SPIKE.nonceBytes });
  requireBytes(payload, { min: CRYPTO_SPIKE.tagBytes + 1 });
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: nonce, additionalData, tagLength: 128 },
      key,
      payload,
    );
    return new Uint8Array(plaintext);
  } catch {
    throw new CryptoSpikeError("decrypt_failed");
  }
}

export async function generateDeviceKeyPair() {
  // `extractable: false` makes the private key non-extractable; the public key
  // remains exportable so it can be published for wrapping.
  return crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveKey"],
  );
}

export async function generateEphemeralKeyPair() {
  return crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveKey"],
  );
}

export function wrapInfo() {
  return encoder.encode(CRYPTO_SPIKE.wrapInfo);
}

// Two-step Web Crypto composition: ECDH derives an HKDF key, then HKDF derives
// the AES-256-GCM wrap key. `info` separates this use from any other use of the
// same shared secret, and the random salt makes two wraps independent.
export async function deriveWrapKey({ privateKey, publicKey, salt, info }) {
  requireBytes(salt, { exact: CRYPTO_SPIKE.wrapSaltBytes });
  const hkdfKey = await crypto.subtle.deriveKey(
    { name: "ECDH", public: publicKey },
    privateKey,
    { name: "HKDF", hash: CRYPTO_SPIKE.kdfHash, salt, info },
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: CRYPTO_SPIKE.kdfHash, salt, info },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["wrapKey", "unwrapKey"],
  );
}

// The two-handle shape. `crypto.subtle.wrapKey` requires the key being wrapped
// to be extractable, so the long-lived document handle stays non-extractable
// and this transient handle exists only for the wrap call. The `finally` drops
// the only reference; JavaScript cannot guarantee zeroization or GC timing.
export async function wrapDocumentKey({
  documentKeyBytes,
  wrapKey,
  iv,
  additionalData,
  onHandleCleared = () => {},
}) {
  requireBytes(documentKeyBytes, { exact: 32 });
  requireBytes(iv, { exact: CRYPTO_SPIKE.wrapIvBytes });
  let handle = null;
  try {
    handle = await crypto.subtle.importKey(
      "raw",
      documentKeyBytes,
      { name: "AES-GCM" },
      true,
      ["encrypt", "decrypt"],
    );
    const wrapped = await crypto.subtle.wrapKey("raw", handle, wrapKey, {
      name: "AES-GCM",
      iv,
      additionalData,
      tagLength: 128,
    });
    return new Uint8Array(wrapped);
  } finally {
    // Release the only reference after handing it to the observer, so the
    // observer can confirm it held a real extractable handle and that the
    // variable is null afterwards. GC timing and zeroization stay unobservable.
    const released = handle;
    handle = null;
    onHandleCleared(released, handle);
  }
}

// Spike-only extractable unwrap so the test can compare DEK bytes. A product
// path would unwrap straight to a non-extractable handle.
export async function unwrapDocumentKeyBytes({
  wrapped,
  wrapKey,
  iv,
  additionalData,
}) {
  requireBytes(iv, { exact: CRYPTO_SPIKE.wrapIvBytes });
  const handle = await crypto.subtle.unwrapKey(
    "raw",
    wrapped,
    wrapKey,
    { name: "AES-GCM", iv, additionalData, tagLength: 128 },
    { name: "AES-GCM", length: 256 },
    true,
    ["encrypt", "decrypt"],
  );
  return new Uint8Array(await crypto.subtle.exportKey("raw", handle));
}

export async function unwrapDocumentKeyHandle({
  wrapped,
  wrapKey,
  iv,
  additionalData,
}) {
  return crypto.subtle.unwrapKey(
    "raw",
    wrapped,
    wrapKey,
    { name: "AES-GCM", iv, additionalData, tagLength: 128 },
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

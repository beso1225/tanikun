// Shared Phase 6 storage values, validation, and row projection. The Worker
// stores only public protocol fields, ciphertext, MACs, and opaque bearer
// digests. It never decrypts, verifies a tag, derives a key, or computes a
// document digest here; canonical encoders live in the shared contract module.
import { SyncError } from "../../../packages/sync-contract/contract.mjs";
import {
  E2eeError,
  E2EE_LIMITS,
  decodeBase64Url,
  encodeBase64Url,
  validateDeviceId,
  validateDeviceRecoveryKey,
  validateEpochConfirmation,
  validateEpochTransition,
  validateKeyEnvelope,
  validateMembershipRecord,
} from "../../../packages/sync-contract/e2ee.mjs";

export const E2EE_STORAGE_LIMITS = Object.freeze({
  maxDevices: E2EE_LIMITS.maxDevices,
  maxActiveEpochShares: E2EE_LIMITS.maxActiveEpochShares,
  epochAppendCap: E2EE_LIMITS.epochAppendCap,
  pairingLifetimeMs: E2EE_LIMITS.pairingLifetimeMs,
  pairingReadBackWindowMs: 600_000,
  credentialCandidateLifetimeMs: 600_000,
  recoveryChallengeLifetimeMs: 300_000,
  // Device credentials expire one year after issue. Renewal is accepted only
  // in the last 30 days and keeps the predecessor for ten minutes.
  deviceCredentialLifetimeMs: 365 * 24 * 60 * 60 * 1000,
  credentialRenewalWindowMs: 30 * 24 * 60 * 60 * 1000,
  credentialGraceLifetimeMs: 600_000,
  cleanupBatch: 100,
  maxManifestBytes: E2EE_LIMITS.maxRequestBytes,
});

export function toBytes(value) {
  if (value === null || value === undefined || typeof value === "string")
    return null;
  if (Array.isArray(value)) return Uint8Array.from(value);
  if (value instanceof Uint8Array) return Uint8Array.from(value);
  if (ArrayBuffer.isView(value))
    return new Uint8Array(
      value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength),
    );
  if (typeof value.byteLength === "number") {
    try {
      return new Uint8Array(value);
    } catch {
      try {
        return new Uint8Array(value.slice(0));
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function bytesToBase64Url(value) {
  const bytes = toBytes(value);
  if (!bytes) throw new SyncError("temporarily_unavailable");
  return encodeBase64Url(bytes);
}

function encodeContract(operation) {
  try {
    return operation();
  } catch (error) {
    if (error instanceof E2eeError) throw new SyncError("malformed_request");
    throw error;
  }
}

export function requireDeviceId(value) {
  encodeContract(() => validateDeviceId(value));
  return value;
}

function requireFixedBase64UrlText(value, bytes, field) {
  try {
    decodeBase64Url(value, bytes, field);
  } catch (error) {
    if (error instanceof E2eeError) throw new SyncError("malformed_request");
    throw error;
  }
  return value;
}

export function requirePairingId(value) {
  return requireFixedBase64UrlText(value, 16, "pairing_id");
}

export function requireRotationId(value) {
  return requireFixedBase64UrlText(value, 16, "rotation_id");
}

export function requireOperationId(value) {
  return requireFixedBase64UrlText(value, 16, "operation_id");
}

export function requireRecoveryId(value) {
  return requireFixedBase64UrlText(value, 16, "recovery_id");
}

export function requireChallengeId(value) {
  return requireFixedBase64UrlText(value, 16, "challenge_id");
}

// A device credential or recovery secret is 32 opaque random bytes.
export function requireCredential(value) {
  return requireFixedBase64UrlText(value, 32, "device_credential");
}

export function requireChallenge(value) {
  return requireFixedBase64UrlText(value, 32, "device_challenge");
}

// Raw P-256 ECDSA-SHA-256 r||s, 64 bytes, with no DER wrapper.
export function requireSignature(value) {
  return requireFixedBase64UrlText(value, 64, "ecdsa_signature");
}

export function requireGrantId(value) {
  return requireFixedBase64UrlText(value, 16, "grant_id");
}

// Accepts either the wire base64url text or raw bytes of an exact length.
// Storage keeps bytes so length CHECKs are exact and no alphabet check can
// drift between tables.
export function requireFixedBytes(value, length, field = "bytes") {
  if (typeof value === "string") {
    try {
      return decodeBase64Url(value, length, field);
    } catch (error) {
      if (error instanceof E2eeError) throw new SyncError("malformed_request");
      throw error;
    }
  }
  const bytes = toBytes(value);
  if (!bytes || bytes.length !== length)
    throw new SyncError("malformed_request");
  return bytes;
}

export function requireDigestBytes(value, field = "digest") {
  return requireFixedBytes(value, 32, field);
}

export function requirePublicKey(value, field = "public_key") {
  encodeContract(() => validateDeviceRecoveryKey(value));
  if (value.crv !== "P-256") throw new SyncError("malformed_request");
  requireFixedBase64UrlText(value.x, 32, `${field}.x`);
  requireFixedBase64UrlText(value.y, 32, `${field}.y`);
  return value;
}

export function requireTimestamp(value) {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new SyncError("malformed_request");
  return value;
}

export function requireEpoch(value) {
  if (!Number.isSafeInteger(value) || value < 1)
    throw new SyncError("malformed_request");
  return value;
}

export function requireCount(value) {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new SyncError("malformed_request");
  return value;
}

export function requireLimit(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 1000)
    throw new SyncError("malformed_request");
  return value;
}

export function requireKeyEnvelope(value) {
  encodeContract(() => validateKeyEnvelope(value));
  return value;
}

export function requireMembership(value) {
  encodeContract(() => validateMembershipRecord(value));
  return value;
}

export function requireConfirmation(value) {
  encodeContract(() => validateEpochConfirmation(value));
  return value;
}

export function requireTransition(value) {
  encodeContract(() => validateEpochTransition(value));
  return value;
}

// Errors crossing the repository boundary expose only protocol codes, never
// SQL, bound values, key material, or the original exception's cause/stack.
export function storageError(error, mappings = []) {
  if (error instanceof SyncError) return error;
  const detail = `${error?.message ?? ""} ${error?.cause?.message ?? ""}`;
  for (const [needle, code] of mappings) {
    if (detail.includes(needle)) return new SyncError(code);
  }
  return new SyncError("temporarily_unavailable");
}

export function publicKeyFromColumns(row, prefix) {
  return {
    crv: row[`${prefix}_crv`],
    x: row[`${prefix}_x`],
    y: row[`${prefix}_y`],
  };
}

export function sasBindingColumn(record) {
  return record.sas_transcript_binding === ""
    ? null
    : requireDigestBytes(
        record.sas_transcript_binding,
        "sas_transcript_binding",
      );
}

export function keyStateWire(row) {
  return {
    document_id: row.document_id,
    active_key_version: row.active_key_version,
    roster_hash: bytesToBase64Url(row.roster_hash),
    plaintext_cutoff_seq: row.plaintext_cutoff_seq,
    plaintext_prefix_digest: bytesToBase64Url(row.plaintext_prefix_digest),
    write_paused: row.write_paused === 1,
    pending_cutover: row.pending_cutover === 1,
    rotation_id: row.rotation_id,
    updated_at: row.updated_at,
  };
}

export function epochRecord(row) {
  return {
    documentId: row.document_id,
    keyVersion: row.key_version,
    createdAt: row.created_at,
    closedAt: row.closed_at ?? null,
    changeCount: row.change_count,
    rosterHash: bytesToBase64Url(row.roster_hash),
    shareCount: row.share_count,
  };
}

export function deviceRecord(row) {
  return {
    deviceId: row.device_id,
    ownerId: row.owner_id,
    keyAlgorithm: row.key_algorithm,
    publicKey: publicKeyFromColumns(row, "public_key"),
    recoveryPublicKey: publicKeyFromColumns(row, "recovery_public_key"),
    state: row.state,
    credentialExpiresAt: row.credential_expires_at,
    credentialRevision: row.credential_revision,
    recoveryKeyRevision: row.recovery_key_revision,
    createdAt: row.created_at,
    activatedAt: row.activated_at ?? null,
    revokedAt: row.revoked_at ?? null,
    revokedAtKeyVersion: row.revoked_at_key_version ?? null,
    registrationRecoveryPending:
      row.registration_recovery_digest !== null &&
      row.registration_recovery_digest !== undefined,
  };
}

function optionalDigest(value) {
  return value === null || value === undefined ? null : new Uint8Array(value);
}

// Internal credential view for the device routes. It carries the stored
// bearer digests and the last committed operation identity, so a route can
// compare a presented credential without ever reading or returning the secret.
// It is never serialized to a response as-is.
export function deviceCredentialRecord(row) {
  return {
    ...deviceRecord(row),
    credentialDigest: new Uint8Array(row.credential_digest),
    graceCredentialDigest: optionalDigest(row.grace_credential_digest),
    graceExpiresAt: row.grace_expires_at ?? null,
    registrationRecoveryDigest: optionalDigest(
      row.registration_recovery_digest,
    ),
    lastCredentialOperation:
      row.last_credential_operation_id === null ||
      row.last_credential_operation_id === undefined
        ? null
        : {
            operationId: row.last_credential_operation_id,
            purpose: row.last_credential_operation_purpose,
            expiresAt: row.last_credential_operation_expires_at,
          },
  };
}

export function keyEnvelopeWire(row) {
  return {
    document_id: row.document_id,
    key_version: row.key_version,
    device_id: row.device_id,
    wrap_algorithm: row.wrap_algorithm,
    suite: row.suite,
    context: row.context,
    sender_device_id: row.sender_device_id,
    sender_public_key: publicKeyFromColumns(row, "sender_public_key"),
    recipient_device_id: row.recipient_device_id,
    recipient_public_key: publicKeyFromColumns(row, "recipient_public_key"),
    ephemeral_public_key: publicKeyFromColumns(row, "ephemeral_public_key"),
    hkdf_salt: bytesToBase64Url(row.hkdf_salt),
    nonce: bytesToBase64Url(row.nonce),
    wrapped_key: bytesToBase64Url(row.wrapped_key),
    pairing_id: row.pairing_id,
    sas_transcript_binding:
      row.sas_transcript_binding === null
        ? ""
        : bytesToBase64Url(row.sas_transcript_binding),
  };
}

export function membershipWire(row) {
  return {
    document_id: row.document_id,
    key_version: row.key_version,
    device_id: row.device_id,
    public_key: publicKeyFromColumns(row, "public_key"),
    role: row.role,
    approver_device_id: row.approver_device_id,
    pairing_id: row.pairing_id,
    mac: bytesToBase64Url(row.mac),
  };
}

export function confirmationWire(row) {
  return {
    document_id: row.document_id,
    key_version: row.key_version,
    device_id: row.device_id,
    public_key: publicKeyFromColumns(row, "public_key"),
    context: row.context,
    roster_hash: bytesToBase64Url(row.roster_hash),
    plaintext_cutoff_seq: row.plaintext_cutoff_seq,
    plaintext_prefix_digest: bytesToBase64Url(row.plaintext_prefix_digest),
    mac: bytesToBase64Url(row.mac),
  };
}

export function transitionWire(row) {
  return {
    document_id: row.document_id,
    from_key_version: row.from_key_version,
    to_key_version: row.to_key_version,
    rotation_id: row.rotation_id,
    roster_hash_from: bytesToBase64Url(row.roster_hash_from),
    roster_hash_to: bytesToBase64Url(row.roster_hash_to),
    successor_key_commitment: bytesToBase64Url(row.successor_key_commitment),
    mac_from: bytesToBase64Url(row.mac_from),
    mac_to: bytesToBase64Url(row.mac_to),
  };
}

export function pairingRecord(row) {
  return {
    pairingId: row.pairing_id,
    documentId: row.document_id,
    ownerId: row.owner_id,
    newDeviceId: row.new_device_id,
    trustedDeviceId: row.trusted_device_id ?? null,
    state: row.state,
    round: row.round,
    attempts: row.attempts,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
    cancelReason: row.cancel_reason ?? null,
  };
}

// Internal byte identities. The wire records are already canonical-validated,
// so a fixed field order is enough to compare an incoming retry with a stored
// row without rebuilding a document key or a MAC.
export function keyEnvelopeIdentity(record) {
  return JSON.stringify([
    record.document_id,
    record.key_version,
    record.device_id,
    record.wrap_algorithm,
    record.suite,
    record.context,
    record.sender_device_id,
    record.sender_public_key.crv,
    record.sender_public_key.x,
    record.sender_public_key.y,
    record.recipient_device_id,
    record.recipient_public_key.crv,
    record.recipient_public_key.x,
    record.recipient_public_key.y,
    record.ephemeral_public_key.crv,
    record.ephemeral_public_key.x,
    record.ephemeral_public_key.y,
    record.hkdf_salt,
    record.nonce,
    record.wrapped_key,
    record.pairing_id,
    record.sas_transcript_binding,
  ]);
}

export function membershipIdentity(record) {
  return JSON.stringify([
    record.document_id,
    record.key_version,
    record.device_id,
    record.public_key.crv,
    record.public_key.x,
    record.public_key.y,
    record.role,
    record.approver_device_id,
    record.pairing_id,
    record.mac,
  ]);
}

export function confirmationIdentity(record) {
  return JSON.stringify([
    record.document_id,
    record.key_version,
    record.device_id,
    record.public_key.crv,
    record.public_key.x,
    record.public_key.y,
    record.context,
    record.roster_hash,
    record.plaintext_cutoff_seq,
    record.plaintext_prefix_digest,
    record.mac,
  ]);
}

export function transitionIdentity(record) {
  return JSON.stringify([
    record.document_id,
    record.from_key_version,
    record.to_key_version,
    record.rotation_id,
    record.roster_hash_from,
    record.roster_hash_to,
    record.successor_key_commitment,
    record.mac_from,
    record.mac_to,
  ]);
}

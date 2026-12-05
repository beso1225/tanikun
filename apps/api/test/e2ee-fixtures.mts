import { applyD1Migrations, env } from "cloudflare:test";

import fixture from "../../../docs/contracts/e2ee-v1.json";
import * as e2ee from "../../../packages/sync-contract/e2ee.mjs";
import { createDeviceRepository } from "../repositories/devices.mjs";
import { createKeyStateRepository } from "../repositories/key-state.mjs";

export { fixture };

export const NOW = 1_767_225_600_000;
export const documentId = fixture.identifiers.document_id;
export const foreignDocumentId = "22222222-2222-4222-8222-222222222222";
export const ownerId = "dev-alice";
export const foreignOwnerId = "dev-bob";
export const deviceA = fixture.identifiers.device_a;
export const deviceB = fixture.identifiers.device_b;
export const deviceC = fixture.identifiers.device_c;

const envelopeMaterials = fixture.vectors.key_envelope_self_epoch_1.record;

export function bytes(fill, length) {
  return new Uint8Array(length).fill(fill);
}

export function b64url(value) {
  return e2ee.encodeBase64Url(value);
}

export function digestText(fill = 1) {
  return b64url(bytes(fill, 32));
}

export function macText(fill = 2) {
  return b64url(bytes(fill, 32));
}

export function base64(bytesValue) {
  let binary = "";
  for (const byte of bytesValue) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function hexId(index) {
  return index.toString(16).padStart(64, "0");
}

export async function resetE2eeDatabase() {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
}

export async function seedAccount(owner = ownerId) {
  await env.DB.prepare(
    "INSERT INTO users (id, handle, display_name, created_at) VALUES (?1, ?2, ?3, ?4)",
  )
    .bind(
      owner,
      (owner === ownerId ? "A" : "B").repeat(43),
      owner === ownerId ? "Alice" : "Bob",
      NOW,
    )
    .run();
}

// Seeds one owned document with committed Phase 5 or Phase 6 change rows. The
// none rows model a retained plaintext prefix; AES rows model an already
// encrypted history at epoch 1. Stored envelopes are the canonical append bytes
// so a byte-equal retry remains a duplicate in repository tests.
export async function seedDocument({
  owner = ownerId,
  document = documentId,
  noneRows = 0,
  aesRows = 0,
  lastSeq = noneRows + aesRows,
} = {}) {
  const statements = [
    env.DB.prepare(
      "INSERT INTO documents (id, owner_id, last_seq, created_at) VALUES (?1, ?2, ?3, ?4)",
    ).bind(document, owner, lastSeq, NOW),
  ];
  for (let index = 1; index <= noneRows; index += 1) {
    const envelope = noneEnvelope({ changeId: hexId(index), document });
    statements.push(
      env.DB.prepare(
        "INSERT INTO changes (document_id, seq, change_id, payload, envelope_version, crypto_alg, key_version, nonce, envelope, created_at) VALUES (?1, ?2, ?3, ?4, 1, 'none', 0, NULL, ?5, ?6)",
      ).bind(
        document,
        index,
        envelope.change_id,
        envelopePayloadBytes(envelope),
        canonicalEnvelopeBytes(envelope),
        NOW,
      ),
    );
  }
  for (let index = 1; index <= aesRows; index += 1) {
    const seq = noneRows + index;
    const envelope = aesEnvelope({
      changeId: hexId(seq),
      document,
      nonceFill: seq + 20,
      keyVersion: 1,
    });
    statements.push(
      env.DB.prepare(
        "INSERT INTO changes (document_id, seq, change_id, payload, envelope_version, crypto_alg, key_version, nonce, envelope, created_at) VALUES (?1, ?2, ?3, ?4, 1, 'AES-256-GCM', 1, ?5, ?6, ?7)",
      ).bind(
        document,
        seq,
        envelope.change_id,
        envelopePayloadBytes(envelope),
        nonceBytes(envelope),
        canonicalEnvelopeBytes(envelope),
        NOW,
      ),
    );
  }
  await env.DB.batch(statements);
}

function envelopePayloadBytes(envelope) {
  return Uint8Array.from(atob(envelope.payload), (character) =>
    character.charCodeAt(0),
  );
}

function nonceBytes(envelope) {
  return Uint8Array.from(atob(envelope.nonce), (character) =>
    character.charCodeAt(0),
  );
}

function canonicalEnvelopeBytes(envelope) {
  return new TextEncoder().encode(
    JSON.stringify([
      envelope.document_id,
      envelope.change_id,
      1,
      "base64",
      envelope.crypto_algorithm,
      envelope.key_version,
      envelope.nonce,
      [1, envelope.document_id, envelope.change_id, 1, envelope.key_version],
      envelope.payload,
    ]),
  );
}

export async function seedAccountAndDocument(options = {}) {
  await seedAccount(options.owner);
  await seedDocument(options);
}

export function selfWrap(device, overrides = {}) {
  return {
    document_id: documentId,
    key_version: 1,
    device_id: device.device_id,
    wrap_algorithm: "AES-256-GCM",
    suite: "P-256/HKDF-SHA-256/AES-256-GCM",
    context: "self",
    sender_device_id: device.device_id,
    sender_public_key: device.public_key,
    recipient_device_id: device.device_id,
    recipient_public_key: device.public_key,
    ephemeral_public_key: fixture.identifiers.ephemeral_self,
    hkdf_salt: envelopeMaterials.hkdf_salt,
    nonce: envelopeMaterials.nonce,
    wrapped_key: envelopeMaterials.wrapped_key,
    pairing_id: "",
    sas_transcript_binding: "",
    ...overrides,
  };
}

export function membershipFor(device, overrides = {}) {
  return {
    document_id: documentId,
    key_version: 1,
    device_id: device.device_id,
    public_key: device.public_key,
    role: "self",
    approver_device_id: "",
    pairing_id: "",
    mac: macText(3),
    ...overrides,
  };
}

export function confirmationFor(
  device,
  {
    rosterHash = digestText(0x11),
    cutoff = 3,
    prefixDigest = digestText(0x22),
    context = "self",
    keyVersion = 1,
    mac = macText(4),
    document = documentId,
  } = {},
) {
  return {
    document_id: document,
    key_version: keyVersion,
    device_id: device.device_id,
    public_key: device.public_key,
    context,
    roster_hash: rosterHash,
    plaintext_cutoff_seq: cutoff,
    plaintext_prefix_digest: prefixDigest,
    mac,
  };
}

export function transitionFor(overrides = {}) {
  return {
    document_id: documentId,
    from_key_version: 1,
    to_key_version: 2,
    rotation_id: fixture.identifiers.rotation_id,
    roster_hash_from: digestText(0x11),
    roster_hash_to: digestText(0x33),
    successor_key_commitment: macText(5),
    mac_from: macText(6),
    mac_to: macText(7),
    ...overrides,
  };
}

export async function createDevice({
  owner = ownerId,
  device,
  now = NOW,
  credentialDigest = bytes(9, 32),
  registrationRecoveryDigest = bytes(8, 32),
} = {}) {
  const repository = createDeviceRepository(env.DB, { now: () => now });
  return repository.createPendingDevice({
    ownerId: owner,
    deviceId: device.device_id,
    publicKey: device.public_key,
    recoveryPublicKey: deviceC.public_key,
    credentialDigest,
    registrationRecoveryDigest,
    credentialExpiresAt: now + 31_536_000_000,
  });
}

export async function initializeEpochOne({
  owner = ownerId,
  document = documentId,
  device = deviceA,
  cutoff = 3,
  rosterHash = digestText(0x11),
  prefixDigest = digestText(0x22),
  wrap = selfWrap(device, { document_id: document }),
  membership = membershipFor(device, { document_id: document }),
  confirmation = confirmationFor(device, {
    document,
    rosterHash,
    cutoff,
    prefixDigest,
  }),
  now = NOW,
} = {}) {
  const repository = createKeyStateRepository(env.DB, { now: () => now });
  return repository.initializeEpoch1(owner, document, {
    expectedCutoff: cutoff,
    rosterHash,
    plaintextPrefixDigest: prefixDigest,
    deviceId: device.device_id,
    wrap,
    membership,
    confirmation,
  });
}

export function aesEnvelope({
  changeId,
  nonceFill,
  keyVersion = 1,
  document = documentId,
  payloadLength = 17,
} = {}) {
  const change = changeId ?? hexId(0x100 + (nonceFill ?? 1));
  return {
    document_id: document,
    change_id: change,
    envelope_version: 1,
    payload_encoding: "base64",
    crypto_algorithm: "AES-256-GCM",
    key_version: keyVersion,
    nonce: base64(bytes(nonceFill ?? 1, 12)),
    aad: {
      api_version: 1,
      document_id: document,
      change_id: change,
      envelope_version: 1,
      key_version: keyVersion,
    },
    payload: base64(bytes(7, payloadLength)),
  };
}

export function noneEnvelope({ changeId, document = documentId } = {}) {
  const change = changeId ?? hexId(0x200);
  return {
    document_id: document,
    change_id: change,
    envelope_version: 1,
    payload_encoding: "base64",
    crypto_algorithm: "none",
    key_version: 0,
    nonce: null,
    aad: {
      api_version: 1,
      document_id: document,
      change_id: change,
      envelope_version: 1,
      key_version: 0,
    },
    payload: base64(bytes(7, 3)),
  };
}

export async function captureError(operation) {
  return operation().then(
    () => {
      throw new Error("Expected the operation to fail");
    },
    (reason) => reason,
  );
}

export async function countRows(table) {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS count FROM ${table}`,
  ).first();
  return row.count;
}

export async function insertRow(table, values) {
  const keys = Object.keys(values);
  const placeholders = keys.map((_, index) => `?${index + 1}`).join(", ");
  return env.DB.prepare(
    `INSERT INTO ${table} (${keys.join(", ")}) VALUES (${placeholders})`,
  )
    .bind(...keys.map((key) => values[key]))
    .run();
}

export function deviceRow(overrides = {}) {
  return {
    device_id: deviceA.device_id,
    owner_id: ownerId,
    key_algorithm: "ECDH-P-256",
    public_key_crv: "P-256",
    public_key_x: deviceA.public_key.x,
    public_key_y: deviceA.public_key.y,
    recovery_public_key_crv: "P-256",
    recovery_public_key_x: deviceC.public_key.x,
    recovery_public_key_y: deviceC.public_key.y,
    state: "pending",
    credential_digest: bytes(9, 32),
    credential_expires_at: NOW + 1,
    grace_credential_digest: null,
    grace_expires_at: null,
    registration_recovery_digest: bytes(8, 32),
    credential_revision: 0,
    recovery_key_revision: 0,
    last_credential_operation_id: null,
    last_credential_operation_purpose: null,
    last_credential_operation_expires_at: null,
    created_at: NOW,
    activated_at: null,
    revoked_at: null,
    revoked_at_key_version: null,
    ...overrides,
  };
}

export function keyStateRow(overrides = {}) {
  return {
    document_id: documentId,
    active_key_version: 1,
    roster_hash: bytes(0x11, 32),
    roster_revision: 0,
    plaintext_cutoff_seq: 0,
    plaintext_prefix_digest: bytes(0x22, 32),
    write_paused: 0,
    pending_cutover: 0,
    rotation_id: "",
    updated_at: NOW,
    ...overrides,
  };
}

export function epochRow(overrides = {}) {
  return {
    document_id: documentId,
    key_version: 1,
    created_at: NOW,
    closed_at: null,
    change_count: 0,
    roster_hash: bytes(0x11, 32),
    share_count: 0,
    ...overrides,
  };
}

export function envelopeRow(overrides = {}) {
  return {
    document_id: documentId,
    key_version: 1,
    device_id: deviceA.device_id,
    wrap_algorithm: "AES-256-GCM",
    suite: "P-256/HKDF-SHA-256/AES-256-GCM",
    context: "self",
    sender_device_id: deviceA.device_id,
    sender_public_key_crv: "P-256",
    sender_public_key_x: deviceA.public_key.x,
    sender_public_key_y: deviceA.public_key.y,
    recipient_device_id: deviceA.device_id,
    recipient_public_key_crv: "P-256",
    recipient_public_key_x: deviceA.public_key.x,
    recipient_public_key_y: deviceA.public_key.y,
    ephemeral_public_key_crv: "P-256",
    ephemeral_public_key_x: fixture.identifiers.ephemeral_self.x,
    ephemeral_public_key_y: fixture.identifiers.ephemeral_self.y,
    hkdf_salt: bytes(3, 32),
    nonce: bytes(4, 12),
    wrapped_key: bytes(5, 48),
    pairing_id: "",
    sas_transcript_binding: null,
    created_at: NOW,
    ...overrides,
  };
}

export function membershipRow(overrides = {}) {
  return {
    document_id: documentId,
    key_version: 1,
    device_id: deviceA.device_id,
    public_key_crv: "P-256",
    public_key_x: deviceA.public_key.x,
    public_key_y: deviceA.public_key.y,
    role: "self",
    approver_device_id: "",
    pairing_id: "",
    mac: bytes(3, 32),
    created_at: NOW,
    ...overrides,
  };
}

export function confirmationRow(overrides = {}) {
  return {
    document_id: documentId,
    key_version: 1,
    device_id: deviceA.device_id,
    public_key_crv: "P-256",
    public_key_x: deviceA.public_key.x,
    public_key_y: deviceA.public_key.y,
    context: "self",
    roster_hash: bytes(0x11, 32),
    plaintext_cutoff_seq: 0,
    plaintext_prefix_digest: bytes(0x22, 32),
    mac: bytes(4, 32),
    created_at: NOW,
    ...overrides,
  };
}

export function transitionRow(overrides = {}) {
  return {
    document_id: documentId,
    from_key_version: 1,
    to_key_version: 2,
    rotation_id: fixture.identifiers.rotation_id,
    roster_hash_from: bytes(0x11, 32),
    roster_hash_to: bytes(0x33, 32),
    successor_key_commitment: bytes(5, 32),
    mac_from: bytes(6, 32),
    mac_to: bytes(7, 32),
    created_at: NOW,
    ...overrides,
  };
}

export const pairingId = fixture.identifiers.pairing_id;
export const grantId = b64url(bytes(0x44, 16));

export function pairingRow(overrides = {}) {
  return {
    pairing_id: pairingId,
    document_id: documentId,
    owner_id: ownerId,
    new_device_id: deviceB.device_id,
    trusted_device_id: deviceA.device_id,
    state: "reserved",
    round: 1,
    attempts: 0,
    created_at: NOW,
    updated_at: NOW,
    expires_at: NOW + 600_000,
    cancel_reason: null,
    terminal_reject_id: null,
    ...overrides,
  };
}

export function snapshotRow(overrides = {}) {
  return {
    grant_id: grantId,
    pairing_id: pairingId,
    document_id: documentId,
    owner_id: ownerId,
    base_key_version: 1,
    base_rotation_id: "",
    base_roster_hash: bytes(0x11, 32),
    proposed_roster_hash: bytes(0x33, 32),
    manifest: new TextEncoder().encode("manifest"),
    manifest_mac: bytes(4, 32),
    proposed_roster: new TextEncoder().encode("roster"),
    created_at: NOW,
    expires_at: NOW + 1_200_000,
    ...overrides,
  };
}

export function candidateRow(overrides = {}) {
  return {
    device_id: deviceA.device_id,
    purpose: "renewal",
    operation_id: fixture.identifiers.rotation_id,
    credential_digest: bytes(9, 32),
    session_digest: bytes(10, 32),
    credential_revision: 0,
    recovery_key_revision: 0,
    created_at: NOW,
    expires_at: NOW + 600_000,
    ...overrides,
  };
}

export function roundResetRow(overrides = {}) {
  return {
    pairing_id: pairingId,
    from_round: 1,
    to_round: 2,
    reject_id: b64url(bytes(0x58, 16)),
    created_at: NOW,
    ...overrides,
  };
}

export function credentialOperationRow(overrides = {}) {
  return {
    device_id: deviceA.device_id,
    purpose: "renewal",
    operation_id: b64url(bytes(0x59, 16)),
    credential_digest: bytes(9, 32),
    credential_revision: 1,
    recovery_key_revision: 0,
    created_at: NOW,
    expires_at: NOW + 1_200_000,
    ...overrides,
  };
}

export function sessionNonceRow(overrides = {}) {
  return {
    document_id: documentId,
    key_version: 1,
    nonce: bytes(0x5a, 12),
    change_id:
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    created_at: NOW,
    ...overrides,
  };
}

export function recoveryChallengeRow(overrides = {}) {
  return {
    challenge_id: b64url(bytes(0x55, 16)),
    device_id: deviceA.device_id,
    purpose: "recovery",
    challenge: bytes(0x56, 32),
    session_digest: bytes(10, 32),
    credential_revision: 0,
    recovery_key_revision: 0,
    created_at: NOW,
    expires_at: NOW + 300_000,
    consumed_at: null,
    ...overrides,
  };
}

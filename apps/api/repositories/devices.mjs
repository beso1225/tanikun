import { SyncError } from "../../../packages/sync-contract/contract.mjs";
import {
  E2EE_STORAGE_LIMITS,
  deviceRecord,
  requireDeviceId,
  requireDigestBytes,
  requireOperationId,
  requirePublicKey,
  requireTimestamp,
  storageError,
} from "./e2ee-data.mjs";

const deviceColumns =
  "device_id, owner_id, key_algorithm, public_key_crv, public_key_x, public_key_y, recovery_public_key_crv, recovery_public_key_x, recovery_public_key_y, state, credential_digest, credential_expires_at, grace_credential_digest, grace_expires_at, registration_recovery_digest, credential_revision, recovery_key_revision, last_credential_operation_id, last_credential_operation_purpose, last_credential_operation_expires_at, created_at, activated_at, revoked_at, revoked_at_key_version";

function sameBytes(left, right) {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function samePublicKey(row, publicKey) {
  return (
    row.public_key_crv === publicKey.crv &&
    row.public_key_x === publicKey.x &&
    row.public_key_y === publicKey.y
  );
}

function credentialOperationRecord(row) {
  return {
    deviceId: row.device_id,
    purpose: row.purpose,
    operationId: row.operation_id,
    credentialDigest: new Uint8Array(row.credential_digest),
    credentialRevision: row.credential_revision,
    recoveryKeyRevision: row.recovery_key_revision,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

export function createDeviceRepository(db, { now = Date.now } = {}) {
  async function findRow(ownerId, deviceId) {
    try {
      return await db
        .prepare(
          `SELECT ${deviceColumns} FROM devices WHERE device_id = ?1 AND owner_id = ?2`,
        )
        .bind(deviceId, ownerId)
        .first();
    } catch (error) {
      throw storageError(error);
    }
  }

  async function requireDevice(ownerId, deviceId) {
    const row = await findRow(ownerId, deviceId);
    if (!row) throw new SyncError("not_found");
    return row;
  }

  return {
    // Registration is the only operation that creates a row, and it always
    // creates a pending row. Re-presenting the same device identifier and
    // public key returns the existing row without re-issuing anything; a
    // different key under the same identifier is a device_key_conflict.
    async createPendingDevice({
      ownerId,
      deviceId,
      publicKey,
      recoveryPublicKey,
      credentialDigest,
      registrationRecoveryDigest,
      credentialExpiresAt,
    }) {
      requireDeviceId(deviceId);
      const key = requirePublicKey(publicKey);
      const recoveryKey = requirePublicKey(
        recoveryPublicKey,
        "recovery_public_key",
      );
      const digest = requireDigestBytes(credentialDigest, "credential_digest");
      const bootstrap = requireDigestBytes(
        registrationRecoveryDigest,
        "registration_recovery_digest",
      );
      const createdAt = requireTimestamp(now());
      const expiresAt = requireTimestamp(credentialExpiresAt);
      if (expiresAt < createdAt) throw new SyncError("malformed_request");
      if (typeof ownerId !== "string" || ownerId.length === 0)
        throw new SyncError("unauthorized");
      let results;
      try {
        results = await db.batch([
          db
            .prepare(
              "INSERT INTO devices (device_id, owner_id, key_algorithm, public_key_crv, public_key_x, public_key_y, recovery_public_key_crv, recovery_public_key_x, recovery_public_key_y, state, credential_digest, credential_expires_at, registration_recovery_digest, credential_revision, recovery_key_revision, created_at) SELECT ?1, u.id, 'ECDH-P-256', 'P-256', ?2, ?3, 'P-256', ?4, ?5, 'pending', ?6, ?7, ?8, 0, 0, ?9 FROM users u WHERE u.id = ?10 AND (SELECT COUNT(*) FROM devices d WHERE d.owner_id = ?10 AND d.state <> 'revoked') < ?11 AND NOT EXISTS (SELECT 1 FROM devices d2 WHERE d2.device_id = ?1)",
            )
            .bind(
              deviceId,
              key.x,
              key.y,
              recoveryKey.x,
              recoveryKey.y,
              digest,
              expiresAt,
              bootstrap,
              createdAt,
              ownerId,
              E2EE_STORAGE_LIMITS.maxDevices,
            ),
          db
            .prepare(
              `SELECT ${deviceColumns} FROM devices WHERE device_id = ?1`,
            )
            .bind(deviceId),
        ]);
      } catch (error) {
        throw storageError(error);
      }
      if (results[0].meta.changes === 1)
        return deviceRecord(results[1].results[0]);
      const existing = results[1].results[0];
      if (existing) {
        if (existing.owner_id !== ownerId) throw new SyncError("not_found");
        if (!samePublicKey(existing, key))
          throw new SyncError("device_key_conflict");
        return deviceRecord(existing);
      }
      const user = await db
        .prepare("SELECT 1 AS found FROM users WHERE id = ?1")
        .bind(ownerId)
        .first();
      if (!user) throw new SyncError("not_found");
      const count = await db
        .prepare(
          "SELECT COUNT(*) AS count FROM devices WHERE owner_id = ?1 AND state <> 'revoked'",
        )
        .bind(ownerId)
        .first();
      if (count.count >= E2EE_STORAGE_LIMITS.maxDevices)
        throw new SyncError("device_limit_exceeded");
      throw new SyncError("temporarily_unavailable");
    },

    async findDevice(ownerId, deviceId) {
      requireDeviceId(deviceId);
      const row = await findRow(ownerId, deviceId);
      return row ? deviceRecord(row) : null;
    },

    async listDevices(ownerId) {
      try {
        const rows = await db
          .prepare(
            `SELECT ${deviceColumns} FROM devices WHERE owner_id = ?1 ORDER BY created_at, device_id`,
          )
          .bind(ownerId)
          .all();
        return rows.results.map(deviceRecord);
      } catch (error) {
        throw storageError(error);
      }
    },

    async countNonRevokedDevices(ownerId) {
      try {
        const row = await db
          .prepare(
            "SELECT COUNT(*) AS count FROM devices WHERE owner_id = ?1 AND state <> 'revoked'",
          )
          .bind(ownerId)
          .first();
        return row.count;
      } catch (error) {
        throw storageError(error);
      }
    },

    // Simple state primitives used by the transaction owners. They are not the
    // activation or revocation transaction; the caller composes them inside its
    // own batch.
    async markDeviceActive(ownerId, deviceId, { activatedAt } = {}) {
      requireDeviceId(deviceId);
      const current = requireTimestamp(activatedAt ?? now());
      const result = await db
        .prepare(
          "UPDATE devices SET state = 'active', activated_at = ?3 WHERE device_id = ?1 AND owner_id = ?2 AND state = 'pending' AND activated_at IS NULL",
        )
        .bind(deviceId, ownerId, current)
        .run();
      const row = await requireDevice(ownerId, deviceId);
      return { updated: result.meta.changes === 1, device: deviceRecord(row) };
    },

    async markDeviceRevoked(
      ownerId,
      deviceId,
      { revokedAt, revokedAtKeyVersion } = {},
    ) {
      requireDeviceId(deviceId);
      const current = requireTimestamp(revokedAt ?? now());
      if (!Number.isSafeInteger(revokedAtKeyVersion) || revokedAtKeyVersion < 1)
        throw new SyncError("malformed_request");
      const result = await db
        .prepare(
          "UPDATE devices SET state = 'revoked', revoked_at = ?3, revoked_at_key_version = ?4 WHERE device_id = ?1 AND owner_id = ?2 AND state = 'active'",
        )
        .bind(deviceId, ownerId, current, revokedAtKeyVersion)
        .run();
      const row = await requireDevice(ownerId, deviceId);
      return { updated: result.meta.changes === 1, device: deviceRecord(row) };
    },
    // Durable committed renewal/recovery operation identity. The pending
    // candidate slot can be replaced or expire; this ledger keeps the exact
    // installed operation id bound to its purpose, credential digest, installed
    // revisions, and read-back deadline. Lifecycle transitions remain #207.
    // #207 composes these statements into its confirm batch. The CAS checks
    // the staged candidate's operation ID, purpose, digest, session, revisions,
    // and expiry, advances credential_revision exactly once, records the
    // winner on the device, deletes the staging rows, and writes the committed
    // operation row. A zero-row CAS or insert aborts the whole batch.
    credentialCandidateInstallationStatements({
      ownerId,
      deviceId,
      purpose,
      operationId,
      sessionDigest,
      expectedCandidateDigest,
      expectedCredentialRevision,
      expectedRecoveryKeyRevision,
      credentialExpiresAt,
      graceExpiresAt,
      readBackExpiresAt,
    }) {
      requireDeviceId(deviceId);
      if (purpose !== "renewal" && purpose !== "recovery")
        throw new SyncError("malformed_request");
      requireOperationId(operationId);
      const session = requireDigestBytes(sessionDigest, "session_digest");
      const candidateDigest = requireDigestBytes(
        expectedCandidateDigest,
        "candidate_digest",
      );
      if (
        !Number.isSafeInteger(expectedCredentialRevision) ||
        expectedCredentialRevision < 0 ||
        !Number.isSafeInteger(expectedRecoveryKeyRevision) ||
        expectedRecoveryKeyRevision < 0
      )
        throw new SyncError("malformed_request");
      const current = requireTimestamp(now());
      const credentialExpiry = requireTimestamp(credentialExpiresAt);
      const graceExpiry = requireTimestamp(graceExpiresAt);
      const readBackExpiry = requireTimestamp(readBackExpiresAt);
      if (
        credentialExpiry <= current ||
        graceExpiry <= current ||
        readBackExpiry <= current
      )
        throw new SyncError("malformed_request");
      const revision = expectedCredentialRevision + 1;
      const statements = [
        db
          .prepare(
            "UPDATE devices SET credential_digest = ?12, grace_credential_digest = credential_digest, grace_expires_at = ?9, credential_expires_at = ?10, credential_revision = credential_revision + 1, last_credential_operation_id = ?6, last_credential_operation_purpose = ?5, last_credential_operation_expires_at = ?11 WHERE device_id = ?1 AND owner_id = ?2 AND credential_revision = ?3 AND recovery_key_revision = ?4 AND EXISTS (SELECT 1 FROM device_credential_candidates c WHERE c.device_id = ?1 AND c.purpose = ?5 AND c.operation_id = ?6 AND c.credential_digest = ?12 AND c.credential_revision = ?3 AND c.recovery_key_revision = ?4 AND c.session_digest = ?7 AND c.expires_at > ?8)",
          )
          .bind(
            deviceId,
            ownerId,
            expectedCredentialRevision,
            expectedRecoveryKeyRevision,
            purpose,
            operationId,
            session,
            current,
            graceExpiry,
            credentialExpiry,
            readBackExpiry,
            candidateDigest,
          ),
        db
          .prepare(
            "UPDATE devices SET credential_revision = NULL WHERE device_id = ?1 AND changes() = 0",
          )
          .bind(deviceId),
        db
          .prepare(
            "DELETE FROM device_credential_candidates WHERE device_id = ?1 AND EXISTS (SELECT 1 FROM devices v WHERE v.device_id = ?1 AND v.owner_id = ?2 AND v.last_credential_operation_id = ?3 AND v.credential_revision = ?4)",
          )
          .bind(deviceId, ownerId, operationId, revision),
        db
          .prepare(
            "INSERT INTO device_credential_operations (device_id, purpose, operation_id, credential_digest, credential_revision, recovery_key_revision, created_at, expires_at) SELECT v.device_id, ?3, ?4, v.credential_digest, v.credential_revision, v.recovery_key_revision, ?6, ?7 FROM devices v WHERE v.device_id = ?1 AND v.owner_id = ?2 AND v.last_credential_operation_id = ?4 AND v.last_credential_operation_purpose = ?3 AND v.credential_revision = ?5",
          )
          .bind(
            deviceId,
            ownerId,
            purpose,
            operationId,
            revision,
            current,
            readBackExpiry,
          ),
        db
          .prepare(
            "UPDATE devices SET credential_revision = NULL WHERE device_id = ?1 AND changes() <> 1",
          )
          .bind(deviceId),
      ];
      return {
        statements,
        installIndex: 0,
        revision,
        readBackExpiresAt: readBackExpiry,
      };
    },

    // Committed read-back only. Installation is the atomic candidate CAS above,
    // so an arbitrary operation ID cannot be manufactured for an installed
    // revision, and cleaning the operation row does not permit re-recording
    // because the device keeps the winning identity and deadline.
    async recordCommittedCredentialOperation({
      ownerId,
      deviceId,
      purpose,
      operationId,
      credentialDigest,
      credentialRevision,
      recoveryKeyRevision,
      readBackExpiresAt,
    }) {
      requireDeviceId(deviceId);
      if (purpose !== "renewal" && purpose !== "recovery")
        throw new SyncError("malformed_request");
      requireOperationId(operationId);
      const digest = requireDigestBytes(credentialDigest, "credential_digest");
      if (
        !Number.isSafeInteger(credentialRevision) ||
        credentialRevision < 1 ||
        !Number.isSafeInteger(recoveryKeyRevision) ||
        recoveryKeyRevision < 0
      )
        throw new SyncError("credential_rotation_stale");
      const createdAt = requireTimestamp(now());
      const expiresAt = requireTimestamp(readBackExpiresAt);
      const device = await requireDevice(ownerId, deviceId);
      if (
        device.last_credential_operation_id !== operationId ||
        device.last_credential_operation_purpose !== purpose ||
        device.last_credential_operation_expires_at !== expiresAt ||
        device.credential_revision !== credentialRevision ||
        device.recovery_key_revision !== recoveryKeyRevision ||
        !sameBytes(device.credential_digest, digest)
      )
        throw new SyncError("credential_rotation_stale");
      if (device.last_credential_operation_expires_at <= createdAt)
        throw new SyncError("credential_rotation_stale");
      const row = await db
        .prepare(
          "SELECT o.* FROM device_credential_operations o JOIN devices v ON v.device_id = o.device_id WHERE o.device_id = ?1 AND v.owner_id = ?2 AND o.purpose = ?3 AND o.operation_id = ?4 AND o.credential_revision = ?5 AND o.credential_digest = ?6 AND o.expires_at = ?7",
        )
        .bind(
          deviceId,
          ownerId,
          purpose,
          operationId,
          credentialRevision,
          digest,
          expiresAt,
        )
        .first();
      if (!row) throw new SyncError("credential_rotation_stale");
      return credentialOperationRecord(row);
    },

    async findCommittedCredentialOperation({
      ownerId,
      deviceId,
      purpose,
      operationId,
    }) {
      requireDeviceId(deviceId);
      requireOperationId(operationId);
      if (purpose !== "renewal" && purpose !== "recovery")
        throw new SyncError("malformed_request");
      const current = requireTimestamp(now());
      const row = await db
        .prepare(
          "SELECT o.device_id, o.purpose, o.operation_id, o.credential_digest, o.credential_revision, o.recovery_key_revision, o.created_at, o.expires_at FROM device_credential_operations o JOIN devices v ON v.device_id = o.device_id WHERE o.device_id = ?1 AND v.owner_id = ?2 AND o.purpose = ?3 AND o.operation_id = ?4 AND v.last_credential_operation_id = o.operation_id AND v.last_credential_operation_purpose = o.purpose AND v.last_credential_operation_expires_at = o.expires_at AND v.credential_digest = o.credential_digest AND v.credential_revision = o.credential_revision AND v.recovery_key_revision = o.recovery_key_revision AND o.expires_at > ?5",
        )
        .bind(deviceId, ownerId, purpose, operationId, current)
        .first();
      if (!row) return null;
      return {
        deviceId: row.device_id,
        purpose: row.purpose,
        operationId: row.operation_id,
        credentialDigest: new Uint8Array(row.credential_digest),
        credentialRevision: row.credential_revision,
        recoveryKeyRevision: row.recovery_key_revision,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
      };
    },
  };
}

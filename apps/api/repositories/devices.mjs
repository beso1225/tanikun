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
  "device_id, owner_id, key_algorithm, public_key_crv, public_key_x, public_key_y, recovery_public_key_crv, recovery_public_key_x, recovery_public_key_y, state, credential_digest, credential_expires_at, grace_credential_digest, grace_expires_at, registration_recovery_digest, credential_revision, recovery_key_revision, created_at, activated_at, revoked_at, revoked_at_key_version";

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
        !Number.isSafeInteger(recoveryKeyRevision) ||
        recoveryKeyRevision < 0
      )
        throw new SyncError("malformed_request");
      if (credentialRevision < 1)
        throw new SyncError("credential_rotation_stale");
      const createdAt = requireTimestamp(now());
      const expiresAt = requireTimestamp(readBackExpiresAt);
      const findRecorded = () =>
        db
          .prepare(
            "SELECT o.*, v.credential_digest AS installed_digest, v.credential_revision AS installed_revision, v.recovery_key_revision AS installed_key_revision FROM device_credential_operations o JOIN devices v ON v.device_id = o.device_id WHERE o.device_id = ?1 AND v.owner_id = ?2 AND o.purpose = ?3 AND o.operation_id = ?4",
          )
          .bind(deviceId, ownerId, purpose, operationId)
          .first();
      const matches = (row) =>
        row !== undefined &&
        row !== null &&
        row.expires_at === expiresAt &&
        row.credential_revision === credentialRevision &&
        row.recovery_key_revision === recoveryKeyRevision &&
        sameBytes(row.credential_digest, digest);
      const installed = (row) =>
        sameBytes(row.installed_digest, digest) &&
        row.installed_revision === credentialRevision &&
        row.installed_key_revision === recoveryKeyRevision;

      // Look up the recorded operation before rejecting a past deadline. An
      // exact retry that presents its original, now-expired deadline is stale,
      // not malformed.
      const recorded = await findRecorded();
      if (recorded) {
        if (!matches(recorded) || !installed(recorded))
          throw new SyncError("credential_rotation_stale");
        if (recorded.expires_at <= createdAt)
          throw new SyncError("credential_rotation_stale");
        return credentialOperationRecord(recorded);
      }
      if (expiresAt <= createdAt) throw new SyncError("malformed_request");
      const currentDevice = await requireDevice(ownerId, deviceId);
      if (
        !sameBytes(currentDevice.credential_digest, digest) ||
        currentDevice.credential_revision !== credentialRevision ||
        currentDevice.recovery_key_revision !== recoveryKeyRevision
      )
        throw new SyncError("credential_rotation_stale");
      let results;
      try {
        results = await db.batch([
          db
            .prepare(
              "INSERT INTO device_credential_operations (device_id, purpose, operation_id, credential_digest, credential_revision, recovery_key_revision, created_at, expires_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8 FROM devices v WHERE v.device_id = ?1 AND v.owner_id = ?9 AND v.credential_digest = ?4 AND v.credential_revision = ?5 AND v.recovery_key_revision = ?6 AND ?5 > 0",
            )
            .bind(
              deviceId,
              purpose,
              operationId,
              digest,
              credentialRevision,
              recoveryKeyRevision,
              createdAt,
              expiresAt,
              ownerId,
            ),
          db
            .prepare(
              "SELECT o.*, v.credential_digest AS installed_digest, v.credential_revision AS installed_revision, v.recovery_key_revision AS installed_key_revision FROM device_credential_operations o JOIN devices v ON v.device_id = o.device_id WHERE o.device_id = ?1 AND v.owner_id = ?2 AND o.purpose = ?3 AND o.operation_id = ?4",
            )
            .bind(deviceId, ownerId, purpose, operationId),
        ]);
      } catch (error) {
        const detail = `${error?.message ?? ""} ${error?.cause?.message ?? ""}`;
        if (
          !detail.includes(
            "UNIQUE constraint failed: device_credential_operations",
          )
        )
          throw storageError(error);
        const raced = await findRecorded();
        if (
          raced &&
          matches(raced) &&
          installed(raced) &&
          raced.expires_at > createdAt
        )
          return credentialOperationRecord(raced);
        throw new SyncError("credential_rotation_stale");
      }
      if (results[0].meta.changes === 1)
        return credentialOperationRecord(results[1].results[0]);
      const raced = await findRecorded();
      if (
        raced &&
        matches(raced) &&
        installed(raced) &&
        raced.expires_at > createdAt
      )
        return credentialOperationRecord(raced);
      throw new SyncError("temporarily_unavailable");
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
          "SELECT o.device_id, o.purpose, o.operation_id, o.credential_digest, o.credential_revision, o.recovery_key_revision, o.created_at, o.expires_at FROM device_credential_operations o JOIN devices v ON v.device_id = o.device_id WHERE o.device_id = ?1 AND v.owner_id = ?2 AND o.purpose = ?3 AND o.operation_id = ?4 AND v.credential_digest = o.credential_digest AND v.credential_revision = o.credential_revision AND v.recovery_key_revision = o.recovery_key_revision AND o.expires_at > ?5",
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

import { SyncError } from "../../../packages/sync-contract/contract.mjs";
import {
  E2EE_STORAGE_LIMITS,
  deviceRecord,
  requireDeviceId,
  requireDigestBytes,
  requirePublicKey,
  requireTimestamp,
  storageError,
} from "./e2ee-data.mjs";

const deviceColumns =
  "device_id, owner_id, key_algorithm, public_key_crv, public_key_x, public_key_y, recovery_public_key_crv, recovery_public_key_x, recovery_public_key_y, state, credential_digest, credential_expires_at, grace_credential_digest, grace_expires_at, registration_recovery_digest, credential_revision, recovery_key_revision, created_at, activated_at, revoked_at, revoked_at_key_version";

function samePublicKey(row, publicKey) {
  return (
    row.public_key_crv === publicKey.crv &&
    row.public_key_x === publicKey.x &&
    row.public_key_y === publicKey.y
  );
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
      const count = await db
        .prepare(
          "SELECT COUNT(*) AS count FROM devices WHERE owner_id = ?1 AND state <> 'revoked'",
        )
        .bind(ownerId)
        .first();
      if (!count) throw new SyncError("not_found");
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
  };
}

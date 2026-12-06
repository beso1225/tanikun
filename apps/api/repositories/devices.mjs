import { SyncError } from "../../../packages/sync-contract/contract.mjs";
import {
  E2EE_STORAGE_LIMITS,
  deviceCredentialRecord,
  deviceRecord,
  publicKeyFromColumns,
  requireChallenge,
  requireChallengeId,
  requireDeviceId,
  requireDigestBytes,
  requireFixedBytes,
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

  // Registration is the only operation that creates a row, and it always
  // creates a pending row. Re-presenting the same device identifier and public
  // key returns the existing row without re-issuing anything; a different key
  // under the same identifier is a device_key_conflict. The route layer owns
  // the credential and bootstrap-secret policy: this primitive only reports
  // whether it inserted a row.
  async function registerPendingRow({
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
          .prepare(`SELECT ${deviceColumns} FROM devices WHERE device_id = ?1`)
          .bind(deviceId),
      ]);
    } catch (error) {
      throw storageError(error);
    }
    if (results[0].meta.changes === 1)
      return {
        device: deviceRecord(results[1].results[0]),
        created: true,
      };
    const existing = results[1].results[0];
    if (existing) {
      if (existing.owner_id !== ownerId) throw new SyncError("not_found");
      if (!samePublicKey(existing, key))
        throw new SyncError("device_key_conflict");
      return { device: deviceRecord(existing), created: false };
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
  }

  async function readCredentialRow(ownerId, deviceId) {
    requireDeviceId(deviceId);
    const row = await findRow(ownerId, deviceId);
    return row ? deviceCredentialRecord(row) : null;
  }

  // Durable committed renewal/recovery operation identity. The pending
  // candidate slot can be replaced or expire; this ledger keeps the exact
  // installed operation id bound to its purpose, credential digest, installed
  // revisions, and read-back deadline. Lifecycle transitions remain #207.
  // #207 composes these statements into its confirm batch. The CAS checks
  // the staged candidate's operation ID, purpose, digest, session, revisions,
  // and expiry, advances credential_revision exactly once, records the
  // winner on the device, deletes the staging rows, and writes the committed
  // operation row. A zero-row CAS or insert aborts the whole batch.
  function credentialCandidateInstallationStatements({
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
  }

  return {
    credentialCandidateInstallationStatements,

    // Compatibility projection for callers that only need the row.
    async createPendingDevice(arguments_) {
      return (await registerPendingRow(arguments_)).device;
    },

    registerPendingDevice: registerPendingRow,

    // The browser writes its bootstrap recovery secret to IndexedDB before the
    // first request. A lost first response is recovered once with that secret
    // while the row is still pending and never approved. Clearing the digest
    // in the same conditional update makes the proof single-use even under a
    // concurrent retry.
    async installRegistrationCredential({
      ownerId,
      deviceId,
      expectedRegistrationRecoveryDigest,
      credentialDigest,
      credentialExpiresAt,
    }) {
      requireDeviceId(deviceId);
      const expected = requireDigestBytes(
        expectedRegistrationRecoveryDigest,
        "registration_recovery_digest",
      );
      const digest = requireDigestBytes(credentialDigest, "credential_digest");
      const current = requireTimestamp(now());
      const expiresAt = requireTimestamp(credentialExpiresAt);
      if (expiresAt <= current) throw new SyncError("malformed_request");
      let result;
      try {
        result = await db
          .prepare(
            "UPDATE devices SET credential_digest = ?3, credential_expires_at = ?4, registration_recovery_digest = NULL WHERE device_id = ?1 AND owner_id = ?2 AND state = 'pending' AND activated_at IS NULL AND registration_recovery_digest = ?5",
          )
          .bind(deviceId, ownerId, digest, expiresAt, expected)
          .run();
      } catch (error) {
        throw storageError(error);
      }
      const row = await requireDevice(ownerId, deviceId);
      return {
        updated: result.meta.changes === 1,
        device: deviceRecord(row),
      };
    },

    // Credential and recovery-key digests stay internal to the Worker. The
    // route compares a presented opaque credential with these values and never
    // stores, logs, or returns the secret itself.
    async findDeviceCredentials(ownerId, deviceId) {
      return readCredentialRow(ownerId, deviceId);
    },

    // One pending candidate per (device, purpose). A second options call
    // replaces it and therefore invalidates the older operation id; every
    // candidate binds the account session and both monotonic revisions.
    async stageCredentialCandidate({
      ownerId,
      deviceId,
      purpose,
      operationId,
      credentialDigest,
      sessionDigest,
      expiresAt,
    }) {
      requireDeviceId(deviceId);
      if (purpose !== "renewal" && purpose !== "recovery")
        throw new SyncError("malformed_request");
      requireOperationId(operationId);
      const digest = requireDigestBytes(credentialDigest, "credential_digest");
      const session = requireDigestBytes(sessionDigest, "session_digest");
      const current = requireTimestamp(now());
      const expiry = requireTimestamp(expiresAt);
      if (
        expiry !==
        current + E2EE_STORAGE_LIMITS.credentialCandidateLifetimeMs
      )
        throw new SyncError("malformed_request");
      const device = await readCredentialRow(ownerId, deviceId);
      if (!device) throw new SyncError("not_found");
      if (device.state === "pending") throw new SyncError("device_pending");
      if (device.credentialExpiresAt <= current)
        throw new SyncError("device_session_invalid");
      try {
        await db
          .prepare(
            "INSERT OR REPLACE INTO device_credential_candidates (device_id, purpose, operation_id, credential_digest, session_digest, credential_revision, recovery_key_revision, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
          )
          .bind(
            deviceId,
            purpose,
            operationId,
            digest,
            session,
            device.credentialRevision,
            device.recoveryKeyRevision,
            current,
            expiry,
          )
          .run();
      } catch (error) {
        throw storageError(error);
      }
      return {
        deviceId,
        purpose,
        operationId,
        credentialRevision: device.credentialRevision,
        recoveryKeyRevision: device.recoveryKeyRevision,
        expiresAt: expiry,
      };
    },

    // One live recovery challenge per device. Replacing it deletes the
    // previous unconsumed challenge in the same batch, so an older challenge
    // can never be verified after a newer options call.
    async stageRecoveryChallenge({
      ownerId,
      deviceId,
      challengeId,
      challenge,
      sessionDigest,
      expiresAt,
    }) {
      requireDeviceId(deviceId);
      requireChallengeId(challengeId);
      requireChallenge(challenge);
      const session = requireDigestBytes(sessionDigest, "session_digest");
      const challengeBytes = requireFixedBytes(
        challenge,
        32,
        "device_challenge",
      );
      const current = requireTimestamp(now());
      const expiry = requireTimestamp(expiresAt);
      if (expiry !== current + E2EE_STORAGE_LIMITS.recoveryChallengeLifetimeMs)
        throw new SyncError("malformed_request");
      const device = await readCredentialRow(ownerId, deviceId);
      if (!device) throw new SyncError("not_found");
      if (device.state === "pending") throw new SyncError("device_pending");
      let results;
      try {
        results = await db.batch([
          db
            .prepare(
              "DELETE FROM device_recovery_challenges WHERE device_id = ?1 AND consumed_at IS NULL",
            )
            .bind(deviceId),
          db
            .prepare(
              "INSERT INTO device_recovery_challenges (challenge_id, device_id, purpose, challenge, session_digest, credential_revision, recovery_key_revision, created_at, expires_at) SELECT ?2, v.device_id, 'recovery', ?3, ?4, v.credential_revision, v.recovery_key_revision, ?5, ?6 FROM devices v WHERE v.device_id = ?1 AND v.owner_id = ?7 AND v.state <> 'pending'",
            )
            .bind(
              deviceId,
              challengeId,
              challengeBytes,
              session,
              current,
              expiry,
              ownerId,
            ),
          db
            .prepare(
              "UPDATE devices SET credential_revision = NULL WHERE device_id = ?1 AND changes() = 0",
            )
            .bind(deviceId),
        ]);
      } catch (error) {
        const detail = `${error?.message ?? ""} ${error?.cause?.message ?? ""}`;
        if (
          detail.includes(
            "NOT NULL constraint failed: devices.credential_revision",
          )
        )
          throw new SyncError("credential_rotation_stale");
        throw storageError(error);
      }
      if (results[1].meta.changes !== 1)
        throw new SyncError("credential_rotation_stale");
      return {
        challengeId,
        deviceId,
        credentialRevision: device.credentialRevision,
        recoveryKeyRevision: device.recoveryKeyRevision,
        expiresAt: expiry,
      };
    },

    async findRecoveryChallenge(ownerId, deviceId, challengeId) {
      requireDeviceId(deviceId);
      requireChallengeId(challengeId);
      let row;
      try {
        row = await db
          .prepare(
            "SELECT c.challenge_id, c.device_id, c.challenge, c.session_digest, c.credential_revision, c.recovery_key_revision, c.created_at, c.expires_at, c.consumed_at FROM device_recovery_challenges c JOIN devices v ON v.device_id = c.device_id WHERE c.challenge_id = ?1 AND c.device_id = ?2 AND v.owner_id = ?3",
          )
          .bind(challengeId, deviceId, ownerId)
          .first();
      } catch (error) {
        throw storageError(error);
      }
      if (!row) return null;
      return {
        challengeId: row.challenge_id,
        deviceId: row.device_id,
        challenge: new Uint8Array(row.challenge),
        sessionDigest: new Uint8Array(row.session_digest),
        credentialRevision: row.credential_revision,
        recoveryKeyRevision: row.recovery_key_revision,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        consumedAt: row.consumed_at ?? null,
      };
    },

    // A failed signature still consumes the challenge. The conditional update
    // is the one-time-use rule; a second caller can never present it again.
    async consumeRecoveryChallenge({ ownerId, deviceId, challengeId }) {
      requireDeviceId(deviceId);
      requireChallengeId(challengeId);
      const current = requireTimestamp(now());
      try {
        const result = await db
          .prepare(
            "UPDATE device_recovery_challenges SET consumed_at = ?3 WHERE challenge_id = ?1 AND device_id = ?2 AND consumed_at IS NULL AND expires_at > ?3 AND EXISTS (SELECT 1 FROM devices v WHERE v.device_id = ?2 AND v.owner_id = ?4)",
          )
          .bind(challengeId, deviceId, current, ownerId)
          .run();
        return result.meta.changes === 1;
      } catch (error) {
        throw storageError(error);
      }
    },

    // Consume a verified challenge and stage the pending recovery candidate in
    // one batch. The consume is conditional on the owner, device, session, and
    // both revisions, so a concurrent verify has exactly one winner. A zero-row
    // consume aborts the batch before the candidate is written.
    async stageRecoveryCandidate({
      ownerId,
      deviceId,
      challengeId,
      recoveryId,
      credentialDigest,
      sessionDigest,
      expectedCredentialRevision,
      expectedRecoveryKeyRevision,
      expiresAt,
    }) {
      requireDeviceId(deviceId);
      requireChallengeId(challengeId);
      requireOperationId(recoveryId);
      const digest = requireDigestBytes(credentialDigest, "credential_digest");
      const session = requireDigestBytes(sessionDigest, "session_digest");
      if (
        !Number.isSafeInteger(expectedCredentialRevision) ||
        expectedCredentialRevision < 0 ||
        !Number.isSafeInteger(expectedRecoveryKeyRevision) ||
        expectedRecoveryKeyRevision < 0
      )
        throw new SyncError("malformed_request");
      const current = requireTimestamp(now());
      const expiry = requireTimestamp(expiresAt);
      if (
        expiry !==
        current + E2EE_STORAGE_LIMITS.credentialCandidateLifetimeMs
      )
        throw new SyncError("malformed_request");
      let results;
      try {
        results = await db.batch([
          db
            .prepare(
              "UPDATE device_recovery_challenges SET consumed_at = ?5 WHERE challenge_id = ?1 AND device_id = ?2 AND consumed_at IS NULL AND expires_at > ?5 AND session_digest = ?3 AND credential_revision = ?4 AND recovery_key_revision = ?6 AND EXISTS (SELECT 1 FROM devices v WHERE v.device_id = ?2 AND v.owner_id = ?7)",
            )
            .bind(
              challengeId,
              deviceId,
              session,
              expectedCredentialRevision,
              current,
              expectedRecoveryKeyRevision,
              ownerId,
            ),
          db
            .prepare(
              "UPDATE devices SET credential_revision = NULL WHERE device_id = ?1 AND changes() = 0",
            )
            .bind(deviceId),
          db
            .prepare(
              "INSERT OR REPLACE INTO device_credential_candidates (device_id, purpose, operation_id, credential_digest, session_digest, credential_revision, recovery_key_revision, created_at, expires_at) SELECT v.device_id, 'recovery', ?2, ?3, ?4, v.credential_revision, v.recovery_key_revision, ?5, ?6 FROM devices v WHERE v.device_id = ?1 AND v.owner_id = ?7",
            )
            .bind(
              deviceId,
              recoveryId,
              digest,
              session,
              current,
              expiry,
              ownerId,
            ),
          db
            .prepare(
              "UPDATE devices SET credential_revision = NULL WHERE device_id = ?1 AND changes() = 0",
            )
            .bind(deviceId),
        ]);
      } catch (error) {
        const detail = `${error?.message ?? ""} ${error?.cause?.message ?? ""}`;
        if (
          detail.includes(
            "NOT NULL constraint failed: devices.credential_revision",
          )
        )
          throw new SyncError("device_recovery_failed");
        throw storageError(error);
      }
      if (results[0].meta.changes !== 1)
        throw new SyncError("device_recovery_failed");
      return {
        recoveryId,
        deviceId,
        credentialRevision: expectedCredentialRevision,
        recoveryKeyRevision: expectedRecoveryKeyRevision,
        expiresAt: expiry,
      };
    },

    // Install a confirmed renewal or recovery candidate. The primitive is the
    // existing double-CAS batch: it advances credential_revision exactly once,
    // moves the previous credential to a ten-minute grace slot, deletes the
    // staging rows, and writes the committed operation ledger row. A zero-row
    // CAS aborts the batch through the NULL revision guard, which the route
    // maps to credential_rotation_stale.
    async installCredentialCandidate(arguments_) {
      const installation =
        credentialCandidateInstallationStatements(arguments_);
      try {
        await db.batch(installation.statements);
      } catch (error) {
        const detail = `${error?.message ?? ""} ${error?.cause?.message ?? ""}`;
        if (
          detail.includes(
            "NOT NULL constraint failed: devices.credential_revision",
          )
        )
          throw new SyncError("credential_rotation_stale");
        throw storageError(error);
      }
      const row = await requireDevice(arguments_.ownerId, arguments_.deviceId);
      return {
        device: deviceRecord(row),
        revision: installation.revision,
        readBackExpiresAt: installation.readBackExpiresAt,
      };
    },

    async findRecoveryKeyOperation(operationId) {
      requireOperationId(operationId);
      let row;
      try {
        row = await db
          .prepare(
            "SELECT operation_id, device_id, recovery_public_key_crv, recovery_public_key_x, recovery_public_key_y, credential_revision, created_at FROM device_recovery_key_operations WHERE operation_id = ?1",
          )
          .bind(operationId)
          .first();
      } catch (error) {
        throw storageError(error);
      }
      if (!row) return null;
      return {
        operationId: row.operation_id,
        deviceId: row.device_id,
        recoveryPublicKey: publicKeyFromColumns(row, "recovery_public_key"),
        credentialRevision: row.credential_revision,
        createdAt: row.created_at,
      };
    },

    // Recovery-key replacement CASes the current credential revision and the
    // recovery-key revision, then replaces the recovery public key, advances
    // recovery_key_revision, and deletes every pending challenge and candidate
    // in the same batch. Because candidates bind both revisions, a pending
    // renewal candidate is invalidated too and must restart.
    async replaceRecoveryKey({
      ownerId,
      deviceId,
      operationId,
      recoveryPublicKey,
      expectedCredentialRevision,
      expectedRecoveryKeyRevision,
      credentialDigest,
    }) {
      requireDeviceId(deviceId);
      requireOperationId(operationId);
      const key = requirePublicKey(recoveryPublicKey, "recovery_public_key");
      const digest = requireDigestBytes(credentialDigest, "credential_digest");
      if (
        !Number.isSafeInteger(expectedCredentialRevision) ||
        expectedCredentialRevision < 0 ||
        !Number.isSafeInteger(expectedRecoveryKeyRevision) ||
        expectedRecoveryKeyRevision < 0
      )
        throw new SyncError("malformed_request");
      const current = requireTimestamp(now());
      const revision = expectedRecoveryKeyRevision + 1;
      let results;
      try {
        results = await db.batch([
          db
            .prepare(
              "UPDATE devices SET recovery_public_key_crv = 'P-256', recovery_public_key_x = ?4, recovery_public_key_y = ?5, recovery_key_revision = recovery_key_revision + 1 WHERE device_id = ?1 AND owner_id = ?2 AND credential_digest = ?3 AND credential_revision = ?6 AND recovery_key_revision = ?7 AND credential_expires_at > ?8 AND state <> 'pending'",
            )
            .bind(
              deviceId,
              ownerId,
              digest,
              key.x,
              key.y,
              expectedCredentialRevision,
              expectedRecoveryKeyRevision,
              current,
            ),
          db
            .prepare(
              "UPDATE devices SET credential_revision = NULL WHERE device_id = ?1 AND changes() = 0",
            )
            .bind(deviceId),
          db
            .prepare(
              "DELETE FROM device_recovery_challenges WHERE device_id = ?1",
            )
            .bind(deviceId),
          db
            .prepare(
              "DELETE FROM device_credential_candidates WHERE device_id = ?1",
            )
            .bind(deviceId),
          db
            .prepare(
              "INSERT INTO device_recovery_key_operations (operation_id, device_id, recovery_public_key_crv, recovery_public_key_x, recovery_public_key_y, credential_revision, created_at) SELECT ?2, ?1, 'P-256', ?3, ?4, ?5, ?6 FROM devices v WHERE v.device_id = ?1 AND v.owner_id = ?7 AND v.recovery_key_revision = ?8",
            )
            .bind(
              deviceId,
              operationId,
              key.x,
              key.y,
              expectedCredentialRevision,
              current,
              ownerId,
              revision,
            ),
          db
            .prepare(
              "UPDATE devices SET credential_revision = NULL WHERE device_id = ?1 AND changes() <> 1",
            )
            .bind(deviceId),
        ]);
      } catch (error) {
        throw storageError(error, [
          ["UNIQUE constraint", "device_key_conflict"],
          ["NOT NULL constraint", "credential_rotation_stale"],
        ]);
      }
      if (results[0].meta.changes !== 1)
        throw new SyncError("credential_rotation_stale");
      const row = await requireDevice(ownerId, deviceId);
      return {
        device: deviceRecord(row),
        recoveryKeyRevision: revision,
      };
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

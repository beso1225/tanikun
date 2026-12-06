import { SyncError } from "../../../packages/sync-contract/contract.mjs";
import { AUTH_STORAGE_LIMITS } from "./auth-data.mjs";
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

function optionalDigest(value) {
  return value === null || value === undefined ? null : new Uint8Array(value);
}

function viewDeviceRecord(row) {
  return {
    deviceId: row.device_id,
    createdAt: row.created_at,
    state: row.state,
    activatedAt: row.activated_at ?? null,
    revokedAt: row.revoked_at ?? null,
    credentialExpiresAt: row.credential_expires_at,
    credentialRevision: row.credential_revision,
    graceExpiresAt: row.grace_expires_at ?? null,
    credentialDigest: new Uint8Array(row.credential_digest),
    graceCredentialDigest: optionalDigest(row.grace_credential_digest),
  };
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

  // Same-batch session guards. Phase 5 permits an admitted request to finish
  // after a concurrent revocation for non-auth work, but an auth mutation
  // rechecks the live session in the same D1 batch as its write. A missing,
  // revoked, or expired session is `unauthorized`; a stale recent-auth window
  // is `recent_auth_required`; only then is the failure stale device state.
  async function readSessionGuard(ownerId, sessionDigest) {
    if (sessionDigest === undefined || sessionDigest === null) return null;
    const session = requireDigestBytes(sessionDigest, "session_digest");
    let row;
    try {
      row = await db
        .prepare(
          "SELECT revoked_at, expires_at, idle_expires_at, recent_auth_at FROM sessions WHERE digest = ?1 AND user_id = ?2",
        )
        .bind(session, ownerId)
        .first();
    } catch (error) {
      throw storageError(error);
    }
    return { session, row };
  }

  async function assertLiveSession(ownerId, sessionDigest, current, options) {
    if (sessionDigest === undefined || sessionDigest === null) return;
    const guard = await readSessionGuard(ownerId, sessionDigest);
    const row = guard?.row;
    if (
      !row ||
      row.revoked_at !== null ||
      row.expires_at <= current ||
      row.idle_expires_at <= current
    )
      throw new SyncError("unauthorized");
    if (
      options?.requireRecentAuth === true &&
      (row.recent_auth_at === null ||
        row.recent_auth_at <= current - AUTH_STORAGE_LIMITS.recentAuthWindowMs)
    )
      throw new SyncError("recent_auth_required");
  }

  async function diagnoseMutationGuard({
    ownerId,
    sessionDigest,
    current,
    requireRecentAuth = false,
  }) {
    // A dead session or stale recent-auth window is not stale device state.
    await assertLiveSession(ownerId, sessionDigest, current, {
      requireRecentAuth,
    });
    throw new SyncError("credential_rotation_stale");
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
    sessionDigest,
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
    const session =
      sessionDigest === undefined
        ? null
        : requireDigestBytes(sessionDigest, "session_digest");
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
            "INSERT INTO devices (device_id, owner_id, key_algorithm, public_key_crv, public_key_x, public_key_y, recovery_public_key_crv, recovery_public_key_x, recovery_public_key_y, state, credential_digest, credential_expires_at, registration_recovery_digest, credential_revision, recovery_key_revision, created_at) SELECT ?1, u.id, 'ECDH-P-256', 'P-256', ?2, ?3, 'P-256', ?4, ?5, 'pending', ?6, ?7, ?8, 0, 0, ?9 FROM users u WHERE u.id = ?10 AND (SELECT COUNT(*) FROM devices d WHERE d.owner_id = ?10 AND d.state <> 'revoked') < ?11 AND NOT EXISTS (SELECT 1 FROM devices d2 WHERE d2.device_id = ?1) AND (?12 IS NULL OR EXISTS (SELECT 1 FROM sessions s WHERE s.digest = ?12 AND s.user_id = u.id AND s.revoked_at IS NULL AND s.expires_at > ?9 AND s.idle_expires_at > ?9))",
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
            session,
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
    // The insert can also lose to a concurrent registration or to the live
    // session guard. Distinguish the revoked-session case from a transient
    // race; the caller may retry the latter.
    await assertLiveSession(ownerId, session, createdAt);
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
  // revisions, and read-back deadline. #207 composes these statements into its
  // confirm batch. The CAS checks the staged candidate's operation ID, purpose,
  // digest, session, revisions, and expiry, advances credential_revision
  // exactly once, records the winner on the device, deletes the staging rows,
  // and writes the committed operation row. A zero-row CAS or insert aborts the
  // whole batch. The same update also rechecks the live session (and recent
  // auth when the route requires it), so a revoked session cannot install a
  // credential after admission.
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
    requireRecentAuth = false,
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
    const recentPredicate = requireRecentAuth
      ? ` AND s.recent_auth_at > ?8 - ${AUTH_STORAGE_LIMITS.recentAuthWindowMs}`
      : "";
    const sessionPredicate = ` AND EXISTS (SELECT 1 FROM sessions s WHERE s.digest = ?7 AND s.user_id = ?2 AND s.revoked_at IS NULL AND s.expires_at > ?8 AND s.idle_expires_at > ?8${recentPredicate})`;
    // A renewal may only install while the presented current credential is
    // still unexpired. Recovery exists precisely because the old credential can
    // already be expired, so it does not carry this predicate.
    const predecessorPredicate =
      purpose === "renewal" ? " AND credential_expires_at > ?8" : "";
    const statements = [
      db
        .prepare(
          `UPDATE devices SET credential_digest = ?12, grace_credential_digest = credential_digest, grace_expires_at = ?9, credential_expires_at = ?10, credential_revision = credential_revision + 1, last_credential_operation_id = ?6, last_credential_operation_purpose = ?5, last_credential_operation_expires_at = ?11 WHERE device_id = ?1 AND owner_id = ?2 AND credential_revision = ?3 AND recovery_key_revision = ?4 AND EXISTS (SELECT 1 FROM device_credential_candidates c WHERE c.device_id = ?1 AND c.purpose = ?5 AND c.operation_id = ?6 AND c.credential_digest = ?12 AND c.credential_revision = ?3 AND c.recovery_key_revision = ?4 AND c.session_digest = ?7 AND c.expires_at > ?8)${predecessorPredicate}${sessionPredicate}`,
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
      // Return the committed projection from the same batch/view that wrote it,
      // so a concurrent operation cannot make the response use a newer or
      // older device snapshot than the one this CAS installed.
      db
        .prepare(
          `SELECT ${deviceColumns} FROM devices WHERE device_id = ?1 AND owner_id = ?2`,
        )
        .bind(deviceId, ownerId),
    ];
    return {
      statements,
      installIndex: 0,
      deviceIndex: statements.length - 1,
      revision,
      createdAt: current,
      graceExpiresAt: graceExpiry,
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
      sessionDigest,
    }) {
      requireDeviceId(deviceId);
      const expected = requireDigestBytes(
        expectedRegistrationRecoveryDigest,
        "registration_recovery_digest",
      );
      const digest = requireDigestBytes(credentialDigest, "credential_digest");
      const session =
        sessionDigest === undefined
          ? null
          : requireDigestBytes(sessionDigest, "session_digest");
      const current = requireTimestamp(now());
      const expiresAt = requireTimestamp(credentialExpiresAt);
      if (expiresAt <= current) throw new SyncError("malformed_request");
      let result;
      try {
        result = await db
          .prepare(
            "UPDATE devices SET credential_digest = ?3, credential_expires_at = ?4, registration_recovery_digest = NULL, credential_revision = credential_revision + 1 WHERE device_id = ?1 AND owner_id = ?2 AND state = 'pending' AND activated_at IS NULL AND registration_recovery_digest = ?5 AND (?6 IS NULL OR EXISTS (SELECT 1 FROM sessions s WHERE s.digest = ?6 AND s.user_id = ?2 AND s.revoked_at IS NULL AND s.expires_at > ?7 AND s.idle_expires_at > ?7))",
          )
          .bind(
            deviceId,
            ownerId,
            digest,
            expiresAt,
            expected,
            session,
            current,
          )
          .run();
      } catch (error) {
        throw storageError(error);
      }
      const row = await readCredentialRow(ownerId, deviceId);
      if (result.meta.changes !== 1)
        await assertLiveSession(ownerId, session, current);
      return {
        updated: result.meta.changes === 1,
        device: row,
      };
    },

    // Completion acknowledgement. A device-identified request that proves the
    // current credential (the idempotent re-registration, or any later
    // authenticated device route) clears the retained bootstrap digest. The
    // digest is never useful after the installed credential has been proven.
    async clearRegistrationRecoveryDigest({
      ownerId,
      deviceId,
      credentialDigest,
      sessionDigest,
    }) {
      requireDeviceId(deviceId);
      const digest = requireDigestBytes(credentialDigest, "credential_digest");
      const session = requireDigestBytes(sessionDigest, "session_digest");
      const current = requireTimestamp(now());
      let result;
      try {
        result = await db
          .prepare(
            "UPDATE devices SET registration_recovery_digest = NULL WHERE device_id = ?1 AND owner_id = ?2 AND credential_digest = ?3 AND state = 'pending' AND activated_at IS NULL AND registration_recovery_digest IS NOT NULL AND credential_expires_at > ?4 AND EXISTS (SELECT 1 FROM sessions s WHERE s.digest = ?5 AND s.user_id = ?2 AND s.revoked_at IS NULL AND s.expires_at > ?4 AND s.idle_expires_at > ?4)",
          )
          .bind(deviceId, ownerId, digest, current, session)
          .run();
      } catch (error) {
        throw storageError(error);
      }
      const row = await readCredentialRow(ownerId, deviceId);
      if (result.meta.changes !== 1)
        await assertLiveSession(ownerId, session, current);
      const acknowledged =
        row !== null &&
        row.state === "pending" &&
        sameBytes(row.credentialDigest, digest) &&
        row.registrationRecoveryDigest === null;
      return {
        updated: result.meta.changes === 1,
        acknowledged,
        device: row,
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
    // candidate binds the account session and both monotonic revisions. The
    // insert is guarded against the live owner, both expected revisions, the
    // authenticated current digest, and the unexpired credential, so a
    // rotation between admission and the write cannot leave an old
    // authorization attached to a newer device revision. The expiry is
    // derived from one clock sample and returned to the caller.
    async stageCredentialCandidate({
      ownerId,
      deviceId,
      purpose,
      operationId,
      credentialDigest,
      sessionDigest,
      expectedCredentialRevision,
      expectedRecoveryKeyRevision,
      expectedCredentialDigest,
      requireRecentAuth = false,
    }) {
      requireDeviceId(deviceId);
      if (purpose !== "renewal" && purpose !== "recovery")
        throw new SyncError("malformed_request");
      requireOperationId(operationId);
      const digest = requireDigestBytes(credentialDigest, "credential_digest");
      const session = requireDigestBytes(sessionDigest, "session_digest");
      const authenticatedDigest = requireDigestBytes(
        expectedCredentialDigest,
        "credential_digest",
      );
      if (
        !Number.isSafeInteger(expectedCredentialRevision) ||
        expectedCredentialRevision < 0 ||
        !Number.isSafeInteger(expectedRecoveryKeyRevision) ||
        expectedRecoveryKeyRevision < 0
      )
        throw new SyncError("malformed_request");
      const createdAt = requireTimestamp(now());
      const expiresAt =
        createdAt + E2EE_STORAGE_LIMITS.credentialCandidateLifetimeMs;
      const recentPredicate = requireRecentAuth
        ? ` AND s.recent_auth_at > ?8 - ${AUTH_STORAGE_LIMITS.recentAuthWindowMs}`
        : "";
      let results;
      try {
        results = await db.batch([
          db
            .prepare(
              `INSERT OR REPLACE INTO device_credential_candidates (device_id, purpose, operation_id, credential_digest, session_digest, credential_revision, recovery_key_revision, created_at, expires_at) SELECT v.device_id, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9 FROM devices v WHERE v.device_id = ?1 AND v.owner_id = ?10 AND v.state <> 'pending' AND v.credential_revision = ?6 AND v.recovery_key_revision = ?7 AND v.credential_digest = ?11 AND v.credential_expires_at > ?8 AND EXISTS (SELECT 1 FROM sessions s WHERE s.digest = ?5 AND s.user_id = ?10 AND s.revoked_at IS NULL AND s.expires_at > ?8 AND s.idle_expires_at > ?8${recentPredicate})`,
            )
            .bind(
              deviceId,
              purpose,
              operationId,
              digest,
              session,
              expectedCredentialRevision,
              expectedRecoveryKeyRevision,
              createdAt,
              expiresAt,
              ownerId,
              authenticatedDigest,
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
          throw await diagnoseMutationGuard({
            ownerId,
            sessionDigest: session,
            current: createdAt,
            requireRecentAuth,
          });
        throw storageError(error);
      }
      if (results[0].meta.changes !== 1)
        throw await diagnoseMutationGuard({
          ownerId,
          sessionDigest: session,
          current: createdAt,
          requireRecentAuth,
        });
      return {
        deviceId,
        purpose,
        operationId,
        credentialRevision: expectedCredentialRevision,
        recoveryKeyRevision: expectedRecoveryKeyRevision,
        createdAt,
        expiresAt,
      };
    },

    // One live recovery challenge per device. Replacing it deletes the
    // previous unconsumed challenge in the same batch, so an older challenge
    // can never be verified after a newer options call. The insert is guarded
    // on the live device revisions so a credential change between admission
    // and the write fails the batch instead of staging an old authorization.
    async stageRecoveryChallenge({
      ownerId,
      deviceId,
      challengeId,
      challenge,
      sessionDigest,
      expectedCredentialRevision,
      expectedRecoveryKeyRevision,
      requireRecentAuth = true,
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
      if (
        !Number.isSafeInteger(expectedCredentialRevision) ||
        expectedCredentialRevision < 0 ||
        !Number.isSafeInteger(expectedRecoveryKeyRevision) ||
        expectedRecoveryKeyRevision < 0
      )
        throw new SyncError("malformed_request");
      const createdAt = requireTimestamp(now());
      const expiresAt =
        createdAt + E2EE_STORAGE_LIMITS.recoveryChallengeLifetimeMs;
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
              `INSERT INTO device_recovery_challenges (challenge_id, device_id, purpose, challenge, session_digest, credential_revision, recovery_key_revision, created_at, expires_at) SELECT ?2, v.device_id, 'recovery', ?3, ?4, v.credential_revision, v.recovery_key_revision, ?5, ?6 FROM devices v WHERE v.device_id = ?1 AND v.owner_id = ?7 AND v.state <> 'pending' AND v.credential_revision = ?8 AND v.recovery_key_revision = ?9 AND EXISTS (SELECT 1 FROM sessions s WHERE s.digest = ?4 AND s.user_id = ?7 AND s.revoked_at IS NULL AND s.expires_at > ?5 AND s.idle_expires_at > ?5${requireRecentAuth ? ` AND s.recent_auth_at > ?5 - ${AUTH_STORAGE_LIMITS.recentAuthWindowMs}` : ""})`,
            )
            .bind(
              deviceId,
              challengeId,
              challengeBytes,
              session,
              createdAt,
              expiresAt,
              ownerId,
              expectedCredentialRevision,
              expectedRecoveryKeyRevision,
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
          throw await diagnoseMutationGuard({
            ownerId,
            sessionDigest: session,
            current: createdAt,
            requireRecentAuth,
          });
        throw storageError(error);
      }
      if (results[1].meta.changes !== 1)
        throw await diagnoseMutationGuard({
          ownerId,
          sessionDigest: session,
          current: createdAt,
          requireRecentAuth,
        });
      return {
        challengeId,
        deviceId,
        credentialRevision: expectedCredentialRevision,
        recoveryKeyRevision: expectedRecoveryKeyRevision,
        createdAt,
        expiresAt,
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
    async consumeRecoveryChallenge({
      ownerId,
      deviceId,
      challengeId,
      sessionDigest,
      requireRecentAuth = true,
    }) {
      requireDeviceId(deviceId);
      requireChallengeId(challengeId);
      const session = requireDigestBytes(sessionDigest, "session_digest");
      const current = requireTimestamp(now());
      let result;
      try {
        result = await db
          .prepare(
            `UPDATE device_recovery_challenges SET consumed_at = ?3 WHERE challenge_id = ?1 AND device_id = ?2 AND consumed_at IS NULL AND expires_at > ?3 AND EXISTS (SELECT 1 FROM devices v WHERE v.device_id = ?2 AND v.owner_id = ?4) AND EXISTS (SELECT 1 FROM sessions s WHERE s.digest = ?5 AND s.user_id = ?4 AND s.revoked_at IS NULL AND s.expires_at > ?3 AND s.idle_expires_at > ?3${requireRecentAuth ? ` AND s.recent_auth_at > ?3 - ${AUTH_STORAGE_LIMITS.recentAuthWindowMs}` : ""})`,
          )
          .bind(challengeId, deviceId, current, ownerId, session)
          .run();
      } catch (error) {
        throw storageError(error);
      }
      if (result.meta.changes === 1) return true;
      // A dead session or stale recent-auth window is not a missing challenge.
      await assertLiveSession(ownerId, session, current, { requireRecentAuth });
      return false;
    },

    // Consume a verified challenge and stage the pending recovery candidate in
    // one batch. The consume is conditional on the owner, device, session, and
    // both revisions, and the device must still be non-pending at those
    // revisions, so a concurrent verify or credential change has exactly one
    // winner. A zero-row consume aborts the batch before the candidate is
    // written. The candidate expiry comes from the staging sample.
    async stageRecoveryCandidate({
      ownerId,
      deviceId,
      challengeId,
      recoveryId,
      credentialDigest,
      sessionDigest,
      expectedCredentialRevision,
      expectedRecoveryKeyRevision,
      requireRecentAuth = true,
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
      const createdAt = requireTimestamp(now());
      const expiresAt =
        createdAt + E2EE_STORAGE_LIMITS.credentialCandidateLifetimeMs;
      let results;
      try {
        results = await db.batch([
          db
            .prepare(
              `UPDATE device_recovery_challenges SET consumed_at = ?5 WHERE challenge_id = ?1 AND device_id = ?2 AND consumed_at IS NULL AND expires_at > ?5 AND session_digest = ?3 AND credential_revision = ?4 AND recovery_key_revision = ?6 AND EXISTS (SELECT 1 FROM devices v WHERE v.device_id = ?2 AND v.owner_id = ?7 AND v.state <> 'pending' AND v.credential_revision = ?4 AND v.recovery_key_revision = ?6) AND EXISTS (SELECT 1 FROM sessions s WHERE s.digest = ?3 AND s.user_id = ?7 AND s.revoked_at IS NULL AND s.expires_at > ?5 AND s.idle_expires_at > ?5${requireRecentAuth ? ` AND s.recent_auth_at > ?5 - ${AUTH_STORAGE_LIMITS.recentAuthWindowMs}` : ""})`,
            )
            .bind(
              challengeId,
              deviceId,
              session,
              expectedCredentialRevision,
              createdAt,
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
              `INSERT OR REPLACE INTO device_credential_candidates (device_id, purpose, operation_id, credential_digest, session_digest, credential_revision, recovery_key_revision, created_at, expires_at) SELECT v.device_id, 'recovery', ?2, ?3, ?4, v.credential_revision, v.recovery_key_revision, ?5, ?6 FROM devices v WHERE v.device_id = ?1 AND v.owner_id = ?7 AND v.credential_revision = ?8 AND v.recovery_key_revision = ?9 AND EXISTS (SELECT 1 FROM sessions s WHERE s.digest = ?4 AND s.user_id = ?7 AND s.revoked_at IS NULL AND s.expires_at > ?5 AND s.idle_expires_at > ?5${requireRecentAuth ? ` AND s.recent_auth_at > ?5 - ${AUTH_STORAGE_LIMITS.recentAuthWindowMs}` : ""})`,
            )
            .bind(
              deviceId,
              recoveryId,
              digest,
              session,
              createdAt,
              expiresAt,
              ownerId,
              expectedCredentialRevision,
              expectedRecoveryKeyRevision,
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
        ) {
          await assertLiveSession(ownerId, session, createdAt, {
            requireRecentAuth,
          });
          throw new SyncError("device_recovery_failed");
        }
        throw storageError(error);
      }
      if (results[0].meta.changes !== 1) {
        await assertLiveSession(ownerId, session, createdAt, {
          requireRecentAuth,
        });
        throw new SyncError("device_recovery_failed");
      }
      return {
        recoveryId,
        deviceId,
        credentialRevision: expectedCredentialRevision,
        recoveryKeyRevision: expectedRecoveryKeyRevision,
        createdAt,
        expiresAt,
      };
    },

    // Install a confirmed renewal or recovery candidate. The primitive is the
    // existing double-CAS batch: it advances credential_revision exactly once,
    // moves the previous credential to a ten-minute grace slot, deletes the
    // staging rows, writes the committed operation ledger row, and rechecks the
    // live session. A zero-row CAS aborts the batch through the NULL revision
    // guard; a revoked or expired session is `unauthorized`, a stale recent
    // auth window is `recent_auth_required`, and only then is it stale device
    // state.
    async installCredentialCandidate(arguments_) {
      const installation =
        credentialCandidateInstallationStatements(arguments_);
      let results;
      try {
        results = await db.batch(installation.statements);
      } catch (error) {
        const detail = `${error?.message ?? ""} ${error?.cause?.message ?? ""}`;
        if (
          detail.includes(
            "NOT NULL constraint failed: devices.credential_revision",
          )
        )
          throw await diagnoseMutationGuard({
            ownerId: arguments_.ownerId,
            sessionDigest: arguments_.sessionDigest,
            current: installation.createdAt,
            requireRecentAuth: arguments_.requireRecentAuth === true,
          });
        throw storageError(error);
      }
      const row = results[installation.deviceIndex]?.results?.[0];
      if (!row) throw new SyncError("temporarily_unavailable");
      return {
        device: deviceRecord(row),
        revision: installation.revision,
        graceExpiresAt: installation.graceExpiresAt,
        readBackExpiresAt: installation.readBackExpiresAt,
      };
    },

    // One guarded view for the exact committed operation and the device
    // projection it authorized. The response body and the header classification
    // therefore come from the same row, not from an earlier route snapshot.
    async findCommittedCredentialOperationView({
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
      let row;
      try {
        row = await db
          .prepare(
            "SELECT o.operation_id, o.purpose, o.credential_digest AS operation_digest, o.credential_revision AS operation_revision, o.recovery_key_revision AS operation_key_revision, o.created_at AS operation_created_at, o.expires_at AS operation_expires_at, v.device_id, v.created_at, v.state, v.activated_at, v.revoked_at, v.credential_expires_at, v.credential_revision, v.grace_expires_at, v.credential_digest, v.grace_credential_digest FROM device_credential_operations o JOIN devices v ON v.device_id = o.device_id WHERE o.device_id = ?1 AND v.owner_id = ?2 AND o.purpose = ?3 AND o.operation_id = ?4 AND v.last_credential_operation_id = o.operation_id AND v.last_credential_operation_purpose = o.purpose AND v.last_credential_operation_expires_at = o.expires_at AND v.credential_digest = o.credential_digest AND v.credential_revision = o.credential_revision AND v.recovery_key_revision = o.recovery_key_revision AND o.expires_at > ?5",
          )
          .bind(deviceId, ownerId, purpose, operationId, current)
          .first();
      } catch (error) {
        throw storageError(error);
      }
      if (!row) return null;
      return {
        device: viewDeviceRecord(row),
        operation: {
          deviceId: row.device_id,
          purpose: row.purpose,
          operationId: row.operation_id,
          credentialDigest: new Uint8Array(row.operation_digest),
          credentialRevision: row.operation_revision,
          recoveryKeyRevision: row.operation_key_revision,
          createdAt: row.operation_created_at,
          expiresAt: row.operation_expires_at,
        },
      };
    },

    async findRecoveryKeyOperationView(ownerId, operationId) {
      requireOperationId(operationId);
      let row;
      try {
        row = await db
          .prepare(
            "SELECT o.operation_id, o.device_id, o.recovery_public_key_crv, o.recovery_public_key_x, o.recovery_public_key_y, o.credential_revision AS operation_revision, o.created_at AS operation_created_at, v.created_at, v.state, v.activated_at, v.revoked_at, v.credential_expires_at, v.credential_revision, v.grace_expires_at, v.credential_digest, v.grace_credential_digest FROM device_recovery_key_operations o JOIN devices v ON v.device_id = o.device_id WHERE o.operation_id = ?1 AND v.owner_id = ?2",
          )
          .bind(operationId, ownerId)
          .first();
      } catch (error) {
        throw storageError(error);
      }
      if (!row) return null;
      return {
        device: viewDeviceRecord({
          ...row,
          device_id: row.device_id,
        }),
        operation: {
          operationId: row.operation_id,
          deviceId: row.device_id,
          recoveryPublicKey: publicKeyFromColumns(row, "recovery_public_key"),
          credentialRevision: row.operation_revision,
          createdAt: row.operation_created_at,
        },
      };
    },

    async findRecoveryKeyOperation(ownerId, operationId) {
      requireOperationId(operationId);
      let row;
      try {
        row = await db
          .prepare(
            "SELECT o.operation_id, o.device_id, o.recovery_public_key_crv, o.recovery_public_key_x, o.recovery_public_key_y, o.credential_revision, o.created_at FROM device_recovery_key_operations o JOIN devices v ON v.device_id = o.device_id WHERE o.operation_id = ?1 AND v.owner_id = ?2",
          )
          .bind(operationId, ownerId)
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
    // in the same batch. The same batch rechecks the live session and the
    // recent-auth window. Because candidates bind both revisions, a pending
    // renewal candidate is invalidated too and must restart.
    async replaceRecoveryKey({
      ownerId,
      deviceId,
      operationId,
      recoveryPublicKey,
      expectedCredentialRevision,
      expectedRecoveryKeyRevision,
      credentialDigest,
      sessionDigest,
    }) {
      requireDeviceId(deviceId);
      requireOperationId(operationId);
      const key = requirePublicKey(recoveryPublicKey, "recovery_public_key");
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
      const revision = expectedRecoveryKeyRevision + 1;
      let results;
      try {
        results = await db.batch([
          db
            .prepare(
              `UPDATE devices SET recovery_public_key_crv = 'P-256', recovery_public_key_x = ?4, recovery_public_key_y = ?5, recovery_key_revision = recovery_key_revision + 1 WHERE device_id = ?1 AND owner_id = ?2 AND credential_digest = ?3 AND credential_revision = ?6 AND recovery_key_revision = ?7 AND credential_expires_at > ?8 AND state <> 'pending' AND EXISTS (SELECT 1 FROM sessions s WHERE s.digest = ?9 AND s.user_id = ?2 AND s.revoked_at IS NULL AND s.expires_at > ?8 AND s.idle_expires_at > ?8 AND s.recent_auth_at > ?8 - ${AUTH_STORAGE_LIMITS.recentAuthWindowMs})`,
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
              session,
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
        const detail = `${error?.message ?? ""} ${error?.cause?.message ?? ""}`;
        if (detail.includes("UNIQUE constraint"))
          throw new SyncError("device_key_conflict");
        if (detail.includes("NOT NULL constraint"))
          throw await diagnoseMutationGuard({
            ownerId,
            sessionDigest: session,
            current,
            requireRecentAuth: true,
          });
        throw storageError(error);
      }
      if (results[0].meta.changes !== 1)
        throw await diagnoseMutationGuard({
          ownerId,
          sessionDigest: session,
          current,
          requireRecentAuth: true,
        });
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

    // #208 key-state routes authenticate the device with the account-scoped
    // `X-Tanikun-Device` credential, not a path identifier. Only the current,
    // unexpired digest authenticates an ordinary key-state request; the
    // ten-minute grace predecessor is reserved for its exact renewal read-back.
    async findDeviceByCredentialDigest(ownerId, credentialDigest, current) {
      const digest = requireDigestBytes(credentialDigest, "credential_digest");
      const at = requireTimestamp(current ?? now());
      let row;
      try {
        row = await db
          .prepare(
            `SELECT ${deviceColumns} FROM devices WHERE owner_id = ?1 AND credential_digest = ?2 AND credential_expires_at > ?3`,
          )
          .bind(ownerId, digest, at)
          .first();
      } catch (error) {
        throw storageError(error);
      }
      return row ? deviceCredentialRecord(row) : null;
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

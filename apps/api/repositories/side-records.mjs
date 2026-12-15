import {
  SyncError,
  requireDocumentId,
} from "../../../packages/sync-contract/contract.mjs";
import {
  E2EE_STORAGE_LIMITS,
  bytesToBase64Url,
  confirmationIdentity,
  confirmationWire,
  membershipIdentity,
  membershipWire,
  pairingRecord,
  requireConfirmation,
  requireCount,
  requireDeviceId,
  requireDigestBytes,
  requireEpoch,
  requireGrantId,
  requireLimit,
  requireMembership,
  requirePairingId,
  requirePublicKey,
  requireRotationId,
  requireTimestamp,
  requireTransition,
  storageError,
  toBytes,
  transitionIdentity,
  transitionWire,
} from "./e2ee-data.mjs";

const membershipColumns =
  "document_id, key_version, device_id, public_key_crv, public_key_x, public_key_y, role, approver_device_id, pairing_id, mac, created_at";
const confirmationColumns =
  "document_id, key_version, device_id, public_key_crv, public_key_x, public_key_y, context, roster_hash, plaintext_cutoff_seq, plaintext_prefix_digest, mac, created_at";
const transitionColumns =
  "document_id, from_key_version, to_key_version, rotation_id, roster_hash_from, roster_hash_to, successor_key_commitment, mac_from, mac_to, created_at";
const pairingColumns =
  "pairing_id, document_id, owner_id, new_device_id, trusted_device_id, state, round, attempts, created_at, updated_at, expires_at, cancel_reason";
const snapshotColumns =
  "grant_id, pairing_id, document_id, owner_id, base_key_version, base_rotation_id, base_roster_hash, proposed_roster_hash, manifest, manifest_mac, proposed_roster, created_at, expires_at";

function snapshotRecord(row) {
  return {
    grantId: row.grant_id,
    pairingId: row.pairing_id,
    documentId: row.document_id,
    ownerId: row.owner_id,
    baseKeyVersion: row.base_key_version,
    baseRotationId: row.base_rotation_id,
    baseRosterHash: bytesToBase64Url(row.base_roster_hash),
    proposedRosterHash: bytesToBase64Url(row.proposed_roster_hash),
    manifest: new Uint8Array(row.manifest),
    manifestMac: bytesToBase64Url(row.manifest_mac),
    proposedRoster: new Uint8Array(row.proposed_roster),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

function assertDevicePublicKey(device, publicKey) {
  if (
    device.public_key_x !== publicKey.x ||
    device.public_key_y !== publicKey.y
  )
    throw new SyncError("device_key_conflict");
}

function sameBytes(left, right) {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function checkConfirmationState({
  keyState,
  epoch,
  record,
  device,
  requireActiveDevice,
}) {
  if (!epoch) throw new SyncError("epoch_unknown");
  if (epoch.closed_at !== null) throw new SyncError("epoch_superseded");
  if (!keyState) throw new SyncError("key_not_initialized");
  if (keyState.active_key_version !== record.key_version) {
    if (record.key_version < keyState.active_key_version)
      throw new SyncError("epoch_superseded");
    throw new SyncError("epoch_unknown");
  }
  if (!sameBytes(keyState.roster_hash, requireDigestBytes(record.roster_hash)))
    throw new SyncError("roster_mismatch");
  if (
    keyState.plaintext_cutoff_seq !== record.plaintext_cutoff_seq ||
    !sameBytes(
      keyState.plaintext_prefix_digest,
      requireDigestBytes(record.plaintext_prefix_digest),
    )
  )
    throw new SyncError("malformed_request");
  if (device.state === "revoked") throw new SyncError("device_revoked");
  if (requireActiveDevice && device.state !== "active")
    throw new SyncError("device_pending");
}

export function createE2eeSideRecordRepository(db, { now = Date.now } = {}) {
  async function ownedDocument(ownerId, documentId) {
    if (typeof ownerId !== "string" || ownerId.length === 0)
      throw new SyncError("unauthorized");
    requireDocumentId(documentId);
    const row = await db
      .prepare("SELECT id FROM documents WHERE id = ?1 AND owner_id = ?2")
      .bind(documentId, ownerId)
      .first();
    if (!row) throw new SyncError("not_found");
  }

  async function requireOwnedDevice(ownerId, deviceId) {
    requireDeviceId(deviceId);
    const row = await db
      .prepare(
        "SELECT owner_id, state, public_key_x, public_key_y FROM devices WHERE device_id = ?1",
      )
      .bind(deviceId)
      .first();
    if (!row || row.owner_id !== ownerId) throw new SyncError("not_found");
    return row;
  }

  async function epochExists(documentId, keyVersion) {
    const row = await db
      .prepare(
        "SELECT 1 AS found FROM document_epochs WHERE document_id = ?1 AND key_version = ?2",
      )
      .bind(documentId, keyVersion)
      .first();
    return row !== null && row !== undefined;
  }

  async function readPairingRow(ownerId, documentId, pairingId) {
    return db
      .prepare(
        `SELECT ${pairingColumns} FROM pairings WHERE pairing_id = ?1 AND document_id = ?2 AND owner_id = ?3`,
      )
      .bind(pairingId, documentId, ownerId)
      .first();
  }

  async function readEpochGuard(ownerId, documentId, keyVersion) {
    const results = await db.batch([
      db
        .prepare(
          "SELECT 1 AS found FROM documents WHERE id = ?1 AND owner_id = ?2",
        )
        .bind(documentId, ownerId),
      db
        .prepare(
          "SELECT k.active_key_version, k.roster_hash, k.plaintext_cutoff_seq, k.plaintext_prefix_digest FROM document_key_state k JOIN documents d ON d.id = k.document_id WHERE k.document_id = ?1 AND d.owner_id = ?2",
        )
        .bind(documentId, ownerId),
      db
        .prepare(
          "SELECT e.closed_at FROM document_epochs e JOIN documents d ON d.id = e.document_id WHERE e.document_id = ?1 AND e.key_version = ?2 AND d.owner_id = ?3",
        )
        .bind(documentId, keyVersion, ownerId),
    ]);
    return {
      owned: results[0].results[0] !== undefined,
      keyState: results[1].results[0] ?? null,
      epoch: results[2].results[0] ?? null,
    };
  }

  async function diagnoseMembershipMiss({ ownerId, documentId, record }) {
    const statements = [
      db
        .prepare(
          "SELECT 1 AS found FROM documents WHERE id = ?1 AND owner_id = ?2",
        )
        .bind(documentId, ownerId),
      db
        .prepare(
          "SELECT owner_id, state, public_key_x, public_key_y FROM devices WHERE device_id = ?1",
        )
        .bind(record.device_id),
      db
        .prepare(
          "SELECT closed_at FROM document_epochs e JOIN documents d ON d.id = e.document_id WHERE e.document_id = ?1 AND e.key_version = ?2 AND d.owner_id = ?3",
        )
        .bind(documentId, record.key_version, ownerId),
    ];
    if (record.role !== "self") {
      statements.push(
        db
          .prepare("SELECT owner_id, state FROM devices WHERE device_id = ?1")
          .bind(record.approver_device_id),
      );
    }
    const results = await db.batch(statements);
    const owner = results[0].results[0];
    const device = results[1].results[0];
    const epoch = results[2].results[0];
    const approver = record.role === "self" ? null : results[3].results[0];
    if (!owner) throw new SyncError("not_found");
    if (!device || device.owner_id !== ownerId)
      throw new SyncError("not_found");
    if (
      device.public_key_x !== record.public_key.x ||
      device.public_key_y !== record.public_key.y
    )
      throw new SyncError("device_key_conflict");
    if (device.state === "revoked") throw new SyncError("device_revoked");
    if (record.role !== "self") {
      if (!approver || approver.owner_id !== ownerId)
        throw new SyncError("not_found");
      if (approver.state === "revoked") throw new SyncError("device_revoked");
      if (approver.state !== "active") throw new SyncError("device_pending");
    }
    if (!epoch) throw new SyncError("epoch_unknown");
    if (epoch.closed_at !== null) throw new SyncError("epoch_superseded");
    throw new SyncError("temporarily_unavailable");
  }

  async function diagnoseConfirmationMiss({ ownerId, documentId, record }) {
    const results = await db.batch([
      db
        .prepare(
          "SELECT 1 AS found FROM documents WHERE id = ?1 AND owner_id = ?2",
        )
        .bind(documentId, ownerId),
      db
        .prepare(
          "SELECT owner_id, state, public_key_x, public_key_y FROM devices WHERE device_id = ?1",
        )
        .bind(record.device_id),
      db
        .prepare(
          "SELECT e.closed_at FROM document_epochs e JOIN documents d ON d.id = e.document_id WHERE e.document_id = ?1 AND e.key_version = ?2 AND d.owner_id = ?3",
        )
        .bind(documentId, record.key_version, ownerId),
      db
        .prepare(
          "SELECT k.active_key_version, k.roster_hash, k.plaintext_cutoff_seq, k.plaintext_prefix_digest FROM document_key_state k JOIN documents d ON d.id = k.document_id WHERE k.document_id = ?1 AND d.owner_id = ?2",
        )
        .bind(documentId, ownerId),
    ]);
    const owner = results[0].results[0];
    const device = results[1].results[0];
    const epoch = results[2].results[0];
    const keyState = results[3].results[0];
    if (!owner) throw new SyncError("not_found");
    if (!device || device.owner_id !== ownerId)
      throw new SyncError("not_found");
    if (
      device.public_key_x !== record.public_key.x ||
      device.public_key_y !== record.public_key.y
    )
      throw new SyncError("device_key_conflict");
    if (!epoch) throw new SyncError("epoch_unknown");
    if (epoch.closed_at !== null) throw new SyncError("epoch_superseded");
    if (!keyState) throw new SyncError("key_not_initialized");
    if (keyState.active_key_version !== record.key_version) {
      if (record.key_version < keyState.active_key_version)
        throw new SyncError("epoch_superseded");
      throw new SyncError("epoch_unknown");
    }
    if (
      !sameBytes(keyState.roster_hash, requireDigestBytes(record.roster_hash))
    )
      throw new SyncError("roster_mismatch");
    if (
      keyState.plaintext_cutoff_seq !== record.plaintext_cutoff_seq ||
      !sameBytes(
        keyState.plaintext_prefix_digest,
        requireDigestBytes(record.plaintext_prefix_digest),
      )
    )
      throw new SyncError("malformed_request");
    if (device.state === "revoked") throw new SyncError("device_revoked");
    throw new SyncError("temporarily_unavailable");
  }

  return {
    async putMembership(ownerId, documentId, record) {
      await ownedDocument(ownerId, documentId);
      requireMembership(record);
      if (record.document_id !== documentId)
        throw new SyncError("malformed_request");
      requireEpoch(record.key_version);
      const device = await requireOwnedDevice(ownerId, record.device_id);
      const key = requirePublicKey(record.public_key);
      assertDevicePublicKey(device, key);
      const existing = await db
        .prepare(
          `SELECT m.* FROM device_memberships m JOIN documents d ON d.id = m.document_id WHERE m.document_id = ?1 AND m.key_version = ?2 AND m.device_id = ?3 AND d.owner_id = ?4`,
        )
        .bind(documentId, record.key_version, record.device_id, ownerId)
        .first();
      if (existing) {
        // An exact historical row is a no-write read-back and survives the
        // epoch close.
        if (
          membershipIdentity(membershipWire(existing)) ===
          membershipIdentity(record)
        )
          return membershipWire(existing);
        throw new SyncError("key_state_conflict");
      }
      if (device.state === "revoked") throw new SyncError("device_revoked");
      const epoch = await readEpochGuard(
        ownerId,
        documentId,
        record.key_version,
      );
      if (!epoch.owned) throw new SyncError("not_found");
      if (!epoch.epoch) throw new SyncError("epoch_unknown");
      if (epoch.epoch.closed_at !== null)
        throw new SyncError("epoch_superseded");
      if (record.role !== "self") {
        const approver = await requireOwnedDevice(
          ownerId,
          record.approver_device_id,
        );
        if (approver.state === "revoked") throw new SyncError("device_revoked");
        if (approver.state !== "active") throw new SyncError("device_pending");
      }
      const createdAt = requireTimestamp(now());
      let result;
      try {
        result = await db
          .prepare(
            "INSERT INTO device_memberships (document_id, key_version, device_id, public_key_crv, public_key_x, public_key_y, role, approver_device_id, pairing_id, mac, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11 WHERE EXISTS (SELECT 1 FROM document_epochs e JOIN documents d ON d.id = e.document_id WHERE e.document_id = ?1 AND e.key_version = ?2 AND d.owner_id = ?12 AND e.closed_at IS NULL) AND EXISTS (SELECT 1 FROM devices v WHERE v.device_id = ?3 AND v.owner_id = ?12 AND v.public_key_x = ?5 AND v.public_key_y = ?6 AND v.state <> 'revoked') AND (?7 = 'self' OR EXISTS (SELECT 1 FROM devices a WHERE a.device_id = ?8 AND a.owner_id = ?12 AND a.state = 'active'))",
          )
          .bind(
            documentId,
            record.key_version,
            record.device_id,
            key.crv,
            key.x,
            key.y,
            record.role,
            record.approver_device_id,
            record.pairing_id,
            requireDigestBytes(record.mac, "membership_mac"),
            createdAt,
            ownerId,
          )
          .run();
      } catch (error) {
        const detail = `${error?.message ?? ""} ${error?.cause?.message ?? ""}`;
        if (detail.includes("UNIQUE constraint failed: device_memberships"))
          throw new SyncError("key_state_conflict");
        if (detail.includes("FOREIGN KEY constraint failed"))
          throw new SyncError("not_found");
        throw storageError(error);
      }
      if (result.meta.changes !== 1) {
        await diagnoseMembershipMiss({ ownerId, documentId, record });
      }
      const stored = await db
        .prepare(
          `SELECT ${membershipColumns} FROM device_memberships WHERE document_id = ?1 AND key_version = ?2 AND device_id = ?3`,
        )
        .bind(documentId, record.key_version, record.device_id)
        .first();
      return membershipWire(stored);
    },

    async listMemberships(ownerId, documentId, keyVersion) {
      await ownedDocument(ownerId, documentId);
      requireEpoch(keyVersion);
      const rows = await db
        .prepare(
          `SELECT ${membershipColumns} FROM device_memberships WHERE document_id = ?1 AND key_version = ?2 ORDER BY device_id`,
        )
        .bind(documentId, keyVersion)
        .all();
      return rows.results.map(membershipWire);
    },

    // One query for a whole key-state page (or the whole retained history when
    // `throughKeyVersion` is null) instead of two queries per epoch.
    async listMembershipsBetween(
      ownerId,
      documentId,
      { afterKeyVersion = 0, throughKeyVersion = null } = {},
    ) {
      await ownedDocument(ownerId, documentId);
      if (!Number.isSafeInteger(afterKeyVersion) || afterKeyVersion < 0)
        throw new SyncError("malformed_request");
      if (
        throughKeyVersion !== null &&
        (!Number.isSafeInteger(throughKeyVersion) ||
          throughKeyVersion <= afterKeyVersion)
      )
        throw new SyncError("malformed_request");
      const rows =
        throughKeyVersion === null
          ? await db
              .prepare(
                `SELECT ${membershipColumns} FROM device_memberships WHERE document_id = ?1 AND key_version > ?2 ORDER BY key_version, device_id`,
              )
              .bind(documentId, afterKeyVersion)
              .all()
          : await db
              .prepare(
                `SELECT ${membershipColumns} FROM device_memberships WHERE document_id = ?1 AND key_version > ?2 AND key_version <= ?3 ORDER BY key_version, device_id`,
              )
              .bind(documentId, afterKeyVersion, throughKeyVersion)
              .all();
      return rows.results.map(membershipWire);
    },

    async putConfirmation(
      ownerId,
      documentId,
      record,
      { replace = false } = {},
    ) {
      await ownedDocument(ownerId, documentId);
      requireConfirmation(record);
      if (record.document_id !== documentId)
        throw new SyncError("malformed_request");
      requireEpoch(record.key_version);
      const device = await requireOwnedDevice(ownerId, record.device_id);
      const key = requirePublicKey(record.public_key);
      assertDevicePublicKey(device, key);
      const existing = await db
        .prepare(
          `SELECT c.* FROM key_confirmations c JOIN documents d ON d.id = c.document_id WHERE c.document_id = ?1 AND c.key_version = ?2 AND c.device_id = ?3 AND d.owner_id = ?4`,
        )
        .bind(documentId, record.key_version, record.device_id, ownerId)
        .first();
      const current = await readEpochGuard(
        ownerId,
        documentId,
        record.key_version,
      );
      if (!current.owned) throw new SyncError("not_found");
      if (existing) {
        // An exact historical row is a no-write read-back and survives the
        // epoch close.
        if (
          confirmationIdentity(confirmationWire(existing)) ===
          confirmationIdentity(record)
        )
          return confirmationWire(existing);
        if (!replace) throw new SyncError("key_state_conflict");
        checkConfirmationState({
          keyState: current.keyState,
          epoch: current.epoch,
          record,
          device,
          requireActiveDevice: true,
        });
        const replacedAt = requireTimestamp(now());
        const replaced = await db
          .prepare(
            "UPDATE key_confirmations SET context = ?4, roster_hash = ?5, plaintext_cutoff_seq = ?6, plaintext_prefix_digest = ?7, mac = ?8, created_at = ?9 WHERE document_id = ?1 AND key_version = ?2 AND device_id = ?3 AND EXISTS (SELECT 1 FROM documents d WHERE d.id = ?1 AND d.owner_id = ?10) AND EXISTS (SELECT 1 FROM devices v WHERE v.device_id = ?3 AND v.owner_id = ?10 AND v.public_key_x = ?11 AND v.public_key_y = ?12 AND v.state = 'active') AND EXISTS (SELECT 1 FROM document_epochs e WHERE e.document_id = ?1 AND e.key_version = ?2 AND e.closed_at IS NULL) AND EXISTS (SELECT 1 FROM document_key_state k WHERE k.document_id = ?1 AND k.active_key_version = ?2 AND k.roster_hash = ?5 AND k.plaintext_cutoff_seq = ?6 AND k.plaintext_prefix_digest = ?7)",
          )
          .bind(
            documentId,
            record.key_version,
            record.device_id,
            record.context,
            requireDigestBytes(record.roster_hash),
            requireCount(record.plaintext_cutoff_seq),
            requireDigestBytes(record.plaintext_prefix_digest),
            requireDigestBytes(record.mac, "confirmation_mac"),
            replacedAt,
            ownerId,
            key.x,
            key.y,
          )
          .run();
        if (replaced.meta.changes !== 1) {
          await diagnoseConfirmationMiss({ ownerId, documentId, record });
        }
        const stored = await db
          .prepare(
            `SELECT ${confirmationColumns} FROM key_confirmations WHERE document_id = ?1 AND key_version = ?2 AND device_id = ?3`,
          )
          .bind(documentId, record.key_version, record.device_id)
          .first();
        return confirmationWire(stored);
      }

      checkConfirmationState({
        keyState: current.keyState,
        epoch: current.epoch,
        record,
        device,
        requireActiveDevice: true,
      });
      const createdAt = requireTimestamp(now());
      let result;
      try {
        result = await db
          .prepare(
            "INSERT INTO key_confirmations (document_id, key_version, device_id, public_key_crv, public_key_x, public_key_y, context, roster_hash, plaintext_cutoff_seq, plaintext_prefix_digest, mac, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12 WHERE EXISTS (SELECT 1 FROM document_epochs e JOIN documents d ON d.id = e.document_id WHERE e.document_id = ?1 AND e.key_version = ?2 AND d.owner_id = ?13 AND e.closed_at IS NULL) AND EXISTS (SELECT 1 FROM document_key_state k WHERE k.document_id = ?1 AND k.active_key_version = ?2 AND k.roster_hash = ?8 AND k.plaintext_cutoff_seq = ?9 AND k.plaintext_prefix_digest = ?10) AND EXISTS (SELECT 1 FROM devices v WHERE v.device_id = ?3 AND v.owner_id = ?13 AND v.public_key_x = ?5 AND v.public_key_y = ?6 AND v.state <> 'revoked')",
          )
          .bind(
            documentId,
            record.key_version,
            record.device_id,
            key.crv,
            key.x,
            key.y,
            record.context,
            requireDigestBytes(record.roster_hash),
            requireCount(record.plaintext_cutoff_seq),
            requireDigestBytes(record.plaintext_prefix_digest),
            requireDigestBytes(record.mac, "confirmation_mac"),
            createdAt,
            ownerId,
          )
          .run();
      } catch (error) {
        const detail = `${error?.message ?? ""} ${error?.cause?.message ?? ""}`;
        if (detail.includes("UNIQUE constraint failed: key_confirmations"))
          throw new SyncError("key_state_conflict");
        if (detail.includes("FOREIGN KEY constraint failed"))
          throw new SyncError("not_found");
        throw storageError(error);
      }
      if (result.meta.changes !== 1) {
        await diagnoseConfirmationMiss({ ownerId, documentId, record });
      }
      const stored = await db
        .prepare(
          `SELECT ${confirmationColumns} FROM key_confirmations WHERE document_id = ?1 AND key_version = ?2 AND device_id = ?3`,
        )
        .bind(documentId, record.key_version, record.device_id)
        .first();
      return confirmationWire(stored);
    },

    // Guarded statements for issue #206 to replace the active roster hash, the
    // epoch roster, and the complete confirmation set in the caller's
    // activation/rotation batch. The caller must write the proposed
    // device_memberships first; the final guard requires the confirmation
    // device set to equal that membership set. The CAS zero-row assertion at
    // guardIndex aborts the batch immediately. Wraps are composed by #206.
    async confirmationSetReplacementStatements({
      ownerId,
      documentId,
      keyVersion,
      expectedRosterHash,
      rosterHash,
      confirmations,
    }) {
      requireDocumentId(documentId);
      requireEpoch(keyVersion);
      const expected = requireDigestBytes(expectedRosterHash);
      const roster = requireDigestBytes(rosterHash);
      const rosterText = bytesToBase64Url(roster);
      if (!Array.isArray(confirmations) || confirmations.length === 0)
        throw new SyncError("malformed_request");
      const records = confirmations.map((record) => {
        requireConfirmation(record);
        if (
          record.document_id !== documentId ||
          record.key_version !== keyVersion ||
          record.roster_hash !== rosterText
        )
          throw new SyncError("malformed_request");
        return record;
      });
      const deviceIds = new Set(records.map((record) => record.device_id));
      if (deviceIds.size !== records.length)
        throw new SyncError("malformed_request");
      const updatedAt = requireTimestamp(now());
      const current = await db
        .prepare(
          "SELECT k.roster_revision FROM document_key_state k JOIN documents d ON d.id = k.document_id WHERE k.document_id = ?1 AND d.owner_id = ?2 AND k.active_key_version = ?3",
        )
        .bind(documentId, ownerId, keyVersion)
        .first();
      if (!current) throw new SyncError("roster_mismatch");
      const nextRosterRevision = current.roster_revision + 1;
      const statements = [
        db
          .prepare(
            "UPDATE document_key_state SET roster_hash = ?3, roster_revision = ?7, updated_at = ?4 WHERE document_id = ?1 AND active_key_version = ?5 AND roster_hash = ?6 AND roster_revision = ?8 AND EXISTS (SELECT 1 FROM documents d WHERE d.id = ?1 AND d.owner_id = ?2) AND EXISTS (SELECT 1 FROM document_epochs e WHERE e.document_id = ?1 AND e.key_version = ?5 AND e.closed_at IS NULL)",
          )
          .bind(
            documentId,
            ownerId,
            roster,
            updatedAt,
            keyVersion,
            expected,
            nextRosterRevision,
            current.roster_revision,
          ),
        db
          .prepare(
            "UPDATE document_key_state SET roster_revision = NULL WHERE document_id = ?1 AND changes() = 0",
          )
          .bind(documentId),
        db
          .prepare(
            "UPDATE document_epochs SET roster_hash = NULL WHERE document_id = ?1 AND key_version = ?2 AND NOT EXISTS (SELECT 1 FROM document_key_state k WHERE k.document_id = ?1 AND k.active_key_version = ?2 AND k.roster_hash = ?3 AND k.roster_revision = ?4)",
          )
          .bind(documentId, keyVersion, roster, nextRosterRevision),
        db
          .prepare(
            "UPDATE document_epochs SET roster_hash = ?3 WHERE document_id = ?1 AND key_version = ?5 AND closed_at IS NULL AND EXISTS (SELECT 1 FROM documents d WHERE d.id = ?1 AND d.owner_id = ?2) AND EXISTS (SELECT 1 FROM document_key_state k WHERE k.document_id = ?1 AND k.active_key_version = ?5 AND k.roster_hash = ?3)",
          )
          .bind(documentId, ownerId, roster, updatedAt, keyVersion),
        db
          .prepare(
            "DELETE FROM key_confirmations WHERE document_id = ?1 AND key_version = ?5 AND EXISTS (SELECT 1 FROM documents d WHERE d.id = ?1 AND d.owner_id = ?2) AND EXISTS (SELECT 1 FROM document_key_state k WHERE k.document_id = ?1 AND k.active_key_version = ?5 AND k.roster_hash = ?3) AND EXISTS (SELECT 1 FROM document_epochs e WHERE e.document_id = ?1 AND e.key_version = ?5 AND e.closed_at IS NULL)",
          )
          .bind(documentId, ownerId, roster, updatedAt, keyVersion),
      ];
      for (const record of records) {
        const key = requirePublicKey(record.public_key);
        statements.push(
          db
            .prepare(
              "INSERT INTO key_confirmations (document_id, key_version, device_id, public_key_crv, public_key_x, public_key_y, context, roster_hash, plaintext_cutoff_seq, plaintext_prefix_digest, mac, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12 WHERE EXISTS (SELECT 1 FROM documents d WHERE d.id = ?1 AND d.owner_id = ?13) AND EXISTS (SELECT 1 FROM document_epochs e WHERE e.document_id = ?1 AND e.key_version = ?2 AND e.closed_at IS NULL) AND EXISTS (SELECT 1 FROM document_key_state k WHERE k.document_id = ?1 AND k.active_key_version = ?2 AND k.roster_hash = ?8 AND k.plaintext_cutoff_seq = ?9 AND k.plaintext_prefix_digest = ?10) AND EXISTS (SELECT 1 FROM devices v WHERE v.device_id = ?3 AND v.owner_id = ?13 AND v.public_key_x = ?5 AND v.public_key_y = ?6 AND v.state <> 'revoked')",
            )
            .bind(
              documentId,
              keyVersion,
              record.device_id,
              key.crv,
              key.x,
              key.y,
              record.context,
              roster,
              requireCount(record.plaintext_cutoff_seq),
              requireDigestBytes(record.plaintext_prefix_digest),
              requireDigestBytes(record.mac, "confirmation_mac"),
              updatedAt,
              ownerId,
            ),
          db
            .prepare(
              "UPDATE document_key_state SET roster_revision = NULL WHERE document_id = ?1 AND changes() <> 1",
            )
            .bind(documentId),
        );
      }
      statements.push(
        db
          .prepare(
            "UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND ((SELECT COUNT(*) FROM key_confirmations WHERE document_id = ?1 AND key_version = ?2 AND roster_hash = ?3) <> ?4 OR EXISTS (SELECT 1 FROM device_memberships m WHERE m.document_id = ?1 AND m.key_version = ?2 AND NOT EXISTS (SELECT 1 FROM key_confirmations c WHERE c.document_id = ?1 AND c.key_version = ?2 AND c.device_id = m.device_id)) OR EXISTS (SELECT 1 FROM key_confirmations c WHERE c.document_id = ?1 AND c.key_version = ?2 AND NOT EXISTS (SELECT 1 FROM device_memberships m WHERE m.document_id = ?1 AND m.key_version = ?2 AND m.device_id = c.device_id)))",
          )
          .bind(documentId, keyVersion, roster, records.length),
      );
      return { statements, casIndex: 0, guardIndex: 1 };
    },

    async listConfirmations(ownerId, documentId, keyVersion) {
      await ownedDocument(ownerId, documentId);
      requireEpoch(keyVersion);
      const rows = await db
        .prepare(
          `SELECT ${confirmationColumns} FROM key_confirmations WHERE document_id = ?1 AND key_version = ?2 ORDER BY device_id`,
        )
        .bind(documentId, keyVersion)
        .all();
      return rows.results.map(confirmationWire);
    },

    async listConfirmationsBetween(
      ownerId,
      documentId,
      { afterKeyVersion = 0, throughKeyVersion = null } = {},
    ) {
      await ownedDocument(ownerId, documentId);
      if (!Number.isSafeInteger(afterKeyVersion) || afterKeyVersion < 0)
        throw new SyncError("malformed_request");
      if (
        throughKeyVersion !== null &&
        (!Number.isSafeInteger(throughKeyVersion) ||
          throughKeyVersion <= afterKeyVersion)
      )
        throw new SyncError("malformed_request");
      const rows =
        throughKeyVersion === null
          ? await db
              .prepare(
                `SELECT ${confirmationColumns} FROM key_confirmations WHERE document_id = ?1 AND key_version > ?2 ORDER BY key_version, device_id`,
              )
              .bind(documentId, afterKeyVersion)
              .all()
          : await db
              .prepare(
                `SELECT ${confirmationColumns} FROM key_confirmations WHERE document_id = ?1 AND key_version > ?2 AND key_version <= ?3 ORDER BY key_version, device_id`,
              )
              .bind(documentId, afterKeyVersion, throughKeyVersion)
              .all();
      return rows.results.map(confirmationWire);
    },

    async putTransition(ownerId, documentId, record) {
      await ownedDocument(ownerId, documentId);
      requireTransition(record);
      if (record.document_id !== documentId)
        throw new SyncError("malformed_request");
      if (
        !(await epochExists(documentId, record.from_key_version)) ||
        !(await epochExists(documentId, record.to_key_version))
      )
        throw new SyncError("epoch_unknown");
      const existing = await db
        .prepare(
          `SELECT t.* FROM epoch_transitions t JOIN documents d ON d.id = t.document_id WHERE t.document_id = ?1 AND t.to_key_version = ?2 AND d.owner_id = ?3`,
        )
        .bind(documentId, record.to_key_version, ownerId)
        .first();
      if (existing) {
        if (
          transitionIdentity(transitionWire(existing)) ===
          transitionIdentity(record)
        )
          return transitionWire(existing);
        throw new SyncError("rotation_conflict");
      }
      const createdAt = requireTimestamp(now());
      let result;
      try {
        result = await db
          .prepare(
            "INSERT INTO epoch_transitions (document_id, from_key_version, to_key_version, rotation_id, roster_hash_from, roster_hash_to, successor_key_commitment, mac_from, mac_to, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10 WHERE EXISTS (SELECT 1 FROM document_epochs a JOIN documents d ON d.id = a.document_id WHERE a.document_id = ?1 AND a.key_version = ?2 AND d.owner_id = ?11) AND EXISTS (SELECT 1 FROM document_epochs b JOIN documents d ON d.id = b.document_id WHERE b.document_id = ?1 AND b.key_version = ?3 AND d.owner_id = ?11)",
          )
          .bind(
            documentId,
            record.from_key_version,
            record.to_key_version,
            record.rotation_id,
            requireDigestBytes(record.roster_hash_from),
            requireDigestBytes(record.roster_hash_to),
            requireDigestBytes(record.successor_key_commitment),
            requireDigestBytes(record.mac_from),
            requireDigestBytes(record.mac_to),
            createdAt,
            ownerId,
          )
          .run();
      } catch (error) {
        const detail = `${error?.message ?? ""} ${error?.cause?.message ?? ""}`;
        if (detail.includes("UNIQUE constraint failed: epoch_transitions"))
          throw new SyncError("rotation_conflict");
        if (detail.includes("FOREIGN KEY constraint failed"))
          throw new SyncError("epoch_unknown");
        throw storageError(error);
      }
      if (result.meta.changes !== 1) {
        await ownedDocument(ownerId, documentId);
        throw new SyncError("epoch_unknown");
      }
      const stored = await db
        .prepare(
          `SELECT ${transitionColumns} FROM epoch_transitions WHERE document_id = ?1 AND to_key_version = ?2`,
        )
        .bind(documentId, record.to_key_version)
        .first();
      return transitionWire(stored);
    },

    async findTransition(ownerId, documentId, toKeyVersion) {
      await ownedDocument(ownerId, documentId);
      requireEpoch(toKeyVersion);
      const row = await db
        .prepare(
          `SELECT ${transitionColumns} FROM epoch_transitions WHERE document_id = ?1 AND to_key_version = ?2`,
        )
        .bind(documentId, toKeyVersion)
        .first();
      return row ? transitionWire(row) : null;
    },

    async listTransitions(ownerId, documentId) {
      await ownedDocument(ownerId, documentId);
      const rows = await db
        .prepare(
          `SELECT ${transitionColumns} FROM epoch_transitions WHERE document_id = ?1 ORDER BY to_key_version`,
        )
        .bind(documentId)
        .all();
      return rows.results.map(transitionWire);
    },

    // The transitions that close the epochs in one key-state page. A transition
    // is keyed by its destination epoch, so `to_key_version` is the page range.
    async listTransitionPage(
      ownerId,
      documentId,
      { afterKeyVersion = 0, throughKeyVersion } = {},
    ) {
      await ownedDocument(ownerId, documentId);
      if (!Number.isSafeInteger(afterKeyVersion) || afterKeyVersion < 0)
        throw new SyncError("malformed_request");
      if (
        !Number.isSafeInteger(throughKeyVersion) ||
        throughKeyVersion <= afterKeyVersion
      )
        throw new SyncError("malformed_request");
      const rows = await db
        .prepare(
          `SELECT ${transitionColumns} FROM epoch_transitions WHERE document_id = ?1 AND to_key_version > ?2 AND to_key_version <= ?3 ORDER BY to_key_version`,
        )
        .bind(documentId, afterKeyVersion, throughKeyVersion)
        .all();
      return rows.results.map(transitionWire);
    },

    // Reservation creates round 1 and no expected round. One live pairing per
    // (document, new device); a second live reservation is pairing_replayed.
    // The pairing state machine itself belongs to issue #206.
    async reservePairing({
      ownerId,
      documentId,
      pairingId,
      newDeviceId,
      trustedDeviceId = null,
    }) {
      await ownedDocument(ownerId, documentId);
      requirePairingId(pairingId);
      const device = await requireOwnedDevice(ownerId, newDeviceId);
      if (device.state === "revoked") throw new SyncError("device_revoked");
      if (device.state !== "pending") throw new SyncError("device_pending");
      if (trustedDeviceId !== null) {
        const trusted = await requireOwnedDevice(ownerId, trustedDeviceId);
        if (trusted.state === "revoked") throw new SyncError("device_revoked");
        if (trusted.state !== "active") throw new SyncError("device_pending");
        if (trustedDeviceId === newDeviceId)
          throw new SyncError("malformed_request");
      }
      const current = requireTimestamp(now());
      let results;
      try {
        results = await db.batch([
          db
            .prepare(
              "UPDATE pairings SET state = 'expired', updated_at = ?4 WHERE document_id = ?1 AND new_device_id = ?2 AND state IN ('reserved', 'new_committed', 'trusted_committed', 'revealed', 'approved') AND expires_at <= ?4 AND EXISTS (SELECT 1 FROM documents d WHERE d.id = ?1 AND d.owner_id = ?3)",
            )
            .bind(documentId, newDeviceId, ownerId, current),
          db
            .prepare(
              "INSERT INTO pairings (pairing_id, document_id, owner_id, new_device_id, trusted_device_id, state, round, attempts, created_at, updated_at, expires_at) SELECT ?1, ?2, ?3, ?4, ?5, 'reserved', 1, 0, ?6, ?6, ?7 WHERE EXISTS (SELECT 1 FROM documents d WHERE d.id = ?2 AND d.owner_id = ?3) AND EXISTS (SELECT 1 FROM devices v WHERE v.device_id = ?4 AND v.owner_id = ?3 AND v.state = 'pending')",
            )
            .bind(
              pairingId,
              documentId,
              ownerId,
              newDeviceId,
              trustedDeviceId,
              current,
              current + E2EE_STORAGE_LIMITS.pairingLifetimeMs,
            ),
          db
            .prepare(
              `SELECT ${pairingColumns} FROM pairings WHERE pairing_id = ?1`,
            )
            .bind(pairingId),
        ]);
      } catch (error) {
        const detail = `${error?.message ?? ""} ${error?.cause?.message ?? ""}`;
        if (detail.includes("UNIQUE constraint failed: pairings"))
          throw new SyncError("pairing_replayed");
        throw storageError(error);
      }
      if (results[1].meta.changes !== 1) {
        const existing = await db
          .prepare(
            "SELECT 1 AS found FROM pairings WHERE document_id = ?1 AND new_device_id = ?2 AND state IN ('reserved', 'new_committed', 'trusted_committed', 'revealed', 'approved')",
          )
          .bind(documentId, newDeviceId)
          .first();
        if (existing) throw new SyncError("pairing_replayed");
        throw new SyncError("not_found");
      }
      return pairingRecord(results[2].results[0]);
    },

    async readPairing(ownerId, documentId, pairingId) {
      await ownedDocument(ownerId, documentId);
      requirePairingId(pairingId);
      const row = await readPairingRow(ownerId, documentId, pairingId);
      return row ? pairingRecord(row) : null;
    },

    // Approval's base-record checks and one-share debit belong to issue #206;
    // this primitive stores only the immutable snapshot and derives its
    // read-back window from the pairing expiry.
    async storeGrantSnapshot({
      ownerId,
      documentId,
      pairingId,
      grantId,
      baseKeyVersion,
      baseRotationId,
      baseRosterHash,
      proposedRosterHash,
      manifest,
      manifestMac,
      proposedRoster,
    }) {
      await ownedDocument(ownerId, documentId);
      requirePairingId(pairingId);
      requireGrantId(grantId);
      requireEpoch(baseKeyVersion);
      if (typeof baseRotationId !== "string")
        throw new SyncError("malformed_request");
      if (baseKeyVersion === 1) {
        if (baseRotationId !== "") throw new SyncError("malformed_request");
      } else {
        requireRotationId(baseRotationId);
      }
      const pairing = await readPairingRow(ownerId, documentId, pairingId);
      if (!pairing) throw new SyncError("not_found");
      const manifestBytes = toBytes(manifest);
      const rosterBytes = toBytes(proposedRoster);
      if (!manifestBytes || !rosterBytes)
        throw new SyncError("malformed_request");
      if (manifestBytes.length < 1 || rosterBytes.length < 1)
        throw new SyncError("malformed_request");
      if (
        manifestBytes.length > E2EE_STORAGE_LIMITS.maxManifestBytes ||
        rosterBytes.length > E2EE_STORAGE_LIMITS.maxManifestBytes
      )
        throw new SyncError("request_too_large");
      const current = requireTimestamp(now());
      const expiresAt =
        pairing.expires_at + E2EE_STORAGE_LIMITS.pairingReadBackWindowMs;
      const baseRosterBytes = requireDigestBytes(baseRosterHash);
      const proposedRosterHashBytes = requireDigestBytes(proposedRosterHash);
      const manifestMacBytes = requireDigestBytes(manifestMac, "manifest_mac");
      const matches = (row) =>
        row.grant_id === grantId &&
        row.base_key_version === baseKeyVersion &&
        row.base_rotation_id === baseRotationId &&
        sameBytes(row.base_roster_hash, baseRosterBytes) &&
        sameBytes(row.proposed_roster_hash, proposedRosterHashBytes) &&
        sameBytes(row.manifest, manifestBytes) &&
        sameBytes(row.manifest_mac, manifestMacBytes) &&
        sameBytes(row.proposed_roster, rosterBytes) &&
        row.expires_at === expiresAt;
      const existing = await db
        .prepare(
          `SELECT ${snapshotColumns} FROM pairing_grant_snapshots WHERE pairing_id = ?1 AND document_id = ?2 AND owner_id = ?3`,
        )
        .bind(pairingId, documentId, ownerId)
        .first();
      if (existing) {
        if (matches(existing)) return snapshotRecord(existing);
        throw new SyncError("key_state_conflict");
      }
      let results;
      try {
        results = await db.batch([
          db
            .prepare(
              "INSERT INTO pairing_grant_snapshots (grant_id, pairing_id, document_id, owner_id, base_key_version, base_rotation_id, base_roster_hash, proposed_roster_hash, manifest, manifest_mac, proposed_roster, created_at, expires_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13 WHERE EXISTS (SELECT 1 FROM pairings p WHERE p.pairing_id = ?2 AND p.document_id = ?3 AND p.owner_id = ?4) AND EXISTS (SELECT 1 FROM documents d WHERE d.id = ?3 AND d.owner_id = ?4)",
            )
            .bind(
              grantId,
              pairingId,
              documentId,
              ownerId,
              baseKeyVersion,
              baseRotationId,
              baseRosterBytes,
              proposedRosterHashBytes,
              manifestBytes,
              manifestMacBytes,
              rosterBytes,
              current,
              expiresAt,
            ),
          db
            .prepare(
              `SELECT ${snapshotColumns} FROM pairing_grant_snapshots WHERE grant_id = ?1`,
            )
            .bind(grantId),
        ]);
      } catch (error) {
        const detail = `${error?.message ?? ""} ${error?.cause?.message ?? ""}`;
        if (
          detail.includes(
            "UNIQUE constraint failed: pairing_grant_snapshots",
          ) ||
          detail.includes("grant_expiry_mismatch")
        ) {
          const raced = await db
            .prepare(
              `SELECT ${snapshotColumns} FROM pairing_grant_snapshots WHERE pairing_id = ?1 AND document_id = ?2 AND owner_id = ?3`,
            )
            .bind(pairingId, documentId, ownerId)
            .first();
          if (raced && matches(raced)) return snapshotRecord(raced);
          throw new SyncError("key_state_conflict");
        }
        throw storageError(error);
      }
      if (results[0].meta.changes !== 1) throw new SyncError("not_found");
      return snapshotRecord(results[1].results[0]);
    },

    async readGrantSnapshot(ownerId, documentId, pairingId) {
      await ownedDocument(ownerId, documentId);
      requirePairingId(pairingId);
      const row = await db
        .prepare(
          `SELECT ${snapshotColumns} FROM pairing_grant_snapshots WHERE pairing_id = ?1 AND document_id = ?2 AND owner_id = ?3`,
        )
        .bind(pairingId, documentId, ownerId)
        .first();
      return row ? snapshotRecord(row) : null;
    },

    // Phase 6 deletes only expired pairing rows and their grant snapshots,
    // expired credential candidates, and expired recovery challenges. Change
    // rows, epochs, key envelopes, memberships, confirmations, transitions,
    // devices, and recovery-key operation ledgers are never deleted here.
    // Garbage collection belongs to Phase 7. A pairing row is retained until
    // the pairing expiry plus the ten-minute read-back window; its snapshot
    // expires at the same point.
    async cleanupExpired({ limit = E2EE_STORAGE_LIMITS.cleanupBatch } = {}) {
      const checkedLimit = requireLimit(limit);
      const current = requireTimestamp(now());
      let results;
      try {
        results = await db.batch([
          db
            .prepare(
              "DELETE FROM pairing_grant_snapshots WHERE pairing_id IN (SELECT p.pairing_id FROM pairings p WHERE p.expires_at + ?3 <= ?1 ORDER BY p.expires_at, p.pairing_id LIMIT ?2)",
            )
            .bind(
              current,
              checkedLimit,
              E2EE_STORAGE_LIMITS.pairingReadBackWindowMs,
            ),
          db
            .prepare(
              "DELETE FROM pairings WHERE rowid IN (SELECT p.rowid FROM pairings p WHERE p.expires_at + ?3 <= ?1 ORDER BY p.expires_at, p.pairing_id LIMIT ?2)",
            )
            .bind(
              current,
              checkedLimit,
              E2EE_STORAGE_LIMITS.pairingReadBackWindowMs,
            ),
          db
            .prepare(
              "DELETE FROM device_credential_candidates WHERE rowid IN (SELECT rowid FROM device_credential_candidates WHERE expires_at <= ?1 ORDER BY expires_at LIMIT ?2)",
            )
            .bind(current, checkedLimit),
          db
            .prepare(
              "DELETE FROM device_recovery_challenges WHERE rowid IN (SELECT rowid FROM device_recovery_challenges WHERE expires_at <= ?1 ORDER BY expires_at LIMIT ?2)",
            )
            .bind(current, checkedLimit),
          db
            .prepare(
              "DELETE FROM device_credential_operations WHERE rowid IN (SELECT rowid FROM device_credential_operations WHERE expires_at <= ?1 ORDER BY expires_at LIMIT ?2)",
            )
            .bind(current, checkedLimit),
        ]);
      } catch (error) {
        throw storageError(error);
      }
      return {
        grantSnapshots: results[0].meta.changes,
        pairings: results[1].meta.changes,
        credentialCandidates: results[2].meta.changes,
        recoveryChallenges: results[3].meta.changes,
        credentialOperations: results[4].meta.changes,
      };
    },
  };
}

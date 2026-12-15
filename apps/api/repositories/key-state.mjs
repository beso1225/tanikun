import {
  SyncError,
  requireDocumentId,
} from "../../../packages/sync-contract/contract.mjs";
import {
  bytesToBase64Url,
  confirmationWire,
  epochRecord,
  keyEnvelopeIdentity,
  keyEnvelopeWire,
  keyStateWire,
  membershipIdentity,
  membershipWire,
  requireConfirmation,
  requireCount,
  requireDeviceId,
  requireDigestBytes,
  requireEpoch,
  requireFixedBytes,
  requireKeyEnvelope,
  requireMembership,
  requireRotationId,
  requireTimestamp,
  sasBindingColumn,
  storageError,
} from "./e2ee-data.mjs";

const keyStateColumns =
  "document_id, active_key_version, roster_hash, plaintext_cutoff_seq, plaintext_prefix_digest, write_paused, pending_cutover, rotation_id, updated_at";
const epochColumns =
  "document_id, key_version, created_at, closed_at, change_count, roster_hash, share_count";

function conflict(code, keyState) {
  const error = new SyncError(code);
  if (keyState) error.keyState = keyState;
  return error;
}

function samePublicKey(device, publicKey) {
  return (
    device.public_key_crv === publicKey.crv &&
    device.public_key_x === publicKey.x &&
    device.public_key_y === publicKey.y
  );
}

function requireRecordPublicKey(device, publicKey) {
  if (!samePublicKey(device, publicKey))
    throw new SyncError("device_key_conflict");
}

function checkEpochOneRecords({
  documentId,
  device,
  deviceId,
  rosterHash,
  prefixDigest,
  cutoff,
  wrap,
  membership,
  confirmation,
}) {
  requireKeyEnvelope(wrap);
  requireMembership(membership);
  requireConfirmation(confirmation);
  if (
    wrap.document_id !== documentId ||
    wrap.key_version !== 1 ||
    wrap.device_id !== deviceId ||
    wrap.sender_device_id !== deviceId ||
    wrap.recipient_device_id !== deviceId ||
    wrap.context !== "self"
  )
    throw new SyncError("malformed_request");
  requireRecordPublicKey(device, wrap.sender_public_key);
  requireRecordPublicKey(device, wrap.recipient_public_key);
  if (
    membership.document_id !== documentId ||
    membership.key_version !== 1 ||
    membership.device_id !== deviceId ||
    membership.role !== "self"
  )
    throw new SyncError("malformed_request");
  requireRecordPublicKey(device, membership.public_key);
  if (
    confirmation.document_id !== documentId ||
    confirmation.key_version !== 1 ||
    confirmation.device_id !== deviceId ||
    confirmation.context !== "self" ||
    confirmation.roster_hash !== rosterHash ||
    confirmation.plaintext_cutoff_seq !== cutoff ||
    confirmation.plaintext_prefix_digest !== prefixDigest
  )
    throw new SyncError("malformed_request");
  requireRecordPublicKey(device, confirmation.public_key);
}

async function readEpochRecord(db, documentId, keyVersion, ownerId) {
  const sql =
    ownerId === undefined
      ? `SELECT ${epochColumns} FROM document_epochs WHERE document_id = ?1 AND key_version = ?2`
      : `SELECT e.* FROM document_epochs e JOIN documents d ON d.id = e.document_id WHERE e.document_id = ?1 AND e.key_version = ?2 AND d.owner_id = ?3`;
  const statement = db.prepare(sql);
  const row = await (
    ownerId === undefined
      ? statement.bind(documentId, keyVersion)
      : statement.bind(documentId, keyVersion, ownerId)
  ).first();
  return row ? epochRecord(row) : null;
}

export function createKeyStateRepository(db, { now = Date.now } = {}) {
  async function ownedDocument(ownerId, documentId) {
    if (typeof ownerId !== "string" || ownerId.length === 0)
      throw new SyncError("unauthorized");
    requireDocumentId(documentId);
    const row = await db
      .prepare(
        "SELECT id, last_seq FROM documents WHERE id = ?1 AND owner_id = ?2",
      )
      .bind(documentId, ownerId)
      .first();
    if (!row) throw new SyncError("not_found");
    return row;
  }

  async function readKeyStateRow(documentId, ownerId) {
    const sql =
      ownerId === undefined
        ? `SELECT ${keyStateColumns} FROM document_key_state WHERE document_id = ?1`
        : `SELECT k.* FROM document_key_state k JOIN documents d ON d.id = k.document_id WHERE k.document_id = ?1 AND d.owner_id = ?2`;
    const statement = db.prepare(sql);
    return (
      ownerId === undefined
        ? statement.bind(documentId)
        : statement.bind(documentId, ownerId)
    ).first();
  }

  async function readDeviceRow(ownerId, deviceId) {
    return db
      .prepare(
        "SELECT owner_id, state, public_key_crv, public_key_x, public_key_y FROM devices WHERE device_id = ?1 AND owner_id = ?2",
      )
      .bind(deviceId, ownerId)
      .first();
  }

  async function requireOwnedDeviceRow(ownerId, deviceId) {
    const device = await readDeviceRow(ownerId, deviceId);
    if (!device) throw new SyncError("not_found");
    return device;
  }

  // Shared owner- and device-scoped exact read-back. One D1 batch returns the
  // state, epoch, wrap, membership, and confirmation from the same snapshot.
  // The operation identity is the stored epoch-1 self wrap plus membership. The
  // confirmation is deliberately not part of the identity because a later
  // enrollment may reissue it; the snapshot returns the current committed row.
  async function hasAesChange(ownerId, documentId) {
    const row = await db
      .prepare(
        "SELECT 1 AS found FROM changes c JOIN documents d ON d.id = c.document_id WHERE c.document_id = ?1 AND d.owner_id = ?2 AND c.crypto_alg = 'AES-256-GCM' LIMIT 1",
      )
      .bind(documentId, ownerId)
      .first();
    return row !== null && row !== undefined;
  }

  // Shared owner- and device-scoped exact read-back. One D1 batch returns the
  // state, epoch, wrap, membership, and confirmation from the same snapshot.
  // The operation identity is the stored epoch-1 self wrap plus membership. The
  // confirmation is deliberately not part of the identity because a later
  // enrollment may reissue it; the snapshot returns the current committed row.
  async function readEpochOneState(
    ownerId,
    documentId,
    deviceId,
    wrap,
    membership,
  ) {
    const results = await db.batch([
      db
        .prepare(
          `SELECT k.* FROM document_key_state k JOIN documents d ON d.id = k.document_id WHERE k.document_id = ?1 AND d.owner_id = ?2`,
        )
        .bind(documentId, ownerId),
      db
        .prepare(
          `SELECT e.* FROM document_epochs e JOIN documents d ON d.id = e.document_id WHERE e.document_id = ?1 AND e.key_version = 1 AND d.owner_id = ?2`,
        )
        .bind(documentId, ownerId),
      db
        .prepare(
          `SELECT w.* FROM device_key_envelopes w JOIN documents d ON d.id = w.document_id WHERE w.document_id = ?1 AND w.key_version = 1 AND w.device_id = ?2 AND d.owner_id = ?3`,
        )
        .bind(documentId, deviceId, ownerId),
      db
        .prepare(
          `SELECT m.* FROM device_memberships m JOIN documents d ON d.id = m.document_id WHERE m.document_id = ?1 AND m.key_version = 1 AND m.device_id = ?2 AND d.owner_id = ?3`,
        )
        .bind(documentId, deviceId, ownerId),
      db
        .prepare(
          `SELECT c.* FROM key_confirmations c JOIN documents d ON d.id = c.document_id WHERE c.document_id = ?1 AND c.key_version = 1 AND c.device_id = ?2 AND d.owner_id = ?3`,
        )
        .bind(documentId, deviceId, ownerId),
      db
        .prepare(
          "SELECT state FROM devices WHERE device_id = ?1 AND owner_id = ?2",
        )
        .bind(deviceId, ownerId),
    ]);
    const state = results[0].results[0];
    if (!state) return null;
    const epoch = results[1].results[0];
    const wrapRow = results[2].results[0];
    const membershipRow = results[3].results[0];
    const confirmationRow = results[4].results[0];
    const deviceState = results[5].results[0]?.state ?? null;
    const keyState = keyStateWire(state);
    if (
      wrapRow &&
      membershipRow &&
      epoch &&
      keyEnvelopeIdentity(keyEnvelopeWire(wrapRow)) ===
        keyEnvelopeIdentity(wrap) &&
      membershipIdentity(membershipWire(membershipRow)) ===
        membershipIdentity(membership)
    ) {
      return {
        status: "read_back",
        keyState,
        deviceState,
        epoch: epochRecord(epoch),
        wrap: keyEnvelopeWire(wrapRow),
        membership: membershipWire(membershipRow),
        confirmation: confirmationRow
          ? confirmationWire(confirmationRow)
          : null,
      };
    }
    return { keyState, deviceState };
  }

  async function resolveInitializationFailure({
    ownerId,
    documentId,
    deviceId,
    cutoff,
    wrap,
    membership,
    cause,
  }) {
    if (cause instanceof SyncError) throw cause;
    const readBack = await readEpochOneState(
      ownerId,
      documentId,
      deviceId,
      wrap,
      membership,
    );
    if (readBack?.status === "read_back") {
      if (readBack.deviceState === "revoked")
        throw new SyncError("device_revoked");
      return readBack;
    }
    const device = await readDeviceRow(ownerId, deviceId);
    if (readBack?.keyState) {
      if (readBack.deviceState === "revoked" || device?.state === "revoked")
        throw new SyncError("device_revoked");
      throw conflict("key_state_conflict", readBack.keyState);
    }
    if (device?.state === "revoked") throw new SyncError("device_revoked");
    const document = await ownedDocument(ownerId, documentId);
    if (document.last_seq !== cutoff) {
      const error = new SyncError("cutoff_conflict");
      error.cutoff = document.last_seq;
      throw error;
    }
    if (await hasAesChange(ownerId, documentId))
      throw new SyncError("temporarily_unavailable");
    throw storageError(cause);
  }

  return {
    async readKeyState(ownerId, documentId) {
      await ownedDocument(ownerId, documentId);
      const row = await readKeyStateRow(documentId, ownerId);
      return row ? keyStateWire(row) : null;
    },

    async readEpoch(ownerId, documentId, keyVersion) {
      await ownedDocument(ownerId, documentId);
      requireEpoch(keyVersion);
      return readEpochRecord(db, documentId, keyVersion, ownerId);
    },

    async listEpochs(ownerId, documentId) {
      await ownedDocument(ownerId, documentId);
      const rows = await db
        .prepare(
          `SELECT e.* FROM document_epochs e JOIN documents d ON d.id = e.document_id WHERE e.document_id = ?1 AND d.owner_id = ?2 ORDER BY e.key_version`,
        )
        .bind(documentId, ownerId)
        .all();
      return rows.results.map(epochRecord);
    },

    // Ascending key-state page. One extra row is read so `hasMore` needs no
    // second count query. A closed epoch stays readable and immutable; only the
    // active epoch changes, so the route pins (active_key_version, rotation_id,
    // roster_hash, pause flags) around the page reads and aborts on a mismatch.
    async listEpochPage(
      ownerId,
      documentId,
      { afterKeyVersion = 0, limit } = {},
    ) {
      await ownedDocument(ownerId, documentId);
      if (!Number.isSafeInteger(afterKeyVersion) || afterKeyVersion < 0)
        throw new SyncError("malformed_request");
      if (!Number.isSafeInteger(limit) || limit < 1)
        throw new SyncError("malformed_request");
      const rows = await db
        .prepare(
          `SELECT e.* FROM document_epochs e JOIN documents d ON d.id = e.document_id WHERE e.document_id = ?1 AND d.owner_id = ?2 AND e.key_version > ?3 ORDER BY e.key_version LIMIT ?4`,
        )
        .bind(documentId, ownerId, afterKeyVersion, limit + 1)
        .all();
      const records = rows.results.map(epochRecord);
      const hasMore = records.length > limit;
      return {
        epochs: hasMore ? records.slice(0, limit) : records,
        hasMore,
      };
    },

    // Epoch-1 initialization. Exactly one compare-and-set can commit. The CAS
    // requires the owned document's last_seq to equal the submitted cutoff, no
    // existing key state, and no AES change row, and it verifies the insert with
    // changes() = 1 so a zero-row insert aborts the whole batch. Device identity,
    // document ownership, and static key coordinates are checked before any
    // conflict or read-back branch.
    async initializeEpoch1(ownerId, documentId, input) {
      const document = await ownedDocument(ownerId, documentId);
      requireDocumentId(documentId);
      if (!input || typeof input !== "object" || Array.isArray(input))
        throw new SyncError("malformed_request");
      const deviceId = requireDeviceId(input.deviceId);
      const cutoff = requireCount(input.expectedCutoff);
      const rosterHash = bytesToBase64Url(
        requireDigestBytes(input.rosterHash, "roster_hash"),
      );
      const rosterHashBytes = requireDigestBytes(input.rosterHash);
      const prefixDigest = bytesToBase64Url(
        requireDigestBytes(
          input.plaintextPrefixDigest,
          "plaintext_prefix_digest",
        ),
      );
      const prefixDigestBytes = requireDigestBytes(input.plaintextPrefixDigest);
      const updatedAt = requireTimestamp(now());
      const { wrap, membership, confirmation } = input;

      const device = await requireOwnedDeviceRow(ownerId, deviceId);
      // The resource table permits POST only for a pending device or an exact
      // active read-back. A revoked device may read GET resources and maintain
      // its credential, but it may not initialize or read back.
      if (device.state === "revoked") throw new SyncError("device_revoked");
      checkEpochOneRecords({
        documentId,
        device,
        deviceId,
        rosterHash,
        prefixDigest,
        cutoff,
        wrap,
        membership,
        confirmation,
      });

      // The read-back snapshot includes the device state. A revocation that
      // commits after admission therefore wins deterministically over an
      // otherwise exact active read-back.
      const readBack = await readEpochOneState(
        ownerId,
        documentId,
        deviceId,
        wrap,
        membership,
      );
      if (readBack?.deviceState === "revoked")
        throw new SyncError("device_revoked");
      if (readBack?.status === "read_back") return readBack;
      if (readBack?.keyState)
        throw conflict("key_state_conflict", readBack.keyState);

      if (device.state === "active") {
        // Another exact call may have committed between the first state read and
        // this device read. Re-run the owner-scoped read-back before declaring a
        // conflict, and keep the ordinary conflict for an orphan active row.
        const overlap = await readEpochOneState(
          ownerId,
          documentId,
          deviceId,
          wrap,
          membership,
        );
        if (overlap?.deviceState === "revoked")
          throw new SyncError("device_revoked");
        if (overlap?.status === "read_back") return overlap;
        if (overlap?.keyState)
          throw conflict("key_state_conflict", overlap.keyState);
        throw new SyncError("key_state_conflict");
      }
      if (document.last_seq !== cutoff) {
        const error = new SyncError("cutoff_conflict");
        error.cutoff = document.last_seq;
        throw error;
      }
      if (await hasAesChange(ownerId, documentId))
        throw new SyncError("temporarily_unavailable");

      const membershipKey = membership.public_key;
      const confirmationKey = confirmation.public_key;
      let results;
      try {
        results = await db.batch([
          db
            .prepare(
              "INSERT INTO document_key_state (document_id, active_key_version, roster_hash, plaintext_cutoff_seq, plaintext_prefix_digest, write_paused, pending_cutover, rotation_id, updated_at) SELECT ?1, 1, ?2, ?3, ?4, 0, 0, '', ?5 FROM documents d WHERE d.id = ?1 AND d.owner_id = ?6 AND d.last_seq = ?3 AND NOT EXISTS (SELECT 1 FROM document_key_state k WHERE k.document_id = ?1) AND NOT EXISTS (SELECT 1 FROM changes c WHERE c.document_id = ?1 AND c.crypto_alg = 'AES-256-GCM') AND EXISTS (SELECT 1 FROM devices v WHERE v.device_id = ?7 AND v.owner_id = ?6 AND v.state = 'pending' AND v.public_key_x = ?8 AND v.public_key_y = ?9)",
            )
            .bind(
              documentId,
              rosterHashBytes,
              cutoff,
              prefixDigestBytes,
              updatedAt,
              ownerId,
              deviceId,
              device.public_key_x,
              device.public_key_y,
            ),
          db
            .prepare(
              "UPDATE documents SET last_seq = NULL WHERE id = ?1 AND owner_id = ?2 AND changes() <> 1",
            )
            .bind(documentId, ownerId),
          db
            .prepare(
              "UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND NOT EXISTS (SELECT 1 FROM devices v WHERE v.device_id = ?2 AND v.owner_id = ?3 AND v.public_key_x = ?4 AND v.public_key_y = ?5 AND v.state = 'pending')",
            )
            .bind(
              documentId,
              deviceId,
              ownerId,
              device.public_key_x,
              device.public_key_y,
            ),
          db
            .prepare(
              "INSERT INTO document_epochs (document_id, key_version, created_at, closed_at, change_count, roster_hash, share_count) SELECT ?1, 1, ?2, NULL, 0, ?3, 1 WHERE EXISTS (SELECT 1 FROM document_key_state k JOIN documents d ON d.id = k.document_id WHERE k.document_id = ?1 AND k.active_key_version = 1 AND d.owner_id = ?4)",
            )
            .bind(documentId, updatedAt, rosterHashBytes, ownerId),
          db
            .prepare(
              "INSERT INTO device_key_envelopes (document_id, key_version, device_id, wrap_algorithm, suite, context, sender_device_id, sender_public_key_crv, sender_public_key_x, sender_public_key_y, recipient_device_id, recipient_public_key_crv, recipient_public_key_x, recipient_public_key_y, ephemeral_public_key_crv, ephemeral_public_key_x, ephemeral_public_key_y, hkdf_salt, nonce, wrapped_key, pairing_id, sas_transcript_binding, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23 WHERE EXISTS (SELECT 1 FROM document_key_state k JOIN documents d ON d.id = k.document_id WHERE k.document_id = ?1 AND k.active_key_version = 1 AND d.owner_id = ?24)",
            )
            .bind(
              documentId,
              wrap.key_version,
              wrap.device_id,
              wrap.wrap_algorithm,
              wrap.suite,
              wrap.context,
              wrap.sender_device_id,
              wrap.sender_public_key.crv,
              wrap.sender_public_key.x,
              wrap.sender_public_key.y,
              wrap.recipient_device_id,
              wrap.recipient_public_key.crv,
              wrap.recipient_public_key.x,
              wrap.recipient_public_key.y,
              wrap.ephemeral_public_key.crv,
              wrap.ephemeral_public_key.x,
              wrap.ephemeral_public_key.y,
              requireFixedBytes(wrap.hkdf_salt, 32, "hkdf_salt"),
              requireFixedBytes(wrap.nonce, 12, "nonce"),
              requireFixedBytes(wrap.wrapped_key, 48, "wrapped_key"),
              wrap.pairing_id,
              sasBindingColumn(wrap),
              updatedAt,
              ownerId,
            ),
          db
            .prepare(
              "INSERT INTO device_memberships (document_id, key_version, device_id, public_key_crv, public_key_x, public_key_y, role, approver_device_id, pairing_id, mac, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11 WHERE EXISTS (SELECT 1 FROM document_key_state k JOIN documents d ON d.id = k.document_id WHERE k.document_id = ?1 AND k.active_key_version = 1 AND d.owner_id = ?12)",
            )
            .bind(
              documentId,
              membership.key_version,
              membership.device_id,
              membershipKey.crv,
              membershipKey.x,
              membershipKey.y,
              membership.role,
              membership.approver_device_id,
              membership.pairing_id,
              requireDigestBytes(membership.mac, "membership_mac"),
              updatedAt,
              ownerId,
            ),
          db
            .prepare(
              "INSERT INTO key_confirmations (document_id, key_version, device_id, public_key_crv, public_key_x, public_key_y, context, roster_hash, plaintext_cutoff_seq, plaintext_prefix_digest, mac, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12 WHERE EXISTS (SELECT 1 FROM document_key_state k JOIN documents d ON d.id = k.document_id WHERE k.document_id = ?1 AND k.active_key_version = 1 AND d.owner_id = ?13)",
            )
            .bind(
              documentId,
              confirmation.key_version,
              confirmation.device_id,
              confirmationKey.crv,
              confirmationKey.x,
              confirmationKey.y,
              confirmation.context,
              requireDigestBytes(confirmation.roster_hash),
              confirmation.plaintext_cutoff_seq,
              requireDigestBytes(confirmation.plaintext_prefix_digest),
              requireDigestBytes(confirmation.mac, "confirmation_mac"),
              updatedAt,
              ownerId,
            ),
          db
            .prepare(
              "UPDATE devices SET state = 'active', activated_at = ?3 WHERE device_id = ?1 AND owner_id = ?2 AND state = 'pending' AND public_key_x = ?4 AND public_key_y = ?5 AND EXISTS (SELECT 1 FROM document_key_state k JOIN documents d ON d.id = k.document_id WHERE k.document_id = ?6 AND d.owner_id = ?2)",
            )
            .bind(
              deviceId,
              ownerId,
              updatedAt,
              device.public_key_x,
              device.public_key_y,
              documentId,
            ),
          db
            .prepare(
              "UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND (NOT EXISTS (SELECT 1 FROM document_epochs e WHERE e.document_id = ?1 AND e.key_version = 1 AND e.share_count = 1 AND e.closed_at IS NULL) OR NOT EXISTS (SELECT 1 FROM device_key_envelopes w WHERE w.document_id = ?1 AND w.key_version = 1 AND w.device_id = ?2) OR NOT EXISTS (SELECT 1 FROM device_memberships m WHERE m.document_id = ?1 AND m.key_version = 1 AND m.device_id = ?2) OR NOT EXISTS (SELECT 1 FROM key_confirmations c WHERE c.document_id = ?1 AND c.key_version = 1 AND c.device_id = ?2) OR NOT EXISTS (SELECT 1 FROM devices v WHERE v.device_id = ?2 AND v.owner_id = ?3 AND v.state = 'active' AND v.public_key_x = ?4 AND v.public_key_y = ?5) OR NOT EXISTS (SELECT 1 FROM documents d WHERE d.id = ?1 AND d.owner_id = ?3))",
            )
            .bind(
              documentId,
              deviceId,
              ownerId,
              device.public_key_x,
              device.public_key_y,
            ),
          db
            .prepare(
              `SELECT k.* FROM document_key_state k JOIN documents d ON d.id = k.document_id WHERE k.document_id = ?1 AND d.owner_id = ?2`,
            )
            .bind(documentId, ownerId),
          db
            .prepare(
              `SELECT e.* FROM document_epochs e JOIN documents d ON d.id = e.document_id WHERE e.document_id = ?1 AND e.key_version = 1 AND d.owner_id = ?2`,
            )
            .bind(documentId, ownerId),
          db
            .prepare(
              `SELECT w.* FROM device_key_envelopes w JOIN documents d ON d.id = w.document_id WHERE w.document_id = ?1 AND w.key_version = 1 AND w.device_id = ?2 AND d.owner_id = ?3`,
            )
            .bind(documentId, deviceId, ownerId),
          db
            .prepare(
              `SELECT m.* FROM device_memberships m JOIN documents d ON d.id = m.document_id WHERE m.document_id = ?1 AND m.key_version = 1 AND m.device_id = ?2 AND d.owner_id = ?3`,
            )
            .bind(documentId, deviceId, ownerId),
          db
            .prepare(
              `SELECT c.* FROM key_confirmations c JOIN documents d ON d.id = c.document_id WHERE c.document_id = ?1 AND c.key_version = 1 AND c.device_id = ?2 AND d.owner_id = ?3`,
            )
            .bind(documentId, deviceId, ownerId),
        ]);
      } catch (error) {
        return resolveInitializationFailure({
          ownerId,
          documentId,
          deviceId,
          cutoff,
          wrap,
          membership,
          cause: error,
        });
      }
      const state = results[9].results[0];
      const epoch = results[10].results[0];
      const wrapRow = results[11].results[0];
      const membershipRow = results[12].results[0];
      const confirmationRow = results[13].results[0];
      if (!state || !epoch || !wrapRow || !membershipRow) {
        await ownedDocument(ownerId, documentId);
        throw new SyncError("temporarily_unavailable");
      }
      return {
        status: "initialized",
        keyState: keyStateWire(state),
        epoch: epochRecord(epoch),
        wrap: keyEnvelopeWire(wrapRow),
        membership: membershipWire(membershipRow),
        confirmation: confirmationRow
          ? confirmationWire(confirmationRow)
          : null,
      };
    },

    // Epoch advancement compare-and-set. The winner closes the expected epoch,
    // opens exactly one next epoch, and moves the active version, rotation id,
    // and roster hash together. Every guard and mutation repeats the document
    // owner fence, so an ownership race cannot close or open an epoch. A lost
    // version or rotation-id compare-and-set is rotation_conflict; a stale
    // roster hash is roster_mismatch. The full rotation transaction (wraps,
    // memberships, confirmations, transition, survivor checks, share
    // reservations, and rate limits) is issue #206.
    async advanceEpoch(ownerId, documentId, input) {
      await ownedDocument(ownerId, documentId);
      const expectedActiveKeyVersion = requireEpoch(
        input.expectedActiveKeyVersion,
      );
      const keyVersion = requireEpoch(input.keyVersion);
      if (keyVersion !== expectedActiveKeyVersion + 1)
        throw new SyncError("malformed_request");
      if (typeof input.expectedRotationId !== "string")
        throw new SyncError("malformed_request");
      if (expectedActiveKeyVersion === 1) {
        if (input.expectedRotationId !== "")
          throw new SyncError("malformed_request");
      } else {
        requireRotationId(input.expectedRotationId);
      }
      const rotationId = requireRotationId(input.rotationId);
      const expectedRosterHash = requireDigestBytes(
        input.expectedRosterHash,
        "roster_hash",
      );
      const rosterHash = requireDigestBytes(input.rosterHash, "roster_hash");
      const closedRosterHash =
        input.closedRosterHash === undefined
          ? expectedRosterHash
          : requireDigestBytes(input.closedRosterHash, "closed_roster_hash");
      const shareCount = requireCount(input.shareCount ?? 0);
      if (shareCount > 64) throw new SyncError("malformed_request");
      const current = requireTimestamp(now());
      const currentState = await readKeyStateRow(documentId, ownerId);
      if (!currentState) {
        await ownedDocument(ownerId, documentId);
        throw new SyncError("key_not_initialized");
      }

      let results;
      try {
        results = await db.batch([
          db
            .prepare(
              "UPDATE document_key_state SET active_key_version = NULL WHERE document_id = ?1 AND (active_key_version <> ?2 OR rotation_id <> ?3) AND EXISTS (SELECT 1 FROM documents d WHERE d.id = ?1 AND d.owner_id = ?4)",
            )
            .bind(
              documentId,
              expectedActiveKeyVersion,
              input.expectedRotationId,
              ownerId,
            ),
          db
            .prepare(
              "UPDATE document_key_state SET roster_hash = NULL WHERE document_id = ?1 AND active_key_version = ?2 AND rotation_id = ?3 AND roster_hash <> ?4 AND EXISTS (SELECT 1 FROM documents d WHERE d.id = ?1 AND d.owner_id = ?5)",
            )
            .bind(
              documentId,
              expectedActiveKeyVersion,
              input.expectedRotationId,
              expectedRosterHash,
              ownerId,
            ),
          db
            .prepare(
              "UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND NOT EXISTS (SELECT 1 FROM document_epochs e WHERE e.document_id = ?1 AND e.key_version = ?2 AND e.closed_at IS NULL) AND EXISTS (SELECT 1 FROM documents d WHERE d.id = ?1 AND d.owner_id = ?3)",
            )
            .bind(documentId, expectedActiveKeyVersion, ownerId),
          db
            .prepare(
              "UPDATE document_epochs SET closed_at = ?3, roster_hash = ?4 WHERE document_id = ?1 AND key_version = ?2 AND closed_at IS NULL AND EXISTS (SELECT 1 FROM documents d WHERE d.id = ?1 AND d.owner_id = ?5)",
            )
            .bind(
              documentId,
              expectedActiveKeyVersion,
              current,
              closedRosterHash,
              ownerId,
            ),
          db
            .prepare(
              `INSERT INTO document_epochs (document_id, key_version, created_at, closed_at, change_count, roster_hash, share_count) SELECT ?1, ?2, ?3, NULL, 0, ?4, ?5 WHERE EXISTS (SELECT 1 FROM document_key_state k JOIN documents d ON d.id = k.document_id WHERE k.document_id = ?1 AND k.active_key_version = ?6 AND k.rotation_id = ?7 AND k.roster_hash = ?8 AND d.owner_id = ?9)`,
            )
            .bind(
              documentId,
              keyVersion,
              current,
              rosterHash,
              shareCount,
              expectedActiveKeyVersion,
              input.expectedRotationId,
              expectedRosterHash,
              ownerId,
            ),
          db
            .prepare(
              "UPDATE document_key_state SET active_key_version = ?2, rotation_id = ?3, roster_hash = ?4, roster_revision = roster_revision + 1, write_paused = 0, pending_cutover = 0, updated_at = ?5 WHERE document_id = ?1 AND active_key_version = ?6 AND rotation_id = ?7 AND roster_hash = ?8 AND EXISTS (SELECT 1 FROM documents d WHERE d.id = ?1 AND d.owner_id = ?9)",
            )
            .bind(
              documentId,
              keyVersion,
              rotationId,
              rosterHash,
              current,
              expectedActiveKeyVersion,
              input.expectedRotationId,
              expectedRosterHash,
              ownerId,
            ),
          db
            .prepare(
              "UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND (active_key_version <> ?2 OR rotation_id <> ?3) AND EXISTS (SELECT 1 FROM documents d WHERE d.id = ?1 AND d.owner_id = ?4)",
            )
            .bind(documentId, keyVersion, rotationId, ownerId),
          db
            .prepare(
              `SELECT k.* FROM document_key_state k JOIN documents d ON d.id = k.document_id WHERE k.document_id = ?1 AND d.owner_id = ?2`,
            )
            .bind(documentId, ownerId),
          db
            .prepare(
              `SELECT e.* FROM document_epochs e JOIN documents d ON d.id = e.document_id WHERE e.document_id = ?1 AND e.key_version = ?2 AND d.owner_id = ?3`,
            )
            .bind(documentId, keyVersion, ownerId),
        ]);
      } catch (error) {
        const detail = `${error?.message ?? ""} ${error?.cause?.message ?? ""}`;
        const state = await readKeyStateRow(documentId, ownerId);
        if (state && detail.includes("document_key_state.active_key_version")) {
          throw conflict("rotation_conflict", keyStateWire(state));
        }
        if (state && detail.includes("document_key_state.roster_hash")) {
          throw conflict("roster_mismatch", keyStateWire(state));
        }
        if (detail.includes("document_epochs.document_id")) {
          throw conflict(
            "rotation_conflict",
            state ? keyStateWire(state) : null,
          );
        }
        throw storageError(error);
      }
      const state = results[7].results[0];
      const epoch = results[8].results[0];
      if (!state || !epoch) {
        await ownedDocument(ownerId, documentId);
        throw new SyncError("temporarily_unavailable");
      }
      return {
        status: "committed",
        keyState: keyStateWire(state),
        epoch: epochRecord(epoch),
      };
    },
  };
}

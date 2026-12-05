import {
  SyncError,
  requireDocumentId,
} from "../../../packages/sync-contract/contract.mjs";
import {
  bytesToBase64Url,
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
const envelopeColumns =
  "document_id, key_version, device_id, wrap_algorithm, suite, context, sender_device_id, sender_public_key_crv, sender_public_key_x, sender_public_key_y, recipient_device_id, recipient_public_key_crv, recipient_public_key_x, recipient_public_key_y, ephemeral_public_key_crv, ephemeral_public_key_x, ephemeral_public_key_y, hkdf_salt, nonce, wrapped_key, pairing_id, sas_transcript_binding";
const membershipColumns =
  "document_id, key_version, device_id, public_key_crv, public_key_x, public_key_y, role, approver_device_id, pairing_id, mac";

function conflict(code, keyState) {
  const error = new SyncError(code);
  if (keyState) error.keyState = keyState;
  return error;
}

function checkEpochOneRecords({
  documentId,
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
    wrap.context !== "self"
  )
    throw new SyncError("malformed_request");
  if (
    membership.document_id !== documentId ||
    membership.key_version !== 1 ||
    membership.device_id !== deviceId ||
    membership.role !== "self"
  )
    throw new SyncError("malformed_request");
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
}

async function readEpochRecord(db, documentId, keyVersion) {
  const row = await db
    .prepare(
      `SELECT ${epochColumns} FROM document_epochs WHERE document_id = ?1 AND key_version = ?2`,
    )
    .bind(documentId, keyVersion)
    .first();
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

  async function readKeyStateRow(documentId) {
    return db
      .prepare(
        `SELECT ${keyStateColumns} FROM document_key_state WHERE document_id = ?1`,
      )
      .bind(documentId)
      .first();
  }

  async function readDeviceRow(ownerId, deviceId) {
    return db
      .prepare(
        "SELECT state FROM devices WHERE device_id = ?1 AND owner_id = ?2",
      )
      .bind(deviceId, ownerId)
      .first();
  }

  async function epochOneIdentity(documentId, deviceId) {
    const wrap = await db
      .prepare(
        `SELECT ${envelopeColumns} FROM device_key_envelopes WHERE document_id = ?1 AND key_version = 1 AND device_id = ?2`,
      )
      .bind(documentId, deviceId)
      .first();
    const membership = await db
      .prepare(
        `SELECT ${membershipColumns} FROM device_memberships WHERE document_id = ?1 AND key_version = 1 AND device_id = ?2`,
      )
      .bind(documentId, deviceId)
      .first();
    return { wrap, membership };
  }

  async function hasAesChange(documentId) {
    const row = await db
      .prepare(
        "SELECT 1 AS found FROM changes WHERE document_id = ?1 AND crypto_alg = 'AES-256-GCM' LIMIT 1",
      )
      .bind(documentId)
      .first();
    return row !== null && row !== undefined;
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
    const state = await readKeyStateRow(documentId);
    if (state) {
      const stored = await epochOneIdentity(documentId, deviceId);
      const keyState = keyStateWire(state);
      const epoch = await readEpochRecord(db, documentId, 1);
      if (
        stored.wrap &&
        stored.membership &&
        epoch &&
        keyEnvelopeIdentity(keyEnvelopeWire(stored.wrap)) ===
          keyEnvelopeIdentity(wrap) &&
        membershipIdentity(membershipWire(stored.membership)) ===
          membershipIdentity(membership)
      ) {
        return { status: "read_back", keyState, epoch };
      }
      throw conflict("key_state_conflict", keyState);
    }
    const document = await ownedDocument(ownerId, documentId);
    if (document.last_seq !== cutoff) {
      const error = new SyncError("cutoff_conflict");
      error.cutoff = document.last_seq;
      throw error;
    }
    if (await hasAesChange(documentId))
      throw new SyncError("temporarily_unavailable");
    throw storageError(cause);
  }

  return {
    async readKeyState(ownerId, documentId) {
      await ownedDocument(ownerId, documentId);
      const row = await readKeyStateRow(documentId);
      return row ? keyStateWire(row) : null;
    },

    async readEpoch(ownerId, documentId, keyVersion) {
      await ownedDocument(ownerId, documentId);
      requireEpoch(keyVersion);
      const row = await db
        .prepare(
          `SELECT ${epochColumns} FROM document_epochs WHERE document_id = ?1 AND key_version = ?2`,
        )
        .bind(documentId, keyVersion)
        .first();
      return row ? epochRecord(row) : null;
    },

    async listEpochs(ownerId, documentId) {
      await ownedDocument(ownerId, documentId);
      const rows = await db
        .prepare(
          `SELECT ${epochColumns} FROM document_epochs WHERE document_id = ?1 ORDER BY key_version`,
        )
        .bind(documentId)
        .all();
      return rows.results.map(epochRecord);
    },

    // Epoch-1 initialization. Exactly one compare-and-set can commit. The CAS
    // requires the owned document's last_seq to equal the submitted cutoff, no
    // existing key state, and no AES change row, and it verifies the insert with
    // changes() = 1 so a zero-row insert aborts the whole batch. The stored
    // self wrap and membership are the immutable operation identity used by the
    // lost-response read-back branch; the confirmation is deliberately not
    // compared because a later enrollment reissues the confirmation set.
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
      const updatedAt = requireTimestamp(input.updatedAt ?? now());
      const { wrap, membership, confirmation } = input;
      checkEpochOneRecords({
        documentId,
        deviceId,
        rosterHash,
        prefixDigest,
        cutoff,
        wrap,
        membership,
        confirmation,
      });

      const currentState = await readKeyStateRow(documentId);
      if (currentState) {
        const stored = await epochOneIdentity(documentId, deviceId);
        if (
          stored.wrap &&
          stored.membership &&
          keyEnvelopeIdentity(keyEnvelopeWire(stored.wrap)) ===
            keyEnvelopeIdentity(wrap) &&
          membershipIdentity(membershipWire(stored.membership)) ===
            membershipIdentity(membership)
        ) {
          return {
            status: "read_back",
            keyState: keyStateWire(currentState),
            epoch: await readEpochRecord(db, documentId, 1),
          };
        }
        throw conflict("key_state_conflict", keyStateWire(currentState));
      }

      const device = await readDeviceRow(ownerId, deviceId);
      if (!device) throw new SyncError("not_found");
      if (device.state === "revoked") throw new SyncError("device_revoked");
      if (device.state === "active") throw new SyncError("key_state_conflict");
      if (document.last_seq !== cutoff) {
        const error = new SyncError("cutoff_conflict");
        error.cutoff = document.last_seq;
        throw error;
      }
      if (await hasAesChange(documentId))
        throw new SyncError("temporarily_unavailable");

      const membershipKey = membership.public_key;
      const confirmationKey = confirmation.public_key;
      let results;
      try {
        results = await db.batch([
          db
            .prepare(
              "INSERT INTO document_key_state (document_id, active_key_version, roster_hash, plaintext_cutoff_seq, plaintext_prefix_digest, write_paused, pending_cutover, rotation_id, updated_at) SELECT ?1, 1, ?2, ?3, ?4, 0, 0, '', ?5 FROM documents d WHERE d.id = ?1 AND d.owner_id = ?6 AND d.last_seq = ?3 AND NOT EXISTS (SELECT 1 FROM document_key_state k WHERE k.document_id = ?1) AND NOT EXISTS (SELECT 1 FROM changes c WHERE c.document_id = ?1 AND c.crypto_alg = 'AES-256-GCM') AND EXISTS (SELECT 1 FROM devices v WHERE v.device_id = ?7 AND v.owner_id = ?6 AND v.state = 'pending')",
            )
            .bind(
              documentId,
              rosterHashBytes,
              cutoff,
              prefixDigestBytes,
              updatedAt,
              ownerId,
              deviceId,
            ),
          db
            .prepare(
              "UPDATE documents SET last_seq = NULL WHERE id = ?1 AND changes() <> 1",
            )
            .bind(documentId),
          db
            .prepare(
              "INSERT INTO document_epochs (document_id, key_version, created_at, closed_at, change_count, roster_hash, share_count) SELECT ?1, 1, ?2, NULL, 0, ?3, 1 WHERE EXISTS (SELECT 1 FROM document_key_state WHERE document_id = ?1 AND active_key_version = 1)",
            )
            .bind(documentId, updatedAt, rosterHashBytes),
          db
            .prepare(
              "INSERT INTO device_key_envelopes (document_id, key_version, device_id, wrap_algorithm, suite, context, sender_device_id, sender_public_key_crv, sender_public_key_x, sender_public_key_y, recipient_device_id, recipient_public_key_crv, recipient_public_key_x, recipient_public_key_y, ephemeral_public_key_crv, ephemeral_public_key_x, ephemeral_public_key_y, hkdf_salt, nonce, wrapped_key, pairing_id, sas_transcript_binding, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23 WHERE EXISTS (SELECT 1 FROM document_key_state WHERE document_id = ?1 AND active_key_version = 1)",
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
            ),
          db
            .prepare(
              "INSERT INTO device_memberships (document_id, key_version, device_id, public_key_crv, public_key_x, public_key_y, role, approver_device_id, pairing_id, mac, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11 WHERE EXISTS (SELECT 1 FROM document_key_state WHERE document_id = ?1 AND active_key_version = 1)",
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
            ),
          db
            .prepare(
              "INSERT INTO key_confirmations (document_id, key_version, device_id, public_key_crv, public_key_x, public_key_y, context, roster_hash, plaintext_cutoff_seq, plaintext_prefix_digest, mac, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12 WHERE EXISTS (SELECT 1 FROM document_key_state WHERE document_id = ?1 AND active_key_version = 1)",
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
            ),
          db
            .prepare(
              "UPDATE devices SET state = 'active', activated_at = ?3 WHERE device_id = ?1 AND owner_id = ?2 AND state = 'pending'",
            )
            .bind(deviceId, ownerId, updatedAt),
          db
            .prepare(
              "UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND (NOT EXISTS (SELECT 1 FROM document_epochs e WHERE e.document_id = ?1 AND e.key_version = 1 AND e.share_count = 1 AND e.closed_at IS NULL) OR NOT EXISTS (SELECT 1 FROM device_key_envelopes w WHERE w.document_id = ?1 AND w.key_version = 1 AND w.device_id = ?2) OR NOT EXISTS (SELECT 1 FROM device_memberships m WHERE m.document_id = ?1 AND m.key_version = 1 AND m.device_id = ?2) OR NOT EXISTS (SELECT 1 FROM key_confirmations c WHERE c.document_id = ?1 AND c.key_version = 1 AND c.device_id = ?2) OR NOT EXISTS (SELECT 1 FROM devices d WHERE d.device_id = ?2 AND d.owner_id = ?3 AND d.state = 'active'))",
            )
            .bind(documentId, deviceId, ownerId),
          db
            .prepare(
              `SELECT ${keyStateColumns} FROM document_key_state WHERE document_id = ?1`,
            )
            .bind(documentId),
          db
            .prepare(
              `SELECT ${epochColumns} FROM document_epochs WHERE document_id = ?1 AND key_version = 1`,
            )
            .bind(documentId),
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
      const state = results[8].results[0];
      const epoch = results[9].results[0];
      if (!state || !epoch) throw new SyncError("temporarily_unavailable");
      return {
        status: "initialized",
        keyState: keyStateWire(state),
        epoch: epochRecord(epoch),
      };
    },

    // Epoch advancement compare-and-set. The winner closes the expected epoch,
    // opens exactly one next epoch, and moves the active version, rotation id,
    // and roster hash together. A lost version or rotation-id compare-and-set is
    // rotation_conflict; a stale roster hash is roster_mismatch. The full
    // rotation transaction (wraps, memberships, confirmations, transition,
    // survivor checks, share reservations, and rate limits) is issue #206.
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
      const closedAt = requireTimestamp(input.closedAt ?? now());
      const updatedAt = requireTimestamp(input.updatedAt ?? closedAt);
      const currentState = await readKeyStateRow(documentId);
      if (!currentState) throw new SyncError("key_not_initialized");

      let results;
      try {
        results = await db.batch([
          db
            .prepare(
              "UPDATE document_key_state SET active_key_version = NULL WHERE document_id = ?1 AND (active_key_version <> ?2 OR rotation_id <> ?3)",
            )
            .bind(
              documentId,
              expectedActiveKeyVersion,
              input.expectedRotationId,
            ),
          db
            .prepare(
              "UPDATE document_key_state SET roster_hash = NULL WHERE document_id = ?1 AND active_key_version = ?2 AND rotation_id = ?3 AND roster_hash <> ?4",
            )
            .bind(
              documentId,
              expectedActiveKeyVersion,
              input.expectedRotationId,
              expectedRosterHash,
            ),
          db
            .prepare(
              "UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND NOT EXISTS (SELECT 1 FROM document_epochs e WHERE e.document_id = ?1 AND e.key_version = ?2 AND e.closed_at IS NULL)",
            )
            .bind(documentId, expectedActiveKeyVersion),
          db
            .prepare(
              "UPDATE document_epochs SET closed_at = ?3, roster_hash = ?4 WHERE document_id = ?1 AND key_version = ?2 AND closed_at IS NULL",
            )
            .bind(
              documentId,
              expectedActiveKeyVersion,
              closedAt,
              closedRosterHash,
            ),
          db
            .prepare(
              "INSERT INTO document_epochs (document_id, key_version, created_at, closed_at, change_count, roster_hash, share_count) SELECT ?1, ?2, ?3, NULL, 0, ?4, ?5 WHERE EXISTS (SELECT 1 FROM document_key_state WHERE document_id = ?1 AND active_key_version = ?6 AND rotation_id = ?7 AND roster_hash = ?8)",
            )
            .bind(
              documentId,
              keyVersion,
              closedAt,
              rosterHash,
              shareCount,
              expectedActiveKeyVersion,
              input.expectedRotationId,
              expectedRosterHash,
            ),
          db
            .prepare(
              "UPDATE document_key_state SET active_key_version = ?2, rotation_id = ?3, roster_hash = ?4, write_paused = 0, pending_cutover = 0, updated_at = ?5 WHERE document_id = ?1 AND active_key_version = ?6 AND rotation_id = ?7 AND roster_hash = ?8",
            )
            .bind(
              documentId,
              keyVersion,
              rotationId,
              rosterHash,
              updatedAt,
              expectedActiveKeyVersion,
              input.expectedRotationId,
              expectedRosterHash,
            ),
          db
            .prepare(
              "UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND (active_key_version <> ?2 OR rotation_id <> ?3)",
            )
            .bind(documentId, keyVersion, rotationId),
          db
            .prepare(
              `SELECT ${keyStateColumns} FROM document_key_state WHERE document_id = ?1`,
            )
            .bind(documentId),
          db
            .prepare(
              `SELECT ${epochColumns} FROM document_epochs WHERE document_id = ?1 AND key_version = ?2`,
            )
            .bind(documentId, keyVersion),
        ]);
      } catch (error) {
        const detail = `${error?.message ?? ""} ${error?.cause?.message ?? ""}`;
        const state = await readKeyStateRow(documentId);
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
      if (!state || !epoch) throw new SyncError("temporarily_unavailable");
      return {
        status: "committed",
        keyState: keyStateWire(state),
        epoch: epochRecord(epoch),
      };
    },
  };
}

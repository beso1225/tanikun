import {
  SyncError,
  requireDocumentId,
} from "../../../packages/sync-contract/contract.mjs";
import {
  keyEnvelopeIdentity,
  keyEnvelopeWire,
  requireDeviceId,
  requireEpoch,
  requireFixedBytes,
  requireKeyEnvelope,
  requireTimestamp,
  sasBindingColumn,
  storageError,
} from "./e2ee-data.mjs";

const envelopeColumns =
  "document_id, key_version, device_id, wrap_algorithm, suite, context, sender_device_id, sender_public_key_crv, sender_public_key_x, sender_public_key_y, recipient_device_id, recipient_public_key_crv, recipient_public_key_x, recipient_public_key_y, ephemeral_public_key_crv, ephemeral_public_key_x, ephemeral_public_key_y, hkdf_salt, nonce, wrapped_key, pairing_id, sas_transcript_binding, created_at";

export function createKeyEnvelopeRepository(db, { now = Date.now } = {}) {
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

  async function requireDevicePublicKey(ownerId, deviceId, publicKey) {
    const device = await db
      .prepare(
        "SELECT owner_id, public_key_crv, public_key_x, public_key_y FROM devices WHERE device_id = ?1",
      )
      .bind(deviceId)
      .first();
    if (!device || device.owner_id !== ownerId)
      throw new SyncError("not_found");
    if (
      device.public_key_crv !== publicKey.crv ||
      device.public_key_x !== publicKey.x ||
      device.public_key_y !== publicKey.y
    )
      throw new SyncError("device_key_conflict");
    return device;
  }

  async function findRow(documentId, keyVersion, deviceId) {
    return db
      .prepare(
        `SELECT ${envelopeColumns} FROM device_key_envelopes WHERE document_id = ?1 AND key_version = ?2 AND device_id = ?3`,
      )
      .bind(documentId, keyVersion, deviceId)
      .first();
  }

  return {
    // One envelope per (document, epoch, device). A byte-equal retry is a
    // no-write duplicate; a different envelope in the same slot is a conflict.
    // A missing or foreign device is an indistinguishable not_found. A revoked
    // device receives no new wrap, and the document owner must equal the
    // device and sender owners.
    async addKeyEnvelope(ownerId, documentId, record) {
      await ownedDocument(ownerId, documentId);
      requireKeyEnvelope(record);
      if (record.document_id !== documentId)
        throw new SyncError("malformed_request");
      requireEpoch(record.key_version);
      requireDeviceId(record.device_id);
      requireDeviceId(record.sender_device_id);
      await requireDevicePublicKey(
        ownerId,
        record.recipient_device_id,
        record.recipient_public_key,
      );
      await requireDevicePublicKey(
        ownerId,
        record.sender_device_id,
        record.sender_public_key,
      );
      const existing = await findRow(
        documentId,
        record.key_version,
        record.device_id,
      );
      if (existing) {
        if (
          keyEnvelopeIdentity(keyEnvelopeWire(existing)) ===
          keyEnvelopeIdentity(record)
        )
          return keyEnvelopeWire(existing);
        throw new SyncError("key_state_conflict");
      }
      const createdAt = requireTimestamp(now());
      let results;
      try {
        results = await db.batch([
          db
            .prepare(
              "INSERT INTO device_key_envelopes (document_id, key_version, device_id, wrap_algorithm, suite, context, sender_device_id, sender_public_key_crv, sender_public_key_x, sender_public_key_y, recipient_device_id, recipient_public_key_crv, recipient_public_key_x, recipient_public_key_y, ephemeral_public_key_crv, ephemeral_public_key_x, ephemeral_public_key_y, hkdf_salt, nonce, wrapped_key, pairing_id, sas_transcript_binding, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23 WHERE EXISTS (SELECT 1 FROM documents d WHERE d.id = ?1 AND d.owner_id = ?24) AND EXISTS (SELECT 1 FROM devices v WHERE v.device_id = ?3 AND v.owner_id = ?24 AND v.state <> 'revoked' AND v.public_key_x = ?13 AND v.public_key_y = ?14) AND EXISTS (SELECT 1 FROM devices s WHERE s.device_id = ?7 AND s.owner_id = ?24 AND s.state <> 'revoked' AND s.public_key_x = ?9 AND s.public_key_y = ?10) AND EXISTS (SELECT 1 FROM document_epochs e WHERE e.document_id = ?1 AND e.key_version = ?2)",
            )
            .bind(
              documentId,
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
              requireFixedBytes(record.hkdf_salt, 32, "hkdf_salt"),
              requireFixedBytes(record.nonce, 12, "nonce"),
              requireFixedBytes(record.wrapped_key, 48, "wrapped_key"),
              record.pairing_id,
              sasBindingColumn(record),
              createdAt,
              ownerId,
            ),
          db
            .prepare(
              `SELECT ${envelopeColumns} FROM device_key_envelopes WHERE document_id = ?1 AND key_version = ?2 AND device_id = ?3`,
            )
            .bind(documentId, record.key_version, record.device_id),
        ]);
      } catch (error) {
        const detail = `${error?.message ?? ""} ${error?.cause?.message ?? ""}`;
        if (detail.includes("UNIQUE constraint failed: device_key_envelopes"))
          throw new SyncError("key_state_conflict");
        throw storageError(error);
      }
      if (results[0].meta.changes !== 1) {
        const device = await db
          .prepare(
            "SELECT owner_id, state, public_key_x, public_key_y FROM devices WHERE device_id = ?1",
          )
          .bind(record.device_id)
          .first();
        if (!device || device.owner_id !== ownerId)
          throw new SyncError("not_found");
        if (device.state === "revoked") throw new SyncError("device_revoked");
        const sender = await db
          .prepare("SELECT owner_id, state FROM devices WHERE device_id = ?1")
          .bind(record.sender_device_id)
          .first();
        if (!sender || sender.owner_id !== ownerId)
          throw new SyncError("not_found");
        if (sender.state === "revoked") throw new SyncError("device_revoked");
        const epoch = await db
          .prepare(
            "SELECT 1 AS found FROM document_epochs WHERE document_id = ?1 AND key_version = ?2",
          )
          .bind(documentId, record.key_version)
          .first();
        if (!epoch) throw new SyncError("epoch_unknown");
        throw new SyncError("not_found");
      }
      return keyEnvelopeWire(results[1].results[0]);
    },

    // The default range covers every epoch. A key-state page narrows it to its
    // own epoch range so a retained history never has to fit one response.
    async listDeviceEnvelopes(
      ownerId,
      documentId,
      deviceId,
      { afterKeyVersion = 0, throughKeyVersion = null } = {},
    ) {
      await ownedDocument(ownerId, documentId);
      requireDeviceId(deviceId);
      if (!Number.isSafeInteger(afterKeyVersion) || afterKeyVersion < 0)
        throw new SyncError("malformed_request");
      if (
        throughKeyVersion !== null &&
        (!Number.isSafeInteger(throughKeyVersion) ||
          throughKeyVersion <= afterKeyVersion)
      )
        throw new SyncError("malformed_request");
      const device = await db
        .prepare(
          "SELECT 1 AS found FROM devices WHERE device_id = ?1 AND owner_id = ?2",
        )
        .bind(deviceId, ownerId)
        .first();
      if (!device) throw new SyncError("not_found");
      const rows =
        throughKeyVersion === null
          ? await db
              .prepare(
                `SELECT ${envelopeColumns} FROM device_key_envelopes WHERE document_id = ?1 AND device_id = ?2 AND key_version > ?3 ORDER BY key_version`,
              )
              .bind(documentId, deviceId, afterKeyVersion)
              .all()
          : await db
              .prepare(
                `SELECT ${envelopeColumns} FROM device_key_envelopes WHERE document_id = ?1 AND device_id = ?2 AND key_version > ?3 AND key_version <= ?4 ORDER BY key_version`,
              )
              .bind(documentId, deviceId, afterKeyVersion, throughKeyVersion)
              .all();
      return rows.results.map(keyEnvelopeWire);
    },

    // Owner-scoped roster query for the transaction owners. It is not exposed
    // through a route; no route returns another device's wraps.
    async listEpochEnvelopes(ownerId, documentId, keyVersion) {
      await ownedDocument(ownerId, documentId);
      requireEpoch(keyVersion);
      const rows = await db
        .prepare(
          `SELECT ${envelopeColumns} FROM device_key_envelopes WHERE document_id = ?1 AND key_version = ?2 ORDER BY device_id`,
        )
        .bind(documentId, keyVersion)
        .all();
      return rows.results.map(keyEnvelopeWire);
    },
  };
}

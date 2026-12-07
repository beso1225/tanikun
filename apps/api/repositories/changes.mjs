import {
  SyncError,
  SYNC_LIMITS,
  envelopeFromRow,
  requireDocumentId,
  validateAppend,
} from "../../../packages/sync-contract/contract.mjs";

const encoder = new TextEncoder();
const rowColumns =
  "c.document_id, c.seq, c.change_id, c.payload, c.envelope_version, c.crypto_alg, c.key_version, c.nonce";

// Errors crossing this boundary expose only protocol codes, never SQL, bound
// values, payloads, or the original exception's cause/stack.
function databaseError(error) {
  if (error instanceof SyncError) return error;
  const detail = `${error?.message ?? ""} ${error?.cause?.message ?? ""}`;
  if (detail.includes("NOT NULL constraint failed: changes.envelope")) {
    return new SyncError("change_conflict");
  }
  if (detail.includes("CHECK constraint failed: sync_sequence_range")) {
    return new SyncError("sequence_exhausted");
  }
  return new SyncError("temporarily_unavailable");
}

function requireOwner(ownerId) {
  if (typeof ownerId !== "string" || ownerId.length === 0)
    throw new SyncError("unauthorized");
}

function sameBytes(left, right) {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

// Two append policies share one sequence, gap, duplicate, conflict, and batch
// implementation. The default dev-bearer policy is the unchanged Phase 4/5
// path. The session policy adds the Phase 6 key-state, pause, epoch, nonce, and
// budget rules in the contract's exact precedence; it never runs in dev-bearer.
export function createChangeRepository(
  db,
  {
    newDocumentId = () => crypto.randomUUID(),
    now = Date.now,
    mode = "dev_bearer",
  } = {},
) {
  if (mode !== "dev_bearer" && mode !== "session")
    throw new TypeError("unsupported sync append mode");
  const sessionPolicy = mode === "session";
  async function owned(ownerId, documentId) {
    requireOwner(ownerId);
    requireDocumentId(documentId);
    try {
      const row = await db
        .prepare(
          "SELECT id, last_seq FROM documents WHERE id = ?1 AND owner_id = ?2",
        )
        .bind(documentId, ownerId)
        .first();
      if (!row) throw new SyncError("not_found");
      return row;
    } catch (error) {
      throw databaseError(error);
    }
  }

  return {
    async bootstrap(ownerId) {
      requireOwner(ownerId);
      const documentId = newDocumentId();
      requireDocumentId(documentId);
      const createdAt = now();
      try {
        const results = await db.batch([
          db
            .prepare(
              "INSERT INTO users (id, created_at) VALUES (?1, ?2) ON CONFLICT(id) DO NOTHING",
            )
            .bind(ownerId, createdAt),
          db
            .prepare(
              "INSERT INTO documents (id, owner_id, created_at) VALUES (?1, ?2, ?3) ON CONFLICT(owner_id) DO NOTHING",
            )
            .bind(documentId, ownerId, createdAt),
          db
            .prepare("SELECT id, last_seq FROM documents WHERE owner_id = ?1")
            .bind(ownerId),
        ]);
        const document = results[2].results[0];
        return { document_id: document.id, cursor: document.last_seq };
      } catch (error) {
        throw databaseError(error);
      }
    },

    findOwnedDocument: owned,

    // Session-mode provisioning. The user row already exists from verified
    // registration; never create an unauthenticated user here. A missing
    // document for an existing session owner is completed idempotently, and
    // the winner is read on the primary in the same batch. The caller's owner
    // is always the server-resolved session user, never a request field.
    async provisionSessionDocument(ownerId) {
      requireOwner(ownerId);
      const documentId = newDocumentId();
      requireDocumentId(documentId);
      const createdAt = now();
      try {
        const results = await db.batch([
          db
            .prepare(
              "INSERT INTO documents (id, owner_id, last_seq, created_at) SELECT ?1, u.id, 0, ?2 FROM users u WHERE u.id = ?3 ON CONFLICT(owner_id) DO NOTHING",
            )
            .bind(documentId, createdAt, ownerId),
          db
            .prepare("SELECT id, last_seq FROM documents WHERE owner_id = ?1")
            .bind(ownerId),
        ]);
        const document = results[1].results[0];
        if (!document) throw new SyncError("temporarily_unavailable");
        return { document_id: document.id, cursor: document.last_seq };
      } catch (error) {
        throw databaseError(error);
      }
    },

    async append(ownerId, documentId, changes) {
      await owned(ownerId, documentId);
      const validated = validateAppend(changes, documentId);
      const ownerFence =
        "EXISTS (SELECT 1 FROM documents d WHERE d.id = ?1 AND d.owner_id = ?2)";
      const scoped = `document_id = ?1 AND ${ownerFence}`;
      const notDuplicate =
        "NOT EXISTS (SELECT 1 FROM changes WHERE document_id = ?1 AND change_id = ?3)";

      async function translateAppendError(error) {
        if (error instanceof SyncError) return error;
        const detail = `${error?.message ?? ""} ${error?.cause?.message ?? ""}`;
        if (detail.includes("NOT NULL constraint failed: documents.last_seq")) {
          const document = await owned(ownerId, documentId);
          return new SyncError("log_gap", document.last_seq);
        }
        if (sessionPolicy) {
          if (
            detail.includes("NOT NULL constraint failed: documents.created_at")
          )
            return new SyncError("key_not_initialized");
          if (
            detail.includes(
              "NOT NULL constraint failed: document_key_state.updated_at",
            )
          )
            return new SyncError("plaintext_not_allowed");
          if (
            detail.includes(
              "NOT NULL constraint failed: document_key_state.write_paused",
            )
          )
            return new SyncError("write_paused");
          if (
            detail.includes(
              "NOT NULL constraint failed: document_key_state.roster_hash",
            )
          )
            return new SyncError("epoch_unknown");
          if (
            detail.includes(
              "NOT NULL constraint failed: document_key_state.pending_cutover",
            )
          )
            return new SyncError("epoch_superseded");
          if (
            detail.includes(
              "NOT NULL constraint failed: document_key_state.rotation_id",
            )
          )
            return new SyncError("nonce_reuse");
          if (detail.includes("NOT NULL constraint failed: changes.payload"))
            return new SyncError("nonce_reuse");
          if (
            detail.includes(
              "CHECK constraint failed: epoch_change_count_budget",
            )
          )
            return new SyncError("epoch_budget_exhausted");
          if (
            detail.includes(
              "UNIQUE constraint failed: session_change_nonces.document_id, session_change_nonces.key_version, session_change_nonces.nonce",
            )
          )
            return new SyncError("nonce_reuse");
        }
        if (detail.includes("NOT NULL constraint failed: changes.envelope")) {
          return new SyncError("change_conflict");
        }
        if (detail.includes("CHECK constraint failed: sync_sequence_range")) {
          return new SyncError("sequence_exhausted");
        }
        return new SyncError("temporarily_unavailable");
      }

      const admission = [
        db
          .prepare(
            "UPDATE documents SET last_seq = NULL WHERE id = ?1 AND owner_id = ?2 AND (" +
              "last_seq != (SELECT COUNT(*) FROM changes WHERE document_id = ?1) OR EXISTS (" +
              "SELECT 1 FROM changes WHERE document_id = ?1 AND seq > documents.last_seq))",
          )
          .bind(documentId, ownerId),
      ];
      if (sessionPolicy) {
        // Session mode is read-only until key state exists. This guard precedes
        // the duplicate, conflict, pause, epoch, and nonce checks, so a legacy
        // none replay is key_not_initialized too.
        admission.push(
          db
            .prepare(
              `UPDATE documents SET created_at = NULL WHERE id = ?1 AND owner_id = ?2 AND NOT EXISTS (SELECT 1 FROM document_key_state WHERE document_id = ?1)`,
            )
            .bind(documentId, ownerId),
        );
        // A single request may not carry two different envelopes for one change
        // id. The conflict ranks after the gap and key-state admission checks and
        // before every phase policy error, so evaluate those checks first.
        const seen = new Map();
        let internalConflict = false;
        for (const item of validated) {
          const prior = seen.get(item.wire.change_id);
          if (prior && !sameBytes(prior, item.canonical))
            internalConflict = true;
          else if (!prior) seen.set(item.wire.change_id, item.canonical);
        }
        if (internalConflict) {
          try {
            await db.batch(admission);
          } catch (error) {
            throw await translateAppendError(error);
          }
          await owned(ownerId, documentId);
          throw new SyncError("change_conflict");
        }
      }

      const statements = [...admission];
      const acceptedIndexes = [];
      if (!sessionPolicy) {
        for (const { wire, payload, nonce, canonical } of validated) {
          statements.push(
            db
              .prepare(
                `UPDATE changes SET envelope = NULL WHERE ${scoped} AND change_id = ?3 AND envelope != ?4`,
              )
              .bind(documentId, ownerId, wire.change_id, canonical),
            db
              .prepare(
                "UPDATE documents SET last_seq = last_seq + 1 WHERE id = ?1 AND owner_id = ?2 AND NOT EXISTS (SELECT 1 FROM changes WHERE document_id = ?1 AND change_id = ?3)",
              )
              .bind(documentId, ownerId, wire.change_id),
            db
              .prepare(
                "INSERT INTO changes (document_id, seq, change_id, payload, envelope_version, crypto_alg, key_version, nonce, envelope, created_at) SELECT ?1, last_seq, ?3, ?4, 1, ?5, ?6, ?7, ?8, ?9 FROM documents WHERE id = ?1 AND owner_id = ?2 AND NOT EXISTS (SELECT 1 FROM changes WHERE document_id = ?1 AND change_id = ?3)",
              )
              .bind(
                documentId,
                ownerId,
                wire.change_id,
                payload,
                wire.crypto_algorithm,
                wire.key_version,
                nonce,
                canonical,
                now(),
              ),
          );
          acceptedIndexes.push(statements.length);
          statements.push(
            db
              .prepare(
                `SELECT change_id, seq AS server_sequence FROM changes WHERE ${scoped} AND change_id = ?3`,
              )
              .bind(documentId, ownerId, wire.change_id),
          );
        }
      } else {
        // Ordered guards run across the whole batch before any write, so a
        // later change_conflict outranks an earlier budget or policy error.
        for (const { wire, canonical } of validated) {
          statements.push(
            db
              .prepare(
                `UPDATE changes SET envelope = NULL WHERE ${scoped} AND change_id = ?3 AND envelope != ?4`,
              )
              .bind(documentId, ownerId, wire.change_id, canonical),
          );
        }
        for (const { wire } of validated) {
          statements.push(
            db
              .prepare(
                `UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND ${ownerFence} AND ?4 = 'none' AND ${notDuplicate}`,
              )
              .bind(documentId, ownerId, wire.change_id, wire.crypto_algorithm),
          );
        }
        for (const { wire } of validated) {
          statements.push(
            db
              .prepare(
                `UPDATE document_key_state SET write_paused = NULL WHERE document_id = ?1 AND ${ownerFence} AND write_paused = 1 AND ${notDuplicate}`,
              )
              .bind(documentId, ownerId, wire.change_id),
          );
        }
        for (const { wire } of validated) {
          statements.push(
            db
              .prepare(
                `UPDATE document_key_state SET roster_hash = NULL WHERE document_id = ?1 AND ${ownerFence} AND ${notDuplicate} AND (?4 > active_key_version OR NOT EXISTS (SELECT 1 FROM document_epochs e WHERE e.document_id = ?1 AND e.key_version = ?4))`,
              )
              .bind(documentId, ownerId, wire.change_id, wire.key_version),
          );
        }
        for (const { wire } of validated) {
          statements.push(
            db
              .prepare(
                `UPDATE document_key_state SET pending_cutover = NULL WHERE document_id = ?1 AND ${ownerFence} AND ${notDuplicate} AND EXISTS (SELECT 1 FROM document_epochs e WHERE e.document_id = ?1 AND e.key_version = ?4 AND e.closed_at IS NOT NULL)`,
              )
              .bind(documentId, ownerId, wire.change_id, wire.key_version),
          );
        }
        for (const { wire, nonce } of validated) {
          statements.push(
            db
              .prepare(
                `UPDATE changes SET payload = NULL WHERE document_id = ?1 AND ${ownerFence} AND ${notDuplicate} AND EXISTS (SELECT 1 FROM changes c WHERE c.document_id = ?1 AND c.crypto_alg = 'AES-256-GCM' AND c.key_version = ?4 AND c.nonce = ?5 AND c.change_id != ?3)`,
              )
              .bind(
                documentId,
                ownerId,
                wire.change_id,
                wire.key_version,
                nonce,
              ),
          );
        }
        const batchAes = validated.filter(
          ({ wire }) => wire.crypto_algorithm === "AES-256-GCM",
        );
        if (batchAes.length > 1) {
          let placeholder = 3;
          const rows = batchAes
            .map(() => {
              const row = `(?${placeholder}, ?${placeholder + 1}, ?${placeholder + 2})`;
              placeholder += 3;
              return row;
            })
            .join(", ");
          statements.push(
            db
              .prepare(
                `WITH batch(change_id, key_version, nonce) AS (VALUES ${rows}) UPDATE document_key_state SET rotation_id = NULL WHERE document_id = ?1 AND ${ownerFence} AND EXISTS (SELECT 1 FROM batch a JOIN batch b ON a.key_version = b.key_version AND a.nonce = b.nonce AND a.change_id < b.change_id WHERE NOT EXISTS (SELECT 1 FROM changes c WHERE c.document_id = ?1 AND c.change_id = a.change_id) AND NOT EXISTS (SELECT 1 FROM changes c WHERE c.document_id = ?1 AND c.change_id = b.change_id))`,
              )
              .bind(
                documentId,
                ownerId,
                ...batchAes.flatMap(({ wire, nonce }) => [
                  wire.change_id,
                  wire.key_version,
                  nonce,
                ]),
              ),
          );
        }
        for (const { wire, payload, nonce, canonical } of validated) {
          const createdAt = now();
          statements.push(
            db
              .prepare(
                `UPDATE document_epochs SET change_count = change_count + 1 WHERE document_id = ?1 AND key_version = ?4 AND closed_at IS NULL AND ${ownerFence} AND ${notDuplicate}`,
              )
              .bind(documentId, ownerId, wire.change_id, wire.key_version),
            db
              .prepare(
                "UPDATE documents SET last_seq = last_seq + 1 WHERE id = ?1 AND owner_id = ?2 AND NOT EXISTS (SELECT 1 FROM changes WHERE document_id = ?1 AND change_id = ?3)",
              )
              .bind(documentId, ownerId, wire.change_id),
            db
              .prepare(
                "INSERT INTO changes (document_id, seq, change_id, payload, envelope_version, crypto_alg, key_version, nonce, envelope, created_at) SELECT ?1, last_seq, ?3, ?4, 1, ?5, ?6, ?7, ?8, ?9 FROM documents WHERE id = ?1 AND owner_id = ?2 AND NOT EXISTS (SELECT 1 FROM changes WHERE document_id = ?1 AND change_id = ?3)",
              )
              .bind(
                documentId,
                ownerId,
                wire.change_id,
                payload,
                wire.crypto_algorithm,
                wire.key_version,
                nonce,
                canonical,
                createdAt,
              ),
            db
              .prepare(
                "INSERT INTO session_change_nonces (document_id, key_version, nonce, change_id, created_at) SELECT ?1, ?4, ?5, ?3, ?9 WHERE ?6 = 'AES-256-GCM' AND changes() = 1 AND EXISTS (SELECT 1 FROM documents d WHERE d.id = ?1 AND d.owner_id = ?2) AND EXISTS (SELECT 1 FROM document_epochs e WHERE e.document_id = ?1 AND e.key_version = ?4 AND e.closed_at IS NULL)",
              )
              .bind(
                documentId,
                ownerId,
                wire.change_id,
                wire.key_version,
                nonce,
                wire.crypto_algorithm,
                null,
                null,
                createdAt,
              ),
          );
          acceptedIndexes.push(statements.length);
          statements.push(
            db
              .prepare(
                `SELECT change_id, seq AS server_sequence FROM changes WHERE ${scoped} AND change_id = ?3`,
              )
              .bind(documentId, ownerId, wire.change_id),
          );
        }
      }
      statements.push(
        db
          .prepare(
            "SELECT last_seq FROM documents WHERE id = ?1 AND owner_id = ?2",
          )
          .bind(documentId, ownerId),
      );
      try {
        const results = await db.batch(statements);
        const last = results.at(-1).results[0];
        if (!last) throw new SyncError("not_found");
        return {
          document_id: documentId,
          accepted: acceptedIndexes.map((index) => results[index].results[0]),
          cursor: last.last_seq,
        };
      } catch (error) {
        throw await translateAppendError(error);
      }
    },

    async lookupChange(ownerId, documentId, changeId) {
      await owned(ownerId, documentId);
      try {
        const row = await db
          .prepare(
            `SELECT ${rowColumns} FROM changes c JOIN documents d ON d.id = c.document_id WHERE c.document_id = ?1 AND d.owner_id = ?2 AND c.change_id = ?3`,
          )
          .bind(documentId, ownerId, changeId)
          .first();
        return row ? envelopeFromRow(row) : null;
      } catch (error) {
        throw databaseError(error);
      }
    },

    async pull(
      ownerId,
      documentId,
      { after = 0, limit = SYNC_LIMITS.maxPageChanges } = {},
    ) {
      await owned(ownerId, documentId);
      if (
        !Number.isSafeInteger(after) ||
        after < 0 ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > SYNC_LIMITS.maxPageChanges
      )
        throw new SyncError("malformed_request");
      try {
        const statements = [
          db
            .prepare(
              "SELECT last_seq FROM documents WHERE id = ?1 AND owner_id = ?2",
            )
            .bind(documentId, ownerId),
          db
            .prepare(
              "SELECT COUNT(*) AS count, MAX(c.seq) AS maximum FROM changes c JOIN documents d ON d.id = c.document_id WHERE d.id = ?1 AND d.owner_id = ?2",
            )
            .bind(documentId, ownerId),
          db
            .prepare(
              // Size only the candidate IDs before retrieving BLOBs. Include the
              // first payload crossing the byte budget for exact JSON sizing.
              `WITH candidates AS (
                SELECT c.seq, 4 * ((length(c.payload) + 2) / 3) AS payload_bytes
                FROM changes c JOIN documents d ON d.id = c.document_id
                WHERE d.id = ?1 AND d.owner_id = ?2 AND c.seq > ?3
                ORDER BY c.seq LIMIT ?4
              ), sizes AS (
                SELECT seq, payload_bytes,
                  SUM(payload_bytes) OVER (ORDER BY seq) AS encoded_bytes
                FROM candidates
              )
              SELECT ${rowColumns} FROM sizes s CROSS JOIN changes c
              WHERE c.document_id = ?1 AND c.seq = s.seq
                AND s.encoded_bytes - s.payload_bytes < ?5
              ORDER BY c.seq LIMIT ?4`,
            )
            .bind(
              documentId,
              ownerId,
              after,
              limit + 1,
              SYNC_LIMITS.maxResponseBytes,
            ),
        ];
        if (sessionPolicy)
          statements.push(
            db
              .prepare(
                "SELECT plaintext_cutoff_seq FROM document_key_state WHERE document_id = ?1 AND EXISTS (SELECT 1 FROM documents d WHERE d.id = ?1 AND d.owner_id = ?2)",
              )
              .bind(documentId, ownerId),
          );
        const results = await db.batch(statements);
        const document = results[0].results[0];
        if (!document) throw new SyncError("not_found");
        const cursor = document.last_seq;
        const integrity = results[1].results[0];
        if (integrity.count !== cursor || (integrity.maximum ?? 0) !== cursor)
          throw new SyncError("log_gap", cursor);
        if (after > cursor) throw new SyncError("cursor_ahead", cursor);
        const rows = results[2].results;
        // The plaintext predicate applies only to the rows that actually
        // belong to this response page. The extra +1 lookahead and any row
        // pushed past the byte or page budget belong to a later page and must
        // not reject this one.
        const plaintextCutoff =
          sessionPolicy && results[3].results[0]
            ? results[3].results[0].plaintext_cutoff_seq
            : null;
        const response = {
          document_id: documentId,
          changes: [],
          next_cursor: after,
          has_more: rows.length > 0,
          cursor,
        };
        let changeBytes = 0;
        for (const row of rows.slice(0, limit)) {
          const change = envelopeFromRow(row);
          const entryBytes = encoder.encode(JSON.stringify(change)).length;
          const header = {
            ...response,
            changes: [],
            next_cursor: row.seq,
            has_more: row.seq < cursor,
          };
          const total =
            encoder.encode(JSON.stringify(header)).length +
            changeBytes +
            entryBytes +
            response.changes.length;
          if (total > SYNC_LIMITS.maxResponseBytes) {
            response.has_more = true;
            break;
          }
          changeBytes += entryBytes;
          response.changes.push(change);
          response.next_cursor = row.seq;
          response.has_more = row.seq < cursor;
        }
        if (plaintextCutoff !== null) {
          for (const change of response.changes) {
            if (
              change.crypto_algorithm === "none" &&
              change.server_sequence > plaintextCutoff
            )
              throw new SyncError("plaintext_not_allowed");
          }
        }
        return response;
      } catch (error) {
        throw databaseError(error);
      }
    },
  };
}

// Session-mode append repository. The HTTP layer selects this policy only after
// its Phase 6 gate is implemented; dev-bearer keeps createChangeRepository.
export function createSessionChangeRepository(db, options = {}) {
  return createChangeRepository(db, { ...options, mode: "session" });
}

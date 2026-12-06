// Phase 6 pairing, activation, rotation, and revocation transactions.
//
// `docs/PHASE_6.md` and `docs/adr/0016-phase-6-e2ee.md` own the contract. This
// module is the only server-side owner of the pairing state machine and of the
// atomic activation, rotation, and revocation batches. It stores public
// ceremony values, ciphertext, and opaque MACs; it never decrypts a payload,
// verifies an AEAD tag, derives a key, or recomputes a MAC.
//
// Every conditional batch proves its own writes. A compare-and-set that loses,
// an unexpected zero-row write, or a missing post-condition aborts the whole D1
// batch through a failing constraint on a row the batch already touched, so a
// failed transaction commits nothing. A guard statement immediately follows the
// mutation it checks because SQLite's `changes()` reports the previous
// statement.
//
// Codes follow `docs/PHASE_6.md` exactly. The contract names a code for every
// consumed or failed pairing state but not for a mutation that is simply early
// (for example an approval before both reveals). Those are `malformed_request`:
// the operation is not valid for the row's current live state, nothing changed,
// and the client re-reads the pairing rather than retrying blindly.
//
// The rate limiter is injected. #209 and #210 construct it with
// `createConfiguredAuthRateLimiter`; this module never owns the
// `AUTH_RATE_LIMIT_KEY`, and an absent limiter is a programming error rather
// than an implicit exemption.
import {
  SyncError,
  requireDocumentId,
} from "../../../packages/sync-contract/contract.mjs";
import { E2EE_LIMITS } from "../../../packages/sync-contract/e2ee.mjs";
import {
  E2EE_RATE_LIMIT_POLICIES,
  E2EE_ROTATION_SPACING_MS,
} from "../rate-limits/policy.mjs";
import {
  E2EE_STORAGE_LIMITS,
  bytesToBase64Url,
  confirmationIdentity,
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
  requireGrantId,
  requireKeyEnvelope,
  requireMembership,
  requireOperationId,
  requirePairingId,
  requireRotationId,
  requireTransition,
  sasBindingColumn,
  storageError,
  toBytes,
  transitionIdentity,
  transitionWire,
} from "./e2ee-data.mjs";
import { createE2eeSideRecordRepository } from "./side-records.mjs";

const pairingColumns =
  "pairing_id, document_id, owner_id, new_device_id, trusted_device_id, state, round, attempts, new_commitment, trusted_commitment, new_nonce, trusted_nonce, new_reveal_mac, trusted_reveal_mac, cancel_reason, terminal_reject_id, created_at, updated_at, expires_at";
const snapshotColumns =
  "grant_id, pairing_id, document_id, owner_id, base_key_version, base_rotation_id, base_roster_hash, proposed_roster_hash, manifest, manifest_mac, proposed_roster, created_at, expires_at";
const keyStateColumns =
  "document_id, active_key_version, roster_hash, roster_revision, plaintext_cutoff_seq, plaintext_prefix_digest, write_paused, pending_cutover, rotation_id, updated_at";
const epochColumns =
  "document_id, key_version, created_at, closed_at, change_count, roster_hash, share_count";
const deviceColumns =
  "device_id, owner_id, state, public_key_crv, public_key_x, public_key_y, credential_digest, credential_expires_at, created_at, activated_at, revoked_at, revoked_at_key_version";
const envelopeColumns =
  "document_id, key_version, device_id, wrap_algorithm, suite, context, sender_device_id, sender_public_key_crv, sender_public_key_x, sender_public_key_y, recipient_device_id, recipient_public_key_crv, recipient_public_key_x, recipient_public_key_y, ephemeral_public_key_crv, ephemeral_public_key_x, ephemeral_public_key_y, hkdf_salt, nonce, wrapped_key, pairing_id, sas_transcript_binding, created_at";
const membershipColumns =
  "document_id, key_version, device_id, public_key_crv, public_key_x, public_key_y, role, approver_device_id, pairing_id, mac, created_at";
const confirmationColumns =
  "document_id, key_version, device_id, public_key_crv, public_key_x, public_key_y, context, roster_hash, plaintext_cutoff_seq, plaintext_prefix_digest, mac, created_at";
const transitionColumns =
  "document_id, from_key_version, to_key_version, rotation_id, roster_hash_from, roster_hash_to, successor_key_commitment, mac_from, mac_to, created_at";
const resetColumns = "pairing_id, from_round, to_round, reject_id, created_at";

// `reserved`, `new_committed`, `trusted_committed`, `revealed`, and `approved`
// are live; `activated` and the failure states are terminal. The schema also
// allows `rejected`, which is unreachable: a human rejection returns the row to
// a fresh `reserved` round and records the per-round rejection, its reject id,
// and the round step in `pairing_round_resets`. A row cannot sit in `rejected`
// and still be live for the next round.
const livePairingStates = Object.freeze([
  "reserved",
  "new_committed",
  "trusted_committed",
  "revealed",
  "approved",
]);
const terminalPairingStates = Object.freeze([
  "activated",
  "expired",
  "canceled",
  "failed",
  "failed_attempts",
]);
const cancelReasons = Object.freeze([
  "user_cancel",
  "sas_mismatch",
  "grant_unverified",
]);

// Every guard statement below raises one of these fixed NOT NULL failures. A
// failure identifies that a guard fired; the diagnosis then re-reads the
// committed state to name the exact lost predicate.
const guardDetail = Object.freeze({
  keyState: "NOT NULL constraint failed: document_key_state.updated_at",
  version: "NOT NULL constraint failed: document_key_state.active_key_version",
  roster: "NOT NULL constraint failed: document_key_state.roster_hash",
  epoch: "NOT NULL constraint failed: document_key_state.pending_cutover",
  epochBudget: "NOT NULL constraint failed: document_key_state.write_paused",
  pairing: "NOT NULL constraint failed: pairings.attempts",
  pairingRound: "NOT NULL constraint failed: pairings.round",
  epochRow: "NOT NULL constraint failed: document_epochs.share_count",
  epochRowGuard: "NOT NULL constraint failed: document_epochs.change_count",
  closedEpoch: "epoch_closed_immutable",
});

function sameBytes(left, right) {
  const a = toBytes(left);
  const b = toBytes(right);
  if (!a || !b || a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

function isLivePairingState(state) {
  return livePairingStates.includes(state);
}

function isTerminalPairingState(state) {
  return terminalPairingStates.includes(state);
}

function conflict(code, keyState) {
  const error = new SyncError(code);
  if (keyState) error.keyState = keyState;
  return error;
}

function rateLimited(retryAfter) {
  const error = new SyncError("rate_limited");
  error.retryAfter =
    Number.isSafeInteger(retryAfter) && retryAfter > 0 ? retryAfter : 1;
  return error;
}

function requireRound(value) {
  if (
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > E2EE_LIMITS.pairingAttempts
  )
    throw new SyncError("malformed_request");
  return value;
}

function requireRejectId(value) {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 64 ||
    !/^[A-Za-z0-9_-]+$/u.test(value)
  )
    throw new SyncError("malformed_request");
  return value;
}

function requireCancelReason(value) {
  if (!cancelReasons.includes(value)) throw new SyncError("malformed_request");
  return value;
}

function detailOf(error) {
  return `${error?.message ?? ""} ${error?.cause?.message ?? ""}`;
}

function guardFired(error, ...details) {
  const detail = detailOf(error);
  return details.some((expected) => detail.includes(expected));
}

function pairingStateRecord(row) {
  return {
    pairingId: row.pairing_id,
    documentId: row.document_id,
    ownerId: row.owner_id,
    newDeviceId: row.new_device_id,
    trustedDeviceId: row.trusted_device_id ?? null,
    state: row.state,
    round: row.round,
    attempts: row.attempts,
    newCommitment:
      row.new_commitment === null ? null : bytesToBase64Url(row.new_commitment),
    trustedCommitment:
      row.trusted_commitment === null
        ? null
        : bytesToBase64Url(row.trusted_commitment),
    newNonce: row.new_nonce === null ? null : bytesToBase64Url(row.new_nonce),
    trustedNonce:
      row.trusted_nonce === null ? null : bytesToBase64Url(row.trusted_nonce),
    newRevealMac:
      row.new_reveal_mac === null ? null : bytesToBase64Url(row.new_reveal_mac),
    trustedRevealMac:
      row.trusted_reveal_mac === null
        ? null
        : bytesToBase64Url(row.trusted_reveal_mac),
    cancelReason: row.cancel_reason ?? null,
    terminalRejectId: row.terminal_reject_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
  };
}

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

function resetRecord(row) {
  return {
    fromRound: row.from_round,
    toRound: row.to_round,
    rejectId: row.reject_id,
    createdAt: row.created_at,
  };
}

function deviceStateRecord(row) {
  return {
    deviceId: row.device_id,
    ownerId: row.owner_id,
    state: row.state,
    publicKey: {
      crv: row.public_key_crv,
      x: row.public_key_x,
      y: row.public_key_y,
    },
    credentialExpiresAt: row.credential_expires_at,
    createdAt: row.created_at,
    activatedAt: row.activated_at ?? null,
    revokedAt: row.revoked_at ?? null,
    revokedAtKeyVersion: row.revoked_at_key_version ?? null,
  };
}

function sameIdentitySet(left, right, identity) {
  if (left.length !== right.length) return false;
  const first = left.map(identity).toSorted();
  const second = right.map(identity).toSorted();
  for (let index = 0; index < first.length; index += 1) {
    if (first[index] !== second[index]) return false;
  }
  return true;
}

function samePublicKey(left, right) {
  return left.crv === right.crv && left.x === right.x && left.y === right.y;
}

function uniqueDeviceIds(records) {
  return (
    new Set(records.map((record) => record.device_id)).size === records.length
  );
}

function stateNotReadyError(row) {
  if (isTerminalPairingState(row.state))
    return new SyncError("pairing_replayed");
  return new SyncError("malformed_request");
}

// The committed rotation is identified by the live rows it wrote, so an exact
// retry needs no second ledger column: the new epoch, its wraps, its
// memberships, its confirmations, and the entering transition are the durable
// record. A regenerated batch produces a different identity and loses with
// `rotation_conflict` instead of being mistaken for the committed one.
function rotationIdentity({
  rosterHashText,
  wraps,
  memberships,
  confirmations,
  transition,
}) {
  return JSON.stringify({
    roster_hash: rosterHashText,
    wraps: wraps.map(keyEnvelopeIdentity).toSorted(),
    memberships: memberships.map(membershipIdentity).toSorted(),
    confirmations: confirmations.map(confirmationIdentity).toSorted(),
    transition: transitionIdentity(transition),
  });
}

// Approval and activation share one structural check of the frozen grant's
// record sets. The Worker compares the committed base records byte for byte,
// requires the proposed set to add exactly the new device's `enrolled`
// membership, and requires one proposed confirmation per proposed member under
// the proposed roster hash. It never authenticates a MAC and never recomputes a
// roster hash; the client does both under keys the Worker never holds.
function assertEnrollmentSets({
  documentId,
  keyVersion,
  newDeviceId,
  trustedDeviceId,
  pairingId,
  proposedRosterHashText,
  cutoff,
  prefixDigestText,
  newDevicePublicKey,
  liveBaseMemberships,
  liveBaseConfirmations,
  baseMemberships,
  baseConfirmations,
  memberships,
  confirmations,
}) {
  if (
    !Array.isArray(baseMemberships) ||
    baseMemberships.length === 0 ||
    !Array.isArray(baseConfirmations) ||
    baseConfirmations.length === 0 ||
    !Array.isArray(memberships) ||
    !Array.isArray(confirmations)
  )
    throw new SyncError("malformed_request");
  if (memberships.length > E2EE_LIMITS.maxDevices)
    throw new SyncError("device_limit_exceeded");
  for (const record of baseMemberships) {
    requireMembership(record);
    if (record.document_id !== documentId || record.key_version !== keyVersion)
      throw new SyncError("malformed_request");
  }
  for (const record of baseConfirmations) {
    requireConfirmation(record);
    if (
      record.document_id !== documentId ||
      record.key_version !== keyVersion ||
      record.plaintext_cutoff_seq !== cutoff ||
      record.plaintext_prefix_digest !== prefixDigestText
    )
      throw new SyncError("malformed_request");
  }
  if (!uniqueDeviceIds(baseMemberships) || !uniqueDeviceIds(baseConfirmations))
    throw new SyncError("malformed_request");
  if (
    !sameIdentitySet(
      baseMemberships,
      liveBaseMemberships,
      membershipIdentity,
    ) ||
    !sameIdentitySet(
      baseConfirmations,
      liveBaseConfirmations,
      confirmationIdentity,
    )
  )
    throw new SyncError("roster_mismatch");
  if (memberships.length !== baseMemberships.length + 1)
    throw new SyncError("roster_mismatch");
  for (const record of memberships) {
    requireMembership(record);
    if (record.document_id !== documentId || record.key_version !== keyVersion)
      throw new SyncError("malformed_request");
  }
  if (!uniqueDeviceIds(memberships)) throw new SyncError("malformed_request");
  const enrolled = memberships.filter(
    (record) => record.device_id === newDeviceId,
  );
  if (
    enrolled.length !== 1 ||
    enrolled[0].role !== "enrolled" ||
    enrolled[0].approver_device_id !== trustedDeviceId ||
    enrolled[0].pairing_id !== pairingId
  )
    throw new SyncError("roster_mismatch");
  if (!samePublicKey(enrolled[0].public_key, newDevicePublicKey))
    throw new SyncError("device_key_conflict");
  const baseIds = new Set(baseMemberships.map((record) => record.device_id));
  for (const record of memberships) {
    if (record.device_id === newDeviceId) continue;
    if (!baseIds.has(record.device_id)) throw new SyncError("roster_mismatch");
    const base = baseMemberships.find(
      (candidate) => candidate.device_id === record.device_id,
    );
    if (membershipIdentity(base) !== membershipIdentity(record))
      throw new SyncError("roster_mismatch");
  }
  if (
    confirmations.length !== memberships.length ||
    !uniqueDeviceIds(confirmations)
  )
    throw new SyncError("roster_mismatch");
  const membershipIds = new Set(memberships.map((record) => record.device_id));
  for (const record of confirmations) {
    requireConfirmation(record);
    if (
      record.document_id !== documentId ||
      record.key_version !== keyVersion ||
      record.context !== "enrollment" ||
      record.roster_hash !== proposedRosterHashText ||
      record.plaintext_cutoff_seq !== cutoff ||
      record.plaintext_prefix_digest !== prefixDigestText ||
      !membershipIds.has(record.device_id)
    )
      throw new SyncError("malformed_request");
  }
  return { enrolled: enrolled[0], memberships, confirmations };
}

function readBackRotation(committed) {
  return {
    status: "read_back",
    keyState: committed.keyState,
    epoch: committed.epoch,
    wraps: committed.wraps,
    memberships: committed.memberships,
    confirmations: committed.confirmations,
    transition: committed.transition,
  };
}

function requireRotationShape({
  survivors,
  wraps,
  memberships,
  confirmations,
}) {
  if (
    !Array.isArray(survivors) ||
    !Array.isArray(wraps) ||
    !Array.isArray(memberships) ||
    !Array.isArray(confirmations)
  )
    throw new SyncError("malformed_request");
  return {
    survivorCount: survivors.length,
    wrapCount: wraps.length,
    membershipCount: memberships.length,
    confirmationCount: confirmations.length,
  };
}

function matchesSnapshot(
  row,
  {
    grantId,
    baseKeyVersion,
    baseRotationId,
    baseRosterBytes,
    proposedRosterBytes,
    manifestBytes,
    manifestMacBytes,
    rosterBytes,
  },
) {
  return (
    row.grant_id === grantId &&
    row.base_key_version === baseKeyVersion &&
    row.base_rotation_id === baseRotationId &&
    sameBytes(row.base_roster_hash, baseRosterBytes) &&
    sameBytes(row.proposed_roster_hash, proposedRosterBytes) &&
    sameBytes(row.manifest, manifestBytes) &&
    sameBytes(row.manifest_mac, manifestMacBytes) &&
    sameBytes(row.proposed_roster, rosterBytes)
  );
}

function activationGuardSql() {
  return "UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND (active_key_version <> ?2 OR rotation_id <> ?3 OR roster_hash <> ?4 OR write_paused = 1 OR NOT EXISTS (SELECT 1 FROM document_epochs e WHERE e.document_id = ?1 AND e.key_version = ?2 AND e.closed_at IS NULL) OR NOT EXISTS (SELECT 1 FROM devices t WHERE t.device_id = ?5 AND t.owner_id = ?6 AND t.state = 'active') OR NOT EXISTS (SELECT 1 FROM devices n WHERE n.device_id = ?7 AND n.owner_id = ?6 AND n.state = 'pending'))";
}

export function createE2eeTransactionRepository(
  db,
  { now = Date.now, rateLimit } = {},
) {
  if (typeof rateLimit !== "function")
    throw new TypeError("Phase 6 transactions require a rate limiter");
  const sideRecords = createE2eeSideRecordRepository(db, { now });

  function currentTime() {
    const value = now();
    if (!Number.isSafeInteger(value) || value < 0)
      throw new SyncError("temporarily_unavailable");
    return value;
  }

  async function read(sql, ...binds) {
    try {
      return await db
        .prepare(sql)
        .bind(...binds)
        .first();
    } catch (error) {
      throw storageError(error);
    }
  }

  async function readAll(sql, ...binds) {
    try {
      const result = await db
        .prepare(sql)
        .bind(...binds)
        .all();
      return result.results;
    } catch (error) {
      throw storageError(error);
    }
  }

  async function ownedDocument(ownerId, documentId) {
    if (typeof ownerId !== "string" || ownerId.length === 0)
      throw new SyncError("unauthorized");
    requireDocumentId(documentId);
    const row = await read(
      "SELECT id FROM documents WHERE id = ?1 AND owner_id = ?2",
      documentId,
      ownerId,
    );
    if (!row) throw new SyncError("not_found");
  }

  function pairingRow(ownerId, documentId, pairingId) {
    return read(
      `SELECT ${pairingColumns} FROM pairings WHERE pairing_id = ?1 AND document_id = ?2 AND owner_id = ?3`,
      pairingId,
      documentId,
      ownerId,
    );
  }

  async function requirePairingRow(ownerId, documentId, pairingId) {
    const row = await pairingRow(ownerId, documentId, pairingId);
    if (!row) throw new SyncError("not_found");
    return row;
  }

  function keyStateRow(documentId) {
    return read(
      `SELECT ${keyStateColumns} FROM document_key_state WHERE document_id = ?1`,
      documentId,
    );
  }

  function epochRow(documentId, keyVersion) {
    return read(
      `SELECT ${epochColumns} FROM document_epochs WHERE document_id = ?1 AND key_version = ?2`,
      documentId,
      keyVersion,
    );
  }

  function snapshotRow(ownerId, documentId, pairingId) {
    return read(
      `SELECT ${snapshotColumns} FROM pairing_grant_snapshots WHERE pairing_id = ?1 AND document_id = ?2 AND owner_id = ?3`,
      pairingId,
      documentId,
      ownerId,
    );
  }

  function deviceRow(ownerId, deviceId) {
    return read(
      `SELECT ${deviceColumns} FROM devices WHERE device_id = ?1 AND owner_id = ?2`,
      deviceId,
      ownerId,
    );
  }

  async function membershipWires(documentId, keyVersion) {
    const rows = await readAll(
      `SELECT ${membershipColumns} FROM device_memberships WHERE document_id = ?1 AND key_version = ?2 ORDER BY device_id`,
      documentId,
      keyVersion,
    );
    return rows.map(membershipWire);
  }

  async function confirmationWires(documentId, keyVersion) {
    const rows = await readAll(
      `SELECT ${confirmationColumns} FROM key_confirmations WHERE document_id = ?1 AND key_version = ?2 ORDER BY device_id`,
      documentId,
      keyVersion,
    );
    return rows.map(confirmationWire);
  }

  async function envelopeWires(documentId, keyVersion) {
    const rows = await readAll(
      `SELECT ${envelopeColumns} FROM device_key_envelopes WHERE document_id = ?1 AND key_version = ?2 ORDER BY device_id`,
      documentId,
      keyVersion,
    );
    return rows.map(keyEnvelopeWire);
  }

  async function transitionWireRow(documentId, toKeyVersion) {
    const row = await read(
      `SELECT ${transitionColumns} FROM epoch_transitions WHERE document_id = ?1 AND to_key_version = ?2`,
      documentId,
      toKeyVersion,
    );
    return row ? transitionWire(row) : null;
  }

  async function countNonRevokedDevices(ownerId) {
    const row = await read(
      "SELECT COUNT(*) AS count FROM devices WHERE owner_id = ?1 AND state <> 'revoked'",
      ownerId,
    );
    return row.count;
  }

  async function admit(policies, subjects) {
    try {
      await rateLimit(policies, subjects);
    } catch (error) {
      if (error?.code === "rate_limited") throw rateLimited(error.retryAfter);
      throw new SyncError("temporarily_unavailable");
    }
  }

  async function expirePairing(row, current) {
    const placeholders = livePairingStates
      .map((_, index) => `?${5 + index}`)
      .join(", ");
    try {
      await db
        .prepare(
          `UPDATE pairings SET state = 'expired', updated_at = ?4 WHERE pairing_id = ?1 AND document_id = ?2 AND owner_id = ?3 AND state IN (${placeholders}) AND expires_at <= ?4`,
        )
        .bind(
          row.pairing_id,
          row.document_id,
          row.owner_id,
          current,
          ...livePairingStates,
        )
        .run();
    } catch (error) {
      throw storageError(error);
    }
    throw new SyncError("pairing_expired");
  }

  // Admission, the exact reject read-back, the stale-round fence, and the
  // server-time expiry check run in that order for every pairing mutation.
  async function admission({
    ownerId,
    documentId,
    pairingId,
    expectedRound,
    current,
  }) {
    await ownedDocument(ownerId, documentId);
    requirePairingId(pairingId);
    const round = requireRound(expectedRound);
    const row = await requirePairingRow(ownerId, documentId, pairingId);
    if (isLivePairingState(row.state) && row.expires_at <= current)
      await expirePairing(row, current);
    if (row.round !== round) throw new SyncError("pairing_round_stale");
    return row;
  }

  function pairingGuardStatement(pairingId) {
    return db
      .prepare(
        "UPDATE pairings SET attempts = NULL WHERE pairings.pairing_id = ?1 AND changes() = 0",
      )
      .bind(pairingId);
  }

  function keyStateGuardStatement(documentId) {
    return db
      .prepare(
        "UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND changes() = 0",
      )
      .bind(documentId);
  }

  async function diagnosePairingMutation({
    ownerId,
    documentId,
    pairingId,
    deviceId,
    expectedRound,
    current,
  }) {
    const row = await pairingRow(ownerId, documentId, pairingId);
    if (!row) throw new SyncError("not_found");
    if (isLivePairingState(row.state) && row.expires_at <= current)
      await expirePairing(row, current);
    if (row.round !== expectedRound) throw new SyncError("pairing_round_stale");
    const device = deviceId ? await deviceRow(ownerId, deviceId) : null;
    if (deviceId && !device) throw new SyncError("not_found");
    if (device?.state === "revoked") throw new SyncError("device_revoked");
    if (!isLivePairingState(row.state)) throw new SyncError("pairing_replayed");
    if (deviceId && row.trusted_device_id !== null) {
      if (deviceId !== row.new_device_id && deviceId !== row.trusted_device_id)
        throw new SyncError("not_found");
    }
    if (device?.state === "pending") throw new SyncError("device_pending");
    throw stateNotReadyError(row);
  }

  async function pairingMutationResult(ownerId, documentId, pairingId) {
    const row = await requirePairingRow(ownerId, documentId, pairingId);
    return pairingStateRecord(row);
  }

  async function activationReadBack({
    documentId,
    row,
    stored,
    device,
    keyState,
  }) {
    const epochVersion = stored.base_key_version;
    const epoch = await epochRow(documentId, epochVersion);
    return {
      pairing: pairingStateRecord(row),
      device: device ? deviceStateRecord(device) : null,
      keyState: keyState ? keyStateWire(keyState) : null,
      epoch: epoch ? epochRecord(epoch) : null,
      snapshot: snapshotRecord(stored),
      memberships: await membershipWires(documentId, epochVersion),
      confirmations: await confirmationWires(documentId, epochVersion),
      wraps: (await envelopeWires(documentId, epochVersion)).filter(
        (wrap) => wrap.device_id === row.new_device_id,
      ),
    };
  }

  async function readCommittedRotation({ documentId, nextVersion }) {
    const keyState = await keyStateRow(documentId);
    if (!keyState || keyState.active_key_version !== nextVersion) return null;
    const epoch = await epochRow(documentId, nextVersion);
    if (!epoch) return null;
    const wraps = await envelopeWires(documentId, nextVersion);
    const memberships = await membershipWires(documentId, nextVersion);
    const confirmations = await confirmationWires(documentId, nextVersion);
    const transition = await transitionWireRow(documentId, nextVersion);
    if (
      !transition ||
      memberships.length === 0 ||
      confirmations.length === 0 ||
      wraps.length === 0
    )
      return null;
    return {
      keyState: keyStateWire(keyState),
      epoch: epochRecord(epoch),
      wraps,
      memberships,
      confirmations,
      transition,
      identity: rotationIdentity({
        rosterHashText: bytesToBase64Url(epoch.roster_hash),
        wraps,
        memberships,
        confirmations,
        transition,
      }),
    };
  }

  async function committedRotationRetry({
    documentId,
    nextVersion,
    nextRotationId,
    requested,
  }) {
    const committed = await readCommittedRotation({ documentId, nextVersion });
    if (
      committed &&
      committed.keyState.rotation_id === nextRotationId &&
      committed.identity === requested
    )
      return readBackRotation(committed);
    return null;
  }

  async function assertRotationSpacing({
    documentId,
    expectedVersion,
    current,
  }) {
    if (expectedVersion <= 1) return;
    const previous = await epochRow(documentId, expectedVersion - 1);
    if (!previous || previous.closed_at === null) return;
    const deadline = previous.closed_at + E2EE_ROTATION_SPACING_MS;
    if (current >= deadline) return;
    throw rateLimited(Math.ceil((deadline - current) / 1000));
  }

  async function validateRotationSets({
    ownerId,
    documentId,
    deviceId,
    expectedVersion,
    expectedRosterBytes,
    rosterBytes,
    nextVersion,
    nextRotationId,
    survivors,
    wraps,
    memberships,
    confirmations,
    transition,
    revokingDeviceId = null,
  }) {
    if (survivors.length === 0) throw new SyncError("malformed_request");
    if (
      survivors.length > E2EE_LIMITS.maxDevices ||
      new Set(survivors).size !== survivors.length
    )
      throw new SyncError("malformed_request");
    for (const survivor of survivors) requireDeviceId(survivor);
    if (wraps.length !== survivors.length)
      throw new SyncError("roster_mismatch");
    if (memberships.length !== survivors.length)
      throw new SyncError("roster_mismatch");
    if (confirmations.length !== survivors.length)
      throw new SyncError("roster_mismatch");
    requireTransition(transition);
    const rosterHashText = bytesToBase64Url(rosterBytes);
    const expectedRosterHashText = bytesToBase64Url(expectedRosterBytes);
    if (
      transition.document_id !== documentId ||
      transition.from_key_version !== expectedVersion ||
      transition.to_key_version !== nextVersion ||
      transition.rotation_id !== nextRotationId ||
      transition.roster_hash_from !== expectedRosterHashText ||
      transition.roster_hash_to !== rosterHashText
    )
      throw new SyncError("malformed_request");

    const device = await deviceRow(ownerId, deviceId);
    if (!device) throw new SyncError("not_found");
    if (device.state === "revoked") throw new SyncError("device_revoked");
    if (device.state !== "active") throw new SyncError("device_pending");
    if (!survivors.includes(deviceId)) throw new SyncError("roster_mismatch");
    if (revokingDeviceId !== null && survivors.includes(revokingDeviceId))
      throw new SyncError("roster_mismatch");

    const fromRoster = await membershipWires(documentId, expectedVersion);
    const fromIds = new Set(fromRoster.map((record) => record.device_id));
    for (const survivor of survivors) {
      if (!fromIds.has(survivor)) throw new SyncError("roster_mismatch");
    }
    const devices = await Promise.all(
      fromRoster.map((record) => deviceRow(ownerId, record.device_id)),
    );
    for (let index = 0; index < fromRoster.length; index += 1) {
      const record = fromRoster[index];
      const row = devices[index];
      const survivor = survivors.includes(record.device_id);
      if (survivor) {
        if (!row || row.state !== "active")
          throw new SyncError("roster_mismatch");
      } else if (record.device_id !== revokingDeviceId) {
        if (!row || row.state !== "revoked")
          throw new SyncError("roster_mismatch");
      }
    }

    const deviceKey = {
      crv: device.public_key_crv,
      x: device.public_key_x,
      y: device.public_key_y,
    };
    if (!uniqueDeviceIds(memberships) || !uniqueDeviceIds(confirmations))
      throw new SyncError("malformed_request");
    if (
      new Set(memberships.map((record) => record.device_id)).size !==
        survivors.length ||
      memberships.some((record) => !survivors.includes(record.device_id))
    )
      throw new SyncError("roster_mismatch");
    for (const record of memberships) {
      requireMembership(record);
      if (
        record.document_id !== documentId ||
        record.key_version !== nextVersion ||
        record.role !== "rotation" ||
        record.approver_device_id !== deviceId ||
        record.pairing_id !== ""
      )
        throw new SyncError("malformed_request");
    }
    if (
      new Set(confirmations.map((record) => record.device_id)).size !==
        survivors.length ||
      confirmations.some((record) => !survivors.includes(record.device_id))
    )
      throw new SyncError("roster_mismatch");
    for (const record of confirmations) {
      requireConfirmation(record);
      if (
        record.document_id !== documentId ||
        record.key_version !== nextVersion ||
        record.context !== "rotation" ||
        record.roster_hash !== rosterHashText
      )
        throw new SyncError("malformed_request");
    }
    if (
      new Set(wraps.map((record) => record.device_id)).size !==
        survivors.length ||
      wraps.some((record) => !survivors.includes(record.device_id))
    )
      throw new SyncError("roster_mismatch");
    for (const wrap of wraps) {
      requireKeyEnvelope(wrap);
      if (
        wrap.document_id !== documentId ||
        wrap.key_version !== nextVersion ||
        wrap.context !== "rotation" ||
        wrap.pairing_id !== "" ||
        wrap.sender_device_id !== deviceId ||
        wrap.recipient_device_id !== wrap.device_id
      )
        throw new SyncError("malformed_request");
      if (!samePublicKey(wrap.sender_public_key, deviceKey))
        throw new SyncError("device_key_conflict");
    }
    return { survivors: [...survivors], rosterHashText };
  }

  function revocationStatements({
    ownerId,
    documentId,
    deviceId,
    expectedVersion,
    acknowledge,
    current,
  }) {
    return [
      db
        .prepare(
          "UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND (?2 = 0 AND (SELECT COUNT(*) FROM device_memberships m JOIN devices v ON v.device_id = m.device_id WHERE m.document_id = ?1 AND m.key_version = ?3 AND v.state = 'active') = 1)",
        )
        .bind(documentId, acknowledge, expectedVersion),
      db
        .prepare(
          "UPDATE devices SET state = 'revoked', revoked_at = ?4, revoked_at_key_version = ?5 WHERE device_id = ?1 AND owner_id = ?2 AND state = 'active' AND EXISTS (SELECT 1 FROM device_memberships m WHERE m.document_id = ?6 AND m.key_version = ?5 AND m.device_id = ?1)",
        )
        .bind(
          deviceId,
          ownerId,
          expectedVersion,
          current,
          expectedVersion,
          documentId,
        ),
      db
        .prepare(
          "UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND changes() = 0",
        )
        .bind(documentId),
    ];
  }

  function buildRotationStatements({
    ownerId,
    documentId,
    current,
    expectedVersion,
    expectedRotationId,
    expectedRosterBytes,
    nextVersion,
    nextRotationId,
    rosterBytes,
    survivors,
    wraps,
    memberships,
    confirmations,
    transition,
    leadingStatements = [],
    fromRosterIds = [],
  }) {
    const statements = [
      db
        .prepare(
          "UPDATE document_key_state SET active_key_version = NULL WHERE document_id = ?1 AND (active_key_version <> ?2 OR rotation_id <> ?3 OR NOT EXISTS (SELECT 1 FROM documents d WHERE d.id = ?1 AND d.owner_id = ?4))",
        )
        .bind(documentId, expectedVersion, expectedRotationId, ownerId),
      db
        .prepare(
          "UPDATE document_key_state SET roster_hash = NULL WHERE document_id = ?1 AND roster_hash <> ?2 AND active_key_version = ?3 AND rotation_id = ?4",
        )
        .bind(
          documentId,
          expectedRosterBytes,
          expectedVersion,
          expectedRotationId,
        ),
    ];
    statements.push(...leadingStatements);
    // Survivor predicate: every survivor is an active member, and every omitted
    // from-epoch member is revoked at the moment of the batch. The revocation
    // case revokes the target in `leadingStatements` first, so it runs the same
    // predicate as a standalone rotation.
    for (const survivor of survivors) {
      statements.push(
        db
          .prepare(
            "UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND NOT EXISTS (SELECT 1 FROM device_memberships m JOIN devices v ON v.device_id = m.device_id WHERE m.document_id = ?1 AND m.key_version = ?2 AND m.device_id = ?3 AND v.state = 'active')",
          )
          .bind(documentId, expectedVersion, survivor),
      );
    }
    for (const member of fromRosterIds) {
      if (survivors.includes(member)) continue;
      statements.push(
        db
          .prepare(
            "UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND NOT EXISTS (SELECT 1 FROM device_memberships m JOIN devices v ON v.device_id = m.device_id WHERE m.document_id = ?1 AND m.key_version = ?2 AND m.device_id = ?3 AND v.state = 'revoked')",
          )
          .bind(documentId, expectedVersion, member),
      );
    }
    statements.push(
      db
        .prepare(
          "UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND NOT EXISTS (SELECT 1 FROM document_epochs e WHERE e.document_id = ?1 AND e.key_version = ?2 AND e.closed_at IS NULL)",
        )
        .bind(documentId, expectedVersion),
      db
        .prepare(
          "UPDATE document_epochs SET closed_at = ?3, roster_hash = ?4 WHERE document_id = ?1 AND key_version = ?2 AND closed_at IS NULL",
        )
        .bind(documentId, expectedVersion, current, expectedRosterBytes),
      db
        .prepare(
          "UPDATE document_epochs SET change_count = NULL WHERE document_id = ?1 AND key_version = ?2 AND changes() = 0",
        )
        .bind(documentId, expectedVersion),
      db
        .prepare(
          "INSERT INTO document_epochs (document_id, key_version, created_at, closed_at, change_count, roster_hash, share_count) SELECT ?1, ?2, ?3, NULL, 0, ?4, ?5 WHERE EXISTS (SELECT 1 FROM document_key_state k WHERE k.document_id = ?1 AND k.active_key_version = ?6 AND k.rotation_id = ?7 AND k.roster_hash = ?8)",
        )
        .bind(
          documentId,
          nextVersion,
          current,
          rosterBytes,
          survivors.length,
          expectedVersion,
          expectedRotationId,
          expectedRosterBytes,
        ),
      db
        .prepare(
          "UPDATE document_epochs SET change_count = NULL WHERE document_id = ?1 AND key_version = ?2 AND changes() = 0",
        )
        .bind(documentId, nextVersion),
    );
    for (const wrap of wraps) {
      statements.push(
        db
          .prepare(
            `INSERT INTO device_key_envelopes (document_id, key_version, device_id, wrap_algorithm, suite, context, sender_device_id, sender_public_key_crv, sender_public_key_x, sender_public_key_y, recipient_device_id, recipient_public_key_crv, recipient_public_key_x, recipient_public_key_y, ephemeral_public_key_crv, ephemeral_public_key_x, ephemeral_public_key_y, hkdf_salt, nonce, wrapped_key, pairing_id, sas_transcript_binding, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23 WHERE EXISTS (SELECT 1 FROM document_epochs e WHERE e.document_id = ?1 AND e.key_version = ?2 AND e.closed_at IS NULL)`,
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
            current,
          ),
      );
    }
    statements.push(
      db
        .prepare(
          "UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND (SELECT COUNT(*) FROM device_key_envelopes w WHERE w.document_id = ?1 AND w.key_version = ?2) <> ?3",
        )
        .bind(documentId, nextVersion, survivors.length),
    );
    for (const record of memberships) {
      statements.push(
        db
          .prepare(
            "INSERT INTO device_memberships (document_id, key_version, device_id, public_key_crv, public_key_x, public_key_y, role, approver_device_id, pairing_id, mac, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11 WHERE EXISTS (SELECT 1 FROM document_epochs e WHERE e.document_id = ?1 AND e.key_version = ?2 AND e.closed_at IS NULL)",
          )
          .bind(
            documentId,
            record.key_version,
            record.device_id,
            record.public_key.crv,
            record.public_key.x,
            record.public_key.y,
            record.role,
            record.approver_device_id,
            record.pairing_id,
            requireDigestBytes(record.mac, "membership_mac"),
            current,
          ),
      );
    }
    statements.push(
      db
        .prepare(
          "UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND (SELECT COUNT(*) FROM device_memberships m WHERE m.document_id = ?1 AND m.key_version = ?2) <> ?3",
        )
        .bind(documentId, nextVersion, survivors.length),
      db
        .prepare(
          "UPDATE document_key_state SET active_key_version = ?2, rotation_id = ?3, roster_hash = ?4, roster_revision = roster_revision + 1, write_paused = 0, pending_cutover = 0, updated_at = ?5 WHERE document_id = ?1 AND active_key_version = ?6 AND rotation_id = ?7 AND roster_hash = ?8",
        )
        .bind(
          documentId,
          nextVersion,
          nextRotationId,
          rosterBytes,
          current,
          expectedVersion,
          expectedRotationId,
          expectedRosterBytes,
        ),
      db
        .prepare(
          "UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND (active_key_version <> ?2 OR rotation_id <> ?3) AND changes() = 0",
        )
        .bind(documentId, nextVersion, nextRotationId),
    );
    for (const record of confirmations) {
      statements.push(
        db
          .prepare(
            "INSERT INTO key_confirmations (document_id, key_version, device_id, public_key_crv, public_key_x, public_key_y, context, roster_hash, plaintext_cutoff_seq, plaintext_prefix_digest, mac, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12 WHERE EXISTS (SELECT 1 FROM document_key_state k WHERE k.document_id = ?1 AND k.active_key_version = ?2 AND k.roster_hash = ?8) AND EXISTS (SELECT 1 FROM document_epochs e WHERE e.document_id = ?1 AND e.key_version = ?2 AND e.closed_at IS NULL)",
          )
          .bind(
            documentId,
            record.key_version,
            record.device_id,
            record.public_key.crv,
            record.public_key.x,
            record.public_key.y,
            record.context,
            rosterBytes,
            requireCount(record.plaintext_cutoff_seq),
            requireDigestBytes(record.plaintext_prefix_digest),
            requireDigestBytes(record.mac, "confirmation_mac"),
            current,
          ),
      );
    }
    statements.push(
      db
        .prepare(
          "UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND (SELECT COUNT(*) FROM key_confirmations c WHERE c.document_id = ?1 AND c.key_version = ?2) <> ?3",
        )
        .bind(documentId, nextVersion, survivors.length),
      db
        .prepare(
          "INSERT INTO epoch_transitions (document_id, from_key_version, to_key_version, rotation_id, roster_hash_from, roster_hash_to, successor_key_commitment, mac_from, mac_to, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10 WHERE EXISTS (SELECT 1 FROM document_key_state k WHERE k.document_id = ?1 AND k.active_key_version = ?3 AND k.rotation_id = ?4) AND EXISTS (SELECT 1 FROM document_epochs e WHERE e.document_id = ?1 AND e.key_version = ?2 AND e.closed_at IS NOT NULL) AND EXISTS (SELECT 1 FROM document_epochs n WHERE n.document_id = ?1 AND n.key_version = ?3 AND n.closed_at IS NULL)",
        )
        .bind(
          documentId,
          transition.from_key_version,
          transition.to_key_version,
          transition.rotation_id,
          requireDigestBytes(transition.roster_hash_from),
          requireDigestBytes(transition.roster_hash_to),
          requireDigestBytes(transition.successor_key_commitment),
          requireDigestBytes(transition.mac_from),
          requireDigestBytes(transition.mac_to),
          current,
        ),
      db
        .prepare(
          "UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND (active_key_version <> ?2 OR rotation_id <> ?3 OR roster_hash <> ?4 OR write_paused = 1 OR pending_cutover = 1 OR (SELECT COUNT(*) FROM document_epochs e WHERE e.document_id = ?1 AND e.closed_at IS NULL) <> 1 OR (SELECT COUNT(*) FROM device_key_envelopes w WHERE w.document_id = ?1 AND w.key_version = ?2) <> ?5 OR (SELECT COUNT(*) FROM device_memberships m WHERE m.document_id = ?1 AND m.key_version = ?2) <> ?5 OR (SELECT COUNT(*) FROM key_confirmations c WHERE c.document_id = ?1 AND c.key_version = ?2) <> ?5 OR (SELECT share_count FROM document_epochs e WHERE e.document_id = ?1 AND e.key_version = ?2) <> ?5 OR (SELECT closed_at FROM document_epochs e WHERE e.document_id = ?1 AND e.key_version = ?6) IS NULL OR NOT EXISTS (SELECT 1 FROM epoch_transitions t WHERE t.document_id = ?1 AND t.to_key_version = ?2 AND t.rotation_id = ?3))",
        )
        .bind(
          documentId,
          nextVersion,
          nextRotationId,
          rosterBytes,
          survivors.length,
          expectedVersion,
        ),
    );
    return { statements };
  }

  async function diagnoseRotationFailure({
    documentId,
    expectedVersion,
    expectedRotationId,
    expectedRosterBytes,
    nextVersion,
    nextRotationId,
    requested,
    revocationTargetId,
    acknowledge,
    error,
  }) {
    const committed = await readCommittedRotation({
      documentId,
      nextVersion,
    });
    if (committed?.keyState.rotation_id === nextRotationId) {
      if (committed.identity === requested) return readBackRotation(committed);
      throw conflict("rotation_conflict", committed.keyState);
    }
    const guarded =
      guardFired(
        error,
        guardDetail.keyState,
        guardDetail.version,
        guardDetail.roster,
        guardDetail.epoch,
        guardDetail.epochBudget,
        guardDetail.epochRow,
        guardDetail.epochRowGuard,
        guardDetail.closedEpoch,
      ) ||
      detailOf(error).includes("UNIQUE constraint failed: document_epochs") ||
      detailOf(error).includes(
        "UNIQUE constraint failed: device_key_envelopes",
      ) ||
      detailOf(error).includes(
        "UNIQUE constraint failed: device_memberships",
      ) ||
      detailOf(error).includes("UNIQUE constraint failed: key_confirmations") ||
      detailOf(error).includes("UNIQUE constraint failed: epoch_transitions");
    if (!guarded) return null;
    const keyState = await keyStateRow(documentId);
    if (!keyState) throw new SyncError("key_not_initialized");
    if (
      keyState.active_key_version !== expectedVersion ||
      keyState.rotation_id !== expectedRotationId
    )
      throw conflict("rotation_conflict", keyStateWire(keyState));
    if (!sameBytes(keyState.roster_hash, expectedRosterBytes))
      throw conflict("roster_mismatch", keyStateWire(keyState));
    const epoch = await epochRow(documentId, expectedVersion);
    if (!epoch || epoch.closed_at !== null)
      throw conflict("rotation_conflict", keyStateWire(keyState));
    if (revocationTargetId && acknowledge === 0) {
      const active = await readAll(
        "SELECT m.device_id FROM device_memberships m JOIN devices v ON v.device_id = m.device_id WHERE m.document_id = ?1 AND m.key_version = ?2 AND v.state = 'active'",
        documentId,
        expectedVersion,
      );
      if (active.length === 1) throw new SyncError("last_device_revocation");
    }
    throw conflict("roster_mismatch", keyStateWire(keyState));
  }

  async function revokeReadBack({ ownerId, documentId, deviceId }) {
    const device = await deviceRow(ownerId, deviceId);
    if (!device) throw new SyncError("not_found");
    const keyState = await keyStateRow(documentId);
    return {
      status: "read_back",
      device: deviceStateRecord(device),
      keyState: keyState ? keyStateWire(keyState) : null,
      cutover: null,
    };
  }

  async function diagnoseRevocationFailure({
    ownerId,
    documentId,
    deviceId,
    expectedVersion,
    expectedRotationId,
    expectedRosterBytes,
    acknowledge,
    error,
  }) {
    const keyState = await keyStateRow(documentId);
    const keyStateWireValue = keyState ? keyStateWire(keyState) : null;
    const target = await deviceRow(ownerId, deviceId);
    if (!target) throw new SyncError("not_found");
    if (target.state === "revoked")
      return revokeReadBack({ ownerId, documentId, deviceId });
    if (!keyState) throw new SyncError("key_not_initialized");
    if (
      keyState.active_key_version !== expectedVersion ||
      keyState.rotation_id !== expectedRotationId
    )
      throw conflict("rotation_conflict", keyStateWireValue);
    if (!sameBytes(keyState.roster_hash, expectedRosterBytes))
      throw conflict("roster_mismatch", keyStateWireValue);
    if (keyState.write_paused === 1) throw new SyncError("write_paused");
    const active = await readAll(
      "SELECT m.device_id FROM device_memberships m JOIN devices v ON v.device_id = m.device_id WHERE m.document_id = ?1 AND m.key_version = ?2 AND v.state = 'active'",
      documentId,
      expectedVersion,
    );
    if (active.length === 1 && acknowledge === 0)
      throw new SyncError("last_device_revocation");
    throw error;
  }

  async function diagnoseApprovalFailure({
    ownerId,
    documentId,
    pairingId,
    deviceId,
    expectedRound,
    current,
    epochVersion,
    baseRotationId,
    baseRosterBytes,
  }) {
    const row = await pairingRow(ownerId, documentId, pairingId);
    if (!row) throw new SyncError("not_found");
    if (row.round !== expectedRound) throw new SyncError("pairing_round_stale");
    if (isLivePairingState(row.state) && row.expires_at <= current)
      await expirePairing(row, current);
    const keyState = await keyStateRow(documentId);
    const keyStateWireValue = keyState ? keyStateWire(keyState) : null;
    if (row.state === "approved") {
      const stored = await snapshotRow(ownerId, documentId, pairingId);
      if (
        stored &&
        stored.base_key_version === epochVersion &&
        stored.base_rotation_id === baseRotationId &&
        sameBytes(stored.base_roster_hash, baseRosterBytes)
      )
        return {
          status: "read_back",
          pairing: pairingStateRecord(row),
          snapshot: snapshotRecord(stored),
          keyState: keyStateWireValue,
          epoch: epochRecord(await epochRow(documentId, epochVersion)),
        };
      throw conflict("key_state_conflict", keyStateWireValue);
    }
    if (!isLivePairingState(row.state)) throw new SyncError("pairing_replayed");
    if (row.state !== "revealed") throw stateNotReadyError(row);
    if (!keyState) throw new SyncError("key_not_initialized");
    if (keyState.write_paused === 1) throw new SyncError("write_paused");
    if (
      keyState.active_key_version !== epochVersion ||
      keyState.rotation_id !== baseRotationId ||
      !sameBytes(keyState.roster_hash, baseRosterBytes)
    )
      throw conflict("key_state_conflict", keyStateWireValue);
    const epoch = await epochRow(documentId, epochVersion);
    if (!epoch || epoch.closed_at !== null)
      throw conflict("key_state_conflict", keyStateWireValue);
    if (epoch.share_count >= E2EE_LIMITS.maxActiveEpochShares)
      throw new SyncError("epoch_budget_exhausted");
    if (row.trusted_device_id !== deviceId) throw new SyncError("not_found");
    const approver = await deviceRow(ownerId, deviceId);
    if (approver?.state === "revoked") throw new SyncError("device_revoked");
    if (approver?.state !== "active") throw new SyncError("device_pending");
    const newDevice = await deviceRow(ownerId, row.new_device_id);
    if (newDevice?.state === "revoked") throw new SyncError("device_revoked");
    if (newDevice?.state !== "pending") throw new SyncError("pairing_replayed");
    throw new SyncError("temporarily_unavailable");
  }

  async function diagnoseActivationFailure({
    ownerId,
    documentId,
    pairingId,
    deviceId,
    expectedRound,
    stored,
    presentedDigest,
    current,
    error,
  }) {
    const row = await pairingRow(ownerId, documentId, pairingId);
    if (!row) throw new SyncError("not_found");
    const keyState = await keyStateRow(documentId);
    const keyStateWireValue = keyState ? keyStateWire(keyState) : null;
    if (row.state === "activated" && row.new_device_id === deviceId) {
      const device = await deviceRow(ownerId, deviceId);
      if (
        device?.state === "active" &&
        sameBytes(device.credential_digest, presentedDigest) &&
        device.credential_expires_at > current
      )
        return {
          status: "read_back",
          ...(await activationReadBack({
            documentId,
            row,
            stored,
            device,
            keyState,
          })),
        };
    }
    if (row.round !== expectedRound) throw new SyncError("pairing_round_stale");
    if (isLivePairingState(row.state) && row.expires_at <= current)
      await expirePairing(row, current);
    if (!isLivePairingState(row.state)) throw new SyncError("pairing_replayed");
    if (row.state !== "approved") throw stateNotReadyError(row);
    if (!keyState) throw new SyncError("key_not_initialized");
    if (keyState.write_paused === 1) throw new SyncError("write_paused");
    if (
      keyState.active_key_version !== stored.base_key_version ||
      keyState.rotation_id !== stored.base_rotation_id ||
      !sameBytes(keyState.roster_hash, stored.base_roster_hash)
    )
      throw conflict("key_state_conflict", keyStateWireValue);
    const epoch = await epochRow(documentId, stored.base_key_version);
    if (!epoch || epoch.closed_at !== null)
      throw conflict("key_state_conflict", keyStateWireValue);
    if (row.trusted_device_id) {
      const approver = await deviceRow(ownerId, row.trusted_device_id);
      if (approver?.state === "revoked") throw new SyncError("device_revoked");
      if (approver?.state !== "active") throw new SyncError("device_pending");
    }
    const device = await deviceRow(ownerId, deviceId);
    if (device?.state === "revoked") throw new SyncError("device_revoked");
    if (device?.state !== "pending") throw new SyncError("device_pending");
    if (
      detailOf(error).includes("UNIQUE constraint failed: device_key_envelopes")
    )
      throw conflict("key_state_conflict", keyStateWireValue);
    throw error;
  }

  return {
    // Reservation is the only creation path. One live pairing exists per
    // (document, new device); a second reservation is `pairing_replayed`. The
    // two pairing-creation windows are enforced before the row is written, and
    // the account device cap is re-checked: #207's registration already rejects
    // the device that would exceed the cap, so a strictly greater count means
    // the account is over it and the ceremony must not start.
    async reservePairing({
      ownerId,
      documentId,
      pairingId,
      newDeviceId,
      trustedDeviceId = null,
    }) {
      await ownedDocument(ownerId, documentId);
      requirePairingId(pairingId);
      requireDeviceId(newDeviceId);
      const device = await deviceRow(ownerId, newDeviceId);
      if (!device) throw new SyncError("not_found");
      if (device.state === "revoked") throw new SyncError("device_revoked");
      if (device.state !== "pending") throw new SyncError("device_pending");
      if ((await countNonRevokedDevices(ownerId)) > E2EE_LIMITS.maxDevices)
        throw new SyncError("device_limit_exceeded");
      await admit([E2EE_RATE_LIMIT_POLICIES.pairingCreationDevice], {
        account: `${ownerId}\u0000${newDeviceId}`,
      });
      await admit([E2EE_RATE_LIMIT_POLICIES.pairingCreationAccount], {
        account: ownerId,
      });
      await sideRecords.reservePairing({
        ownerId,
        documentId,
        pairingId,
        newDeviceId,
        trustedDeviceId,
      });
      return pairingMutationResult(ownerId, documentId, pairingId);
    },

    // The new device commits first and fixes the pairing identifier; the first
    // active non-new participant becomes the pinned trusted device. A committed
    // ceremony input is never replaced: an exact retry reads the row back, and a
    // different commitment for the same role and round is `pairing_replayed`
    // because the detecting browser must cancel with reason `sas_mismatch`.
    async commitPairing({
      ownerId,
      documentId,
      pairingId,
      expectedRound,
      deviceId,
      commitment,
    }) {
      const current = currentTime();
      const row = await admission({
        ownerId,
        documentId,
        pairingId,
        expectedRound,
        current,
      });
      requireDeviceId(deviceId);
      const bytes = requireDigestBytes(commitment, "commitment");
      const isNew = deviceId === row.new_device_id;
      const isTrusted =
        !isNew &&
        (row.trusted_device_id === null || row.trusted_device_id === deviceId);
      if (!isNew && !isTrusted) throw new SyncError("not_found");
      const device = await deviceRow(ownerId, deviceId);
      if (!device) throw new SyncError("not_found");
      if (device.state === "revoked") throw new SyncError("device_revoked");
      if (isNew && device.state !== "pending")
        throw new SyncError("device_pending");
      if (isNew) {
        if (row.state === "new_committed") {
          if (sameBytes(row.new_commitment, bytes))
            return { status: "committed", pairing: pairingStateRecord(row) };
          throw new SyncError("pairing_replayed");
        }
        if (row.state !== "reserved") throw stateNotReadyError(row);
      } else {
        if (device.state !== "active") throw new SyncError("device_pending");
        if (row.state === "trusted_committed") {
          if (
            sameBytes(row.trusted_commitment, bytes) &&
            row.trusted_device_id === deviceId
          )
            return { status: "committed", pairing: pairingStateRecord(row) };
          throw new SyncError("pairing_replayed");
        }
        if (row.state !== "new_committed") throw stateNotReadyError(row);
      }
      const statements = isNew
        ? [
            db
              .prepare(
                "UPDATE pairings SET state = 'new_committed', new_commitment = ?4, updated_at = ?5 WHERE pairing_id = ?1 AND document_id = ?2 AND owner_id = ?3 AND state = 'reserved' AND round = ?6 AND expires_at > ?5 AND EXISTS (SELECT 1 FROM documents d WHERE d.id = ?2 AND d.owner_id = ?3) AND EXISTS (SELECT 1 FROM devices v WHERE v.device_id = ?7 AND v.owner_id = ?3 AND v.state = 'pending')",
              )
              .bind(
                row.pairing_id,
                documentId,
                ownerId,
                bytes,
                current,
                row.round,
                deviceId,
              ),
            pairingGuardStatement(pairingId),
          ]
        : [
            db
              .prepare(
                "UPDATE pairings SET state = 'trusted_committed', trusted_device_id = ?4, trusted_commitment = ?5, updated_at = ?6 WHERE pairing_id = ?1 AND document_id = ?2 AND owner_id = ?3 AND state = 'new_committed' AND round = ?7 AND expires_at > ?6 AND new_commitment IS NOT NULL AND (trusted_device_id IS NULL OR trusted_device_id = ?4) AND EXISTS (SELECT 1 FROM documents d WHERE d.id = ?2 AND d.owner_id = ?3) AND EXISTS (SELECT 1 FROM devices v WHERE v.device_id = ?4 AND v.owner_id = ?3 AND v.state = 'active')",
              )
              .bind(
                row.pairing_id,
                documentId,
                ownerId,
                deviceId,
                bytes,
                current,
                row.round,
              ),
            pairingGuardStatement(pairingId),
          ];
      try {
        await db.batch(statements);
      } catch (error) {
        if (guardFired(error, guardDetail.pairing))
          return diagnosePairingMutation({
            ownerId,
            documentId,
            pairingId,
            deviceId,
            expectedRound: row.round,
            current,
          });
        throw error;
      }
      return {
        status: "committed",
        pairing: await pairingMutationResult(ownerId, documentId, pairingId),
      };
    },

    // Both sides reveal a nonce and its reveal MAC. The first reveal moves the
    // row to `revealed`; the second fills the other pair. A revealed value is
    // never replaced.
    async revealPairing({
      ownerId,
      documentId,
      pairingId,
      expectedRound,
      deviceId,
      nonce,
      revealMac,
    }) {
      const current = currentTime();
      const row = await admission({
        ownerId,
        documentId,
        pairingId,
        expectedRound,
        current,
      });
      requireDeviceId(deviceId);
      const nonceBytes = requireDigestBytes(nonce, "nonce");
      const macBytes = requireDigestBytes(revealMac, "reveal_mac");
      const isNew = deviceId === row.new_device_id;
      const isTrusted =
        row.trusted_device_id !== null && row.trusted_device_id === deviceId;
      if (!isNew && !isTrusted) throw new SyncError("not_found");
      const device = await deviceRow(ownerId, deviceId);
      if (!device) throw new SyncError("not_found");
      if (device.state === "revoked") throw new SyncError("device_revoked");
      if (isNew && device.state !== "pending")
        throw new SyncError("device_pending");
      if (isTrusted && device.state !== "active")
        throw new SyncError("device_pending");
      if (row.state !== "trusted_committed" && row.state !== "revealed")
        throw stateNotReadyError(row);
      const storedNonce = isNew ? row.new_nonce : row.trusted_nonce;
      const storedMac = isNew ? row.new_reveal_mac : row.trusted_reveal_mac;
      if (storedNonce !== null) {
        if (
          sameBytes(storedNonce, nonceBytes) &&
          sameBytes(storedMac, macBytes)
        )
          return { status: "revealed", pairing: pairingStateRecord(row) };
        throw new SyncError("pairing_replayed");
      }
      const assignments = isNew
        ? "new_nonce = ?4, new_reveal_mac = ?5"
        : "trusted_nonce = ?4, trusted_reveal_mac = ?5";
      const emptySlot = isNew ? "new_nonce IS NULL" : "trusted_nonce IS NULL";
      const statements = [
        db
          .prepare(
            `UPDATE pairings SET ${assignments}, state = CASE WHEN state = 'trusted_committed' THEN 'revealed' ELSE state END, updated_at = ?6 WHERE pairing_id = ?1 AND document_id = ?2 AND owner_id = ?3 AND state IN ('trusted_committed', 'revealed') AND round = ?7 AND expires_at > ?6 AND new_commitment IS NOT NULL AND trusted_commitment IS NOT NULL AND ${emptySlot} AND EXISTS (SELECT 1 FROM documents d WHERE d.id = ?2 AND d.owner_id = ?3)`,
          )
          .bind(
            row.pairing_id,
            documentId,
            ownerId,
            nonceBytes,
            macBytes,
            current,
            row.round,
          ),
        pairingGuardStatement(pairingId),
      ];
      try {
        await db.batch(statements);
      } catch (error) {
        if (guardFired(error, guardDetail.pairing))
          return diagnosePairingMutation({
            ownerId,
            documentId,
            pairingId,
            deviceId,
            expectedRound: row.round,
            current,
          });
        throw error;
      }
      return {
        status: "revealed",
        pairing: await pairingMutationResult(ownerId, documentId, pairingId),
      };
    },

    // Only the pinned trusted active device reports a human comparison failure.
    // A rejection below three commits a fresh reserved round plus the durable
    // (pairing, from round, to round, reject id) reset record and returns that
    // reset. The third rejection commits the terminal `failed_attempts` row with
    // its reject id and reports `attempts_exceeded`, exactly as the contract's
    // error table describes. An exact retry with the same reject id returns the
    // recorded result before the stale-round fence, with no attempt and no
    // share; that is the only path on which a rejection reads back instead of
    // throwing.
    async rejectPairing({
      ownerId,
      documentId,
      pairingId,
      expectedRound,
      deviceId,
      rejectId,
    }) {
      const current = currentTime();
      await ownedDocument(ownerId, documentId);
      requirePairingId(pairingId);
      const round = requireRound(expectedRound);
      const id = requireRejectId(rejectId);
      requireDeviceId(deviceId);
      let row = await requirePairingRow(ownerId, documentId, pairingId);
      if (row.state === "failed_attempts" && row.terminal_reject_id === id)
        return { status: "terminal", pairing: pairingStateRecord(row) };
      const resetRow = await read(
        `SELECT ${resetColumns} FROM pairing_round_resets WHERE pairing_id = ?1 AND from_round = ?2 AND reject_id = ?3`,
        pairingId,
        round,
        id,
      );
      if (resetRow)
        return {
          status: "reset",
          pairing: pairingStateRecord(row),
          reset: resetRecord(resetRow),
        };
      if (row.round !== round) throw new SyncError("pairing_round_stale");
      if (isLivePairingState(row.state) && row.expires_at <= current)
        await expirePairing(row, current);
      if (row.trusted_device_id !== deviceId) throw new SyncError("not_found");
      const device = await deviceRow(ownerId, deviceId);
      if (!device) throw new SyncError("not_found");
      if (device.state === "revoked") throw new SyncError("device_revoked");
      if (device.state !== "active") throw new SyncError("device_pending");
      if (row.state === "failed_attempts")
        throw new SyncError("attempts_exceeded");
      if (!isLivePairingState(row.state))
        throw new SyncError("pairing_replayed");

      if (row.round === E2EE_LIMITS.pairingAttempts) {
        try {
          await db.batch([
            db
              .prepare(
                "UPDATE pairings SET state = 'failed_attempts', attempts = ?4, terminal_reject_id = ?5, updated_at = ?6 WHERE pairing_id = ?1 AND document_id = ?2 AND owner_id = ?3 AND state IN ('reserved', 'new_committed', 'trusted_committed', 'revealed') AND round = ?4 AND attempts = ?4 - 1 AND expires_at > ?6 AND trusted_device_id = ?7 AND EXISTS (SELECT 1 FROM documents d WHERE d.id = ?2 AND d.owner_id = ?3) AND EXISTS (SELECT 1 FROM devices a WHERE a.device_id = ?7 AND a.owner_id = ?3 AND a.state = 'active')",
              )
              .bind(
                row.pairing_id,
                documentId,
                ownerId,
                row.round,
                id,
                current,
                deviceId,
              ),
            pairingGuardStatement(pairingId),
          ]);
        } catch (error) {
          row = await pairingRow(ownerId, documentId, pairingId);
          if (row?.state === "failed_attempts")
            throw new SyncError("attempts_exceeded");
          throw error;
        }
        throw new SyncError("attempts_exceeded");
      }

      try {
        await db.batch([
          db
            .prepare(
              "INSERT INTO pairing_round_resets (pairing_id, from_round, to_round, reject_id, created_at) SELECT ?1, ?2, ?2 + 1, ?3, ?4 WHERE EXISTS (SELECT 1 FROM pairings p WHERE p.pairing_id = ?1 AND p.document_id = ?5 AND p.owner_id = ?6 AND p.round = ?2 AND p.trusted_device_id = ?7 AND p.state IN ('reserved', 'new_committed', 'trusted_committed', 'revealed'))",
            )
            .bind(
              pairingId,
              row.round,
              id,
              current,
              documentId,
              ownerId,
              deviceId,
            ),
          db
            .prepare(
              "UPDATE pairings SET state = 'reserved', round = round + 1, attempts = attempts + 1, new_commitment = NULL, trusted_commitment = NULL, new_nonce = NULL, trusted_nonce = NULL, new_reveal_mac = NULL, trusted_reveal_mac = NULL, updated_at = ?4 WHERE pairing_id = ?1 AND document_id = ?2 AND owner_id = ?3 AND state IN ('reserved', 'new_committed', 'trusted_committed', 'revealed') AND round = ?5 AND expires_at > ?4 AND trusted_device_id = ?6 AND EXISTS (SELECT 1 FROM devices a WHERE a.device_id = ?6 AND a.owner_id = ?3 AND a.state = 'active')",
            )
            .bind(pairingId, documentId, ownerId, current, row.round, deviceId),
          pairingGuardStatement(pairingId),
        ]);
      } catch (error) {
        if (
          detailOf(error).includes(
            "UNIQUE constraint failed: pairing_round_resets",
          )
        )
          throw new SyncError("pairing_round_stale");
        if (guardFired(error, guardDetail.pairing))
          return diagnosePairingMutation({
            ownerId,
            documentId,
            pairingId,
            deviceId,
            expectedRound: row.round,
            current,
          });
        throw error;
      }
      return {
        status: "reset",
        pairing: await pairingMutationResult(ownerId, documentId, pairingId),
        reset: {
          fromRound: row.round,
          toRound: row.round + 1,
          rejectId: id,
          createdAt: current,
        },
      };
    },

    // `user_cancel` is terminal `canceled`; the two cryptographic reasons are
    // terminal `failed` with the recorded reason. Neither charges an attempt or
    // reclaims a share. An exact repeat returns the committed terminal row.
    async cancelPairing({
      ownerId,
      documentId,
      pairingId,
      expectedRound,
      deviceId,
      reason,
    }) {
      const current = currentTime();
      const row = await admission({
        ownerId,
        documentId,
        pairingId,
        expectedRound,
        current,
      });
      const checked = requireCancelReason(reason);
      requireDeviceId(deviceId);
      const isNew = deviceId === row.new_device_id;
      const isTrusted =
        row.trusted_device_id !== null && row.trusted_device_id === deviceId;
      if (!isNew && !isTrusted) throw new SyncError("not_found");
      const device = await deviceRow(ownerId, deviceId);
      if (!device) throw new SyncError("not_found");
      if (device.state === "revoked") throw new SyncError("device_revoked");
      const terminalState = checked === "user_cancel" ? "canceled" : "failed";
      if (row.state === terminalState && row.cancel_reason === checked)
        return { status: terminalState, pairing: pairingStateRecord(row) };
      if (!isLivePairingState(row.state))
        throw new SyncError("pairing_replayed");
      try {
        await db.batch([
          db
            .prepare(
              "UPDATE pairings SET state = ?4, cancel_reason = ?5, updated_at = ?6 WHERE pairing_id = ?1 AND document_id = ?2 AND owner_id = ?3 AND state IN ('reserved', 'new_committed', 'trusted_committed', 'revealed', 'approved') AND round = ?7 AND expires_at > ?6 AND (new_device_id = ?8 OR trusted_device_id = ?8) AND EXISTS (SELECT 1 FROM documents d WHERE d.id = ?2 AND d.owner_id = ?3)",
            )
            .bind(
              row.pairing_id,
              documentId,
              ownerId,
              terminalState,
              checked,
              current,
              row.round,
              deviceId,
            ),
          pairingGuardStatement(pairingId),
        ]);
      } catch (error) {
        if (guardFired(error, guardDetail.pairing))
          return diagnosePairingMutation({
            ownerId,
            documentId,
            pairingId,
            deviceId,
            expectedRound: row.round,
            current,
          });
        throw error;
      }
      return {
        status: terminalState,
        pairing: await pairingMutationResult(ownerId, documentId, pairingId),
      };
    },

    // The peer observes a round reset through this read before it clears pins,
    // the comparison gate, and any staged grant. A non-participant is
    // indistinguishable from a foreign pairing: `not_found`.
    async readPairingStatus({ ownerId, documentId, pairingId, deviceId }) {
      await ownedDocument(ownerId, documentId);
      requirePairingId(pairingId);
      requireDeviceId(deviceId);
      const row = await requirePairingRow(ownerId, documentId, pairingId);
      if (
        deviceId !== row.new_device_id &&
        (row.trusted_device_id === null || deviceId !== row.trusted_device_id)
      ) {
        // Before the trusted device is pinned, any active device of the owner
        // is a candidate that must verify and pin the new commitment first.
        const candidate = await deviceRow(ownerId, deviceId);
        if (
          !candidate ||
          row.trusted_device_id !== null ||
          candidate.state !== "active"
        )
          throw new SyncError("not_found");
      }
      const reset = await read(
        `SELECT ${resetColumns} FROM pairing_round_resets WHERE pairing_id = ?1 ORDER BY from_round DESC LIMIT 1`,
        pairingId,
      );
      return {
        pairing: pairingStateRecord(row),
        lastReset: reset ? resetRecord(reset) : null,
      };
    },

    // Approval stages one immutable grant snapshot, debits exactly one durable
    // active-epoch share, and moves the pairing to `approved`, all in one batch.
    // It writes no live wrap, membership, or confirmation row. An exact retry
    // returns the stored snapshot and spends no second share; a different
    // manifest for the same pairing is `key_state_conflict` and is not stored.
    async approvePairing({
      ownerId,
      documentId,
      pairingId,
      expectedRound,
      deviceId,
      grantId,
      baseKeyVersion,
      baseRotationId,
      baseRosterHash,
      proposedRosterHash,
      manifest,
      manifestMac,
      proposedRoster,
      baseMemberships,
      baseConfirmations,
      memberships,
      confirmations,
    }) {
      const current = currentTime();
      const row = await admission({
        ownerId,
        documentId,
        pairingId,
        expectedRound,
        current,
      });
      requireDeviceId(deviceId);
      requireGrantId(grantId);
      const epochVersion = requireEpoch(baseKeyVersion);
      if (typeof baseRotationId !== "string")
        throw new SyncError("malformed_request");
      if (epochVersion === 1) {
        if (baseRotationId !== "") throw new SyncError("malformed_request");
      } else {
        requireRotationId(baseRotationId);
      }
      const baseRosterBytes = requireDigestBytes(baseRosterHash, "roster_hash");
      const proposedRosterBytes = requireDigestBytes(
        proposedRosterHash,
        "proposed_roster_hash",
      );
      const manifestBytes = toBytes(manifest);
      const rosterBytes = toBytes(proposedRoster);
      if (!manifestBytes || !rosterBytes)
        throw new SyncError("malformed_request");
      if (
        manifestBytes.length < 1 ||
        rosterBytes.length < 1 ||
        manifestBytes.length > E2EE_STORAGE_LIMITS.maxManifestBytes ||
        rosterBytes.length > E2EE_STORAGE_LIMITS.maxManifestBytes
      )
        throw new SyncError("request_too_large");
      const manifestMacBytes = requireDigestBytes(manifestMac, "manifest_mac");
      if (row.trusted_device_id !== deviceId) throw new SyncError("not_found");
      const approver = await deviceRow(ownerId, deviceId);
      if (!approver) throw new SyncError("not_found");
      if (approver.state === "revoked") throw new SyncError("device_revoked");
      if (approver.state !== "active") throw new SyncError("device_pending");
      const newDevice = await deviceRow(ownerId, row.new_device_id);
      if (!newDevice) throw new SyncError("not_found");
      if (newDevice.state === "revoked") throw new SyncError("device_revoked");
      if (newDevice.state !== "pending")
        throw new SyncError("pairing_replayed");
      const keyState = await keyStateRow(documentId);
      if (!keyState) throw new SyncError("key_not_initialized");
      if (keyState.write_paused === 1) throw new SyncError("write_paused");
      if (row.state === "approved") {
        const stored = await snapshotRow(ownerId, documentId, pairingId);
        if (
          stored &&
          matchesSnapshot(stored, {
            grantId,
            baseKeyVersion: epochVersion,
            baseRotationId,
            baseRosterBytes,
            proposedRosterBytes,
            manifestBytes,
            manifestMacBytes,
            rosterBytes,
          })
        )
          return {
            status: "read_back",
            pairing: pairingStateRecord(row),
            snapshot: snapshotRecord(stored),
            keyState: keyStateWire(keyState),
          };
        throw conflict("key_state_conflict", keyStateWire(keyState));
      }
      if (!isLivePairingState(row.state))
        throw new SyncError("pairing_replayed");
      if (row.state !== "revealed") throw stateNotReadyError(row);
      if (
        keyState.active_key_version !== epochVersion ||
        keyState.rotation_id !== baseRotationId ||
        !sameBytes(keyState.roster_hash, baseRosterBytes)
      )
        throw conflict("key_state_conflict", keyStateWire(keyState));
      const epoch = await epochRow(documentId, epochVersion);
      if (!epoch || epoch.closed_at !== null)
        throw conflict("key_state_conflict", keyStateWire(keyState));
      if (epoch.share_count >= E2EE_LIMITS.maxActiveEpochShares)
        throw new SyncError("epoch_budget_exhausted");
      assertEnrollmentSets({
        documentId,
        keyVersion: epochVersion,
        newDeviceId: row.new_device_id,
        trustedDeviceId: deviceId,
        pairingId,
        proposedRosterHashText: bytesToBase64Url(proposedRosterBytes),
        cutoff: keyState.plaintext_cutoff_seq,
        prefixDigestText: bytesToBase64Url(keyState.plaintext_prefix_digest),
        newDevicePublicKey: {
          crv: newDevice.public_key_crv,
          x: newDevice.public_key_x,
          y: newDevice.public_key_y,
        },
        liveBaseMemberships: await membershipWires(documentId, epochVersion),
        liveBaseConfirmations: await confirmationWires(
          documentId,
          epochVersion,
        ),
        baseMemberships,
        baseConfirmations,
        memberships,
        confirmations,
      });
      await admit([E2EE_RATE_LIMIT_POLICIES.pairingApprovalAccount], {
        account: ownerId,
      });
      const snapshotExpiry =
        row.expires_at + E2EE_STORAGE_LIMITS.pairingReadBackWindowMs;
      let results;
      try {
        results = await db.batch([
          db
            .prepare(
              "INSERT INTO pairing_grant_snapshots (grant_id, pairing_id, document_id, owner_id, base_key_version, base_rotation_id, base_roster_hash, proposed_roster_hash, manifest, manifest_mac, proposed_roster, created_at, expires_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13 WHERE EXISTS (SELECT 1 FROM pairings p WHERE p.pairing_id = ?2 AND p.document_id = ?3 AND p.owner_id = ?4 AND p.state = 'revealed' AND p.round = ?14 AND p.expires_at > ?12 AND p.trusted_device_id = ?15) AND EXISTS (SELECT 1 FROM documents d WHERE d.id = ?3 AND d.owner_id = ?4) AND EXISTS (SELECT 1 FROM document_key_state k WHERE k.document_id = ?3 AND k.active_key_version = ?5 AND k.rotation_id = ?6 AND k.roster_hash = ?7 AND k.write_paused = 0) AND EXISTS (SELECT 1 FROM document_epochs e WHERE e.document_id = ?3 AND e.key_version = ?5 AND e.closed_at IS NULL AND e.share_count < ?17) AND EXISTS (SELECT 1 FROM devices t WHERE t.device_id = ?15 AND t.owner_id = ?4 AND t.state = 'active') AND EXISTS (SELECT 1 FROM devices n WHERE n.device_id = ?16 AND n.owner_id = ?4 AND n.state = 'pending')",
            )
            .bind(
              grantId,
              pairingId,
              documentId,
              ownerId,
              epochVersion,
              baseRotationId,
              baseRosterBytes,
              proposedRosterBytes,
              manifestBytes,
              manifestMacBytes,
              rosterBytes,
              current,
              snapshotExpiry,
              row.round,
              deviceId,
              row.new_device_id,
              E2EE_LIMITS.maxActiveEpochShares,
            ),
          db
            .prepare(
              "UPDATE pairings SET round = NULL WHERE pairings.pairing_id = ?1 AND changes() = 0",
            )
            .bind(pairingId),
          db
            .prepare(
              "UPDATE document_epochs SET share_count = share_count + 1 WHERE document_id = ?1 AND key_version = ?2 AND closed_at IS NULL AND share_count < ?3",
            )
            .bind(documentId, epochVersion, E2EE_LIMITS.maxActiveEpochShares),
          db
            .prepare(
              "UPDATE document_epochs SET share_count = NULL WHERE document_id = ?1 AND key_version = ?2 AND changes() = 0",
            )
            .bind(documentId, epochVersion),
          db
            .prepare(
              "UPDATE pairings SET state = 'approved', updated_at = ?4 WHERE pairing_id = ?1 AND document_id = ?2 AND owner_id = ?3 AND state = 'revealed' AND round = ?5 AND expires_at > ?4",
            )
            .bind(pairingId, documentId, ownerId, current, row.round),
          keyStateGuardStatement(documentId),
        ]);
      } catch (error) {
        const guarded =
          guardFired(
            error,
            guardDetail.pairingRound,
            guardDetail.epochRow,
            guardDetail.keyState,
          ) ||
          detailOf(error).includes(
            "UNIQUE constraint failed: pairing_grant_snapshots",
          ) ||
          detailOf(error).includes("grant_expiry_mismatch");
        if (!guarded) throw error;
        return diagnoseApprovalFailure({
          ownerId,
          documentId,
          pairingId,
          deviceId,
          expectedRound: row.round,
          current,
          epochVersion,
          baseRotationId,
          baseRosterBytes,
        });
      }
      if (results[0].meta.changes !== 1)
        return diagnoseApprovalFailure({
          ownerId,
          documentId,
          pairingId,
          deviceId,
          expectedRound: row.round,
          current,
          epochVersion,
          baseRotationId,
          baseRosterBytes,
        });
      const stored = await snapshotRow(ownerId, documentId, pairingId);
      const updated = await requirePairingRow(ownerId, documentId, pairingId);
      const nextState = await keyStateRow(documentId);
      const nextEpoch = await epochRow(documentId, epochVersion);
      if (!stored || !nextState || !nextEpoch)
        throw new SyncError("temporarily_unavailable");
      return {
        status: "approved",
        pairing: pairingStateRecord(updated),
        snapshot: snapshotRecord(stored),
        keyState: keyStateWire(nextState),
        epoch: epochRecord(nextEpoch),
      };
    },

    // One atomic activation. The batch rechecks the base compare-and-set, the
    // pause flag, the approver's active state, the pending new device, its
    // retained credential, the grant snapshot, and the epoch. It then inserts
    // the proposed memberships first, replaces the confirmation set under the
    // proposed roster hash, inserts the final wraps, marks the device active, and
    // consumes the pairing. A failure at any step rolls the whole batch back.
    // The exact retry is a read-back by pairing identifier and grant MAC, before
    // the pending-only gate, and consumes nothing again.
    async activateDeviceFromGrant({
      ownerId,
      documentId,
      pairingId,
      expectedRound,
      deviceId,
      credentialDigest,
      grantId,
      grantMac,
      baseMemberships,
      baseConfirmations,
      memberships,
      confirmations,
      wraps,
    }) {
      const current = currentTime();
      const row = await admission({
        ownerId,
        documentId,
        pairingId,
        expectedRound,
        current,
      });
      requireDeviceId(deviceId);
      requireGrantId(grantId);
      const presentedMac = requireDigestBytes(grantMac, "grant_mac");
      if (row.new_device_id !== deviceId) throw new SyncError("not_found");
      const device = await deviceRow(ownerId, deviceId);
      if (!device) throw new SyncError("not_found");
      const presentedDigest = requireDigestBytes(
        credentialDigest,
        "credential_digest",
      );
      if (
        !sameBytes(device.credential_digest, presentedDigest) ||
        device.credential_expires_at <= current
      )
        throw new SyncError("device_session_invalid");
      const keyState = await keyStateRow(documentId);
      const stored = await snapshotRow(ownerId, documentId, pairingId);
      if (device.state === "active" && row.state === "activated") {
        if (
          stored &&
          stored.grant_id === grantId &&
          sameBytes(stored.manifest_mac, presentedMac)
        )
          return {
            status: "read_back",
            ...(await activationReadBack({
              documentId,
              row,
              stored,
              device,
              keyState,
            })),
          };
        throw conflict(
          "key_state_conflict",
          keyState ? keyStateWire(keyState) : null,
        );
      }
      if (device.state === "revoked") throw new SyncError("device_revoked");
      if (device.state !== "pending") throw new SyncError("device_pending");
      if (row.state === "activated") throw new SyncError("pairing_replayed");
      if (!isLivePairingState(row.state))
        throw new SyncError("pairing_replayed");
      if (row.state !== "approved") throw new SyncError("device_pending");
      if (!keyState) throw new SyncError("key_not_initialized");
      if (keyState.write_paused === 1) throw new SyncError("write_paused");
      if (!stored || stored.grant_id !== grantId)
        throw conflict("key_state_conflict", keyStateWire(keyState));
      if (!sameBytes(stored.manifest_mac, presentedMac))
        throw conflict("key_state_conflict", keyStateWire(keyState));
      const epochVersion = stored.base_key_version;
      if (
        keyState.active_key_version !== epochVersion ||
        keyState.rotation_id !== stored.base_rotation_id ||
        !sameBytes(keyState.roster_hash, stored.base_roster_hash)
      )
        throw conflict("key_state_conflict", keyStateWire(keyState));
      const epoch = await epochRow(documentId, epochVersion);
      if (!epoch || epoch.closed_at !== null)
        throw conflict("key_state_conflict", keyStateWire(keyState));
      if (row.trusted_device_id === null) throw new SyncError("not_found");
      const approver = await deviceRow(ownerId, row.trusted_device_id);
      if (!approver) throw new SyncError("not_found");
      if (approver.state === "revoked") throw new SyncError("device_revoked");
      if (approver.state !== "active") throw new SyncError("device_pending");
      const proposedRosterHashText = bytesToBase64Url(
        stored.proposed_roster_hash,
      );
      assertEnrollmentSets({
        documentId,
        keyVersion: epochVersion,
        newDeviceId: deviceId,
        trustedDeviceId: row.trusted_device_id,
        pairingId,
        proposedRosterHashText,
        cutoff: keyState.plaintext_cutoff_seq,
        prefixDigestText: bytesToBase64Url(keyState.plaintext_prefix_digest),
        newDevicePublicKey: {
          crv: device.public_key_crv,
          x: device.public_key_x,
          y: device.public_key_y,
        },
        liveBaseMemberships: await membershipWires(documentId, epochVersion),
        liveBaseConfirmations: await confirmationWires(
          documentId,
          epochVersion,
        ),
        baseMemberships,
        baseConfirmations,
        memberships,
        confirmations,
      });
      if (!Array.isArray(wraps) || wraps.length !== epochVersion)
        throw new SyncError("malformed_request");
      const approverKey = {
        crv: approver.public_key_crv,
        x: approver.public_key_x,
        y: approver.public_key_y,
      };
      const deviceKey = {
        crv: device.public_key_crv,
        x: device.public_key_x,
        y: device.public_key_y,
      };
      const versions = new Set();
      for (const wrap of wraps) {
        requireKeyEnvelope(wrap);
        if (
          wrap.document_id !== documentId ||
          wrap.device_id !== deviceId ||
          wrap.recipient_device_id !== deviceId ||
          wrap.sender_device_id !== row.trusted_device_id ||
          wrap.context !== "enrollment" ||
          wrap.pairing_id !== pairingId
        )
          throw new SyncError("malformed_request");
        if (
          !samePublicKey(wrap.recipient_public_key, deviceKey) ||
          !samePublicKey(wrap.sender_public_key, approverKey)
        )
          throw new SyncError("device_key_conflict");
        versions.add(wrap.key_version);
      }
      for (let version = 1; version <= epochVersion; version += 1) {
        if (!versions.has(version)) throw new SyncError("malformed_request");
      }
      const baseRosterBytes = new Uint8Array(stored.base_roster_hash);
      const proposedRosterBytes = new Uint8Array(stored.proposed_roster_hash);
      const guardBinds = [
        documentId,
        epochVersion,
        stored.base_rotation_id,
        baseRosterBytes,
        row.trusted_device_id,
        ownerId,
        deviceId,
      ];
      const statements = [db.prepare(activationGuardSql()).bind(...guardBinds)];
      // Only the new device's `enrolled` membership is written. The base
      // memberships already exist byte-equal under the same base roster hash,
      // which the batch's leading guard proves.
      for (const record of memberships.filter(
        (candidate) => candidate.device_id === deviceId,
      )) {
        statements.push(
          db
            .prepare(
              "INSERT INTO device_memberships (document_id, key_version, device_id, public_key_crv, public_key_x, public_key_y, role, approver_device_id, pairing_id, mac, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11 WHERE EXISTS (SELECT 1 FROM document_epochs e WHERE e.document_id = ?1 AND e.key_version = ?2 AND e.closed_at IS NULL)",
            )
            .bind(
              documentId,
              record.key_version,
              record.device_id,
              record.public_key.crv,
              record.public_key.x,
              record.public_key.y,
              record.role,
              record.approver_device_id,
              record.pairing_id,
              requireDigestBytes(record.mac, "membership_mac"),
              current,
            ),
        );
      }
      statements.push(
        db
          .prepare(
            "UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND (SELECT COUNT(*) FROM device_memberships m WHERE m.document_id = ?1 AND m.key_version = ?2) <> ?3",
          )
          .bind(documentId, epochVersion, memberships.length),
      );
      const replacement =
        await sideRecords.confirmationSetReplacementStatements({
          ownerId,
          documentId,
          keyVersion: epochVersion,
          expectedRosterHash: baseRosterBytes,
          rosterHash: proposedRosterBytes,
          confirmations,
        });
      statements.push(...replacement.statements);
      for (const wrap of wraps) {
        statements.push(
          db
            .prepare(
              "INSERT INTO device_key_envelopes (document_id, key_version, device_id, wrap_algorithm, suite, context, sender_device_id, sender_public_key_crv, sender_public_key_x, sender_public_key_y, recipient_device_id, recipient_public_key_crv, recipient_public_key_x, recipient_public_key_y, ephemeral_public_key_crv, ephemeral_public_key_x, ephemeral_public_key_y, hkdf_salt, nonce, wrapped_key, pairing_id, sas_transcript_binding, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23 WHERE EXISTS (SELECT 1 FROM document_key_state k WHERE k.document_id = ?1 AND k.active_key_version = ?2 AND k.roster_hash = ?24 AND EXISTS (SELECT 1 FROM document_epochs e WHERE e.document_id = ?1 AND e.key_version = ?2 AND e.closed_at IS NULL))",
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
              current,
              proposedRosterBytes,
            ),
        );
      }
      statements.push(
        db
          .prepare(
            "UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND (SELECT COUNT(*) FROM device_key_envelopes w WHERE w.document_id = ?1 AND w.device_id = ?2 AND w.key_version BETWEEN 1 AND ?3) <> ?3",
          )
          .bind(documentId, deviceId, epochVersion),
        db
          .prepare(
            "UPDATE devices SET state = 'active', activated_at = ?3 WHERE device_id = ?1 AND owner_id = ?2 AND state = 'pending' AND credential_digest = ?4 AND credential_expires_at > ?5",
          )
          .bind(deviceId, ownerId, current, presentedDigest, current),
        db
          .prepare(
            "UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND changes() = 0",
          )
          .bind(documentId),
        db
          .prepare(
            "UPDATE pairings SET state = 'activated', updated_at = ?4 WHERE pairing_id = ?1 AND document_id = ?2 AND owner_id = ?3 AND state = 'approved' AND round = ?5",
          )
          .bind(pairingId, documentId, ownerId, current, row.round),
        db
          .prepare(
            "UPDATE pairings SET state = NULL WHERE pairings.pairing_id = ?1 AND changes() = 0",
          )
          .bind(pairingId),
        db
          .prepare(
            "UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND (active_key_version <> ?2 OR roster_hash <> ?3 OR write_paused = 1 OR (SELECT COUNT(*) FROM device_memberships m WHERE m.document_id = ?1 AND m.key_version = ?2) <> ?4 OR (SELECT COUNT(*) FROM key_confirmations c WHERE c.document_id = ?1 AND c.key_version = ?2) <> ?4 OR NOT EXISTS (SELECT 1 FROM device_memberships m WHERE m.document_id = ?1 AND m.key_version = ?2 AND m.device_id = ?5 AND m.role = 'enrolled') OR NOT EXISTS (SELECT 1 FROM devices d WHERE d.device_id = ?5 AND d.state = 'active' AND d.activated_at IS NOT NULL) OR NOT EXISTS (SELECT 1 FROM pairings p WHERE p.pairing_id = ?6 AND p.state = 'activated'))",
          )
          .bind(
            documentId,
            epochVersion,
            proposedRosterBytes,
            confirmations.length,
            deviceId,
            pairingId,
          ),
      );
      try {
        await db.batch(statements);
      } catch (error) {
        return diagnoseActivationFailure({
          ownerId,
          documentId,
          pairingId,
          deviceId,
          expectedRound: row.round,
          stored,
          presentedDigest,
          current,
          error,
        });
      }
      return {
        status: "activated",
        ...(await activationReadBack({
          documentId,
          row: await requirePairingRow(ownerId, documentId, pairingId),
          stored,
          device: await deviceRow(ownerId, deviceId),
          keyState: await keyStateRow(documentId),
        })),
      };
    },

    // One rotation batch: version/rotation and roster compare-and-set, the
    // survivor predicate with every omitted member revoked and every survivor
    // active, one wrap, membership, and confirmation per survivor, the dual-MAC
    // transition, the closed previous epoch, the new epoch row with one share per
    // survivor, both roster hashes, the rotation identifier, and the cleared
    // pause flags. The exact committed retry is a read-back; a regenerated batch
    // loses with `rotation_conflict` and the first winner stays committed.
    async rotateDocumentEpoch({
      ownerId,
      documentId,
      deviceId,
      expectedActiveKeyVersion,
      expectedRotationId,
      expectedRosterHash,
      rotationId,
      rosterHash,
      survivors,
      wraps,
      memberships,
      confirmations,
      transition,
    }) {
      const current = currentTime();
      await ownedDocument(ownerId, documentId);
      requireDeviceId(deviceId);
      const expectedVersion = requireEpoch(expectedActiveKeyVersion);
      if (typeof expectedRotationId !== "string")
        throw new SyncError("malformed_request");
      if (expectedVersion === 1) {
        if (expectedRotationId !== "") throw new SyncError("malformed_request");
      } else {
        requireRotationId(expectedRotationId);
      }
      const nextRotationId = requireRotationId(rotationId);
      const expectedRosterBytes = requireDigestBytes(
        expectedRosterHash,
        "roster_hash",
      );
      const rosterBytes = requireDigestBytes(rosterHash, "roster_hash");
      const nextVersion = expectedVersion + 1;
      if (nextVersion > E2EE_LIMITS.maxRetainedEpochs)
        throw new SyncError("epoch_limit_exceeded");
      requireRotationShape({ survivors, wraps, memberships, confirmations });
      const keyState = await keyStateRow(documentId);
      if (!keyState) throw new SyncError("key_not_initialized");
      if (
        keyState.active_key_version !== expectedVersion ||
        keyState.rotation_id !== expectedRotationId
      ) {
        // A retry may have lost the response after the first commit. Only the
        // exact committed batch reads back; anything else is a lost CAS.
        const retry = await committedRotationRetry({
          documentId,
          nextVersion,
          nextRotationId,
          requested: rotationIdentity({
            rosterHashText: bytesToBase64Url(rosterBytes),
            wraps,
            memberships,
            confirmations,
            transition,
          }),
        });
        if (retry) return retry;
        throw conflict("rotation_conflict", keyStateWire(keyState));
      }
      if (!sameBytes(keyState.roster_hash, expectedRosterBytes))
        throw conflict("roster_mismatch", keyStateWire(keyState));
      const fromRoster = await membershipWires(documentId, expectedVersion);
      const input = await validateRotationSets({
        ownerId,
        documentId,
        deviceId,
        expectedVersion,
        expectedRosterBytes,
        rosterBytes,
        nextVersion,
        nextRotationId,
        survivors,
        wraps,
        memberships,
        confirmations,
        transition,
      });
      const requested = rotationIdentity({
        rosterHashText: bytesToBase64Url(rosterBytes),
        wraps,
        memberships,
        confirmations,
        transition,
      });
      await admit([E2EE_RATE_LIMIT_POLICIES.epochRotationDocument], {
        account: documentId,
      });
      await assertRotationSpacing({ documentId, expectedVersion, current });
      const built = buildRotationStatements({
        ownerId,
        documentId,
        current,
        expectedVersion,
        expectedRotationId,
        expectedRosterBytes,
        nextVersion,
        nextRotationId,
        rosterBytes,
        survivors: input.survivors,
        wraps,
        memberships,
        confirmations,
        transition,
        fromRosterIds: fromRoster.map((record) => record.device_id),
      });
      try {
        await db.batch(built.statements);
      } catch (error) {
        const diagnosis = await diagnoseRotationFailure({
          documentId,
          expectedVersion,
          expectedRotationId,
          expectedRosterBytes,
          nextVersion,
          nextRotationId,
          requested,
          error,
        });
        if (diagnosis) return diagnosis;
        throw error;
      }
      const next = await readCommittedRotation({ documentId, nextVersion });
      if (!next || next.keyState.rotation_id !== nextRotationId)
        throw new SyncError("temporarily_unavailable");
      return {
        status: "committed",
        keyState: next.keyState,
        epoch: next.epoch,
        wraps: next.wraps,
        memberships: next.memberships,
        confirmations: next.confirmations,
        transition: next.transition,
      };
    },

    // Revocation and cutover in one batch. A complete prepared rotation excludes
    // the target and applies the same survivor predicate as a standalone
    // rotation; otherwise the batch commits the revocation with `write_paused`
    // and `pending_cutover` so every new append is rejected until a rotation
    // completes. Either way the target receives no new-epoch wrap. The last
    // active device needs `acknowledge_unrecoverable`.
    //
    // The committed revocation is identified by the target's terminal row rather
    // than by `revocation_id`: #205's schema has no revocation ledger and #206
    // may not migrate, so a repeat is recognized by `state = 'revoked'`. A repeat
    // is a no-write read-back of the committed result; a client that paused and
    // later prepared a cutover clears the pause with `rotateDocumentEpoch`, which
    // is the documented recovery path.
    async revokeDevice({
      ownerId,
      documentId,
      deviceId,
      revocationId,
      expectedActiveKeyVersion,
      expectedRotationId,
      expectedRosterHash,
      acknowledgeUnrecoverable = false,
      cutover = null,
    }) {
      const current = currentTime();
      await ownedDocument(ownerId, documentId);
      requireDeviceId(deviceId);
      requireOperationId(revocationId);
      const expectedVersion = requireEpoch(expectedActiveKeyVersion);
      if (typeof expectedRotationId !== "string")
        throw new SyncError("malformed_request");
      if (expectedVersion === 1) {
        if (expectedRotationId !== "") throw new SyncError("malformed_request");
      } else {
        requireRotationId(expectedRotationId);
      }
      const expectedRosterBytes = requireDigestBytes(
        expectedRosterHash,
        "roster_hash",
      );
      const target = await deviceRow(ownerId, deviceId);
      if (!target) throw new SyncError("not_found");
      if (target.state === "revoked")
        return revokeReadBack({ ownerId, documentId, deviceId });
      if (target.state !== "active") throw new SyncError("device_pending");
      const keyState = await keyStateRow(documentId);
      if (!keyState) throw new SyncError("key_not_initialized");
      if (
        keyState.active_key_version !== expectedVersion ||
        keyState.rotation_id !== expectedRotationId
      )
        throw conflict("rotation_conflict", keyStateWire(keyState));
      if (!sameBytes(keyState.roster_hash, expectedRosterBytes))
        throw conflict("roster_mismatch", keyStateWire(keyState));
      const roster = await membershipWires(documentId, expectedVersion);
      if (!roster.some((record) => record.device_id === deviceId))
        throw conflict("roster_mismatch", keyStateWire(keyState));
      const active = await readAll(
        "SELECT m.device_id FROM device_memberships m JOIN devices v ON v.device_id = m.device_id WHERE m.document_id = ?1 AND m.key_version = ?2 AND v.state = 'active'",
        documentId,
        expectedVersion,
      );
      if (active.length === 1 && acknowledgeUnrecoverable !== true)
        throw new SyncError("last_device_revocation");
      const acknowledge = acknowledgeUnrecoverable === true ? 1 : 0;
      const leading = revocationStatements({
        ownerId,
        documentId,
        deviceId,
        expectedVersion,
        acknowledge,
        current,
      });

      if (cutover === null || cutover === undefined) {
        if (keyState.write_paused === 1) throw new SyncError("write_paused");
        const statements = [
          ...leading,
          db
            .prepare(
              "UPDATE document_key_state SET write_paused = 1, pending_cutover = 1, updated_at = ?2 WHERE document_id = ?1 AND active_key_version = ?3 AND rotation_id = ?4 AND roster_hash = ?5 AND write_paused = 0",
            )
            .bind(
              documentId,
              current,
              expectedVersion,
              expectedRotationId,
              expectedRosterBytes,
            ),
          db
            .prepare(
              "UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND write_paused = 0",
            )
            .bind(documentId),
        ];
        try {
          await db.batch(statements);
        } catch (error) {
          return diagnoseRevocationFailure({
            ownerId,
            documentId,
            deviceId,
            expectedVersion,
            expectedRotationId,
            expectedRosterBytes,
            acknowledge,
            error,
          });
        }
        return {
          status: "revoked",
          device: deviceStateRecord(await deviceRow(ownerId, deviceId)),
          keyState: keyStateWire(await keyStateRow(documentId)),
          cutover: null,
        };
      }

      const nextVersion = expectedVersion + 1;
      if (nextVersion > E2EE_LIMITS.maxRetainedEpochs)
        throw new SyncError("epoch_limit_exceeded");
      const nextRotationId = requireRotationId(cutover.rotationId);
      const rosterBytes = requireDigestBytes(cutover.rosterHash, "roster_hash");
      requireRotationShape({
        survivors: cutover.survivors,
        wraps: cutover.wraps,
        memberships: cutover.memberships,
        confirmations: cutover.confirmations,
      });
      const input = await validateRotationSets({
        ownerId,
        documentId,
        deviceId: cutover.callerDeviceId,
        expectedVersion,
        expectedRosterBytes,
        rosterBytes,
        nextVersion,
        nextRotationId,
        survivors: cutover.survivors,
        wraps: cutover.wraps,
        memberships: cutover.memberships,
        confirmations: cutover.confirmations,
        transition: cutover.transition,
        revokingDeviceId: deviceId,
      });
      await admit([E2EE_RATE_LIMIT_POLICIES.epochRotationDocument], {
        account: documentId,
      });
      await assertRotationSpacing({ documentId, expectedVersion, current });
      const requested = rotationIdentity({
        rosterHashText: bytesToBase64Url(rosterBytes),
        wraps: cutover.wraps,
        memberships: cutover.memberships,
        confirmations: cutover.confirmations,
        transition: cutover.transition,
      });
      const built = buildRotationStatements({
        ownerId,
        documentId,
        current,
        expectedVersion,
        expectedRotationId,
        expectedRosterBytes,
        nextVersion,
        nextRotationId,
        rosterBytes,
        survivors: input.survivors,
        wraps: cutover.wraps,
        memberships: cutover.memberships,
        confirmations: cutover.confirmations,
        transition: cutover.transition,
        leadingStatements: leading,
        fromRosterIds: roster.map((record) => record.device_id),
      });
      try {
        await db.batch(built.statements);
      } catch (error) {
        const diagnosis = await diagnoseRotationFailure({
          documentId,
          expectedVersion,
          expectedRotationId,
          expectedRosterBytes,
          nextVersion,
          nextRotationId,
          requested,
          revocationTargetId: deviceId,
          acknowledge,
          error,
        });
        if (diagnosis) return diagnosis;
        return diagnoseRevocationFailure({
          ownerId,
          documentId,
          deviceId,
          expectedVersion,
          expectedRotationId,
          expectedRosterBytes,
          acknowledge,
          error,
        });
      }
      const next = await readCommittedRotation({ documentId, nextVersion });
      if (!next || next.keyState.rotation_id !== nextRotationId)
        throw new SyncError("temporarily_unavailable");
      return {
        status: "revoked",
        device: deviceStateRecord(await deviceRow(ownerId, deviceId)),
        keyState: next.keyState,
        epoch: next.epoch,
        cutover: {
          rotationId: nextRotationId,
          wraps: next.wraps,
          memberships: next.memberships,
          confirmations: next.confirmations,
          transition: next.transition,
        },
      };
    },
  };
}

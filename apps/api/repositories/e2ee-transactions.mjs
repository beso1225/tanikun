// Phase 6 pairing, activation, rotation, and revocation transactions.
//
// `docs/PHASE_6.md` and `docs/adr/0016-phase-6-e2ee.md` own the contract. This
// module is the only server-side owner of the pairing state machine and of the
// atomic activation, rotation, and revocation batches. It stores public
// ceremony values, ciphertext, and opaque MACs; it never decrypts a payload,
// verifies an AEAD tag, derives a key, or recomputes a MAC. It does compute the
// public SHA-256 roster digest and request fingerprints that the contract makes
// server-side obligations.
//
// Every conditional batch proves its own writes. A compare-and-set that loses,
// an unexpected zero-row write, or a missing post-condition aborts the whole D1
// batch through a failing constraint on a row the batch already touched, so a
// failed transaction commits nothing. A guard statement immediately follows the
// mutation it checks because SQLite's `changes()` reports the previous
// statement.
//
// The grant manifest is the single source of the enrollment records. Approval
// validates the parsed manifest with the shared canonical encoder, binds its
// header and entering transition to the pairing and the committed key state,
// and stores the canonical bytes as the immutable snapshot. Activation requires
// the submitted manifest to re-encode byte-for-byte to the stored snapshot and
// materializes every membership, confirmation, and wrap from that manifest, so
// a caller cannot commit a different record under the same grant identity.
//
// Rotation and revocation journal an immutable request fingerprint and the
// committed response in `e2ee_operation_ledger`, keyed by document and
// operation identifier. The operation identifier is therefore a durable
// idempotency key even after a later enrollment changes the rows or a later
// rotation closes the epoch, and it cannot be reused for a different body.
//
// Codes follow `docs/PHASE_6.md` exactly. The contract names a code for every
// consumed or failed pairing state but not for a mutation that is simply early
// (for example an approval before both reveals). Those are `malformed_request`:
// the operation is not valid for the row's current live state, nothing changed,
// and the client re-reads the pairing rather than retrying blindly. A reused
// operation identifier with a different body is `rotation_conflict`, the
// contract's rule for the same identifier carrying different records.
//
// The rate limiter is injected. #209 and #210 construct it with
// `createConfiguredAuthRateLimiter`; this module never owns the
// `AUTH_RATE_LIMIT_KEY`, and an absent limiter is a programming error rather
// than an implicit exemption. The caller's account session digest is resolved
// by the route and checked inside the activation batch.
import {
  SyncError,
  requireDocumentId,
} from "../../../packages/sync-contract/contract.mjs";
import {
  E2EE_LIMITS,
  E2eeError,
  encodeBase64Url,
  encodeGrantManifest,
  decodeGrantManifest,
  encodeRoster,
  validateGrant,
} from "../../../packages/sync-contract/e2ee.mjs";
import {
  E2EE_RATE_LIMIT_POLICIES,
  E2EE_ROTATION_SPACING_MS,
} from "../rate-limits/policy.mjs";
import { AUTH_STORAGE_LIMITS } from "./auth-data.mjs";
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
const ledgerColumns = "request_digest, result_json, committed_at";

// `reserved`, `new_committed`, `trusted_committed`, `revealed`, and `approved`
// are live; `activated` and the failure states are terminal. `revealed` is
// reached only when both participants have revealed a nonce and its MAC. The
// schema also allows `rejected`, which is unreachable: a human rejection returns
// the row to a fresh `reserved` round and records the per-round rejection, its
// reject id, and the round step in `pairing_round_resets`.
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
const wrapAlgorithm = "AES-256-GCM";
const wrapSuite = "P-256/HKDF-SHA-256/AES-256-GCM";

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

function requireGrantRecord(grant) {
  try {
    validateGrant(grant);
  } catch (error) {
    if (error instanceof E2eeError) throw new SyncError("malformed_request");
    throw error;
  }
  return grant;
}

function grantManifestBytes(manifest) {
  try {
    return encodeGrantManifest(manifest);
  } catch (error) {
    if (error instanceof E2eeError) throw new SyncError("malformed_request");
    throw error;
  }
}

// The roster hash is the base64url SHA-256 of the canonical roster encoding.
// The Worker hashes only public membership fields; it never derives a key.
async function rosterDigest({ documentId, keyVersion, members }) {
  const bytes = rosterEncoding({ documentId, keyVersion, members });
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return encodeBase64Url(new Uint8Array(hash));
}

function assertSession({ ownerId, current, session }) {
  if (
    !session ||
    session.user_id !== ownerId ||
    session.revoked_at !== null ||
    session.expires_at <= current ||
    session.idle_expires_at <= current
  )
    throw new SyncError("unauthorized");
}

// The manifest is the only source of the enrollment records. This part is pure
// and live-free: it validates the canonical grant, binds the ceremony
// participants, materializes the envelope rows, and encodes the canonical
// manifest and roster. An approved-grant retry can therefore compare the
// request identity with the stored snapshot before any live base check.
function grantEnvelope({
  documentId,
  pairingId,
  round,
  newDeviceId,
  trustedDeviceId,
  newDeviceRow,
  trustedDeviceRow,
  grant,
}) {
  const manifest = grant.manifest;
  const newDevicePublicKey = {
    crv: newDeviceRow.public_key_crv,
    x: newDeviceRow.public_key_x,
    y: newDeviceRow.public_key_y,
  };
  const trustedPublicKey = {
    crv: trustedDeviceRow.public_key_crv,
    x: trustedDeviceRow.public_key_x,
    y: trustedDeviceRow.public_key_y,
  };
  if (
    manifest.document_id !== documentId ||
    manifest.pairing_id !== pairingId ||
    manifest.round !== round ||
    manifest.new_device_id !== newDeviceId ||
    manifest.trusted_device_id !== trustedDeviceId
  )
    throw new SyncError("malformed_request");
  if (!samePublicKey(manifest.new_public_key, newDevicePublicKey))
    throw new SyncError("device_key_conflict");
  if (!samePublicKey(manifest.trusted_public_key, trustedPublicKey))
    throw new SyncError("device_key_conflict");
  const baseVersion = manifest.base_key_version;
  if (baseVersion === 1 && manifest.base_transition.length !== 0)
    throw new SyncError("malformed_request");
  const wrapped = manifest.wraps.map((entry) => {
    const record = {
      document_id: documentId,
      key_version: entry.key_version,
      device_id: newDeviceId,
      wrap_algorithm: wrapAlgorithm,
      suite: wrapSuite,
      context: "enrollment",
      sender_device_id: trustedDeviceId,
      sender_public_key: trustedPublicKey,
      recipient_device_id: newDeviceId,
      recipient_public_key: newDevicePublicKey,
      ephemeral_public_key: entry.ephemeral_public_key,
      hkdf_salt: entry.hkdf_salt,
      nonce: entry.nonce,
      wrapped_key: entry.wrapped_key,
      pairing_id: pairingId,
      sas_transcript_binding: manifest.sas_transcript_binding,
    };
    requireKeyEnvelope(record);
    return record;
  });
  return {
    manifest,
    baseVersion,
    manifestBytes: grantManifestBytes(manifest),
    memberships: manifest.memberships,
    confirmations: manifest.confirmations,
    wraps: wrapped,
    proposedRosterBytes: rosterEncoding({
      documentId,
      keyVersion: baseVersion,
      members: manifest.memberships,
    }),
  };
}

// The record part of the grant is bound to the committed base epoch. It runs
// after the approved-retry comparison so an exact retry survives a moved base,
// and a stale base reports `key_state_conflict` before the pinned base rows and
// the entering transition are compared.
async function grantLiveBinding({
  documentId,
  keyState,
  envelope,
  liveBaseMemberships,
  liveBaseConfirmations,
  liveBaseTransition,
}) {
  const manifest = envelope.manifest;
  if (
    manifest.base_key_version !== keyState.active_key_version ||
    manifest.base_rotation_id !== keyState.rotation_id ||
    manifest.base_roster_hash !== bytesToBase64Url(keyState.roster_hash)
  )
    throw conflict("key_state_conflict", keyStateWire(keyState));
  if (
    !sameIdentitySet(
      manifest.base_memberships,
      liveBaseMemberships,
      membershipIdentity,
    ) ||
    !sameIdentitySet(
      manifest.base_confirmations,
      liveBaseConfirmations,
      confirmationIdentity,
    )
  )
    throw new SyncError("roster_mismatch");
  if (
    manifest.base_key_version > 1 &&
    (!liveBaseTransition ||
      transitionIdentity(manifest.base_transition) !==
        transitionIdentity(liveBaseTransition))
  )
    throw conflict("key_state_conflict", keyStateWire(keyState));
  if (
    manifest.base_confirmations[0].plaintext_cutoff_seq !==
      keyState.plaintext_cutoff_seq ||
    manifest.base_confirmations[0].plaintext_prefix_digest !==
      bytesToBase64Url(keyState.plaintext_prefix_digest)
  )
    throw new SyncError("malformed_request");
  const baseRosterDigest = await rosterDigest({
    documentId,
    keyVersion: manifest.base_key_version,
    members: manifest.base_memberships,
  });
  if (baseRosterDigest !== manifest.base_roster_hash)
    throw conflict("roster_mismatch", keyStateWire(keyState));
  const proposedRosterDigest = await rosterDigest({
    documentId,
    keyVersion: manifest.base_key_version,
    members: manifest.memberships,
  });
  if (proposedRosterDigest !== manifest.proposed_roster_hash)
    throw conflict("roster_mismatch", keyStateWire(keyState));
  return envelope;
}

function rotationResult({
  keyState,
  nextVersion,
  nextRotationId,
  rosterBytes,
  shareCount,
  wraps,
  memberships,
  confirmations,
  transition,
  current,
}) {
  return {
    status: "committed",
    keyState: keyStateWire({
      ...keyState,
      active_key_version: nextVersion,
      rotation_id: nextRotationId,
      roster_hash: rosterBytes,
      roster_revision: keyState.roster_revision + 1,
      write_paused: 0,
      pending_cutover: 0,
      updated_at: current,
    }),
    epoch: epochRecord({
      document_id: keyState.document_id,
      key_version: nextVersion,
      created_at: current,
      closed_at: null,
      change_count: 0,
      roster_hash: rosterBytes,
      share_count: shareCount,
    }),
    wraps,
    memberships,
    confirmations,
    transition,
  };
}

function rotationRequestIdentity({
  callerDeviceId,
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
  return {
    kind: "rotation",
    callerDeviceId,
    expectedActiveKeyVersion,
    expectedRotationId,
    expectedRosterHash,
    rotationId,
    rosterHash,
    survivors: [...survivors].toSorted(),
    wraps: wraps.map(keyEnvelopeIdentity).toSorted(),
    memberships: memberships.map(membershipIdentity).toSorted(),
    confirmations: confirmations.map(confirmationIdentity).toSorted(),
    transition: transitionIdentity(transition),
  };
}

function ledgerResult(row) {
  try {
    const parsed = JSON.parse(
      new TextDecoder().decode(toBytes(row.result_json)),
    );
    return { ...parsed, status: "read_back" };
  } catch {
    throw new SyncError("temporarily_unavailable");
  }
}

function rosterEncoding({ documentId, keyVersion, members }) {
  try {
    return encodeRoster({
      document_id: documentId,
      key_version: keyVersion,
      members: members.map((record) => ({
        device_id: record.device_id,
        public_key: record.public_key,
        mac: record.mac,
      })),
    });
  } catch (error) {
    if (error instanceof E2eeError) throw new SyncError("malformed_request");
    throw error;
  }
}

async function requestFingerprint(identity) {
  const bytes = new TextEncoder().encode(JSON.stringify(identity));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array(hash);
}

function detailOf(error) {
  return `${error?.message ?? ""} ${error?.cause?.message ?? ""}`;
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

// The recorded reject result is valid only for the pinned participant's exact
// retry: the same reject id and the original round, read together with the
// pairing row. It is a read, so it runs before the stale-round fence but after
// caller authorization. Any earlier round's reset stays readable.
function rejectResultFromSnapshot(snapshot, round, rejectId) {
  const row = snapshot.row;
  if (!row) return null;
  if (
    row.state === "failed_attempts" &&
    row.terminal_reject_id === rejectId &&
    row.round === round
  )
    return { status: "terminal", pairing: pairingStateRecord(row), round };
  if (
    snapshot.reset &&
    snapshot.reset.from_round === round &&
    snapshot.reset.reject_id === rejectId
  )
    return {
      status: "reset",
      pairing: pairingStateRecord(row),
      reset: resetRecord(snapshot.reset),
    };
  return null;
}

// A rejected rotation admission or spacing limit reports the key state that
// moved before the limit: a different rotation's conflict, or a roster
// conflict when only the roster changed. A matching tuple returns null and
// the caller re-throws the original limit.
function limitSnapshotOutcome({
  snapshot,
  fingerprint,
  expectedVersion,
  expectedRotationId,
  expectedRosterBytes,
  targetRevoked = false,
}) {
  if (snapshot.ledger) {
    if (sameBytes(snapshot.ledger.request_digest, fingerprint))
      return { result: ledgerResult(snapshot.ledger) };
    throw conflict(
      "rotation_conflict",
      snapshot.keyState ? keyStateWire(snapshot.keyState) : null,
    );
  }
  if (targetRevoked && snapshot.device?.state === "revoked")
    throw conflict(
      "roster_mismatch",
      snapshot.keyState ? keyStateWire(snapshot.keyState) : null,
    );
  const moved = movedKeyStateError(
    snapshot.keyState,
    expectedVersion,
    expectedRotationId,
    expectedRosterBytes,
  );
  if (moved) throw moved;
  return null;
}

function movedKeyStateError(
  moved,
  expectedVersion,
  expectedRotationId,
  expectedRosterBytes,
) {
  if (!moved) return null;
  if (
    moved.active_key_version !== expectedVersion ||
    moved.rotation_id !== expectedRotationId
  )
    return conflict("rotation_conflict", keyStateWire(moved));
  if (!sameBytes(moved.roster_hash, expectedRosterBytes))
    return conflict("roster_mismatch", keyStateWire(moved));
  return null;
}

// The exact epoch-millisecond form of SQLite's statement clock. Integral
// seconds plus the three-digit fractional component never truncates, unlike a
// float Julian-day cast, so a deadline at the exact millisecond compares
// `expires_at > now` as expired. Both `strftime` calls observe the same
// per-statement `now`.
export const E2EE_TRANSACTION_CLOCK_SQL =
  "CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER)";

// Deadline predicates evaluate SQLite's clock when the batch executes, so a
// deadline that passes after host-side statement assembly cannot commit. A test
// clock shifts that clock by one constant offset, which keeps the seam
// deterministic without replacing the database evaluation.
function clockSql(index) {
  return `${E2EE_TRANSACTION_CLOCK_SQL} + ?${index}`;
}

function activationGuardSql(clock) {
  return `UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND (active_key_version <> ?2 OR rotation_id <> ?3 OR roster_hash <> ?4 OR write_paused = 1 OR NOT EXISTS (SELECT 1 FROM document_epochs e WHERE e.document_id = ?1 AND e.key_version = ?2 AND e.closed_at IS NULL) OR NOT EXISTS (SELECT 1 FROM devices t WHERE t.device_id = ?5 AND t.owner_id = ?6 AND t.state = 'active') OR NOT EXISTS (SELECT 1 FROM devices n WHERE n.device_id = ?7 AND n.owner_id = ?6 AND n.state = 'pending') OR NOT EXISTS (SELECT 1 FROM sessions s WHERE s.digest = ?8 AND s.user_id = ?6 AND s.revoked_at IS NULL AND s.expires_at > ${clock(13)} AND s.idle_expires_at > ${clock(13)}) OR NOT EXISTS (SELECT 1 FROM pairing_grant_snapshots g WHERE g.pairing_id = ?10 AND g.grant_id = ?11 AND g.manifest_mac = ?12 AND g.expires_at > ${clock(13)}))`;
}

function approvalAuthorityGuardSql(clockIndex) {
  return `UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND (NOT EXISTS (SELECT 1 FROM sessions s WHERE s.digest = ?2 AND s.user_id = ?3 AND s.revoked_at IS NULL AND s.expires_at > ${clockSql(clockIndex)} AND s.idle_expires_at > ${clockSql(clockIndex)} AND s.recent_auth_at IS NOT NULL AND s.recent_auth_at > ${clockSql(clockIndex)} - ?4) OR NOT EXISTS (SELECT 1 FROM devices t WHERE t.device_id = ?5 AND t.owner_id = ?3 AND t.state = 'active' AND t.credential_digest = ?6 AND t.credential_expires_at > ${clockSql(clockIndex)}))`;
}

export function createE2eeTransactionRepository(db, options = {}) {
  const { now = Date.now, rateLimit } = options;
  const testClock = typeof options.now === "function";
  if (typeof rateLimit !== "function")
    throw new TypeError("Phase 6 transactions require a rate limiter");
  const sideRecords = createE2eeSideRecordRepository(db, { now });

  function writeClockNow() {
    const at = currentTime();
    return { at, offset: testClock ? at - Date.now() : 0 };
  }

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

  // The rotating or cutover caller must still be an active member of the
  // document's current roster. The check runs before any ledger read-back, so a
  // pending, revoked, or removed device can never retrieve a committed result.
  // Rotation and cutover read-back share one authority gate: the authenticated
  // caller must still be an active member of the current roster before any
  // committed records are returned, on the normal and the lost-batch path. The
  // revocation target is a different identity and never replaces this gate.
  async function rotationLedgerReadBack({
    ownerId,
    documentId,
    callerDeviceId,
    operationId,
    fingerprint,
  }) {
    const caller = await requireRotationCaller({
      ownerId,
      documentId,
      deviceId: callerDeviceId,
    });
    const result = await exactLedgerRetry({
      documentId,
      kind: "rotation",
      operationId,
      fingerprint,
      keyState: caller.keyState,
    });
    return { caller, result };
  }

  async function requireRotationCaller({ ownerId, documentId, deviceId }) {
    const device = await deviceRow(ownerId, deviceId);
    if (!device) throw new SyncError("not_found");
    if (device.state === "revoked") throw new SyncError("device_revoked");
    if (device.state !== "active") throw new SyncError("device_pending");
    const keyState = await keyStateRow(documentId);
    if (!keyState) throw new SyncError("key_not_initialized");
    const roster = await membershipWires(
      documentId,
      keyState.active_key_version,
    );
    if (!roster.some((record) => record.device_id === deviceId))
      throw conflict("roster_mismatch", keyStateWire(keyState));
    return { device, keyState, roster };
  }

  // Caller authority for a paused-only revocation, resolved before any
  // target-state diagnosis. The expected epoch is the one the request
  // compare-and-sets; an active caller that is not in that epoch is a roster
  // conflict that carries the current key state, matching the rotation and
  // cutover caller gates. The batch repeats the same predicate atomically, so
  // a revocation landing between this read and the write still fails closed.
  async function requireRevocationCaller({
    ownerId,
    documentId,
    deviceId,
    expectedVersion,
    keyState,
  }) {
    const device = await deviceRow(ownerId, deviceId);
    if (!device) throw new SyncError("not_found");
    if (device.state === "revoked") throw new SyncError("device_revoked");
    if (device.state !== "active") throw new SyncError("device_pending");
    const membership = await read(
      "SELECT 1 AS found FROM device_memberships WHERE document_id = ?1 AND key_version = ?2 AND device_id = ?3",
      documentId,
      expectedVersion,
      deviceId,
    );
    if (!membership) throw conflict("roster_mismatch", keyStateWire(keyState));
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

  function sessionRow(ownerId, sessionDigest) {
    return read(
      "SELECT digest, user_id, expires_at, idle_expires_at, recent_auth_at, revoked_at FROM sessions WHERE digest = ?1 AND user_id = ?2",
      sessionDigest,
      ownerId,
    );
  }

  // The approval batch's authority predicate. The route's admission is the
  // first check; this one runs in the same D1 batch as the snapshot insert and
  // share debit, so a revoked session, expired recent-auth window, or rotated
  // device credential cannot publish a grant after admission.
  async function expireApprovalPairingIfNeeded(
    ownerId,
    documentId,
    pairingId,
    expectedRound,
    current,
  ) {
    const row = await pairingRow(ownerId, documentId, pairingId);
    if (!row) return;
    if (row.round !== expectedRound) throw new SyncError("pairing_round_stale");
    if (isLivePairingState(row.state) && row.expires_at <= current)
      await expirePairing(row, expectedRound, current);
  }

  async function approvalAuthorityError({
    ownerId,
    sessionDigest,
    credentialDigest,
    deviceId,
    current,
  }) {
    const session = await sessionRow(ownerId, sessionDigest);
    if (
      !session ||
      session.user_id !== ownerId ||
      session.revoked_at !== null ||
      session.expires_at <= current ||
      session.idle_expires_at <= current
    )
      return new SyncError("unauthorized");
    if (
      session.recent_auth_at === null ||
      session.recent_auth_at <= current - AUTH_STORAGE_LIMITS.recentAuthWindowMs
    )
      return new SyncError("recent_auth_required");
    const device = await deviceRow(ownerId, deviceId);
    if (!device || device.state === "revoked")
      return new SyncError("device_revoked");
    if (
      device.state !== "active" ||
      !sameBytes(device.credential_digest, credentialDigest) ||
      device.credential_expires_at <= current
    )
      return new SyncError("device_session_invalid");
    return null;
  }

  function ledgerRow(documentId, kind, operationId) {
    return read(
      `SELECT ${ledgerColumns} FROM e2ee_operation_ledger WHERE document_id = ?1 AND operation_kind = ?2 AND operation_id = ?3`,
      documentId,
      kind,
      operationId,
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

  // An expired reservation is a terminal transition, but only for the round the
  // caller actually fenced. A stale request never rewrites the row.
  async function expirePairing(row, round, current) {
    const placeholders = livePairingStates
      .map((_, index) => `?${6 + index}`)
      .join(", ");
    const clockIndex = 6 + livePairingStates.length;
    try {
      await db
        .prepare(
          `UPDATE pairings SET state = 'expired', updated_at = ?4 WHERE pairing_id = ?1 AND document_id = ?2 AND owner_id = ?3 AND round = ?5 AND state IN (${placeholders}) AND expires_at <= ${clockSql(clockIndex)}`,
        )
        .bind(
          row.pairing_id,
          row.document_id,
          row.owner_id,
          current,
          round,
          ...livePairingStates,
          testClock ? current - Date.now() : 0,
        )
        .run();
    } catch (error) {
      throw storageError(error);
    }
    throw new SyncError("pairing_expired");
  }

  // Admission fences the round before any state check or expiration write, so a
  // stale request changes nothing. The write boundary repeats both predicates.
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
    if (row.round !== round) throw new SyncError("pairing_round_stale");
    if (isLivePairingState(row.state) && row.expires_at <= current)
      await expirePairing(row, round, current);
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

  function ledgerGuardStatement(documentId) {
    return db
      .prepare(
        "UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND changes() = 0",
      )
      .bind(documentId);
  }

  function ledgerInsertStatement({
    documentId,
    kind,
    operationId,
    fingerprint,
    result,
    current,
  }) {
    return db
      .prepare(
        "INSERT INTO e2ee_operation_ledger (document_id, operation_kind, operation_id, request_digest, result_json, committed_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE NOT EXISTS (SELECT 1 FROM e2ee_operation_ledger WHERE document_id = ?1 AND operation_kind = ?2 AND operation_id = ?3)",
      )
      .bind(
        documentId,
        kind,
        operationId,
        fingerprint,
        new TextEncoder().encode(JSON.stringify(result)),
        current,
      );
  }

  // A rejected rotation limit classifies from one D1 snapshot: the exact ledger
  // row, the cutover target when there is one, and the current key state. A
  // winner that commits between those reads can therefore never be mistaken for
  // a conflict, and a conflict always carries the snapshot's key state.
  async function limitSnapshot({
    ownerId,
    documentId,
    deviceId = null,
    kind,
    operationId,
  }) {
    const statements = [
      db
        .prepare(
          `SELECT ${ledgerColumns} FROM e2ee_operation_ledger WHERE document_id = ?1 AND operation_kind = ?2 AND operation_id = ?3`,
        )
        .bind(documentId, kind, operationId),
      db
        .prepare(
          `SELECT ${keyStateColumns} FROM document_key_state WHERE document_id = ?1`,
        )
        .bind(documentId),
    ];
    if (deviceId !== null)
      statements.push(
        db
          .prepare(
            `SELECT ${deviceColumns} FROM devices WHERE device_id = ?1 AND owner_id = ?2`,
          )
          .bind(deviceId, ownerId),
      );
    let results;
    try {
      results = await db.batch(statements);
    } catch (error) {
      // Keep the repository's storage contract: a D1 fault inside the snapshot
      // is a stable `temporarily_unavailable`, never a raw D1 exception.
      throw storageError(error);
    }
    return {
      ledger: results[0].results[0] ?? null,
      keyState: results[1].results[0] ?? null,
      device: deviceId === null ? null : (results[2].results[0] ?? null),
    };
  }

  async function exactLedgerRetry({
    documentId,
    kind,
    operationId,
    fingerprint,
    keyState,
  }) {
    const row = await ledgerRow(documentId, kind, operationId);
    if (!row) return null;
    if (sameBytes(row.request_digest, fingerprint)) return ledgerResult(row);
    throw conflict(
      "rotation_conflict",
      keyState ? keyStateWire(keyState) : null,
    );
  }

  async function diagnosePairingMutation({
    ownerId,
    documentId,
    pairingId,
    deviceId,
    expectedRound,
  }) {
    const current = currentTime();
    const row = await pairingRow(ownerId, documentId, pairingId);
    if (!row) throw new SyncError("not_found");
    if (row.round !== expectedRound) throw new SyncError("pairing_round_stale");
    if (isLivePairingState(row.state) && row.expires_at <= current)
      await expirePairing(row, expectedRound, current);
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

  async function exactRejectResult({
    ownerId,
    documentId,
    pairingId,
    round,
    rejectId,
  }) {
    const snapshot = await pairingSnapshot(ownerId, documentId, pairingId, {
      fromRound: round,
      rejectId,
    });
    if (!snapshot.row) throw new SyncError("not_found");
    return rejectResultFromSnapshot(snapshot, round, rejectId);
  }

  // A lost reject fence: an exact retry wins; otherwise a new round, a terminal
  // row, or an expired deadline is classified from one snapshot at the current
  // server time. The pinned reporter is re-checked before any records are
  // returned.
  async function rejectFailure({
    ownerId,
    documentId,
    pairingId,
    deviceId,
    round,
    rejectId,
    error,
  }) {
    const current = currentTime();
    const snapshot = await pairingSnapshot(ownerId, documentId, pairingId, {
      fromRound: round,
      rejectId,
    });
    const row = snapshot.row;
    if (!row) throw new SyncError("not_found");
    if (row.trusted_device_id !== deviceId) throw new SyncError("not_found");
    const device = await deviceRow(ownerId, deviceId);
    if (!device) throw new SyncError("not_found");
    if (device.state === "revoked") throw new SyncError("device_revoked");
    if (device.state !== "active") throw new SyncError("device_pending");
    const exact = rejectResultFromSnapshot(snapshot, round, rejectId);
    if (exact) return exact;
    if (row.round !== round) throw new SyncError("pairing_round_stale");
    if (isLivePairingState(row.state) && row.expires_at <= current)
      await expirePairing(row, round, current);
    if (row.state === "failed_attempts")
      throw new SyncError("attempts_exceeded");
    if (isTerminalPairingState(row.state))
      throw new SyncError("pairing_replayed");
    if (
      row.state !== "revealed" ||
      row.attempts !== round - 1 ||
      row.new_nonce === null ||
      row.new_reveal_mac === null ||
      row.trusted_nonce === null ||
      row.trusted_reveal_mac === null
    )
      throw new SyncError("pairing_round_stale");
    if (
      detailOf(error).includes("UNIQUE constraint failed: pairing_round_resets")
    )
      throw new SyncError("pairing_round_stale");
    throw storageError(error);
  }

  // One snapshot for the pairing row and one committed reset, so a peer can
  // never observe a reset next to the preceding round's pins. The status read
  // projects the latest reset; a reject retry projects the exact
  // (pairing_id, from_round, reject_id) row so earlier rounds stay readable.
  async function pairingSnapshot(
    ownerId,
    documentId,
    pairingId,
    { fromRound = null, rejectId = null } = {},
  ) {
    const exact = fromRound !== null && rejectId !== null;
    let results;
    try {
      results = await db.batch([
        db
          .prepare(
            `SELECT ${pairingColumns} FROM pairings WHERE pairing_id = ?1 AND document_id = ?2 AND owner_id = ?3`,
          )
          .bind(pairingId, documentId, ownerId),
        exact
          ? db
              .prepare(
                `SELECT ${resetColumns} FROM pairing_round_resets WHERE pairing_id = ?1 AND from_round = ?2 AND reject_id = ?3`,
              )
              .bind(pairingId, fromRound, rejectId)
          : db
              .prepare(
                `SELECT ${resetColumns} FROM pairing_round_resets WHERE pairing_id = ?1 ORDER BY from_round DESC LIMIT 1`,
              )
              .bind(pairingId),
      ]);
    } catch (error) {
      throw storageError(error);
    }
    return {
      row: results[0].results[0] ?? null,
      reset: results[1].results[0] ?? null,
    };
  }

  async function pairingMutationResult(ownerId, documentId, pairingId) {
    const row = await requirePairingRow(ownerId, documentId, pairingId);
    return pairingStateRecord(row);
  }

  // The committed activation retry. It rechecks the round, the live session,
  // the current credential, the exact grant identity, and the snapshot deadline
  // at the moment of the read, so a lost-batch path can never hand back records
  // to a caller whose authority changed.
  async function authorizedActivationReadBack({
    ownerId,
    documentId,
    pairingId,
    deviceId,
    expectedRound,
    sessionDigest,
    credentialDigest,
    grantId,
    presentedMac,
  }) {
    const current = currentTime();
    const row = await pairingRow(ownerId, documentId, pairingId);
    if (!row || row.round !== expectedRound || row.state !== "activated")
      return null;
    if (row.new_device_id !== deviceId) return null;
    const session = await sessionRow(ownerId, sessionDigest);
    if (
      !session ||
      session.user_id !== ownerId ||
      session.revoked_at !== null ||
      session.expires_at <= current ||
      session.idle_expires_at <= current
    )
      return null;
    const device = await deviceRow(ownerId, deviceId);
    if (
      !device ||
      device.state !== "active" ||
      !sameBytes(device.credential_digest, credentialDigest) ||
      device.credential_expires_at <= current
    )
      return null;
    const stored = await snapshotRow(ownerId, documentId, pairingId);
    if (
      !stored ||
      stored.expires_at <= current ||
      stored.grant_id !== grantId ||
      !sameBytes(stored.manifest_mac, presentedMac)
    )
      return null;
    const keyState = await keyStateRow(documentId);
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

  async function assertRotationSets({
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
    keyState,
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
    const keyByDevice = new Map();
    for (let index = 0; index < fromRoster.length; index += 1) {
      const record = fromRoster[index];
      const row = devices[index];
      const survivor = survivors.includes(record.device_id);
      if (survivor) {
        if (!row || row.state !== "active")
          throw new SyncError("roster_mismatch");
        keyByDevice.set(record.device_id, {
          crv: row.public_key_crv,
          x: row.public_key_x,
          y: row.public_key_y,
        });
      } else if (record.device_id !== revokingDeviceId) {
        if (!row || row.state !== "revoked")
          throw new SyncError("roster_mismatch");
      }
    }

    // The committed roster hash must be the canonical digest of the from-epoch
    // memberships, and the proposed hash the canonical digest of the new set.
    const fromDigest = await rosterDigest({
      documentId,
      keyVersion: expectedVersion,
      members: fromRoster,
    });
    if (fromDigest !== expectedRosterHashText)
      throw conflict("roster_mismatch", keyStateWire(keyState));
    const proposedDigest = await rosterDigest({
      documentId,
      keyVersion: nextVersion,
      members: memberships,
    });
    if (proposedDigest !== rosterHashText)
      throw conflict("roster_mismatch", keyStateWire(keyState));

    const deviceKey = keyByDevice.get(deviceId);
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
      if (!samePublicKey(record.public_key, keyByDevice.get(record.device_id)))
        throw new SyncError("device_key_conflict");
    }
    if (deviceKey && memberships.length > 0) {
      const own = memberships.find((record) => record.device_id === deviceId);
      if (!own || !samePublicKey(own.public_key, deviceKey))
        throw new SyncError("device_key_conflict");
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
        record.roster_hash !== rosterHashText ||
        record.plaintext_cutoff_seq !== keyState.plaintext_cutoff_seq ||
        record.plaintext_prefix_digest !==
          bytesToBase64Url(keyState.plaintext_prefix_digest)
      )
        throw new SyncError("malformed_request");
      if (!samePublicKey(record.public_key, keyByDevice.get(record.device_id)))
        throw new SyncError("device_key_conflict");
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
      if (
        !samePublicKey(
          wrap.recipient_public_key,
          keyByDevice.get(wrap.device_id),
        )
      )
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
    at,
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
          at,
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

  // The authenticated caller must still be an active member of the expected
  // epoch when the paused-only batch executes. The route resolves the caller
  // before admission, but a concurrent revocation can land between that read
  // and the write, and the route must never commit on a stale authority. The
  // guard aborts through the NOT NULL write, exactly like the other batch
  // predicates, so the whole revocation rolls back. It runs before the target
  // statement so a caller that is also the target (last-device revocation) is
  // still an active member when the guard evaluates.
  function callerAuthorityStatements({
    ownerId,
    documentId,
    deviceId,
    expectedVersion,
  }) {
    return [
      db
        .prepare(
          "UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND (NOT EXISTS (SELECT 1 FROM devices v WHERE v.device_id = ?2 AND v.owner_id = ?3 AND v.state = 'active') OR NOT EXISTS (SELECT 1 FROM device_memberships m WHERE m.document_id = ?1 AND m.key_version = ?4 AND m.device_id = ?2))",
        )
        .bind(documentId, deviceId, ownerId, expectedVersion),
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
    keyState,
    ledgers,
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
    for (const entry of ledgers) {
      statements.push(
        ledgerInsertStatement({
          documentId,
          kind: entry.kind,
          operationId: entry.operationId,
          fingerprint: entry.fingerprint,
          result: entry.result,
          current,
        }),
        ledgerGuardStatement(documentId),
      );
    }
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
            "INSERT INTO key_confirmations (document_id, key_version, device_id, public_key_crv, public_key_x, public_key_y, context, roster_hash, plaintext_cutoff_seq, plaintext_prefix_digest, mac, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12 WHERE EXISTS (SELECT 1 FROM document_key_state k WHERE k.document_id = ?1 AND k.active_key_version = ?2 AND k.roster_hash = ?8 AND k.plaintext_cutoff_seq = ?9 AND k.plaintext_prefix_digest = ?10) AND EXISTS (SELECT 1 FROM document_epochs e WHERE e.document_id = ?1 AND e.key_version = ?2 AND e.closed_at IS NULL)",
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
            keyState.plaintext_cutoff_seq,
            new Uint8Array(keyState.plaintext_prefix_digest),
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
    survivors,
    revokingDeviceId,
    acknowledge,
    error,
  }) {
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
    const detail = detailOf(error);
    if (detail.includes("NOT NULL constraint failed: document_key_state")) {
      // A survivor, omitted-member, last-device, or count guard fired after a
      // concurrent commit. Re-read the from-epoch device states and name it.
      const members = await readAll(
        "SELECT m.device_id, v.state FROM device_memberships m JOIN devices v ON v.device_id = m.device_id WHERE m.document_id = ?1 AND m.key_version = ?2",
        documentId,
        expectedVersion,
      );
      const stateByDevice = new Map(
        members.map((record) => [record.device_id, record.state]),
      );
      const survivorSet = new Set(survivors ?? []);
      const survivorLost = [...survivorSet].some(
        (id) => stateByDevice.get(id) !== "active",
      );
      const omittedChanged = [...stateByDevice.keys()].some(
        (id) =>
          !survivorSet.has(id) &&
          id !== revokingDeviceId &&
          stateByDevice.get(id) !== "revoked",
      );
      const activeCount = [...stateByDevice.values()].filter(
        (state) => state === "active",
      ).length;
      if (survivorLost || omittedChanged)
        throw conflict("roster_mismatch", keyStateWire(keyState));
      if (
        revokingDeviceId &&
        acknowledge === 0 &&
        activeCount === 1 &&
        stateByDevice.get(revokingDeviceId) === "active"
      )
        throw new SyncError("last_device_revocation");
      throw conflict("roster_mismatch", keyStateWire(keyState));
    }
    throw storageError(error, [
      ["NOT NULL constraint failed: document_epochs", "rotation_conflict"],
      ["epoch_closed_immutable", "rotation_conflict"],
      ["UNIQUE constraint failed: document_epochs", "rotation_conflict"],
      ["UNIQUE constraint failed: device_key_envelopes", "roster_mismatch"],
      ["UNIQUE constraint failed: device_memberships", "roster_mismatch"],
      ["UNIQUE constraint failed: key_confirmations", "roster_mismatch"],
      ["UNIQUE constraint failed: epoch_transitions", "rotation_conflict"],
      ["UNIQUE constraint failed: e2ee_operation_ledger", "rotation_conflict"],
      ["ledger_immutable", "rotation_conflict"],
    ]);
  }

  async function diagnoseRevocationFailure({
    ownerId,
    documentId,
    deviceId,
    expectedVersion,
    expectedRotationId,
    expectedRosterBytes,
    acknowledge,
    callerDeviceId,
    error,
  }) {
    const keyState = await keyStateRow(documentId);
    const keyStateWireValue = keyState ? keyStateWire(keyState) : null;
    // Caller authority wins over every target-state diagnosis: a device that
    // lost its active membership (or was revoked between admission and the
    // batch) learns only that it may not act, never the target's state.
    if (callerDeviceId !== undefined && callerDeviceId !== null) {
      const caller = await deviceRow(ownerId, callerDeviceId);
      if (!caller) throw new SyncError("not_found");
      if (caller.state === "revoked") throw new SyncError("device_revoked");
      if (caller.state !== "active") throw new SyncError("device_pending");
      const membership = await read(
        "SELECT 1 AS found FROM device_memberships WHERE document_id = ?1 AND key_version = ?2 AND device_id = ?3",
        documentId,
        expectedVersion,
        callerDeviceId,
      );
      if (!membership) throw conflict("roster_mismatch", keyStateWireValue);
    }
    const target = await deviceRow(ownerId, deviceId);
    if (!target) throw new SyncError("not_found");
    if (target.state === "revoked")
      throw conflict("roster_mismatch", keyStateWireValue);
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
    throw storageError(error, [
      ["NOT NULL constraint failed: document_epochs", "rotation_conflict"],
      ["ledger_immutable", "rotation_conflict"],
      ["UNIQUE constraint failed: e2ee_operation_ledger", "rotation_conflict"],
    ]);
  }

  async function readApprovalSnapshot({
    ownerId,
    documentId,
    pairingId,
    deviceId,
    sessionDigest,
    credentialDigest,
    identity,
    row,
  }) {
    const current = currentTime();
    const lost = await approvalAuthorityError({
      ownerId,
      sessionDigest,
      credentialDigest,
      deviceId,
      current,
    });
    if (lost) throw lost;
    const stored = await snapshotRow(ownerId, documentId, pairingId);
    if (!stored || stored.expires_at <= current)
      throw new SyncError("pairing_expired");
    if (!matchesSnapshot(stored, identity)) return null;
    const keyState = await keyStateRow(documentId);
    return {
      status: "read_back",
      pairing: pairingStateRecord(row),
      snapshot: snapshotRecord(stored),
      keyState: keyState ? keyStateWire(keyState) : null,
      epoch: epochRecord(await epochRow(documentId, stored.base_key_version)),
    };
  }

  async function diagnoseApprovalFailure({
    ownerId,
    documentId,
    pairingId,
    deviceId,
    expectedRound,
    sessionDigest,
    credentialDigest,
    identity,
  }) {
    const current = currentTime();
    const row = await pairingRow(ownerId, documentId, pairingId);
    if (!row) throw new SyncError("not_found");
    if (row.round !== expectedRound) throw new SyncError("pairing_round_stale");
    if (isLivePairingState(row.state) && row.expires_at <= current)
      await expirePairing(row, expectedRound, current);
    const keyState = await keyStateRow(documentId);
    const keyStateWireValue = keyState ? keyStateWire(keyState) : null;
    if (row.state === "approved" || row.state === "activated") {
      const readBack = await readApprovalSnapshot({
        ownerId,
        documentId,
        pairingId,
        deviceId,
        sessionDigest,
        credentialDigest,
        identity,
        row,
      });
      if (readBack) return readBack;
      throw conflict("key_state_conflict", keyStateWireValue);
    }
    if (!isLivePairingState(row.state)) throw new SyncError("pairing_replayed");
    if (row.state !== "revealed") throw stateNotReadyError(row);
    if (!keyState) throw new SyncError("key_not_initialized");
    if (keyState.write_paused === 1) throw new SyncError("write_paused");
    if (
      keyState.active_key_version !== identity.baseKeyVersion ||
      keyState.rotation_id !== identity.baseRotationId ||
      !sameBytes(keyState.roster_hash, identity.baseRosterBytes)
    )
      throw conflict("key_state_conflict", keyStateWireValue);
    const epoch = await epochRow(documentId, identity.baseKeyVersion);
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
    sessionDigest,
    credentialDigest,
    grantId,
    presentedMac,
    error,
  }) {
    const current = currentTime();
    const readBack = await authorizedActivationReadBack({
      ownerId,
      documentId,
      pairingId,
      deviceId,
      expectedRound,
      sessionDigest,
      credentialDigest,
      grantId,
      presentedMac,
    });
    if (readBack) return readBack;
    const row = await pairingRow(ownerId, documentId, pairingId);
    if (!row) throw new SyncError("not_found");
    const keyState = await keyStateRow(documentId);
    const keyStateWireValue = keyState ? keyStateWire(keyState) : null;
    if (row.round !== expectedRound) throw new SyncError("pairing_round_stale");
    if (isLivePairingState(row.state) && row.expires_at <= current)
      await expirePairing(row, expectedRound, current);
    // Authorization is re-proved before the pairing-state result, so a denied
    // batch never reports another request's committed state.
    const session = await sessionRow(ownerId, sessionDigest);
    assertSession({ ownerId, current, session });
    if (!isLivePairingState(row.state)) throw new SyncError("pairing_replayed");
    if (row.state !== "approved") throw stateNotReadyError(row);
    if (!keyState) throw new SyncError("key_not_initialized");
    if (keyState.write_paused === 1) throw new SyncError("write_paused");
    const fresh = await snapshotRow(ownerId, documentId, pairingId);
    if (
      !fresh ||
      fresh.expires_at <= current ||
      fresh.grant_id !== grantId ||
      !sameBytes(fresh.manifest_mac, presentedMac)
    )
      throw conflict("key_state_conflict", keyStateWireValue);
    if (
      keyState.active_key_version !== fresh.base_key_version ||
      keyState.rotation_id !== fresh.base_rotation_id ||
      !sameBytes(keyState.roster_hash, fresh.base_roster_hash)
    )
      throw conflict("key_state_conflict", keyStateWireValue);
    const epoch = await epochRow(documentId, fresh.base_key_version);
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
    throw storageError(error, [
      ["UNIQUE constraint failed: device_key_envelopes", "key_state_conflict"],
      ["UNIQUE constraint failed: device_memberships", "key_state_conflict"],
      ["UNIQUE constraint failed: key_confirmations", "key_state_conflict"],
    ]);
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
      // Opportunistic, bounded cleanup of pairings and snapshots whose
      // read-back window closed. It runs only after admission and both creation
      // buckets pass, and never reclaims the independent share counter.
      try {
        await sideRecords.cleanupExpired({
          limit: E2EE_STORAGE_LIMITS.cleanupBatch,
        });
      } catch {
        // Cleanup is opportunistic; reservation correctness does not depend on
        // it and a storage failure is handled by the reservation's own writes.
      }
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
      if (isNew) {
        if (device.state !== "pending") throw new SyncError("device_pending");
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
      const writeClock = writeClockNow();
      const statements = isNew
        ? [
            db
              .prepare(
                `UPDATE pairings SET state = 'new_committed', new_commitment = ?4, updated_at = ?5 WHERE pairing_id = ?1 AND document_id = ?2 AND owner_id = ?3 AND state = 'reserved' AND round = ?6 AND expires_at > ${clockSql(8)} AND EXISTS (SELECT 1 FROM documents d WHERE d.id = ?2 AND d.owner_id = ?3) AND EXISTS (SELECT 1 FROM devices v WHERE v.device_id = ?7 AND v.owner_id = ?3 AND v.state = 'pending')`,
              )
              .bind(
                row.pairing_id,
                documentId,
                ownerId,
                bytes,
                writeClock.at,
                row.round,
                deviceId,
                writeClock.offset,
              ),
            pairingGuardStatement(pairingId),
          ]
        : [
            db
              .prepare(
                `UPDATE pairings SET state = 'trusted_committed', trusted_device_id = ?4, trusted_commitment = ?5, updated_at = ?6 WHERE pairing_id = ?1 AND document_id = ?2 AND owner_id = ?3 AND state = 'new_committed' AND round = ?7 AND expires_at > ${clockSql(8)} AND new_commitment IS NOT NULL AND (trusted_device_id IS NULL OR trusted_device_id = ?4) AND EXISTS (SELECT 1 FROM documents d WHERE d.id = ?2 AND d.owner_id = ?3) AND EXISTS (SELECT 1 FROM devices v WHERE v.device_id = ?4 AND v.owner_id = ?3 AND v.state = 'active')`,
              )
              .bind(
                row.pairing_id,
                documentId,
                ownerId,
                deviceId,
                bytes,
                writeClock.at,
                row.round,
                writeClock.offset,
              ),
            pairingGuardStatement(pairingId),
          ];
      try {
        await db.batch(statements);
      } catch {
        return diagnosePairingMutation({
          ownerId,
          documentId,
          pairingId,
          deviceId,
          expectedRound: row.round,
        });
      }
      return {
        status: "committed",
        pairing: await pairingMutationResult(ownerId, documentId, pairingId),
      };
    },

    // Both sides reveal a nonce and its reveal MAC. The first reveal fills its
    // own slot and stays in `trusted_committed`; the row becomes `revealed` only
    // when the other slot already holds its complete pair, so no decision can be
    // recorded before both peers revealed. A revealed value is never replaced.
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
      if (row.state !== "trusted_committed") throw stateNotReadyError(row);
      const assignments = isNew
        ? "new_nonce = ?4, new_reveal_mac = ?5"
        : "trusted_nonce = ?4, trusted_reveal_mac = ?5";
      const emptySlot = isNew ? "new_nonce IS NULL" : "trusted_nonce IS NULL";
      const otherComplete = isNew
        ? "trusted_nonce IS NOT NULL AND trusted_reveal_mac IS NOT NULL"
        : "new_nonce IS NOT NULL AND new_reveal_mac IS NOT NULL";
      const participant = isNew
        ? "new_device_id = ?8 AND EXISTS (SELECT 1 FROM devices v WHERE v.device_id = ?8 AND v.owner_id = ?3 AND v.state = 'pending')"
        : "trusted_device_id = ?8 AND EXISTS (SELECT 1 FROM devices v WHERE v.device_id = ?8 AND v.owner_id = ?3 AND v.state = 'active')";
      const writeClock = writeClockNow();
      try {
        await db.batch([
          db
            .prepare(
              `UPDATE pairings SET ${assignments}, state = CASE WHEN ${otherComplete} THEN 'revealed' ELSE state END, updated_at = ?6 WHERE pairing_id = ?1 AND document_id = ?2 AND owner_id = ?3 AND state = 'trusted_committed' AND round = ?7 AND expires_at > ${clockSql(9)} AND new_commitment IS NOT NULL AND trusted_commitment IS NOT NULL AND ${emptySlot} AND ${participant}`,
            )
            .bind(
              row.pairing_id,
              documentId,
              ownerId,
              nonceBytes,
              macBytes,
              writeClock.at,
              row.round,
              deviceId,
              writeClock.offset,
            ),
          pairingGuardStatement(pairingId),
        ]);
      } catch {
        return diagnosePairingMutation({
          ownerId,
          documentId,
          pairingId,
          deviceId,
          expectedRound: row.round,
        });
      }
      return {
        status: "revealed",
        pairing: await pairingMutationResult(ownerId, documentId, pairingId),
      };
    },

    // Only the pinned trusted active device reports a human comparison failure.
    // A rejection is valid only on a complete `revealed` round whose attempt
    // count is exactly round - 1, because the humans can compare only after
    // both reveals. A rejection below three commits a fresh reserved round plus
    // the durable reset record; the third commits the terminal row and reports
    // `attempts_exceeded`. An exact retry with the same reject id and original
    // round returns the recorded result before the stale-round fence, after the
    // caller is authorized.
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
      const row = await requirePairingRow(ownerId, documentId, pairingId);
      if (row.trusted_device_id !== deviceId) throw new SyncError("not_found");
      const device = await deviceRow(ownerId, deviceId);
      if (!device) throw new SyncError("not_found");
      if (device.state === "revoked") throw new SyncError("device_revoked");
      if (device.state !== "active") throw new SyncError("device_pending");

      const exact = await exactRejectResult({
        ownerId,
        documentId,
        pairingId,
        round,
        rejectId: id,
      });
      if (exact) return exact;
      if (row.round !== round) throw new SyncError("pairing_round_stale");
      if (isLivePairingState(row.state) && row.expires_at <= current)
        await expirePairing(row, round, current);
      if (row.state === "failed_attempts")
        throw new SyncError("attempts_exceeded");
      if (!isLivePairingState(row.state))
        throw new SyncError("pairing_replayed");
      if (
        row.state !== "revealed" ||
        row.new_nonce === null ||
        row.new_reveal_mac === null ||
        row.trusted_nonce === null ||
        row.trusted_reveal_mac === null ||
        row.attempts !== round - 1
      )
        throw stateNotReadyError(row);

      if (round === E2EE_LIMITS.pairingAttempts) {
        const writeClock = writeClockNow();
        try {
          await db.batch([
            db
              .prepare(
                `UPDATE pairings SET state = 'failed_attempts', attempts = ?4, terminal_reject_id = ?5, updated_at = ?6 WHERE pairing_id = ?1 AND document_id = ?2 AND owner_id = ?3 AND state = 'revealed' AND round = ?4 AND attempts = ?4 - 1 AND new_nonce IS NOT NULL AND new_reveal_mac IS NOT NULL AND trusted_nonce IS NOT NULL AND trusted_reveal_mac IS NOT NULL AND expires_at > ${clockSql(8)} AND trusted_device_id = ?7 AND EXISTS (SELECT 1 FROM devices a WHERE a.device_id = ?7 AND a.owner_id = ?3 AND a.state = 'active')`,
              )
              .bind(
                row.pairing_id,
                documentId,
                ownerId,
                round,
                id,
                writeClock.at,
                deviceId,
                writeClock.offset,
              ),
            pairingGuardStatement(pairingId),
          ]);
        } catch (error) {
          return rejectFailure({
            ownerId,
            documentId,
            pairingId,
            deviceId,
            round,
            rejectId: id,
            attempted: "terminal",
            error,
          });
        }
        throw new SyncError("attempts_exceeded");
      }

      const writeClock = writeClockNow();
      try {
        await db.batch([
          db
            .prepare(
              "INSERT INTO pairing_round_resets (pairing_id, from_round, to_round, reject_id, created_at) SELECT ?1, ?2, ?2 + 1, ?3, ?4 WHERE EXISTS (SELECT 1 FROM pairings p WHERE p.pairing_id = ?1 AND p.document_id = ?5 AND p.owner_id = ?6 AND p.round = ?2 AND p.state = 'revealed' AND p.attempts = ?2 - 1 AND p.trusted_device_id = ?7 AND p.new_nonce IS NOT NULL AND p.new_reveal_mac IS NOT NULL AND p.trusted_nonce IS NOT NULL AND p.trusted_reveal_mac IS NOT NULL)",
            )
            .bind(
              pairingId,
              round,
              id,
              writeClock.at,
              documentId,
              ownerId,
              deviceId,
            ),
          db
            .prepare(
              `UPDATE pairings SET state = 'reserved', round = round + 1, attempts = attempts + 1, new_commitment = NULL, trusted_commitment = NULL, new_nonce = NULL, trusted_nonce = NULL, new_reveal_mac = NULL, trusted_reveal_mac = NULL, updated_at = ?4 WHERE pairing_id = ?1 AND document_id = ?2 AND owner_id = ?3 AND state = 'revealed' AND round = ?5 AND attempts = ?5 - 1 AND expires_at > ${clockSql(7)} AND trusted_device_id = ?6 AND EXISTS (SELECT 1 FROM devices a WHERE a.device_id = ?6 AND a.owner_id = ?3 AND a.state = 'active')`,
            )
            .bind(
              pairingId,
              documentId,
              ownerId,
              writeClock.at,
              round,
              deviceId,
              writeClock.offset,
            ),
          pairingGuardStatement(pairingId),
        ]);
      } catch (error) {
        return rejectFailure({
          ownerId,
          documentId,
          pairingId,
          deviceId,
          round,
          rejectId: id,
          attempted: "reset",
          error,
        });
      }
      const updated = await pairingMutationResult(
        ownerId,
        documentId,
        pairingId,
      );
      return {
        status: "reset",
        pairing: updated,
        reset: {
          fromRound: round,
          toRound: round + 1,
          rejectId: id,
          createdAt: writeClock.at,
        },
      };
    },

    // `user_cancel` is terminal `canceled`; the two cryptographic reasons are
    // terminal `failed` with the recorded reason. Neither charges an attempt or
    // reclaims a share. The participant role, owner, and device state are
    // enforced inside the update, so a revoked participant cannot cancel.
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
      const writeClock = writeClockNow();
      try {
        await db.batch([
          db
            .prepare(
              `UPDATE pairings SET state = ?4, cancel_reason = ?5, updated_at = ?6 WHERE pairing_id = ?1 AND document_id = ?2 AND owner_id = ?3 AND state IN ('reserved', 'new_committed', 'trusted_committed', 'revealed', 'approved') AND round = ?7 AND expires_at > ${clockSql(9)} AND ((new_device_id = ?8 AND EXISTS (SELECT 1 FROM devices v WHERE v.device_id = ?8 AND v.owner_id = ?3 AND v.state = 'pending')) OR (trusted_device_id = ?8 AND EXISTS (SELECT 1 FROM devices v WHERE v.device_id = ?8 AND v.owner_id = ?3 AND v.state = 'active')))`,
            )
            .bind(
              row.pairing_id,
              documentId,
              ownerId,
              terminalState,
              checked,
              writeClock.at,
              row.round,
              deviceId,
              writeClock.offset,
            ),
          pairingGuardStatement(pairingId),
        ]);
      } catch {
        return diagnosePairingMutation({
          ownerId,
          documentId,
          pairingId,
          deviceId,
          expectedRound: row.round,
        });
      }
      return {
        status: terminalState,
        pairing: await pairingMutationResult(ownerId, documentId, pairingId),
      };
    },

    // The peer observes a round reset through this read before it clears pins,
    // the comparison gate, and any staged grant. The pairing row and the last
    // reset are read in one database snapshot, so a peer can never see a reset
    // next to the preceding round's pins. A candidate trusted device may read
    // the public state before it is pinned; a non-participant is `not_found`.
    async readPairingStatus({ ownerId, documentId, pairingId, deviceId }) {
      await ownedDocument(ownerId, documentId);
      requirePairingId(pairingId);
      requireDeviceId(deviceId);
      const snapshot = await pairingSnapshot(ownerId, documentId, pairingId);
      const row = snapshot.row;
      if (!row) throw new SyncError("not_found");
      if (
        deviceId !== row.new_device_id &&
        (row.trusted_device_id === null || deviceId !== row.trusted_device_id)
      ) {
        const candidate = await deviceRow(ownerId, deviceId);
        if (
          !candidate ||
          row.trusted_device_id !== null ||
          candidate.state !== "active"
        )
          throw new SyncError("not_found");
      }
      return {
        pairing: pairingStateRecord(row),
        lastReset: snapshot.reset ? resetRecord(snapshot.reset) : null,
      };
    },

    // The approved new device's frozen grant snapshot and the immutable closed
    // historical epochs. It never reads a live base row: the base key state,
    // active-epoch memberships, confirmations, entering transition, and the
    // caller's own wraps all come from the stored manifest. Historical closed
    // epochs below the base are the only live rows read, and they are immutable.
    // `after` is an exclusive key-version cursor with at most
    // `E2EE_LIMITS.maxEpochPage` records in one page.
    async readPairingKeyMaterial({
      ownerId,
      documentId,
      pairingId,
      deviceId,
      after = 0,
      limit = E2EE_LIMITS.maxEpochPage,
    }) {
      const current = currentTime();
      await ownedDocument(ownerId, documentId);
      requirePairingId(pairingId);
      requireDeviceId(deviceId);
      if (!Number.isSafeInteger(after) || after < 0)
        throw new SyncError("malformed_request");
      if (
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > E2EE_LIMITS.maxEpochPage
      )
        throw new SyncError("malformed_request");
      const row = await requirePairingRow(ownerId, documentId, pairingId);
      if (row.new_device_id !== deviceId) throw new SyncError("not_found");
      const device = await deviceRow(ownerId, deviceId);
      if (!device) throw new SyncError("not_found");
      if (device.state === "revoked") throw new SyncError("device_revoked");
      if (isLivePairingState(row.state) && row.expires_at <= current) {
        await expirePairing(row, row.round, current);
        throw new SyncError("pairing_expired");
      }
      if (row.state === "activated") throw new SyncError("pairing_replayed");
      if (!isLivePairingState(row.state))
        throw new SyncError("pairing_replayed");
      if (row.state !== "approved") {
        const keyState = await keyStateRow(documentId);
        if (device.state === "pending") throw new SyncError("device_pending");
        throw conflict(
          "key_state_conflict",
          keyState ? keyStateWire(keyState) : null,
        );
      }
      const stored = await snapshotRow(ownerId, documentId, pairingId);
      if (!stored || stored.expires_at <= current)
        throw new SyncError("pairing_expired");
      const manifestBytes = toBytes(stored.manifest);
      const proposedRosterBytes = toBytes(stored.proposed_roster);
      if (!manifestBytes || !proposedRosterBytes)
        throw new SyncError("temporarily_unavailable");
      let manifest;
      try {
        manifest = decodeGrantManifest(manifestBytes);
      } catch {
        throw new SyncError("temporarily_unavailable");
      }
      if (
        manifest.document_id !== documentId ||
        manifest.pairing_id !== pairingId ||
        manifest.round !== row.round ||
        manifest.new_device_id !== deviceId ||
        manifest.new_public_key.x !== device.public_key_x ||
        manifest.new_public_key.y !== device.public_key_y ||
        row.trusted_device_id === null ||
        manifest.trusted_device_id !== row.trusted_device_id
      )
        throw new SyncError("temporarily_unavailable");
      const baseVersion = stored.base_key_version;
      const wraps = manifest.wraps.map((entry) => ({
        document_id: documentId,
        key_version: entry.key_version,
        device_id: deviceId,
        wrap_algorithm: wrapAlgorithm,
        suite: wrapSuite,
        context: "enrollment",
        sender_device_id: manifest.trusted_device_id,
        sender_public_key: manifest.trusted_public_key,
        recipient_device_id: deviceId,
        recipient_public_key: manifest.new_public_key,
        ephemeral_public_key: entry.ephemeral_public_key,
        hkdf_salt: entry.hkdf_salt,
        nonce: entry.nonce,
        wrapped_key: entry.wrapped_key,
        pairing_id: pairingId,
        sas_transcript_binding: manifest.sas_transcript_binding,
      }));
      for (const wrap of wraps) requireKeyEnvelope(wrap);
      const historical =
        baseVersion === 1
          ? []
          : await readAll(
              `SELECT ${epochColumns} FROM document_epochs WHERE document_id = ?1 AND key_version < ?2 AND closed_at IS NOT NULL ORDER BY key_version`,
              documentId,
              baseVersion,
            );
      const page = historical
        .filter((epoch) => epoch.key_version > after)
        .slice(0, limit);
      const versions = page.map((epoch) => epoch.key_version);
      const memberships = [];
      const confirmations = [];
      const transitions = [];
      for (const keyVersion of versions) {
        memberships.push(...(await membershipWires(documentId, keyVersion)));
        confirmations.push(
          ...(await confirmationWires(documentId, keyVersion)),
        );
        const transition = await transitionWireRow(documentId, keyVersion);
        if (transition) transitions.push(transition);
      }
      return {
        pairing: pairingStateRecord(row),
        grantId: stored.grant_id,
        baseKeyVersion: baseVersion,
        baseRotationId: stored.base_rotation_id,
        baseRosterHash: bytesToBase64Url(stored.base_roster_hash),
        proposedRosterHash: bytesToBase64Url(stored.proposed_roster_hash),
        manifest,
        manifestBytes,
        manifestMac: bytesToBase64Url(stored.manifest_mac),
        proposedRoster: proposedRosterBytes,
        wraps,
        epochs: page.map(epochRecord),
        memberships,
        confirmations,
        transitions,
        page: {
          after,
          nextAfter: versions.length === 0 ? after : versions.at(-1),
          hasMore:
            historical.length > 0 &&
            historical.at(-1).key_version > (versions.at(-1) ?? after),
        },
      };
    },

    // Approval stages one immutable grant snapshot, debits exactly one durable
    // active-epoch share, and moves the pairing to `approved`, all in one batch.
    // The parsed manifest is validated with the shared canonical encoder, its
    // header and entering transition are bound to the pairing and committed key
    // state, and its canonical bytes are what the snapshot stores. It writes no
    // live wrap, membership, or confirmation row. An exact retry returns the
    // stored snapshot; a different grant for the same pairing is
    // `key_state_conflict` and is not stored.
    async approvePairing({
      ownerId,
      documentId,
      pairingId,
      expectedRound,
      deviceId,
      sessionDigest,
      credentialDigest,
      grantId,
      grant,
    }) {
      const current = currentTime();
      const sessionBytes = requireDigestBytes(sessionDigest, "session_digest");
      const credentialBytes = requireDigestBytes(
        credentialDigest,
        "credential_digest",
      );
      const row = await admission({
        ownerId,
        documentId,
        pairingId,
        expectedRound,
        current,
      });
      requireDeviceId(deviceId);
      requireGrantId(grantId);
      const checkedGrant = requireGrantRecord(grant);
      if (row.trusted_device_id !== deviceId) throw new SyncError("not_found");
      const approver = await deviceRow(ownerId, deviceId);
      if (!approver) throw new SyncError("not_found");
      if (approver.state === "revoked") throw new SyncError("device_revoked");
      if (approver.state !== "active") throw new SyncError("device_pending");
      const lostAuthority = await approvalAuthorityError({
        ownerId,
        sessionDigest: sessionBytes,
        credentialDigest: credentialBytes,
        deviceId,
        current,
      });
      if (lostAuthority) throw lostAuthority;
      const newDevice = await deviceRow(ownerId, row.new_device_id);
      if (!newDevice) throw new SyncError("not_found");
      if (newDevice.state === "revoked") throw new SyncError("device_revoked");
      if (
        newDevice.state !== "pending" &&
        !(
          (row.state === "approved" || row.state === "activated") &&
          newDevice.state === "active"
        )
      )
        throw new SyncError("pairing_replayed");
      // Canonical validation is live-free, so an already-approved retry is
      // answered from the immutable snapshot before any live base check.
      const envelope = grantEnvelope({
        documentId,
        pairingId,
        round: row.round,
        newDeviceId: row.new_device_id,
        trustedDeviceId: deviceId,
        newDeviceRow: newDevice,
        trustedDeviceRow: approver,
        grant: checkedGrant,
      });
      if (envelope.manifestBytes.length > E2EE_STORAGE_LIMITS.maxManifestBytes)
        throw new SyncError("request_too_large");
      const manifestMacBytes = requireDigestBytes(
        checkedGrant.mac,
        "manifest_mac",
      );
      const identity = {
        grantId,
        baseKeyVersion: envelope.baseVersion,
        baseRotationId: envelope.manifest.base_rotation_id,
        baseRosterBytes: requireDigestBytes(
          envelope.manifest.base_roster_hash,
          "roster_hash",
        ),
        proposedRosterBytes: requireDigestBytes(
          envelope.manifest.proposed_roster_hash,
          "proposed_roster_hash",
        ),
        manifestBytes: envelope.manifestBytes,
        manifestMacBytes,
        rosterBytes: envelope.proposedRosterBytes,
      };
      if (row.state === "approved" || row.state === "activated") {
        const readBack = await readApprovalSnapshot({
          ownerId,
          documentId,
          pairingId,
          deviceId,
          sessionDigest: sessionBytes,
          credentialDigest: credentialBytes,
          identity,
          row,
        });
        if (readBack) return readBack;
        const keyState = await keyStateRow(documentId);
        throw conflict(
          "key_state_conflict",
          keyState ? keyStateWire(keyState) : null,
        );
      }
      if (!isLivePairingState(row.state))
        throw new SyncError("pairing_replayed");
      if (row.state !== "revealed") throw stateNotReadyError(row);
      const keyState = await keyStateRow(documentId);
      if (!keyState) throw new SyncError("key_not_initialized");
      if (keyState.write_paused === 1) throw new SyncError("write_paused");
      // A stale base is a key-state conflict; the pinned base records are
      // compared only once the live base tuple still matches.
      const epochVersion = envelope.baseVersion;
      if (
        keyState.active_key_version !== epochVersion ||
        keyState.rotation_id !== envelope.manifest.base_rotation_id ||
        !sameBytes(keyState.roster_hash, identity.baseRosterBytes)
      )
        throw conflict("key_state_conflict", keyStateWire(keyState));
      const epoch = await epochRow(documentId, epochVersion);
      if (!epoch || epoch.closed_at !== null)
        throw conflict("key_state_conflict", keyStateWire(keyState));
      await grantLiveBinding({
        documentId,
        keyState,
        envelope,
        liveBaseMemberships: await membershipWires(documentId, epochVersion),
        liveBaseConfirmations: await confirmationWires(
          documentId,
          epochVersion,
        ),
        liveBaseTransition:
          epochVersion === 1
            ? null
            : await transitionWireRow(documentId, epochVersion),
      });
      if (epoch.share_count >= E2EE_LIMITS.maxActiveEpochShares)
        throw new SyncError("epoch_budget_exhausted");
      await admit([E2EE_RATE_LIMIT_POLICIES.pairingApprovalAccount], {
        account: ownerId,
      });
      // The write boundary keeps its own server time: the limiter above and
      // every preflight read may have taken time.
      const writeClock = writeClockNow();
      const snapshotExpiry =
        row.expires_at + E2EE_STORAGE_LIMITS.pairingReadBackWindowMs;
      let results;
      try {
        results = await db.batch([
          db
            .prepare(approvalAuthorityGuardSql(7))
            .bind(
              documentId,
              sessionBytes,
              ownerId,
              AUTH_STORAGE_LIMITS.recentAuthWindowMs,
              deviceId,
              credentialBytes,
              writeClock.offset,
            ),
          db
            .prepare(
              `INSERT INTO pairing_grant_snapshots (grant_id, pairing_id, document_id, owner_id, base_key_version, base_rotation_id, base_roster_hash, proposed_roster_hash, manifest, manifest_mac, proposed_roster, created_at, expires_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13 WHERE EXISTS (SELECT 1 FROM pairings p WHERE p.pairing_id = ?2 AND p.document_id = ?3 AND p.owner_id = ?4 AND p.state = 'revealed' AND p.round = ?14 AND p.expires_at > ${clockSql(22)} AND p.trusted_device_id = ?15 AND p.new_nonce IS NOT NULL AND p.new_reveal_mac IS NOT NULL AND p.trusted_nonce IS NOT NULL AND p.trusted_reveal_mac IS NOT NULL AND p.attempts = p.round - 1) AND EXISTS (SELECT 1 FROM documents d WHERE d.id = ?3 AND d.owner_id = ?4) AND EXISTS (SELECT 1 FROM document_key_state k WHERE k.document_id = ?3 AND k.active_key_version = ?5 AND k.rotation_id = ?6 AND k.roster_hash = ?7 AND k.write_paused = 0) AND EXISTS (SELECT 1 FROM document_epochs e WHERE e.document_id = ?3 AND e.key_version = ?5 AND e.closed_at IS NULL AND e.share_count < ?17) AND EXISTS (SELECT 1 FROM devices t WHERE t.device_id = ?15 AND t.owner_id = ?4 AND t.state = 'active' AND t.public_key_x = ?18 AND t.public_key_y = ?19) AND EXISTS (SELECT 1 FROM devices n WHERE n.device_id = ?16 AND n.owner_id = ?4 AND n.state = 'pending' AND n.public_key_x = ?20 AND n.public_key_y = ?21)`,
            )
            .bind(
              grantId,
              pairingId,
              documentId,
              ownerId,
              epochVersion,
              envelope.manifest.base_rotation_id,
              identity.baseRosterBytes,
              identity.proposedRosterBytes,
              envelope.manifestBytes,
              manifestMacBytes,
              envelope.proposedRosterBytes,
              writeClock.at,
              snapshotExpiry,
              row.round,
              deviceId,
              row.new_device_id,
              E2EE_LIMITS.maxActiveEpochShares,
              envelope.manifest.trusted_public_key.x,
              envelope.manifest.trusted_public_key.y,
              envelope.manifest.new_public_key.x,
              envelope.manifest.new_public_key.y,
              writeClock.offset,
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
              `UPDATE pairings SET state = 'approved', updated_at = ?4 WHERE pairing_id = ?1 AND document_id = ?2 AND owner_id = ?3 AND state = 'revealed' AND round = ?5 AND expires_at > ${clockSql(6)}`,
            )
            .bind(
              pairingId,
              documentId,
              ownerId,
              writeClock.at,
              row.round,
              writeClock.offset,
            ),
          keyStateGuardStatement(documentId),
        ]);
      } catch {
        const failedAt = currentTime();
        await expireApprovalPairingIfNeeded(
          ownerId,
          documentId,
          pairingId,
          row.round,
          failedAt,
        );
        const lost = await approvalAuthorityError({
          ownerId,
          sessionDigest: sessionBytes,
          credentialDigest: credentialBytes,
          deviceId,
          current: failedAt,
        });
        if (lost) throw lost;
        return diagnoseApprovalFailure({
          ownerId,
          documentId,
          pairingId,
          deviceId,
          expectedRound: row.round,
          sessionDigest: sessionBytes,
          credentialDigest: credentialBytes,
          identity,
        });
      }
      if (results[1].meta.changes !== 1) {
        const failedAt = currentTime();
        await expireApprovalPairingIfNeeded(
          ownerId,
          documentId,
          pairingId,
          row.round,
          failedAt,
        );
        const lost = await approvalAuthorityError({
          ownerId,
          sessionDigest: sessionBytes,
          credentialDigest: credentialBytes,
          deviceId,
          current: failedAt,
        });
        if (lost) throw lost;
        return diagnoseApprovalFailure({
          ownerId,
          documentId,
          pairingId,
          deviceId,
          expectedRound: row.round,
          sessionDigest: sessionBytes,
          credentialDigest: credentialBytes,
          identity,
        });
      }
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
    // retained credential, the live account session, the exact unexpired
    // snapshot, and the base epoch. The submitted manifest must re-encode
    // byte-for-byte to the stored snapshot, and every live record is
    // materialized from it. The batch inserts the enrolled membership first,
    // replaces the confirmation set under the proposed roster hash, inserts the
    // wraps into every retained epoch (including closed ones, without touching
    // their rows or share counts), marks the device active, and consumes the
    // pairing. A failure at any step rolls the whole batch back. The exact retry
    // is a read-back by pairing identifier and grant MAC while the snapshot is
    // unexpired, and consumes nothing again.
    async activateDeviceFromGrant({
      ownerId,
      documentId,
      pairingId,
      expectedRound,
      deviceId,
      credentialDigest,
      sessionDigest,
      grantId,
      grant,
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
      const checkedGrant = requireGrantRecord(grant);
      const presentedMac = requireDigestBytes(checkedGrant.mac, "grant_mac");
      const sessionBytes = requireDigestBytes(sessionDigest, "session_digest");
      const session = await sessionRow(ownerId, sessionBytes);
      assertSession({ ownerId, current, session });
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
        const readBack = await authorizedActivationReadBack({
          ownerId,
          documentId,
          pairingId,
          deviceId,
          expectedRound,
          sessionDigest: sessionBytes,
          credentialDigest: presentedDigest,
          grantId,
          presentedMac,
        });
        if (readBack) return readBack;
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
      if (stored.expires_at <= current)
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
      const envelope = grantEnvelope({
        documentId,
        pairingId,
        round: row.round,
        newDeviceId: deviceId,
        trustedDeviceId: row.trusted_device_id,
        newDeviceRow: device,
        trustedDeviceRow: approver,
        grant: checkedGrant,
      });
      if (
        !sameBytes(stored.manifest, envelope.manifestBytes) ||
        !sameBytes(stored.proposed_roster, envelope.proposedRosterBytes) ||
        !sameBytes(
          stored.proposed_roster_hash,
          requireDigestBytes(
            envelope.manifest.proposed_roster_hash,
            "proposed_roster_hash",
          ),
        )
      )
        throw conflict("key_state_conflict", keyStateWire(keyState));
      await grantLiveBinding({
        documentId,
        keyState,
        envelope,
        liveBaseMemberships: await membershipWires(documentId, epochVersion),
        liveBaseConfirmations: await confirmationWires(
          documentId,
          epochVersion,
        ),
        liveBaseTransition:
          epochVersion === 1
            ? null
            : await transitionWireRow(documentId, epochVersion),
      });
      const baseRosterBytes = new Uint8Array(stored.base_roster_hash);
      const proposedRosterBytes = new Uint8Array(stored.proposed_roster_hash);
      const replacement =
        await sideRecords.confirmationSetReplacementStatements({
          ownerId,
          documentId,
          keyVersion: epochVersion,
          expectedRosterHash: baseRosterBytes,
          rosterHash: proposedRosterBytes,
          confirmations: envelope.confirmations,
        });
      // The confirmation builder awaits a D1 read, so the write boundary keeps
      // its own server time after it.
      const writeClock = writeClockNow();
      const guardBinds = [
        documentId,
        epochVersion,
        stored.base_rotation_id,
        baseRosterBytes,
        row.trusted_device_id,
        ownerId,
        deviceId,
        sessionBytes,
        writeClock.at,
        pairingId,
        stored.grant_id,
        presentedMac,
        writeClock.offset,
      ];
      const statements = [
        db.prepare(activationGuardSql(clockSql)).bind(...guardBinds),
      ];
      // Only the new device's `enrolled` membership is written. The base
      // memberships already exist byte-equal under the same base roster hash,
      // which the batch's leading guard proves.
      for (const record of envelope.memberships.filter(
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
              writeClock.at,
            ),
        );
      }
      statements.push(
        db
          .prepare(
            "UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND (SELECT COUNT(*) FROM device_memberships m WHERE m.document_id = ?1 AND m.key_version = ?2) <> ?3",
          )
          .bind(documentId, epochVersion, envelope.memberships.length),
      );
      statements.push(...replacement.statements);
      for (const wrap of envelope.wraps) {
        statements.push(
          db
            .prepare(
              "INSERT INTO device_key_envelopes (document_id, key_version, device_id, wrap_algorithm, suite, context, sender_device_id, sender_public_key_crv, sender_public_key_x, sender_public_key_y, recipient_device_id, recipient_public_key_crv, recipient_public_key_x, recipient_public_key_y, ephemeral_public_key_crv, ephemeral_public_key_x, ephemeral_public_key_y, hkdf_salt, nonce, wrapped_key, pairing_id, sas_transcript_binding, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23 WHERE EXISTS (SELECT 1 FROM document_key_state k WHERE k.document_id = ?1 AND k.active_key_version = ?24 AND k.roster_hash = ?25) AND EXISTS (SELECT 1 FROM document_epochs e WHERE e.document_id = ?1 AND e.key_version = ?2)",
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
              writeClock.at,
              epochVersion,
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
            `UPDATE devices SET state = 'active', activated_at = ?3 WHERE device_id = ?1 AND owner_id = ?2 AND state = 'pending' AND credential_digest = ?4 AND credential_expires_at > ${clockSql(5)}`,
          )
          .bind(
            deviceId,
            ownerId,
            writeClock.at,
            presentedDigest,
            writeClock.offset,
          ),
        db
          .prepare(
            "UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND changes() = 0",
          )
          .bind(documentId),
        db
          .prepare(
            `UPDATE pairings SET state = 'activated', updated_at = ?4 WHERE pairing_id = ?1 AND document_id = ?2 AND owner_id = ?3 AND state = 'approved' AND round = ?5 AND expires_at > ${clockSql(6)}`,
          )
          .bind(
            pairingId,
            documentId,
            ownerId,
            writeClock.at,
            row.round,
            writeClock.offset,
          ),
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
            envelope.confirmations.length,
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
          sessionDigest: sessionBytes,
          credentialDigest: presentedDigest,
          grantId,
          presentedMac,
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

    // One rotation batch: the ledger fence, the version/rotation and roster
    // compare-and-set, the survivor predicate with every omitted member revoked
    // and every survivor active with its pinned key, the canonical roster
    // digest, one wrap, membership, and confirmation per survivor, the dual-MAC
    // transition, the closed previous epoch, the new epoch row with one share
    // per survivor, both roster hashes, the rotation identifier, and the cleared
    // pause flags. The exact committed retry is the immutable ledger read-back;
    // a regenerated batch loses with `rotation_conflict` and the first winner
    // stays committed.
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
      for (const wrap of wraps) requireKeyEnvelope(wrap);
      for (const record of memberships) requireMembership(record);
      for (const record of confirmations) requireConfirmation(record);
      requireTransition(transition);
      const fingerprint = await requestFingerprint(
        rotationRequestIdentity({
          callerDeviceId: deviceId,
          expectedActiveKeyVersion: expectedVersion,
          expectedRotationId,
          expectedRosterHash: bytesToBase64Url(expectedRosterBytes),
          rotationId: nextRotationId,
          rosterHash: bytesToBase64Url(rosterBytes),
          survivors,
          wraps,
          memberships,
          confirmations,
          transition,
        }),
      );
      // The caller's current authority gates every read-back path.
      const { caller, result: ledgerRetry } = await rotationLedgerReadBack({
        ownerId,
        documentId,
        callerDeviceId: deviceId,
        operationId: nextRotationId,
        fingerprint,
      });
      if (ledgerRetry) return ledgerRetry;
      if (
        caller.keyState.active_key_version !== expectedVersion ||
        caller.keyState.rotation_id !== expectedRotationId
      )
        throw conflict("rotation_conflict", keyStateWire(caller.keyState));
      if (!sameBytes(caller.keyState.roster_hash, expectedRosterBytes))
        throw conflict("roster_mismatch", keyStateWire(caller.keyState));
      const input = await assertRotationSets({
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
        keyState: caller.keyState,
      });
      try {
        await admit([E2EE_RATE_LIMIT_POLICIES.epochRotationDocument], {
          account: documentId,
        });
        await assertRotationSpacing({ documentId, expectedVersion, current });
      } catch (error) {
        // A duplicate can lose the last rotation slot or the spacing window
        // after its own request committed. The durable result wins; otherwise
        // the original limit (with its retry delay) is preserved.
        if (error?.code === "rate_limited") {
          await requireRotationCaller({ ownerId, documentId, deviceId });
          const outcome = limitSnapshotOutcome({
            snapshot: await limitSnapshot({
              ownerId,
              documentId,
              kind: "rotation",
              operationId: nextRotationId,
            }),
            fingerprint,
            expectedVersion,
            expectedRotationId,
            expectedRosterBytes,
          });
          if (outcome) return outcome.result;
        }
        throw error;
      }
      // The write boundary keeps its own server time after the limiter and the
      // spacing read.
      const writeClock = writeClockNow();
      const result = rotationResult({
        keyState: caller.keyState,
        nextVersion,
        nextRotationId,
        rosterBytes,
        shareCount: input.survivors.length,
        wraps,
        memberships,
        confirmations,
        transition,
        current: writeClock.at,
      });
      const built = buildRotationStatements({
        ownerId,
        documentId,
        current: writeClock.at,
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
        keyState: caller.keyState,
        ledgers: [
          {
            kind: "rotation",
            operationId: nextRotationId,
            fingerprint,
            result,
          },
        ],
        fromRosterIds: caller.roster.map((record) => record.device_id),
      });
      try {
        await db.batch(built.statements);
      } catch (error) {
        const { result: retry } = await rotationLedgerReadBack({
          ownerId,
          documentId,
          callerDeviceId: deviceId,
          operationId: nextRotationId,
          fingerprint,
        });
        if (retry) return retry;
        throw await diagnoseRotationFailure({
          documentId,
          expectedVersion,
          expectedRotationId,
          expectedRosterBytes,
          survivors,
          error,
        });
      }
      return {
        status: "committed",
        keyState: result.keyState,
        epoch: result.epoch,
        wraps,
        memberships,
        confirmations,
        transition,
      };
    },

    // Revocation and cutover in one batch. A complete prepared rotation excludes
    // the target and applies the same survivor predicate as a standalone
    // rotation; otherwise the batch commits the revocation with `write_paused`
    // and `pending_cutover` so every new append is rejected until a rotation
    // completes. Either way the target receives no new-epoch wrap. A cutover
    // claims the document-scoped `(document_id, rotation_id)` ledger entry
    // exactly as a standalone rotation would, in addition to its own
    // `revocation_id` result. The last active device needs
    // `acknowledge_unrecoverable`. Read-back is ledger-only: a different
    // operation id that loses a race is a conflict, never a false success.
    async revokeDevice({
      ownerId,
      documentId,
      deviceId,
      callerDeviceId = null,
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
      // Every revocation names its authenticated caller, with or without a
      // cutover. The body identity inside a cutover is accepted for the
      // transaction callers that still pass it, but it must agree with the
      // explicit caller when both are present.
      const cutoverCallerId =
        cutover !== null &&
        cutover !== undefined &&
        cutover.callerDeviceId !== undefined
          ? requireDeviceId(cutover.callerDeviceId)
          : null;
      const actorDeviceId = callerDeviceId ?? cutoverCallerId;
      if (actorDeviceId === null) throw new SyncError("malformed_request");
      requireDeviceId(actorDeviceId);
      if (cutoverCallerId !== null && cutoverCallerId !== actorDeviceId)
        throw new SyncError("malformed_request");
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
      let nextRotationId = null;
      let rosterBytes = null;
      if (cutover !== null && cutover !== undefined) {
        nextRotationId = requireRotationId(cutover.rotationId);
        rosterBytes = requireDigestBytes(cutover.rosterHash, "roster_hash");
        requireRotationShape({
          survivors: cutover.survivors,
          wraps: cutover.wraps,
          memberships: cutover.memberships,
          confirmations: cutover.confirmations,
        });
        requireDeviceId(actorDeviceId);
        for (const wrap of cutover.wraps) requireKeyEnvelope(wrap);
        for (const record of cutover.memberships) requireMembership(record);
        for (const record of cutover.confirmations) requireConfirmation(record);
        requireTransition(cutover.transition);
      }
      const fingerprint = await requestFingerprint({
        kind: "revocation",
        deviceId,
        expectedActiveKeyVersion: expectedVersion,
        expectedRotationId,
        expectedRosterHash: bytesToBase64Url(expectedRosterBytes),
        acknowledgeUnrecoverable: acknowledgeUnrecoverable === true,
        cutover:
          nextRotationId === null
            ? null
            : {
                rotationId: nextRotationId,
                rosterHash: bytesToBase64Url(rosterBytes),
                callerDeviceId: actorDeviceId,
                survivors: [...cutover.survivors].toSorted(),
                wraps: cutover.wraps.map(keyEnvelopeIdentity).toSorted(),
                memberships: cutover.memberships
                  .map(membershipIdentity)
                  .toSorted(),
                confirmations: cutover.confirmations
                  .map(confirmationIdentity)
                  .toSorted(),
                transition: transitionIdentity(cutover.transition),
              },
      });
      const initialKeyState = await keyStateRow(documentId);
      if (!initialKeyState) throw new SyncError("key_not_initialized");
      // The authenticated cutover caller is gated before any ledger read-back;
      // the revocation target below stays a separate identity.
      let keyState = initialKeyState;
      if (nextRotationId !== null) {
        keyState = (
          await requireRotationCaller({
            ownerId,
            documentId,
            deviceId: actorDeviceId,
          })
        ).keyState;
      }
      // Every state-dependent preflight failure resolves the exact authorized
      // identity first: a request whose own batch won the race reads back
      // instead of reporting a conflict or a last-device code.
      const revocationReadBack = () =>
        exactLedgerRetry({
          documentId,
          kind: "revocation",
          operationId: revocationId,
          fingerprint,
          keyState,
        });
      const revocationConflict = async (code) => {
        const exact = await revocationReadBack();
        if (exact) return exact;
        throw conflict(code, keyStateWire(keyState));
      };
      const revocationFailure = async (code) => {
        const exact = await revocationReadBack();
        if (exact) return exact;
        throw new SyncError(code);
      };
      // A different identifier may have revoked the target and dropped the
      // active count to one. Re-read the target before returning a
      // state-dependent code, so the caller sees the documented roster conflict
      // instead of the last-device or write-paused code.
      const revocationStateFailure = async (code) => {
        const targetAfter = await deviceRow(ownerId, deviceId);
        if (targetAfter?.state === "revoked")
          return revocationConflict("roster_mismatch");
        return revocationFailure(code);
      };
      const ledgerRetry = await revocationReadBack();
      if (ledgerRetry) return ledgerRetry;
      // The exact committed retry above wins because it returns the caller's
      // own committed result. Every other paused-only request resolves caller
      // authority before the target is read, so a revoked, pending, or removed
      // caller never learns the target's state from this response.
      if (nextRotationId === null)
        await requireRevocationCaller({
          ownerId,
          documentId,
          deviceId: actorDeviceId,
          expectedVersion,
          keyState,
        });
      if (nextRotationId !== null) {
        // The document-scoped rotation identifier is shared with the standalone
        // rotation path, so one identifier can never name two transitions.
        const rotationClaim = await read(
          `SELECT ${ledgerColumns} FROM e2ee_operation_ledger WHERE document_id = ?1 AND operation_kind = 'rotation' AND operation_id = ?2`,
          documentId,
          nextRotationId,
        );
        if (rotationClaim) return revocationConflict("rotation_conflict");
      }
      const target = await deviceRow(ownerId, deviceId);
      if (!target) throw new SyncError("not_found");
      if (target.state === "revoked")
        return revocationConflict("roster_mismatch");
      if (target.state !== "active") return revocationFailure("device_pending");
      if (
        keyState.active_key_version !== expectedVersion ||
        keyState.rotation_id !== expectedRotationId
      )
        return revocationConflict("rotation_conflict");
      if (!sameBytes(keyState.roster_hash, expectedRosterBytes))
        return revocationConflict("roster_mismatch");
      const roster = await membershipWires(documentId, expectedVersion);
      if (!roster.some((record) => record.device_id === deviceId))
        return revocationConflict("roster_mismatch");
      const active = await readAll(
        "SELECT m.device_id FROM device_memberships m JOIN devices v ON v.device_id = m.device_id WHERE m.document_id = ?1 AND m.key_version = ?2 AND v.state = 'active'",
        documentId,
        expectedVersion,
      );
      if (active.length === 1 && acknowledgeUnrecoverable !== true)
        return revocationStateFailure("last_device_revocation");
      const acknowledge = acknowledgeUnrecoverable === true ? 1 : 0;

      if (nextRotationId === null) {
        if (keyState.write_paused === 1)
          return revocationStateFailure("write_paused");
        const writeClock = writeClockNow();
        const result = {
          status: "revoked",
          device: deviceStateRecord({
            ...target,
            state: "revoked",
            revoked_at: writeClock.at,
            revoked_at_key_version: expectedVersion,
          }),
          keyState: keyStateWire({
            ...keyState,
            write_paused: 1,
            pending_cutover: 1,
            updated_at: writeClock.at,
          }),
          cutover: null,
        };
        try {
          await db.batch([
            ledgerInsertStatement({
              documentId,
              kind: "revocation",
              operationId: revocationId,
              fingerprint,
              result,
              current: writeClock.at,
            }),
            ledgerGuardStatement(documentId),
            ...callerAuthorityStatements({
              ownerId,
              documentId,
              deviceId: actorDeviceId,
              expectedVersion,
            }),
            ...revocationStatements({
              ownerId,
              documentId,
              deviceId,
              expectedVersion,
              acknowledge,
              at: writeClock.at,
            }),
            db
              .prepare(
                "UPDATE document_key_state SET write_paused = 1, pending_cutover = 1, updated_at = ?2 WHERE document_id = ?1 AND active_key_version = ?3 AND rotation_id = ?4 AND roster_hash = ?5 AND write_paused = 0",
              )
              .bind(
                documentId,
                writeClock.at,
                expectedVersion,
                expectedRotationId,
                expectedRosterBytes,
              ),
            // The pause transition is conditional, so prove it applied in this
            // batch. A second paused-only revocation cannot ride an earlier
            // pause and still revoke another device.
            db
              .prepare(
                "UPDATE document_key_state SET updated_at = NULL WHERE document_id = ?1 AND changes() = 0",
              )
              .bind(documentId),
          ]);
        } catch (error) {
          const retry = await exactLedgerRetry({
            documentId,
            kind: "revocation",
            operationId: revocationId,
            fingerprint,
          });
          if (retry) return retry;
          return diagnoseRevocationFailure({
            ownerId,
            documentId,
            deviceId,
            expectedVersion,
            expectedRotationId,
            expectedRosterBytes,
            acknowledge,
            callerDeviceId: actorDeviceId,
            error,
          });
        }
        return result;
      }

      const nextVersion = expectedVersion + 1;
      if (nextVersion > E2EE_LIMITS.maxRetainedEpochs)
        throw new SyncError("epoch_limit_exceeded");
      const input = await assertRotationSets({
        ownerId,
        documentId,
        deviceId: actorDeviceId,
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
        keyState,
        revokingDeviceId: deviceId,
      });
      try {
        await admit([E2EE_RATE_LIMIT_POLICIES.epochRotationDocument], {
          account: documentId,
        });
        await assertRotationSpacing({ documentId, expectedVersion, current });
      } catch (error) {
        // A duplicate cutover can lose the last rotation slot or the spacing
        // window after its own request committed. Resolve the exact authorized
        // result first; otherwise the original limit is preserved.
        if (error?.code === "rate_limited") {
          await requireRotationCaller({
            ownerId,
            documentId,
            deviceId: actorDeviceId,
          });
          const outcome = limitSnapshotOutcome({
            snapshot: await limitSnapshot({
              ownerId,
              documentId,
              deviceId,
              kind: "revocation",
              operationId: revocationId,
            }),
            fingerprint,
            expectedVersion,
            expectedRotationId,
            expectedRosterBytes,
            targetRevoked: true,
          });
          if (outcome) return outcome.result;
        }
        throw error;
      }
      const rotationFingerprint = await requestFingerprint(
        rotationRequestIdentity({
          callerDeviceId: actorDeviceId,
          expectedActiveKeyVersion: expectedVersion,
          expectedRotationId,
          expectedRosterHash: bytesToBase64Url(expectedRosterBytes),
          rotationId: nextRotationId,
          rosterHash: bytesToBase64Url(rosterBytes),
          survivors: cutover.survivors,
          wraps: cutover.wraps,
          memberships: cutover.memberships,
          confirmations: cutover.confirmations,
          transition: cutover.transition,
        }),
      );
      // The fingerprint is the last asynchronous preflight step, so the write
      // boundary samples after it.
      const writeClock = writeClockNow();
      const rotation = rotationResult({
        keyState,
        nextVersion,
        nextRotationId,
        rosterBytes,
        shareCount: input.survivors.length,
        wraps: cutover.wraps,
        memberships: cutover.memberships,
        confirmations: cutover.confirmations,
        transition: cutover.transition,
        current: writeClock.at,
      });
      const result = {
        status: "revoked",
        device: deviceStateRecord({
          ...target,
          state: "revoked",
          revoked_at: writeClock.at,
          revoked_at_key_version: expectedVersion,
        }),
        keyState: rotation.keyState,
        epoch: rotation.epoch,
        cutover: {
          rotationId: nextRotationId,
          wraps: cutover.wraps,
          memberships: cutover.memberships,
          confirmations: cutover.confirmations,
          transition: cutover.transition,
        },
      };
      const built = buildRotationStatements({
        ownerId,
        documentId,
        current: writeClock.at,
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
        keyState,
        ledgers: [
          {
            kind: "rotation",
            operationId: nextRotationId,
            fingerprint: rotationFingerprint,
            result: rotation,
          },
          {
            kind: "revocation",
            operationId: revocationId,
            fingerprint,
            result,
          },
        ],
        leadingStatements: revocationStatements({
          ownerId,
          documentId,
          deviceId,
          expectedVersion,
          acknowledge,
          at: writeClock.at,
        }),
        fromRosterIds: roster.map((record) => record.device_id),
      });
      try {
        await db.batch(built.statements);
      } catch (error) {
        // The cutover caller is gated before the lost-batch read-back, and a
        // different operation identifier that lost to a completed cutover is a
        // target-state conflict rather than a stale-epoch rotation conflict.
        const caller = await requireRotationCaller({
          ownerId,
          documentId,
          deviceId: actorDeviceId,
        });
        const retry = await exactLedgerRetry({
          documentId,
          kind: "revocation",
          operationId: revocationId,
          fingerprint,
          keyState: caller.keyState,
        });
        if (retry) return retry;
        const targetAfter = await deviceRow(ownerId, deviceId);
        if (targetAfter?.state === "revoked")
          throw conflict("roster_mismatch", keyStateWire(caller.keyState));
        throw await diagnoseRotationFailure({
          documentId,
          expectedVersion,
          expectedRotationId,
          expectedRosterBytes,
          survivors: cutover.survivors,
          revokingDeviceId: deviceId,
          acknowledge,
          error,
        });
      }
      return result;
    },
  };
}

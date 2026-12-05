-- Phase 6 E2EE storage. This migration is forward-only: it adds Phase 6 tables
-- and one partial unique index on the existing change log. Existing Phase 5
-- users, documents, changes, credentials, challenges, sessions, and rate-limit
-- rows keep their values and constraints. No Phase 6 row stores a document key,
-- a device private key, a wrap key, an ECDH shared secret, a pairing code, a
-- grant or membership key, or a secret value; byte columns below are public
-- ceremony values, MACs, ciphertext, or opaque bearer digests only.

-- A device is one browser profile bound to one account. Registration creates a
-- pending row; only an authenticated enrollment activates it. The credential,
-- grace predecessor, and bootstrap recovery digests are SHA-256 values of
-- opaque bearer secrets. The recovery public key is a P-256 ECDSA key used for
-- authentication plumbing. No private key or raw secret is stored here.
CREATE TABLE devices (
  device_id TEXT PRIMARY KEY NOT NULL
    CONSTRAINT device_identifier_shape CHECK (
      length(device_id) = 43
      AND device_id NOT GLOB '*[^A-Za-z0-9_-]*'
    ),
  owner_id TEXT NOT NULL REFERENCES users(id),
  key_algorithm TEXT NOT NULL
    CONSTRAINT device_key_algorithm CHECK (key_algorithm = 'ECDH-P-256'),
  public_key_crv TEXT NOT NULL
    CONSTRAINT device_public_key_curve CHECK (public_key_crv = 'P-256'),
  public_key_x TEXT NOT NULL
    CONSTRAINT device_public_key_x_shape CHECK (
      length(public_key_x) = 43
      AND public_key_x NOT GLOB '*[^A-Za-z0-9_-]*'
    ),
  public_key_y TEXT NOT NULL
    CONSTRAINT device_public_key_y_shape CHECK (
      length(public_key_y) = 43
      AND public_key_y NOT GLOB '*[^A-Za-z0-9_-]*'
    ),
  recovery_public_key_crv TEXT NOT NULL
    CONSTRAINT device_recovery_key_curve CHECK (
      recovery_public_key_crv = 'P-256'
    ),
  recovery_public_key_x TEXT NOT NULL
    CONSTRAINT device_recovery_key_x_shape CHECK (
      length(recovery_public_key_x) = 43
      AND recovery_public_key_x NOT GLOB '*[^A-Za-z0-9_-]*'
    ),
  recovery_public_key_y TEXT NOT NULL
    CONSTRAINT device_recovery_key_y_shape CHECK (
      length(recovery_public_key_y) = 43
      AND recovery_public_key_y NOT GLOB '*[^A-Za-z0-9_-]*'
    ),
  state TEXT NOT NULL
    CONSTRAINT device_state CHECK (state IN ('pending', 'active', 'revoked')),
  -- SHA-256 of the current device credential. Retained for the row lifetime,
  -- including after revocation, so the allowed read routes keep working.
  credential_digest BLOB NOT NULL
    CONSTRAINT device_credential_digest_shape CHECK (
      typeof(credential_digest) = 'blob' AND length(credential_digest) = 32
    ),
  credential_expires_at INTEGER NOT NULL
    CONSTRAINT device_credential_expiry_range CHECK (
      typeof(credential_expires_at) = 'integer'
      AND credential_expires_at BETWEEN 0 AND 9007199254740991
      AND credential_expires_at >= created_at
    ),
  -- Ten-minute grace predecessor from a committed renewal or recovery. The
  -- digest and its expiry are always set and cleared together.
  grace_credential_digest BLOB
    CONSTRAINT device_grace_digest_shape CHECK (
      grace_credential_digest IS NULL
      OR (
        typeof(grace_credential_digest) = 'blob'
        AND length(grace_credential_digest) = 32
      )
    ),
  grace_expires_at INTEGER
    CONSTRAINT device_grace_expiry_range CHECK (
      grace_expires_at IS NULL
      OR (
        typeof(grace_expires_at) = 'integer'
        AND grace_expires_at BETWEEN 0 AND 9007199254740991
      )
    ),
  -- Browser-generated bootstrap recovery secret digest for the pending row. It
  -- is retained until registration completes or the pending row is permanently
  -- abandoned, and never cleared by a pairing round reset.
  registration_recovery_digest BLOB
    CONSTRAINT device_registration_recovery_shape CHECK (
      registration_recovery_digest IS NULL
      OR (
        typeof(registration_recovery_digest) = 'blob'
        AND length(registration_recovery_digest) = 32
      )
    ),
  credential_revision INTEGER NOT NULL DEFAULT 0
    CONSTRAINT device_credential_revision_range CHECK (
      typeof(credential_revision) = 'integer'
      AND credential_revision BETWEEN 0 AND 9007199254740991
    ),
  recovery_key_revision INTEGER NOT NULL DEFAULT 0
    CONSTRAINT device_recovery_key_revision_range CHECK (
      typeof(recovery_key_revision) = 'integer'
      AND recovery_key_revision BETWEEN 0 AND 9007199254740991
    ),
  -- Identity of the committed renewal/recovery operation that installed the
  -- current credential_revision. The row survives operation-row cleanup so a
  -- different operation ID can never be recorded for the same installation.
  last_credential_operation_id TEXT,
  last_credential_operation_purpose TEXT,
  last_credential_operation_expires_at INTEGER,
  created_at INTEGER NOT NULL
    CONSTRAINT device_created_at_range CHECK (
      typeof(created_at) = 'integer'
      AND created_at BETWEEN 0 AND 9007199254740991
    ),
  activated_at INTEGER
    CONSTRAINT device_activated_at_range CHECK (
      activated_at IS NULL
      OR (
        typeof(activated_at) = 'integer'
        AND activated_at BETWEEN 0 AND 9007199254740991
        AND activated_at >= created_at
      )
    ),
  revoked_at INTEGER
    CONSTRAINT device_revoked_at_range CHECK (
      revoked_at IS NULL
      OR (
        typeof(revoked_at) = 'integer'
        AND revoked_at BETWEEN 0 AND 9007199254740991
        AND revoked_at >= COALESCE(activated_at, created_at)
      )
    ),
  -- Epoch current at revocation. It is set exactly for a revoked row.
  revoked_at_key_version INTEGER
    CONSTRAINT device_revoked_key_version_range CHECK (
      revoked_at_key_version IS NULL
      OR (
        typeof(revoked_at_key_version) = 'integer'
        AND revoked_at_key_version BETWEEN 1 AND 9007199254740991
      )
    ),
  CONSTRAINT device_grace_pair CHECK (
    (grace_credential_digest IS NULL) = (grace_expires_at IS NULL)
  ),
  CONSTRAINT device_last_credential_operation CHECK (
    (
      last_credential_operation_id IS NULL
      AND last_credential_operation_purpose IS NULL
      AND last_credential_operation_expires_at IS NULL
    )
    OR (
      last_credential_operation_id IS NOT NULL
      AND last_credential_operation_purpose IS NOT NULL
      AND length(last_credential_operation_id) = 22
      AND last_credential_operation_id NOT GLOB '*[^A-Za-z0-9_-]*'
      AND last_credential_operation_purpose IN ('renewal', 'recovery')
      AND typeof(last_credential_operation_expires_at) = 'integer'
      AND last_credential_operation_expires_at BETWEEN 0 AND 9007199254740991
      AND last_credential_operation_expires_at >= created_at
    )
  ),
  CONSTRAINT device_state_timestamps CHECK (
    (
      state = 'pending'
      AND activated_at IS NULL
      AND revoked_at IS NULL
      AND revoked_at_key_version IS NULL
    )
    OR (
      state = 'active'
      AND activated_at IS NOT NULL
      AND revoked_at IS NULL
      AND revoked_at_key_version IS NULL
    )
    OR (
      state = 'revoked'
      AND revoked_at IS NOT NULL
      AND revoked_at_key_version IS NOT NULL
    )
  )
);

CREATE INDEX devices_owner_state ON devices(owner_id, state);
CREATE INDEX devices_credential_expiry ON devices(credential_expires_at);

-- Pending renewal or recovery credential candidate. One row per (device, kind),
-- so a second options call replaces the pending candidate and invalidates the
-- older operation id. Every candidate binds the account session and both device
-- revisions, and expires 600 seconds after issue.
CREATE TABLE device_credential_candidates (
  device_id TEXT NOT NULL REFERENCES devices(device_id) ON DELETE CASCADE,
  purpose TEXT NOT NULL
    CONSTRAINT credential_candidate_purpose CHECK (
      purpose IN ('renewal', 'recovery')
    ),
  operation_id TEXT NOT NULL
    CONSTRAINT credential_candidate_operation_shape CHECK (
      length(operation_id) = 22
      AND operation_id NOT GLOB '*[^A-Za-z0-9_-]*'
    ),
  credential_digest BLOB NOT NULL
    CONSTRAINT credential_candidate_digest_shape CHECK (
      typeof(credential_digest) = 'blob' AND length(credential_digest) = 32
    ),
  session_digest BLOB NOT NULL
    CONSTRAINT credential_candidate_session_shape CHECK (
      typeof(session_digest) = 'blob' AND length(session_digest) = 32
    ),
  credential_revision INTEGER NOT NULL
    CONSTRAINT credential_candidate_revision_range CHECK (
      typeof(credential_revision) = 'integer'
      AND credential_revision BETWEEN 0 AND 9007199254740991
    ),
  recovery_key_revision INTEGER NOT NULL
    CONSTRAINT credential_candidate_key_revision_range CHECK (
      typeof(recovery_key_revision) = 'integer'
      AND recovery_key_revision BETWEEN 0 AND 9007199254740991
    ),
  created_at INTEGER NOT NULL
    CONSTRAINT credential_candidate_created_range CHECK (
      typeof(created_at) = 'integer'
      AND created_at BETWEEN 0 AND 9007199254740991
    ),
  expires_at INTEGER NOT NULL
    CONSTRAINT credential_candidate_expiry_range CHECK (
      typeof(expires_at) = 'integer'
      AND expires_at BETWEEN 0 AND 9007199254740991
    ),
  CONSTRAINT credential_candidate_lifetime CHECK (expires_at = created_at + 600000),
  PRIMARY KEY (device_id, purpose)
);

CREATE INDEX device_credential_candidates_expiry
  ON device_credential_candidates(expires_at);

-- One live recovery challenge per device, replaced by a new options call. The
-- challenge value is public protocol material; only its one-time use and
-- revision binding are security relevant. A failed, expired, or replayed
-- challenge is consumed or removed, never reused.
CREATE TABLE device_recovery_challenges (
  challenge_id TEXT PRIMARY KEY NOT NULL
    CONSTRAINT recovery_challenge_identifier_shape CHECK (
      length(challenge_id) = 22
      AND challenge_id NOT GLOB '*[^A-Za-z0-9_-]*'
    ),
  device_id TEXT NOT NULL REFERENCES devices(device_id) ON DELETE CASCADE,
  purpose TEXT NOT NULL
    CONSTRAINT recovery_challenge_purpose CHECK (purpose = 'recovery'),
  challenge BLOB NOT NULL
    CONSTRAINT recovery_challenge_value_shape CHECK (
      typeof(challenge) = 'blob' AND length(challenge) = 32
    ),
  session_digest BLOB NOT NULL
    CONSTRAINT recovery_challenge_session_shape CHECK (
      typeof(session_digest) = 'blob' AND length(session_digest) = 32
    ),
  credential_revision INTEGER NOT NULL
    CONSTRAINT recovery_challenge_revision_range CHECK (
      typeof(credential_revision) = 'integer'
      AND credential_revision BETWEEN 0 AND 9007199254740991
    ),
  recovery_key_revision INTEGER NOT NULL
    CONSTRAINT recovery_challenge_key_revision_range CHECK (
      typeof(recovery_key_revision) = 'integer'
      AND recovery_key_revision BETWEEN 0 AND 9007199254740991
    ),
  created_at INTEGER NOT NULL
    CONSTRAINT recovery_challenge_created_range CHECK (
      typeof(created_at) = 'integer'
      AND created_at BETWEEN 0 AND 9007199254740991
    ),
  expires_at INTEGER NOT NULL
    CONSTRAINT recovery_challenge_expiry_range CHECK (
      typeof(expires_at) = 'integer'
      AND expires_at BETWEEN 0 AND 9007199254740991
    ),
  consumed_at INTEGER
    CONSTRAINT recovery_challenge_consumed_range CHECK (
      consumed_at IS NULL
      OR (
        typeof(consumed_at) = 'integer'
        AND consumed_at BETWEEN created_at AND expires_at - 1
      )
    ),
  CONSTRAINT recovery_challenge_lifetime CHECK (expires_at = created_at + 300000)
);

CREATE UNIQUE INDEX device_recovery_challenges_live
  ON device_recovery_challenges(device_id)
  WHERE consumed_at IS NULL;
CREATE INDEX device_recovery_challenges_expiry
  ON device_recovery_challenges(expires_at);

-- Exact-retry ledger for recovery-key replacement. An operation id is bound to
-- the device and the replacement public key so a retry with the same operation
-- id and key is idempotent while a conflicting reuse is rejected.
CREATE TABLE device_recovery_key_operations (
  operation_id TEXT PRIMARY KEY NOT NULL
    CONSTRAINT recovery_key_operation_identifier_shape CHECK (
      length(operation_id) = 22
      AND operation_id NOT GLOB '*[^A-Za-z0-9_-]*'
    ),
  device_id TEXT NOT NULL REFERENCES devices(device_id) ON DELETE CASCADE,
  recovery_public_key_crv TEXT NOT NULL
    CONSTRAINT recovery_key_operation_curve CHECK (
      recovery_public_key_crv = 'P-256'
    ),
  recovery_public_key_x TEXT NOT NULL
    CONSTRAINT recovery_key_operation_x_shape CHECK (
      length(recovery_public_key_x) = 43
      AND recovery_public_key_x NOT GLOB '*[^A-Za-z0-9_-]*'
    ),
  recovery_public_key_y TEXT NOT NULL
    CONSTRAINT recovery_key_operation_y_shape CHECK (
      length(recovery_public_key_y) = 43
      AND recovery_public_key_y NOT GLOB '*[^A-Za-z0-9_-]*'
    ),
  credential_revision INTEGER NOT NULL
    CONSTRAINT recovery_key_operation_revision_range CHECK (
      typeof(credential_revision) = 'integer'
      AND credential_revision BETWEEN 0 AND 9007199254740991
    ),
  created_at INTEGER NOT NULL
    CONSTRAINT recovery_key_operation_created_range CHECK (
      typeof(created_at) = 'integer'
      AND created_at BETWEEN 0 AND 9007199254740991
    )
);

CREATE INDEX device_recovery_key_operations_device
  ON device_recovery_key_operations(device_id, created_at);

-- One mutable key-state row per document. The active epoch is at least 1. The
-- plaintext cutoff is a safe integer at least 0 and is immutable after the
-- epoch-1 CAS. SQLite cannot enforce a cross-table CHECK for
-- plaintext_cutoff_seq <= documents.last_seq, so the epoch-1 CAS verifies
-- cutoff = documents.last_seq and the trigger below freezes both sealed-prefix
-- values afterwards. write_paused and pending_cutover are written and cleared
-- together because Phase 6 has exactly one pause cause.
CREATE TABLE document_key_state (
  document_id TEXT PRIMARY KEY NOT NULL REFERENCES documents(id),
  active_key_version INTEGER NOT NULL
    CONSTRAINT key_state_active_version_range CHECK (
      typeof(active_key_version) = 'integer'
      AND active_key_version BETWEEN 1 AND 9007199254740991
    ),
  roster_hash BLOB NOT NULL
    CONSTRAINT key_state_roster_hash_shape CHECK (
      typeof(roster_hash) = 'blob' AND length(roster_hash) = 32
    ),
  -- Monotonic roster-generation marker. A roster CAS increments it, so a
  -- transaction can prove its own write happened even when the proposed hash
  -- equals the current value.
  roster_revision INTEGER NOT NULL DEFAULT 0
    CONSTRAINT key_state_roster_revision_range CHECK (
      typeof(roster_revision) = 'integer'
      AND roster_revision BETWEEN 0 AND 9007199254740991
    ),
  plaintext_cutoff_seq INTEGER NOT NULL
    CONSTRAINT key_state_cutoff_range CHECK (
      typeof(plaintext_cutoff_seq) = 'integer'
      AND plaintext_cutoff_seq BETWEEN 0 AND 9007199254740991
    ),
  plaintext_prefix_digest BLOB NOT NULL
    CONSTRAINT key_state_prefix_digest_shape CHECK (
      typeof(plaintext_prefix_digest) = 'blob'
      AND length(plaintext_prefix_digest) = 32
    ),
  write_paused INTEGER NOT NULL
    CONSTRAINT key_state_write_paused_flag CHECK (write_paused IN (0, 1)),
  pending_cutover INTEGER NOT NULL
    CONSTRAINT key_state_pending_cutover_flag CHECK (pending_cutover IN (0, 1)),
  rotation_id TEXT NOT NULL
    CONSTRAINT key_state_rotation_id_shape CHECK (
      (
        active_key_version = 1
        AND rotation_id = ''
      )
      OR (
        active_key_version > 1
        AND length(rotation_id) = 22
        AND rotation_id NOT GLOB '*[^A-Za-z0-9_-]*'
      )
    ),
  updated_at INTEGER NOT NULL
    CONSTRAINT key_state_updated_at_range CHECK (
      typeof(updated_at) = 'integer'
      AND updated_at BETWEEN 0 AND 9007199254740991
    ),
  CONSTRAINT key_state_pause_pair CHECK (write_paused = pending_cutover)
);

-- The sealed prefix is fixed at epoch-1 initialization and never rewritten.
-- Later epochs inherit the same cutoff, digest, and roster-hash semantics.
CREATE TRIGGER document_key_state_sealed_prefix_immutable
BEFORE UPDATE OF plaintext_cutoff_seq, plaintext_prefix_digest ON document_key_state
WHEN NEW.plaintext_cutoff_seq <> OLD.plaintext_cutoff_seq
  OR NEW.plaintext_prefix_digest <> OLD.plaintext_prefix_digest
BEGIN
  SELECT RAISE(ABORT, 'sealed_prefix_immutable');
END;

-- One row per (document, epoch). Exactly one epoch is open at a time; the
-- partial unique index enforces that every other epoch is closed. change_count
-- is the accepted AES-change count and is capped at the active-epoch aggregate
-- bound of 2^30. share_count counts durable active-epoch nonce shares and is
-- fixed when the epoch closes.
CREATE TABLE document_epochs (
  document_id TEXT NOT NULL REFERENCES documents(id),
  key_version INTEGER NOT NULL
    CONSTRAINT epoch_key_version_range CHECK (
      typeof(key_version) = 'integer'
      AND key_version BETWEEN 1 AND 9007199254740991
    ),
  created_at INTEGER NOT NULL
    CONSTRAINT epoch_created_at_range CHECK (
      typeof(created_at) = 'integer'
      AND created_at BETWEEN 0 AND 9007199254740991
    ),
  closed_at INTEGER
    CONSTRAINT epoch_closed_at_range CHECK (
      closed_at IS NULL
      OR (
        typeof(closed_at) = 'integer'
        AND closed_at BETWEEN 0 AND 9007199254740991
        AND closed_at >= created_at
      )
    ),
  change_count INTEGER NOT NULL DEFAULT 0
    CONSTRAINT epoch_change_count_budget CHECK (
      typeof(change_count) = 'integer'
      AND change_count BETWEEN 0 AND 1073741824
    ),
  roster_hash BLOB NOT NULL
    CONSTRAINT epoch_roster_hash_shape CHECK (
      typeof(roster_hash) = 'blob' AND length(roster_hash) = 32
    ),
  share_count INTEGER NOT NULL DEFAULT 0
    CONSTRAINT epoch_share_count_range CHECK (
      typeof(share_count) = 'integer'
      AND share_count BETWEEN 0 AND 64
    ),
  PRIMARY KEY (document_id, key_version)
);

CREATE UNIQUE INDEX document_epochs_one_open
  ON document_epochs(document_id)
  WHERE closed_at IS NULL;

-- A closed epoch is immutable history. Rotation writes closed_at and the final
-- roster hash in the closing update while the row is still open; after that no
-- later enrollment, rotation, or cleanup may rewrite the row.
CREATE TRIGGER document_epochs_closed_immutable
BEFORE UPDATE ON document_epochs
WHEN OLD.closed_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'epoch_closed_immutable');
END;

-- Active-epoch shares are durable. A share is reserved before a usable wrap is
-- readable and is never reclaimed, so an open epoch's share_count may only grow.
-- The closed-epoch trigger above rejects every later change, including a change
-- to the fixed final count.
CREATE TRIGGER document_epochs_share_count_monotonic
BEFORE UPDATE OF share_count ON document_epochs
WHEN OLD.closed_at IS NULL AND NEW.share_count < OLD.share_count
BEGIN
  SELECT RAISE(ABORT, 'share_count_decreased');
END;

-- One AES-256-GCM key envelope per (document, epoch, device). The stored fields
-- are the complete canonical wrap context: the wrap AAD is rebuilt from them.
-- A foreign or missing device fails the device foreign key; the same envelope
-- cannot occupy a slot twice. A device must belong to the document owner, which
-- the repository checks because SQLite cannot compare owners across tables
-- without duplicating the owner column.
CREATE TABLE device_key_envelopes (
  document_id TEXT NOT NULL REFERENCES documents(id),
  key_version INTEGER NOT NULL,
  device_id TEXT NOT NULL REFERENCES devices(device_id),
  wrap_algorithm TEXT NOT NULL
    CONSTRAINT key_envelope_algorithm CHECK (wrap_algorithm = 'AES-256-GCM'),
  suite TEXT NOT NULL
    CONSTRAINT key_envelope_suite CHECK (
      suite = 'P-256/HKDF-SHA-256/AES-256-GCM'
    ),
  context TEXT NOT NULL
    CONSTRAINT key_envelope_context CHECK (
      context IN ('self', 'enrollment', 'rotation')
    ),
  sender_device_id TEXT NOT NULL REFERENCES devices(device_id),
  sender_public_key_crv TEXT NOT NULL
    CONSTRAINT key_envelope_sender_curve CHECK (
      sender_public_key_crv = 'P-256'
    ),
  sender_public_key_x TEXT NOT NULL
    CONSTRAINT key_envelope_sender_x_shape CHECK (
      length(sender_public_key_x) = 43
      AND sender_public_key_x NOT GLOB '*[^A-Za-z0-9_-]*'
    ),
  sender_public_key_y TEXT NOT NULL
    CONSTRAINT key_envelope_sender_y_shape CHECK (
      length(sender_public_key_y) = 43
      AND sender_public_key_y NOT GLOB '*[^A-Za-z0-9_-]*'
    ),
  recipient_device_id TEXT NOT NULL
    CONSTRAINT key_envelope_recipient CHECK (recipient_device_id = device_id),
  recipient_public_key_crv TEXT NOT NULL
    CONSTRAINT key_envelope_recipient_curve CHECK (
      recipient_public_key_crv = 'P-256'
    ),
  recipient_public_key_x TEXT NOT NULL
    CONSTRAINT key_envelope_recipient_x_shape CHECK (
      length(recipient_public_key_x) = 43
      AND recipient_public_key_x NOT GLOB '*[^A-Za-z0-9_-]*'
    ),
  recipient_public_key_y TEXT NOT NULL
    CONSTRAINT key_envelope_recipient_y_shape CHECK (
      length(recipient_public_key_y) = 43
      AND recipient_public_key_y NOT GLOB '*[^A-Za-z0-9_-]*'
    ),
  ephemeral_public_key_crv TEXT NOT NULL
    CONSTRAINT key_envelope_ephemeral_curve CHECK (
      ephemeral_public_key_crv = 'P-256'
    ),
  ephemeral_public_key_x TEXT NOT NULL
    CONSTRAINT key_envelope_ephemeral_x_shape CHECK (
      length(ephemeral_public_key_x) = 43
      AND ephemeral_public_key_x NOT GLOB '*[^A-Za-z0-9_-]*'
    ),
  ephemeral_public_key_y TEXT NOT NULL
    CONSTRAINT key_envelope_ephemeral_y_shape CHECK (
      length(ephemeral_public_key_y) = 43
      AND ephemeral_public_key_y NOT GLOB '*[^A-Za-z0-9_-]*'
    ),
  hkdf_salt BLOB NOT NULL
    CONSTRAINT key_envelope_salt_shape CHECK (
      typeof(hkdf_salt) = 'blob' AND length(hkdf_salt) = 32
    ),
  nonce BLOB NOT NULL
    CONSTRAINT key_envelope_nonce_shape CHECK (
      typeof(nonce) = 'blob' AND length(nonce) = 12
    ),
  wrapped_key BLOB NOT NULL
    CONSTRAINT key_envelope_wrapped_key_shape CHECK (
      typeof(wrapped_key) = 'blob' AND length(wrapped_key) = 48
    ),
  -- Empty at epoch 1 and otherwise the pairing that authorized an enrollment
  -- wrap. The pairing row may be cleaned up long before the wrap is deleted, so
  -- there is deliberately no foreign key to pairings.
  pairing_id TEXT NOT NULL
    CONSTRAINT key_envelope_pairing_shape CHECK (
      (pairing_id = '')
      OR (
        length(pairing_id) = 22
        AND pairing_id NOT GLOB '*[^A-Za-z0-9_-]*'
      )
    ),
  sas_transcript_binding BLOB
    CONSTRAINT key_envelope_sas_binding_shape CHECK (
      sas_transcript_binding IS NULL
      OR (
        typeof(sas_transcript_binding) = 'blob'
        AND length(sas_transcript_binding) = 32
      )
    ),
  created_at INTEGER NOT NULL
    CONSTRAINT key_envelope_created_at_range CHECK (
      typeof(created_at) = 'integer'
      AND created_at BETWEEN 0 AND 9007199254740991
    ),
  PRIMARY KEY (document_id, key_version, device_id),
  CONSTRAINT key_envelope_context_binding CHECK (
    (
      context = 'self'
      AND sender_device_id = device_id
      AND sender_public_key_x = recipient_public_key_x
      AND sender_public_key_y = recipient_public_key_y
      AND pairing_id = ''
      AND sas_transcript_binding IS NULL
    )
    OR (
      context = 'enrollment'
      AND sender_device_id <> device_id
      AND (
        sender_public_key_x <> recipient_public_key_x
        OR sender_public_key_y <> recipient_public_key_y
      )
      AND length(pairing_id) = 22
      AND sas_transcript_binding IS NOT NULL
    )
    OR (
      context = 'rotation'
      AND pairing_id = ''
      AND sas_transcript_binding IS NULL
      AND (
        sender_device_id <> device_id
        OR (
          sender_public_key_x = recipient_public_key_x
          AND sender_public_key_y = recipient_public_key_y
        )
      )
    )
  ),
  FOREIGN KEY (document_id, key_version)
    REFERENCES document_epochs(document_id, key_version)
);

CREATE INDEX device_key_envelopes_epoch
  ON device_key_envelopes(document_id, key_version);

-- Authenticated side records. They have no Automerge sequence and no change_id,
-- and the change-log path never returns them. Their MACs are verified only by
-- clients; the Worker relays canonical fields and checks structure.
CREATE TABLE device_memberships (
  document_id TEXT NOT NULL,
  key_version INTEGER NOT NULL,
  device_id TEXT NOT NULL REFERENCES devices(device_id),
  public_key_crv TEXT NOT NULL
    CONSTRAINT membership_public_key_curve CHECK (public_key_crv = 'P-256'),
  public_key_x TEXT NOT NULL
    CONSTRAINT membership_public_key_x_shape CHECK (
      length(public_key_x) = 43
      AND public_key_x NOT GLOB '*[^A-Za-z0-9_-]*'
    ),
  public_key_y TEXT NOT NULL
    CONSTRAINT membership_public_key_y_shape CHECK (
      length(public_key_y) = 43
      AND public_key_y NOT GLOB '*[^A-Za-z0-9_-]*'
    ),
  role TEXT NOT NULL
    CONSTRAINT membership_role CHECK (role IN ('self', 'enrolled', 'rotation')),
  approver_device_id TEXT NOT NULL
    CONSTRAINT membership_approver_shape CHECK (
      (role = 'self' AND approver_device_id = '')
      OR (
        role IN ('enrolled', 'rotation')
        AND length(approver_device_id) = 43
        AND approver_device_id NOT GLOB '*[^A-Za-z0-9_-]*'
      )
    ),
  pairing_id TEXT NOT NULL
    CONSTRAINT membership_pairing_shape CHECK (
      (role IN ('self', 'rotation') AND pairing_id = '')
      OR (
        role = 'enrolled'
        AND length(pairing_id) = 22
        AND pairing_id NOT GLOB '*[^A-Za-z0-9_-]*'
      )
    ),
  mac BLOB NOT NULL
    CONSTRAINT membership_mac_shape CHECK (
      typeof(mac) = 'blob' AND length(mac) = 32
    ),
  created_at INTEGER NOT NULL
    CONSTRAINT membership_created_at_range CHECK (
      typeof(created_at) = 'integer'
      AND created_at BETWEEN 0 AND 9007199254740991
    ),
  PRIMARY KEY (document_id, key_version, device_id),
  CONSTRAINT membership_enrolled_approver CHECK (
    role <> 'enrolled' OR approver_device_id <> device_id
  ),
  FOREIGN KEY (document_id, key_version)
    REFERENCES document_epochs(document_id, key_version)
);

CREATE TABLE key_confirmations (
  document_id TEXT NOT NULL,
  key_version INTEGER NOT NULL,
  device_id TEXT NOT NULL REFERENCES devices(device_id),
  public_key_crv TEXT NOT NULL
    CONSTRAINT confirmation_public_key_curve CHECK (public_key_crv = 'P-256'),
  public_key_x TEXT NOT NULL
    CONSTRAINT confirmation_public_key_x_shape CHECK (
      length(public_key_x) = 43
      AND public_key_x NOT GLOB '*[^A-Za-z0-9_-]*'
    ),
  public_key_y TEXT NOT NULL
    CONSTRAINT confirmation_public_key_y_shape CHECK (
      length(public_key_y) = 43
      AND public_key_y NOT GLOB '*[^A-Za-z0-9_-]*'
    ),
  context TEXT NOT NULL
    CONSTRAINT confirmation_context CHECK (
      context IN ('self', 'enrollment', 'rotation')
    ),
  roster_hash BLOB NOT NULL
    CONSTRAINT confirmation_roster_hash_shape CHECK (
      typeof(roster_hash) = 'blob' AND length(roster_hash) = 32
    ),
  plaintext_cutoff_seq INTEGER NOT NULL
    CONSTRAINT confirmation_cutoff_range CHECK (
      typeof(plaintext_cutoff_seq) = 'integer'
      AND plaintext_cutoff_seq BETWEEN 0 AND 9007199254740991
    ),
  plaintext_prefix_digest BLOB NOT NULL
    CONSTRAINT confirmation_prefix_digest_shape CHECK (
      typeof(plaintext_prefix_digest) = 'blob'
      AND length(plaintext_prefix_digest) = 32
    ),
  mac BLOB NOT NULL
    CONSTRAINT confirmation_mac_shape CHECK (
      typeof(mac) = 'blob' AND length(mac) = 32
    ),
  created_at INTEGER NOT NULL
    CONSTRAINT confirmation_created_at_range CHECK (
      typeof(created_at) = 'integer'
      AND created_at BETWEEN 0 AND 9007199254740991
    ),
  PRIMARY KEY (document_id, key_version, device_id),
  FOREIGN KEY (document_id, key_version)
    REFERENCES document_epochs(document_id, key_version)
);

CREATE TABLE epoch_transitions (
  document_id TEXT NOT NULL,
  from_key_version INTEGER NOT NULL
    CONSTRAINT transition_from_version_range CHECK (
      typeof(from_key_version) = 'integer' AND from_key_version >= 1
    ),
  to_key_version INTEGER NOT NULL
    CONSTRAINT transition_to_version_range CHECK (
      typeof(to_key_version) = 'integer' AND to_key_version >= 2
    ),
  rotation_id TEXT NOT NULL
    CONSTRAINT transition_rotation_id_shape CHECK (
      length(rotation_id) = 22
      AND rotation_id NOT GLOB '*[^A-Za-z0-9_-]*'
    ),
  roster_hash_from BLOB NOT NULL
    CONSTRAINT transition_roster_hash_from_shape CHECK (
      typeof(roster_hash_from) = 'blob' AND length(roster_hash_from) = 32
    ),
  roster_hash_to BLOB NOT NULL
    CONSTRAINT transition_roster_hash_to_shape CHECK (
      typeof(roster_hash_to) = 'blob' AND length(roster_hash_to) = 32
    ),
  successor_key_commitment BLOB NOT NULL
    CONSTRAINT transition_successor_commitment_shape CHECK (
      typeof(successor_key_commitment) = 'blob'
      AND length(successor_key_commitment) = 32
    ),
  mac_from BLOB NOT NULL
    CONSTRAINT transition_mac_from_shape CHECK (
      typeof(mac_from) = 'blob' AND length(mac_from) = 32
    ),
  mac_to BLOB NOT NULL
    CONSTRAINT transition_mac_to_shape CHECK (
      typeof(mac_to) = 'blob' AND length(mac_to) = 32
    ),
  created_at INTEGER NOT NULL
    CONSTRAINT transition_created_at_range CHECK (
      typeof(created_at) = 'integer'
      AND created_at BETWEEN 0 AND 9007199254740991
    ),
  PRIMARY KEY (document_id, to_key_version),
  CONSTRAINT transition_version_step CHECK (
    to_key_version = from_key_version + 1
  ),
  CONSTRAINT transition_from_unique UNIQUE (document_id, from_key_version),
  FOREIGN KEY (document_id, from_key_version)
    REFERENCES document_epochs(document_id, key_version),
  FOREIGN KEY (document_id, to_key_version)
    REFERENCES document_epochs(document_id, key_version)
);

-- One one-time pairing ceremony per row. The identifier is server-issued. At
-- most one live row exists per (document, new device); terminal rows remain for
-- read-back until cleanup. Rounds and human attempts are both bounded at 3.
CREATE TABLE pairings (
  pairing_id TEXT PRIMARY KEY NOT NULL
    CONSTRAINT pairing_identifier_shape CHECK (
      length(pairing_id) = 22
      AND pairing_id NOT GLOB '*[^A-Za-z0-9_-]*'
    ),
  document_id TEXT NOT NULL REFERENCES documents(id),
  owner_id TEXT NOT NULL REFERENCES users(id),
  new_device_id TEXT NOT NULL REFERENCES devices(device_id),
  trusted_device_id TEXT REFERENCES devices(device_id),
  state TEXT NOT NULL
    CONSTRAINT pairing_state CHECK (
      state IN (
        'reserved',
        'new_committed',
        'trusted_committed',
        'revealed',
        'approved',
        'activated',
        'expired',
        'canceled',
        'failed',
        'rejected',
        'failed_attempts'
      )
    ),
  round INTEGER NOT NULL DEFAULT 1
    CONSTRAINT pairing_round_range CHECK (
      typeof(round) = 'integer' AND round BETWEEN 1 AND 3
    ),
  attempts INTEGER NOT NULL DEFAULT 0
    CONSTRAINT pairing_attempts_range CHECK (
      typeof(attempts) = 'integer' AND attempts BETWEEN 0 AND 3
    ),
  new_commitment BLOB
    CONSTRAINT pairing_new_commitment_shape CHECK (
      new_commitment IS NULL
      OR (typeof(new_commitment) = 'blob' AND length(new_commitment) = 32)
    ),
  trusted_commitment BLOB
    CONSTRAINT pairing_trusted_commitment_shape CHECK (
      trusted_commitment IS NULL
      OR (typeof(trusted_commitment) = 'blob' AND length(trusted_commitment) = 32)
    ),
  new_nonce BLOB
    CONSTRAINT pairing_new_nonce_shape CHECK (
      new_nonce IS NULL
      OR (typeof(new_nonce) = 'blob' AND length(new_nonce) = 32)
    ),
  trusted_nonce BLOB
    CONSTRAINT pairing_trusted_nonce_shape CHECK (
      trusted_nonce IS NULL
      OR (typeof(trusted_nonce) = 'blob' AND length(trusted_nonce) = 32)
    ),
  new_reveal_mac BLOB
    CONSTRAINT pairing_new_reveal_mac_shape CHECK (
      new_reveal_mac IS NULL
      OR (typeof(new_reveal_mac) = 'blob' AND length(new_reveal_mac) = 32)
    ),
  trusted_reveal_mac BLOB
    CONSTRAINT pairing_trusted_reveal_mac_shape CHECK (
      trusted_reveal_mac IS NULL
      OR (typeof(trusted_reveal_mac) = 'blob' AND length(trusted_reveal_mac) = 32)
    ),
  cancel_reason TEXT
    CONSTRAINT pairing_cancel_reason CHECK (
      cancel_reason IS NULL
      OR cancel_reason IN ('user_cancel', 'sas_mismatch', 'grant_unverified')
    ),
  -- Durable identity of the third human reject. It exists exactly for the
  -- terminal failed_attempts row, so an ordinary pairing cannot carry one and a
  -- terminal pairing cannot lose it.
  terminal_reject_id TEXT,
  created_at INTEGER NOT NULL
    CONSTRAINT pairing_created_at_range CHECK (
      typeof(created_at) = 'integer'
      AND created_at BETWEEN 0 AND 9007199254740991
    ),
  updated_at INTEGER NOT NULL
    CONSTRAINT pairing_updated_at_range CHECK (
      typeof(updated_at) = 'integer'
      AND updated_at BETWEEN created_at AND 9007199254740991
    ),
  expires_at INTEGER NOT NULL
    CONSTRAINT pairing_expiry_range CHECK (
      typeof(expires_at) = 'integer'
      AND expires_at BETWEEN 0 AND 9007199254740991
    ),
  CONSTRAINT pairing_lifetime CHECK (expires_at = created_at + 600000),
  CONSTRAINT pairing_attempts_within_rounds CHECK (attempts <= round),
  -- Three human rejections are terminal and only three rejections are terminal.
  CONSTRAINT pairing_terminal_attempts CHECK (
    (attempts = 3) = (state = 'failed_attempts')
  ),
  CONSTRAINT pairing_terminal_reject_identity CHECK (
    (
      state = 'failed_attempts'
      AND terminal_reject_id IS NOT NULL
      AND length(terminal_reject_id) BETWEEN 1 AND 64
      AND terminal_reject_id NOT GLOB '*[^A-Za-z0-9_-]*'
    )
    OR (state <> 'failed_attempts' AND terminal_reject_id IS NULL)
  ),
  CONSTRAINT pairing_distinct_participants CHECK (
    trusted_device_id IS NULL OR trusted_device_id <> new_device_id
  )
);

CREATE UNIQUE INDEX pairings_one_live
  ON pairings(document_id, new_device_id)
  WHERE state IN (
    'reserved',
    'new_committed',
    'trusted_committed',
    'revealed',
    'approved'
  );
CREATE UNIQUE INDEX pairings_scope
  ON pairings(pairing_id, document_id, owner_id);
CREATE INDEX pairings_expiry ON pairings(expires_at);
CREATE INDEX pairings_owner ON pairings(owner_id, created_at);
CREATE INDEX pairings_new_device ON pairings(new_device_id, state);

-- Committed round resets. A reject retry with the same reject id and old
-- expected round can return the recorded reset before the stale-round fence.
CREATE TABLE pairing_round_resets (
  pairing_id TEXT NOT NULL REFERENCES pairings(pairing_id) ON DELETE CASCADE,
  from_round INTEGER NOT NULL
    CONSTRAINT pairing_reset_from_round_range CHECK (
      typeof(from_round) = 'integer' AND from_round BETWEEN 1 AND 2
    ),
  to_round INTEGER NOT NULL
    CONSTRAINT pairing_reset_to_round_range CHECK (
      typeof(to_round) = 'integer' AND to_round BETWEEN 2 AND 3
    ),
  reject_id TEXT NOT NULL
    CONSTRAINT pairing_reset_reject_id_shape CHECK (
      length(reject_id) BETWEEN 1 AND 64
      AND reject_id NOT GLOB '*[^A-Za-z0-9_-]*'
    ),
  created_at INTEGER NOT NULL
    CONSTRAINT pairing_reset_created_at_range CHECK (
      typeof(created_at) = 'integer'
      AND created_at BETWEEN 0 AND 9007199254740991
    ),
  PRIMARY KEY (pairing_id, from_round),
  CONSTRAINT pairing_reset_round_step CHECK (to_round = from_round + 1)
);

-- Immutable approved grant snapshot. Approval stores this copy instead of live
-- wraps, memberships, or confirmations; activation reads it and writes the live
-- rows. The snapshot is retained for the pairing expiry plus ten minutes for
-- idempotent activation read-back, then deleted with its pairing. The active
-- epoch nonce share it debited stays spent.
CREATE TABLE pairing_grant_snapshots (
  grant_id TEXT PRIMARY KEY NOT NULL
    CONSTRAINT grant_identifier_shape CHECK (
      length(grant_id) = 22
      AND grant_id NOT GLOB '*[^A-Za-z0-9_-]*'
    ),
  pairing_id TEXT NOT NULL UNIQUE,
  document_id TEXT NOT NULL REFERENCES documents(id),
  owner_id TEXT NOT NULL REFERENCES users(id),
  base_key_version INTEGER NOT NULL
    CONSTRAINT grant_base_key_version_range CHECK (
      typeof(base_key_version) = 'integer'
      AND base_key_version BETWEEN 1 AND 9007199254740991
    ),
  base_rotation_id TEXT NOT NULL
    CONSTRAINT grant_base_rotation_id_shape CHECK (
      (base_key_version = 1 AND base_rotation_id = '')
      OR (
        base_key_version > 1
        AND length(base_rotation_id) = 22
        AND base_rotation_id NOT GLOB '*[^A-Za-z0-9_-]*'
      )
    ),
  base_roster_hash BLOB NOT NULL
    CONSTRAINT grant_base_roster_hash_shape CHECK (
      typeof(base_roster_hash) = 'blob' AND length(base_roster_hash) = 32
    ),
  proposed_roster_hash BLOB NOT NULL
    CONSTRAINT grant_proposed_roster_hash_shape CHECK (
      typeof(proposed_roster_hash) = 'blob'
      AND length(proposed_roster_hash) = 32
    ),
  manifest BLOB NOT NULL
    CONSTRAINT grant_manifest_shape CHECK (
      typeof(manifest) = 'blob'
      AND length(manifest) BETWEEN 1 AND 4194304
    ),
  manifest_mac BLOB NOT NULL
    CONSTRAINT grant_manifest_mac_shape CHECK (
      typeof(manifest_mac) = 'blob' AND length(manifest_mac) = 32
    ),
  proposed_roster BLOB NOT NULL
    CONSTRAINT grant_proposed_roster_shape CHECK (
      typeof(proposed_roster) = 'blob'
      AND length(proposed_roster) BETWEEN 1 AND 4194304
    ),
  created_at INTEGER NOT NULL
    CONSTRAINT grant_created_at_range CHECK (
      typeof(created_at) = 'integer'
      AND created_at BETWEEN 0 AND 9007199254740991
    ),
  expires_at INTEGER NOT NULL
    CONSTRAINT grant_expiry_range CHECK (
      typeof(expires_at) = 'integer'
      AND expires_at BETWEEN 0 AND 9007199254740991
    ),
  CONSTRAINT grant_readback_window CHECK (expires_at > created_at),
  -- The snapshot belongs to exactly the pairing's document and owner. The
  -- composite parent key is pairings_scope above.
  FOREIGN KEY (pairing_id, document_id, owner_id)
    REFERENCES pairings(pairing_id, document_id, owner_id) ON DELETE CASCADE
);

-- The snapshot's read-back deadline is exactly the pairing expiry plus the
-- ten-minute window. SQLite cannot express a cross-table CHECK, so triggers
-- fence both insert and update.
CREATE TRIGGER pairing_grant_snapshots_expiry_insert
BEFORE INSERT ON pairing_grant_snapshots
WHEN NEW.expires_at <> (
  SELECT expires_at + 600000 FROM pairings WHERE pairing_id = NEW.pairing_id
)
BEGIN
  SELECT RAISE(ABORT, 'grant_expiry_mismatch');
END;

CREATE TRIGGER pairing_grant_snapshots_immutable
BEFORE UPDATE ON pairing_grant_snapshots
BEGIN
  SELECT RAISE(ABORT, 'grant_snapshot_immutable');
END;

-- While a snapshot exists its parent reservation identity and read-back
-- deadline are fixed. Rotation of a pairing row would silently move the
-- snapshot deadline, so reject the timestamp update.
CREATE TRIGGER pairings_frozen_while_snapshot
BEFORE UPDATE OF created_at, expires_at ON pairings
WHEN (
  NEW.created_at <> OLD.created_at
  OR NEW.expires_at <> OLD.expires_at
)
AND EXISTS (
  SELECT 1 FROM pairing_grant_snapshots s WHERE s.pairing_id = OLD.pairing_id
)
BEGIN
  SELECT RAISE(ABORT, 'pairing_frozen');
END;

CREATE INDEX pairing_grant_snapshots_expiry
  ON pairing_grant_snapshots(expires_at);
CREATE INDEX pairing_grant_snapshots_document
  ON pairing_grant_snapshots(document_id, owner_id);

-- Committed renewal/recovery operation identity. The pending candidate slot may
-- be replaced or expire, so this durable ledger keeps the exact installed
-- operation id bound to the installed credential revision and purpose for the
-- read-back lifetime. Credential lifecycle transactions belong to issue #207.
CREATE TABLE device_credential_operations (
  device_id TEXT NOT NULL REFERENCES devices(device_id) ON DELETE CASCADE,
  purpose TEXT NOT NULL
    CONSTRAINT credential_operation_purpose CHECK (
      purpose IN ('renewal', 'recovery')
    ),
  operation_id TEXT NOT NULL
    CONSTRAINT credential_operation_id_shape CHECK (
      length(operation_id) = 22
      AND operation_id NOT GLOB '*[^A-Za-z0-9_-]*'
    ),
  credential_digest BLOB NOT NULL
    CONSTRAINT credential_operation_digest_shape CHECK (
      typeof(credential_digest) = 'blob' AND length(credential_digest) = 32
    ),
  credential_revision INTEGER NOT NULL
    CONSTRAINT credential_operation_revision_range CHECK (
      typeof(credential_revision) = 'integer'
      AND credential_revision BETWEEN 1 AND 9007199254740991
    ),
  recovery_key_revision INTEGER NOT NULL
    CONSTRAINT credential_operation_key_revision_range CHECK (
      typeof(recovery_key_revision) = 'integer'
      AND recovery_key_revision BETWEEN 0 AND 9007199254740991
    ),
  created_at INTEGER NOT NULL
    CONSTRAINT credential_operation_created_range CHECK (
      typeof(created_at) = 'integer'
      AND created_at BETWEEN 0 AND 9007199254740991
    ),
  expires_at INTEGER NOT NULL
    CONSTRAINT credential_operation_expiry_range CHECK (
      typeof(expires_at) = 'integer'
      AND expires_at BETWEEN 0 AND 9007199254740991
    ),
  CONSTRAINT credential_operation_lifetime CHECK (expires_at > created_at),
  PRIMARY KEY (device_id, purpose, operation_id)
);

CREATE INDEX device_credential_operations_expiry
  ON device_credential_operations(expires_at);

-- A confirmed renewal or recovery advances the installed credential exactly
-- once, so only one committed operation can name a given revision.
CREATE UNIQUE INDEX device_credential_operations_revision
  ON device_credential_operations(device_id, credential_revision);

-- Non-unique lookup index for the stored AES nonce history. The unique rule is
-- the session ledger below; dev-bearer and Phase 5 rows may legitimately repeat
-- a tuple, so this index only makes the lookup bounded.
CREATE INDEX changes_aes_nonce_lookup
  ON changes(document_id, key_version, nonce)
  WHERE crypto_alg = 'AES-256-GCM';

-- Session-only nonce ledger. The change log itself stays mode-blind and may
-- contain repeated AES nonces from Phase 5 or dev-bearer history. A session
-- AES write inserts one ledger row atomically with its change; the primary key
-- is the session-side nonce uniqueness rule. Dev-bearer never writes here.
CREATE TABLE session_change_nonces (
  document_id TEXT NOT NULL REFERENCES documents(id),
  key_version INTEGER NOT NULL
    CONSTRAINT session_nonce_key_version_range CHECK (
      typeof(key_version) = 'integer'
      AND key_version BETWEEN 1 AND 9007199254740991
    ),
  nonce BLOB NOT NULL
    CONSTRAINT session_nonce_shape CHECK (
      typeof(nonce) = 'blob' AND length(nonce) = 12
    ),
  change_id TEXT NOT NULL
    CONSTRAINT session_nonce_change_id_shape CHECK (
      length(change_id) = 64
      AND change_id NOT GLOB '*[^0-9a-f]*'
    ),
  created_at INTEGER NOT NULL
    CONSTRAINT session_nonce_created_range CHECK (
      typeof(created_at) = 'integer'
      AND created_at BETWEEN 0 AND 9007199254740991
    ),
  PRIMARY KEY (document_id, key_version, nonce),
  FOREIGN KEY (document_id, change_id)
    REFERENCES changes(document_id, change_id)
);

CREATE INDEX session_change_nonces_change
  ON session_change_nonces(document_id, change_id);

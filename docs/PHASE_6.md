# Phase 6 encryption, key-envelope, and device-enrollment contract

## Status

accepted

This contract is the implementation target for
[issue #204](https://github.com/beso1225/tanikun/issues/204). It takes effect
when its contract PR is merged and defines the work for #205 through #213. No
later issue may reopen a decided point without amending this contract and
[ADR-0016](adr/0016-phase-6-e2ee.md). It carries forward every handoff item from
the [#203 crypto spike](PHASE_6_CRYPTO_SPIKE.md), including the #203 label
reconciliations in [Handoff reconciliation](#handoff-reconciliation).

[ADR-0013](adr/0013-http-sync-protocol.md) keeps the change envelope, sequence,
cursor, retry, and error contract. [ADR-0015](adr/0015-passkey-session-account-boundary.md)
keeps the account, session, CSRF, and origin boundary. This page adds only
encryption, document keys, devices, enrollment, epochs, and the plaintext
cutover. It adds no route, migration, Worker cryptography, or product behavior.

The canonical encoders and the golden fixture are implementation artifacts of
this contract:

- [`packages/sync-contract/e2ee.mjs`](../packages/sync-contract/e2ee.mjs) is the
  single crypto-free encoder and validator.
- [`docs/contracts/e2ee-v1.json`](contracts/e2ee-v1.json) is the golden fixture.
- [`tests/integration/e2ee-contract.test.mjs`](../tests/integration/e2ee-contract.test.mjs)
  proves every vector and negative case.

The fixture is a test artifact. It is never bundled into the web or Worker
artifact.

## Scope and invariants

- Session mode stores and relays ciphertext only. Every session-mode change is
  AES-256-GCM under the active document epoch. The Worker and D1 never receive a
  document key, a device private key, a wrap key, an ECDH shared secret, a
  pairing code, a grant or membership key, or a secret value. It can
  reconstruct public canonical inputs from the fields it relays, but it cannot
  produce a valid tag, MAC, binding, or key.
- The Worker performs no document cryptography in Phase 6. It validates
  structure, identifiers, epochs, sequence, equality, state, counters, and
  ownership. It does not decrypt, verify a tag, compute a document or record
  digest, derive a key, or verify a MAC. Every document MAC, record digest, and
  key-possession claim is verified client-side.
- The Worker stores and compares only SHA-256 digests of opaque bearer secrets:
  the Phase 5 session token, the device credential (current, ten-minute grace,
  and pending renewal candidate), the pending recovery candidate, and the
  pending-row registration recovery secret. That is the same pattern Phase 5
  already uses, and the digests never involve a document key, payload,
  membership, confirmation, or transition. It also verifies a device-recovery ECDSA P-256
  signature as authentication plumbing, like a WebAuthn assertion; that path
  never sees a document key or E2EE record.
- ADR-0013's envelope version 1, its AAD array, its sequence allocation, and its
  duplicate and conflict rules are unchanged. `key_version` already carries the
  epoch.
- One account has one document because `documents.owner_id` is UNIQUE. One
  document has one active epoch at a time. One `(document, epoch, device)` has at
  most one key envelope.
- Membership, confirmation, and epoch-transition records are separate
  authenticated resources. They are not envelope fields, they have no log
  sequence, and `/pull` never returns them.
- All document decryption, key derivation, record MAC verification, record digest
  computation, and randomness are client-side Web Crypto or browser CSPRNG
  work.
- The dev-bearer `none` path is unchanged. Session mode accepts only AES
  envelopes above the sealed plaintext prefix.
- Phase 7 owns garbage collection, compaction, backup, restore, historical
  re-encryption, and key-loss recovery. Phase 8 owns production deployment,
  public origins, and operations. Phase 6 claims neither.
- PRF stays deferred with the [Phase 5 physical evidence](PHASE_5_PRF_RESULTS.md).
  No Phase 6 flow requests, requires, stores, forwards, or displays PRF output.
- Every test and fixture uses fictional documents, keys, and planner content.

## Terms

| Term                | Meaning                                                                                                                                                 |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Document key (DEK)  | 32 random bytes used as an AES-256-GCM key. One DEK per epoch.                                                                                          |
| Epoch               | A positive `key_version` with one DEK, one roster, and one closed-or-active state.                                                                      |
| Device              | One account in one browser profile, identified by its ECDH P-256 public key.                                                                            |
| Device credential   | 32 random bytes stored per account and device in `tanikun-e2ee.credentials` and sent as `X-Tanikun-Device`; the server stores only a digest and expiry. |
| Device recovery key | A non-extractable P-256 ECDSA keypair, created at registration, that can reissue a device credential for the same row after expiry or credential loss.  |
| Membership record   | MAC'd statement that a device belongs to an epoch's roster with one public key and one role.                                                            |
| Epoch confirmation  | MAC'd roster-acceptance statement under an epoch key. It proves key possession to the verifier; it is not a per-device signature.                       |
| Epoch transition    | Dual-MAC'd record that closes epoch `N` and opens epoch `N + 1`, including the successor-key commitment.                                                |
| Roster              | The verified membership set of one epoch, sorted by device identifier.                                                                                  |
| Roster hash         | SHA-256 of the canonical roster bytes, including each membership MAC.                                                                                   |
| Pairing             | One two-device ceremony with up to three human comparison rounds that transfers retained epoch keys to a pending device.                                |
| SAS                 | The short authentication string displayed by both devices and confirmed only on the trusted device.                                                     |
| SAS code hash       | `HMAC-SHA-256(sas_key, encodeSasTranscript(...))`. It is the code input and is never stored or uploaded.                                                |
| SAS binding         | `HMAC-SHA-256(sas_key, encodeSasTranscriptBinding(...))`. It is public context stored in the wrap AAD and grant.                                        |
| Grant               | The complete ordered enrollment manifest, authenticated by a MAC under the grant key derived from the SAS ECDH secret.                                  |
| Sealed prefix       | The retained `crypto_algorithm: none` rows at sequences `1..plaintext_cutoff_seq`, bound by one digest.                                                 |
| Wrap (key envelope) | One AES-256-GCM encryption of one epoch DEK to one device, stored per `(document, epoch, device)`.                                                      |
| Active epoch        | The epoch named by `document_key_state.active_key_version`.                                                                                             |
| Retained epoch      | An epoch in `1..active_key_version` that enrollment must transfer. An epoch with no retained change is proved by its confirmation.                      |
| Nonce share         | A durable `2^24` encryption allowance reserved for one device in one active epoch. Closed epochs consume none.                                          |

## Device authority and the device-blind envelope

### Decision

Phase 6 sync requests stay device-blind. The append envelope, its AAD, and
[`docs/contracts/sync-v1.json`](contracts/sync-v1.json) gain no device field,
device identifier, or per-append signature. A device is a separate resource, not
an envelope field. Confidentiality is established client-side by the SAS
ceremony. Membership and epoch integrity are established by the authenticated
grant, membership, confirmation, and transition records.

### Consequences

- The server cannot attribute an append to a device. Two devices that append the
  same account's changes are indistinguishable on the wire.
- `last_seen` is not derivable and is therefore not in the device model. The
  device list returns only identifier, creation time, state, activation time,
  and revocation time.
- A signed-in revoked profile can still present another device's public
  identifier. It gains no authority. Registration creates a `pending` row bound
  to its own device credential, activation requires a grant authenticated by the
  SAS-authenticated trusted device, and the new device must prove possession by
  unwrapping its epoch wrap and verifying its confirmation and the grant MAC. A
  public identifier without the private key and without the matching device
  credential cannot pass those checks. A different key under the same identifier
  fails `device_key_conflict`.
- Registration is pending by default. Registering a public key alone authorizes
  no append, no key read, and no wrap.

### Residual append-poisoning stop

The device-blind append has one real availability consequence. A signed-in
revoked or pending profile, or the relay itself, can submit a structurally valid
AES envelope labelled with the active `key_version` and garbage payload bytes.
The Worker cannot attribute it and does not verify the tag, so the row is
accepted if its nonce is unique, the epoch is active, and the document is not
paused. Every client that pulls the row then fails `decrypt_failed`.

Phase 6 has no skip, deletion, or repair rule for a committed row. The client
therefore fails permanently and surfaces an explicit unrecoverable document
stop. It keeps the cursor, planner, outbox, and any pending changes, and it does
not advance past the row. Recovery is a later contract or an explicit operator
action; Phase 7 may define history repair, but this contract does not promise
it. The threat-model outline records this stop as an accepted residual risk with
owner #210 for server-side limits and #212 for evidence.

Append denial is otherwise enforceable only through epoch state: a revoked
device cannot produce a _decryptable_ change after a verified cutover because it
does not hold the new epoch key, and a new change under a retired epoch fails
`epoch_superseded`. Device-identified actions are denied separately by the
device credential and state checks below.

### Device-identified caller authority

The append envelope stays device-blind, but device-identified endpoints need a
server-enforceable caller binding. The account session and CSRF authenticate
the account, not the browser profile.

- Registration creates a device row and a device credential: 32 random bytes
  stored in `tanikun-e2ee.credentials` under the account handle and device id,
  and sent on device-identified routes as `X-Tanikun-Device`. The server stores
  only its SHA-256 digest and `credential_expires_at`, one year after issue.
  There is no device cookie. A cookie is origin-wide, expires, and can be
  overwritten when another account registers, which would strand an active
  device. Account-scoped storage survives an Alice to Bob to Alice switch.
- Every device-identified route requires the session cookie and the exact
  `X-Tanikun-Device` value. The server requires the device owner to equal the
  session owner, the row state to allow the operation, the digest to match, and
  the credential to be unexpired. Missing, mismatched, expired, or foreign
  credentials return `403 device_session_invalid`. The header is same-origin
  only, never logged, never CORS-exposed, and never sent on append or pull.
- The device row carries two monotonic revisions, `credential_revision` and
  `recovery_key_revision`, plus current, grace (ten-minute), and pending
  candidate digests. Every credential-changing operation increments
  `credential_revision`; recovery-key replacement increments
  `recovery_key_revision`. Every challenge and pending candidate binds
  `(owner, device_id, session_digest, purpose, credential_revision,
  recovery_key_revision)` and an explicit lifetime: a challenge lives 300
  seconds and a staged candidate 600 seconds.
- Renewal is two-phase and lost-response safe. `POST
  /api/v1/sync/documents/{id}/devices/{device}/renew/options` requires the
  session, the current unexpired `X-Tanikun-Device`, CSRF, and the exact Origin,
  and is accepted only in the 30 days before `credential_expires_at`. It binds
  the current revisions, stores only a candidate digest, `rotation_id`, and a
  600-second expiry, leaves the current credential valid, and returns
  `{rotation_id, credential, expires_at}`. A second options call replaces the
  pending renewal candidate and invalidates the older rotation id. Before it
  sends confirm, the client writes the candidate bytes and `rotation_id` to
  `tanikun-e2ee.credentials` under the account and device identity in one
  IndexedDB transaction, fenced by a per-device Web Lock.
  `POST .../renew/confirm` requires the session, CSRF, the current credential
  for the pending mutation, and `{rotation_id, credential}`. The matching
  unexpired grace predecessor authenticates only the exact **committed**
  read-back of that rotation and candidate; it never reapplies the mutation and
  never authenticates another operation. Confirm compare-and-sets the candidate
  digest, its bound `session_digest`, and both revisions, activates the
  candidate, increments
  `credential_revision`, invalidates every older challenge and candidate
  (including recovery), keeps the previous credential valid for a ten-minute
  grace, and resets the expiry. An exact committed retry of the same rotation id
  and candidate returns `200` without reapplying, whether it is presented with
  the installed candidate or the matching grace predecessor; a stale, expired,
  or different candidate returns `409 credential_rotation_stale`. On restart the
  renewal branch reads the pending slot, tries an authenticated read with the
  installed candidate (so a committed candidate proves success even after the
  predecessor's grace), otherwise uses the matching grace predecessor for the
  exact committed read-back, or, only in the same session, completes a
  still-current pending mutation. A re-sign-in changes the session digest, so a
  persisted candidate staged in the previous session is stale and the renewal
  must restart; the old candidate is never reused across sessions. Otherwise the
  client drops the slot and uses recovery. The predecessor is never extended
  beyond its grace. A canceled, stale, or expired candidate slot is deleted.
- Active-device recovery is a two-phase, one-time authentication protocol.
  `POST .../devices/{device}/recovery/options` is exempt from the device
  credential check but requires the session, CSRF, exact Origin, recent auth,
  and a device owned by the session. It binds the account, device, session,
  purpose, and both revisions; issues a 32-byte challenge and challenge id,
  valid for 300 seconds; and keeps one live challenge per device, replacing the
  previous one. `POST .../recovery/verify` is also exempt and requires the same
  admittance. It takes `{challenge_id, signature}`, consumes the challenge in
  one conditional update only while the owner, device, session, purpose, and
  both revisions still match, verifies the signature with the immutable
  recovery public key, and stages a pending `{recovery_id, credential,
  expires_at}` bound to those revisions for 600 seconds. It does not activate
  the credential. `POST .../recovery/confirm` is exempt and requires the same
  admittance; it takes `{recovery_id, credential}`, compare-and-sets the
  pending candidate digest and both revisions, activates the candidate,
  increments `credential_revision`, invalidates older challenges and candidates,
  and resets the expiry. An exact committed retry returns `200`; a delayed or
  superseded confirm returns `409 credential_rotation_stale`. A newer credential
  or recovery-key revision invalidates every older recovery challenge and
  candidate. A failed, expired, replayed, or revision-mismatched challenge
  returns `401 device_recovery_failed`; a missing or expired account session
  remains `401 unauthorized`. A lost verify response restarts options; a lost
  confirm response is retried exactly. The recovery restart branch has no
  predecessor header: if a live persisted recovery candidate exists and its
  bound session is still valid with recent auth, it retries recovery confirm;
  if that session or candidate is stale or expired, it restarts
  recovery/options and verify.
- Recovery-key replacement: `POST .../devices/{device}/recovery-key` requires
  the session, a current unexpired credential (not the grace copy), CSRF, recent
  auth, and `{operation_id, recovery_public_key}`. It replaces the stored
  recovery public key, increments `recovery_key_revision`, and invalidates every
  pending recovery challenge and candidate. Because every candidate binds both
  revisions, it also invalidates a pending renewal candidate; the renewal must
  restart. A delayed recovery confirm after replacement fails
  `credential_rotation_stale`. An exact retry by
  `operation_id` and the same key returns `200`. This lets a sole device that
  still holds a current credential rotate a lost recovery key before expiry.
  After expiry with neither a credential nor a recovery key, the device is
  stranded and needs re-enrollment from another active device.
- Renewal and recovery are serialized by `credential_revision`: whichever
  confirm commits first increments it and invalidates the other operation's
  candidate. A renewal and recovery race therefore yields one committed result
  and one `credential_rotation_stale`; only an exact committed retry of the
  winner returns `200`. The current credential authorizes the pending renew
  confirm. The grace predecessor authorizes only the exact committed read-back
  of that rotation and candidate; it never authorizes a read, a recovery, a
  recovery-key replacement, or a different candidate.
- The recovery preimage is canonical:
  `["tanikun-e2ee-v1","device-recovery",account_handle,device_id,challenge]`,
  encoded by `encodeDeviceRecoveryPreimage`. The account handle and device id
  are 43-character base64url, the challenge is 32 bytes, and the signature is
  the raw P-256 ECDSA-SHA-256 `r||s` pair, 64 bytes encoded as 86 base64url
  characters with no DER wrapper. The recovery public key uses the same
  three-field `{crv,x,y}` shape as every other public key. `e2ee.mjs` owns the
  preimage encoder and the credential, challenge, challenge-id, signature, and
  recovery-key validators; the Worker only verifies the signature.
- Renewal and recovery are rate limited: 10 renew options per hour per account,
  20 renew confirms per hour per account, 5 recovery options per 10 minutes per
  device and 20 per hour per account, 10 recovery verifies per 10 minutes per
  device, 20 recovery confirms per hour per account, and 5 recovery-key
  replacements per hour per account. The `rate_limited` envelope and
  `Retry-After` apply.
- Activation checks the stored device digest and does not consume or rotate it.
  The credential stays valid for every later device-identified route, including
  the allowed reads of a revoked device. Activation consumes the pairing and the
  `pending` marker. A lost activation response is answered by the authorized
  read-back branch in [Idempotent activation](#idempotent-activation) before the
  pending-state gate.
- The first registration also stores a browser-generated recovery digest on the
  pending row. The browser writes that bootstrap recovery secret to
  `tanikun-e2ee` before the request. The digest is retained until registration
  completes (the credential is installed) or the pending row is permanently
  abandoned, and it is never cleared by a pairing round reset. Re-registration never creates a second row for the
  same device and key and never re-issues or replaces a credential for a
  session-only caller. With the current credential, or with the bootstrap
  recovery secret while the row is still `pending` and never approved, it is
  idempotent; that recovery may issue a new credential once. An `active` or
  `revoked` row never re-issues through registration. A same-account browser
  without the credential, the bootstrap secret, or the recovery key gets
  `device_session_invalid`.
- Credential and recovery-key loss are distinct. A device that expired but kept
  its recovery key recovers in place, including a sole device. A device that
  lost only its credential renews with the current one or recovers with the
  recovery key. A device that lost only its recovery key renews while its
  credential is current, or replaces the recovery key through the
  recovery-key operation before expiry. Losing the device private key, the recovery key, and
  every wrap is device loss and requires re-enrollment from another active
  device.
- The credential digest is retained for the row's lifetime, including after
  revocation, so the specifically allowed read routes continue to work. State
  checks deny every mutation outside the credential-maintenance routes; only
  renew, recovery, and recovery-key replacement remain. Only a future explicit
  reset or Phase 7 deletion removes the digest.
- The credential survives sign-in because it is bound to the account and device
  rows, not to one session. Sign-in as another account fails the owner check.
  Sign-out leaves no session, so the credential authorizes nothing.
- A same-account profile that presents another device's public identifier does
  not have that device's credential, bootstrap secret, or recovery key. The
  server compares the credential's row to the requested identifier and returns
  `device_session_invalid` or `404 not_found`. Plain registration cannot rebind
  an existing row. The local unwrap proof is a separate client check; it never
  substitutes for the server binding.
- Appends and pulls do not require the device header. They remain device-blind
  and account-scoped.

### Deferred device-bound append signal

A later revision may add a per-append device signature. That is deliberately out
of Phase 6. Its wire cost is:

- a new envelope field or AAD element carrying a device identifier and a
  signature over the canonical envelope;
- an envelope version bump, because the canonical envelope and its AAD change;
- a new fixture case and fixture per new code or field in
  `docs/contracts/sync-v1.json`;
- new validation and limits in `packages/sync-contract/contract.mjs`, including
  signature syntax, device lookup, and per-append verification cost;
- a privacy loss, because the server would learn which device wrote each change;
- a new conflict rule, because the same change re-signed by another device is a
  different envelope.

Any later revision that adopts the signal owns those changes under the artifact
ownership table in [Artifact ownership](#artifact-ownership-and-case-inventory).
Phase 6 writes none of them.

### Narrowed active-server claim

The server may deny service, delay responses, withhold rows, refuse a rotation,
drop a pairing, replay old public records, reorder pages, and observe traffic.
It cannot cause a wrap to a key the user authenticated: the control is the
human comparison of the six-digit code on the trusted device, and a user who
confirms a substituted code defeats it. The canonical binding makes a
substitution that skips the comparison fail the grant MAC and the wrap tag; it
does not replace the comparison. The server cannot forge a new encrypted change
because it holds no epoch DEK. It cannot change the plaintext of an existing
change without failing the AEAD tag. It can still hide history, serve a
consistent fork, serve stale state to a client without local evidence, and
append undecryptable rows as described above.

## Key state, epochs, and authenticated side records

### `document_key_state`

One row per document.

| Field                     | Type and range                     | Meaning                                                                              |
| ------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------ |
| `document_id`             | UUID v4 string                     | Primary key and the ADR-0013 document.                                               |
| `active_key_version`      | safe integer, at least 1           | Current epoch.                                                                       |
| `roster_hash`             | 32 bytes                           | SHA-256 of the active epoch's canonical roster.                                      |
| `plaintext_cutoff_seq`    | safe integer, 0 through `last_seq` | Last retained `none` sequence. Assigned once by the epoch-1 CAS and immutable after. |
| `plaintext_prefix_digest` | 32 bytes                           | SHA-256 of the canonical sealed-prefix bytes. Fixed at epoch-1 initialization.       |
| `write_paused`            | boolean                            | When true, every new append fails `write_paused`.                                    |
| `pending_cutover`         | boolean                            | True exactly when a revocation committed without its epoch cutover.                  |
| `rotation_id`             | empty at epoch 1, else 16 bytes    | Identifier of the most recently committed rotation.                                  |
| `updated_at`              | safe integer epoch milliseconds    | Server write time. Not authenticated and never used as a security value.             |

The roster hash is authenticated twice. Each epoch confirmation binds it under
the confirmation key, and any client recomputes it from the MAC-verified
membership records. A mismatch fails `roster_mismatch`. Because a hostile relay
cannot forge a confirmation, it cannot present a truncated roster as complete.

`write_paused` and `pending_cutover` are written and cleared together. Phase 6
has exactly one pause cause, a revocation without cutover, and only a rotation
clears it. A row with one flag set and the other clear is invalid.

The `plaintext_cutoff_seq` relationship is not a SQLite CHECK against another
table. SQLite cannot enforce a cross-table CHECK. The epoch-1 CAS verifies
`cutoff = documents.last_seq`, and the column is immutable afterwards.

### `document_epochs`

One row per `(document_id, key_version)`.

| Field          | Type and range                  | Meaning                                                                        |
| -------------- | ------------------------------- | ------------------------------------------------------------------------------ |
| `document_id`  | UUID v4 string                  | Document.                                                                      |
| `key_version`  | safe integer, at least 1        | Epoch.                                                                         |
| `created_at`   | safe integer epoch milliseconds | Server write time.                                                             |
| `closed_at`    | null or server time             | Null exactly for the active epoch. Every other row is closed.                  |
| `change_count` | safe integer                    | Accepted AES changes for this epoch. Used for the append cap.                  |
| `roster_hash`  | 32 bytes                        | Current roster hash while active; the final roster hash after close.           |
| `share_count`  | safe integer, 0 through 64      | Reserved nonce shares while active. Fixed at close; not a lifetime device cap. |

The `share_count` column is additive to the base epoch row and is owned by
issue #205. It records durable active-epoch shares, never decrements, and is
fixed when the epoch closes.

Exactly one epoch row has a null `closed_at`, and it equals
`document_key_state.active_key_version`. A request for a `key_version` with no
epoch row, or greater than the active epoch, fails `epoch_unknown`. A request for
a lower, closed epoch fails `epoch_superseded` for a new change.

### Side-record tables

| Table                   | Key                                            | Purpose                                                                                  |
| ----------------------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `device_key_envelopes`  | `(document_id, key_version, device_id)` unique | One wrap per epoch and device, with algorithm, suite, context, keys, salt, nonce, bytes. |
| `device_memberships`    | `(document_id, key_version, device_id)` unique | One MAC'd membership record per epoch and device.                                        |
| `key_confirmations`     | `(document_id, key_version, device_id)` unique | One MAC'd confirmation per epoch and device.                                             |
| `epoch_transitions`     | `(document_id, to_key_version)` unique         | One dual-MAC'd transition per rotation.                                                  |
| `pairings`              | server-issued 16-byte pairing identifier       | One one-time pairing row per ceremony, with state, expiry, attempts, and participants.   |
| `e2ee_operation_ledger` | `(document_id, operation_kind, operation_id)`  | One immutable request fingerprint and committed result per rotation or revocation.       |

Rules:

- The server enforces one wrap per `(document, epoch, device)`, a nonce
  uniqueness index on `(document_id, key_version, nonce)` for AES change rows,
  and a foreign-device rejection against the owning account's registered
  devices.

  > Amendment 2026-12-05 (#205): the nonce uniqueness rule is stored in the
  > session-only `session_change_nonces` ledger keyed by
  > `(document_id, key_version, nonce)`, not as a partial index on `changes`.
  > Only a session AES append writes the ledger, so dev-bearer stays exempt and
  > `0004_e2ee_storage.sql` applies to a Phase 5 log that already contains
  > repeated AES nonces. A dev-bearer AES collision changes no ledger row.

- Confirmation and transition rows have no Automerge sequence and no
  `change_id`. `/pull` never returns them. They are served only by the key-state
  resource and its epoch pages.
- A membership record, confirmation, or transition whose MAC fails is a hard
  stop. The client aborts the sync, keeps its cursor and local plan, and reports
  `membership_unverified` or `transition_unverified`. It never accepts the page,
  never appends, and never falls back to the server roster.
- A roster change rewrites the epoch's confirmation set. Every confirmation
  binds the new roster hash, so the set is always one confirmation per roster
  member. A client verifies the set before accepting the roster.
- Rotation allocates its epoch with one conditional update from the expected
  current value. The winner commits every row. A loser receives
  `rotation_conflict` for a version or rotation-id loss, or `roster_mismatch`
  for a roster, survivor, membership, or wrap-set difference, plus the winner's
  current key state; it keeps no partial row.
- Rotation and revocation journal one immutable `e2ee_operation_ledger` row per
  committed operation, keyed by `(document_id, operation_kind, operation_id)`,
  holding a SHA-256 fingerprint of the canonical request and the exact
  committed result. A retry is a read-back only through the exact row; the same
  identifier with a different body is `rotation_conflict`, and a different
  revocation identifier on an already revoked target is `roster_mismatch`.
  A revocation cutover claims the document-scoped `(document_id, "rotation",
  rotation_id)` row exactly as a standalone rotation would, in addition to its
  own `(document_id, "revocation", revocation_id)` row, so one rotation
  identifier can never name two transitions. The ledger row is written in the
  same batch as the state change, is never updated, and is never deleted by
  Phase 6.

  > Amendment 2026-12-06 (#206): `0005_e2ee_transaction_ledgers.sql` adds the
  > ledger. The committed rows a rotation writes are not a durable identity
  > because a later enrollment reissues memberships, confirmations, and wraps,
  > and a later rotation closes the epoch; the ledger is the immutable
  > identity. The same amendment records two server-side checks the
  > implementation performs on public data: the canonical SHA-256 roster digest
  > is recomputed from the submitted membership set and compared with the
  > authenticated roster hash, and activation re-checks the live account
  > session in the same batch as the write. Every deadline predicate
  > (`pairings`, `pairing_grant_snapshots`, `sessions`, and `devices`) is
  > compared inside the batch against SQLite's execution clock, read as the
  > exact epoch millisecond from integral seconds plus the three-digit
  > fractional component of `strftime` (`%s` and `%f`), not a timestamp sampled
  > on the host, so a deadline that passes after the last host-side read or
  > between statement assembly and execution still fails the batch, and a
  > deadline at the exact millisecond compares as expired. A test clock is
  > applied as one constant offset to that database clock, which keeps the
  > injection deterministic without replacing the database evaluation.
  > Reject retries resolve the exact `(pairing_id, from_round, reject_id)` reset
  > in the same snapshot as the pairing row, so an earlier round's recorded
  > reset stays readable after later rounds and after terminal failure. Rotation
  > and cutover apply the caller-authority gate to every read-back path, and a
  > cutover re-resolves its exact revocation identity, or the target's revoked
  > state for a different identifier, before every state-dependent preflight
  > failure: the rotation claim, the target state, the version and roster
  > compare-and-set, the last-device count, and the paused check. When the
  > rotation admission or spacing limit rejects a request, it checks caller
  > authority and then reads the exact ledger row, the cutover target's device
  > row, and the current key state in one D1 snapshot, so a winner committing
  > between those reads can neither be mistaken for a conflict nor attach a
  > stale key state. It reports the exact committed result, the target's
  > revoked state, or the moved key-state tuple, and preserves the original
  > limit with its retry delay only when none of those moved. A lost race by the same
  > request therefore reads back, and a different identifier sees its roster or
  > key-state conflict, instead of a conflict, a limit, or a state code.

- Phase 6 deletes only expired pairing rows and their grant snapshots. A
  snapshot expires at the pairing expiry plus ten minutes. After it expires,
  the snapshot and its pairing row are deleted; its active-epoch share stays
  spent. An activation read-back window ends at the same point. Key envelopes,
  memberships, confirmations, transitions, operation-ledger rows, and change
  rows are never deleted. Garbage collection is Phase 7. The client deletes its staged grant and pairing
  pins on cancel, expiry, activation, or round reset. The one-time bootstrap
  recovery secret is different: it is deleted only when registration completes
  (the credential is installed) or the pending device row is permanently
  abandoned, never on a pairing round reset.

  > Amendment 2026-12-05 (#205): Phase 6 cleanup may also delete expired
  > `device_credential_candidates`, expired `device_recovery_challenges`, and
  > expired `device_credential_operations` after their explicit lifetimes. These
  > are credential-staging rows, not document-key or log material. Key
  > envelopes, memberships, confirmations, transitions, change rows, and epochs
  > remain never-deleted here. A credential-staging row never carries a document
  > key, a private key, a tag, or a plaintext value.

### Epoch acceptance rule

Every client applies the same rule to every epoch it accepts, not only during
enrollment:

1. Verify every membership MAC with that epoch's membership key and recompute
   the roster hash.
2. Verify every confirmation MAC with that epoch's confirmation key, check that
   the confirmation device set equals the roster set, and check that each
   confirmation's roster hash equals the recomputed hash.
3. Verify the epoch transition chain from the last checkpoint, including both
   MACs and the successor-key commitment.
4. Verify that the receiver's own membership record is present in the roster for
   the epoch it will use to append. A confirmation is a roster-acceptance
   statement under a key shared by all epoch holders and re-issued by the
   approving device; it proves possession to the verifier, not that the named
   device signed it. An active member that is absent from the
   accepted roster must not append and must stop with `membership_unverified`.
5. Verify the sealed-prefix cutoff and digest from the confirmations.
6. When a retained change exists for the epoch, decrypt the lowest-sequence one
   and check that the bytes hash to its `change_id`.

A failure in any step is a hard stop for that page or epoch. A historical epoch
can still be verified and read even when the receiver is not in its roster,
because that epoch is read-only. The receiver may never append under it.

## First device and epoch 1

The first device of an account creates the only epoch-1 key. Exactly one
compare-and-set may succeed.

1. The device registers its ECDH P-256 public key, receives a pending row and
   device credential, and pins its account and generation.
2. The client pulls the session log from `after=0`. Before key state exists, the
   log is read-only, so the high-water `S` is stable. `S` is the sealed-prefix
   cutoff.
3. The client generates 32 random DEK bytes, derives the epoch-1 subkeys,
   computes the sealed-prefix digest over `change_ids` at sequences `1..S`, and
   creates its self wrap, its epoch-1 membership record, and its epoch-1
   confirmation. The confirmation MAC binds `S` and the digest.
4. The client calls the key-state initialization operation with
   `expected_cutoff = S`, the digest, `active_key_version = 1`, the roster hash
   of its one-member roster, `write_paused: false`, `pending_cutover: false`,
   `rotation_id: ""`, and those three authenticated records.
5. The server resolves the session, exact Origin, CSRF token, recent auth, and
   the device credential. It first runs the authorized read-back branch in step
   7; otherwise it requires a `pending` device and runs one D1 batch. The batch:

   - inserts `document_key_state` only from the owned document whose
     `last_seq` equals `expected_cutoff`, which has no key-state row, and which
     has no AES change row;
   - immediately checks the insert's row count with
     `UPDATE documents SET last_seq = NULL WHERE id = ?1 AND changes() <> 1`.
     A zero-row insert therefore aborts the whole batch through NOT NULL, even
     when a key-state row already exists and the `NOT EXISTS` guard alone would
     not fire;
   - inserts the epoch-1 row, the self wrap, the epoch-1 membership record, and
     the epoch confirmation, and reserves the first nonce share;
   - marks the calling device `active`;
   - returns the committed key state and the caller's records.

6. On success the client keeps the DEK handle and may append AES changes.
7. On a lost success response, the client retries the exact request. The server
   compares an immutable operation identity: the stored epoch-1 self wrap and
   the stored epoch-1 membership for this device are byte-equal to the submitted
   bytes. It does not compare the confirmation, because a later enrollment may
   reissue the confirmation set. This read-back branch runs before the
   pending-only mutation gate and returns `200` with the current key state even
   though the device is now `active`. The client recovers without enrolling.
8. If another device's self wrap won, the server returns
   `409 key_state_conflict` with the current key state. The loser deletes its
   generated DEK handles and local self wrap, sends no bytes, never adopts its
   own key, stays `pending`, and enters the enrollment flow using the winner's
   epoch-1 key.
9. If no key state exists but `documents.last_seq` differs from
   `expected_cutoff`, the server returns `409 cutoff_conflict` with the current
   `cutoff`. The client re-pulls and retries. If an AES row exists without key
   state, the initialization guard fails closed with `temporarily_unavailable`
   instead of overwriting anything.

Client tab locks are a convenience. The single D1 compare-and-set is the
guarantee.

## Device identity and registration

- A device key is ECDH P-256 with a non-extractable private `CryptoKey`. Private
  key usages are `deriveKey` and `deriveBits`; the public key is exportable. The
  browser persists the private key in IndexedDB through structured clone,
  scoped to account, origin, profile, and document. It never appears in JSON,
  URLs, logs, traces, or evidence.
- The public wire shape is exactly `{"crv":"P-256","x":...,"y":...}`: three
  fields, unpadded base64url coordinates, no `kty`, no `d`, no extra member.
  The browser builds the platform JWK `{kty:"EC",crv:"P-256",x,y}` only for
  `crypto.subtle.importKey` and projects it back to three fields on export.
  Import performs curve-point validation; a point that is off the curve or not
  in canonical base64url is rejected before use.
- The device identifier is the canonical base64url of
  `SHA-256(["tanikun-e2ee-v1", "device-id", ["P-256", x, y]])`, 43 characters.
- Every client that receives a device identifier with a public key recomputes
  the identifier from the canonical preimage and rejects a mismatch with
  `membership_unverified`. This applies to device rows, memberships, rosters,
  and wrap AADs. The Worker compares only stored identifiers; it never computes
  a digest.
- The two SAS participants must have distinct device identifiers and distinct
  static public keys. The encoder rejects a transcript whose participants
  coincide.
- Registration is session-authenticated, same-origin, CSRF-protected, and
  issues the device credential. It registers the non-extractable recovery
  public key on the new device row and stores the bootstrap recovery digest. It
  creates a `pending` row. Re-registering the same device and key with the current
  credential, or with the recovery secret while the row is still `pending`, is
  idempotent. A plain session-only re-registration is idempotent with respect to
  row creation: it creates no second row and changes no state, but it never
  returns or replaces a credential. The server answers `device_session_invalid`
  because it cannot distinguish that caller from another same-account browser;
  an `active` or `revoked` row does the same, and a different key under the same
  identifier fails `device_key_conflict`.
- The account may hold at most 10 non-revoked devices (`pending` or `active`).
  An eleventh registration fails `device_limit_exceeded`. Registration is rate
  limited to 10 per hour per account with `429 rate_limited`.
- The device list returns only the identifier, creation time, state, activation
  time, revocation time, and `credential_expires_at`. It never returns
  `last_seen`, the credential, the recovery private key, or key material.
- Cleared storage or a new profile creates a new key and a new pending device.
  It never silently replaces a registered device.
- A pending device may read its own registration and its own pairing state. It
  has no epoch key before approval, so it cannot produce a decryptable change;
  the device-blind append still accepts a garbage row from a signed-in pending
  profile, as recorded in the residual above. After approval it reads the
  frozen grant snapshot (the base key state, base records, proposed records, and
  its wraps) and the immutable closed historical epoch pages; it never reads a
  live base row.

### IndexedDB layout

Phase 6 adds a separate database and leaves the planner layout untouched:

- Database `tanikun-e2ee`, version 1.
- Stores: `keys` (device private ECDH key, non-extractable device recovery
  private key, and epoch handles), `wraps` (the device's own key envelopes by
  epoch), `counters` (the persisted nonce counter and claim per epoch),
  `pairings` (pinned ceremony state per round), `grants` (staged approved-grant
  bytes and MAC per pairing and round), `credentials` (the current and grace
  device credential, expiry, and the pending renewal `rotation_id`, candidate,
  and expiry), `recoveries` (the pending recovery id, candidate, and expiry),
  `recovery_keys` (the pending recovery-key `operation_id` and new public key),
  and `recovery` (the bootstrap recovery secret and cleanup marker).
- Before any confirm request, the client writes the candidate bytes and its
  operation id in one IndexedDB transaction, fenced by a per-account and
  per-device Web Lock. On reload the renewal branch reads the pending slot
  first: a committed candidate proves success through an authenticated read even
  after the predecessor's grace; the matching grace predecessor may perform the
  exact committed read-back of that rotation and candidate; a still-current
  predecessor may complete the pending mutation; otherwise the client deletes
  the slot and uses recovery. The recovery branch has no predecessor header: it
  retries a live persisted recovery candidate under its bound session and
  recent auth, or restarts recovery/options and verify when either is stale. A
  canceled, stale, or expired pending candidate is deleted. The installed
  candidate never extends the predecessor's authority. #207 owns this browser
  behavior and its tests.
- Keys are scoped by account handle, normalized API origin, profile, document,
  and epoch.
- `tanikun-planner` stays at version 1 with its `documents` store and the
  Phase 5 key layout. No Phase 6 upgrade touches it. A future version is
  additive and never rewrites planner bytes.

> Amendment 2026-12-06 (#208): the database stays at version 1 with the stores
> above. Epoch handles live in `keys` under `tanikun-e2ee-epoch-v1:<scope>`, the
> caller's own wraps in `wraps`, counters in `counters`, and the sealed-prefix
> staging record plus the exact pending epoch-1 request in `grants`. No store is
> added, so #207's database and its browser tests keep their version. The
> session scopes, key names, and the single-device handoff to #209 are recorded
> in [docs/PHASE_6_SESSION_SYNC.md](PHASE_6_SESSION_SYNC.md).

## Key wrapping and the DEK handle

### Construction

| Step             | Pinned value                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| DEK              | 32 random bytes from the browser CSPRNG, one per epoch. A rotation generates a new DEK; it never reuses or rewraps the old one as the new epoch key.   |
| Key agreement    | ECDH P-256. One fresh ephemeral sender keypair per wrap. Recipient uses its static device keypair.                                                     |
| KDF              | HKDF-SHA-256 over the ECDH shared secret with the 32-byte `hkdf_salt` stored in the envelope and `wrapHkdfInfo`. Output: 256-bit AES-256-GCM wrap key. |
| Key wrapping     | AES-256-GCM `wrapKey` of the 32-byte DEK, fresh 12-byte nonce stored in the envelope, 128-bit tag. Wrapped bytes: 48.                                  |
| AAD              | `encodeWrapAad` from `packages/sync-contract/e2ee.mjs`, rebuilt from stored fields on unwrap.                                                          |
| Suite identifier | `P-256/HKDF-SHA-256/AES-256-GCM`, bound into the AAD.                                                                                                  |

`context` carries the role pair: `self` for the first-device self wrap,
`enrollment` for a trusted device wrapping to a pending device, and `rotation`
for a member wrapping the new epoch to the roster. The sender and recipient
identifiers and public keys say which side holds which role. A `self` wrap
requires equal sender and recipient keys. An `enrollment` wrap requires distinct
devices and distinct public keys, a pairing identifier, and a SAS binding. A
`rotation` wrap may be the rotating device's own record, so equal sender and
recipient is allowed there.

The wrap AAD carries `sas_transcript_binding`, never the SAS code hash. Only an
enrollment wrap has a non-empty binding. Every wrap for the same epoch has a
fresh ephemeral key and salt, so each has a distinct wrap key; a random 12-byte
nonce per wrap is sufficient and does not consume the change-payload budget.

### AES-KW rejection

AES-KW is removed from the design. Its Web Crypto parameter dictionary has no
additional-authenticated-data member, so it cannot bind the protocol version,
document, epoch, suite, both static public keys, the ephemeral public key, the
pairing identifier, or the SAS binding. The #203 spike measured the rejection:
adding `additionalData` and `epoch` members produced identical 40-byte output.
AES-KW also requires a multiple-of-8 wrapped key length, which is incidental for
a 32-byte DEK. A format with no context binding is exactly the drift this
contract exists to prevent.

### Two handles and rewrappable DEK recovery

| Handle                | Extractable | Usages               | Lifetime                                                           |
| --------------------- | ----------- | -------------------- | ------------------------------------------------------------------ |
| Document handle       | false       | `encrypt`, `decrypt` | Long-lived for the document and epoch; persisted as a `CryptoKey`. |
| Transient wrap handle | true        | `encrypt`, `decrypt` | Created for one wrapping operation and dropped in `finally`.       |

`crypto.subtle.wrapKey` requires an extractable source. The document therefore
keeps only non-extractable handles for normal use.

An authorized device needs rewrappable DEK bytes only when it enrolls another
device into retained epochs. It recovers them on demand:

1. It keeps its own wrap for each epoch it holds, locally and from the key-state
   resource.
2. Before wrapping, it calls `crypto.subtle.unwrapKey` on its own stored wrap
   with an intentionally extractable result handle. It holds the device private
   key and the envelope's ephemeral sender key, so the unwrap is available after
   a reload.
3. It wraps the recovered DEK only into an `enrollment` wrap, then drops the
   transient handle in `finally`.

A rotation never uses this path for the new epoch key. The rotating device
generates a fresh random DEK, wraps it to the survivor roster, and confirms it.
Recovered handles never become a successor epoch key.

No extractable key and no raw DEK bytes are persisted at rest. The loss matrix
is:

| Lost material                 | Consequence                                                                                    |
| ----------------------------- | ---------------------------------------------------------------------------------------------- |
| Device private key            | The device cannot unwrap any epoch wrap. It is dead and must register as a new pending device. |
| Stored wrap, private key kept | The device re-fetches its own wrap from the key-state resource and continues.                  |
| Private key and every wrap    | The device cannot recover the DEK. It must re-enroll through the trusted-device ceremony.      |

JavaScript cannot guarantee zeroization or garbage-collection timing. "Cleared"
means the reference was dropped.

Neither handle protects against XSS, malicious delivered JavaScript, a
compromised device, or plaintext at rest outside the encrypted payload.
Non-extractability blocks export, not use. Any script on the same origin can
call `crypto.subtle.decrypt` with the handle. The design protects against a
curious or faulty server and at-rest server storage, not against code the
application itself delivers.

## Canonical encodings

### Byte rule

Every canonical record is the UTF-8 encoding of one fixed-order JSON array.
Arrays are used because JSON object key order is not part of a JSON value and a
contract needs exactly one byte string per binding.

Validation happens before encoding:

- an object must contain exactly the listed keys: no missing key, no extra key;
- no field may be `undefined` or `null`, including inside a nested public key;
- strings are printable ASCII from a fixed alphabet, so Unicode normalization
  and lone surrogates cannot create a second encoding;
- numbers are nonnegative safe integers, so JSON cannot emit a fraction,
  exponent, `NaN`, or `Infinity`;
- only arrays, booleans, strings, and safe integers are accepted;
- the encoder re-walks the finished array and rejects any `null` or `undefined`
  element before `JSON.stringify` runs;
- arrays are copied element by element into fresh arrays, so a caller-supplied
  array with a custom `toJSON` or mutated prototype cannot serialize a different
  list from the one that was validated.

That last rule closes the #203 hazard: `JSON.stringify` turns an array hole, an
`undefined` element, or an `undefined` object member into `null`, which would
otherwise produce a second encoding for a missing value.

`packages/sync-contract/e2ee.mjs` is the single encoder. Inline per-application
encoders are rejected. Drift between two encoders is the exact failure this
binding exists to prevent: one side would authenticate bytes the other side
never produced, and the failure would surface as an unexplained tag error after
deployment. The browser and the Worker import the same module. Their tests read
the same fixture, and the fixture is never bundled. The browser build copies
`contract.mjs` today; #208 adds `e2ee.mjs` to the same
`scripts/build-sync-contract.mjs` copy step.

MAC-bearing wire records keep the MAC outside the MAC preimage. The encoder
functions return the preimage bytes. Validators require the MAC field and check
its length and canonical encoding. Server timestamps are not in any preimage.

### Records and arrays

`protocol` is `"tanikun-e2ee-v1"`. `pk` is `["P-256", x, y]` with unpadded
base64url coordinates.

| Record               | Canonical array                                                                                                                                                                                                                                                                                 | Used as                                 |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| Device id            | `[protocol,"device-id",pk]`                                                                                                                                                                                                                                                                     | SHA-256 input                           |
| Device recovery      | `[protocol,"device-recovery",account_handle,device_id,challenge]`                                                                                                                                                                                                                               | ECDSA-SHA-256 signature input           |
| SAS commitment       | `[protocol,"sas-commitment",document_id,pairing_id,role,device_id,pk,nonce]`                                                                                                                                                                                                                    | SHA-256 input                           |
| SAS reveal           | `[protocol,"sas-reveal",document_id,pairing_id,role,device_id,nonce]`                                                                                                                                                                                                                           | HMAC input under the SAS key            |
| SAS transcript       | `[protocol,"sas-transcript",document_id,pairing_id,new_device_id,pk_new,trusted_device_id,pk_trusted,new_nonce,trusted_nonce]`                                                                                                                                                                  | HMAC input for the code hash            |
| SAS binding          | `[protocol,"sas-transcript-binding",document_id,pairing_id,new_device_id,pk_new,trusted_device_id,pk_trusted,new_nonce,trusted_nonce]`                                                                                                                                                          | HMAC input for the public binding       |
| Wrap AAD             | `[protocol,"key-wrap",suite,document_id,key_version,context,sender_device_id,pk_sender,recipient_device_id,pk_recipient,pk_ephemeral,pairing_id,sas_transcript_binding]`                                                                                                                        | AES-GCM additional data                 |
| Membership           | `[protocol,"membership",document_id,key_version,device_id,pk,role,approver_device_id,pairing_id]`                                                                                                                                                                                               | HMAC input under the membership key     |
| Confirmation         | `[protocol,"epoch-confirmation",document_id,key_version,device_id,pk,context,roster_hash,plaintext_cutoff_seq,plaintext_prefix_digest]`                                                                                                                                                         | HMAC input under the confirmation key   |
| Transition           | `[protocol,"epoch-transition",document_id,from_key_version,to_key_version,rotation_id,roster_hash_from,roster_hash_to,successor_key_commitment]`                                                                                                                                                | HMAC input under both membership keys   |
| Successor commitment | `[protocol,"successor-key",document_id,key_version,dek]`                                                                                                                                                                                                                                        | HMAC input under the old membership key |
| Roster               | `[protocol,"roster",document_id,key_version,[[device_id,pk,membership_mac],...]]`                                                                                                                                                                                                               | SHA-256 input                           |
| Sealed prefix        | `[protocol,"plaintext-prefix",document_id,plaintext_cutoff_seq,[change_id,...]]`                                                                                                                                                                                                                | SHA-256 input                           |
| Grant manifest       | `[protocol,"grant-manifest",document_id,pairing_id,round,base_key_version,base_rotation_id,base_roster_hash,proposed_roster_hash,new_device_id,pk_new,trusted_device_id,pk_trusted,sas_transcript_binding,wraps,memberships,confirmations,base_memberships,base_confirmations,base_transition]` | HMAC input under the grant key          |

`wraps` entries are `[key_version, pk_ephemeral, hkdf_salt, nonce, wrapped_key]`
in ascending `key_version`. The header supplies the document, sender, recipient,
`enrollment` context, pairing identifier, and SAS binding for every wrap, and
every verifier rebuilds the wrap AAD from those header fields. `memberships`
entries are the full wire fields `[document_id,key_version,device_id,pk,role,
approver_device_id,pairing_id,mac]` in ascending `device_id`. `confirmations`
entries are `[document_id,key_version,device_id,pk,context,roster_hash,
plaintext_cutoff_seq,plaintext_prefix_digest,mac]` in ascending `device_id`. The
membership and confirmation device sets must be equal.

The canonical array order is fixed and is the single order the encoder, the
fixture, and every implementation use: header fields, `wraps`, proposed
`memberships`, proposed `confirmations`, `base_memberships`,
`base_confirmations`, then `base_transition`. In particular
`base_memberships` precedes `base_confirmations`.

The manifest pins the mutable base at approval. `base_memberships` is the base
epoch's membership set, byte for byte, in ascending `device_id`.
`base_confirmations` is the matching base confirmation set, one per base member,
under `base_roster_hash`. Every proposed confirmation's cutoff and digest must
equal the authenticated base confirmation values, because one sealed prefix
spans both sets. The proposed `memberships` set must contain every base
record byte-equal, including an earlier enrollee's original non-empty pairing
id, plus exactly the new device's `enrolled` record for this pairing. The
proposed `confirmations` set must be exactly the proposed roster under
`proposed_roster_hash` with `context: "enrollment"`. The encoder enforces those
set and byte-equality rules, so a different base read cannot be substituted
later. `base_transition` is the immutable transition entering
`base_key_version`. It is the empty array `[]` when the base is epoch 1. For a
rotated base it is exactly the nine-element array
`[document_id,from_key_version,to_key_version,rotation_id,roster_hash_from,roster_hash_to,successor_key_commitment,mac_from,mac_to]`
with `from_key_version = base_key_version - 1`,
`to_key_version = base_key_version`, and the header rotation id. Those inner
elements are the transition wire fields; the nested tuple carries no protocol or
purpose label and no nested array. Its two MACs and successor-key commitment are
verified under the from and to epoch keys. `round` is 1 through 3 and binds the manifest to the pairing round.

Roster members are sorted by `device_id` in ascending ASCII order, with no
duplicate. The sealed-prefix `change_id` list is in ascending sequence order and
its length equals the cutoff.

### Domain-separated HKDF info

HKDF `info` is UTF-8 of these arrays. The array carries the same values as the
issue #204 `domain || document || epoch || purpose` shorthand: protocol,
purpose, document, and epoch (or pairing). The fixed array elements remove the
concatenation ambiguity of the shorthand. The record labels and key labels are
distinct, so a MAC preimage can never equal key-derivation input. The four
labels from the #203 era are reconciled in
[Handoff reconciliation](#handoff-reconciliation).

| Key              | Info array                                              |
| ---------------- | ------------------------------------------------------- |
| Wrap key         | `[protocol,"wrap",document_id,key_version]`             |
| Membership key   | `[protocol,"membership-key",document_id,key_version]`   |
| Confirmation key | `[protocol,"confirmation-key",document_id,key_version]` |
| SAS key          | `[protocol,"sas-key",document_id,pairing_id]`           |
| Grant key        | `[protocol,"grant-key",document_id,pairing_id]`         |

The subkeys are derived as follows:

- `membership_key = HKDF-SHA-256(ikm = DEK, salt = 32 zero bytes, info = membership info, 32 bytes)`.
- `confirmation_key = HKDF-SHA-256(ikm = DEK, salt = 32 zero bytes, info = confirmation info, 32 bytes)`.
- `wrap_key = HKDF-SHA-256(ikm = ECDH(ephemeral private, recipient public), salt = envelope salt, info = wrap info, 32 bytes)`.
- `sas_key = HKDF-SHA-256(ikm = ECDH(new static private, trusted static public), salt = 32 zero bytes, info = SAS info, 32 bytes)`. Both sides derive the same key because they hold their own static private key and the other static public key.
- `grant_key = HKDF-SHA-256(ikm = ECDH(new static private, trusted static public), salt = 32 zero bytes, info = grant info, 32 bytes)`.

The browser calls ECDH `deriveBits` for 256 bits (32 bytes) and passes that
buffer as the HKDF `ikm`. The HKDF output is 32 bytes, imported as a
non-extractable HMAC key or AES-256-GCM wrap key as the step requires.

Membership and confirmation subkeys are derived through the same transient
extractable handle and may be cached as non-extractable HMAC keys. Verifying a
membership or confirmation therefore never needs a persistent extractable key.

A zero HKDF salt is a fixed public value here. The input keying material is
already a uniform 32-byte secret, and the domain-separated `info` supplies the
separation. No salt reuse can mix two purposes.

### Golden fixture

`docs/contracts/e2ee-v1.json` pins, for every record:

- the input record;
- the exact canonical UTF-8 text;
- the same bytes as base64url;
- the SHA-256 of those bytes;
- for MAC-bearing records, the full wire record including the MAC;
- the synthetic keys that make every fixture MAC and commitment reproducible;
- the SAS code hash, transcript binding, six-digit code, and `XXX XXX` display;
- the device-recovery preimage vector and its raw ECDSA signature byte format;
- both grant manifests and their MACs;
- the derived device identifier and roster and prefix digests;
- epoch-1, enrolled, paused, and rotated key state, an empty sealed prefix, and
  all five HKDF `info` byte strings;
- rejections that must fail `malformed_request`.

The fixture keys are valid P-256 points generated for the fixture; the test
imports every one through the platform API and recomputes every device id. The
nonces, salts, wrapped bytes, and timestamps are synthetic constants. They pin
encoding, not a live cryptographic transcript.

The test fails if a fixture vector is missing or unmapped, so a new record
without an encoder cannot silently skip the golden check. It enumerates every
negative case: missing field, `undefined`, `null`, wrong type, extra field,
out-of-range epoch or counter, non-ASCII string, non-canonical base64url, invalid
role and pairing combination, unsorted or duplicate roster, mixed grant sets, a
custom array serializer, and inconsistent key state.

## Pairing and the SAS ceremony

### Reservation, pinning, and state

- The new device registers `pending` and reserves a pairing first with
  `POST /pairings`. The server returns a 16-byte pairing identifier (22
  base64url characters) and state `reserved`. Reserving before the commitment
  exists fixes the identifier that the commitment will include.
- The new device then commits `SHA-256(encodeSasCommitment(new))`, including the
  reserved pairing identifier, its device id, key, and a fresh 32-byte nonce.
- The trusted device fetches the pairing, checks that the commitment's device id
  and public key match the registered pending device, pins the full participant
  tuple and the new commitment locally, and only then uploads its own
  commitment. The new device verifies the trusted commitment and pins the peer
  tuple before it reveals.
- A side refuses to reveal unless the peer commitment it pinned is unchanged. A
  changed peer key, commitment, role, pairing id, or document is
  `sas_mismatch` and burns the pairing immediately. It is not one of the three
  human attempts.
- Each browser refuses a parallel ceremony for the same `(document, new device)`
  and never auto-retries or auto-approves a comparison. A human rejection starts
  a new **round** under the same pairing identifier with fresh nonces and
  commitments, up to three rounds. A terminal failure, cancel, or expiry needs a
  new pairing identifier.
- Both browsers enforce the 10-minute expiry locally and delete pinned state on
  expiry. The server also checks server time at every transition.

State machine: `reserved`, `new_committed`, `trusted_committed`, `revealed`,
`approved`, `activated`, plus `expired`, `canceled`, `failed`, a per-round
`rejected`, and the terminal `failed_attempts`. A pairing row carries `round`
(1 through 3) and `attempts` (0 through 3). One live pairing exists per `(document, new device)`. A
second reservation while one is live fails `pairing_replayed`.

The new browser has two local states independent of the server row:
`awaiting_comparison` after the reveal and `staged` once an approved grant is
downloaded. A grant received before the user's local comparison is stored in
`grants` and never unwrapped.

Conditional transitions are: `reserved` to `new_committed`, then
`trusted_committed`, then `revealed`, then `approved`, then `activated`. A human
reject below three moves the row back to a fresh `reserved` round with
`attempts + 1` and clears commitments and reveals. Any nonterminal row can move
to `expired` or `canceled`. The third human reject moves it to
`failed_attempts`. A commitment, reveal, or pinned-tuple mismatch is reported by
the detecting browser through the cancel operation with reason `sas_mismatch`
(or `grant_unverified`); the server moves the row to the terminal `failed` state
and records the reason. It is not a human attempt and spends no additional
share; a reservation already made at approval stays spent and is not reclaimed.

Every pairing mutation and retry, including commit, reveal, reject, approve, and
cancel, carries `expected_round`. The initial reservation creates round 1 and
therefore sends no expected round. The server compares `expected_round` to the
live row before any state change. Cancel also carries `reason`, one of `user_cancel`,
`sas_mismatch`, or `grant_unverified`; the last two move the row to `failed` and
record the reason without charging an attempt or an additional share. A
reservation already made at approval stays spent and is not reclaimed. A delayed or replayed request from an earlier round fails
`pairing_round_stale` with no state change, no attempt, and no share. The reject
request also carries `reject_id`. The server stores each committed reset with
`(pairing_id, from_round, to_round, reject_id)`. An exact reject retry with the
same `reject_id` and the old `expected_round` returns the recorded reset with
`200` before the stale-round fence; any other old-round mutation is
`pairing_round_stale`. The server order is admission, exact reject read-back,
stale-round fence, then the mutation. The non-rejecting participant reads the
pairing status (`state`, `round`, `attempts`, and `last_reset` with from round,
to round, and reject id) and only after observing the reset clears its pins,
gate, and staged grant and starts the new round. Local
consent is stored as `(pairing_id, round, sas_transcript_binding)` and a grant
from another round cannot use it. Only a successful server round-reset response
authorizes the browsers to clear their pins and start the new round; a local
"compare again" action only requests that reset. A round reset, cancel, or expiry clears the
new device's local comparison gate, its `awaiting_comparison` and `staged`
states, and deletes any staged grant, so an earlier round's gate can never
unlock a later round's grant.

### Two-round commit and reveal

1. The new device reserves the pairing, generates a 32-byte nonce, commits, and
   displays the pairing identifier.
2. The trusted device fetches, verifies, pins, and commits its own nonce
   commitment.
3. Both sides reveal their nonce and
   `HMAC-SHA-256(sas_key, encodeSasReveal(role))`. Each side verifies the other's
   commitment against the revealed nonce and verifies the reveal MAC. A mismatch
   fails `sas_mismatch` and burns the pairing.
4. Both sides compute `sas_key`, then two separate values:
   - `code_hash = HMAC-SHA-256(sas_key, encodeSasTranscript(...))`, used only for
     the six-digit code;
   - `transcript_binding = HMAC-SHA-256(sas_key,
     encodeSasTranscriptBinding(...))`, the public binding stored in the wrap AAD
     and grant.
     The code is the first 128 bits of `code_hash` modulo `10^6`, displayed as
     `XXX XXX` on both devices. The code hash is never uploaded or stored.
5. The user compares the displays. The trusted device confirms and is the only
   side that authorizes the grant; the new device may never authorize itself.
   The new device also records a local "compared and confirmed on the trusted
   device" action. That action is a local gate, not an authorization, and is
   never sent as authority. A grant that arrives before it is staged only and is
   never unwrapped.
6. The trusted device verifies every retained epoch and uploads the grant
   manifest and MAC. After its local confirmation, the new device verifies the
   grant MAC, reads the frozen grant snapshot and the closed historical epoch
   pages, unwraps the wraps, verifies the chain, roster, terminal transition,
   sealed prefix, and sample changes, and then activates.

The SAS key is static-static ECDH between the two device keys. The relay can
reconstruct the canonical transcript _input_ bytes, the binding input bytes, and
the wrap AAD field bytes from the public fields it relays. It cannot compute the
SAS key, the code hash, the six-digit code, `transcript_binding`, the grant key,
the grant MAC, the wrap key, the DEK, the membership or confirmation keys, or
plaintext. It receives `transcript_binding` and the grant MAC as opaque fields;
it cannot forge either. The control that stops a substituted wrap is the human
comparison on the trusted device. The binding and grant MAC make a substitution
that skips comparison fail closed.

### Exact parameters

| Parameter             | Value                                                                                                                |
| --------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Code                  | 6 decimal digits, about 20 bits, `10^6` values, displayed `XXX XXX`.                                                 |
| Derivation            | 128-bit big-endian prefix of the code hash modulo `10^6`.                                                            |
| Bias                  | Below `2^-100`; not a security parameter.                                                                            |
| Expiry                | 10 minutes from reservation, checked locally and by the server at every transition.                                  |
| Active pairings       | One per `(document, new device)`.                                                                                    |
| Confirmation attempts | 3 human-reported rejections across at most 3 rounds, then `attempts_exceeded`; a cryptographic fault closes at once. |
| Creation rate limit   | 5 per 10 minutes per `(account, new device)` and 20 per hour per account.                                            |
| Approval rate limit   | 10 per hour per account.                                                                                             |
| State machine         | `reserved`, `new_committed`, `trusted_committed`, `revealed`, `approved`, `activated`, plus terminal failures.       |

A failed human comparison is reported by the trusted device through the pairing
reject operation. The server never learns whether the code matched; it records
that the trusted device reported a failure. If attempts remain, the server
increments `attempts` and resets the row to a fresh `reserved` round with a new
`round` number; both browsers clear the previous round's pins and produce new
nonces and commitments, so the next comparison uses a new code. The UI may offer
"compare again" up to three times; it never retries automatically. The third
report destroys the pairing with `attempts_exceeded`. A commitment or reveal MAC
failure, a changed pinned tuple, or any other cryptographic fault burns the
pairing immediately with `sas_mismatch` and is not charged as a human attempt.
The intended bound is one guess in `10^6` per independent, correctly compared
ceremony, and rate limits plus local pinning close the retry loop under the
honest-relay model.

Pairing failures use distinct codes. A changed commitment, reveal MAC, or pinned
peer tuple is `sas_mismatch`. A wrap for the wrong document or epoch, a manifest
that does not match the pinned participants, or a failed grant MAC is
`grant_unverified`. A revoked approver is `device_revoked`; a pending device
that tries an active action is `device_pending`; expiry, replay, and attempt
exhaustion use `pairing_expired`, `pairing_replayed`, and `attempts_exceeded`.

### Grant authentication

The trusted device uploads the complete ordered grant manifest defined in
[Canonical encodings](#canonical-encodings) and
`grant_mac = HMAC-SHA-256(grant_key, encodeGrantManifest(manifest))`.

The new device verifies `grant_mac` with its locally derived `grant_key`
**before** it unwraps any wrap or trusts any confirmation, membership, or
roster. This is the trust anchor that confirmations under candidate keys cannot
provide on their own, and it is essential on an empty log. The manifest binds
the base epoch, base rotation id, base roster hash, proposed roster hash, both
participants, the SAS binding, every wrap entry, the proposed membership set,
and the re-issued confirmation set. A relay that replaces a wrap and its
records together still fails the MAC.

The server validates the manifest structure with `e2ee.mjs`, the participant
and device identities, the one-wrap-per-epoch rule and retained-epoch cap, and
that the proposed membership set equals the stored base-epoch memberships plus
exactly the new device's `enrolled` membership, with every existing membership
byte unchanged. At approval it also compares the manifest's pinned base
memberships and base confirmations byte for byte with the committed base rows,
and rejects a cross-set cutoff or digest mismatch. Every **proposed** confirmation
uses `context: "enrollment"` and the same sealed prefix as the base set. A
committed **base** confirmation preserves its original authenticated context
(`self`, `rotation`, or `enrollment`) and is carried byte-equal; the approval
check never requires enrollment context for it. The Worker cannot verify the
MAC and does not try.

After the provisional unwrap, the recipient independently verifies every base
membership and base confirmation MAC under the base epoch keys and checks that
the base cutoff and digest equal the proposed set's values. It does not verify
those MACs against candidate bytes before it has a provisional key. Approval,
not activation, stores the manifest as an immutable grant snapshot.
The snapshot carries a server `grant_id`, the base values, the manifest bytes
and MAC, the proposed roster, and the expiry. An exact approved-grant retry
returns the stored snapshot without another nonce-share debit; a different
manifest for the same pairing fails `key_state_conflict` and is not stored. The
active-epoch nonce share is debited in the same approval batch, before any wrap
is readable, and is never reclaimed even if the grant is later removed.

### Pre-activation acceptance and grant-bound reads

The new device never uses a grant from the reveal alone. It stages the grant and
waits for the local user action described above. Before that action it may store
the manifest bytes, but it must not unwrap, verify a candidate DEK against
confirmations, activate, or append. The trusted device remains the only
authorizer; the local action only prevents a substituted peer or relay from
being used before the human has compared the displays on that browser.

After local confirmation and before activation, the new device verifies, in
this order:

1. the manifest MAC under its locally derived grant key, and the header `round`
   against its pinned `(pairing_id, round, sas_transcript_binding)`;
2. that the header matches the pinned ceremony and the manifest's own base
   fields: document, pairing, new and trusted device ids and keys, SAS binding,
   `base_key_version`, `base_rotation_id`, and `base_roster_hash`;
3. for every wrap, that its recipient AAD matches the caller's identifier and
   public key, the document, epoch, pairing identifier, and SAS binding, and
   that the DEK is unwrapped into a **provisional handle**; no provisional handle
   may encrypt, activate, or append yet;
4. with those provisional epoch keys, every proposed membership MAC and every
   proposed confirmation MAC, the recomputed proposed roster hash, and that the
   proposed membership set equals the byte-equal base memberships plus exactly
   the new device's `enrolled` membership;
5. every base membership MAC and base confirmation MAC under the base epoch
   keys, the recomputed base roster hash, the base confirmation set, and that
   every proposed confirmation's cutoff and digest equal the authenticated base
   values;
6. the epoch chain: for `base_key_version = 1`, the empty `base_transition`
   marker and the epoch-1 confirmation, with no transition MACs to check; for a
   rotated base, the `base_transition` entering `base_key_version` with
   `to_key_version = base_key_version`, the header rotation id, both MACs, and
   the successor-key commitment;
7. the historical closed-epoch memberships, confirmations, and transitions from
   the grant-bound pages under the provisional keys, and the terminal rotation
   identifier;
8. the sealed prefix from the authenticated base and proposed values;
9. its own confirmation, which is the empty-log proof, and one retained change
   per transferred epoch.

Only after every step succeeds may the device promote the provisional handles,
activate, or append. A failure at any step drops the provisional handles and
fails `grant_unverified`, `membership_unverified`, `transition_unverified`, or
`decrypt_failed`.

The manifest pins the complete mutable base: the base key state fields, the base
active-epoch memberships, and the base confirmations are carried in the
manifest and MAC'd by the grant key. The approved new device therefore never
reads those live rows; a concurrent activation or enrollment that reissues the
live active-epoch records cannot change what it verifies. Historical closed
epochs are immutable and are served by grant-bound epoch pages; the view returns
the caller's own wraps only and never another device's wraps. A pending device
has no access before approval. If the live base differs at activation, the
activation compare-and-set fails with `key_state_conflict` under the mapping in
[Errors, caps, and limits](#errors-caps-and-limits), and the staged grant is
discarded.

### Secret discipline

The server receives commitments, revealed nonces, public keys, device and
pairing identifiers, `transcript_binding`, the grant manifest and MAC, wraps,
memberships, confirmations, and transitions. It can reconstruct the public
canonical inputs, including the transcript fields and the wrap AAD fields,
because it relays every field. It never receives and cannot derive the SAS key,
the code hash, the six-digit code, the wrap key, the DEK, the membership,
confirmation, or grant keys, or the ECDH shared secret, and it cannot forge a
tag, the public binding, or the grant MAC. No flow
requests, requires, stores, or forwards PRF output.

## Enrollment scope and proof of key

### Retained epochs

Enrollment transfers every epoch in `1..active_key_version`, whether or not
that epoch still has a retained change. The transition chain needs each epoch's
membership key, and an epoch without a change is proved by its confirmation. The
set is bounded by the retained log, the 4096 retained-epoch cap, and the
rotation rate limit. The manifest validator enforces the cap before it walks the
wrap array, so a `4097`-epoch manifest fails `malformed_request` without a
partial parse. The order is ascending `key_version`, then ascending `device_id`
inside the manifest.

The grant contains one wrap for the new device for every retained epoch, the
base active-epoch membership and confirmation sets, the proposed active-epoch
membership set, and one re-issued confirmation per proposed roster member.
Historical closed epochs are immutable; their memberships, confirmations, and
transitions are served by grant-bound epoch pages and verified under the
transferred epoch keys.

### Prospective grant snapshot and CAS

Approval binds the base key state, the complete mutable base records, and the
proposed roster to one immutable grant:

- `base_key_version`, `base_rotation_id`, and `base_roster_hash` equal the key
  state the trusted device verified.
- `base_memberships` and `base_confirmations` are the live base active-epoch
  sets captured at approval, byte for byte and under `base_roster_hash`.
- `proposed_roster_hash` is the hash of the base roster plus exactly the new
  device, with the new device's `enrolled` membership.
- The proposed confirmation set is exactly the proposed roster, all under
  `proposed_roster_hash`, with the same cutoff and digest.
- `round` is the pairing round, and the grant MAC covers the complete ordered
  manifest.

The server serves the frozen grant snapshot from that immutable copy, never from
live tables. The manifest is one ordered body capped by the 4 MiB request
limit; at 4096 epochs with one wrap per epoch it is about 1 MiB. A manifest that
cannot fit fails `request_too_large` before approval.

Approval writes only the immutable snapshot, the base/participant check, and
exactly one active-epoch share debit in one batch. It writes no live
`device_key_envelopes`, membership, or confirmation row. The debit is
conditional on the active share count being below 64 and happens before any wrap
is readable. An exact approved-grant retry returns the same snapshot and spends
no second share; the share remains spent even if the grant later expires or is
deleted.

Activation compares and sets `base_rotation_id` and `base_roster_hash` against
the current key state in the same batch, rechecks that the base epoch is still
active, that the document is not paused, that the approver and new device states
still allow activation, that the grant snapshot is still the approved one, and
that the device credential digest matches. It then inserts the live wraps from
the snapshot, inserts the membership, replaces the epoch's confirmation set,
updates both roster-hash rows atomically, marks the device active, and consumes
the pairing and grant. The credential is checked and retained, never consumed.

A second approval against the same base epoch cannot commit: the first
activation changes the roster hash, so the second activation fails
`key_state_conflict` with the current state. The new device cancels the stale
pairing (or a failed activation marks it canceled or consumed) before it
reserves a new one; one live pairing per `(document, new device)` would
otherwise reject the retry with `pairing_replayed`. If a stale grant has already
delivered a wrap, the new device discards it and the grant; it never activates
or appends from it. Because approval wrote no live row, the stale wraps never
occupy the unique `(document, epoch, device)` slot the fresh grant needs.

### Proof of key

The proof of key is the ordered verification in
[Pre-activation acceptance](#pre-activation-acceptance-and-grant-bound-reads).
It uses only the frozen grant snapshot and the immutable closed historical
epoch pages; it never reads a live base row. Its step 9 is the empty-log proof
and the retained-change sample, so there is no second normative list: the own
confirmation succeeds even when no ciphertext exists, and one lowest-sequence
retained change per transferred epoch is decrypted and hashed to its
`change_id`.

Failure at any step fails `grant_unverified`, `membership_unverified`,
`transition_unverified`, or `decrypt_failed`, and the device never activates. A
trusted device that cannot recover every retained epoch key aborts with
`retained_epoch_missing`; it never enrolls a partial set.

### Idempotent activation

The activation route resolves the session and device credential first, then
runs an authorized immutable read-back branch **before** the pending-only
mutation gate. If the calling device is now `active` and the request carries the
same `pairing_id` and `grant_id` that activated it, the server returns `200`
with the current key state. It does not require `pending` and does not consume
anything again. The pairing and grant snapshot are retained for the read-back
window (the pairing expiry plus ten minutes) and then deleted. After that window,
an active device confirms success through the normal active-device key-state
read; the stale pairing and snapshot are gone.

A lost activation response therefore retries with the same credential and grant
and recovers. Two tabs that enroll the same device serialize on the pairing lock and
the account generation, and only one approval can win.

## Rotation, epoch transitions, and revocation

### Rotation predicate

A rotation allocates the next epoch and closes the current one. The request
carries `expected_active_key_version`, `expected_rotation_id`,
`expected_roster_hash`, `rotation_id`, the survivor device identifiers, the new
wraps, the new memberships, the new confirmations, and the transition.

The server applies one conditional batch:

- compare-and-set `(active_key_version, rotation_id, roster_hash)` against the
  key state;
- load the from-epoch memberships, require the survivor set to be a subset, and
  require every omitted member to be `revoked` and every survivor to be
  `active` at the moment of the batch;
- require the submitted new membership set to equal the survivor set, the
  submitted confirmations to equal that roster, and the submitted wrap recipient
  set to equal that roster too, with every wrap's `sender_device_id` equal to
  the caller; an omitted survivor wrap fails `roster_mismatch`;
- recheck the active-device count and the last-device acknowledgement in the
  same batch;
- insert the next epoch row, one wrap per survivor, the memberships,
  confirmations, and transition; reserve exactly one share per survivor;
  close the previous epoch; update both roster hashes, `active_key_version`,
  `rotation_id`, and the share count; clear both pause flags.

The rotating client must have verified every submitted membership locally
before it wraps. The Worker cannot observe that fact, and does not claim to. It
enforces the roster hash, the survivor set, the device states, and the count.
The client never falls back to the server roster and never wraps to a
server-supplied public key. A device present in the server roster without a
verified membership record aborts locally with `membership_unverified`.

A revocation that committed after the client prepared the rotation changed a
device state without changing the roster hash. The per-device state recheck
catches it and fails `roster_mismatch`; the client re-prepares excluding the
revoked device. A concurrent activation changes the roster hash and fails the
compare-and-set with `roster_mismatch`. A concurrent second rotation loses the
version/rotation-id CAS with `rotation_conflict` and leaves the first winner
fully committed.

A rotation retry is idempotent only for the exact committed batch. The server
stores the committed `rotation_id` and a hash of the committed rotation records
and wraps. A retry with the same `rotation_id` and byte-equal records returns the
committed state; the same `rotation_id` with regenerated wraps or records fails
`rotation_conflict`, so a client that regenerated its DEK cannot mistake an
ignored body for success. Rotation is rate limited to 5 per hour per document
with at least 60 seconds between committed rotations.

### Epoch transition and successor binding

`epoch_transitions` stores `document_id`, `from_key_version`, `to_key_version`,
`rotation_id`, `roster_hash_from`, `roster_hash_to`,
`successor_key_commitment`, `mac_from`, and `mac_to`. `mac_from` is HMAC-SHA-256
under the from-epoch membership key and `mac_to` is HMAC-SHA-256 under the
to-epoch membership key, both over the canonical transition array.

`successor_key_commitment = HMAC-SHA-256(from_membership_key,
encodeSuccessorKeyCommitment({document_id, key_version: to_key_version, dek}))`
over the exact new epoch DEK, with `key_version` pinned to the destination
epoch. `mac_from` covers the commitment. Every holder of the old epoch
unwraps the new DEK, recomputes the commitment under the old key it already
trusts, and rejects a mismatch with `transition_unverified`. A relay that
substitutes the successor key or its wraps cannot produce the commitment,
because it does not hold the old membership key.

`roster_hash_from` is checked against the closed from-epoch's final roster.
`roster_hash_to` is the to-epoch roster at rotation time and is authenticated by
`mac_to`; a later enrollment legitimately changes the active roster, so a client
must not require it to equal the current roster. This contract chooses the
successor-key commitment over a retained rotation-time roster snapshot. The
commitment binds the exact successor DEK to the old-epoch authorization; current
roster completeness comes from the confirmation-bound roster hash, not from a
historical snapshot. Current roster integrity comes
from the membership MACs and the roster-hash-bearing confirmations. A rotating
device's own membership record names itself as the approver; an enrolled
membership names a different active device.

### Revocation and cutover

Revocation is session-authenticated, device-credential-bound, CSRF-protected,
and requires recent auth. The request carries `revocation_id`, the target
device id, the expected `active_key_version`, `rotation_id`, and `roster_hash`,
and `acknowledge_unrecoverable` when the target is the last active device. For a
cutover it also carries `new_rotation_id`, the survivor device identifiers, the
new memberships, confirmations, transition, and one wrap per survivor with the
caller as sender. The target is excluded from the survivor set; a cutover that
includes it fails `roster_mismatch`. A revocation that commits a rotation counts
against the rotation rate limit and the 60-second spacing; a paused-only
revocation does not.

The batch commits the revocation and the cutover together:

- The revoked device receives no wrap for a new epoch.
- Its historical wraps remain, so it can still read what it already had.
- New appends require the new epoch.
- If a complete verified new-epoch rotation batch is available, the same
  transaction submits the rotation records and wraps with the target excluded
  and applies the same survivor predicate as a standalone rotation.
- Otherwise the same batch commits the revocation with `write_paused: true` and
  `pending_cutover: true`. Every **new** append then fails `write_paused` until a
  rotation completes; an exact-duplicate retry still recovers because it writes
  nothing.
- A revocation without cutover does not change the epoch's roster, membership
  records, confirmations, or roster hash. The rotation that clears the pause
  builds the reduced survivor set from current device states.
- While paused, approval and activation of a new device fail `write_paused`, and
  every new append fails `write_paused`. Rotation is the only state-changing key
  operation allowed.
- A stale expected epoch or rotation id returns `rotation_conflict`; a stale
  expected roster hash or survivor set returns `roster_mismatch`. A repeated
  `revocation_id` on an already revoked device returns the committed result.

A revoked device is denied appends of _decryptable_ changes, new-epoch wraps,
pairing creation and approval, rotation, and device management. Its only allowed
mutations are credential maintenance: renewing its current credential,
recovering with its recovery key, and replacing its recovery key under the same
proofs. The current credential authorizes the pending renew confirm; the
matching grace predecessor authorizes only the exact committed read-back of
that rotation and candidate. It
can still pull retained ciphertext, its own historical wraps, its
confirmations, and the authenticated key state. It can read historical ciphertext for the epochs it
held; it cannot read future epochs after a verified cutover. The append-poisoning
residual in [Device authority](#device-authority-and-the-device-blind-envelope)
still applies: a revoked profile with a signed-in account can inject an
undecryptable active-epoch row and cause the hard stop.

### Last-device policy

Revoking the last active device is rejected with `last_device_revocation` unless
the request sends `acknowledge_unrecoverable: true` under recent auth. A
last-device revocation never deletes key state, epochs, wraps, memberships, or
confirmations. Losing every device makes the document unreadable in Phase 6.
Authentication recovery is not document-key recovery.

### Checkpoint, historical transitions, and catch-up

The client persists `(active_key_version, rotation_id)` plus the last verified
roster hash and membership set for the active epoch. It rejects:

- a key state with a lower `active_key_version`;
- a key state with the same version and a different `rotation_id`;
- an active roster that removes or changes a device while the epoch stays the
  same. A legitimate same-epoch change is an enrollment, so the new roster must
  be a strict superset of the stored roster, with verified membership records.

Epoch 1 has no transition. Its checkpoint anchor is the device's confirmed
epoch-1 initialization or the authenticated grant, whose `rotation_id` is empty.
A transition whose `to_key_version` equals the checkpoint version must carry the
checkpoint's `rotation_id`. A historical transition below the checkpoint is
compared only with the previously verified transition for that `to_key_version`
if the client retained it; otherwise it must extend the contiguous chain from 1.
Historical transitions never advance the checkpoint and are never rejected
merely for carrying their own rotation identifier.

The checkpoint is persisted only after the terminal transition for
`active_key_version` (or the epoch-1 anchor) and the key state agree on the
version and rotation identifier. A client without local history has no rollback
evidence; it verifies the chain it receives and accepts the absence of freshness.

An offline device that missed an epoch pulls the key state, its wraps for every
retained epoch, and the missed transitions, and runs the general
epoch-acceptance rule before appending.
A device that cannot authenticate a transition stops with
`transition_unverified`, keeps its cursor, and does not append.

### Rotation, revocation, and key-state routes (#222)

Two session-mode routes expose the transactions above. Both require the Phase 6
gate, the exact Origin, a live session, the account-scoped
`X-Tanikun-Device` credential, and CSRF, and only an active device may call
them. The Worker keeps the repository's caller-authority, compare-and-set,
roster, ledger, rate-limit, and commit checks; a route never re-authorizes a
request on its own. A revoked or pending caller is rejected before the request
body is parsed, so a malformed body or media type cannot mask the state denial.

| Method | Path                                      | Recent auth | Rate limit                                                 |
| ------ | ----------------------------------------- | ----------- | ---------------------------------------------------------- |
| POST   | `/api/v1/sync/documents/{id}/rotations`   | no          | 5 per hour per document; 60 seconds minimum spacing        |
| POST   | `/api/v1/sync/documents/{id}/revocations` | yes         | A cutover counts as a rotation; a paused-only one does not |

- The rotation body is `expected_active_key_version`, `expected_rotation_id`,
  `expected_roster_hash`, `rotation_id`, `roster_hash`, `survivors`, `wraps`,
  `memberships`, `confirmations`, and `transition`. It never carries a
  revocation or a membership change.
- The revocation body is `revocation_id`, `device_id`,
  `expected_active_key_version`, `expected_rotation_id`,
  `expected_roster_hash`, optional `acknowledge_unrecoverable`, and an optional
  `cutover` with its own `rotation_id`, `roster_hash`, `survivors`, `wraps`,
  `memberships`, `confirmations`, and `transition`. Without `cutover` the
  request commits the intentional `write_paused` + `pending_cutover` fallback.
- Success is `200` with the committed result. A rotation returns `key_state`,
  `epoch`, `wraps`, `memberships`, `confirmations`, and `transition`; a
  revocation returns `device`, `key_state`, an optional `epoch`, and `cutover`
  (`null` for the paused-only fallback).
- Idempotency: the same `rotation_id` with byte-equal records, or the same
  `revocation_id` with a byte-equal body, returns `200` with
  `status: "read_back"`. A regenerated payload under the same identifier is
  `409 rotation_conflict`, or `409 roster_mismatch` for a revocation whose
  target is already revoked. A concurrent rotation loser is
  `409 rotation_conflict` with the current `key_state`; a compare-and-set
  roster conflict, and an active caller that is not a member of the expected
  epoch, are `409 roster_mismatch` with the current `key_state`. A plain
  survivor-set, membership-set, or wrap-set mismatch raised by the transaction
  predicate does not add the current `key_state`. A conflicting or malformed
  request leaves `key_state`, epochs, roster, wraps, records, and pause flags
  byte-identical.
- Revoking the last active device is `409 last_device_revocation` unless the
  body sends `acknowledge_unrecoverable: true`; the refusal deletes nothing.
- A second paused-only revocation while the document is paused is
  `409 write_paused`; it cannot ride the existing pause to revoke another
  device.
- A revoked caller is `403 device_revoked`, a pending caller is
  `409 device_pending`, and a missing, mismatched, or expired credential is
  `403 device_session_invalid`. None of them writes a row. The revocation batch
  re-checks the authenticated caller's active membership in the expected epoch
  as a guard of the same D1 batch, so a caller revoked between admission and
  commit fails `device_revoked` (or `device_pending`) and an active caller that
  is not in that epoch fails `roster_mismatch` with the current `key_state`,
  without any write. The paused-only preflight resolves the same caller
  authority before it reads the target, so a caller that lost membership never
  receives a target-state code.
- A closed gate is the active mode's ordinary unknown-route `404`, with the
  same Origin and CORS handling.

`GET /api/v1/sync/documents/{id}/key-state` accepts an opt-in epoch page:

| Query               | Meaning                                                                                      |
| ------------------- | -------------------------------------------------------------------------------------------- |
| `after_key_version` | Ascending epoch cursor; `0` starts at epoch 1.                                               |
| `limit`             | Epochs per page, `1` through `16`; default `16`.                                             |
| `snapshot`          | The opaque chain pin carried by `page.next`; required when `after_key_version` is above `0`. |

The response keeps `key_state`, `cursor`, `caller`, `epochs`, `wraps`,
`memberships`, `confirmations`, and `transitions`. When at least one paging
query parameter is present it also adds
`page: {after_key_version, limit, next, has_more}`, and a page contains only its
own epochs, those epochs' memberships, confirmations, and transitions, and the
caller's wraps for that epoch range, so following `page.next` reconstructs the
complete chain without one oversized response. A request with no query keeps the
legacy response: every retained epoch, the caller's wraps for every epoch, and
every transition, still bounded by the 8 MiB response cap. An existing client
that reads `epochs` and `wraps` directly therefore keeps working beyond 16
epochs; paging is never implicit.

The cursor pins `(active_key_version, rotation_id, roster_hash, write_paused,
pending_cutover)`. A rotation, an activation, and a revocation write every
pinned field in the same batch as the epoch, roster, or pause rows they change.
The server reads the pin before and after assembling a page, so a concurrent
commit makes the page fail closed with `409 key_state_conflict` and the current
`key_state`, and the client reloads from `after_key_version=0`. It never
returns a torn chain, and a continuation without its pin is
`400 malformed_request`. Per-epoch `change_count` and the server `updated_at`
are not part of the pin: they are statistics, not chain identity.

## Append, retry, supersession, and the outbox

### Evaluation order

The Worker evaluates an append in this order, and the first match wins:

1. `[both]` Structural envelope validation, AAD equality, base64, nonce
   length, and payload length.
2. `[both]` ADR-0013's existing log-integrity and gap guard. It runs first
   inside the atomic batch and applies to an all-duplicate batch too. A gap is
   `409 log_gap` and consumes no sequence.
3. `[session]` No key state: `key_not_initialized` for **every** append,
   including a byte-equal legacy replay or a `none` duplicate. The session log
   is read-only until key state exists.
4. `[both]` An envelope byte-equal to a committed row for the same
   `(document_id, change_id)` is a no-write duplicate and returns `200` at any
   epoch, including a committed `none` row and a row from a retired epoch.
5. `[both]` A different envelope for a committed `change_id`:
   `change_conflict`. This wins over the phase-policy errors below, so a
   retired-epoch same-ID mismatch is still a conflict.
6. `[session]` A `none` envelope: `plaintext_not_allowed`, even at or below the
   cutoff. A `none` row is read-only history; only a byte-equal duplicate
   succeeds.
7. `[session]` `write_paused`: `write_paused` for a new row.
8. `[session]` An epoch with no row or above the active epoch: `epoch_unknown`.
9. `[session]` A closed epoch: `epoch_superseded`.
10. `[session]` A distinct change reusing `(document_id, key_version, nonce)`:
    `nonce_reuse`.
11. `[session]` The hard append cap is checked in the same atomic batch against
    the new-row count: `change_count + new_count` must stay at or below `2^30`,
    otherwise `epoch_budget_exhausted` and no write.
12. `[both]` Write.

Dev-bearer mode runs only the `[both]` steps. ADR-0013's structural, gap,
duplicate, same-ID conflict, sequence, and batch rules apply unchanged, and a
new `crypto_algorithm: none` envelope with `key_version = 0` succeeds even when
no Phase 6 key state, epoch row, share, or pause flag exists. ADR-0014's local
gate also continues to accept a structurally valid AES envelope. Dev-bearer
never runs a session key-state, pause, epoch, nonce, share, or budget policy.

The exact-duplicate rule intentionally precedes the epoch and pause checks,
because a lost append response must reconcile without writing bytes. It cannot
change a row and grants no new authority. A mixed batch fails whole and consumes
no sequence.

A revoked device cannot be identified on the append wire. It is stopped by the
epoch rule and by not holding the new epoch key. Device-identified resources
return `device_revoked`.

### Outbox and supersession

- The client persists the finished encrypted envelope before upload and retries
  those exact bytes. It never re-encrypts the same change under a new nonce.
- A failed planner commit cannot discard the pending copy.
- A lost append response is retried with the saved envelope.

Supersession after a rotation:

1. A client holding an uncommitted old-epoch envelope pulls and authenticates
   first. It never re-encodes while offline.
2. If the same `change_id` is present in the pulled log, the client drops the
   local pending copy only after its local planner commit succeeds.
3. Otherwise it re-encodes the same change bytes under the active epoch and
   atomically replaces the outbox entry.
4. This is bounded to one re-encode per pending change per epoch transition.

### Legacy plaintext outbox

A preexisting plaintext outbox entry is reconciled only after the client has
pulled and authenticated the **entire** sealed prefix `1..cutoff`, across every
page, and stored the verified `sequence -> change_id` map for that range. The
digest is a cross-check, not the membership test: a stored digest alone cannot
answer whether a legacy `change_id` is in the prefix, so a missing map is
rebuilt by re-pulling from `0`, never inferred from the digest.

Staging uses a separate staging cursor in `tanikun-e2ee`. A replay from `0`
never resets or bypasses the merged cursor or the observed high-water; the
normal pull resumes from the existing merged cursor after reconciliation. A
client with an existing cursor cannot skip staging; it must already hold the
verified map for `1..cutoff`, otherwise it stages from `0`.

ADR-0013's observed high-water rule still applies on every staged response. The
client persists the response's higher `cursor` in the separate observed
high-water before it validates the page, merges anything, or issues the next
network request. A later bad page with a higher cursor therefore leaves that
evidence in storage while the merged cursor, planner, outbox, and staging map
stay unchanged. A subsequent regressed response is detected by the same
high-water check and stops sync. A later-page or digest failure reports
`plaintext_prefix_mismatch` without discarding the high-water evidence.

For each legacy entry:

- If its `change_id` is in the verified prefix, the entry already committed.
  Drop it only after the successful local planner commit; never re-encode it.
- If the change no longer exists locally, drop the entry and report the count.
- Otherwise re-encode the same change bytes under the active epoch in an atomic
  replacement.

Legacy plaintext bytes are never uploaded, and the planner is never silently
reset. Response loss, a failed local commit, and a mismatch on a later prefix
page each have a fixture in #208.

## Plaintext cutover

### Sealed prefix

At epoch-1 initialization the client records inside the authenticated key state:

- `plaintext_cutoff_seq = S`, where `S` is the document's `last_seq` at the
  epoch-1 CAS;
- `plaintext_prefix_digest = SHA-256(encodePlaintextPrefix(...))` over the
  retained `change_id` values at sequences `1..S`, ascending.

Both values are bound into every epoch confirmation. A client accepts a
`crypto_algorithm: none` row only when
`server_sequence <= plaintext_cutoff_seq` and the digest it recomputes over the
staged prefix `1..cutoff` equals the digest in the MAC-verified confirmation. A
mismatch fails `plaintext_prefix_mismatch`. Any other `none` row, including a
post-cutover row, fails `plaintext_not_allowed`. Neither failure advances the
merged cursor or overwrites the local planner.

Until key state exists, a session-mode log is read-only: every new append fails
`key_not_initialized`, and pull remains available so the first device can seal
the prefix. After key state exists, an append requires key state whose
confirmation the client has verified locally; an unverified confirmation fails
`key_not_confirmed` client-side.

The Worker also fails closed. A session-mode pull that would return a `none` row
above the stored cutoff fails `plaintext_not_allowed` for that page instead of
skipping the row, because skipping would create a false gap. A session-mode
append of `none` fails `plaintext_not_allowed` unless it is a byte-equal
duplicate, which writes nothing.

Data already disclosed remains disclosed. The cutover stops future plaintext
storage and binds the retained prefix; it does not make disclosed history
confidential again.

### Why a fresh encrypted document is not the cutover

`documents.owner_id` is UNIQUE. A new `document_id` for encryption would either
abandon the retained rows, which only Phase 7 garbage collection could remove,
or break the one-document-per-owner invariant that ADR-0013's bootstrap,
ownership resolution, and foreign `404` rely on. Rewriting committed envelopes
in place would break the immutability and change identity that ADR-0013's
duplicate, conflict, and replay rules depend on. The sealed-prefix cutover keeps
one document, one log, and one immutable history.

## API compatibility

Rejecting session-mode `none` and requiring key state is **not** an
`/api/v2` change.

- The envelope shape, field set, algorithm set, AAD, and idempotency rules are
  unchanged.
- The change narrows the accepted set for one closed mode. The dev-bearer mode
  keeps `none`, and the envelope validator stays mode-blind.
- The same first-party client ships both sides, and #208 adds two-way downgrade
  tests: a session client rejects `none`, and a dev-bearer client keeps working.
- ADR-0013's version rule targets breaking field, algorithm, or semantic wire
  changes. This is a mode policy change on an unchanged wire type.

This exception must be reopened if Phase 8 enables public session sync with
another client, or if any envelope field, AAD element, or algorithm value
changes.

ADR-0013's envelope table carries a dated amendment note on the
`crypto_algorithm` row. Its historical evidence is not rewritten.

## Nonce budget and payload limits

### NIST bound and allocation

NIST SP 800-38D Section 8.2.2 covers the random 96-bit IV construction this
contract uses. Section 8.3 caps authenticated encryption invocations with one
key at `2^32` for that construction. That is an aggregate bound over every
device and every invocation that never reaches the Worker.

| Quantity                     | Value                     | Rule                                                                         |
| ---------------------------- | ------------------------- | ---------------------------------------------------------------------------- |
| Aggregate bound per key      | `2^32` invocations        | NIST SP 800-38D Section 8.3.                                                 |
| Budget scope                 | `(document, key_version)` | One DEK per epoch, shared by every holder.                                   |
| Per-device nonce share       | `2^24`                    | Each device that can encrypt in an epoch never exceeds its share.            |
| Maximum active-epoch shares  | `64`                      | Only the active epoch, the one a device can still encrypt under.             |
| Active allocated aggregate   | `2^30`                    | `64 * 2^24`, four times below the NIST bound.                                |
| Server accepted-append cap   | `2^30`                    | `document_epochs.change_count` never exceeds the active allocated aggregate. |
| Operational rotation trigger | `805306368`               | Three quarters of the cap; rotation is required before the cap.              |

### Share reservation and closed epochs

A share is durable and is reserved before any usable **active-epoch** wrap can
leave the relay:

- Approval reserves exactly one active-epoch share and zero historical shares in
  the same batch that stages the immutable grant snapshot. If the active epoch
  is already at 64 shares, approval fails `epoch_budget_exhausted` before any
  wrap is readable. Activation later inserts the live wraps; the staged wraps
  never occupy a live slot.
- Rotation reserves one share per new-epoch wrap in the rotation batch, capped
  at 64.
- A reserved share is never reclaimed, including after cancellation, expiry,
  grant rejection, revocation, or cleanup.
- A wrap for a **closed** epoch is read-only for the recipient. No device
  encrypts new changes under a closed epoch: the client refuses to encrypt
  unless `key_version = active_key_version`, and the Worker rejects a
  closed-epoch append with `epoch_superseded`. A closed-epoch wrap therefore
  consumes no nonce share. This removes the accidental 64-device lifetime
  ceiling while keeping the active-epoch aggregate at `2^30 < 2^32`.
- The NIST bound is an honest-client bound. A revoked or hostile holder can
  always invoke a key it holds offline, but it can already read that epoch's
  plaintext, so such an invocation does not add confidentiality loss. Honest
  invocations under a closed epoch were counted by that epoch's shares while it
  was active, and honest clients stop encrypting at cutover.

A device consumes its share by incrementing a persisted counter before every
encryption, including uploads that later fail, change, or never reach the
Worker. The counter identity is `(account handle, normalized API origin,
document_id, key_version)`. It is created at `0` exactly once when the device
first stores that epoch's private key handle and the matching share claim, which
records the epoch, the claim, a persisted high-water, and a first-use marker. A newly enrolled device
has no claim for the epoch it just received, so it creates a fresh counter at
`0`; `nonce_counter_lost` applies only when a claim already exists and the
counter is missing or restored backwards. Concurrent tabs update the counter and
claim in one IndexedDB transaction.

The counter is monotonic and is never shared across epochs. It is not
independently rollback-resistant: a full IndexedDB snapshot restore can restore
the high-water together with the counter, so the guarantee is bounded to
uninterrupted honest storage. On known loss, partial restore, or a suspected
rollback, the device stops with `nonce_counter_lost`, keeps the planner and
outbox, and requires a confirmed rotation to a new epoch before any further
append. A fresh device identity replaces a lost device only after that rotation;
it does not continue the suspect epoch, because the old counter's evidence is
gone. Re-enrolling the same device identity under the same key also does not
justify a fresh counter. The 12-byte IV is random per encryption from the platform CSPRNG;
the counter is accounting, not a deterministic IV.

A device refuses to encrypt at its share with `epoch_share_exhausted`; the
server refuses a 65th active-epoch wrap and an append at `2^30` with
`epoch_budget_exhausted` and requires an immediate rotation.

A random-IV collision cannot be detected by the counter. If the Worker returns
`nonce_reuse`, or the client otherwise suspects a collision or a restored
counter, the client stops using that epoch, preserves the pending change and
local plan, and requires an authenticated rotation. It never retries the same
nonce. Rejecting the second append cannot undo the exposure of the first, so the
collision is treated as a compromise signal for the epoch. A restored counter
can reuse an IV without any server signal; the same stop-and-rotate rule
applies.

### Payload and size limits

| Quantity             | Value               | Consequence                                                          |
| -------------------- | ------------------- | -------------------------------------------------------------------- |
| Plaintext per change | `262128` bytes      | Ciphertext plus 16-byte tag stays at the 262144 decoded payload cap. |
| Decoded payload      | `262144` bytes      | ADR-0013's 256 KiB limit.                                            |
| Base64 payload       | `349528` characters | Below the request body cap.                                          |
| Request body         | 4 MiB               | ADR-0013 limit; at most 20 envelopes per append.                     |
| Response body        | 8 MiB               | ADR-0013 limit, also applied per enrollment page.                    |
| Append batch         | 20 envelopes        | ADR-0013 limit.                                                      |
| Pull page            | 100 changes         | ADR-0013 limit.                                                      |
| Grant manifest       | 4 MiB request cap   | At most one wrap per retained epoch and 10 roster records.           |

A plaintext above `262128` bytes is rejected locally with `payload_too_large` and
is never uploaded, so it never becomes an HTTP 413. The `413 request_too_large`
response is the backstop for an oversized ciphertext or an oversized batch that
a nonconforming client submits. The oversized change stays editable and local;
it is never truncated, split at the envelope layer, or uploaded in part.
Splitting an oversized change belongs to an Automerge or snapshot decision, not
this envelope.

### Padding interaction

Phase 6 adds no padding. If a later revision adds it:

- padding bytes live inside the plaintext, so content plus padding must stay at
  or below `262128` bytes;
- a fixed bucket or a length-prefixed inner framing keeps the envelope and AAD
  unchanged and is therefore not wire-breaking;
- a padding length field in the envelope would change the envelope shape and
  require an envelope version, a new fixture case, and a new contract decision;
- padding hides exact length up to the bucket, not the bucket, and does not hide
  `change_id`, sequence, or timing.

## Errors, caps, and limits

Every new route uses `{"error":{"code":"CODE"}}`. Except for the reused envelope,
authorization, and transport codes, every Phase 6 code below applies only in
session mode; dev-bearer never runs Phase 6 key-state, epoch, nonce, share, or
budget policy. `429` adds `Retry-After`,
`405` adds `Allow`, and `403` auth failures reuse the Phase 5 auth envelope.
`key_state_conflict` and `rotation_conflict` add the current `key_state` object
as a top-level member; `cutoff_conflict` adds the current `cutoff` integer. No
error echoes a key, nonce, AAD value, pairing code, token, or planner value.

| Code                        | Layer       | HTTP | Condition                                                                                                                                                                                                                   | Client action                                                                         | Test owner             |
| --------------------------- | ----------- | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ---------------------- |
| `plaintext_not_allowed`     | Worker      | 409  | Session-mode new `none` append, or a pull page with a post-cutoff `none` row.                                                                                                                                               | Encrypt the change; never upload plaintext.                                           | #208, #212             |
| `plaintext_prefix_mismatch` | Client only | n/a  | Staged sealed-prefix digest differs from the MAC-verified digest, including a later page.                                                                                                                                   | Stop; keep cursor, planner, and outbox; report history mismatch.                      | #208, #212             |
| `key_not_initialized`       | Worker      | 409  | Any new session append before epoch-1 key state exists.                                                                                                                                                                     | Initialize key state, then retry.                                                     | #208                   |
| `key_not_confirmed`         | Client only | n/a  | Local epoch confirmation has not been verified.                                                                                                                                                                             | Verify the confirmation before appending.                                             | #208                   |
| `key_state_conflict`        | Worker      | 409  | Another device won epoch 1, an activation base is stale, or a different manifest is already approved for the pairing.                                                                                                       | Read current state; recover an exact operation or enroll; restart a stale activation. | #208, #209, #210       |
| `state_rollback`            | Client only | n/a  | A replayed older key state, roster, or terminal transition is rejected.                                                                                                                                                     | Stop; keep local data; do not append or accept the page.                              | #210                   |
| `cutoff_conflict`           | Worker      | 409  | No key state exists but `documents.last_seq` differs from `expected_cutoff`.                                                                                                                                                | Re-pull the stable high-water and retry initialization.                               | #208                   |
| `epoch_superseded`          | Worker      | 409  | New change under a closed epoch.                                                                                                                                                                                            | Pull and authenticate; re-encode under the active epoch.                              | #210                   |
| `epoch_unknown`             | Worker      | 409  | `key_version` has no epoch row or exceeds the active epoch.                                                                                                                                                                 | Pull key state; never invent an epoch.                                                | #208, #210             |
| `epoch_budget_exhausted`    | Worker      | 409  | A 65th active wrap, or the accepted-append cap, is reached.                                                                                                                                                                 | Rotate immediately; stop appends.                                                     | #210                   |
| `epoch_share_exhausted`     | Client only | n/a  | The device's persisted active-epoch share is exhausted.                                                                                                                                                                     | Rotate immediately; never exceed the share.                                           | #210                   |
| `epoch_limit_exceeded`      | Worker      | 409  | The retained-epoch cap would be exceeded at rotation.                                                                                                                                                                       | Stop; Phase 7 compaction is required.                                                 | #210                   |
| `write_paused`              | Worker      | 409  | A new append, approval, or activation while a revocation awaits cutover.                                                                                                                                                    | Wait for rotation; keep pending changes.                                              | #210                   |
| `rotation_conflict`         | Worker      | 409  | Rotation CAS on version or rotation id is lost, or the same `rotation_id` carries different records.                                                                                                                        | Re-read state; exact committed retry is idempotent; otherwise re-prepare.             | #210                   |
| `roster_mismatch`           | Worker      | 409  | A rotation or revocation sees a different roster hash, survivor set, membership set, or wrap recipient set, including a concurrent activation on that rotation.                                                             | Re-fetch and re-prepare with the current roster.                                      | #209, #210             |
| `membership_unverified`     | Client only | n/a  | A membership MAC, roster, device id, or membership chain fails, or the receiver is absent.                                                                                                                                  | Abort; keep cursor; never use the server roster.                                      | #209, #210             |
| `transition_unverified`     | Client only | n/a  | A transition MAC, successor commitment, chain, or checkpoint fails.                                                                                                                                                         | Abort; keep cursor; do not append.                                                    | #210                   |
| `retained_epoch_missing`    | Client only | n/a  | The trusted device cannot recover an epoch key for the retained set.                                                                                                                                                        | Enroll from a fully provisioned device or re-enroll.                                  | #209                   |
| `grant_unverified`          | Client only | n/a  | The grant MAC, header, or manifest set fails verification, or a provisional wrap record fails.                                                                                                                              | Stop; drop provisional handles; restart the ceremony.                                 | #209                   |
| `pairing_expired`           | Worker      | 409  | Server time passed the 10-minute pairing expiry.                                                                                                                                                                            | Start a new ceremony.                                                                 | #206, #209             |
| `pairing_replayed`          | Worker      | 409  | The pairing is consumed, canceled, or already live, or a second live pairing exists.                                                                                                                                        | Start a new ceremony; never reuse a pairing id.                                       | #206, #209             |
| `pairing_round_stale`       | Worker      | 409  | A pairing mutation carries an `expected_round` that is not current. An exact reject retry by `reject_id` returns the committed reset.                                                                                       | Discard the delayed action; read the current round and re-pin.                        | #206, #209             |
| `attempts_exceeded`         | Worker      | 409  | Three human-reported failed comparisons destroyed the pairing. An exact retry of the third reject by `reject_id` returns the recorded terminal result.                                                                      | Start a new ceremony.                                                                 | #206, #209             |
| `sas_mismatch`              | Client only | n/a  | A commitment or reveal MAC, or a pinned peer tuple, does not match.                                                                                                                                                         | Burn the pairing; never auto-retry.                                                   | #209                   |
| `device_pending`            | Worker      | 409  | A pending device requests an active-device action or key material before approval.                                                                                                                                          | Complete the approved ceremony.                                                       | #207, #209             |
| `device_revoked`            | Worker      | 403  | A revoked device requests an ordinary device mutation other than credential maintenance.                                                                                                                                    | Stop; only renew, recovery, or recovery-key replacement remain.                       | #207, #210             |
| `device_session_invalid`    | Worker      | 403  | The device credential is missing, mismatched, expired, bound elsewhere, a grace predecessor is used outside its one allowed exact committed renewal read-back, or a plain re-registration targets an active or revoked row. | Renew, use the recovery proof, or register a new device.                              | #207, #212             |
| `device_recovery_failed`    | Worker      | 401  | A recovery challenge is failed, expired, replayed, or revision-mismatched, or its ECDSA signature does not verify.                                                                                                          | Restart recovery; if the recovery key is lost, re-enroll from another device.         | #207, #212             |
| `credential_rotation_stale` | Worker      | 409  | A renew or recovery confirm is not the live candidate, its revision advanced, or its candidate expired. An exact committed retry returns `200` without reapplying.                                                          | Restart the two-phase operation; never install an older candidate.                    | #207                   |
| `device_key_conflict`       | Worker      | 409  | The same device identifier arrives with a different public key.                                                                                                                                                             | Generate a new device key and register a new pending device.                          | #207                   |
| `device_limit_exceeded`     | Worker      | 409  | The account already has 10 non-revoked devices.                                                                                                                                                                             | Revoke one first.                                                                     | #207                   |
| `last_device_revocation`    | Worker      | 409  | Revoking the last active device without `acknowledge_unrecoverable`.                                                                                                                                                        | Send the explicit acknowledgement or keep the device.                                 | #210                   |
| `nonce_reuse`               | Worker      | 409  | A distinct change reuses `(document, epoch, nonce)`.                                                                                                                                                                        | Stop the epoch; keep the change; rotate; never retry the nonce.                       | #205, #210             |
| `nonce_counter_lost`        | Client only | n/a  | A claimed active-epoch counter is missing or restored backwards.                                                                                                                                                            | Stop; require a confirmed rotation; a fresh identity does not continue the epoch.     | #208                   |
| `payload_too_large`         | Client only | n/a  | Plaintext exceeds `262128` bytes.                                                                                                                                                                                           | Keep local; surface explicit recovery; never upload.                                  | #208                   |
| `request_too_large`         | Worker      | 413  | An ADR-0013 payload, batch, or body limit is exceeded by a submitted request.                                                                                                                                               | Split the batch; a single large change needs explicit recovery.                       | #208                   |
| `rate_limited`              | Worker      | 429  | A pairing, registration, rotation, initialization, renewal-options, renewal-confirm, recovery-options, recovery-verify, recovery-confirm, or recovery-key window is exceeded.                                               | Wait for `Retry-After`, then retry.                                                   | #206, #207, #208, #210 |
| `decrypt_failed`            | Client only | n/a  | Wrong key, bad tag, mismatched AAD, modified ciphertext, or a poisoned active-epoch row.                                                                                                                                    | Fail permanently; surface the unrecoverable stop; keep local data.                    | #208, #212             |
| `payload_truncated`         | Client only | n/a  | AES payload is shorter than 17 bytes.                                                                                                                                                                                       | Fail closed; keep local data.                                                         | #208                   |
| `crypto_unavailable`        | Client only | n/a  | Missing `crypto.subtle` or an insecure context.                                                                                                                                                                             | Stop; explain the secure-context requirement.                                         | #208                   |

Conflict recovery is per case, not one generic path:

- Another device won epoch-1 initialization: `key_state_conflict` with the
  current state. The loser discards its key and enrolls.
- The cutoff was stale: `cutoff_conflict` with the cutoff. The client re-pulls
  and retries.
- An activation base is stale: `key_state_conflict` with the current state. The
  new device cancels the stale pairing, keeps no live row (approval wrote only a
  snapshot), and starts a fresh ceremony.
- A different manifest is already approved for the same pairing:
  `key_state_conflict`; the stored snapshot is never replaced.
- A replayed older state or roster: `state_rollback` client-side. The client
  stops and never appends.
- A rotation's version/rotation-id CAS is stale: `rotation_conflict`; a
  concurrent activation that changed the roster hash, or a rotated survivor or
  wrap set that is stale: `roster_mismatch`.

The mapping is one table on every route:

| Predicate                                                                                                                                                      | Code                            |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| Lost CAS on `active_key_version` or `rotation_id`, or same `rotation_id` with different records                                                                | `rotation_conflict`             |
| A rotation or revocation sees a different roster hash, survivor set, membership set, or wrap recipient set, including a concurrent activation on that rotation | `roster_mismatch`               |
| Epoch-1 initialization lost, an activation base is stale, or a different manifest is already approved for the pairing                                          | `key_state_conflict`            |
| A revocation that embeds a prepared rotation                                                                                                                   | The rotation/roster codes above |
| Replayed older key state, roster, or terminal transition on the client                                                                                         | `state_rollback`                |

Reused non-Phase-6 codes keep their existing meaning: `400 malformed_request`
for malformed syntax or type, `401 unauthorized`, `403 origin_forbidden`,
`403 csrf_forbidden`, `403 recent_auth_required`, `404 not_found` for a missing
or foreign document, device, or pairing, `405 method_not_allowed`,
`415 unsupported_media_type`, and `503 temporarily_unavailable`. A closed
deployment gate is also an indistinguishable not-found response on the active
mode's ordinary unknown-route path.

> Amendment (#207, round 1, 2026-12-06): a renewal options call outside the
> thirty-day renewal window returns `409 credential_rotation_stale`. The table
> above defines that code for confirm; #207 reuses it for the pre-window
> refusal until a dedicated code is added. The implementation also makes the
> closed device gate indistinguishable from any unknown route of the active
> mode, including its Origin and CORS handling, rather than a synthetic
> pre-Origin `404`. See
> [docs/PHASE_6_DEVICE_ROUTES.md](PHASE_6_DEVICE_ROUTES.md).

### Caps and rate limits

| Limit                           | Value                                                |
| ------------------------------- | ---------------------------------------------------- |
| Non-revoked devices per account | 10                                                   |
| Active-epoch nonce shares       | 64 per `(document, active epoch)`                    |
| Device nonce share              | `2^24` per `(document, epoch, device)`               |
| Aggregate nonce bound           | `2^32` per `(document, epoch)`                       |
| Accepted appends per epoch      | `2^30`                                               |
| Retained epochs                 | 4096, enforced before the grant manifest is walked   |
| Enrollment page                 | 16 epochs, 8 MiB                                     |
| Pairing lifetime                | 10 minutes                                           |
| Pairing rounds and attempts     | 3 human rounds, 3 rejections                         |
| Pairing creation                | 5 per 10 minutes per device; 20 per hour per account |
| Pairing approval                | 10 per hour per account                              |
| Device registration             | 10 per hour per account                              |
| Credential renew options        | 10 per hour per account                              |
| Credential renew confirms       | 20 per hour per account                              |
| Recovery options                | 5 per 10 minutes per device; 20 per hour per account |
| Recovery verifies               | 10 per 10 minutes per device                         |
| Recovery confirms               | 20 per hour per account                              |
| Recovery-key replacement        | 5 per hour per account                               |
| Key-state initialization        | 5 per hour per account                               |
| Rotation                        | 5 per hour per document; 60 seconds minimum spacing  |
| Plaintext per change            | `262128` bytes                                       |
| Decoded payload                 | `262144` bytes                                       |
| Request and response bodies     | 4 MiB and 8 MiB                                      |

## Resources and operations

These are contract targets, not implemented routes. "Recent auth" means
ADR-0015's five-minute recent-auth window. Each row names the implementing
issue. All routes are session-authenticated, same-origin, and closed unless the
Phase 6 gate is on. `{id}` is the document. State-changing routes require CSRF.
A device-identified route also requires the account-scoped `X-Tanikun-Device`
credential and a matching, unexpired device owner. The recovery options, verify,
and confirm routes are the only device routes exempt from that header; they
require the session, CSRF, exact Origin, recent auth, and a device owned by the
session. Every pairing mutation and retry carries `expected_round`; the initial
reservation creates round 1 and therefore sends no expected round.

| Method | Path                                                            | Device state                                                         | Recent auth | Success                                                            | Owner |
| ------ | --------------------------------------------------------------- | -------------------------------------------------------------------- | ----------- | ------------------------------------------------------------------ | ----- |
| GET    | `/api/v1/sync/documents/{id}/key-state`                         | active, revoked                                                      | no          | Key state, caller's wraps, memberships, confirmations, transitions | #208  |
| POST   | `/api/v1/sync/documents/{id}/key-state`                         | pending; active read-back                                            | yes         | Epoch-1 CAS result, or the committed read-back                     | #208  |
| GET    | `/api/v1/sync/documents/{id}/key-state/epochs`                  | active, revoked; approved new device (closed historical epochs only) | no          | Paged closed-epoch records for catch-up                            | #210  |
| POST   | `/api/v1/sync/documents/{id}/rotations`                         | active                                                               | yes         | Committed rotation and key state                                   | #210  |
| POST   | `/api/v1/sync/documents/{id}/devices`                           | any session                                                          | no          | Pending device row and credential                                  | #207  |
| GET    | `/api/v1/sync/documents/{id}/devices`                           | any session                                                          | no          | Device list, including `credential_expires_at`                     | #207  |
| POST   | `/api/v1/sync/documents/{id}/devices/{device}/renew/options`    | active, revoked                                                      | no          | `{rotation_id, credential, expires_at}` candidate                  | #207  |
| POST   | `/api/v1/sync/documents/{id}/devices/{device}/renew/confirm`    | active, revoked                                                      | no          | `200` installed credential; exact retry idempotent                 | #207  |
| POST   | `/api/v1/sync/documents/{id}/devices/{device}/recovery/options` | active, revoked; no device credential                                | yes         | `{challenge_id, challenge, expires_at}`                            | #207  |
| POST   | `/api/v1/sync/documents/{id}/devices/{device}/recovery/verify`  | active, revoked; no device credential                                | yes         | `{recovery_id, credential, expires_at}` pending candidate          | #207  |
| POST   | `/api/v1/sync/documents/{id}/devices/{device}/recovery/confirm` | active, revoked; no device credential                                | yes         | `200` activated recovery; exact retry idempotent                   | #207  |
| POST   | `/api/v1/sync/documents/{id}/devices/{device}/recovery-key`     | active, revoked                                                      | yes         | `200` replaced recovery public key; exact retry idempotent         | #207  |
| POST   | `/api/v1/sync/documents/{id}/devices/{device}/revoke`           | active                                                               | yes         | Revocation and cutover or paused state                             | #210  |
| POST   | `/api/v1/sync/documents/{id}/pairings`                          | pending                                                              | no          | Reserved pairing identifier and expiry                             | #209  |
| GET    | `/api/v1/sync/documents/{id}/pairings/{pairing}`                | new pending or active trusted device                                 | no          | Public pairing state                                               | #209  |
| POST   | `/api/v1/sync/documents/{id}/pairings/{pairing}/commit`         | new pending or active trusted device                                 | no          | Committed pairing                                                  | #209  |
| POST   | `/api/v1/sync/documents/{id}/pairings/{pairing}/reveal`         | participant                                                          | no          | Revealed pairing                                                   | #209  |
| POST   | `/api/v1/sync/documents/{id}/pairings/{pairing}/reject`         | trusted active                                                       | no          | Failed comparison recorded; third report destroys the pairing      | #209  |
| POST   | `/api/v1/sync/documents/{id}/pairings/{pairing}/approve`        | trusted active                                                       | yes         | Staged grant snapshot and one share debit                          | #209  |
| POST   | `/api/v1/sync/documents/{id}/pairings/{pairing}/activate`       | new pending or active read-back                                      | no          | Activated device and key state                                     | #209  |
| POST   | `/api/v1/sync/documents/{id}/pairings/{pairing}/cancel`         | participant                                                          | no          | Canceled pairing                                                   | #209  |
| GET    | `/api/v1/sync/documents/{id}/pairings/{pairing}/key-material`   | approved new device                                                  | no          | Frozen grant snapshot                                              | #209  |

The existing `GET` and `POST /api/v1/sync/document` bootstrap and the two
changes routes keep ADR-0013 and ADR-0015 behavior. No new field is added to
their envelopes or responses.

Route exceptions are explicit. A revoked device may read its key state, its
epoch pages, its own wraps, and its authenticated records, and may use only the
credential-maintenance routes (renew, recovery, recovery-key). Every other
mutation is denied. A pending device may reserve a pairing and read its own pairing state;
it may not read key state or key material before approval. An approved new
device reads the base key state, the base active-epoch memberships and
confirmations, the terminal transition entering the base, and its wraps from the
frozen grant snapshot, never from live rows. It may page only closed historical
epochs below the base epoch, which are immutable. Because the entering
transition is in the snapshot, a page boundary can never hide it; no separate
outbound-transition rule is needed. No route returns another device's wraps. A revoked or active device
may renew or recover its own credential with the proof described above.

## Deployment gates

| Gate                         | Rule                                                                                                                                                                                                             |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Session mode encryption      | Enabled only when AES envelopes and initialized key state are required. Session mode never accepts `none`.                                                                                                       |
| Dev bearer                   | The only mode that accepts `crypto_algorithm: none`, and only locally.                                                                                                                                           |
| New routes                   | Every device, key-state, pairing, rotation, and revocation route is closed unless its gate is on.                                                                                                                |
| Closed gate response         | Indistinguishable from the active mode's ordinary unknown route: same Origin handling, status, body, and headers; no auth or D1 access. A wrong Origin therefore keeps the mode's normal `403 origin_forbidden`. |
| Default, preview, production | Reject session mode, plaintext sync, dev auth, dev mappings, test document ids, and every unapproved key endpoint.                                                                                               |
| PRF                          | Deferred with the [Phase 5 physical evidence](PHASE_5_PRF_RESULTS.md). No Phase 6 flow requests, requires, stores, forwards, or displays PRF output.                                                             |
| Claims                       | No production cryptographic-blindness claim until #213's packaged proof and Phase 8 review.                                                                                                                      |

The deployment check runs before deployment in addition to the request-time
`404`. A missing, incomplete, or ambiguous mode fails closed. A storage or
configuration failure returns `503` and never bypasses a gate.

## Residual metadata and threat model

### Residual metadata review

| Metadata                                                         | Observable by | Phase 6 decision                                                                                |
| ---------------------------------------------------------------- | ------------- | ----------------------------------------------------------------------------------------------- |
| Owner-to-document linkage                                        | Server and D1 | Accepted. One document per owner is the Phase 4 and Phase 5 invariant.                          |
| `change_id`                                                      | Server and D1 | Accepted. It is the plaintext Automerge hash; see the guess-confirmation note below.            |
| Payload length                                                   | Server and D1 | Accepted. Padding is not enabled; the option is in [Padding interaction](#padding-interaction). |
| `crypto_algorithm`                                               | Server and D1 | Accepted. It is needed to route and to reject plaintext.                                        |
| `key_version`                                                    | Server and D1 | Accepted. It is needed for epoch policy and rotation.                                           |
| Sequence and page order                                          | Server and D1 | Accepted. It is ADR-0013's cursor contract.                                                     |
| Timing and IP                                                    | Server        | Accepted. Logs stay redacted; encrypted timing is not hidden.                                   |
| Device count and enrollment events                               | Server and D1 | Accepted. The account sees its own devices; the server sees counts, times, and pairing state.   |
| Roster size and rotation times                                   | Server and D1 | Accepted. Rotation is user- and revocation-driven.                                              |
| Pairing commitments, nonces, public keys, SAS binding, grant MAC | Server        | Accepted. They are public ceremony values and cannot produce the SAS key, code hash, or code.   |

The guess-confirmation attack is accepted. A server that can guess a change's
content can hash it and compare the result with `change_id`. Repeated identical
changes are correlatable across replicas and, when the change bytes and
dependencies are identical, across accounts. A new client that has no local
history gets no completeness proof, no fork detection, and no freshness proof; it
can be served a consistent but incomplete or stale log. The high-water rollback
check still works for a client that already observed a higher value. Changing
`change_id`, keying it, or adding a completeness proof would be wire-breaking and
belongs to a later contract.

The append-poisoning stop in
[Device authority](#device-authority-and-the-device-blind-envelope) is accepted
and recorded separately. A signed-in revoked or pending profile, or the relay,
can force a permanent `decrypt_failed` stop with one structurally valid row. The
contract chooses an explicit local unrecoverable state over silent skipping.

The nonce counter is an honest-storage control, not a rollback-resistant one. A
full IndexedDB restore can restore the counter and its high-water together, and
the browser has no independent monotonic evidence to compare. A known restore,
partial loss, or suspected reuse stops the epoch with `nonce_counter_lost` and
requires a confirmed rotation. A fresh device identity replaces a lost device
only after that rotation. The
server-side share and append caps still bound honest clients, but they cannot
detect a restored client's IV reuse. This residual is accepted and recorded for
issue #212.

### Approved `docs/threat-model/e2ee.md` outline

Issue #212 publishes the threat model following this outline. Issue #204
approves the outline. Changing the attacker classes or the protected-asset list
needs an amendment to this contract.

1. Scope, assets, assumptions, and excluded systems.
   - Protected: planner content in transit and at rest on the server, document
     keys, device private keys, the device recovery private key, membership
     integrity, epoch integrity, and the plaintext prefix.
   - Not protected: plaintext in the browser, a compromised device, delivered
     JavaScript, XSS, browser or OS compromise, and traffic analysis beyond the
     listed metadata.
2. Honest-relay class.
   - A correct but curious server, its storage, backups, logs, and operators.
   - Controls: AES-256-GCM payloads, wrapped DEKs, no Worker key, redacted logs,
     authenticated side records.
   - Residual: the metadata table above.
3. Active-relay class.
   - The server substitutes public keys, wraps, grants, rosters, memberships,
     confirmations, transitions, epochs, or pages; withholds, reorders, replays,
     forks, rolls back, denies, or withholds a cutover from an offline client.
   - Controls: canonical AAD, human code comparison on the trusted device plus
     the new device's local confirmation gate, grant MAC under the grant key
     derived from the SAS ECDH secret, dual-MAC transitions with the
     successor-key commitment, MAC-verified memberships and confirmations,
     monotonic checkpoint with roster superset, device credential owner and
     digest checks for device-identified routes, the ECDSA recovery-signature
     check with a one-time bound challenge, sealed-prefix digest, AEAD tag,
     cursor high-water.
   - Residual: denial, incompleteness, freshness, a consistent fork for a client
     without local evidence, the append-poisoning stop, and a restored IndexedDB
     snapshot that restores the nonce counter and its high-water together.
     Forward confidentiality is scoped to clients that have authenticated the
     cutover.
4. Compromised-client class.
   - Malicious delivered JavaScript, XSS, a hostile extension, a compromised
     browser profile, and a stolen unlocked device.
   - Honest statement: the attacker reads plaintext and uses keys; encryption and
     non-extractable handles do not help.
5. Out-of-scope and later phases.
   - Physical device access, side channels, traffic analysis beyond the metadata,
     production deployment, backup, recovery, and history re-encryption.
6. Residual leakage table and each accepted risk with its owner issue.
7. Verification mapping to the tests and proofs in #212 and #213, with the
   limits of loopback and virtual-authenticator evidence. #207 owns the
   non-extractable ECDSA recovery-key persistence, sign, and verify proof in the
   packaged browser; #213 reuses it.

## Handoff reconciliation

Every #203 handoff item is decided here. The spike's proposed names map to this
contract as follows:

| #203 item                                  | Phase 6 decision                                                                                               |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `unsupported_key_version`                  | Renamed to `epoch_unknown`; a closed epoch is `epoch_superseded`.                                              |
| `nonce_exhausted`                          | Renamed to `epoch_budget_exhausted` server-side and `epoch_share_exhausted` client-side; rotation is required. |
| `tanikun-v1:device-key-wrap` HKDF label    | Replaced by the canonical `wrap` `info` array with the protocol, document, and epoch.                          |
| Per-device nonce allocation and accounting | Active-epoch durable shares, `2^24` each, 64 maximum; closed epochs are exempt.                                |
| Wrap AAD and HKDF `info` ownership         | Canonical in `e2ee.mjs` and the golden fixture; inline encoders are rejected.                                  |
| Two-handle DEK transfer question           | Own-wrap recovery for retained-epoch enrollment; rotation generates a new DEK; the loss matrix is pinned.      |
| No nonce history or IV-length enforcement  | Client counter, active-epoch shares, server `nonce_reuse` detection, and a stop-and-rotate collision response. |
| `nonce_reuse` as a product check           | Required by #204 and enforced by a D1 uniqueness index, not left as a detection query.                         |

## Artifact ownership and case inventory

### Artifact ownership

| Artifact                                                                             | Owner      |
| ------------------------------------------------------------------------------------ | ---------- |
| This contract, ADR-0016, ADR-0013 amendment note, `e2ee.mjs`, `e2ee-v1.json`         | #204       |
| Forward migration and repositories (with the #206 operation ledger)                  | #205, #206 |
| Pairing, activation, rotation, revocation, and paused-cutover transactions           | #206       |
| Device keypair and pending registration                                              | #207       |
| Session AES payloads, epoch-1 initialization, sealed prefix, encrypted outbox        | #208       |
| Approved key transfer and retained-epoch enrollment                                  | #209       |
| Epoch rotation, authenticated transitions, revocation cutover, outbox reconciliation | #210       |
| Encryption status, device management, enrollment, and revocation UI                  | #211       |
| Threat model, blindness assertions, and metadata evidence                            | #212       |
| Packaged two-browser E2EE proof and `PHASE_6_E2EE_PROOF.md`                          | #213       |
| Phase 6 evidence, results, and milestone closeout                                    | #214       |

A device-bound append signal, a new suite, a changed envelope, and keyed
`change_id` are not owned by any Phase 6 issue. They need a new contract and
these edits: `docs/contracts/sync-v1.json` (a new case and fixture per new code
or field) and `packages/sync-contract/contract.mjs` (validation and limits), plus
an envelope version decision.

### `docs/contracts/sync-v1.json` cases owned by #208

| Fixture section or case                            | Assertion                                                                                      |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `key_state.epoch_one`                              | A committed epoch-1 key state with cutoff, digest, and one active share.                       |
| `key_state.paused`                                 | A paused cutover row with both pause flags and the unchanged roster.                           |
| `key_state_conflict`                               | Another device's epoch-1 win returns `409 key_state_conflict` plus the current state.          |
| `init_retry_same_device`                           | The winning initialization retried byte-equal returns `200` and the current state.             |
| `init_retry_after_reissuance`                      | The init retry still succeeds after a later enrollment reissues the confirmation set.          |
| `cutoff_conflict`                                  | A stale `expected_cutoff` with no key state returns `409 cutoff_conflict` and the cutoff.      |
| `session_aes_append`                               | A valid AES envelope is accepted with the active `key_version`.                                |
| `session_none_append`                              | A new session `none` append returns `409 plaintext_not_allowed` with no write.                 |
| `session_none_duplicate`                           | A byte-equal duplicate of a committed `none` row is a no-write `200` after key state.          |
| `session_append_before_key_state`                  | Any append before initialization returns `409 key_not_initialized`, including a legacy replay. |
| `all_duplicate_gapped_log`                         | An all-duplicate batch against a gapped log still returns `409 log_gap` and writes nothing.    |
| `retired_same_id_mismatch`                         | A different envelope for a retired-epoch committed ID returns `409 change_conflict`.           |
| `post_cutoff_none_pull`                            | A pull page containing a post-cutoff `none` row returns `409 plaintext_not_allowed`.           |
| `sealed_prefix_boundary`                           | `none` rows at or below the cutoff are returned; the client stages and checks the digest.      |
| `oversized_plaintext_local`                        | `262129` plaintext bytes stop locally with `payload_too_large` and are never uploaded.         |
| `oversized_ciphertext_backstop`                    | A submitted payload above 262144 bytes returns `413 request_too_large`.                        |
| `paused_duplicate_precedence`                      | A byte-equal duplicate succeeds while paused; a new envelope returns `write_paused`.           |
| `stale_same_id_conflict`                           | A different envelope for a committed `change_id` returns `409 change_conflict`.                |
| `byte_capped_batch`                                | A 20-envelope batch above 4 MiB is rejected without a partial write.                           |
| `malformed_key_state_id` and `malformed_device_id` | Malformed identifiers are `400`; missing or foreign identifiers are `404`.                     |
| `session_none_append_dev_bearer_control`           | The dev-bearer `none` path still succeeds, proving the downgrade gate is mode-scoped.          |
| `dev_bearer_new_write_no_phase6_state`             | A new dev-bearer `none` write succeeds with no key state, epoch, share, or pause row.          |
| `staging_bad_page_high_water`                      | A bad later prefix page advances observed high-water; the next regressed page is rejected.     |
| `counter_claim_new_epoch`                          | A device that first stores a new epoch key creates its counter and claim at `0`.               |
| `counter_restore_stop`                             | A restored older counter with an existing claim stops with `nonce_counter_lost`.               |
| `counter_partial_loss`                             | A missing counter with a claim stops; a missing wrap alone re-fetches the own wrap.            |

Some rows are local client tests rather than `sync-v1.json` request/response
cases: the counter claim, restore, and partial-loss rows and the staging
high-water row. They are listed here so that issues #208 and #212 do not lose
them; their exact harness is the owner's choice. Credential lifecycle cases are
listed under #207 below.

`packages/sync-contract/contract.mjs` edits owned by #208:

- Add `maxPlaintextBytes: 262128` to `SYNC_LIMITS`. The existing
  `maxPayloadBytes`, request, response, batch, and page limits are unchanged.
- Keep `validateEnvelope` mode-blind. `none` stays syntactically valid because
  the dev-bearer mode still uses it. Session-mode rejection is Worker policy, not
  a second shared validator.
- Keep the AAD array and the canonical envelope bytes unchanged.

### Device-credential and recovery cases owned by #207

| Fixture section or case                  | Assertion                                                                                                                                                                   |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `registration_idempotent_no_reissue`     | Same device and key re-registration is idempotent and never re-issues through a session alone.                                                                              |
| `session_only_reissue_refused`           | A same-account browser without the credential, bootstrap secret, or recovery key is refused.                                                                                |
| `renew_two_phase_install`                | Renew options returns a candidate while the old credential works; confirm installs it.                                                                                      |
| `renew_options_lost`                     | A lost options response leaves the current credential valid and a retry issues a new candidate.                                                                             |
| `renew_confirm_lost`                     | A lost confirm response retries exactly inside the 10-minute grace.                                                                                                         |
| `renew_concurrent_fence`                 | A second options call replaces the pending candidate; only the latest rotation id confirms.                                                                                 |
| `renew_after_expiry_refused`             | Renew after `credential_expires_at` is refused; recovery is the only path.                                                                                                  |
| `recovery_challenge_single_use`          | A recovery challenge is consumed by one verify; a replay or expired challenge returns 401.                                                                                  |
| `recovery_signature_verified`            | A real P-256 ECDSA-SHA-256 raw signature over the canonical preimage verifies.                                                                                              |
| `recovery_cross_account_refused`         | A recovery attempt for another account's device is indistinguishable 404/401.                                                                                               |
| `recovery_confirm_lost`                  | A lost recovery confirm response retries exactly and activates once.                                                                                                        |
| `recovery_key_replacement`               | A current credential with recent auth replaces a lost recovery public key.                                                                                                  |
| `sole_device_expiry_recovery`            | A sole active device recovers after credential expiry with its recovery key.                                                                                                |
| `account_switch_credential`              | Alice, then Bob, then Alice keeps Alice's account-scoped credential and authority.                                                                                          |
| `ecdsa_recovery_persistence`             | The non-extractable recovery key persists, signs, and verifies in the packaged browser.                                                                                     |
| `renew_crash_after_commit_beyond_grace`  | A committed candidate proves success by authenticated read after restart beyond the old grace.                                                                              |
| `renew_vs_recovery_race`                 | The first confirm wins; the other candidate fails stale and an exact winner retry returns 200.                                                                              |
| `delayed_recovery_after_key_replacement` | Replacing the recovery key invalidates a staged recovery candidate.                                                                                                         |
| `same_challenge_concurrent`              | Two verifies for one challenge have one winner; the loser returns `device_recovery_failed`.                                                                                 |
| `candidate_expiry`                       | An expired renewal or recovery candidate fails `credential_rotation_stale`.                                                                                                 |
| `exact_confirm_retry_after_revision`     | An exact committed confirm retry returns 200 after the revision advanced.                                                                                                   |
| `renew_exact_committed_readback_grace`   | The matching grace predecessor gets a 200 committed read-back; a different candidate or another route is refused (`credential_rotation_stale` or `device_session_invalid`). |
| `revoked_device_credential_maintenance`  | A revoked device may renew, recover, and replace its recovery key; other mutations stay denied.                                                                             |
| `rotation_key_invalidates_renewal`       | Replacing the recovery key invalidates a pending renewal candidate and forces a restart.                                                                                    |

`docs/contracts/sync-v1.json` edits owned by #207: none. The device routes are
JSON HTTP contracts, and the browser proof is a Chromium test. #213 reuses the
packaged ECDSA persistence/sign/verify proof.

### `docs/contracts/sync-v1.json` cases owned by #209

| Fixture section or case           | Assertion                                                                                                  |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `pairing_replayed`                | A second live pairing for the same `(document, new device)` returns `409 pairing_replayed`.                |
| `pairing_expired`                 | A transition after the 10-minute expiry returns `409 pairing_expired`.                                     |
| `attempts_exceeded`               | Three human rejections across rounds destroy the pairing with `409 attempts_exceeded`.                     |
| `pairing_round_reset`             | A human rejection below three resets to a fresh round with new nonces and the same pairing id.             |
| `pairing_round_stale_commit`      | A delayed prior-round commit returns `409 pairing_round_stale` with no state or share change.              |
| `pairing_round_stale_reveal`      | A delayed prior-round reveal returns `409 pairing_round_stale` with no state or share change.              |
| `pairing_round_stale_approval`    | A delayed prior-round approval returns `409 pairing_round_stale` and spends no share.                      |
| `pairing_crypto_failure_cancel`   | A client-detected MAC failure cancels to `failed` with no human attempt charged.                           |
| `reject_retry_readback`           | An exact reject retry by `reject_id` and old round returns the committed reset, not `pairing_round_stale`. |
| `peer_observes_reset`             | The non-rejecting browser sees `last_reset`, then clears pins and starts the new round.                    |
| `initial_reservation_no_round`    | The initial reservation creates round 1 and sends no `expected_round`.                                     |
| `enrollment_after_rotation`       | An approved device proves a rotated history through the grant-bound permissions.                           |
| `expired_grant_activation`        | An expired staged grant cannot activate and leaves no live wrap slot.                                      |
| `grant_base_snapshot_concurrent`  | A concurrent activation between reads does not change the pinned base records.                             |
| `sas_mismatch`                    | A commitment or reveal MAC mismatch burns the pairing; it is not a human attempt.                          |
| `grant_unverified`                | A substituted grant manifest or MAC fails local verification and never activates.                          |
| `grant_before_local_confirmation` | A grant received before the new device's local comparison is staged only, never unwrapped.                 |
| `device_session_invalid`          | Plain re-registration of an active or revoked row, or a missing credential, returns `403`.                 |
| `stale_grant_activation`          | Activation against a changed base roster returns `409 key_state_conflict`; no live slot is left.           |
| `approval_retry_one_share`        | An exact approved-grant retry returns the snapshot and spends no second share.                             |
| `activation_read_back`            | A lost activation response retried after activation returns `200` with the committed state.                |
| `third_device_sequential`         | A third device grant preserves the second device's `enrolled` record byte for byte.                        |
| `grant_self_confirmed_base`       | A first-enrollment grant admits a base confirmation in its original `self` context.                        |
| `grant_rotation_confirmed_base`   | A post-rotation grant admits a base confirmation in its original `rotation` context.                       |

`packages/sync-contract/contract.mjs` edits owned by #209: none. Pairing,
approval, activation, and grant verification are server and client state.

### `docs/contracts/sync-v1.json` cases owned by #210

| Fixture section or case        | Assertion                                                                                                                                           |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `epoch_superseded`             | A new change under a closed epoch returns `409 epoch_superseded` and writes nothing.                                                                |
| `epoch_unknown`                | An unknown or future `key_version` returns `409 epoch_unknown`.                                                                                     |
| `nonce_reuse`                  | A distinct change reusing `(document, epoch, nonce)` returns `409 nonce_reuse`.                                                                     |
| `idempotent_retry_every_epoch` | A byte-equal envelope is a no-write duplicate after rotation and after revocation.                                                                  |
| `mixed_epoch_batch`            | One invalid envelope rolls back the whole batch and consumes no sequence.                                                                           |
| `write_paused`                 | A new append while paused returns `409 write_paused`.                                                                                               |
| `rotation_conflict`            | The losing rotation returns `409 rotation_conflict` plus the winner's state.                                                                        |
| `rotation_retry_same_id`       | A byte-equal retried `rotation_id` returns `200`; different records return `409 rotation_conflict`.                                                 |
| `roster_mismatch`              | A rotation or revocation sees a stale roster hash, survivor set, or wrap set, including a concurrent activation, and returns `409 roster_mismatch`. |
| `revoked_device_denial`        | Ordinary device mutations return `403 device_revoked`; credential maintenance and retained reads still succeed.                                     |
| `key_state_replay`             | An older key state or same-epoch roster is rejected by the client checkpoint.                                                                       |
| `epoch_budget_exhausted`       | The 65th active share and the append cap return `409 epoch_budget_exhausted`.                                                                       |
| `closed_epoch_share_exempt`    | A closed-epoch wrap does not increment the active share count.                                                                                      |

`packages/sync-contract/contract.mjs` edits owned by #210: none. Epoch policy,
rotation, revocation, and the checkpoint are server and client state, not
envelope validation. If #210 adds a new top-level error member, it updates the
fixture's response assertions and this contract first.

## Implementation issues and acceptance mapping

| Issue                                                  | Work                                                                 | Depends on             |
| ------------------------------------------------------ | -------------------------------------------------------------------- | ---------------------- |
| [#204](https://github.com/beso1225/tanikun/issues/204) | Contract, ADR-0016, canonical encoders, fixture, case inventory      | #203                   |
| [#205](https://github.com/beso1225/tanikun/issues/205) | D1 schema and repositories                                           | #204                   |
| [#206](https://github.com/beso1225/tanikun/issues/206) | Pairing and atomic activation, rotation, and revocation transactions | #205                   |
| [#207](https://github.com/beso1225/tanikun/issues/207) | Device keypair and pending registration                              | #205                   |
| [#208](https://github.com/beso1225/tanikun/issues/208) | Session AES, epoch-1 initialization, sealed prefix, encrypted outbox | #205, #207             |
| [#209](https://github.com/beso1225/tanikun/issues/209) | Approved transfer, retained epochs, proof of key                     | #206, #207, #208       |
| [#210](https://github.com/beso1225/tanikun/issues/210) | Rotation, transitions, revocation cutover, outbox reconciliation     | #206, #208, #209       |
| [#211](https://github.com/beso1225/tanikun/issues/211) | Encryption and device UI                                             | #208, #209, #210       |
| [#212](https://github.com/beso1225/tanikun/issues/212) | Threat model and blindness assertions                                | #204, #208, #209, #210 |
| [#213](https://github.com/beso1225/tanikun/issues/213) | Packaged two-browser E2EE proof                                      | #207 through #212      |
| [#214](https://github.com/beso1225/tanikun/issues/214) | Phase 6 evidence and milestone closeout                              | #213                   |

| #204 acceptance area                                                            | Contract section                            | Proof owner            |
| ------------------------------------------------------------------------------- | ------------------------------------------- | ---------------------- |
| Device authority, consequences, device credential, append stop, deferred signal | Device authority                            | #204, #207, #212       |
| First-device CAS, row-count guard, lost response, loser behavior                | First device and epoch 1                    | #208                   |
| Key state, epochs, side records, one wrap, MAC hard stop, epoch acceptance      | Key state, epochs, and side records         | #205, #208, #210       |
| Canonical bindings, one encoder, fixture, grant, inline encoders rejected       | Canonical encodings                         | #204, #208, #209, #210 |
| AES-GCM wrapping, AES-KW rejection, HKDF info, DEK handles, loss matrix         | Key wrapping and the DEK handle             | #208, #209             |
| SAS reservation, pinning, code hash and binding, expiry, attempts, grant MAC    | Pairing and the SAS ceremony                | #206, #209             |
| Retained epochs, prospective grant CAS, empty-log proof                         | Enrollment scope and proof of key           | #209                   |
| Successor commitment, rotation predicate, revocation, last device, catch-up     | Rotation, epoch transitions, and revocation | #210                   |
| Append order, duplicate, supersession, legacy prefix staging                    | Append, retry, supersession, and the outbox | #208, #210             |
| Sealed prefix, read-only pre-init, legacy outbox, fresh-document rejection      | Plaintext cutover                           | #208                   |
| `/api/v2` decision and ADR-0013 amendment                                       | API compatibility                           | #204, #208             |
| Error, cap, and limit table                                                     | Errors, caps, and limits                    | #204 through #213      |
| NIST budget, active shares, payload cap, request and response limits, padding   | Nonce budget and payload limits             | #208, #210             |
| Residual metadata, guess confirmation, append stop, threat-model outline        | Residual metadata and threat model          | #204, #212             |
| Deployment gates and deferred PRF                                               | Deployment gates                            | #207, #208, #213       |
| Case inventory for `sync-v1.json` and `contract.mjs`                            | Artifact ownership and case inventory       | #208, #210             |

## Verification

This contract is reviewed against ADR-0013, ADR-0015, the Phase 5 contract, the
current D1 schema in `apps/api/migrations/`, the browser storage layout in
`docs/PHASE_5.md`, and the Phase 6 issues.

Run inside `nix develop`:

```sh
node --test tests/integration/e2ee-contract.test.mjs
just test
just test-d1
just lint
```

The focused canonical test checks every fixture vector, every negative case, the
undefined and null matrix, the custom-array serializer, the SAS code hash and
binding separation, both grant MACs including the sequential third-device grant
with its preserved base membership, the decoded canonical grant positions and
one fixed field order, cross-set sealed-prefix mismatches, the base-transition
rule for a rotated base (including a constructed base-2 grant), the 4096/4097
manifest boundary, the device-recovery preimage and raw 64-byte ECDSA signature,
every fixture MAC and successor commitment, the real P-256 fixture points, the
HKDF `info` bytes, the device id derivation, the sealed-prefix digest, the
crypto-free module source, and the shared UUID rule.

The same test is in the `web` and `api` Nix `checkPhase` lists, so
`nix flake check` and the release build gate fixture drift. `just test` also
runs it.

Open items belong to later issues, not this contract:

- #205 writes the migration and repositories.
- #206 writes the transactions.
- #207 through #210 write the routes and browser flows.
- #211 writes the UI and the honest limitation text.
- #212 writes the threat model and the blindness evidence.
- #213 writes the packaged proof.
- #214 records the evidence and closes the milestone.

No production cryptographic-blindness claim is made here. The loopback proof
planned for #213 establishes behavior in the pinned runtimes, not a physical
device, a provider, or a production deployment.

## References

Primary sources were checked on 2026-12-04.

- W3C, [Web Cryptography API](https://www.w3.org/TR/WebCryptoAPI/): AES-GCM,
  ECDH, HKDF, AES-KW, and `CryptoKey`.
- NIST, [SP 800-38D, Recommendation for Block Cipher Modes of Operation: GCM
  and GMAC](https://csrc.nist.gov/pubs/sp/800/38/d/final), Sections 8.2.1,
  8.2.2, and 8.3.
- NIST, [SP 800-56A Rev. 3, Recommendation for Pair-Wise Key-Establishment
  Schemes](https://csrc.nist.gov/pubs/sp/800/56/a/r3/final): ECDH key agreement.
- IETF, [RFC 5869, HMAC-based Extract-and-Expand Key Derivation Function
  (HKDF)](https://www.rfc-editor.org/rfc/rfc5869): salt and `info`.
- IETF, [RFC 6189, ZRTP](https://www.rfc-editor.org/rfc/rfc6189.html#section-4.4.1.1):
  short authentication string comparison.
- Cloudflare, [D1 Database batch](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch):
  single-batch atomicity.
- [ADR-0013](adr/0013-http-sync-protocol.md), [ADR-0015](adr/0015-passkey-session-account-boundary.md),
  and [ADR-0016](adr/0016-phase-6-e2ee.md).
- [Phase 5 authentication contract](PHASE_5.md) and the
  [Phase 6 crypto spike](PHASE_6_CRYPTO_SPIKE.md).

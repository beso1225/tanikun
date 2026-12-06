# Encrypt document changes with epoch keys and approved device enrollment

## Status

accepted

This decision for [issue #204](https://github.com/beso1225/tanikun/issues/204)
takes effect when its contract PR is merged. Implementation remains the work of
the dependent issues #205 through #213. No later issue may reopen a decided
point without amending this ADR and [docs/PHASE_6.md](../PHASE_6.md).

It follows the [#203 crypto spike](../PHASE_6_CRYPTO_SPIKE.md), which proved
AES-256-GCM payload encryption, device key wrapping, non-extractable key
persistence, and the Worker-side structural boundary in the pinned Chromium and
workerd runtimes. The endpoint, state, error, and test matrices are in the
[Phase 6 contract](../PHASE_6.md).
[ADR-0013](0013-http-sync-protocol.md) remains the envelope, sequence, cursor,
and retry contract. [ADR-0015](0015-passkey-session-account-boundary.md) remains
the account, session, CSRF, and origin contract. This decision adds no route,
migration, Worker cryptography, or product behavior.

## Context

Phase 4 stores one opaque change log per owner and never decodes it. In session
mode Phase 5 accepts real accounts, but a `none` envelope still exposes planner
content and every AES envelope is syntactically validated without a key. Phase 6
must make the Worker and D1 ciphertext-only, give each browser a device key,
transfer document keys only after an existing device approves, and keep
revocation meaningful without breaking ADR-0013's immutable log.

The spike established the platform pieces: AES-256-GCM with a 12-byte IV and a
16-byte tag, ECDH P-256 with `deriveKey`, HKDF-SHA-256, AES-GCM `wrapKey` and
`unwrapKey`, and IndexedDB persistence of a non-extractable `CryptoKey`. It also
measured AES-KW's lack of additional authenticated data, the two-handle
extractability requirement, and the absence of any nonce history in Web Crypto.
It left the device authority, key envelope, canonical encodings, nonce budget,
SAS, enrollment, rotation, and cutover decisions to this ADR.

## Decision

Encrypt session-mode changes under one 32-byte AES-256-GCM document key per
epoch. Keep ADR-0013's envelope and its AAD unchanged, record every device and
key fact as a separate authenticated resource, and require an approved,
code-compared enrollment before a second device receives a key.

### Device authority

Sync requests stay device-blind. The envelope, its AAD, and
`docs/contracts/sync-v1.json` gain no device field or signature. The server
therefore cannot attribute an append to a device, `last_seen` is not derivable
and is not in the device model, and a signed-in revoked profile can present
another device's public identifier. It gains nothing: registration creates a
`pending` row, and activation requires an active device's grant plus a
successful unwrap and confirmation check, which needs the private key.

Device-identified routes need a server-enforceable caller binding. Registration
issues a device credential: 32 random bytes stored per account and device in
`tanikun-e2ee.credentials` and sent as `X-Tanikun-Device`. The server stores only
its SHA-256 digest and a one-year expiry. Every device-identified route requires
the session, this credential, the same owner, an allowed device state, an
unexpired digest match, and the exact Origin. No cookie is used, so the binding
is account-scoped, survives an Alice to Bob to Alice switch, and cannot be
overwritten by another account's registration. Appends and pulls remain
device-blind and do not require it. A same-account profile without the
credential, the pending bootstrap secret, or the recovery key cannot act as that
device.

A current credential renews in the 30 days before `credential_expires_at` through
a two-phase options and confirm exchange. Options returns a candidate while the
current credential stays valid; confirm installs it and keeps the old value in a
ten-minute grace. The current credential authenticates the pending confirm; the
matching grace predecessor authenticates only the exact committed read-back of
that rotation and candidate, so a lost response is replayed exactly without
extending any other authority. A second options call replaces the pending candidate and only the latest
rotation id can confirm. A non-extractable P-256 ECDSA recovery key, registered
at first registration, signs a one-time account-, device-, and session-bound
challenge; a two-phase verify and confirm exchange reissues a credential for the
same active or revoked row after expiry or credential loss, preserving its keys
and membership. A failed or replayed challenge returns the same recovery failure
and a lost verify or confirm response restarts or retries safely; the recovery
restart branch has no predecessor header and retries a live persisted candidate
under its bound session and recent auth, or restarts proof if either is stale. The
recovery-key operation with a current credential and recent auth replaces a lost
recovery public key before expiry and, because candidates bind both revisions,
invalidates a pending renewal candidate as well as every recovery candidate. Recovery options, verify, and confirm require
recent auth as well. A monotonic `credential_revision` and
`recovery_key_revision` bind every challenge and pending candidate to the
owner, device, session, and revisions, with explicit lifetimes; confirmation
compare-and-sets the candidate and revisions, invalidates superseded ones, and
returns an exact committed retry without reapplying. The client persists a
candidate and operation id in the E2EE IndexedDB store before confirm, fenced by
a per-device Web Lock, so a crash after commit is recovered by an authenticated
read even beyond the predecessor's grace. A session-only caller cannot renew or
recover. The pending row keeps a separate browser-generated bootstrap recovery
digest until registration completes or the row is permanently abandoned; plain
re-registration never re-issues through a session alone. Activation checks the
digest and does not consume or rotate it. The canonical recovery preimage is
`["tanikun-e2ee-v1","device-recovery",account_handle,device_id,challenge]`,
encoded by `e2ee.mjs`; the signature is raw 64-byte P-256 ECDSA-SHA-256
`r||s`. The Worker stores opaque bearer digests and verifies the recovery
signature as authentication plumbing; it performs no document cryptography.

The append surface has one accepted availability consequence. A signed-in
revoked or pending profile, or the relay, can submit a structurally valid
active-epoch envelope with garbage plaintext. The Worker cannot attribute it
and does not verify the tag, so the row commits and every client fails
`decrypt_failed` permanently, because Phase 6 never skips or deletes a committed
row. The contract chooses an explicit unrecoverable local stop and records it as
a residual risk owned by #210 and #212. A revoked device still cannot produce a
decryptable change after a verified cutover.

A device-bound append signature is deferred. It would add an envelope field or
AAD element, an envelope version, a new fixture case per code or field, and new
validation and limits in `packages/sync-contract/contract.mjs`, plus a privacy
loss. Any later revision owns those changes.

The active-server claim is narrowed. The server may deny, delay, withhold,
reorder, replay, fork, roll back, refuse rotation, and withhold a cutover from
an offline client. The control that prevents a wrap to an unauthenticated key is
the human comparison of the six-digit code on the trusted device, not a
cryptographic check by the server. The binding and grant MAC make a substitution
that skips comparison fail closed, and a fooled user defeats the comparison.

### Keys, epochs, and records

`document_key_state` holds the active epoch, roster hash, sealed-prefix cutoff
and digest, the paused and pending-cutover flags, the last rotation identifier,
and an unauthenticated update time. The paused flags are written and cleared
together. `document_epochs` holds one row per epoch with its close time,
accepted-change count, roster hash, and active-epoch share count.
`device_key_envelopes` holds one wrap per `(document, epoch, device)`.
Memberships, confirmations, and transitions are authenticated side records with
no log sequence, and `/pull` never returns them. Every confirmation binds the
epoch's roster hash and the sealed-prefix cutoff and digest. A confirmation is a
roster-acceptance statement under a key shared by all epoch holders and re-issued
by the approving device; it proves key possession to the verifier, not that the
named device signed it.

Epoch-1 initialization is one D1 batch under recent auth. It conditionally
inserts the key state only on an uninitialized, owned document whose `last_seq`
equals the sealed cutoff, then checks the insert's row count with
`changes() <> 1` so a zero-row insert always aborts, inserts the epoch, self
wrap, membership, confirmation, and first share, and activates the first
device. A lost success response is recovered by an authorized read-back branch
before the pending-only gate: the stored epoch-1 self wrap and membership for
this device must be byte-equal, and the confirmation is deliberately not
compared because a later enrollment may reissue it. The device may already be
active. Another device's win returns `key_state_conflict`; a stale cutoff
returns `cutoff_conflict`. Rotation uses the same conditional pattern from the
expected epoch, rotation identifier, and roster hash; a rotation retry must also
be byte-equal, and a concurrent or regenerated loser receives
`rotation_conflict` or `roster_mismatch` for a stale survivor set.

### Wrapping and the SAS

The wrap key is `HKDF-SHA-256(ikm = ECDH(ephemeral sender, recipient static),
salt = 32 stored random bytes, info = domain-separated wrap info)`. The DEK is
wrapped with AES-256-GCM, a fresh 12-byte nonce, and a canonical AAD that binds
the protocol, suite, document, epoch, context, both device identifiers and
static public keys, the ephemeral public key, the pairing identifier, and the
public SAS binding. AES-KW is rejected because it has no additional-data
parameter and therefore cannot bind that context; the spike measured identical
output with added members.

The six-digit code and the public binding are separate HMACs under the
static-static ECDH SAS key: the code hash uses the `sas-transcript` label and is
never stored, and the binding uses `sas-transcript-binding` and is stored in the
wrap AAD and grant. The relay can reconstruct the public canonical inputs from
the fields it relays, but it cannot compute the SAS key, the code hash, the
code, or the binding, and it cannot forge the binding or the grant MAC.

A device keeps a non-extractable document handle for normal use and creates a
transiently extractable handle only for a wrap, then drops it. It recovers
rewrappable DEK bytes by unwrapping its own stored wrap for that epoch, and uses
them only for retained-epoch enrollment. A rotation generates a fresh random DEK
and never promotes a recovered handle to the successor key. No handle protects
against XSS, malicious delivered JavaScript, or a compromised device.

### Enrollment

The new device registers `pending` and reserves a pairing identifier first. It
then commits to a nonce and its static key. The trusted device verifies and pins
that commitment, commits its own, and both reveal. Each side refuses to reveal
before it has pinned the peer tuple and commitment, never runs two ceremonies in
parallel, and never auto-retries. A commitment or reveal MAC mismatch burns the
pairing with `sas_mismatch`; only a human-reported mismatch consumes one of the
three human rounds, each with fresh nonces and a fresh code; a cryptographic
fault closes the pairing immediately. The code is displayed on both devices and
confirmed only on the trusted device, and the new device also records a local
comparison gate before it uses the grant.

Every pairing mutation and retry carries `expected_round`; the initial
reservation creates round 1. A delayed prior-round request fails
`pairing_round_stale` without changing state, spending an attempt, or spending a
share. A reject carries `reject_id`; an exact retry with the old round and the
same `reject_id` returns the committed reset before the stale fence, and the
non-rejecting participant observes the reset through the pairing status read
before it clears pins. Local consent and a staged grant are keyed by
`(pairing_id, round, sas_transcript_binding)`, and a round reset, cancel, or
expiry clears the local gate, both local states, and the staged grant. A
client-detected cryptographic failure cancels the pairing to `failed` with a
reason and is not a human attempt.

The trusted device transfers every retained epoch, ascending, one wrap per
epoch, plus the proposed active-epoch membership set and one re-issued
confirmation per roster member. It authenticates the complete ordered grant
manifest with a separate `grant-key` HMAC derived from the SAS ECDH secret. The
new device verifies that MAC before it trusts any candidate DEK or confirmation;
this is the trust anchor on an empty log. A relay that substitutes a wrap and its
records together fails the MAC.

The grant binds the round, base epoch, rotation identifier, base roster hash,
the complete mutable base records (`base_memberships` and `base_confirmations`
captured at approval), the immutable transition entering the base epoch
(`base_transition`: `[]` at epoch 1, otherwise the exact nine-element
`[document_id,from_key_version,to_key_version,rotation_id,roster_hash_from,roster_hash_to,successor_key_commitment,mac_from,mac_to]`
tuple), the proposed roster hash, both participants, the SAS binding, every
wrap, the proposed membership set, and the proposed confirmation set. Its canonical field order is header, wraps, proposed
memberships, proposed confirmations, base memberships, base confirmations, base
transition; the encoder, fixture, and contract use that one order. One sealed
prefix spans both confirmation sets, and the proposed cutoff and digest must
equal the authenticated base values. Every proposed confirmation uses
`context: "enrollment"`; a committed base confirmation keeps its original
authenticated context (`self`, `rotation`, or `enrollment`) and is carried
byte-equal. Existing base membership bytes, including an earlier enrollee's original
pairing id, are carried unchanged; only the new member matches the current
ceremony. The manifest is capped at 4096 epochs before it is walked. Approval
stores it as an immutable snapshot and debits one active-epoch share; activation
inserts the live wraps and compare-and-sets the base. The approved new device
never reads mutable base rows live. A concurrent rotation CAS on version or
rotation id fails `rotation_conflict`, a changed roster or survivor set fails
`roster_mismatch`, and an epoch-1 or stale activation base fails
`key_state_conflict`; the new device restarts with fresh nonces. The snapshot
is retained for the pairing expiry plus ten minutes for read-back and then
deleted with its pairing row; its share stays spent. Historical closed epochs
are separate paged records and are immutable, unlike the single mutable base
pinned in the snapshot. The new device gates on local SAS consent, verifies the grant MAC and pinned
header, reconstructs each recipient wrap AAD and unwraps into provisional
handles, then verifies every proposed and base membership and confirmation MAC,
both roster hashes, the base transition (an empty marker at epoch 1, two MACs
and the successor commitment for a rotated base), the sealed prefix, its own
confirmation, and the lowest-sequence retained change per epoch. Only then does
it promote the handles and activate in one idempotent transaction.

### Rotation and revocation

A rotation compare-and-sets `(active_key_version, rotation_id, roster_hash)`,
requires the survivor set to be a subset of the from-epoch roster with every
omitted device revoked and every survivor active at commit time, and rechecks
the active count and last-device acknowledgement. It wraps the new epoch only to
locally verified memberships, never to the server's roster, and the submitted
wrap recipient set must equal the survivor set with the caller as sender; an
omitted survivor fails `roster_mismatch`. The transition is MAC'd under both
epoch membership keys and carries a `successor_key_commitment` computed under
the old membership key over the exact new DEK with
`key_version = to_key_version`. Old holders unwrap the new DEK and recompute it;
a substituted successor key fails `transition_unverified`. Clients persist a
monotonic `(active_key_version, rotation_id)` checkpoint with the last verified
roster, require same-epoch roster changes to be supersets, anchor epoch 1 in its
confirmed initialization or grant with an empty rotation id, compare only the
terminal transition at the checkpoint version, and verify lower historical
transitions for chain continuity without advancing the checkpoint.

A revocation request carries `revocation_id`, the target, the expected epoch,
rotation id, and roster hash, the acknowledgement, and, for a cutover, the new
rotation id plus the prepared rotation records and wraps with the target
excluded. The batch commits the revocation and either that prepared rotation,
using the same survivor predicate, or `write_paused` with `pending_cutover`.
A cutover-by-revocation counts against the rotation rate limit and spacing; a
paused-only revocation does not. A paused revocation does not change the
roster or confirmations. While paused, new rows, approval, and activation fail
`write_paused`; an exact-duplicate append still recovers, and rotation is the
only state-changing key operation. The last active device can be revoked only with
`acknowledge_unrecoverable` under recent auth, and never deletes key material. A
revoked device keeps its historical reads, receives no new-epoch wrap, and is
denied ordinary device mutations; its only allowed writes are credential
maintenance (renew, recovery, recovery-key replacement). The current credential
authorizes the pending renew confirm mutation; the matching unexpired grace
predecessor authorizes only the exact committed read-back of that rotation and
candidate.

### Cutover and versioning

The retained plaintext prefix is sealed at epoch-1 initialization: the cutoff is
the document's sequence high-water, fixed by the CAS and immutable, and a digest
over its change identifiers is bound into every confirmation. A `none` row is
accepted only at or below the cutoff with a matching digest. Before key state
exists, a session log is read-only. A fresh encrypted document is rejected
because `documents.owner_id` is UNIQUE and rewriting committed envelopes breaks
ADR-0013's immutability. A legacy plaintext outbox entry is reconciled only
after the full sealed prefix is staged and verified. Every staged response
commits its observed high-water before validation, merging, or the next request;
a later bad page leaves that evidence while the merged cursor and outbox stay
unchanged. A matching committed change is dropped after the local commit, and
only an absent change is re-encoded.

This is not an `/api/v2` change: the envelope and algorithm set are unchanged,
the accepted set narrows for one closed mode, and the same first-party client
ships both sides. The exception reopens if Phase 8 enables public session sync
with another client or if any wire type changes. ADR-0013 carries a dated
amendment note on its `crypto_algorithm` row instead of a rewritten history.

### Budgets, limits, and local state

The per-`(document, epoch)` encryption budget follows NIST SP 800-38D Section
8.3: at most `2^32` invocations with one key under the random 96-bit IV
construction. Every device that receives an active-epoch wrap reserves one
durable `2^24` share in the same batch that makes the wrap readable; a share is
never reclaimed after cancellation, expiry, revocation, or cleanup. At most 64
active shares exist, so the active aggregate is `2^30` and the server-side
accepted-append cap is the same value. Closed epochs are read-only, no honest
device encrypts under them, and their historical wraps consume no share. This
removes a lifetime 64-device ceiling without exceeding the NIST bound. The
counter is created at zero once, with the first stored epoch key and its share
claim; a newly enrolled device creates it rather than failing. A claimed counter
that is missing or rewound fails with `nonce_counter_lost`; a restored snapshot
can restore the high-water with the counter, so the control is bounded to
uninterrupted honest storage. A known counter loss or a suspected random-IV
collision stops the epoch and requires a confirmed rotation, never a retried
nonce. A fresh device identity replaces a lost device only after that rotation;
it does not continue the suspect epoch.

Phase 6 adds a separate IndexedDB database, `tanikun-e2ee` version 1, for device
keys, own wraps, counters and claims, pinned pairing rounds, staged grants, and
the registration recovery secret. The planner database
`tanikun-planner` stays at version 1 with its existing store and key layout. The
public key wire shape is exactly `{crv,x,y}`, projected from and to the platform
JWK; the browser imports with curve-point validation, recomputes every received
device identifier, and rejects a mismatch.

### Claims and gates

Session mode requires AES envelopes and initialized key state. Dev-bearer runs
only ADR-0013's shared structural, gap, duplicate, conflict, sequence, and batch
steps; it never runs session key-state, pause, epoch, nonce, share, or budget
policy. `none` remains
local dev-bearer only. Every device, key-state, pairing, rotation, and revocation
route is closed unless its gate is on, and a closed gate is indistinguishable
from the active mode's unknown route (amended by #207): session mode keeps its
Origin and CORS behavior, and default mode returns the same empty `404`. Default, preview, and
production reject plaintext sync and unapproved key endpoints. PRF stays deferred with the Phase 5 physical evidence, and no Phase 6
flow requests, requires, or stores PRF output. The threat model outline in
`docs/PHASE_6.md` is approved here; issue #212 publishes it with separate
honest-relay, active-relay, and compromised-client classes before storage and
protocol code lands.

## Consequences

- The server learns owner-to-document linkage, the plaintext Automerge
  `change_id`, payload lengths, algorithm and epoch, sequence, timing, device
  counts, and enrollment events. A server that can guess content can confirm it
  by hashing. A new client gets no completeness, fork detection, or freshness
  proof.
- A signed-in revoked or pending profile, or the relay, can force a permanent
  `decrypt_failed` stop with one structurally valid active-epoch row. Phase 6
  records this and surfaces an explicit unrecoverable state rather than
  skipping.
- Revocation is forward-only. A revoked device keeps the epochs it already held
  and can read that history. Historical re-encryption, compaction, backup, and
  recovery are Phase 7.
- Losing every device loses the document. Authentication recovery is not key
  recovery.
- Enrollment needs an existing device that holds every retained epoch, so the
  last device cannot enroll a replacement by itself.
- Each device persists a device credential, nonce counter, and own wraps, which
  adds a separate IndexedDB database and a browser migration for the E2EE
  database only.
- The Worker's device blindness gives up append attribution and any per-device
  rate limit on append, and it accepts the residual poisoning stop.

## Alternatives

- A per-append device signature: attribution and a stronger device audit, but a
  wire change, a version bump, fixture and validator work, extra privacy loss,
  and no protection against a malicious server. Deferred.
- Server-side key escrow or a server-generated DEK: simpler recovery, but it
  defeats cryptographic blindness.
- AES-KW: no additional authenticated data, so no context binding.
- One HMAC for both the code and the public binding: publishing the binding would
  expose the code input and let the relay compute the code.
- A grant without a MAC under the SAS key: on an empty log, confirmations under
  candidate keys cannot prove the trusted device issued the grant.
- A fresh encrypted document at cutover: breaks `documents.owner_id` UNIQUE and
  abandons or rewrites retained history.
- Counting closed-epoch wraps against the `2^24` share: creates an accidental
  lifetime device ceiling without protecting active encryption.
- A deterministic 96-bit IV construction: avoids the aggregate budget but needs
  a sized invocation field and a no-reset rule, and it adds a format decision
  with no Phase 6 need.
- Padding every payload: hides exact length up to a bucket but spends the
  plaintext budget and needs its own review. Not enabled in Phase 6.
- A new `/api/v2`: no wire type changes, so it would add deployment cost without
  adding a compatibility boundary.

## Amendment 2026-12-06 (#206): durable operation identity and write-boundary time

The transaction layer added three server-side decisions that this record now
owns.

- **Operation ledger.** `0005_e2ee_transaction_ledgers.sql` adds
  `e2ee_operation_ledger`, one immutable row per committed rotation or
  revocation keyed by `(document_id, operation_kind, operation_id)`. It stores a
  SHA-256 fingerprint of the canonical request and the exact committed result.
  The rows a rotation writes are not a durable identity because a later
  enrollment reissues memberships, confirmations, and wraps and a later rotation
  closes the epoch. A retry reads back only through its exact row; the same
  identifier with a different body is `rotation_conflict`; a different
  revocation identifier on an already revoked target is `roster_mismatch`. A
  revocation cutover claims the document-scoped rotation identifier in addition
  to its own revocation identifier, so one rotation identifier can never name
  two transitions. Rows are written in the same batch as the state change, are
  update- and delete-fenced, and are never deleted in Phase 6.
- **Public roster digest.** Approval, activation, and rotation recompute the
  canonical SHA-256 roster digest from the submitted membership set with
  `encodeRoster` and compare it with the authenticated roster hash before any
  write. This hashes only public membership fields; it derives no key and
  verifies no MAC.
- **Transaction-time deadlines.** Deadline predicates compare against SQLite's
  execution clock inside the batch rather than a host timestamp, so a pairing,
  session, snapshot, or device credential that expires between the preflight and
  the write, or after host-side statement assembly, fails the batch closed. The
  clock is the exact epoch millisecond, built from integral seconds plus the
  three-digit fractional component, so a deadline at the exact millisecond
  compares as expired rather than being admitted by a truncating float cast. An
  injected test clock is applied as one constant offset to that database clock,
  which keeps the test seam deterministic while still evaluating the predicate
  in the database. Activation also checks an unexpired, unrevoked owner session
  in the same batch, which is the session or step-up predicate the Phase 6
  contract requires at activation.
- **Race-safe read-back.** An already-approved grant retry is answered from the
  immutable snapshot before any live base check. Rotation and cutover apply the
  caller-authority gate on both the normal and the lost-batch ledger read-back
  path, and a cutover re-resolves its exact revocation identity, or the
  target's revoked state for a different identifier, before every
  state-dependent preflight failure, including the last-device count and the
  paused check. A rejected rotation admission or spacing limit re-resolves the
  exact ledger row, the cutover target's device row, and the current key state
  in one database snapshot, then reports the committed result, the target's
  revoked state, or the moved key-state tuple, and preserves the original limit
  with its retry delay only when none of those moved, so a request that lost a race by
  winning elsewhere reads back and a different identifier sees its roster or
  key-state conflict instead of a limit. Reject retries read the exact
  `(pairing_id, from_round, reject_id)` reset in one snapshot with the pairing
  row, so every earlier round stays readable.

Consequences: the transaction layer imports one additional durable table; #209
and #210 pass the server-resolved session digest to activation; and every route
maps the ledger conflict codes through the existing Phase 6 error table.

## References

- [Phase 6 contract](../PHASE_6.md), including the approved threat-model outline
  and the artifact ownership table.
- [Phase 6 crypto spike](../PHASE_6_CRYPTO_SPIKE.md).
- [ADR-0013](0013-http-sync-protocol.md), [ADR-0015](0015-passkey-session-account-boundary.md),
  and the [Phase 5 contract](../PHASE_5.md).
- W3C, [Web Cryptography API](https://www.w3.org/TR/WebCryptoAPI/).
- NIST, [SP 800-38D](https://csrc.nist.gov/pubs/sp/800/38/d/final) and
  [SP 800-56A Rev. 3](https://csrc.nist.gov/pubs/sp/800/56/a/r3/final).
- IETF, [RFC 5869](https://www.rfc-editor.org/rfc/rfc5869) and
  [RFC 6189 Section 4.4.1.1](https://www.rfc-editor.org/rfc/rfc6189.html#section-4.4.1.1).
- Cloudflare, [D1 Database batch](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch).

# Encrypt document changes with epoch keys and approved device enrollment

## Status

accepted

This decision for [issue #204](https://github.com/beso1225/tanikun/issues/204)
takes effect when its contract PR is merged. Implementation remains the work of
the dependent issues #205 through #213. It follows the
[#203 crypto spike](../PHASE_6_CRYPTO_SPIKE.md), which proved AES-256-GCM
payload encryption, device key wrapping, non-extractable key persistence, and
the Worker-side structural boundary in the pinned Chromium and workerd runtimes.
The endpoint, state, error, and test matrices are in
[docs/PHASE_6.md](../PHASE_6.md).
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

A device-bound append signature is deferred. It would add an envelope field or
AAD element, an envelope version, a new fixture case per code or field, and new
validation and limits in `packages/sync-contract/contract.mjs`, plus a privacy
loss. Any later revision owns those changes.

The active-server claim is narrowed. The server may deny, delay, withhold,
reorder, replay, fork, roll back, and refuse rotation. It cannot cause a wrap to
a key no trusted device authenticated, cannot forge a new encrypted change, and
cannot change a change's plaintext without failing the tag.

### Keys, epochs, and records

`document_key_state` holds the active epoch, roster hash, sealed-prefix cutoff
and digest, paused and pending-cutover flags, the last rotation identifier, and
an unauthenticated update time. `document_epochs` holds one row per epoch with
its close time, accepted-change count, and roster hash. `device_key_envelopes`
holds one wrap per `(document, epoch, device)`. Memberships, confirmations, and
transitions are authenticated side records with no log sequence, and `/pull`
never returns them. Every confirmation binds the epoch's roster hash and the
sealed-prefix cutoff and digest, so the roster and the cutover are authenticated
by key holders.

Epoch-1 initialization is one D1 batch under recent auth. It conditionally
inserts the key state only on an uninitialized, owned document whose
`last_seq` equals the sealed cutoff, then inserts the epoch, self wrap,
membership, and confirmation, activates the first device, and aborts the whole
batch through a guarded NOT NULL update if the compare-and-set wrote nothing.
The loser receives `409 key_state_conflict` with the current state, discards its
generated key, and enrolls. Rotation uses the same conditional pattern from the
expected epoch and rotation identifier; a concurrent loser receives
`rotation_conflict`.

### Wrapping

The wrap key is `HKDF-SHA-256(ikm = ECDH(ephemeral sender, recipient static),
salt = 32 stored random bytes, info = domain-separated wrap info)`. The DEK is
wrapped with AES-256-GCM, a fresh 12-byte nonce, and a canonical AAD that binds
the protocol, suite, document, epoch, context, both device identifiers and
static public keys, the ephemeral public key, the pairing identifier, and the
SAS transcript hash. AES-KW is rejected because it has no additional-data
parameter and therefore cannot bind that context; the spike measured identical
output with added members.

A device keeps a non-extractable document handle for normal use and creates a
transiently extractable handle only for a wrap, then drops it. It recovers
rewrappable DEK bytes by unwrapping its own stored wrap for that epoch, so it
persists no extractable key and no raw DEK bytes. No handle protects against
XSS, malicious delivered JavaScript, or a compromised device.

### Enrollment

The new device registers `pending` and commits to a nonce and its static key.
The trusted device commits, both reveal, and both derive the same six-digit
`XXX XXX` code from an HMAC over the canonical transcript keyed by the
static-static ECDH SAS key. The relay never sees or derives that key, the
transcript bytes, or the code; it stores the finished hash as an opaque AAD
field it cannot invert. The user confirms only on the trusted device. One
pairing exists per `(document, new device)`, expires after 10 minutes, allows
three attempts, and is rate limited.

The trusted device transfers every retained epoch, ascending, one wrap per
epoch, with the transcript hash in every AAD, plus the membership,
confirmation, and transition records needed to verify the chain. Enrollment
changes the active roster, so the approving device re-issues one confirmation
per roster member under the new roster hash and the activation batch replaces
the epoch's confirmation set. The new device verifies all MACs, the roster, the
epoch chain, the sealed prefix, and its own confirmation, and decrypts one
retained change per epoch when one exists. It then activates in one idempotent
transaction. A failed proof never activates.

### Rotation and revocation

A rotation wraps the new epoch only to devices whose membership record the
rotating client verified locally, never to the server's roster. It publishes a
transition record MAC'd under both epoch membership keys, closes the previous
epoch, and updates the roster hash in one batch. A revocation commits the
revocation and either a complete cutover or `write_paused` with
`pending_cutover` in the same batch, so a revoked device can never append. A
revoked device keeps its historical reads, receives no new-epoch wrap, and is
denied pairing, rotation, and device management. The last active device can be
revoked only with explicit acknowledgement. Clients persist a monotonic
`(active_key_version, rotation_id)` checkpoint and authenticate missed epochs
before appending.

### Cutover and versioning

The retained plaintext prefix is sealed at epoch-1 initialization: the cutoff is
the document's sequence high-water, and a digest over its change identifiers is
bound into every confirmation. A `none` row is accepted only at or below the
cutoff with a matching digest. Before key state exists, a session log is
read-only. A fresh encrypted document is rejected because `documents.owner_id`
is UNIQUE and rewriting committed envelopes breaks ADR-0013's immutability.

This is not an `/api/v2` change: the envelope and algorithm set are unchanged,
the accepted set narrows for one closed mode, and the same first-party client
ships both sides. The exception reopens if Phase 8 enables public session sync
with another client or if any wire type changes. ADR-0013 carries a dated
amendment note on its `crypto_algorithm` row instead of a rewritten history.

### Budgets and limits

The per-`(document, epoch)` encryption budget follows NIST SP 800-38D Section
8.3: at most `2^32` invocations with one key under the random 96-bit IV
construction. Each device receives a persisted `2^24` nonce share, at most 64
wraps exist per epoch, and the allocated aggregate is `2^30`, which is also the
server-side accepted-append cap. The effective plaintext cap is `262128` bytes
so the ciphertext and 16-byte tag fit ADR-0013's `262144` decoded payload cap.
The request and response caps remain 4 MiB and 8 MiB.

Phase 6 adds no padding. A later padding scheme must stay inside the plaintext
budget and inside the plaintext framing, or it becomes a wire change.

### Claims and gates

Session mode requires AES envelopes and initialized key state. `none` remains
local dev-bearer only. Every device, key-state, pairing, rotation, and revocation
route is closed unless its gate is on, and a closed gate is an indistinguishable
`404`. Default, preview, and production reject plaintext sync and unapproved key
endpoints. PRF stays deferred, and no Phase 6 flow requests, requires, or stores
PRF output. The threat model outline in `docs/PHASE_6.md` is approved here;
Issue #212 publishes it with separate honest-relay, active-relay, and
compromised-client classes before storage and protocol code lands.

## Consequences

- The server learns owner-to-document linkage, the plaintext Automerge
  `change_id`, payload lengths, algorithm and epoch, sequence, timing, device
  counts, and enrollment events. A server that can guess content can confirm it
  by hashing. A new client gets no completeness, fork detection, or freshness
  proof.
- Revocation is forward-only. A revoked device keeps the epochs it already held
  and can read that history. Historical re-encryption, compaction, backup, and
  recovery are Phase 7.
- Losing every device loses the document. Authentication recovery is not key
  recovery.
- Enrollment needs an existing device that holds every retained epoch, so the
  last device cannot enroll a replacement by itself.
- Each device persists a nonce counter and its own wraps, which adds IndexedDB
  state and a migration for the browser.
- The Worker's device blindness gives up append attribution and any per-device
  rate limit on append.

## Alternatives

- A per-append device signature: attribution and a stronger device audit, but a
  wire change, a version bump, fixture and validator work, extra privacy loss,
  and no protection against a malicious server. Deferred.
- Server-side key escrow or a server-generated DEK: simpler recovery, but it
  defeats cryptographic blindness.
- AES-KW: no additional authenticated data, so no context binding.
- A fresh encrypted document at cutover: breaks `documents.owner_id` UNIQUE and
  abandons or rewrites retained history.
- A deterministic 96-bit IV construction: avoids the aggregate budget but needs
  a sized invocation field and a no-reset rule, and it adds a format decision
  with no Phase 6 need.
- Padding every payload: hides exact length up to a bucket but spends the
  plaintext budget and needs its own review. Not enabled in Phase 6.
- A new `/api/v2`: no wire type changes, so it would add deployment cost without
  adding a compatibility boundary.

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

# Phase 6 encryption, key-envelope, and device-enrollment contract

## Status

accepted

This contract is the implementation target for
[issue #204](https://github.com/beso1225/tanikun/issues/204). It takes effect
when its contract PR is merged and defines the work for #205 through #213. It
carries forward every handoff item from the
[#203 crypto spike](PHASE_6_CRYPTO_SPIKE.md). The decision is
[ADR-0016](adr/0016-phase-6-e2ee.md).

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

## Scope and invariants

- Session mode stores and relays ciphertext only. Every session-mode change is
  AES-256-GCM under the active document epoch. The Worker and D1 never receive a
  document key, a device private key, a wrap key, an ECDH shared secret, a
  pairing code, or a canonical AAD byte string.
- The Worker performs no cryptographic operation in Phase 6. It validates
  structure, identifiers, epochs, sequence, equality, and state. It does not
  decrypt, verify a tag, compute a digest, derive a key, or verify a MAC.
- ADR-0013's envelope version 1, its AAD array, its sequence allocation, and its
  duplicate and conflict rules are unchanged. `key_version` already carries the
  epoch.
- One account has one document because `documents.owner_id` is UNIQUE. One
  document has one active epoch at a time. One `(document, epoch, device)` has at
  most one key envelope.
- Membership, confirmation, and epoch-transition records are separate
  authenticated resources. They are not envelope fields, they have no log
  sequence, and `/pull` never returns them.
- All decryption, key derivation, MAC verification, digest computation, and
  randomness are client-side Web Crypto or browser CSPRNG work.
- The dev-bearer `none` path is unchanged. Session mode accepts only AES
  envelopes above the sealed plaintext prefix.
- Phase 7 owns garbage collection, compaction, backup, restore, historical
  re-encryption, and key-loss recovery. Phase 8 owns production deployment,
  public origins, and operations. Phase 6 claims neither.
- PRF stays deferred. No Phase 6 flow requests, requires, stores, forwards, or
  displays PRF output.
- Every test and fixture uses fictional documents, keys, and planner content.

## Terms

| Term                | Meaning                                                                                                                            |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Document key (DEK)  | 32 random bytes used as an AES-256-GCM key. One DEK per epoch.                                                                     |
| Epoch               | A positive `key_version` with one DEK, one roster, and one closed-or-active state.                                                 |
| Device              | One account in one browser profile, identified by its ECDH P-256 public key.                                                       |
| Membership record   | MAC'd statement that a device belongs to an epoch's roster with one public key and one role.                                       |
| Epoch confirmation  | MAC'd statement that a key holder possesses an epoch's DEK, accepts that epoch's roster, and accepts the sealed prefix.            |
| Epoch transition    | Dual-MAC'd record that closes epoch `N` and opens epoch `N + 1` under one rotation identifier.                                     |
| Roster              | The verified membership set of one epoch, sorted by device identifier.                                                             |
| Roster hash         | SHA-256 of the canonical roster bytes, including each membership MAC.                                                              |
| Pairing             | One two-device ceremony that transfers retained epoch keys to a pending device.                                                    |
| SAS                 | The short authentication string displayed by both devices and confirmed only on the trusted device.                                |
| Sealed prefix       | The retained `crypto_algorithm: none` rows at sequences `1..plaintext_cutoff_seq`, bound by one digest.                            |
| Wrap (key envelope) | One AES-256-GCM encryption of one epoch DEK to one device, stored per `(document, epoch, device)`.                                 |
| Grant               | The approved envelope set for one pairing. Its authentication is the wrap AEAD tag over the canonical wrap AAD.                    |
| Active epoch        | The epoch named by `document_key_state.active_key_version`.                                                                        |
| Retained epoch      | An epoch in `1..active_key_version` that enrollment must transfer. An epoch with no retained change is proved by its confirmation. |

## Device authority and the device-blind envelope

### Decision

Phase 6 sync requests stay device-blind. The append envelope, its AAD, and
[`docs/contracts/sync-v1.json`](contracts/sync-v1.json) gain no device field,
device identifier, or per-append signature. A device is a separate resource, not
an envelope field. Confidentiality and membership integrity are established
client-side by the SAS ceremony and the authenticated membership records.

### Consequences

- The server cannot attribute an append to a device. Two devices that append the
  same account's changes are indistinguishable on the wire.
- `last_seen` is not derivable and is therefore not in the device model. The
  device list returns only identifier, creation time, state, activation time,
  and revocation time.
- A signed-in profile whose device was revoked can still present another
  device's public identifier. It gains nothing. Registration creates a
  `pending` row, activation requires a grant from an active device, and the new
  device must prove possession by successfully unwrapping its epoch wrap and
  verifying its confirmation. A public identifier without the private key
  cannot pass that proof. A different key under the same identifier fails
  `device_key_conflict`.
- Registration is pending by default. Registering a public key alone authorizes
  no append, no key read, and no wrap.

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
It cannot cause a wrap to a key that no trusted device authenticated, because
every enrollment wrap binds the SAS transcript hash into its AAD and only a
trusted device creates it. It cannot forge a new encrypted change, because it
holds no epoch DEK. It cannot change the plaintext of an existing change without
failing the AEAD tag. It can still hide history, serve a consistent fork, and
serve stale state to a client without local rollback evidence.

## Key state, epochs, and authenticated side records

### `document_key_state`

One row per document.

| Field                     | Type and range                     | Meaning                                                                             |
| ------------------------- | ---------------------------------- | ----------------------------------------------------------------------------------- |
| `document_id`             | UUID v4 string                     | Primary key and the ADR-0013 document.                                              |
| `active_key_version`      | safe integer, at least 1           | Current epoch.                                                                      |
| `roster_hash`             | 32 bytes                           | SHA-256 of the active epoch's canonical roster.                                     |
| `plaintext_cutoff_seq`    | safe integer, 0 through `last_seq` | Last retained `none` sequence. Fixed at epoch-1 initialization.                     |
| `plaintext_prefix_digest` | 32 bytes                           | SHA-256 of the canonical sealed-prefix bytes. Fixed at epoch-1 initialization.      |
| `write_paused`            | boolean                            | When true, every new append fails `write_paused`.                                   |
| `pending_cutover`         | boolean                            | True when a revocation committed without its epoch cutover. Implies `write_paused`. |
| `rotation_id`             | empty at epoch 1, else 16 bytes    | Identifier of the most recently committed rotation.                                 |
| `updated_at`              | safe integer epoch milliseconds    | Server write time. Not authenticated and never used as a security value.            |

The roster hash is authenticated twice. Each epoch confirmation binds it under
the confirmation key, and any client recomputes it from the MAC-verified
membership records. A mismatch fails `roster_mismatch`. Because a hostile relay
cannot forge a confirmation, it cannot present a truncated roster as complete.

Server CHECK constraints reject a zero or negative epoch, a cutoff beyond the
document's `last_seq`, and `pending_cutover` without `write_paused`. The key
state row is complete by construction: initialization writes every field in one
batch, so there is no partial or unconfirmed key-state row.

### `document_epochs`

One row per `(document_id, key_version)`.

| Field          | Type and range                  | Meaning                                                              |
| -------------- | ------------------------------- | -------------------------------------------------------------------- |
| `document_id`  | UUID v4 string                  | Document.                                                            |
| `key_version`  | safe integer, at least 1        | Epoch.                                                               |
| `created_at`   | safe integer epoch milliseconds | Server write time.                                                   |
| `closed_at`    | null or server time             | Null exactly for the active epoch. Every other row is closed.        |
| `change_count` | safe integer                    | Accepted AES changes for this epoch. Used for the append cap.        |
| `roster_hash`  | 32 bytes                        | Current roster hash while active; the final roster hash after close. |

Exactly one epoch row has a null `closed_at`, and it equals
`document_key_state.active_key_version`. A request for a `key_version` with no
epoch row, or greater than the active epoch, fails `epoch_unknown`. A request for
a lower, closed epoch fails `epoch_superseded` for a new change.

### Side-record tables

| Table                  | Key                                            | Purpose                                                                                  |
| ---------------------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `device_key_envelopes` | `(document_id, key_version, device_id)` unique | One wrap per epoch and device, with algorithm, suite, context, keys, salt, nonce, bytes. |
| `device_memberships`   | `(document_id, key_version, device_id)` unique | One MAC'd membership record per epoch and device.                                        |
| `key_confirmations`    | `(document_id, key_version, device_id)` unique | One MAC'd confirmation per epoch and device.                                             |
| `epoch_transitions`    | `(document_id, to_key_version)` unique         | One dual-MAC'd transition per rotation.                                                  |
| `pairings`             | server-issued 16-byte pairing identifier       | One one-time pairing row per ceremony, with state, expiry, attempts, and participants.   |

Rules:

- The server enforces one wrap per `(document, epoch, device)`, a nonce
  uniqueness index on `(document_id, key_version, nonce)` for AES change rows,
  and a foreign-device rejection against the owning account's registered
  devices.
- Confirmation and transition rows have no Automerge sequence and no
  `change_id`. `/pull` never returns them. They are served only by the key-state
  and epoch resources.
- A membership record, confirmation, or transition whose MAC fails is a hard
  stop. The client aborts the sync, keeps its cursor and local plan, and reports
  `membership_unverified` or `transition_unverified`. It never accepts the page,
  never appends, and never falls back to the server roster.
- Rotation allocates its epoch with one conditional update from the expected
  current value. The winner commits every row; a loser receives
  `rotation_conflict` and the winner's current key state, and keeps no partial
  row.
- A roster change rewrites the epoch's confirmation set. Every confirmation
  binds the new roster hash, so the set is always one confirmation per roster
  member. A client verifies the set before accepting the roster.
- Cleanup deletes only expired pairing rows and unused wraps. Change rows,
  epochs, confirmations, transitions, and memberships are never deleted in
  Phase 6. Garbage collection is Phase 7.

## First device and epoch 1

The first device of an account creates the only epoch-1 key. Exactly one
compare-and-set may succeed.

1. The device registers its ECDH P-256 public key and creates a `pending` row.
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
5. The server checks the session, exact Origin, CSRF token, recent auth, and
   device registration, then runs one D1 batch. The batch:

   - inserts `document_key_state` only from the owned document whose
     `last_seq` equals `expected_cutoff` and which has no key-state row and no
     AES change row;
   - aborts the whole batch when that insert wrote no row, using a guarded
     NOT NULL update on `documents.last_seq`;
   - inserts the epoch-1 row, the self wrap, the epoch-1 membership record, and
     the epoch confirmation;
   - marks the calling device `active`;
   - returns the committed key state and the caller's records.

   The guard uses ADR-0013's measured technique: the batch sets
   `documents.last_seq = NULL` only when the state row is still absent after the
   conditional insert. That violates NOT NULL and rolls back every statement.
   Classification reads the state on the primary after rollback.

6. On success the client keeps the DEK handle and may append AES changes.
7. On `409 key_state_conflict` the response carries the current key state. The
   loser deletes its generated DEK handles and local self wrap, sends no bytes,
   never adopts its own key, stays `pending`, and enters the enrollment flow
   using the winner's epoch-1 key. A same-document cutoff mismatch uses the same
   code and the same recovery: re-pull and retry with the new cutoff. If an AES
   row exists without key state, the initialization guard fails closed with
   `temporarily_unavailable` instead of overwriting anything.

Client tab locks are a convenience. The single D1 compare-and-set is the
guarantee.

## Device identity and registration

- A device key is ECDH P-256 with a non-extractable private `CryptoKey`. The
  browser persists it in IndexedDB through structured clone, scoped to account,
  origin, profile, and document. It never appears in JSON, URLs, logs, traces, or
  evidence.
- The device identifier is the canonical base64url of
  `SHA-256(["tanikun-e2ee-v1", "device-id", ["P-256", x, y]])`, 43 characters.
  The public JWK exports only `kty`, `crv`, `x`, and `y`.
- Registration is session-authenticated, same-origin, and CSRF-protected. It
  creates a `pending` row. Re-registering the same device and key is idempotent.
  A different key under the same identifier fails `device_key_conflict`.
- The account may hold at most 10 non-revoked devices (`pending` or `active`).
  An eleventh registration fails `device_limit_exceeded`. Registration is rate
  limited to 10 per hour per account with `429 rate_limited`.
- The device list returns only the identifier, creation time, state, activation
  time, and revocation time. It never returns `last_seen`, another account's
  device, or key material.
- Cleared storage or a new profile creates a new key and a new pending device.
  It never silently replaces a registered device.
- A pending device may read its own registration, its own pairing state, and
  after approval its own grant. It may not append, read key state, or receive a
  wrap before approval.

## Key wrapping and the DEK handle

### Construction

| Step             | Pinned value                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| DEK              | 32 random bytes from the browser CSPRNG, one per epoch.                                                                                                |
| Key agreement    | ECDH P-256. One fresh ephemeral sender keypair per wrap. Recipient uses its static device keypair.                                                     |
| KDF              | HKDF-SHA-256 over the ECDH shared secret with the 32-byte `hkdf_salt` stored in the envelope and `wrapHkdfInfo`. Output: 256-bit AES-256-GCM wrap key. |
| Key wrapping     | AES-256-GCM `wrapKey` of the 32-byte DEK, fresh 12-byte nonce stored in the envelope, 128-bit tag. Wrapped bytes: 48.                                  |
| AAD              | `encodeWrapAad` from `packages/sync-contract/e2ee.mjs`, stored context rebuilt on unwrap.                                                              |
| Suite identifier | `P-256/HKDF-SHA-256/AES-256-GCM`, bound into the AAD.                                                                                                  |

`context` carries the role pair: `self` for the first-device self wrap,
`enrollment` for a trusted device wrapping to a pending device, and `rotation`
for a member wrapping the new epoch to the roster. The sender and recipient
identifiers and public keys say which side holds which role. A `self` wrap
requires equal sender and recipient keys. An `enrollment` wrap requires distinct
devices, a pairing identifier, and a transcript hash. A `rotation` wrap may be
the rotating device's own record, so equal sender and recipient is allowed there.

A wrap's nonce does not need the change-payload budget. Every wrap uses a fresh
ephemeral key and a fresh 32-byte HKDF salt, so every wrap has a distinct wrap
key. A random 12-byte nonce per wrap is sufficient. The change-payload nonce
budget in [Nonce budget](#nonce-budget-and-payload-limits) applies only to DEK
encryptions of changes.

### AES-KW rejection

AES-KW is removed from the design. Its Web Crypto parameter dictionary has no
additional-authenticated-data member, so it cannot bind the protocol version,
document, epoch, suite, both static public keys, the ephemeral public key, the
pairing identifier, or the SAS transcript hash. The #203 spike measured the
rejection: adding `additionalData` and `epoch` members produced identical
40-byte output. AES-KW also requires a multiple-of-8 wrapped key length, which is
incidental for a 32-byte DEK. A format with no context binding is exactly the
drift this contract exists to prevent.

### Two handles and rewrappable DEK recovery

| Handle                | Extractable | Usages               | Lifetime                                                           |
| --------------------- | ----------- | -------------------- | ------------------------------------------------------------------ |
| Document handle       | false       | `encrypt`, `decrypt` | Long-lived for the document and epoch; persisted as a `CryptoKey`. |
| Transient wrap handle | true        | `encrypt`, `decrypt` | Created for one wrapping operation and dropped in `finally`.       |

`crypto.subtle.wrapKey` requires an extractable source. The document therefore
keeps only non-extractable handles for normal use.

An authorized device still needs rewrappable DEK bytes to enroll another device
or to rotate. It recovers them on demand:

1. It keeps its own wrap for each epoch it holds, locally and from the key-state
   resource.
2. Before wrapping, it calls `crypto.subtle.unwrapKey` on its own stored wrap
   with an intentionally extractable result handle. It holds the device private
   key and the envelope's ephemeral sender key, so the unwrap is available after
   a reload.
3. It wraps the DEK to the new device or to the new epoch roster, then drops the
   transient handle in `finally`.

No extractable key and no raw DEK bytes are persisted at rest. A device that
loses both its private key and every stored wrap cannot recover the DEK and must
re-enroll through the trusted-device ceremony. JavaScript cannot guarantee
zeroization or garbage-collection timing. "Cleared" means the reference was
dropped.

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
  element before `JSON.stringify` runs.

That last rule closes the #203 hazard: `JSON.stringify` turns an array hole, an
`undefined` element, or an `undefined` object member into `null`, which would
otherwise produce a second encoding for a missing value.

`packages/sync-contract/e2ee.mjs` is the single encoder. Inline per-application
encoders are rejected. Drift between two encoders is the exact failure this
binding exists to prevent: one side would authenticate bytes the other side
never produced, and the failure would surface as an unexplained tag error after
deployment. The browser and the Worker will import the same module and the same
fixture in #208 through #210; no second copy is allowed.

MAC-bearing wire records keep the MAC outside the MAC preimage. The encoder
functions return the preimage bytes. Validators require the MAC field and check
its length and canonical encoding. Server timestamps are not in any preimage.

### Records and arrays

`protocol` is `"tanikun-e2ee-v1"`. `pk` is `["P-256", x, y]` with unpadded
base64url coordinates.

| Record         | Canonical array                                                                                                                                                       | Used as                               |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| Device id      | `[protocol,"device-id",pk]`                                                                                                                                           | SHA-256 input                         |
| SAS commitment | `[protocol,"sas-commitment",document_id,pairing_id,role,device_id,pk,nonce]`                                                                                          | SHA-256 input                         |
| SAS reveal     | `[protocol,"sas-reveal",document_id,pairing_id,role,device_id,nonce]`                                                                                                 | HMAC input under the SAS key          |
| SAS transcript | `[protocol,"sas-transcript",document_id,pairing_id,new_device_id,pk_new,trusted_device_id,pk_trusted,new_nonce,trusted_nonce]`                                        | HMAC input under the SAS key          |
| Wrap AAD       | `[protocol,"key-wrap",suite,document_id,key_version,context,sender_device_id,pk_sender,recipient_device_id,pk_recipient,pk_ephemeral,pairing_id,sas_transcript_hash]` | AES-GCM additional data               |
| Membership     | `[protocol,"membership",document_id,key_version,device_id,pk,role,approver_device_id,pairing_id]`                                                                     | HMAC input under the membership key   |
| Confirmation   | `[protocol,"epoch-confirmation",document_id,key_version,device_id,pk,context,roster_hash,plaintext_cutoff_seq,plaintext_prefix_digest]`                               | HMAC input under the confirmation key |
| Transition     | `[protocol,"epoch-transition",document_id,from_key_version,to_key_version,rotation_id,roster_hash_from,roster_hash_to]`                                               | HMAC input under both membership keys |
| Roster         | `[protocol,"roster",document_id,key_version,[[device_id,pk,membership_mac],...]]`                                                                                     | SHA-256 input                         |
| Sealed prefix  | `[protocol,"plaintext-prefix",document_id,plaintext_cutoff_seq,[change_id,...]]`                                                                                      | SHA-256 input                         |

Roster members are sorted by `device_id` in ascending ASCII order, with no
duplicate. The sealed-prefix `change_id` list is in ascending sequence order and
its length equals the cutoff.

### Domain-separated HKDF info

HKDF `info` is UTF-8 of these arrays. The array carries the same values as the
issue #204 `domain || document || epoch || purpose` shorthand: protocol,
purpose, document, and epoch (or pairing). The fixed array elements remove the
concatenation ambiguity of the shorthand. The record labels and key labels are
distinct, so a MAC preimage can never equal key-derivation input.

| Key              | Info array                                              |
| ---------------- | ------------------------------------------------------- |
| Wrap key         | `[protocol,"wrap",document_id,key_version]`             |
| Membership key   | `[protocol,"membership-key",document_id,key_version]`   |
| Confirmation key | `[protocol,"confirmation-key",document_id,key_version]` |
| SAS key          | `[protocol,"sas-key",document_id,pairing_id]`           |

The subkeys are derived as follows:

- `membership_key = HKDF-SHA-256(ikm = DEK, salt = 32 zero bytes, info = membership info, 32 bytes)`.
- `confirmation_key = HKDF-SHA-256(ikm = DEK, salt = 32 zero bytes, info = confirmation info, 32 bytes)`.
- `wrap_key = HKDF-SHA-256(ikm = ECDH(ephemeral private, recipient public), salt = envelope salt, info = wrap info, 32 bytes)`.
- `sas_key = HKDF-SHA-256(ikm = ECDH(new static private, trusted static public), salt = 32 zero bytes, info = SAS info, 32 bytes)`. Both sides derive the same key because they hold their own static private key and the other static public key.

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
- the SAS synthetic key, transcript hash, six-digit code, and `XXX XXX` display;
- the derived device identifier and roster and prefix digests;
- rejections that must fail `malformed_request`.

The fixture values are synthetic constants. They pin encoding, not a real
cryptographic transcript. The test also enumerates every negative case: missing
field, `undefined`, `null`, wrong type, unused field, out-of-range epoch, counter,
or non-ASCII string, non-canonical base64url, invalid role and pairing
combination, unsorted or duplicate roster, and inconsistent key state.

## Pairing and the SAS ceremony

### Roles and identifiers

- The `new` device is the pending device. The `trusted` device is an active
  device that holds every retained epoch key.
- The server issues a 16-byte pairing identifier, 22 base64url characters. One
  active pairing exists per `(document, new device)`; a second creation while one
  is live returns `409 pairing_replayed`.
- The pairing identifier is public and displayed. The code is derived, never
  transmitted.

### Two-round commit and reveal

1. The new device registers `pending`, generates a 32-byte nonce, commits
   `SHA-256(encodeSasCommitment(new))`, and creates the pairing. It displays the
   pairing identifier.
2. The trusted device fetches the pairing, checks that the commitment's device
   id and public key match the registered pending device, generates its own
   32-byte nonce, and uploads its commitment.
3. Both sides reveal their nonce and
   `HMAC-SHA-256(sas_key, encodeSasReveal(role))`. Each side verifies the other's
   commitment against the revealed nonce and verifies the reveal MAC. A mismatch
   fails `sas_mismatch` and closes the pairing.
4. Both sides compute `sas_key`, then
   `transcript_hash = HMAC-SHA-256(sas_key, encodeSasTranscript(...))`, then the
   six-digit code from the first 128 bits of `transcript_hash` modulo `10^6`.
   The result is displayed as `XXX XXX` on both devices.
5. The user compares the two displays and confirms only on the trusted device.
   The trusted device is the only side that authorizes the wraps. The new device
   may never authorize itself.
6. The trusted device verifies every retained epoch and uploads the grant. The
   new device proves key possession and activates.

The SAS key is static-static ECDH between the two device keys, so the relay
cannot compute `transcript_hash` or the code even after it relays both revealed
nonces. The relay stores the finished `sas_transcript_hash` as an opaque wrap-AAD
field, which it cannot invert without the SAS key. The code is a comparison
value, not a shared secret: its security comes from binding both static public
keys, the pairing identifier, and both nonces. A key substitution changes the
ECDH input and therefore changes the code on the other side. The transcript hash
is also bound into the wrap AAD, so a key swapped between display and approval
fails the AEAD tag.

### Exact parameters

| Parameter             | Value                                                                                                       |
| --------------------- | ----------------------------------------------------------------------------------------------------------- |
| Code                  | 6 decimal digits, about 20 bits, `10^6` values, displayed `XXX XXX`.                                        |
| Derivation            | 128-bit big-endian prefix of the keyed transcript hash modulo `10^6`.                                       |
| Bias                  | Below `2^-100`; not a security parameter.                                                                   |
| Expiry                | 10 minutes from pairing creation, checked at every transition.                                              |
| Active pairings       | One per `(document, new device)`.                                                                           |
| Confirmation attempts | 3, then the pairing is destroyed with `attempts_exceeded`.                                                  |
| Creation rate limit   | 5 per 10 minutes per `(account, new device)` and 20 per hour per account.                                   |
| Approval rate limit   | 10 per hour per account.                                                                                    |
| State machine         | `pending`, `committed`, `revealed`, `approved`, `activated`, plus `expired`, `canceled`, `failed_attempts`. |

A failed comparison is reported by the trusted device through the pairing
reject operation. The server never learns whether the code matched; it records
that the trusted device reported a failure. The third report destroys the
pairing with `attempts_exceeded`. The new device cannot report, approve, or
confirm a pairing.

Every transition is a conditional update on the previous state and the attempt
count with server-time expiry. A lost response is retried by pairing identifier.
A consumed pairing, a different account, a foreign device, a revoked approver, a
wrap for the wrong document or epoch, a substituted commitment, and a failed
grant MAC all fail closed.

### Secret discipline

The server receives commitments, revealed nonces, public keys, device and
pairing identifiers, wraps, memberships, confirmations, and transitions. It
stores the finished transcript hash as an opaque wrap-AAD field. It never
receives or can derive the SAS key, the transcript bytes, the six-digit code,
the canonical AAD byte strings, the wrap key, the DEK, or the ECDH shared
secret. No flow requests, requires, stores, or forwards PRF output.

## Enrollment scope and proof of key

### Retained epochs

Enrollment transfers every epoch referenced by a retained change. Because
epochs are contiguous from 1 and the log is retained, that set is every epoch
`1..active_key_version`. An epoch with no retained change is still transferred,
because the transition chain needs its membership key; its proof is its
confirmation rather than a decryption. The retained set is bounded by the
retained log, the 4096 retained-epoch cap, and the rotation rate limit. The order
is ascending `key_version`, then ascending `device_id` inside a page. The grant
includes:

- one wrap for the new device per transferred epoch, in `enrollment` context,
  with the pairing identifier and transcript hash in its AAD;
- every epoch's membership records, one per roster member;
- every epoch's confirmations, exactly one per roster member, all under that
  epoch's roster hash;
- every epoch transition from 1 to the active epoch.

The response is paged by `after_epoch`, up to 16 epochs per page, and each page
is capped at 8 MiB. A page is never truncated inside one epoch. The number of
retained epochs is capped at 4096; exceeding the cap at rotation fails
`epoch_limit_exceeded`, and Phase 7 compaction is the only remedy.

### Proof of key

Before activation, and before the device is marked active, the new device:

1. verifies each wrap's AAD against its own identifier and public key, the
   document, the epoch, the pairing identifier, and the transcript hash;
2. verifies every membership MAC with that epoch's membership key and recomputes
   each roster hash;
3. verifies every confirmation MAC with that epoch's confirmation key, checks
   that the confirmation device set equals the roster set, and checks that each
   confirmation's roster hash equals the recomputed roster hash;
4. verifies every transition's two MACs with the two epoch membership keys and
   checks the epoch chain is contiguous from 1;
5. checks the cutoff and prefix digest in every confirmation against the key
   state;
6. verifies its own confirmation for the active epoch, which is the empty-log
   proof: it succeeds even when no ciphertext exists;
7. additionally decrypts the lowest-sequence retained change of each transferred
   epoch that has one and checks that the decrypted bytes hash to its
   `change_id`.

Failure at any step fails `membership_unverified`, `transition_unverified`, or
`decrypt_failed`, and the device never activates. A trusted device that cannot
recover every retained epoch key aborts with `retained_epoch_missing`; it never
enrolls a partial set.

### Atomic activation

The activation transaction re-checks the owner, the pending grant, the
approver's active state, the epoch, the expiry, and the session or step-up state
in one D1 batch. It inserts every transferred wrap and the active-epoch
membership record, replaces the active epoch's confirmation set with the
re-issued confirmations, and updates the roster hash; marks the device active;
and consumes the pairing.
Any failure leaves no half-enrolled device. Activation is idempotent by pairing
identifier and grant, so a lost response retried returns the same result without
a second device or membership. Two tabs that enroll the same device serialize on
the pairing lock and the account generation, and only one approval can win.

## Rotation, epoch transitions, and revocation

### Rotation

A rotation allocates the next epoch and closes the current one. One conditional
update from the expected `active_key_version` and `rotation_id` wins. The batch:

- verifies the caller's active device, session, CSRF, recent auth, and epoch;
- verifies the expected roster hash, that the submitted membership set equals
  the account's active device set, and that every submitted membership verified
  locally; a mismatch fails `roster_mismatch`;
- inserts the next epoch row, new membership records with role `rotation`, new
  wraps in `rotation` context for every active member including the caller, new
  confirmations for every active member, and the dual-MAC'd transition;
- closes the previous epoch, sets `document_epochs.roster_hash`, updates
  `document_key_state.active_key_version`, `roster_hash`, `rotation_id`, and
  clears `write_paused` and `pending_cutover`;
- never reuses a DEK, a nonce, or a rotation identifier.

The rotating client wraps only to devices whose membership record it verified
under the current epoch's membership key. A device in the server roster without
a verifiable membership record aborts the rotation with
`membership_unverified`. The client never falls back to the server's roster and
never wraps to a server-supplied public key. A concurrent second rotation loses
`rotation_conflict` and leaves the first winner fully committed.

Rotation is rate limited to 5 per hour per document with at least 60 seconds
between committed rotations, and `429 rate_limited` applies beyond that.

### Epoch transition record

A rotating device's own membership record names itself as the approver. An
enrolled membership names a different active device.

`epoch_transitions` stores `document_id`, `from_key_version`, `to_key_version`,
`rotation_id`, `roster_hash_from`, `roster_hash_to`, `mac_from`, and `mac_to`.
`mac_from` is HMAC-SHA-256 under the from-epoch membership key and `mac_to` is
HMAC-SHA-256 under the to-epoch membership key, both over the canonical
transition array. A device that holds both epoch keys verifies both.

`roster_hash_from` is checked against the closed from-epoch's final roster.
`roster_hash_to` is the to-epoch roster at rotation time and is authenticated by
`mac_to`; a later enrollment legitimately changes the active roster, so a client
must not require it to equal the current roster. Current roster integrity comes
from the membership MACs and the roster-hash-bearing confirmations.

### Revocation and cutover

Revocation is session-authenticated, CSRF-protected, and requires recent auth.
The batch commits the revocation and the cutover together:

- The revoked device receives no wrap for a new epoch.
- Its historical wraps remain, so it can still read what it already had.
- New appends require the new epoch.
- If a complete verified new-epoch wrap set is not available, the same batch
  commits the revocation with `write_paused: true` and `pending_cutover: true`.
  Every append then fails `write_paused` until a rotation completes.
- Either way, the previous epoch is closed or the document is paused. A revoked
  device can never append.
- A revocation without cutover does not change the epoch's roster, membership
  records, confirmations, or roster hash. It sets `write_paused` and
  `pending_cutover`. The rotation that clears the pause creates the new epoch
  with the reduced roster.
- While `write_paused` is set, approval and activation fail `write_paused`.
  Rotation is the only state-changing key operation allowed.

A revoked device is denied appends of new changes, new-epoch wraps, pairing
creation and approval, rotation, and managing other devices. Pulling retained
ciphertext, its own historical wraps, its confirmations, and the authenticated
key state remain allowed because it already holds or can verify them. It can
still read historical ciphertext for the epochs it held; it cannot read future
epochs. Historical re-encryption, compaction, and backup are Phase 7.

### Last-device policy

Revoking the last active device is rejected unless the request explicitly
acknowledges unrecoverability under recent auth. A last-device revocation never
deletes key state, epochs, wraps, memberships, or confirmations. Losing every
device makes the document unreadable in Phase 6. Authentication recovery is not
document-key recovery.

### Monotonic checkpoint and offline catch-up

The client persists `(active_key_version, rotation_id)` as its last verified
checkpoint. It rejects any key state or transition with a lower epoch, or the
same epoch with a different rotation identifier, as a rollback with
`key_state_conflict`. A same-epoch roster change is allowed and is verified
against the membership MACs.

An offline device that missed an epoch pulls the key state, its wraps for every
retained epoch, and the transitions it missed. It authenticates the chain from
its checkpoint before appending. A device that cannot authenticate a transition
stops with `transition_unverified`, keeps its cursor, and does not append.

## Append, retry, supersession, and the outbox

| Rule                        | Behavior                                                                                                                                                               |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Active epoch                | A new change must carry `key_version = active_key_version`.                                                                                                            |
| Exact duplicate             | An envelope exactly equal to a committed row for the same `(document_id, change_id)` is a no-write duplicate at any epoch.                                             |
| Duplicate after revocation  | The exact-duplicate rule holds even after the sending device is revoked, because no new bytes are written and the row is already readable. It grants no new authority. |
| Same change, other envelope | ADR-0013's `409 change_conflict` and whole-batch rollback still apply.                                                                                                 |
| Retired epoch, new change   | A new change under a closed epoch fails `409 epoch_superseded`.                                                                                                        |
| Unknown or future epoch     | A `key_version` without an epoch row, or above the active epoch, fails `409 epoch_unknown`.                                                                            |
| Mixed batch                 | One invalid envelope fails the whole batch; no sequence is consumed.                                                                                                   |
| Nonce reuse                 | A distinct change that reuses `(document_id, key_version, nonce)` fails `409 nonce_reuse`.                                                                             |
| Paused document             | Any new append fails `409 write_paused` until the cutover completes.                                                                                                   |

A revoked device cannot be identified on the append wire, so append itself has
no device check. A revoked device is stopped by the epoch rule and by not
holding the new epoch key. Device-identified resources return `device_revoked`.

The outbox keeps byte fidelity:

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

A preexisting plaintext outbox entry is read, its `change_id` is verified against
the local change, and the same change bytes are re-encoded under the active
epoch in an atomic replacement. If the change no longer exists locally, the entry
is dropped and the count is reported. Legacy plaintext bytes are never uploaded,
and the planner is never silently reset.

## Plaintext cutover

### Sealed prefix

At epoch-1 initialization the client records inside the authenticated key state:

- `plaintext_cutoff_seq = S`, where `S` is the document's `last_seq` at
  initialization;
- `plaintext_prefix_digest = SHA-256(encodePlaintextPrefix(...))` over the
  retained `change_id` values at sequences `1..S`, ascending.

Both values are also bound into every epoch confirmation. A client accepts a
`crypto_algorithm: none` row only when
`server_sequence <= plaintext_cutoff_seq` and the digest it recomputes over the
pulled prefix `1..cutoff` equals the digest in the MAC-verified confirmation. A
mismatch fails `plaintext_prefix_mismatch`. Any other `none` row, including a
post-cutover row, fails `plaintext_not_allowed`. Neither failure advances the
merged cursor or overwrites the local planner.

Until key state exists, a session-mode log is read-only: every append fails
`key_not_initialized`, and pull remains available so the first device can seal
the prefix. After key state exists, an append requires key state whose
confirmation the client has verified locally; an unverified confirmation fails
`key_not_confirmed` client-side.

The Worker also fails closed. A session-mode pull that would return a `none` row
above the stored cutoff fails `plaintext_not_allowed` for that page instead of
skipping the row, because skipping would create a false gap. A session-mode
append of `none` fails `plaintext_not_allowed` at any sequence.

Data already disclosed remains disclosed. The cutover stops future plaintext
storage and binds the retained prefix; it does not make disclosed history
confidential again.

### Why a fresh encrypted document is not the cutover

`documents.owner_id` is UNIQUE. A new `document_id` for encryption would either
abandon the retained rows, which only Phase 7 garbage collection could remove,
or break the one-document-per-owner invariant that ADR-0013's bootstrap,
ownership resolution, and foreign `404` rely on. Rewriting committed envelopes in
place would break the immutability and change identity that ADR-0013's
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
contract uses. Section 8.3 caps the total number of authenticated encryption
invocations with one key at `2^32` for that construction. That is an aggregate
bound over every device and every invocation that never reaches the Worker.

| Quantity                     | Value                     | Rule                                                                   |
| ---------------------------- | ------------------------- | ---------------------------------------------------------------------- |
| Aggregate bound per key      | `2^32` invocations        | NIST SP 800-38D Section 8.3.                                           |
| Budget scope                 | `(document, key_version)` | One DEK per epoch, shared by every holder.                             |
| Per-device nonce share       | `2^24` (`16777216`)       | A device never encrypts more than its share in one epoch.              |
| Maximum epoch shares         | `64`                      | At most 64 distinct device wraps per epoch, including revoked devices. |
| Allocated aggregate          | `2^30`                    | `64 * 2^24`, four times below the NIST bound.                          |
| Server accepted-append cap   | `2^30`                    | `document_epochs.change_count` never exceeds the allocated aggregate.  |
| Operational rotation trigger | `805306368`               | Three quarters of the cap; rotation is required before the cap.        |

The per-device share is the accounting unit because the server cannot count
offline encryptions. Every holder of the key, including a revoked device, can
encrypt offline, so the client persists a monotonic counter per
`(account, origin, document, key_version)` and increments it before every
encryption. The counter counts uploaded and never-uploaded ciphertexts. It is
never reset, restored backwards, or shared across epochs. Concurrent tabs update
it in one IndexedDB transaction. A device refuses to encrypt at its share with
`epoch_budget_exhausted`; the server refuses a 65th wrap for the epoch and an
append at `2^30` with the same code and requires an immediate rotation.

The 12-byte IV is random per encryption from the platform CSPRNG. The counter is
accounting, not a deterministic IV. A deterministic 96-bit construction would
need its own contract decision, a sized invocation field, and a rule that the
counter never resets.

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

A plaintext above `262128` bytes is rejected locally with `payload_too_large`,
kept editable, and never truncated, split at the envelope layer, or uploaded in
part. The server's `413 request_too_large` remains the backstop. Splitting an
oversized change belongs to an Automerge or snapshot decision, not this
envelope.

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

Every new route uses `{"error":{"code":"CODE"}}`. `429` adds `Retry-After`,
`405` adds `Allow`, and `403` auth failures reuse the Phase 5 auth envelope.
`key_state_conflict` and `rotation_conflict` add the current `key_state` object as
a top-level member of the error body. No error echoes a key, nonce, AAD value,
pairing code, token, or planner value.

| Code                        | Layer             | HTTP | Condition                                                                              | Client action                                                   | Test owner       |
| --------------------------- | ----------------- | ---- | -------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ---------------- |
| `plaintext_not_allowed`     | Worker            | 409  | Session-mode `none` append, or a pull page with a post-cutoff `none` row.              | Encrypt the change; never upload plaintext.                     | #208, #212       |
| `plaintext_prefix_mismatch` | Client only       | n/a  | Recomputed sealed-prefix digest differs from the MAC-verified digest.                  | Stop; keep cursor and planner; report history mismatch.         | #208, #212       |
| `key_not_initialized`       | Worker            | 409  | Session-mode append before epoch-1 key state exists.                                   | Initialize key state, then retry.                               | #208             |
| `key_not_confirmed`         | Client only       | n/a  | Local epoch confirmation has not been verified.                                        | Verify the confirmation before appending.                       | #208             |
| `key_state_conflict`        | Worker and client | 409  | Epoch-1 CAS lost, cutoff mismatch, or a replayed older key state.                      | Discard the generated key, read current state, enroll, re-pull. | #208, #210       |
| `epoch_superseded`          | Worker            | 409  | New change under a closed epoch.                                                       | Pull and authenticate; re-encode under the active epoch.        | #210             |
| `epoch_unknown`             | Worker            | 409  | `key_version` has no epoch row or exceeds the active epoch.                            | Pull key state; never invent an epoch.                          | #208, #210       |
| `epoch_budget_exhausted`    | Worker and client | 409  | Device share, 65th epoch wrap, or accepted-append cap reached.                         | Rotate immediately; stop appends.                               | #210             |
| `epoch_limit_exceeded`      | Worker            | 409  | The retained-epoch cap would be exceeded at rotation.                                  | Stop; Phase 7 compaction is required.                           | #210             |
| `write_paused`              | Worker            | 409  | A revocation committed without cutover.                                                | Wait for rotation; keep pending changes.                        | #210             |
| `rotation_conflict`         | Worker            | 409  | Rotation CAS lost, or the expected epoch or rotation id is stale.                      | Read the winner's key state; never force a second rotation.     | #210             |
| `roster_mismatch`           | Worker and client | 409  | Expected roster hash or membership set differs from the committed roster.              | Re-fetch and re-verify memberships.                             | #209, #210       |
| `membership_unverified`     | Client only       | n/a  | A membership MAC, roster, or membership chain fails, or a roster member has no record. | Abort; keep cursor; never use the server roster.                | #209, #210       |
| `transition_unverified`     | Client only       | n/a  | A transition MAC or the epoch chain fails.                                             | Abort; keep cursor; do not append.                              | #210             |
| `retained_epoch_missing`    | Client only       | n/a  | The trusted device cannot recover an epoch key for the retained set.                   | Enroll from a fully provisioned device or re-enroll.            | #209             |
| `pairing_expired`           | Worker            | 409  | Server time passed the 10-minute expiry.                                               | Start a new ceremony.                                           | #206, #209       |
| `pairing_replayed`          | Worker            | 409  | The pairing is consumed, canceled, or already active, or a second live pairing exists. | Start a new ceremony; never reuse a pairing id.                 | #206, #209       |
| `attempts_exceeded`         | Worker            | 409  | Three failed confirmations destroyed the pairing.                                      | Start a new ceremony.                                           | #206, #209       |
| `sas_mismatch`              | Client only       | n/a  | Commitment, reveal MAC, or the displayed code does not match.                          | Abort; destroy the pairing; never auto-retry.                   | #209             |
| `device_pending`            | Worker            | 409  | A pending device requests an active-device action or key material before approval.     | Complete the approved ceremony.                                 | #207, #209       |
| `device_revoked`            | Worker            | 403  | A revoked device requests a device-identified action.                                  | Stop; enroll a new device if needed.                            | #207, #210       |
| `device_key_conflict`       | Worker            | 409  | The same device identifier arrives with a different public key.                        | Generate a new device key and register a new pending device.    | #207             |
| `device_limit_exceeded`     | Worker            | 409  | The account already has 10 non-revoked devices.                                        | Revoke one first.                                               | #207             |
| `nonce_reuse`               | Worker            | 409  | A distinct change reuses `(document, epoch, nonce)`.                                   | Stop; inspect the client counter; never reuse the nonce.        | #205, #210       |
| `payload_too_large`         | Client only       | n/a  | Plaintext exceeds `262128` bytes.                                                      | Keep local; surface explicit recovery.                          | #208             |
| `request_too_large`         | Worker            | 413  | An ADR-0013 payload, batch, or body limit is exceeded.                                 | Split the batch; a single large change needs explicit recovery. | #208             |
| `rate_limited`              | Worker            | 429  | A pairing, registration, rotation, or initialization window is exceeded.               | Wait for `Retry-After`, then retry.                             | #206, #207, #210 |
| `decrypt_failed`            | Client only       | n/a  | Wrong key, bad tag, mismatched AAD, or modified ciphertext.                            | Fail the page; keep cursor, planner, and outbox.                | #208, #212       |
| `payload_truncated`         | Client only       | n/a  | AES payload is shorter than 17 bytes.                                                  | Fail closed; keep local data.                                   | #208             |
| `crypto_unavailable`        | Client only       | n/a  | Missing `crypto.subtle` or an insecure context.                                        | Stop; explain the secure-context requirement.                   | #208             |

Reused non-Phase-6 codes keep their existing meaning: `400 malformed_request`,
`401 unauthorized`, `403 origin_forbidden`, `403 csrf_forbidden`,
`403 recent_auth_required`, `404 not_found`, `405 method_not_allowed`,
`415 unsupported_media_type`, and `503 temporarily_unavailable`. A closed
deployment gate, a foreign document, a foreign device, and an unknown pairing
are all indistinguishable `404 not_found`.

### Caps and rate limits

| Limit                           | Value                                                |
| ------------------------------- | ---------------------------------------------------- |
| Non-revoked devices per account | 10                                                   |
| Epoch wraps (shares)            | 64 per `(document, epoch)`                           |
| Device nonce share              | `2^24` per `(document, epoch, device)`               |
| Aggregate nonce bound           | `2^32` per `(document, epoch)`                       |
| Accepted appends per epoch      | `2^30`                                               |
| Retained epochs                 | 4096                                                 |
| Enrollment page                 | 16 epochs, 8 MiB                                     |
| Pairing lifetime                | 10 minutes                                           |
| Pairing attempts                | 3                                                    |
| Pairing creation                | 5 per 10 minutes per device; 20 per hour per account |
| Pairing approval                | 10 per hour per account                              |
| Device registration             | 10 per hour per account                              |
| Key-state initialization        | 5 per hour per account                               |
| Rotation                        | 5 per hour per document; 60 seconds minimum spacing  |
| Plaintext per change            | `262128` bytes                                       |
| Decoded payload                 | `262144` bytes                                       |
| Request and response bodies     | 4 MiB and 8 MiB                                      |

## Resources and operations

These are contract targets, not implemented routes. "Recent auth" means
ADR-0015's five-minute recent-auth window. Each row names the
implementing issue. All routes are session-authenticated, same-origin, and
closed unless the Phase 6 gate is on. `{id}` is the document. State-changing
routes require CSRF.

| Method | Path                                                          | Device state        | Recent auth | Success                                                            | Owner |
| ------ | ------------------------------------------------------------- | ------------------- | ----------- | ------------------------------------------------------------------ | ----- |
| GET    | `/api/v1/sync/documents/{id}/key-state`                       | active, revoked     | no          | Key state, caller's wraps, memberships, confirmations, transitions | #208  |
| POST   | `/api/v1/sync/documents/{id}/key-state`                       | pending, active     | yes         | Epoch-1 CAS result and key state                                   | #208  |
| GET    | `/api/v1/sync/documents/{id}/key-state/epochs`                | active, revoked     | no          | Paged epoch records for catch-up                                   | #210  |
| POST   | `/api/v1/sync/documents/{id}/rotations`                       | active              | yes         | Committed rotation and key state                                   | #210  |
| POST   | `/api/v1/sync/documents/{id}/devices`                         | any session         | no          | Pending device row                                                 | #207  |
| GET    | `/api/v1/sync/documents/{id}/devices`                         | any session         | no          | Device list                                                        | #207  |
| POST   | `/api/v1/sync/documents/{id}/devices/{device}/revoke`         | active              | yes         | Revocation and cutover or paused state                             | #210  |
| POST   | `/api/v1/sync/documents/{id}/pairings`                        | pending             | no          | Pairing identifier and expiry                                      | #209  |
| GET    | `/api/v1/sync/documents/{id}/pairings/{pairing}`              | participant         | no          | Public pairing state                                               | #209  |
| POST   | `/api/v1/sync/documents/{id}/pairings/{pairing}/commit`       | trusted active      | no          | Committed pairing                                                  | #209  |
| POST   | `/api/v1/sync/documents/{id}/pairings/{pairing}/reveal`       | participant         | no          | Revealed pairing                                                   | #209  |
| POST   | `/api/v1/sync/documents/{id}/pairings/{pairing}/approve`      | trusted active      | yes         | Approved grant and stored wraps                                    | #209  |
| POST   | `/api/v1/sync/documents/{id}/pairings/{pairing}/activate`     | new pending         | no          | Activated device and key state                                     | #209  |
| POST   | `/api/v1/sync/documents/{id}/pairings/{pairing}/cancel`       | participant         | no          | Canceled pairing                                                   | #209  |
| GET    | `/api/v1/sync/documents/{id}/pairings/{pairing}/key-material` | approved new device | no          | Paged wraps, memberships, confirmations, transitions               | #209  |

The existing `GET` and `POST /api/v1/sync/document` bootstrap and the two
changes routes keep ADR-0013 and ADR-0015 behavior. No new field is added to
their envelopes or responses.

## Deployment gates

| Gate                         | Rule                                                                                                                                                 |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Session mode encryption      | Enabled only when AES envelopes and initialized key state are required. Session mode never accepts `none`.                                           |
| Dev bearer                   | The only mode that accepts `crypto_algorithm: none`, and only locally.                                                                               |
| New routes                   | Every device, key-state, pairing, rotation, and revocation route is closed unless its gate is on.                                                    |
| Closed gate response         | Indistinguishable `404 not_found` before routing, auth, or D1.                                                                                       |
| Default, preview, production | Reject session mode, plaintext sync, dev auth, dev mappings, test document ids, and every unapproved key endpoint.                                   |
| PRF                          | Deferred with the [Phase 5 physical evidence](PHASE_5_PRF_RESULTS.md). No Phase 6 flow requests, requires, stores, forwards, or displays PRF output. |
| Claims                       | No production cryptographic-blindness claim until #213's packaged proof and Phase 8 review.                                                          |

The deployment check runs before deployment in addition to the request-time
`404`. A missing, incomplete, or ambiguous mode fails closed. A storage or
configuration failure returns `503` and never bypasses a gate.

## Residual metadata and threat model

### Residual metadata review

| Metadata                                 | Observable by | Phase 6 decision                                                                                |
| ---------------------------------------- | ------------- | ----------------------------------------------------------------------------------------------- |
| Owner-to-document linkage                | Server and D1 | Accepted. One document per owner is the Phase 4 and Phase 5 invariant.                          |
| `change_id`                              | Server and D1 | Accepted. It is the plaintext Automerge hash; see the guess-confirmation note below.            |
| Payload length                           | Server and D1 | Accepted. Padding is not enabled; the option is in [Padding interaction](#padding-interaction). |
| `crypto_algorithm`                       | Server and D1 | Accepted. It is needed to route and to reject plaintext.                                        |
| `key_version`                            | Server and D1 | Accepted. It is needed for epoch policy and rotation.                                           |
| Sequence and page order                  | Server and D1 | Accepted. It is ADR-0013's cursor contract.                                                     |
| Timing and IP                            | Server        | Accepted. Logs stay redacted; encrypted timing is not hidden.                                   |
| Device count and enrollment events       | Server and D1 | Accepted. The account sees its own devices; the server sees counts, times, and pairing state.   |
| Roster size and rotation times           | Server and D1 | Accepted. Rotation is user- and revocation-driven.                                              |
| Pairing commitments, nonces, public keys | Server        | Accepted. They are public ceremony values and cannot produce the SAS key or code without it.    |

The guess-confirmation attack is accepted. A server that can guess a change's
content can hash it and compare the result with `change_id`. Repeated identical
changes are correlatable across replicas and, when the change bytes and
dependencies are identical, across accounts. A new client that has no local
history gets no completeness proof, no fork detection, and no freshness proof; it
can be served a consistent but incomplete or stale log. The high-water rollback
check still works for a client that already observed a higher value. Changing
`change_id`, keying it, or adding a completeness proof would be wire-breaking and
belongs to a later contract.

### Approved `docs/threat-model/e2ee.md` outline

Issue #212 publishes the threat model following this outline. Issue #204
approves the outline. Changing the attacker classes or the protected-asset list
needs an amendment to this contract.

1. Scope, assets, assumptions, and excluded systems.
   - Protected: planner content in transit and at rest on the server, document
     keys, device private keys, membership integrity, epoch integrity, and the
     plaintext prefix.
   - Not protected: plaintext in the browser, a compromised device, delivered
     JavaScript, XSS, browser or OS compromise, and traffic analysis beyond the
     listed metadata.
2. Honest-relay class.
   - A correct but curious server, its storage, backups, logs, and operators.
   - Controls: AES-256-GCM payloads, wrapped DEKs, no Worker key, redacted logs,
     authenticated side records.
   - Residual: the metadata table above.
3. Active-relay class.
   - The server substitutes public keys, wraps, rosters, memberships,
     confirmations, transitions, epochs, or pages; withholds, reorders, replays,
     forks, rolls back, or denies.
   - Controls: canonical AAD, SAS confirmation on the trusted device, dual-MAC
     transitions, MAC-verified memberships and confirmations, monotonic
     checkpoint, sealed-prefix digest, AEAD tag, cursor high-water.
   - Residual: denial, incompleteness, freshness, and a consistent fork for a
     client without local evidence.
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
   limits of loopback and virtual-authenticator evidence.

## Artifact ownership and case inventory

### Artifact ownership

| Artifact                                                                             | Owner |
| ------------------------------------------------------------------------------------ | ----- |
| This contract, ADR-0016, ADR-0013 amendment note, `e2ee.mjs`, `e2ee-v1.json`         | #204  |
| Forward migration and repositories                                                   | #205  |
| Pairing, activation, rotation, revocation, and paused-cutover transactions           | #206  |
| Device keypair and pending registration                                              | #207  |
| Session AES payloads, epoch-1 initialization, sealed prefix, encrypted outbox        | #208  |
| Approved key transfer and retained-epoch enrollment                                  | #209  |
| Epoch rotation, authenticated transitions, revocation cutover, outbox reconciliation | #210  |
| Encryption status, device management, enrollment, and revocation UI                  | #211  |
| Threat model, blindness assertions, and metadata evidence                            | #212  |
| Packaged two-browser E2EE proof and `PHASE_6_E2EE_PROOF.md`                          | #213  |
| Phase 6 evidence, results, and milestone closeout                                    | #214  |

A device-bound append signal, a new suite, a changed envelope, and keyed
`change_id` are not owned by any Phase 6 issue. They need a new contract and
these edits: `docs/contracts/sync-v1.json` (a new case and fixture per new code
or field) and `packages/sync-contract/contract.mjs` (validation and limits), plus
an envelope version decision.

### `docs/contracts/sync-v1.json` cases owned by #208

New setup keys and cases:

| Fixture section or case                            | Assertion                                                                                   |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `key_state.epoch_one`                              | A committed epoch-1 key state with cutoff and digest.                                       |
| `key_state.paused`                                 | A paused cutover row with `write_paused` and `pending_cutover`.                             |
| `key_state_conflict`                               | The second epoch-1 initialization returns `409 key_state_conflict` plus the current state.  |
| `session_aes_append`                               | A valid AES envelope is accepted with the active `key_version`.                             |
| `session_none_append`                              | A session `none` append returns `409 plaintext_not_allowed` with no write.                  |
| `session_append_before_key_state`                  | A session AES append before initialization returns `409 key_not_initialized`.               |
| `post_cutoff_none_pull`                            | A pull page containing a post-cutoff `none` row returns `409 plaintext_not_allowed`.        |
| `sealed_prefix_boundary`                           | `none` rows at or below the cutoff are returned; the client checks the digest.              |
| `oversized_plaintext`                              | `262129` plaintext bytes map to `413 request_too_large`; `262128` maps to a 262144 payload. |
| `malformed_key_state_id` and `malformed_device_id` | Foreign, missing, and malformed resource identifiers are `404` or `400`.                    |
| `session_none_append_dev_bearer_control`           | The dev-bearer `none` path still succeeds, proving the downgrade gate is mode-scoped.       |

`packages/sync-contract/contract.mjs` edits owned by #208:

- Add `maxPlaintextBytes: 262128` to `SYNC_LIMITS`. The existing
  `maxPayloadBytes`, request, response, batch, and page limits are unchanged.
- Keep `validateEnvelope` mode-blind. `none` stays syntactically valid because
  the dev-bearer mode still uses it. Session-mode rejection is Worker policy, not
  a second shared validator.
- Keep the AAD array and the canonical envelope bytes unchanged.

### `docs/contracts/sync-v1.json` cases owned by #210

| Fixture section or case     | Assertion                                                                            |
| --------------------------- | ------------------------------------------------------------------------------------ |
| `epoch_superseded`          | A new change under a closed epoch returns `409 epoch_superseded` and writes nothing. |
| `epoch_unknown`             | An unknown or future `key_version` returns `409 epoch_unknown`.                      |
| `nonce_reuse`               | A distinct change reusing `(document, epoch, nonce)` returns `409 nonce_reuse`.      |
| `exact_duplicate_any_epoch` | An identical envelope is a no-write duplicate after rotation and after revocation.   |
| `mixed_epoch_batch`         | One invalid envelope rolls back the whole batch and consumes no sequence.            |
| `write_paused`              | An append while paused returns `409 write_paused`.                                   |
| `rotation_conflict`         | The losing rotation returns `409 rotation_conflict` plus the winner's state.         |
| `roster_mismatch`           | A stale expected roster hash returns `409 roster_mismatch`.                          |
| `revoked_device_denial`     | Device-identified actions return `403 device_revoked`; retained reads still succeed. |
| `key_state_replay`          | An older key state is rejected by the client checkpoint.                             |
| `epoch_budget_exhausted`    | The 65th share and the append cap return `409 epoch_budget_exhausted`.               |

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
| Device authority, consequences, deferred signal, narrowed claim                 | Device authority                            | #204, #212             |
| First-device CAS, loser behavior                                                | First device and epoch 1                    | #208                   |
| Key state, epochs, side records, one wrap, MAC hard stop                        | Key state, epochs, and side records         | #205, #208, #210       |
| Canonical bindings, one encoder, fixture, inline encoders rejected              | Canonical encodings                         | #204, #208, #209, #210 |
| AES-GCM wrapping, AES-KW rejection, HKDF info, DEK handles                      | Key wrapping and the DEK handle             | #208, #209             |
| SAS commit and reveal, code, expiry, attempts, trusted confirmation             | Pairing and the SAS ceremony                | #206, #209             |
| Retained epochs, deterministic order, empty-log proof                           | Enrollment scope and proof of key           | #209                   |
| Dual-MAC transitions, verified roster, revocation, pause, last device, catch-up | Rotation, epoch transitions, and revocation | #210                   |
| Append epoch rule, duplicate, supersession, outbox fidelity                     | Append, retry, supersession, and the outbox | #208, #210             |
| Sealed prefix, read-only pre-init, legacy outbox, fresh-document rejection      | Plaintext cutover                           | #208                   |
| `/api/v2` decision and ADR-0013 amendment                                       | API compatibility                           | #204, #208             |
| Error, cap, and limit table                                                     | Errors, caps, and limits                    | #204 through #213      |
| NIST budget, payload cap, request and response limits, padding                  | Nonce budget and payload limits             | #208, #210             |
| Residual metadata, guess confirmation, threat-model outline                     | Residual metadata and threat model          | #204, #212             |
| Deployment gates and deferred PRF                                               | Deployment gates                            | #207, #208, #213       |
| Case inventory for `sync-v1.json` and `contract.mjs`                            | Artifact ownership and case inventory       | #208, #210             |

## Verification

This contract is reviewed against ADR-0013, ADR-0015, the Phase 5 contract, the
current D1 schema in `apps/api/migrations/`, the browser storage layout in
`docs/PHASE_5.md`, and the Phase 6 issues.

Run inside `nix develop`:

```sh
just test
just test-d1
just lint
```

The focused canonical test is
`node --test tests/integration/e2ee-contract.test.mjs`. It checks every fixture
vector, every negative case, the undefined and null matrix, the SAS code rule,
the HKDF info separation, the device id derivation, the sealed-prefix digest,
the crypto-free module source, and the shared UUID rule.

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

# Phase 6 approved-device enrollment (#209)

This page records the HTTP and browser contract implemented by
[issue #209](https://github.com/beso1225/tanikun/issues/209). The normative
state, error, cap, and deployment tables stay in [Phase 6](PHASE_6.md); this page
fixes the JSON shapes, the local store keys, and the verification counts that the
routes and the browser enrollment module add.

## Scope

The issue adds enrollment only, for epochs that already exist. It transfers
every retained epoch `1..active_key_version` to one new pending device. It does
not create a rotation or an epoch transition, revoke a device, or build the
device-management UI. Those remain #210 and #211.

## Deployment gate

All nine routes share the explicit Phase 6 device gate introduced by #207. A
missing, unknown, or conflicting value keeps the pairing namespace closed. The
router does not dispatch a disabled path to this handler: the path takes the
active mode's ordinary unknown-route path, so its status, body, headers, and
Origin handling stay indistinguishable from any other unknown route. Default,
preview, and production Wrangler configs never carry the gate.

| Environment variable  | Required value                  |
| --------------------- | ------------------------------- |
| `PHASE6_DEVICE_GATE`  | `enabled`                       |
| `AUTH_MODE`           | `session`                       |
| `APP_ENV`             | `local` or `test`               |
| `AUTH_ORIGIN`         | exact same-origin page origin   |
| `RP_ID`               | matching WebAuthn RP ID         |
| `AUTH_RATE_LIMIT_KEY` | canonical 32-byte base64url key |

## Routes

Every route is session-authenticated, same-origin, and requires the
account-scoped `X-Tanikun-Device` credential as 43 canonical base64url
characters. State-changing routes require the CSRF header. Approval additionally
requires ADR-0015's five-minute recent authentication window.

| Method | Path                                                          | Device state                            | Recent auth |
| ------ | ------------------------------------------------------------- | --------------------------------------- | ----------- |
| POST   | `/api/v1/sync/documents/{id}/pairings`                        | pending new device                      | no          |
| GET    | `/api/v1/sync/documents/{id}/pairings/{pairing}`              | new pending or active trusted device    | no          |
| POST   | `/api/v1/sync/documents/{id}/pairings/{pairing}/commit`       | new pending or active trusted device    | no          |
| POST   | `/api/v1/sync/documents/{id}/pairings/{pairing}/reveal`       | participant                             | no          |
| POST   | `/api/v1/sync/documents/{id}/pairings/{pairing}/reject`       | trusted active device                   | no          |
| POST   | `/api/v1/sync/documents/{id}/pairings/{pairing}/approve`      | trusted active device                   | yes         |
| POST   | `/api/v1/sync/documents/{id}/pairings/{pairing}/activate`     | new pending device, or active read-back | no          |
| POST   | `/api/v1/sync/documents/{id}/pairings/{pairing}/cancel`       | participant                             | no          |
| GET    | `/api/v1/sync/documents/{id}/pairings/{pairing}/key-material` | approved new device                     | no          |

The Worker stores and validates public ceremony values, ciphertext, and opaque
MACs only. It never receives the SAS key, the code hash, the six-digit code, a
DEK, a wrap key, an ECDH secret, or wrap AAD bytes, and it never verifies a MAC
or recomputes a document digest.

### Reservation and ceremony bodies

`POST /pairings` takes an empty body, generates the 16-byte pairing identifier,
creates round 1, and returns `{ "pairing": { "pairing_id": "<22>", "state":
"reserved", "round": 1, "expires_at": <ms>, ... } }`. A second live reservation
for the same `(document, new device)` is `409 pairing_replayed`.

`GET /pairings/{pairing}` returns the public pairing state plus
`last_reset`, the new device's public key, and the trusted device's public key
once pinned:

```json
{
  "pairing": {
    "pairing_id": "<22>",
    "document_id": "<uuid>",
    "new_device_id": "<43>",
    "trusted_device_id": "<43 or null>",
    "state": "trusted_committed",
    "round": 1,
    "attempts": 0,
    "new_commitment": "<43>",
    "trusted_commitment": "<43 or null>",
    "new_nonce": "<43 or null>",
    "trusted_nonce": "<43 or null>",
    "new_reveal_mac": "<43 or null>",
    "trusted_reveal_mac": "<43 or null>",
    "cancel_reason": null,
    "terminal_reject_id": null,
    "created_at": 1767225600000,
    "updated_at": 1767225600000,
    "expires_at": 1767226200000
  },
  "last_reset": null,
  "new_device": {
    "device_id": "<43>",
    "state": "pending",
    "public_key": { "crv": "P-256", "x": "<43>", "y": "<43>" }
  },
  "trusted_device": null
}
```

The other mutations carry exactly these bodies and return
`{ "status", "pairing", ... }`:

| Route      | Body                                                                                |
| ---------- | ----------------------------------------------------------------------------------- |
| `commit`   | `{ "expected_round", "commitment" }`                                                |
| `reveal`   | `{ "expected_round", "nonce", "reveal_mac" }`                                       |
| `reject`   | `{ "expected_round", "reject_id" }`                                                 |
| `approve`  | `{ "expected_round", "grant_id", "grant": { "manifest", "mac" } }`                  |
| `activate` | `{ "expected_round", "grant_id", "grant": { "manifest", "mac" } }`                  |
| `cancel`   | `{ "expected_round", "reason": "user_cancel \| sas_mismatch \| grant_unverified" }` |

Every pairing mutation and retry compares `expected_round` before any state
change. An exact reject retry by `reject_id` and the old round returns the
recorded reset or terminal result. The reject response adds
`"reset": { "from_round", "to_round", "reject_id", "created_at" }`; the third
human rejection destroys the pairing with `409 attempts_exceeded`. A
cryptographic cancel moves the row to `failed` and charges no human attempt.

Approval stores one immutable grant snapshot and debits exactly one
active-epoch nonce share. An exact approved retry returns `status: "read_back"`
with the same snapshot and spends no second share. A different manifest for the
same pairing is `409 key_state_conflict` with top-level `key_state`. The
approval batch rechecks the admitting session digest, both session expiries,
the five-minute recent-auth window, and the approver's current unexpired device
credential at the SQL clock. A lost session is `unauthorized`, a crossed
recent-auth deadline is `recent_auth_required`, and a rotated or expired
credential is `device_session_invalid`; none publishes a snapshot or debits a
share.

Activation compares and sets the base rotation identifier and roster hash in one
batch, inserts the new device's wraps and `enrolled` membership, replaces the
active-epoch confirmation set, marks the device active, and consumes the pairing.
The exact lost-response retry returns `status: "read_back"` while the snapshot is
retained. A stale base returns `409 key_state_conflict` with top-level
`key_state` and leaves no live wrap slot. A stale or unverifiable grant is
canceled with `grant_unverified` (or `user_cancel` for a stale base) before the
browser deletes its local pin, so a fresh reservation is not blocked by the old
live pairing. The trusted browser persists the exact `{grant_id, manifest, mac}`
before approval and retries that request across a lost response or reload.

### Key material

`GET /pairings/{pairing}/key-material` is readable by the approved new device
only. It returns the frozen grant snapshot, never a live base row and never
another device's wraps:

```json
{
  "pairing": { "...": "..." },
  "grant": { "grant_id": "<22>", "manifest": { "...": "..." }, "mac": "<43>" },
  "base": {
    "key_version": 2,
    "rotation_id": "<22>",
    "roster_hash": "<43>",
    "proposed_roster_hash": "<43>"
  },
  "wraps": ["<one enrollment envelope for this device per retained epoch>"],
  "epochs": ["<closed epoch rows below base>"],
  "memberships": ["<closed historical membership records>"],
  "confirmations": ["<closed historical confirmation records>"],
  "transitions": ["<closed historical entering transitions>"],
  "page": { "after": 0, "next_after": 16, "has_more": false }
}
```

Closed historical epochs are served in ascending `key_version` pages of at most
16 rows. `?after=<key_version>&limit=<1..16>` moves the cursor; `limit` outside
that range is `400 malformed_request`. The manifest, base fields, and wraps are
returned only on the first page (`after = 0`); later pages carry only the
historical rows. The manifest already carries the entering base transition, so
a page boundary cannot hide it. The response is bounded by the ADR-0013 8 MiB
limit and fails closed with `503 temporarily_unavailable` if a page would
exceed it.

The trusted device's `GET /key-state` still returns all retained epochs and
records in one 8 MiB response (#208). A 4096-epoch, ten-device history can
exceed that bound, so #210 owns the wider key-state page and #213 owns the
packaged rotation/history proof at that scale. #209's proof is bounded by the
same handoff; it does not claim enrollment of a history that the trusted device
cannot read through #208.

## Error mapping

Errors use `{"error":{"code":"CODE"}}`. `429` adds `Retry-After`, `405` adds
`Allow`, and `409 key_state_conflict` adds the current `key_state` at the top
level.

| Status | Codes                                                                                                                                                                                                                                                         |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | `malformed_request`                                                                                                                                                                                                                                           |
| 401    | `unauthorized`                                                                                                                                                                                                                                                |
| 403    | `origin_forbidden`, `csrf_forbidden`, `recent_auth_required`, `device_revoked`, `device_session_invalid`                                                                                                                                                      |
| 404    | `not_found`                                                                                                                                                                                                                                                   |
| 405    | `method_not_allowed`                                                                                                                                                                                                                                          |
| 409    | `key_state_conflict`, `roster_mismatch`, `pairing_expired`, `pairing_replayed`, `pairing_round_stale`, `attempts_exceeded`, `device_pending`, `device_key_conflict`, `device_limit_exceeded`, `key_not_initialized`, `write_paused`, `epoch_budget_exhausted` |
| 413    | `request_too_large`                                                                                                                                                                                                                                           |
| 415    | `unsupported_media_type`                                                                                                                                                                                                                                      |
| 429    | `rate_limited`                                                                                                                                                                                                                                                |
| 503    | `temporarily_unavailable`                                                                                                                                                                                                                                     |

Pairing creation is limited to 5 per 10 minutes per `(account, new device)` and
20 per hour per account. Approval is limited to 10 per hour per account. The
limits are owned by `E2EE_RATE_LIMIT_POLICIES` and the shared auth limiter.

## Browser storage

The module uses the existing `tanikun-e2ee` database at version 1 and adds no
store. These records use the existing `grants` store.

| Key                                          | Record                                                                                                           |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `tanikun-e2ee-pairing-v1:<scope>`            | Pinned ceremony: pairing, round, role, both participant tuples, own nonce and commitment, consent, expiry, state |
| `tanikun-e2ee-grant-v1:<scope>:<pairing>`    | Staged grant snapshot, wraps, and closed historical epoch pages; never unwrapped before local confirmation       |
| `tanikun-e2ee-approval-v1:<scope>:<pairing>` | Exact `{grant_id, manifest, mac}` approval request, persisted before the trusted POST and reused on loss/reload  |
| `tanikun-e2ee-cancel-v1:<scope>`             | Minimal round-bound cancel retry retained only when the server cancel could not be confirmed                     |
| `tanikun-e2ee-reset-v1:<scope>`              | Verified reset marker: from/to rounds, both participant tuples, reject id, and observation time                  |

`<scope>` is the existing Phase 6 session scope, the JSON array
`["tanikun-e2ee-session-v1", account_handle, normalized_api_origin, document_id, profile_id]`.
The pairing and staged-grant keys reuse that scope; they do not introduce a
second IndexedDB namespace.
The six-digit code and its hash are never persisted. Pins and the staged grant
are deleted on expiry, cancel, round reset, and activation. A grant is unwrapped
only when the new device holds a local "compared and confirmed on the trusted
device" consent bound to `(pairing_id, round, sas_transcript_binding)`.

After activation the active epoch handle is persisted in
`tanikun-e2ee-epoch-v1:<scope>`, its wraps for every retained epoch in
`tanikun-e2ee-wrap-v1:<scope>:<epoch>`, and the active counter starts at `0` in
`tanikun-e2ee-counter-v1:<scope>:<epoch>`. The coordinator performs an expiry
sweep at creation and on a thirty-second timer, both under the same scoped
per-device Web Lock as ceremony writes; passive sweeps are strictly local (they
never call the session API or flush a pending cancel). Public methods await the
creation sweep, and a pending cancel is retried only by an authorized foreground
operation. Reservations call the bounded `cleanupExpired` primitive only after
device eligibility and both pairing-creation rate buckets pass; the share counter
is never refunded. A pending exact approval request is cleared after the confirmed
approval or terminal cleanup.

## Verification counts

- The SAS ceremony is two rounds: both sides commit a 32-byte nonce, then both
  reveal the nonce and `HMAC-SHA-256(sas_key, encodeSasReveal(role))`. Each side
  verifies the peer commitment and reveal MAC before deriving the code.
- `sas_key` and `grant_key` are separate HKDF outputs of the same static-static
  ECDH P-256 secret with `sasHkdfInfo` and `grantHkdfInfo`.
- The code is the first 128 bits of
  `HMAC-SHA-256(sas_key, encodeSasTranscript(...))` modulo `10^6`, displayed
  `XXX XXX`. The binding is a separate HMAC over
  `encodeSasTranscriptBinding(...)`.
- The trusted device recovers every epoch DEK `1..active_key_version`; a missing
  epoch aborts with client-only `retained_epoch_missing`.
- The new device runs exactly nine pre-activation verification steps:
  grant MAC and header, header/base fields, recipient AAD and provisional unwrap,
  proposed memberships and confirmations, base memberships and confirmations,
  epoch chain, closed historical epochs and terminal rotation identifier, sealed
  prefix, then its own confirmation and the retained-change sample.
- Step 9 decrypts the lowest-sequence retained change of every transferred epoch
  and verifies `Automerge.decodeChange(plaintext).hash === change_id`, the same
  decoder and change-hash rule as ordinary sync. An epoch with no retained change
  is proved by its authenticated confirmation; the empty-log own confirmation is
  the same proof.
- A failed step drops the provisional handles and fails closed with
  `grant_unverified`, `membership_unverified`, `transition_unverified`, or
  `decrypt_failed`. Activation is never attempted.
- Two tabs use one canonical per-scoped-device Web Lock and the account
  generation fence. Approval and activation recheck the live session and the
  generation before and after the proof; cleanup is conditional on the
  `(pairing_id, round)` it observed.

## Round 1 review revisions

The independent round 1 review requested hardening beyond the initial
implementation. The resolved changes are:

- The proof derives the grant key from the locally pinned trusted key, checks
  the header first, reconstructs every wrap from the MAC-authenticated manifest,
  and rejects a redundant wire wrap before any WebCrypto unwrap.
- Prefix and retained-change scans page to the observed high-water without the
  former 256-page proof cap, fail closed on a gap or regression, and verify real
  Automerge change hashes.
- Approval rechecks the session, recent-auth deadline, and device credential in
  the D1 write batch, and the trusted browser persists and retries the exact
  approval request.
- Every reveal path revalidates the fresh peer tuple, uses the local committed
  nonce for its own transcript side, and burns the pairing on malformed inputs.
- Terminal cleanup cancels the server pairing before dropping local state, the
  coordinator sweeps local expiry at creation and on a timer, and reservations
  opportunistically purge expired pairings and snapshots without refunding
  shares.
- Every transition is linked to the recomputed closing predecessor roster;
  cached epoch wraps are read in their real scope; one per-device lock and the
  account fence guard activation retries and durable promotion.
- The two-profile proof replays the duplicate from the enrolled replica and
  asserts both merged cursors equal the D1 high-water.
- The browser fake now enforces `attempts = 3`, and a table-driven matrix covers
  the manifest, membership, confirmation, transition, wrap, missing-epoch,
  expiry, and lost-approval failures.

## Round 2 review revisions

The round 2 review found no blocking issues and requested eight hardening
changes. The resolved changes are:

- Enrollment prefix and retained-change scans use validated monotonic cursor
  progress under the same 10,000-page ceiling as the Phase 6 prefix staging path;
  they no longer derive a page budget from `ceil(highWater / 100)`, which was
  wrong for byte-capped pages. The pending-device peek fails closed on an
  incomplete scan.
- Status identity, including `pairing_id`, is checked before a reset is
  interpreted; an inconsistent `last_reset` is `pairing_round_stale` rather
  than a SAS burn, and `confirmCompared` resolves the round first.
- Malformed first-page grants and `roster_mismatch` proof failures use the
  terminal `grant_unverified` burn path; a transient cancel failure leaves a
  minimal round-bound cancel record that the next reservation retries after
  dropping the staged bytes.
- Startup and timer expiry sweeps share the scoped per-device lock, pin writes
  recheck the deadline, local expiry attempts a round-bound `user_cancel`, and
  the shell caches one coordinator per scope with an explicit `close()`.
- An exact approval remains readable by the original approver after the
  recipient activates; the trusted browser reuses its saved request for that
  read-back and does not cancel an already-approved pairing when its local draft
  is missing.
- Approval authority diagnosis uses a fresh clock and a true mid-flight D1 batch
  test; opportunistic cleanup runs only after device eligibility and both
  creation rate buckets pass.
- The documentation now lists the three additional 409 codes, the approval and
  cancel records, the Automerge hash rule, the scoped per-device lock, and the
  creation/timer sweep.

## Round 3 review revisions

Round 3 had no blocking findings. The six consolidated hardening items were:

- The durable cancel retry record is written before the first cancel request;
  SAS burns use the same lifecycle, and `device_session_invalid` keeps the
  record until a later credential refresh flushes it.
- An inconsistent reset or identity response is `pairing_round_stale` without
  deleting the pinned state. A verified continuation requires a matching
  committed reset record. Server `pairing_round_stale`/`pairing_expired` reveal
  errors are preserved rather than converted to `sas_mismatch`.
- Approval read-back has one authority-checked, receipt-deadline-checked path
  for normal and post-batch diagnosis, including a pairing that activates
  between the row and recipient reads.
- Passive startup/timer expiry sweeps use the scoped device lock without
  `verifySession` or a session-touch request; user operations and remote
  mutations keep the live authority check. Local expiry still clears the pin
  when the session is inactive.
- Approval failure diagnosis keeps the admission `expectedRound` fence before
  expiring a pairing, and uses a fresh clock.
- A closed coordinator is evicted from the shell cache and recreated with a
  fresh startup sweep and timer; resume/reveal errors remain retryable.

## Round 4 review revisions

Round 4 had no blocking findings. The five consolidated hardening items were:

- A restart reconciles a cancel intent with any surviving pin, grant, or approval
  record before clearing the intent; newer rounds are preserved. The intent is
  written before the network request and SAS burns use the same lifecycle.
- An accepted reset must match the pinned participant identifiers and keys,
  start at the pinned round, and advance by exactly one round before the reset
  marker is written or the pin is deleted. Continuation also compares the saved
  reject id.
- Approval read-back requires the approver device to still be active in addition
  to the session, recent-auth, credential, and receipt-deadline checks; a
  revoked approver returns `device_revoked` with no mutation.
- Passive startup/timer sweeps are local-only. They may expire and delete local
  records, but remote cancel retries run only in authorized foreground
  operations, so an idle tab cannot extend its session.
- Queued work captures its generation before waiting for the device lock and
  refuses to run after disposal or a generation change. The reset marker record,
  passive sweep behavior, and verification counts are documented here.

## Round 5 review revisions

Round 5 had no blocking findings. The two consolidated hardening items were:

- A verified reset marker is retained on both participants. Cancellation during
  the interval between a human reset and the next commitment uses the marker's
  current `to_round`, sends that round-bound cancel through the durable cancel
  lifecycle, confirms a terminal response, and clears the marker.
- The shell calls `close()` instead of `clear()` when replacing cached
  enrollment coordinators, so a retained stale reference rejects new work while
  the replacement coordinator remains usable.

## Round 6 review revisions

The final review found one stale-round cancellation issue. A stale round is no
longer treated as a confirmed terminal cancellation: the foreground cancel path
resolves the current live round (or uses the verified reset marker), issues a
new round-bound `user_cancel`, and reports success only after a terminal server
state. Non-terminal and malformed cancel responses retain the durable retry
record; cryptographic burn failures remain tied to the round that failed.

## Round 7 review revisions

Round 7 had no blocking findings. The two final hardening items were:

- Failure cancellations use the same terminal-response check as foreground
  cancellation; a non-terminal HTTP 200 keeps the round-bound durable intent and
  is flushed by the next authorized action. Cryptographic burns still never
  retarget a newer round.
- A user cancellation persists its known pin/reset round before the first status
  read, so a transient network failure during that read preserves the intent for
  a later foreground flush.

## Local verification (2026-12-07)

| Command                                                                            | Result                    |
| ---------------------------------------------------------------------------------- | ------------------------- |
| `just fmt` and `just lint`                                                         | passed, 0 errors/warnings |
| `just test`                                                                        | 186 passed                |
| `just test-d1`                                                                     | 562 passed                |
| `just test-browser`                                                                | 210 passed                |
| `just test-sync`                                                                   | 49 passed, 1 skipped      |
| `just test-session-proof`                                                          | 18 passed, 3 skipped      |
| `nix build path:.#web path:.#api path:.#release`                                   | three outputs built       |
| `TANIKUN_WEB_DIST=... TANIKUN_API_DIST=... just test-session-proof`                | 21 passed                 |
| packaged API, release, E2EE contract, sync contract, deployment-config tests       | 48 passed                 |
| `git diff --name-only origin/main...HEAD -- packages/domain packages/requirements` | empty                     |

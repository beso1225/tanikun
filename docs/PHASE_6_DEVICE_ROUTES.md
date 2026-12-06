# Phase 6 device identity and credential routes (#207)

This page records the HTTP and browser contract implemented by
[#207](https://github.com/beso1225/tanikun/issues/207). The normative state,
rate-limit, and error tables stay in [Phase 6](PHASE_6.md); this page fixes the
JSON bodies, the response metadata, and the local store scope that the issue
adds.

## Deployment gate

Every route on this page is closed unless the deployment explicitly opens the
Phase 6 device gate:

| Environment variable  | Required value | Other requirements                                              |
| --------------------- | -------------- | --------------------------------------------------------------- |
| `PHASE6_DEVICE_GATE`  | `enabled`      | `AUTH_MODE=session`, `APP_ENV=local` or `test`                  |
| `AUTH_ORIGIN`         | exact origin   | `https://localhost:4300` in this milestone                      |
| `RP_ID`               | `localhost`    | matches the Phase 5 configuration                               |
| `AUTH_RATE_LIMIT_KEY` | 32-byte key    | canonical base64url, as in Phase 5                              |
| `DEV_AUTH`            | absent         | dev-bearer configuration is never combined with session devices |

A missing, unknown, or conflicting value keeps the device namespace closed. The
API router does not dispatch a disabled device path to the device handler: the
path takes the active mode's ordinary unknown-route path, so its status, body,
headers, Origin handling, and CORS behavior are byte-identical to any other
unknown route. In session mode a wrong Origin is therefore `403
origin_forbidden`, exactly as for an unknown path, and in dev-bearer mode the
ordinary CORS headers are applied. The default, preview, and production
Wrangler configurations never carry the gate;
`scripts/check-deployment-config.mjs` rejects it in every config section and
`tests/integration/deployment-config.test.mjs` verifies the rejection.

> Amendment (#207, round 1): the earlier "404 before Origin" reading of the
> Phase 6 deployment-gate row is superseded for this namespace. The gate stays
> fail-closed, but indistinguishability is defined against the active mode's
> unknown-route response, because a closed device path must not reveal that the
> namespace exists by skipping the mode's normal Origin and CORS behavior.

For local manual development, the gate is still an explicit operator step:

```sh
AUTH_RATE_LIMIT_KEY="$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
pnpm exec wrangler dev --local --config wrangler.jsonc \
  --var AUTH_MODE:session --var APP_ENV:local \
  --var AUTH_ORIGIN:https://localhost:4300 --var RP_ID:localhost \
  --var "AUTH_RATE_LIMIT_KEY:$AUTH_RATE_LIMIT_KEY" \
  --var PHASE6_DEVICE_GATE:enabled
```

## Rejection order

The device routes follow the Phase 5 order. A disabled namespace never enters
this list; it is the mode's unknown-route path. For an enabled namespace:

1. Exact Origin and `Sec-Fetch-Site`: `403`.
2. Route existence: `404`.
3. Method: `405` with `Allow`.
4. Session: `401`; an `Authorization` header is `400`.
5. CSRF on every state-changing route: `403`.
6. Recent auth on the recovery and recovery-key routes: `403`.
7. Document ownership, then a foreign or missing device: `404`.
8. Media type, body syntax, and canonical request-shape validation: `415`,
   `413`, `400`.
9. Fixed-window rate buckets: `429`.
10. Credential policy, state, window, session binding, signature, and the
    operation: `403`, `401`, `409`, `200`.
11. Storage or unexpected failure: redacted `503`.

Request shape and canonical field values are validated before the rate bucket;
state, window, session binding, and signature checks stay after it, matching
the Phase 5 order.

A missing and a foreign document or device are indistinguishable `404`.
Recovery options, verify, and confirm are the only routes exempt from
`X-Tanikun-Device`; they still require the session, CSRF, exact Origin, recent
auth, and a device owned by the session.

## Device credential header

`X-Tanikun-Device` carries the 32-byte device credential as 43 canonical
base64url characters. The Worker stores only its SHA-256 digest and expiry. A
missing, duplicated, non-canonical, expired, mismatched, or foreign credential
is `403 device_session_invalid`. The header is same-origin only, never logged,
never returned, and never sent on append or pull.

The route table, per the contract:

| Method | Path                                                            | Device state    | Recent auth | Credential header |
| ------ | --------------------------------------------------------------- | --------------- | ----------- | ----------------- |
| POST   | `/api/v1/sync/documents/{id}/devices`                           | any session     | no          | optional          |
| GET    | `/api/v1/sync/documents/{id}/devices`                           | any session     | no          | not used          |
| POST   | `/api/v1/sync/documents/{id}/devices/{device}/renew/options`    | active, revoked | no          | current only      |
| POST   | `/api/v1/sync/documents/{id}/devices/{device}/renew/confirm`    | active, revoked | no          | current or grace  |
| POST   | `/api/v1/sync/documents/{id}/devices/{device}/recovery/options` | active, revoked | yes         | exempt            |
| POST   | `/api/v1/sync/documents/{id}/devices/{device}/recovery/verify`  | active, revoked | yes         | exempt            |
| POST   | `/api/v1/sync/documents/{id}/devices/{device}/recovery/confirm` | active, revoked | yes         | exempt            |
| POST   | `/api/v1/sync/documents/{id}/devices/{device}/recovery-key`     | active, revoked | yes         | current only      |

## Device metadata and the missing `last_seen`

Registration and the device list return only server-derivable metadata:

```json
{
  "device_id": "<43-character base64url>",
  "created_at": 1767225600000,
  "state": "pending",
  "activated_at": null,
  "revoked_at": null,
  "credential_expires_at": 1808761600000
}
```

`last_seen` is deliberately absent. Phase 6 appends stay device-blind: the
envelope, its AAD, and `/pull` carry no device identifier, so the server can
never attribute an append to a device and cannot derive a truthful last-seen
time. The list also never returns the credential, a recovery private key, or
key material.

## Registration

```json
POST /api/v1/sync/documents/{id}/devices
{
  "device_id": "<43-character base64url>",
  "public_key": { "crv": "P-256", "x": "...", "y": "..." },
  "recovery_public_key": { "crv": "P-256", "x": "...", "y": "..." },
  "registration_recovery": "<32 random bytes as base64url>"
}
```

`registration_recovery` is required for a new row and optional for an
authenticated completion acknowledgement on an existing row.

A new row is created `pending` and the response adds a one-time
`credential`:

```json
{
  "device": { "...": "metadata above" },
  "credential": "<43-character base64url>",
  "credential_revision": 0
}
```

- The Worker never computes the device identifier from the public key. The
  browser derives it from the contract preimage; the Worker compares only
  stored identifiers.
- Re-registering the same `(device_id, public_key)` with the current,
  unexpired credential returns `200` and never re-issues. The response omits
  `credential`. This is also the authenticated completion acknowledgement: it
  proves the credential is installed and clears the retained bootstrap digest on
  a pending row, so the bootstrap proof is not left usable after installation.
  The acknowledgement is `200` only while the presented credential is still the
  installed one and the bootstrap digest is cleared or already absent.
- The one-shot bootstrap replacement increments `credential_revision`; the
  registration response carries `credential_revision`, so a late initial
  response cannot overwrite the replacement installed by another tab.
- Re-registering with the body's bootstrap `registration_recovery` while the
  row is still `pending` and never approved issues one replacement credential,
  then clears the stored digest. A second presentation is
  `403 device_session_invalid`.
- A plain session-only re-registration of an existing row, including an active
  or revoked row, is `403 device_session_invalid` and changes nothing.
- A different public key under the same identifier is
  `409 device_key_conflict`.
- The account may hold at most 10 non-revoked (`pending` or `active`) devices.
  An eleventh is `409 device_limit_exceeded`. Registration is 10 per hour per
  account; the limit returns `429 rate_limited` with `Retry-After`.
- A signed-in revoked or pending profile can present another device's public
  identifier and still gains nothing: registration creates only its own
  pending row, and activation and key retrieval require a fresh approved grant
  owned by #209. A same-account profile without the credential, the bootstrap
  secret, or the recovery key cannot act as that device.
- If the local bootstrap proof is gone while the server row is still `pending`
  with a different digest, `prepareRegistration` necessarily creates a fresh
  proof the server will refuse. That is an unrecoverable registration attempt:
  the browser must create a new pending device, not silently reuse the old row
  or assume the proof still matches.

## Two-phase credential renewal

`POST .../renew/options` (empty body) requires the current unexpired credential
and is accepted only in the 30 days before `credential_expires_at`. A request
outside that window is `409 credential_rotation_stale`; an expired credential
is `403 device_session_invalid`. The response is:

```json
{
  "rotation_id": "<16 bytes>",
  "credential": "<32 bytes>",
  "expires_at": 1767226200000
}
```

The current credential stays valid. A second options call replaces the pending
candidate, so only the latest `rotation_id` confirms.

`POST .../renew/confirm` takes `{ "rotation_id": "...", "credential": "..." }`.
The current credential authenticates the pending mutation. Confirm
compare-and-sets the candidate digest, the session digest, both revisions, and
the predecessor's unexpired `credential_expires_at`, installs the credential,
keeps the predecessor for ten minutes, and resets the expiry. An exact committed
retry returns `200` with either the installed candidate or the matching grace
predecessor. The grace predecessor authorizes only that exact read-back: any
other request with it is `403 device_session_invalid`. A stale, expired,
superseded, or different-session candidate presented with the current credential
is `409 credential_rotation_stale`. The confirm response adds the server-derived
`grace_expires_at` and `credential_revision`, and both the install batch and the
committed read-back return the device projection from the same guarded database
view that authorized the response. The browser installs the one-year credential
lifetime and the ten-minute grace deadline instead of the candidate's staging
expiry. A successful confirm returns:

```json
{
  "device": { "...": "metadata above" },
  "grace_expires_at": 1767226200000,
  "credential_revision": 1
}
```

On restart, a same-session expired slot is not discarded first: the client asks
for the exact committed read-back with the persisted candidate as the header,
even after the staging and grace deadlines, because the server may already have
installed it. If that read-back fails, the caller retries the exact body with
the predecessor under the server's current or live-grace rules; only after both
attempts fail does it clear the slot and restart.

> Amendment (#207, round 1): a renewal options call more than 30 days before
> `credential_expires_at` returns `409 credential_rotation_stale`. The Phase 6
> error table defines that code for confirm; the route reuses it for the
> pre-window refusal until the contract adds a dedicated code. An expired
> credential remains `403 device_session_invalid`.

## Two-phase ECDSA recovery

`POST .../recovery/options` (empty body, recent auth) returns:

```json
{
  "challenge_id": "<16 bytes>",
  "challenge": "<32 bytes>",
  "expires_at": 1767225900000
}
```

The challenge lives 300 seconds and there is one live challenge per device; a
new options call replaces it. The browser signs the canonical preimage
`["tanikun-e2ee-v1","device-recovery",account_handle,device_id,challenge]`
with its non-extractable P-256 ECDSA recovery key and sends the raw 64-byte
`r||s` pair to `POST .../recovery/verify` as
`{ "challenge_id": "...", "signature": "..." }`. The Worker verifies the
signature with Web Crypto and stages, but does not activate,
`{ "recovery_id": "...", "credential": "...", "expires_at": ... }`. The
challenge is single-use; a failed, expired, replayed, or revision-mismatched
challenge returns `401 device_recovery_failed` and a failed signature still
consumes it.

`POST .../recovery/confirm` (recent auth, no device header) takes
`{ "recovery_id": "...", "credential": "..." }` and installs the candidate
with the same revision, session, and recent-auth compare-and-set as renewal.
The response adds `grace_expires_at` and `credential_revision`. An exact
committed retry returns `200`; a delayed or superseded confirm returns `409
credential_rotation_stale`. A newer credential or recovery-key revision
invalidates every older challenge and candidate, so the first of a renewal and
a recovery wins and the loser restarts.

## Recovery-key replacement

`POST .../recovery-key` requires the current unexpired credential (not the
grace copy), CSRF, recent auth, and:

```json
{
  "operation_id": "<16 bytes>",
  "recovery_public_key": { "crv": "P-256", "x": "...", "y": "..." }
}
```

The operation replaces the stored recovery public key, increments
`recovery_key_revision`, and deletes every pending recovery challenge and both
candidate kinds, so a pending renewal candidate has to restart. An exact retry
by `operation_id` and the same key returns `200`; the same operation id with a
different key is `409 device_key_conflict`.

## Rate limits

| Route            | Bucket                                                  |
| ---------------- | ------------------------------------------------------- |
| registration     | 10 per hour per account                                 |
| renewal options  | 10 per hour per account                                 |
| renewal confirm  | 20 per hour per account                                 |
| recovery options | 5 per 10 minutes per device and 20 per hour per account |
| recovery verify  | 10 per 10 minutes per device                            |
| recovery confirm | 20 per hour per account                                 |
| recovery-key     | 5 per hour per account                                  |

Every exceeded window is `429 rate_limited` with `Retry-After`. The device list
is an unbudgeted authenticated read. `429` and `409` responses never consume or
write a device row.

## Browser device-key and E2EE store

`apps/web/public/device-keys.js` is a module for #208 and later flows. It adds
no UI and no payload encryption.

- Database `tanikun-e2ee`, version 1, with the contract stores `keys`, `wraps`,
  `counters`, `pairings`, `grants`, `credentials`, `recoveries`,
  `recovery_keys`, and `recovery`. `tanikun-planner` stays at version 1 and is
  never touched.
- The scope key is a JSON array of the account handle, the normalized API
  origin, the planner document id, and a profile id. It is not the Phase 5
  `account:<handle>:planner` key and not the Phase 5 sync key.
- The device key is an ECDH P-256 private `CryptoKey` with `deriveKey` and
  `deriveBits` usages. The recovery key is an ECDSA P-256 private `CryptoKey`
  with the `sign` usage. Both keypairs are generated with
  `extractable: false`; Web Crypto still exports the public point, and the
  persisted private `CryptoKey` is used directly. No code path exports, returns,
  logs, or serializes the private scalar.
- The device identifier is the canonical base64url SHA-256 of
  `encodeDeviceIdPreimage` from `packages/sync-contract/e2ee.mjs`.
- The store persists the account-scoped credential and the durable renewal and
  recovery slots. `prepareRegistration` creates the keypair and the bootstrap
  recovery secret under one lock before the request; `completeRegistration`
  installs the credential and retains the bootstrap proof through the durable
  write. `acknowledgeRegistration` deletes the local proof only after the
  authenticated completion acknowledgement succeeds. Installation writes the
  one-year `credential_expires_at` and the server's `grace_expires_at`, and a
  recovery installation updates the credential and removes its staged record in
  one transaction.
- `resolveCredentialMaintenance` implements the contract's restart branch over
  the durable slots: `installed_read_back`, `committed_read_back`,
  `grace_read_back`, `complete_pending`, `recovery_confirm`, or a fenced discard
  plus `restart_renewal`/`restart_recovery`. A committed confirm whose response
  was lost is resolved by `committed_read_back` before any discard, even after
  the staging and grace deadlines. A re-sign-in (different session digest) never
  reuses an old candidate, and a second tab that replaces the slot makes an
  older confirm fail `candidate_mismatch` instead of installing the wrong
  candidate.
- The durable slots bind a session discriminator, never the raw Phase 5 CSRF
  token. The shipped flow entry points take the raw token, derive
  `base64url(SHA-256("tanikun-e2ee-session-discriminator-v1:" + token))`, and
  persist only that 43-character discriminator. It is stable across reloads and
  changes on a re-sign-in, while the raw token stays in memory and never enters
  IndexedDB. The low-level slot methods require the already-derived
  discriminator.
- Key creation takes the per-device Web Lock
  `tanikun-e2ee-device:<scope>`, so concurrent tabs of one account create
  exactly one identity and one bootstrap proof. Candidate writes take
  `tanikun-e2ee-credential:<scope>`. Session mutations require the Web Locks
  API and fail closed with `locks_unavailable` when `navigator.locks` is
  unavailable; there is no unlocked fallback.
- The shipped `registerDeviceFlow`, `renewDeviceFlow`, `recoverDeviceFlow`, and
  `maintainDeviceFlow` entry points hold the per-device flow lock
  `tanikun-e2ee-flow:<scope>` across their whole request ordering: options or
  verify, durable staging, confirm or committed read-back, and installation.
  Registration uses the same lock around prepare, HTTP registration, durable
  installation, and acknowledgement, and orders reordered responses by the
  server's `credential_revision` so a late initial response cannot replace the
  one-shot replacement. A second tab therefore cannot overwrite the local slot
  while an earlier confirm has committed on the server; each individual write
  still takes the short auth-lock fence.
- The entry points accept an injected transport with `register`,
  `renewOptions`, `renewConfirm`, `recoveryOptions`, `recoveryVerify`, and
  `recoveryConfirm` async methods. They pass the device identifier and the
  current credential where the route needs `X-Tanikun-Device`; the transport
  returns the parsed success JSON and rejects a non-success response with
  `{status, code, retryAfter}` (`status` 0 means a lost response). A lost
  response, `429`, `408`, `425`, `5xx`, a session or recent-auth admission
  failure, and any unknown 4xx keep the durable slot and return `pending` with
  the reason and optional `retryAfterSeconds`; only the route's definitive
  candidate/proof codes (`credential_rotation_stale`,
  `device_session_invalid`, `device_recovery_failed`, expired or replayed
  challenges, and an invalid signature) may discard a renewal or recovery
  slot. A definitive code wins over `401`, so `401 unauthorized` preserves
  staged state while `401 device_recovery_failed` is a rejected ECDSA proof.
  `device_limit_exceeded`, `device_key_conflict`, and `malformed_request` are
  registration-only definitive throws; the same `400 malformed_request` during
  a renewal or recovery confirm read-back keeps the possibly committed slot. `maintainDeviceFlow`
  selects and executes the restart action under one flow lock, returns `idle`
  when another tab has already cleared the slot, and dispatches
  `restart_recovery` to the recovery branch. When both renewal read-backs are
  definitively rejected and the predecessor can no longer start options
  (`403 device_session_invalid`), maintenance dispatches the recovery branch
  under the same lock rather than stopping idle.
- Every session continuation takes the shared Phase 5 auth mutation lock
  `tanikun-auth-v1` (the same lock `auth-state.js` and `sync-coordinator.js`
  use) and requires a bound `fence`. The fence is checked inside the lock before
  the operation and again before the lock is released, so an account switch
  cannot interleave with the IndexedDB commit. A missing fence is
  `generation_required`; a stale generation aborts without adopting the
  continuation.
- Cleared storage or a new browser profile has a new partition, so it creates a
  new pending device with a new key. A registered device is never silently
  replaced; the old server row stays until a later explicit revocation (#210).
- Alice to Bob to Alice keeps Alice's key and credential records; Bob's scope
  is separate, and neither is visible from the other.

## Tests

```sh
just test-d1            # apps/api/test/device-routes.test.mts
just test-device-keys   # tests/integration/device-keys-browser.test.mjs
just test
just lint
```

The Worker/D1 suite covers ownership, pending-by-default registration,
idempotency without re-issue, the lost-response bootstrap reissue and its
authenticated completion acknowledgement, `device_key_conflict`, the ten-device
cap, every rate bucket with `Retry-After`, the disabled namespace matching an
unknown route in session, dev-bearer, and default modes and across Origin
values, foreign and missing `404`, a revoked profile presenting another
device's identity, both two-phase flows including the grace committed read-back,
grace misuse `403`, real P-256 ECDSA signatures, replay, concurrent verify,
concurrent duplicate confirms and recovery-key retries with committed
expiry/grace projections, staging-time samples, revision-change staging guards,
live-session and recent-auth guards on staging and consumption, predecessor
expiry in the renewal CAS, literal JSON `null` ordering, the account-level
recovery options bucket, the new-row-without-proof `400`, cross-account refusal,
candidate expiry, race resolution, and recovery-key replacement. The Chromium
suite covers non-extractable key generation, identifier derivation, persistence
across reload, account switching, single creation across tabs, shared-auth-lock
serialization with an in-flight switch, generation fencing, concurrent
registration with one bootstrap proof, the retained proof and acknowledgement,
reordered registration responses ordered by `credential_revision`, installed
credential expiry, atomic recovery installation, the committed read-back after
both restart deadlines, the shipped registration/renewal/recovery entry points
with an injected transport, a dropped committed confirm restarted through
`maintainDeviceFlow` after both deadlines, concurrent shipped renewal flows with
a delayed response, the absence of the raw CSRF token from every IndexedDB
record, the whole renewal flow under the per-device flow lock, the fail-closed
no-Web-Locks path, the restart decision branches, a second tab replacing a
candidate, and the unchanged `tanikun-planner` database.

## Deferred

`#208` owns session AES, epoch-1 key state, and the sealed prefix. `#209` owns
pairing, grants, and activation. `#210` owns revocation and rotation.
`#211` owns the device UI. No planner payload is encrypted by this issue, and a
`pending` row authorizes no append, key read, or wrap.

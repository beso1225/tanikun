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

A missing, unknown, or conflicting value returns the same `404 not_found` as
an unknown route, before Origin, session, route validation, or D1 access. The
default, preview, and production Wrangler configurations never carry the gate;
`scripts/check-deployment-config.mjs` rejects it in every config section and
`tests/integration/deployment-config.test.mjs` verifies the rejection.

## Rejection order

The device routes follow the Phase 5 order, with the gate first:

1. Phase 6 device gate: `404`.
2. Exact Origin and `Sec-Fetch-Site`: `403`.
3. Route existence: `404`.
4. Method: `405` with `Allow`.
5. Session: `401`; an `Authorization` header is `400`.
6. CSRF on every state-changing route: `403`.
7. Recent auth on the recovery and recovery-key routes: `403`.
8. Document ownership, then a foreign or missing device: `404`.
9. Media type and body, then the fixed-window rate buckets: `415`, `413`,
   `400`, `429`.
10. Device credential policy, then the operation: `403`, `401`, `409`, `200`.
11. Storage or unexpected failure: redacted `503`.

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

A new row is created `pending` and the response adds a one-time
`credential`:

```json
{
  "device": { "...": "metadata above" },
  "credential": "<43-character base64url>"
}
```

- The Worker never computes the device identifier from the public key. The
  browser derives it from the contract preimage; the Worker compares only
  stored identifiers.
- Re-registering the same `(device_id, public_key)` with the current,
  unexpired credential returns `200` and never re-issues. The response omits
  `credential`.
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
compare-and-sets the candidate digest, the session digest, and both revisions,
installs the credential, keeps the predecessor for ten minutes, and resets the
expiry. An exact committed retry returns `200` with either the installed
candidate or the matching grace predecessor. The grace predecessor authorizes
only that exact read-back: it is `409 credential_rotation_stale` for a
different candidate and `403 device_session_invalid` on every other route. A
stale, expired, superseded, or different-session candidate is `409
credential_rotation_stale`.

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
with the same revision and session compare-and-set as renewal. An exact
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
  with the `sign` usage. Both persisted private keys are non-extractable.
  Generation exports the public point once and re-imports the private scalar as
  a non-extractable key; no code path returns, logs, or serializes it.
- The device identifier is the canonical base64url SHA-256 of
  `encodeDeviceIdPreimage` from `packages/sync-contract/e2ee.mjs`.
- The store persists the account-scoped credential and the pending renewal
  candidate. `prepareRegistration` writes the bootstrap recovery secret before
  the request; `completeRegistration` installs the credential and deletes that
  secret in one transaction.
- Key creation takes the per-device Web Lock
  `tanikun-e2ee-device:<scope>` and falls back to an IndexedDB `add` when Web
  Locks are unavailable, so concurrent tabs of one account create exactly one
  identity. Candidate writes take
  `tanikun-e2ee-credential:<scope>`.
- Every write accepts a caller `fence` (the account generation check) and runs
  it before the commit. A sign-in switch therefore aborts a registration or
  candidate continuation instead of adopting it.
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
idempotency without re-issue, the lost-response bootstrap reissue,
`device_key_conflict`, the ten-device cap, `429` with `Retry-After`, the closed
gate, foreign and missing `404`, a revoked profile presenting another device's
identity, both two-phase flows including the grace committed read-back and
misuse refusal, real P-256 ECDSA signatures, replay, concurrent verify, cross-
account refusal, candidate expiry, race resolution, and recovery-key
replacement. The Chromium suite covers key generation, identifier derivation,
non-extractability, persistence across reload, account switching, single
creation across tabs, generation fencing, and a new browser profile.

## Deferred

`#208` owns session AES, epoch-1 key state, and the sealed prefix. `#209` owns
pairing, grants, and activation. `#210` owns revocation and rotation.
`#211` owns the device UI. No planner payload is encrypted by this issue, and a
`pending` row authorizes no append, key read, or wrap.

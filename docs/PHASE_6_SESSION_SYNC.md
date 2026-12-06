# Phase 6 session payload encryption (#208)

This page records the HTTP bodies and the browser storage contract implemented
by [issue #208](https://github.com/beso1225/tanikun/issues/208). The normative
state, error, cap, and deployment tables stay in [Phase 6](PHASE_6.md); this page
fixes the JSON shapes, the local store keys, and the exact single-device handoff
to [#209](https://github.com/beso1225/tanikun/issues/209).

## Deployment gate

Both key-state routes share the explicit Phase 6 route gate introduced by
[#207](PHASE_6_DEVICE_ROUTES.md):

| Environment variable  | Required value                  |
| --------------------- | ------------------------------- |
| `PHASE6_DEVICE_GATE`  | `enabled`                       |
| `AUTH_MODE`           | `session`                       |
| `APP_ENV`             | `local` or `test`               |
| `AUTH_ORIGIN`         | exact same-origin page origin   |
| `RP_ID`               | matching WebAuthn RP ID         |
| `AUTH_RATE_LIMIT_KEY` | canonical 32-byte base64url key |

A missing, unknown, or conflicting value keeps the key-state namespace closed.
The router does not dispatch a disabled path to this handler: the path takes the
active mode's ordinary unknown-route path, so its status, body, headers, and
Origin handling stay indistinguishable from any other unknown route. The
default, preview, and production Wrangler configs never carry the gate;
`scripts/check-deployment-config.mjs` rejects it in every config section.

## Routes

Both routes are session-authenticated and same-origin. `{id}` is the document.
`POST` additionally requires the CSRF header and ADR-0015's five-minute recent
authentication window. Both require the account-scoped `X-Tanikun-Device`
credential as 43 canonical base64url characters. The Worker stores only its
SHA-256 digest and expiry and never returns it.

| Method | Path                                    | Device state                               |
| ------ | --------------------------------------- | ------------------------------------------ |
| GET    | `/api/v1/sync/documents/{id}/key-state` | active or revoked; a pending read is `403` |
| POST   | `/api/v1/sync/documents/{id}/key-state` | pending, or an active exact read-back      |

### `GET` response

```json
{
  "key_state": {
    "document_id": "<uuid>",
    "active_key_version": 1,
    "roster_hash": "<43>",
    "plaintext_cutoff_seq": 3,
    "plaintext_prefix_digest": "<43>",
    "write_paused": false,
    "pending_cutover": false,
    "rotation_id": "",
    "updated_at": 1767225600000
  },
  "cursor": 3,
  "caller": { "device_id": "<43>", "state": "active" },
  "epochs": [
    {
      "document_id": "<uuid>",
      "key_version": 1,
      "created_at": 1767225600000,
      "closed_at": null,
      "change_count": 1,
      "roster_hash": "<43>",
      "share_count": 1
    }
  ],
  "wraps": ["<the caller's own key envelopes only>"],
  "memberships": ["<all epoch membership records>"],
  "confirmations": ["<all epoch confirmation records>"],
  "transitions": ["<all epoch transitions>"]
}
```

`key_state` is `null` before initialization and `cursor` is the owned
document's `last_seq`. No route returns another device's wraps. The caller's
memberships, confirmations, and transitions carry no secret and are returned so
the client can recompute the roster hash and verify every MAC.

Issue #208 has exactly one epoch, so this response returns that epoch's records. #210
owns retained-epoch paging and any wider key-state response page. Until then the
route applies the unchanged ADR-0013 8 MiB response cap as a defensive bound and
fails closed with `503 temporarily_unavailable` if a future row set would exceed
it.

### `POST` epoch-1 body

```json
{
  "expected_cutoff": 3,
  "roster_hash": "<43>",
  "plaintext_prefix_digest": "<43>",
  "wrap": { "context": "self", "suite": "P-256/HKDF-SHA-256/AES-256-GCM" },
  "membership": { "role": "self", "pairing_id": "" },
  "confirmation": { "context": "self", "plaintext_cutoff_seq": 3 }
}
```

The exact key sets are validated with the shared canonical encoders in
`packages/sync-contract/e2ee.mjs`. The Worker checks structure, identifiers,
canonical points and MAC shapes, ownership, the cutoff compare-and-set, device
state, and the exact epoch-1 self-wrap plus membership identity. It never
decrypts, derives a key, verifies a MAC, or computes a digest.

A successful body returns `200`:

```json
{
  "status": "initialized",
  "key_state": { "...": "..." },
  "epoch": { "...": "..." },
  "wrap": { "...": "..." },
  "membership": { "...": "..." },
  "confirmation": { "...": "..." }
}
```

`status` is `read_back` for the exact retry. The operation identity is the
stored epoch-1 self wrap plus the stored epoch-1 membership for the calling
device, compared byte for byte. The confirmation is deliberately excluded from
the identity because a later enrollment may reissue it.

Errors use `{"error":{"code":"CODE"}}`. `key_state_conflict` adds the current
`key_state` at the top level and `cutoff_conflict` adds the integer `cutoff`.
A malformed document id is `400`; a missing or foreign id is `404`; a missing,
pending-read, expired, or mismatched device credential is
`403 device_session_invalid`; an AES row without key state is
`503 temporarily_unavailable`; initialization is limited to 5 per hour per
account with `429 rate_limited`.

## Session sync policy

`POST /api/v1/sync/documents/{id}/changes` runs the contract order from
`docs/PHASE_6.md`: structural validation, log-integrity and gap guard,
`key_not_initialized`, byte-equal duplicate, `change_conflict`,
`plaintext_not_allowed`, `write_paused`, `epoch_unknown`, `epoch_superseded`,
`nonce_reuse`, `epoch_budget_exhausted`, atomic write.

`GET /api/v1/sync/documents/{id}/changes` stays read-only before key state
exists, so the first device can seal the retained prefix. Once key state exists,
a page that would return a `crypto_algorithm: "none"` row above
`plaintext_cutoff_seq` is refused whole with `409 plaintext_not_allowed`; the
Worker never skips the row. Dev-bearer runs only the unchanged ADR-0013 rules
and still accepts `none` with no Phase 6 state.

## Browser storage (`tanikun-e2ee`, version 1, no new stores)

| Store      | Key prefix                             | Record                                                            |
| ---------- | -------------------------------------- | ----------------------------------------------------------------- |
| `keys`     | `tanikun-e2ee-epoch-v1:<scope>`        | Non-extractable DEK handle, membership and confirmation HMAC keys |
| `wraps`    | `tanikun-e2ee-wrap-v1:<scope>:<epoch>` | The device's own verified key envelope                            |
| `counters` | `tanikun-e2ee-counter-v1:<scope>:<e>`  | `{counter, highWater, claim}`; created at `0` once per epoch      |
| `grants`   | `tanikun-e2ee-prefix-v1:<scope>`       | Sealed-prefix staging cursor, verified change-id list, high-water |
| `grants`   | `tanikun-e2ee-init-v1:<scope>`         | Exact pending epoch-1 request kept across a lost response         |

`<scope>` is the JSON array
`["tanikun-e2ee-session-v1", account_handle, normalized_api_origin, document_id, profile_id]`,
so no field can absorb another. The nonce counter increments in one IndexedDB
transaction before every AES-GCM encryption; the 12-byte IV is fresh random
CSPRNG output, never derived from the counter. A missing counter beside an
existing claim, a counter below its persisted high-water, a per-device share at
`2^24`, or a `nonce_reuse` response stops the epoch and preserves the planner
and outbox.

## Single-device scope and the #209 handoff

Issue #208 creates and uses exactly one epoch-1 key on the account's first device. It
does not transfer a key, add a second device, rotate, or revoke. The two-profile
same-account cases removed from the packaged Phase 5 proof are:

| Removed case                                                   | Handed to |
| -------------------------------------------------------------- | --------- |
| `two Alice replicas converge over real session HTTP`           | #209      |
| second-replica discoverable sign-in and `resetReplicaToServer` | #209      |
| two-profile offline edit exchange and convergence              | #209      |
| exact duplicate retry from a second replica                    | #209      |
| two-profile server, outbox, and head equality                  | #209      |

The single-device replacement in `tests/integration/session-replica-proof.test.mjs`
keeps every security assertion: HttpOnly cookie invisibility, session cookie
flags, one active session, one document, one credential, account-bound planner
state, encrypted rows only, offline edit and reload preservation, exact
ciphertext-byte duplicate retry with no D1 change, unique Automerge heads,
`last_seq` equality, an empty outbox, sanitized evidence, and harness cleanup.

## Local verification (2026-12-06)

Every command ran inside `nix develop` on branch
`beso1225/phase6-p6-5-single-device-e2ee`.

| Command                                                                            | Result                                                    |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `just test`                                                                        | 186 passed, 0 failed                                      |
| `just test-d1`                                                                     | 536 passed, 0 failed                                      |
| `just test-browser`                                                                | 159 passed, 0 failed                                      |
| `just test-sync`                                                                   | 49 passed, 1 skipped (packaged-only case), 0 failed       |
| `just test-session-proof`                                                          | 17 passed, 3 skipped (packaged-only cases), 0 failed      |
| `just lint`                                                                        | passed                                                    |
| `nix build path:.#web path:.#api path:.#release --no-link`                         | three outputs built                                       |
| `node --test packaged-api release e2ee-contract sync-contract deployment-config`   | 47 passed with the Nix artifacts                          |
| `TANIKUN_API_DIST=... node --test session-sync-packaged`                           | 1 passed against the packaged Worker                      |
| `git diff --name-only origin/main...HEAD -- packages/domain packages/requirements` | empty                                                     |
| `git ls-files`                                                                     | no `.cache/`, `_build/`, `*.generated.mbti`, or `result*` |

The packaged-only session cases are skipped when `TANIKUN_WEB_DIST` and
`TANIKUN_API_DIST` are unset; the same suite passes with both Nix outputs set.
These counts were recorded after the round 7 review revisions; the earlier row
for `just test-d1` was stale because the review branch had added cases after that
table was written.

# Phase 6 crypto spike

This page records the bounded feasibility spike for
[#203](https://github.com/beso1225/tanikun/issues/203) at base commit
`de3a456e560ab109375fd93f3a2b19ac3906d922`. It proves AES-256-GCM payload
encryption, device key wrapping, non-extractable key persistence, and the
Worker-side structural boundary in the pinned Chromium and workerd runtimes. It
recommends a direction for [#204](https://github.com/beso1225/tanikun/issues/204).
It does not define the Phase 6 contract.

## Scope

The spike stays inside [ADR-0013](adr/0013-http-sync-protocol.md)'s envelope v1:

- No product route, D1 migration, key store, enrollment flow, or encryption
  wiring. `apps/api/bridges/worker.mjs` and `apps/web/public/` product flows are
  untouched.
- `packages/domain` and `packages/requirements` are untouched.
- No server-side decrypt, no AEAD tag verification, and no new cryptographic
  primitive, KDF, or hand-rolled envelope. Every operation is a standard
  `crypto.subtle` call composed by spike code under `spikes/crypto/`.
- No claim that the transport is end-to-end encrypted, production-ready, or
  deployment-approved.

## Versions observed in this run

| Component                     | Version observed          | Source                                                                                      |
| ----------------------------- | ------------------------- | ------------------------------------------------------------------------------------------- |
| Chromium (Chrome for Testing) | `156.0.8078.4`            | Playwright Core `1.64.1` browser revision `1248`                                            |
| Playwright Core               | `1.64.1`                  | `pkgs.playwright` from `flake.nix`                                                          |
| workerd                       | `1.20261019.1`            | `@cloudflare/vitest-plugin@1.4.6` via `miniflare@5.20261019.1-beta`                         |
| Worker compatibility date     | `2026-10-12`              | `apps/api/test/wrangler.test.jsonc`                                                         |
| Vitest                        | `5.0.5`                   | `package.json`                                                                              |
| Node.js                       | `24.22.1`                 | `.node-version` from `nix develop`                                                          |
| pnpm                          | `12.9.0`                  | `package.json` `packageManager`                                                             |
| Local host                    | macOS `27.2.1` on `arm64` | local run                                                                                   |
| Linux CI Chromium             | `156.0.8078.4`            | observed in [run 47355617007](https://github.com/beso1225/tanikun/actions/runs/47355617007) |

`pnpm-lock.yaml` also pins `workerd 1.20261012.1` for the packaged Wrangler
path. This spike does not run the packaged Worker, so the exercised workerd is
`1.20261019.1`. It runs inside the repository's existing Workers Vitest plugin;
no pin changed.

## Algorithms and parameter shapes

| Purpose                        | Algorithm and parameters                                                                                                                                                                                       | Platform or composition                        |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| Change payload                 | AES-256-GCM, 96-bit (12-byte) random nonce, `tagLength: 128`, additional data exactly `JSON.stringify([1, document_id, change_id, 1, key_version])` as UTF-8, payload = ciphertext followed by the 16-byte tag | Platform AEAD with a composed AAD and envelope |
| Device key agreement           | ECDH P-256 (`namedCurve: "P-256"`), one ephemeral sender keypair per wrap, recipient static keypair, `deriveKey` only                                                                                          | Platform                                       |
| Wrap key derivation            | HKDF-SHA-256 over the ECDH shared secret, 32-byte random salt, domain-separated `info` = UTF-8 `tanikun-v1:device-key-wrap`, output AES-256-GCM 256-bit                                                        | Platform KDF, composed salt and label          |
| Document key wrapping          | AES-256-GCM `wrapKey` and `unwrapKey`, fresh 12-byte nonce per wrap, canonical wrap AAD described below, wrapped plaintext is the 32-byte DEK                                                                  | Platform AEAD, composed AAD                    |
| Device private key persistence | Non-extractable ECDH P-256 `CryptoKey` stored in IndexedDB through structured clone                                                                                                                            | Platform                                       |
| Device envelope epoch          | Envelope v1 `key_version`; the spike accepts `1` and rejects higher values                                                                                                                                     | Composition                                    |
| Nonce uniqueness               | Client nonce counter plus a per-epoch encryption budget; Web Crypto keeps no nonce history                                                                                                                     | Composition, not implemented                   |

The AAD bytes are produced by
[`spikes/crypto/crypto-spike.mjs`](../spikes/crypto/crypto-spike.mjs)
`changeAad`, and the same bytes are reconstructed by
[`packages/sync-contract/contract.mjs`](../packages/sync-contract/contract.mjs)
`validateEnvelope` for the canonical envelope. The observed canonical envelope
for a valid change is exactly:

```json
[
  "<document_id>",
  "<change_id>",
  1,
  "base64",
  "AES-256-GCM",
  1,
  "<nonce base64>",
  [1, "<document_id>", "<change_id>", 1, 1],
  "<payload base64>"
]
```

## Platform APIs and composition

Platform APIs supply the primitives:

- [Web Crypto AES-GCM](https://w3c.github.io/webcrypto/#aes-gcm) encrypt,
  decrypt, `wrapKey`, and `unwrapKey`. The tag is appended to the ciphertext
  output, so the 16-byte tag accounting is a wire rule, not a separate value.
- [Web Crypto ECDH](https://w3c.github.io/webcrypto/#ecdh) P-256 key
  generation and `deriveKey`.
- [Web Crypto HKDF](https://w3c.github.io/webcrypto/#hkdf) with `salt` and
  `info`.
- [`CryptoKey`](https://w3c.github.io/webcrypto/#cryptokey-interface) is
  `[Serializable]`, so an IndexedDB write stores the opaque key object through
  HTML structured clone in the browser profile's IndexedDB data. This is not
  OS-backed key storage or a hardware keystore; script can use the key only
  through `crypto.subtle`.
- [Web Crypto is a secure-context API](https://w3c.github.io/webcrypto/#Crypto-interface);
  `http://127.0.0.1` qualifies as potentially trustworthy in Chromium.

Composition is spike or contract code:

- The exact ADR-0013 AAD array and its UTF-8 encoding.
- Envelope JSON assembly and canonical base64 from the shared contract.
- The 12-byte nonce length, the 16-byte tag length, and the payload budget.
  [Web Crypto AES-GCM](https://w3c.github.io/webcrypto/#aes-gcm) takes `iv` as
  an arbitrary `BufferSource` and `tagLength` as a caller parameter that
  defaults to 128, so the fixed 12-byte nonce and 16-byte tag are contract
  policy rather than platform failure modes.
- The two-step ECDH to HKDF to AES-256-GCM derivation and the `info` label.
- The canonical wrap AAD and the two-handle lifecycle.
- The epoch policy and the proposed nonce counter and per-epoch budget.

## AES-KW rejection

AES-KW was rejected. Its parameter dictionary has no additional authenticated
data, so it cannot bind the document, epoch, both public keys, the pairing
identifier, or the SAS transcript hash
([Web Crypto AES-KW](https://w3c.github.io/webcrypto/#aes-kw)).

The Chromium spike measured the rejection rather than asserting it:

| Observation                                                          | Result                            |
| -------------------------------------------------------------------- | --------------------------------- |
| AES-KW wrap of the 32-byte DEK                                       | succeeds, 40-byte output          |
| Same wrap with an `additionalData` member and with an `epoch` member | identical 40 bytes, so no binding |
| AES-KW wrap of a non-extractable source key                          | `InvalidAccessError`              |

AES-KW also requires the wrapped key length to be a multiple of 8 bytes, which
is incidental here because the DEK is 32 bytes. It provides no place for the
context the Phase 6 key envelope must bind, so the recommendation is
AES-256-GCM wrapping.

## Wrapping shape in Chromium

The spike generates a random 32-byte DEK and a recipient static P-256 keypair,
then runs the normal wrap path twice against the same recipient. Each wrap uses
a fresh ephemeral sender keypair, HKDF salt, and AES-GCM nonce. The sender
derives the wrap key with its private key and the recipient public key, and the
recipient derives the same wrap key with its private key and the sender public
key. Observed:

| Property                                              | Observed value                                                            |
| ----------------------------------------------------- | ------------------------------------------------------------------------- |
| Wrapped DEK length                                    | 48 bytes (32-byte DEK plus 16-byte AES-GCM tag)                           |
| Two independent wraps                                 | distinct sender public keys, salts, nonces, and wrapped bytes             |
| HKDF salt                                             | 32 random bytes per wrap, stored with the key envelope                    |
| Derived wrap key                                      | `AES-GCM`, 256 bits, non-extractable, `wrapKey` and `unwrapKey`           |
| Unwrapped DEK comparison                              | equal to the original 32 bytes                                            |
| Unwrapped product-shaped handle                       | `extractable: false`, `AES-GCM`, 256 bits, `encrypt`/`decrypt`            |
| `crypto.subtle.wrapKey` with a non-extractable source | `InvalidAccessError`                                                      |
| Per-field unwrap mutation                             | rejected for document, epoch, sender key, recipient key, pairing, and SAS |

The canonical wrap AAD is a spike proposal for #204, not a contract field:

```json
[
  "tanikun-key-envelope-v1",
  "<document_id>",
  1,
  ["P-256", "<sender x>", "<sender y>"],
  ["P-256", "<recipient x>", "<recipient y>"],
  "<pairing identifier>",
  "<SAS transcript hash>"
]
```

The spike unwrapped the first wrap with each AAD field mutated and every
mutation failed. That per-field rejection is the AAD binding the AES-KW
comparison lacks; no separate wrapped-byte comparison is used.

### Two-handle shape and the extractable requirement

`crypto.subtle.wrapKey` requires the key being wrapped to be extractable
([`wrapKey`](https://w3c.github.io/webcrypto/#SubtleCrypto-method-wrapKey)).
The spike therefore uses two handles over the same 32 DEK bytes:

| Handle                | Extractable | Usages               | Lifetime                                                |
| --------------------- | ----------- | -------------------- | ------------------------------------------------------- |
| Document handle       | `false`     | `encrypt`, `decrypt` | Long-lived for the document and epoch                   |
| Transient wrap handle | `true`      | `encrypt`, `decrypt` | Created for one `wrapKey` call and dropped in `finally` |

The Chromium test observed `InvalidAccessError` when wrapping with the
non-extractable handle. Its `finally` observer received the released handle
before the reference was dropped, confirmed it was a `CryptoKey` with
`extractable: true`, and confirmed the variable was null afterwards. JavaScript
cannot guarantee zeroization or garbage-collection timing, so "released" means
the reference is dropped, not that memory is wiped. A script that runs during
the wrap can copy the raw DEK before it is wrapped.

Neither handle protects against XSS or malicious delivered JavaScript. A
non-extractable `CryptoKey` blocks exporting the raw key, not using it. Any
script on the same origin can pass the handle to `crypto.subtle.decrypt` and
read the plaintext, or unwrap a key envelope when the wrapping key is
available. Cryptographic blindness protects against a curious or faulty
server, and at-rest server storage. It does not protect against code delivered
by the application itself.

## Non-extractable device key persistence

The device key is an ECDH P-256 keypair generated with `extractable: false`.
The private key is written to IndexedDB through structured clone, which stores
the opaque key object in the Chromium profile's IndexedDB data, and used for
`deriveKey` after a reload. This is not OS-backed key storage.

| Step                                             | Observed result                                                                                                      |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| Generate and save                                | private key `extractable: false`, `ECDH`, `P-256`, usages `["deriveKey"]`, public JWK exportable                     |
| Structured clone in the same document            | reload from IndexedDB keeps `extractable: false` and the same public JWK                                             |
| Page reload, then `deriveKey`                    | `deriveKey` produced an `AES-GCM` 256-bit non-extractable wrap key; same public JWK                                  |
| Real browser restart on the same `user-data-dir` | the key reloaded, produced the same public JWK, derived the wrap key, and unwrapped a DEK wrapped before the restart |

The restart test closes the Playwright persistent context and launches a new
one against the same `user-data-dir`. It uses Chromium `156.0.8078.4` and
`user-data-dir` under the operating system temporary directory. This is a real
process restart, not a second page in the same context.

No negative result was observed on this host. The documented fallback for a
failure remains: re-enrollment, or an explicitly reviewed wrapped-private-key
fallback, because [#213](https://github.com/beso1225/tanikun/issues/213)'s
two-profile restart depends on this property.

Linux CI ran the same suite on x86_64. In
[run 47355617007](https://github.com/beso1225/tanikun/actions/runs/47355617007)
the `linux` job passed the 8 Chromium tests, including the persistent-profile
restart, and the 8 workerd/D1 tests. The run observed Chromium
`156.0.8078.4`, the same build as the local host, and its `lint` job passed.

## Envelope v1 compatibility

The existing envelope carries real ciphertext with no wire change:

- 12 random nonce bytes, base64 encoded.
- Payload is ciphertext plus the 16-byte tag, base64 encoded.
- AAD is exactly `JSON.stringify([1, document_id, change_id, 1, key_version])`.
- The stored canonical envelope round-trips through D1 unchanged, including
  `changes.envelope`, `changes.payload`, and `changes.nonce` bytes.

The key envelope, membership, confirmation, and epoch transition records that
Phase 6 needs are **new resources, not envelope fields**. They carry their own
records and identifiers. The `/api/v1` sync envelope and its AAD are unchanged,
and adding those resources does not imply `/api/v2`. A new envelope field, a
different AAD shape, or a different tag layout would require an envelope
version change and its own contract decision.

## Server-side boundary

The workerd test validates the same envelope the browser would upload. It
proves structural validation, canonical AAD reconstruction, the D1 round trip,
and an explicit limit:

| Case                                                         | Observed result                                                                                          |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| Valid AES-256-GCM envelope                                   | accepted; canonical envelope and AAD array reconstructed                                                 |
| Missing field, extra field, mismatched AAD values            | `malformed_request`                                                                                      |
| Unknown algorithm (`AES-128-GCM`), envelope version `2`      | `malformed_request`                                                                                      |
| `key_version` `0` with AES, non-12-byte nonce                | `malformed_request`                                                                                      |
| Payload shorter than 17 bytes, invalid base64, empty payload | `malformed_request`                                                                                      |
| `key_version` `2` (unknown or future epoch)                  | the shared contract accepts a positive integer; the spike epoch policy rejects it                        |
| Payload 262145 bytes                                         | `request_too_large` from the contract; the D1 payload-length `CHECK` also rejects an otherwise valid row |
| Canonical envelope through append and pull                   | equal wire value with `server_sequence`, unchanged bytes                                                 |

**No server-side decrypt or tag verification is added.** The Worker does not
receive a document key. The spike used four fixtures under one known test DEK:
a valid control, an envelope encrypted under an alternate DEK, a
ciphertext-only mutation, and a tag-only mutation. All four passed structural
validation and stored unchanged. The intended DEK opened the control and
failed the other three. The Worker therefore cannot detect a wrong key or a
modified tag, and the authentication failure belongs to the client.

Web Crypto keeps no nonce history, so a nonce reuse does not throw on the
client either. The spike created a true same-DEK, same-epoch collision by
encrypting two plaintexts with the same key and the same 12-byte nonce, then
appended both changes and detected them with a query over
`changes.document_id`, `changes.key_version`, and `changes.nonce`. That is a
detection mechanism after acceptance, not prevention. The actual controls are
the client nonce counter and the cross-device per-epoch encryption budget.

[NIST SP 800-38D](https://nvlpubs.nist.gov/nistpubs/Legacy/SP/nistspecialpublication800-38d.pdf)
names two IV constructions: Section 8.2.1 describes the deterministic
construction, and Section 8.2.2 describes the RBG-based (random) construction
that this spike uses. Section 8.3 then caps the total number of authenticated
encryption invocations with a given key at `2^32` unless an implementation
only uses 96-bit IVs from the deterministic construction. The cap is an
aggregate limit over all instances that share the DEK, so it includes every
device and every invocation that never reaches the Worker. Per-device
allocation and accounting, and the choice between random 96-bit IVs and a
deterministic 96-bit construction, belong to #204. A deterministic
construction must also size its invocation field and never reset or restore
the counter backwards. Appendix C covers short tags, not this budget. The
per-invocation plaintext limit from Section 5.2.1.1 (`2^39 - 256` bits) is far
above the repository cap.

## Failure surface by layer

Client failures use the Web Crypto rejection and never return decrypted bytes.
The spike collapses authentication failures to one code so a wrong key,
modified ciphertext, wrong AAD, and mismatched tag are indistinguishable to the
caller.

| Case                                         | Observed (mapped code, no plaintext) | Proposed stable code |
| -------------------------------------------- | ------------------------------------ | -------------------- |
| Wrong document key                           | `CryptoSpikeError`                   | `decrypt_failed`     |
| Modified ciphertext                          | `CryptoSpikeError`                   | `decrypt_failed`     |
| Mismatched tag (tag from another ciphertext) | `CryptoSpikeError`                   | `decrypt_failed`     |
| Wrong AAD                                    | `CryptoSpikeError`                   | `decrypt_failed`     |
| Truncated payload of 17 bytes or more        | `CryptoSpikeError`                   | `decrypt_failed`     |
| Payload shorter than 17 bytes                | local length check                   | `payload_truncated`  |
| Plaintext above 262128 bytes                 | local budget check                   | `payload_too_large`  |
| Missing `crypto.subtle` or insecure context  | not exercised                        | `crypto_unavailable` |
| Nonce budget exhausted                       | not exercised                        | `nonce_exhausted`    |

The framework-level Web Crypto rejection is an `OperationError`; the spike maps
it to one `CryptoSpikeError` code and never returns decrypted bytes.

Worker failures are structural only and reuse ADR-0013 codes where they exist.

| Case                                                         | Observed or proposed                     | Proposed stable code                                |
| ------------------------------------------------------------ | ---------------------------------------- | --------------------------------------------------- |
| Invalid shape, algorithm, version, base64, AAD               | `malformed_request`                      | `malformed_request` (existing)                      |
| Payload above 262144 bytes, body above 4 MiB, batch above 20 | `request_too_large`                      | `request_too_large` (existing)                      |
| Unknown or future epoch                                      | spike policy rejects                     | `unsupported_key_version`                           |
| Same-DEK, same-epoch nonce reuse under a document            | server accepts; detected only by a query | `nonce_reuse` (proposed for #204, no product check) |

`unsupported_key_version` is the only Worker code this spike implements as a
policy. `nonce_reuse` is proposed for #204: a product check would need an index
or an atomic claim, which this spike does not add. The recommendation is to
keep nonce uniqueness client-side and to keep the Worker unable to distinguish
"wrong key" from "correct key" by design.

## Payload and size limits

| Quantity                  | Value                   | Consequence                                                  |
| ------------------------- | ----------------------- | ------------------------------------------------------------ |
| Plaintext budget          | `262128` bytes          | AES-GCM ciphertext plus tag fits the decoded payload cap     |
| Decoded payload cap       | `262144` bytes          | `262129` plaintext becomes 262145 bytes and fails validation |
| Base64 payload at the cap | `349528` characters     | Still below the 4 MiB request body                           |
| Request body cap          | `4194304` bytes (4 MiB) | Existing ADR-0013 limit; about 11 maximum-size envelopes fit |
| Response body cap         | `8388608` bytes (8 MiB) | Existing ADR-0013 limit; about 23 maximum-size envelopes fit |
| Append batch cap          | `20` envelopes          | Existing ADR-0013 limit; a maximum-size batch exceeds 4 MiB  |

The focused spike measures the 262128/262144 decoded payload boundary:
262128 plaintext bytes produced a 262144-byte payload that passed the contract
and D1, and 262129 plaintext bytes produced a 262145-byte payload that failed
with `request_too_large`. The 4 MiB request and 8 MiB response limits are
existing ADR-0013 constraints; this spike does not re-measure them.

An oversized change must stay local. The client must not truncate ciphertext,
re-encrypt under a different limit, or upload a partial change. It must reject
the change with `payload_too_large`, keep it editable locally, and surface an
explicit recovery path. ADR-0013 already says a single large change needs
explicit recovery; a change that cannot fit should be split at the Automerge
or snapshot layer in a later contract, not at the envelope layer.

## Proof page

`spikes/crypto/index.html` is a test fixture, not a product surface. It loads
`spikes/crypto/spike-page.mjs`, which exposes the bounded Web Crypto and
IndexedDB operations under `globalThis.cryptoSpike`, and it renders only a
status line. `tests/integration/crypto-spike-browser.test.mjs` serves exactly
the four spike files and `packages/sync-contract/contract.mjs` from an
allowlisted loopback server, drives those operations in Chromium, and makes
every browser assertion recorded on this page. The page itself shows no
evidence; the test is the proof.

## Recommendation

1. Keep the envelope v1 AES-256-GCM shape and ADR-0013 AAD unchanged. The
   existing contract already carries real ciphertext.
2. Use ECDH P-256 with a fresh ephemeral sender, HKDF-SHA-256 with
   `tanikun-v1:device-key-wrap` and a 32-byte salt, and AES-256-GCM wrapping
   with a 12-byte nonce and the canonical wrap AAD. Reject AES-KW.
3. Persist the non-extractable device private key in IndexedDB. Chromium
   reload and restart succeeded; Linux CI is the remaining gate for
   [#213](https://github.com/beso1225/tanikun/issues/213).
4. Add key envelope, membership, confirmation, and epoch transition as new
   resources under `/api/v1`, not as envelope fields and not as `/api/v2`.
5. Keep all decryption and tag verification client-side. Use
   `decrypt_failed` for every authentication failure and the structural codes
   above for the Worker.
6. Keep the `2^32` aggregate budget under the shared DEK across all devices,
   including offline invocations, and let #204 choose random 96-bit IVs with
   that budget or a deterministic construction with per-device accounting.

## Commands and observed results

Run inside `nix develop` after `pnpm install --frozen-lockfile`:

```sh
just test-crypto-spike
just test-d1
just lint
nix build path:.#web path:.#api --no-link
```

`just test-crypto-spike` does not depend on `just build`. Its workerd half uses
the spike-only entry `apps/api/test/crypto-spike-worker.mjs` through
`vitest.crypto.config.mts`, so it never imports the MoonBit build output. The
`just test-d1` suite still builds the product Worker entry and includes the
same spike test file.

Observed on the Darwin arm64 host:

- `just test-crypto-spike` passed 8 Chromium tests and 8 workerd/D1 tests.
- `just test-d1` passed 322 tests across 21 files, including the 8 spike cases.
- `just lint` passed.
- `nix build path:.#web path:.#api --no-link` built both derivations.

Observed on Linux CI:

- [Run 47355617007](https://github.com/beso1225/tanikun/actions/runs/47355617007)
  passed `lint` and `linux`. The crypto step passed 8 Chromium tests, including
  the real browser restart, and 8 workerd/D1 tests at Chromium
  `156.0.8078.4`.

## Limitations and handoff

- The browser evidence covers macOS arm64 and one x86_64 Linux CI run. Neither
  run is a physical-device, screen-reader, or deployment proof.
- The pairing identifier and SAS transcript hash are spike strings. No pairing,
  QR, or SAS ceremony is implemented or proven.
- The key envelope, membership, confirmation, and epoch transition records,
  their routes, and their D1 schema are #204 work. This spike adds no product
  route or migration.
- No device enrollment, key transfer, recovery, rotation, or re-enrollment
  exists.
- The client nonce counter, per-epoch budget, and nonce-conflict response are
  proposed, not implemented.
- The wrap AAD and HKDF `info` label are spike proposals. #204 owns their
  canonical form, whether `info` must also bind the document, epoch, or record
  type, and the distinct labels that membership, confirmation, and SAS will
  need.
- The two-handle shape leaves the DEK transfer question open. A device that
  holds only a non-extractable DEK handle cannot later rewrap that DEK for a
  new device, because `wrapKey` needs extractable source bytes. #204 must
  decide whether a device keeps transferable DEK material, unwraps the DEK to a
  transient handle at receipt, or uses another explicitly reviewed transfer
  path.
- Web Crypto provides no nonce history and no IV-length enforcement. The fixed
  12-byte nonce and 16-byte tag depend on contract and client code.
- Non-extractable keys do not protect against XSS, malicious delivered
  JavaScript, a compromised device, or plaintext IndexedDB content outside
  this spike.
- No physical authenticator, PRF path, deployment, or production identity is
  involved.

## References

- [W3C Web Cryptography API](https://w3c.github.io/webcrypto/): AES-GCM,
  ECDH, HKDF, AES-KW, and `wrapKey`.
- [NIST SP 800-38D, Recommendation for Block Cipher Modes of Operation: GCM and GMAC](https://nvlpubs.nist.gov/nistpubs/Legacy/SP/nistspecialpublication800-38d.pdf):
  input limits, IV uniqueness, and invocation bounds.
- [NIST SP 800-56A Rev. 3, Recommendation for Pair-Wise Key-Establishment Schemes](https://nvlpubs.nist.gov/nistpubs/SpecialPublications/NIST.SP.800-56Ar3.pdf):
  ECDH key agreement.
- [RFC 5869, HMAC-based Extract-and-Expand Key Derivation Function](https://www.rfc-editor.org/rfc/rfc5869):
  HKDF salt and `info`.
- [HTML structured clone](https://html.spec.whatwg.org/multipage/structured-data.html#structuredserializeinternal):
  how an IndexedDB write serializes a `CryptoKey`.

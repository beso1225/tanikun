// Shared sync-contract checks for the #208 session-mode change.
//
// This test reads only shared artifacts: `packages/sync-contract/contract.mjs`,
// `packages/sync-contract/e2ee.mjs`, `docs/contracts/sync-v1.json`, and
// `docs/contracts/e2ee-v1.json`. It proves the plaintext cap, the unchanged
// payload/request/batch/page limits, the mode-blind envelope validator, the
// canonical key-state rows, and the complete #208 case inventory. It starts no
// Worker and needs no D1.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  SYNC_LIMITS,
  SyncError,
  validateAppend,
  validateEnvelope,
} from "../../packages/sync-contract/contract.mjs";
import {
  validateEpochConfirmation,
  validateKeyEnvelope,
  validateKeyState,
  validateMembershipRecord,
} from "../../packages/sync-contract/e2ee.mjs";

const fixture = JSON.parse(
  readFileSync(new URL("../../docs/contracts/sync-v1.json", import.meta.url)),
);
const e2eeFixture = JSON.parse(
  readFileSync(new URL("../../docs/contracts/e2ee-v1.json", import.meta.url)),
);

const requiredCases = [
  "all_duplicate_gapped_log",
  "byte_capped_batch",
  "counter_claim_new_epoch",
  "counter_partial_loss",
  "counter_restore_stop",
  "cutoff_conflict",
  "dev_bearer_new_write_no_phase6_state",
  "foreign_key_state_id",
  "init_retry_after_reissuance",
  "init_retry_same_device",
  "key_state.epoch_one",
  "key_state.paused",
  "key_state_conflict",
  "malformed_device_id",
  "malformed_key_state_id",
  "oversized_ciphertext_backstop",
  "oversized_plaintext_local",
  "paused_duplicate_precedence",
  "post_cutoff_none_pull",
  "retired_same_id_mismatch",
  "sealed_prefix_boundary",
  "session_aes_append",
  "session_append_before_key_state",
  "session_none_append",
  "session_none_append_dev_bearer_control",
  "session_none_duplicate",
  "staging_bad_page_high_water",
  "stale_same_id_conflict",
].toSorted();

test("keeps the ADR-0013 limits and adds only the #208 plaintext cap", () => {
  assert.deepEqual(SYNC_LIMITS, {
    maxSequence: Number.MAX_SAFE_INTEGER,
    maxPlaintextBytes: 262128,
    maxPayloadBytes: 262144,
    maxRequestBytes: 4 * 1024 * 1024,
    maxResponseBytes: 8 * 1024 * 1024,
    maxBatchChanges: 20,
    maxPageChanges: 100,
  });
  assert.equal(
    SYNC_LIMITS.maxPlaintextBytes + 16,
    SYNC_LIMITS.maxPayloadBytes,
    "ciphertext plus the 16-byte tag must fit the decoded payload cap",
  );
  assert.equal(fixture.session.max_plaintext_bytes, 262128);
});

test("keeps validateEnvelope mode-blind for both algorithms", () => {
  const plaintext = validateEnvelope(fixture.envelope, fixture.document_id);
  assert.equal(plaintext.wire.crypto_algorithm, "none");
  const encrypted = validateEnvelope(
    fixture.encrypted_envelope,
    fixture.document_id,
  );
  assert.equal(encrypted.wire.crypto_algorithm, "AES-256-GCM");
  assert.equal(encrypted.nonce.length, 12);
  assert.equal(encrypted.payload.length, 17);

  // A session-mode none rejection is Worker policy, not a second validator:
  // the shared validator still accepts the dev-bearer envelope.
  assert.doesNotThrow(() =>
    validateAppend([fixture.envelope], fixture.document_id),
  );
  assert.throws(
    () =>
      validateAppend(
        [{ ...fixture.encrypted_envelope, key_version: 0 }],
        fixture.document_id,
      ),
    (error) => error instanceof SyncError && error.code === "malformed_request",
  );
});

test("enforces the decoded payload, batch, and serialized request caps", () => {
  const maximum = { ...fixture.envelope, payload: btoa("x".repeat(262144)) };
  assert.doesNotThrow(() => validateAppend([maximum], fixture.document_id));
  const tooLarge = { ...fixture.envelope, payload: btoa("x".repeat(262145)) };
  assert.throws(
    () => validateAppend([tooLarge], fixture.document_id),
    (error) => error.code === "request_too_large",
  );
  assert.throws(
    () =>
      validateAppend(
        Array.from({ length: 21 }, () => ({ ...fixture.envelope })),
        fixture.document_id,
      ),
    (error) => error.code === "request_too_large",
  );
  assert.throws(
    () =>
      validateAppend(
        Array.from({ length: 20 }, () => ({ ...maximum })),
        fixture.document_id,
      ),
    (error) => error.code === "request_too_large",
  );
});

test("pins the epoch-1 and paused key-state fixture rows", () => {
  const epochOne = fixture.session.key_state_epoch_one;
  const paused = fixture.session.key_state_paused;
  assert.deepEqual(
    epochOne,
    e2eeFixture.vectors.key_state_epoch_1_initial.record,
  );
  assert.deepEqual(paused, e2eeFixture.vectors.key_state_epoch_1_paused.record);
  assert.doesNotThrow(() => validateKeyState(epochOne));
  assert.doesNotThrow(() => validateKeyState(paused));
  assert.equal(epochOne.active_key_version, 1);
  assert.equal(epochOne.rotation_id, "");
  assert.equal(
    epochOne.plaintext_cutoff_seq,
    fixture.session.plaintext_cutoff_seq,
  );
  assert.equal(paused.write_paused, true);
  assert.equal(paused.pending_cutover, true);
  assert.throws(
    () => validateKeyState({ ...epochOne, write_paused: true }),
    "the two pause flags are written and cleared together",
  );
});

test("pins canonical epoch-1 wrap, membership, and confirmation records", () => {
  const vectors = e2eeFixture.vectors;
  assert.doesNotThrow(() =>
    validateKeyEnvelope(vectors.key_envelope_self_epoch_1.record),
  );
  assert.doesNotThrow(() =>
    validateMembershipRecord(vectors.membership_self_epoch_1.wire),
  );
  assert.doesNotThrow(() =>
    validateEpochConfirmation(vectors.confirmation_epoch_1_self.wire),
  );
  const confirmation = vectors.confirmation_epoch_1_self.wire;
  assert.equal(
    confirmation.plaintext_cutoff_seq,
    fixture.session.plaintext_cutoff_seq,
  );
  assert.equal(
    confirmation.plaintext_prefix_digest,
    fixture.session.key_state_epoch_one.plaintext_prefix_digest,
  );
  assert.equal(
    confirmation.roster_hash,
    fixture.session.key_state_epoch_one.roster_hash,
  );
});

test("covers every #208 case exactly once", () => {
  const names = fixture.session.cases.map((row) => row.name).toSorted();
  assert.deepEqual(names, requiredCases);
  assert.equal(new Set(names).size, names.length);
  assert.equal(fixture.session.cases.length, requiredCases.length);
});

test("gives every wire case a route, status, and stable error shape", () => {
  for (const row of fixture.session.cases) {
    assert.equal(typeof row.assertion, "string", row.name);
    if (row.kind === "client") {
      assert.equal(Object.hasOwn(row, "request"), false, row.name);
      assert.equal(Object.hasOwn(row, "code"), true, row.name);
      if (row.code !== null) assert.equal(typeof row.code, "string", row.name);
      continue;
    }
    assert.equal(row.kind, "wire", row.name);
    assert.ok(row.request.method === "GET" || row.request.method === "POST");
    assert.match(row.request.path, /^\/api\/v1\/sync\//u, row.name);
    assert.ok(Number.isInteger(row.response.status), row.name);
    if (row.response.status >= 400) {
      assert.deepEqual(Object.keys(row.response.body), ["error"], row.name);
      assert.match(row.response.body.error.code, /^[a-z0-9_]+$/u, row.name);
    } else {
      assert.equal(Object.hasOwn(row.response, "body"), false, row.name);
    }
    if (row.mode === "dev_bearer") assert.equal(row.response.status, 200);
  }
  const paused = fixture.session.cases.find(
    (row) => row.name === "paused_duplicate_precedence",
  );
  assert.equal(paused.duplicate_status, 200);
});

test("keeps dev-bearer controls out of the session environment", () => {
  const environment = fixture.session.environment;
  assert.equal(environment.AUTH_MODE, "session");
  assert.equal(environment.PHASE6_DEVICE_GATE, "enabled");
  assert.equal(environment.APP_ENV, "test");
  assert.equal(environment.DEV_AUTH, null);
  const devBearer = fixture.session.cases.filter(
    (row) => row.mode === "dev_bearer",
  );
  assert.deepEqual(devBearer.map((row) => row.name).toSorted(), [
    "dev_bearer_new_write_no_phase6_state",
    "session_none_append_dev_bearer_control",
  ]);
});

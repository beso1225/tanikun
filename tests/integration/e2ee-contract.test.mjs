import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { requireDocumentId } from "../../packages/sync-contract/contract.mjs";
import * as e2ee from "../../packages/sync-contract/e2ee.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const fixture = JSON.parse(
  readFileSync(join(root, "docs/contracts/e2ee-v1.json"), "utf8"),
);
const moduleSource = readFileSync(
  join(root, "packages/sync-contract/e2ee.mjs"),
  "utf8",
);
const decoder = new TextDecoder();
const sha256 = (data) => createHash("sha256").update(data).digest();
const hex = (data) => Buffer.from(data).toString("hex");
const without = (record, ...fields) =>
  Object.fromEntries(
    Object.entries(record).filter(([key]) => !fields.includes(key)),
  );

const encoders = {
  device_id: e2ee.encodeDeviceIdPreimage,
  sas_commitment_new: e2ee.encodeSasCommitment,
  sas_commitment_trusted: e2ee.encodeSasCommitment,
  sas_reveal_new: e2ee.encodeSasReveal,
  sas_reveal_trusted: e2ee.encodeSasReveal,
  sas_transcript: e2ee.encodeSasTranscript,
  wrap_aad_self: e2ee.encodeWrapAad,
  wrap_aad_enrollment: e2ee.encodeWrapAad,
  wrap_aad_rotation: e2ee.encodeWrapAad,
  membership_self_epoch_1: e2ee.encodeMembershipRecord,
  membership_enrolled_epoch_1: e2ee.encodeMembershipRecord,
  membership_rotation_self_epoch_2: e2ee.encodeMembershipRecord,
  membership_rotation_enrolled_epoch_2: e2ee.encodeMembershipRecord,
  roster_epoch_1: e2ee.encodeRoster,
  roster_epoch_1_enrolled: e2ee.encodeRoster,
  roster_epoch_2: e2ee.encodeRoster,
  confirmation_epoch_1: e2ee.encodeEpochConfirmation,
  confirmation_enrolled_epoch_1: e2ee.encodeEpochConfirmation,
  confirmation_epoch_2: e2ee.encodeEpochConfirmation,
  epoch_transition_1_2: e2ee.encodeEpochTransition,
  plaintext_prefix: e2ee.encodePlaintextPrefix,
};

const recordValidators = {
  membership_self_epoch_1: e2ee.validateMembershipRecord,
  membership_enrolled_epoch_1: e2ee.validateMembershipRecord,
  membership_rotation_self_epoch_2: e2ee.validateMembershipRecord,
  membership_rotation_enrolled_epoch_2: e2ee.validateMembershipRecord,
  confirmation_epoch_1: e2ee.validateEpochConfirmation,
  confirmation_enrolled_epoch_1: e2ee.validateEpochConfirmation,
  confirmation_epoch_2: e2ee.validateEpochConfirmation,
  epoch_transition_1_2: e2ee.validateEpochTransition,
};

const rejectionValidators = {
  encodeMembershipRecord: e2ee.encodeMembershipRecord,
  encodeEpochConfirmation: e2ee.encodeEpochConfirmation,
  encodeEpochTransition: e2ee.encodeEpochTransition,
  encodeRoster: e2ee.encodeRoster,
  encodePlaintextPrefix: e2ee.encodePlaintextPrefix,
  encodeWrapAad: e2ee.encodeWrapAad,
  validateKeyState: e2ee.validateKeyState,
};

function assertMalformed(run, label) {
  assert.throws(
    run,
    (error) =>
      error instanceof e2ee.E2eeError && error.code === "malformed_request",
    label,
  );
}

test("the contract module is crypto-free and self-contained", () => {
  for (const pattern of [
    /globalThis\.crypto/u,
    /\bcrypto\s*\./u,
    /\bsubtle\b/u,
    /\bCryptoKey\b/u,
    /\bgetRandomValues\b/u,
    /\brandomUUID\b/u,
    /\bwrapKey\b/u,
    /\bunwrapKey\b/u,
    /\bderiveKey\b/u,
    /\bderiveBits\b/u,
    /\bimportKey\b/u,
    /\bexportKey\b/u,
  ]) {
    assert.doesNotMatch(moduleSource, pattern);
  }
  assert.doesNotMatch(moduleSource, /^\s*import\s/u);
  assert.doesNotMatch(moduleSource, /\brequire\s*\(/u);
});

test("the golden fixture names the protocol, suite, and limits", () => {
  assert.equal(fixture.fixture_version, 1);
  assert.equal(fixture.protocol, e2ee.E2EE_PROTOCOL);
  assert.equal(fixture.suite, e2ee.E2EE_SUITE);
  assert.deepEqual(fixture.limits, e2ee.E2EE_LIMITS);
  assert.equal(fixture.limits.maxPayloadBytes, 262144);
  assert.equal(fixture.limits.maxPlaintextBytes, 262128);
  assert.equal(
    fixture.limits.maxPlaintextBytes + 16,
    fixture.limits.maxPayloadBytes,
  );
  assert.equal(fixture.limits.maxRequestBytes, 4 * 1024 * 1024);
  assert.equal(fixture.limits.maxResponseBytes, 8 * 1024 * 1024);
  assert.equal(
    fixture.limits.deviceNonceShare * fixture.limits.maxEpochShares,
    fixture.limits.epochAppendCap,
  );
  assert.ok(
    fixture.limits.epochAppendCap <= fixture.limits.nonceBudgetPerKey,
    "the per-epoch cap stays inside the NIST aggregate bound",
  );
  assert.ok(
    fixture.limits.epochAppendRotationThreshold < fixture.limits.epochAppendCap,
  );
});

test("every canonical vector matches the golden fixture byte for byte", () => {
  for (const [name, vector] of Object.entries(fixture.vectors)) {
    const encode = encoders[name];
    if (!encode) continue;
    const bytes = encode(vector.record);
    assert.equal(
      e2ee.encodeBase64Url(bytes),
      vector.canonical_base64url,
      `${name} base64url`,
    );
    assert.equal(decoder.decode(bytes), vector.canonical, `${name} text`);
    assert.equal(hex(sha256(bytes)), vector.canonical_sha256, `${name} sha256`);
  }
});

test("every wire record accepts its canonical preimage", () => {
  for (const [name, validate] of Object.entries(recordValidators)) {
    const vector = fixture.vectors[name];
    const expected = encoders[name](vector.record);
    const recordWithoutMac =
      name === "epoch_transition_1_2"
        ? without(vector.wire, "mac_from", "mac_to")
        : without(vector.wire, "mac");
    assert.deepEqual(
      encoders[name](recordWithoutMac),
      expected,
      `${name} wire preimage`,
    );
    assert.equal(validate(vector.wire), vector.wire);
  }
});

test("roster, plaintext prefix, key envelope, and key state validate", () => {
  for (const name of [
    "roster_epoch_1",
    "roster_epoch_1_enrolled",
    "roster_epoch_2",
  ]) {
    e2ee.encodeRoster(fixture.vectors[name].record);
    assert.equal(
      e2ee.encodeBase64Url(
        sha256(e2ee.encodeRoster(fixture.vectors[name].record)),
      ),
      fixture.vectors[name].roster_hash,
    );
  }
  for (const name of [
    "key_envelope_self_epoch_1",
    "key_envelope_enrollment_epoch_1",
    "key_envelope_rotation_epoch_2",
  ]) {
    assert.equal(
      e2ee.validateKeyEnvelope(fixture.vectors[name].record),
      fixture.vectors[name].record,
    );
  }
  assert.equal(
    e2ee.validateKeyState(fixture.vectors.key_state_epoch_2.record),
    fixture.vectors.key_state_epoch_2.record,
  );
});

test("the keyed transcript hash and SAS code follow the pinned rule", () => {
  const transcript = e2ee.encodeSasTranscript(
    fixture.vectors.sas_transcript.record,
  );
  const sasKey = e2ee.decodeBase64Url(fixture.sas.synthetic_key, 32);
  const digest = createHmac("sha256", sasKey).update(transcript).digest();
  assert.equal(e2ee.encodeBase64Url(digest), fixture.sas.transcript_hash);
  assert.equal(hex(digest), fixture.sas.transcript_hash_hex);
  assert.equal(e2ee.sasCodeFromDigest(digest), fixture.sas.code);
  assert.equal(e2ee.formatSasCode(fixture.sas.code), fixture.sas.display);
  assert.match(fixture.sas.display, /^[0-9]{3} [0-9]{3}$/u);

  const deviceId = e2ee.encodeBase64Url(
    sha256(e2ee.encodeDeviceIdPreimage(fixture.vectors.device_id.record)),
  );
  assert.equal(deviceId, fixture.identifiers.device_a.device_id);
  assert.equal(deviceId, fixture.vectors.device_id.device_id);

  const prefixDigest = e2ee.encodeBase64Url(
    sha256(e2ee.encodePlaintextPrefix(fixture.vectors.plaintext_prefix.record)),
  );
  assert.equal(prefixDigest, fixture.vectors.plaintext_prefix.digest);
});

test("domain-separated HKDF info is deterministic and distinct", () => {
  const documentId = fixture.identifiers.document_id;
  const pairingId = fixture.identifiers.pairing_id;
  const inputs = [
    e2ee.wrapHkdfInfo({ document_id: documentId, key_version: 1 }),
    e2ee.membershipHkdfInfo({ document_id: documentId, key_version: 1 }),
    e2ee.confirmationHkdfInfo({ document_id: documentId, key_version: 1 }),
    e2ee.sasHkdfInfo({ document_id: documentId, pairing_id: pairingId }),
  ];
  const seen = new Set(inputs.map((bytes) => decoder.decode(bytes)));
  assert.equal(seen.size, inputs.length);
  for (const bytes of inputs) {
    assert.match(decoder.decode(bytes), /^\["tanikun-e2ee-v1","[a-z-]+",/u);
  }
  assert.deepEqual(
    e2ee.wrapHkdfInfo({ document_id: documentId, key_version: 2 }),
    e2ee.wrapHkdfInfo({ document_id: documentId, key_version: 2 }),
  );
  assert.notDeepEqual(
    e2ee.wrapHkdfInfo({ document_id: documentId, key_version: 1 }),
    e2ee.wrapHkdfInfo({ document_id: documentId, key_version: 2 }),
  );
});

test("the shared UUID rule matches the ADR-0013 contract", () => {
  const valid = fixture.identifiers.document_id;
  requireDocumentId(valid);
  e2ee.wrapHkdfInfo({ document_id: valid, key_version: 1 });

  for (const invalid of [
    "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA",
    valid.replace("4111", "5111"),
    `${valid}0`,
    `urn:uuid:${valid}`,
    "",
    123,
    null,
    undefined,
  ]) {
    assert.throws(() => requireDocumentId(invalid));
    assertMalformed(
      () => e2ee.wrapHkdfInfo({ document_id: invalid, key_version: 1 }),
      `document_id ${String(invalid)}`,
    );
  }
});

test("every golden rejection fails closed as malformed_request", () => {
  assert.ok(fixture.rejections.length >= 8);
  for (const rejection of fixture.rejections) {
    const validate = rejectionValidators[rejection.validator];
    assert.equal(typeof validate, "function", rejection.validator);
    assertMalformed(() => validate(rejection.record), rejection.validator);
  }
});

test("missing, undefined, and null fields are rejected for every record", () => {
  for (const [name, encode] of Object.entries(encoders)) {
    const record = fixture.vectors[name].record;
    for (const key of Object.keys(record)) {
      const missing = { ...record };
      delete missing[key];
      assertMalformed(() => encode(missing), `${name} missing ${key}`);

      const undefinedField = { ...record, [key]: undefined };
      assertMalformed(() => encode(undefinedField), `${name} undefined ${key}`);

      const nullField = { ...record, [key]: null };
      assertMalformed(() => encode(nullField), `${name} null ${key}`);
    }
  }
  const transition = fixture.vectors.epoch_transition_1_2.record;
  for (const key of Object.keys(transition)) {
    const undefinedField = { ...transition, [key]: undefined };
    assertMalformed(
      () => e2ee.encodeEpochTransition(undefinedField),
      `transition undefined ${key}`,
    );
  }
});

test("nested public keys, arrays, and MAC fields are strictly validated", () => {
  const membership = fixture.vectors.membership_enrolled_epoch_1;
  const key = membership.record.public_key;
  for (const mutation of [
    { ...key, crv: "P-384" },
    { ...key, x: undefined },
    { ...key, y: null },
    { ...key, z: key.x },
    { crv: "P-256", x: key.x },
  ]) {
    assertMalformed(() =>
      e2ee.encodeMembershipRecord({
        ...membership.record,
        public_key: mutation,
      }),
    );
  }

  assertMalformed(() =>
    e2ee.validateMembershipRecord({
      ...membership.wire,
      mac: undefined,
    }),
  );
  assertMalformed(() =>
    e2ee.validateMembershipRecord({ ...membership.wire, mac: "AAAA" }),
  );
  assertMalformed(() =>
    e2ee.validateMembershipRecord({
      ...membership.wire,
      mac: e2ee.encodeBase64Url(new Uint8Array(31)),
    }),
  );

  const roster = fixture.vectors.roster_epoch_2.record;
  assertMalformed(() =>
    e2ee.encodeRoster({
      ...roster,
      members: [roster.members[0], roster.members[0]],
    }),
  );
  assertMalformed(() =>
    e2ee.encodeRoster({
      ...roster,
      members: roster.members.toReversed(),
    }),
  );
  assertMalformed(() =>
    e2ee.encodePlaintextPrefix({
      ...fixture.vectors.plaintext_prefix.record,
      change_ids: "not-an-array",
    }),
  );
  assertMalformed(() =>
    e2ee.encodePlaintextPrefix({
      ...fixture.vectors.plaintext_prefix.record,
      change_ids: ["A".repeat(64)],
      plaintext_cutoff_seq: 1,
    }),
  );
});

test("out-of-range epochs, counters, and non-canonical base64url fail", () => {
  const membership = fixture.vectors.membership_self_epoch_1.record;
  for (const epoch of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1"]) {
    assertMalformed(() =>
      e2ee.encodeMembershipRecord({ ...membership, key_version: epoch }),
    );
  }
  const confirmation = fixture.vectors.confirmation_epoch_1.record;
  for (const cutoff of [-1, 1.5, "2", Number.MAX_SAFE_INTEGER + 1]) {
    assertMalformed(() =>
      e2ee.encodeEpochConfirmation({
        ...confirmation,
        plaintext_cutoff_seq: cutoff,
      }),
    );
  }
  for (const value of [
    "AAAA",
    "AAAA=",
    "AAA+",
    "AAA/",
    "A",
    `${fixture.identifiers.pairing_id} `,
  ]) {
    assertMalformed(() =>
      e2ee.encodeSasCommitment({
        ...fixture.vectors.sas_commitment_new.record,
        pairing_id: value,
      }),
    );
  }
  assertMalformed(() => e2ee.sasCodeFromDigest(new Uint8Array(31)));
  assertMalformed(() => e2ee.sasCodeFromDigest("b5baa7ae"));
  assertMalformed(() => e2ee.formatSasCode("12345"));
  assertMalformed(() => e2ee.formatSasCode(123456));
});

test("wrap context, pairing, and role rules are enforced", () => {
  const enrollment = fixture.vectors.wrap_aad_enrollment.record;
  assertMalformed(() => e2ee.encodeWrapAad({ ...enrollment, pairing_id: "" }));
  assertMalformed(() =>
    e2ee.encodeWrapAad({
      ...enrollment,
      sas_transcript_hash: "",
    }),
  );
  assertMalformed(() =>
    e2ee.encodeWrapAad({
      ...enrollment,
      recipient_device_id: enrollment.sender_device_id,
    }),
  );
  const self = fixture.vectors.wrap_aad_self.record;
  assertMalformed(() => e2ee.encodeWrapAad({ ...self, pairing_id: "x" }));
  assertMalformed(() =>
    e2ee.encodeWrapAad({
      ...self,
      recipient_public_key: fixture.identifiers.device_b.public_key,
    }),
  );
  const rotation = fixture.vectors.wrap_aad_rotation.record;
  assertMalformed(() =>
    e2ee.encodeWrapAad({ ...rotation, context: "unknown" }),
  );

  const membership = fixture.vectors.membership_enrolled_epoch_1.record;
  assertMalformed(() =>
    e2ee.encodeMembershipRecord({ ...membership, role: "unknown" }),
  );
  assertMalformed(() =>
    e2ee.encodeMembershipRecord({ ...membership, pairing_id: "" }),
  );
  assertMalformed(() =>
    e2ee.encodeMembershipRecord({
      ...fixture.vectors.membership_self_epoch_1.record,
      approver_device_id: fixture.identifiers.device_a.device_id,
    }),
  );
});

test("key envelope and key state reject inconsistent records", () => {
  const envelope = fixture.vectors.key_envelope_self_epoch_1.record;
  assertMalformed(() =>
    e2ee.validateKeyEnvelope({ ...envelope, device_id: "bad" }),
  );
  assertMalformed(() =>
    e2ee.validateKeyEnvelope({ ...envelope, suite: "P-384/HKDF-SHA-256" }),
  );
  assertMalformed(() =>
    e2ee.validateKeyEnvelope({
      ...envelope,
      wrapped_key: e2ee.encodeBase64Url(new Uint8Array(47)),
    }),
  );
  assertMalformed(() =>
    e2ee.validateKeyEnvelope({
      ...envelope,
      nonce: e2ee.encodeBase64Url(new Uint8Array(16)),
    }),
  );
  assertMalformed(() =>
    e2ee.validateKeyEnvelope({
      ...envelope,
      recipient_device_id: fixture.identifiers.device_b.device_id,
    }),
  );

  const keyState = fixture.vectors.key_state_epoch_2.record;
  assertMalformed(() =>
    e2ee.validateKeyState({ ...keyState, active_key_version: 0 }),
  );
  assertMalformed(() =>
    e2ee.validateKeyState({
      ...keyState,
      write_paused: false,
      pending_cutover: true,
    }),
  );
  assertMalformed(() =>
    e2ee.validateKeyState({ ...keyState, rotation_id: "" }),
  );
  assertMalformed(() =>
    e2ee.validateKeyState({ ...keyState, write_paused: "no" }),
  );
  assertMalformed(() =>
    e2ee.validateKeyState({
      ...fixture.vectors.key_state_epoch_2.record,
      active_key_version: 1,
    }),
  );
});

test("encoding is deterministic and independent of object key order", () => {
  for (const [name, encode] of Object.entries(encoders)) {
    const record = fixture.vectors[name].record;
    const reordered = Object.fromEntries(Object.entries(record).toReversed());
    assert.deepEqual(encode(record), encode(reordered), `${name} key order`);
    assert.deepEqual(encode(record), encode({ ...record }), `${name} repeat`);
  }
});

test("base64url helpers are canonical and round-trip", () => {
  for (let length = 0; length <= 64; length += 1) {
    const bytes = Uint8Array.from({ length }, (_, index) => index * 7);
    const text = e2ee.encodeBase64Url(bytes);
    assert.deepEqual(e2ee.decodeBase64Url(text, length), bytes);
  }
  assertMalformed(() => e2ee.decodeBase64Url("AB", 1));
  assertMalformed(() => e2ee.decodeBase64Url("AAA=", 2));
  assertMalformed(() => e2ee.decodeBase64Url(123, 1));
  assertMalformed(() => e2ee.encodeBase64Url("not bytes"));
});

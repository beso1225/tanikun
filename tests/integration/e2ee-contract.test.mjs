import assert from "node:assert/strict";
import {
  createHash,
  createHmac,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from "node:crypto";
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
const hmac = (key, data) => createHmac("sha256", key).update(data).digest();
const hex = (data) => Buffer.from(data).toString("hex");
const without = (record, ...fields) =>
  Object.fromEntries(
    Object.entries(record).filter(([key]) => !fields.includes(key)),
  );
const syntheticKey = (name) =>
  e2ee.decodeBase64Url(fixture.synthetic_keys[name], 32);
const byDevice = (left, right) =>
  left.device_id < right.device_id
    ? -1
    : left.device_id > right.device_id
      ? 1
      : 0;
const importPublicKey = (key) =>
  createPublicKey({
    key: { kty: "EC", crv: "P-256", x: key.x, y: key.y },
    format: "jwk",
  });

const encoders = {
  device_id: e2ee.encodeDeviceIdPreimage,
  device_recovery: e2ee.encodeDeviceRecoveryPreimage,
  sas_commitment_new: e2ee.encodeSasCommitment,
  sas_commitment_trusted: e2ee.encodeSasCommitment,
  sas_reveal_new: e2ee.encodeSasReveal,
  sas_reveal_trusted: e2ee.encodeSasReveal,
  sas_transcript: e2ee.encodeSasTranscript,
  sas_transcript_binding: e2ee.encodeSasTranscriptBinding,
  sas_transcript_binding_third_device: e2ee.encodeSasTranscriptBinding,
  wrap_aad_self: e2ee.encodeWrapAad,
  wrap_aad_enrollment: e2ee.encodeWrapAad,
  wrap_aad_rotation: e2ee.encodeWrapAad,
  membership_self_epoch_1: e2ee.encodeMembershipRecord,
  membership_enrolled_epoch_1: e2ee.encodeMembershipRecord,
  membership_enrolled_third_device: e2ee.encodeMembershipRecord,
  membership_rotation_self_epoch_2: e2ee.encodeMembershipRecord,
  membership_rotation_enrolled_epoch_2: e2ee.encodeMembershipRecord,
  roster_epoch_1: e2ee.encodeRoster,
  roster_epoch_1_enrolled: e2ee.encodeRoster,
  roster_epoch_1_three_devices: e2ee.encodeRoster,
  roster_epoch_2: e2ee.encodeRoster,
  confirmation_epoch_1_self: e2ee.encodeEpochConfirmation,
  confirmation_epoch_1_reissued: e2ee.encodeEpochConfirmation,
  confirmation_epoch_1_enrolled_third_device: e2ee.encodeEpochConfirmation,
  confirmation_enrolled_epoch_1: e2ee.encodeEpochConfirmation,
  confirmation_epoch_2_a: e2ee.encodeEpochConfirmation,
  confirmation_epoch_2_b: e2ee.encodeEpochConfirmation,
  successor_key_commitment: e2ee.encodeSuccessorKeyCommitment,
  epoch_transition_1_2: e2ee.encodeEpochTransition,
  plaintext_prefix: e2ee.encodePlaintextPrefix,
  plaintext_prefix_empty: e2ee.encodePlaintextPrefix,
  grant_manifest: e2ee.encodeGrantManifest,
  grant_manifest_third_device: e2ee.encodeGrantManifest,
};

const envelopeVectors = [
  "key_envelope_self_epoch_1",
  "key_envelope_enrollment_epoch_1",
  "key_envelope_rotation_epoch_2",
];
const keyStateVectors = [
  "key_state_epoch_1_initial",
  "key_state_epoch_1_enrolled",
  "key_state_epoch_1_paused",
  "key_state_epoch_2",
];

const recordEncoders = [
  "membership_self_epoch_1",
  "membership_enrolled_epoch_1",
  "membership_rotation_self_epoch_2",
  "membership_rotation_enrolled_epoch_2",
  "confirmation_epoch_1_self",
  "confirmation_epoch_1_reissued",
  "confirmation_enrolled_epoch_1",
  "confirmation_epoch_2_a",
  "confirmation_epoch_2_b",
  "epoch_transition_1_2",
];

const recordValidators = {
  membership_self_epoch_1: e2ee.validateMembershipRecord,
  membership_enrolled_epoch_1: e2ee.validateMembershipRecord,
  membership_enrolled_third_device: e2ee.validateMembershipRecord,
  membership_rotation_self_epoch_2: e2ee.validateMembershipRecord,
  membership_rotation_enrolled_epoch_2: e2ee.validateMembershipRecord,
  confirmation_epoch_1_self: e2ee.validateEpochConfirmation,
  confirmation_epoch_1_reissued: e2ee.validateEpochConfirmation,
  confirmation_epoch_1_enrolled_third_device: e2ee.validateEpochConfirmation,
  confirmation_enrolled_epoch_1: e2ee.validateEpochConfirmation,
  confirmation_epoch_2_a: e2ee.validateEpochConfirmation,
  confirmation_epoch_2_b: e2ee.validateEpochConfirmation,
  epoch_transition_1_2: e2ee.validateEpochTransition,
};

const rejectionValidators = {
  encodeMembershipRecord: e2ee.encodeMembershipRecord,
  encodeEpochConfirmation: e2ee.encodeEpochConfirmation,
  encodeEpochTransition: e2ee.encodeEpochTransition,
  encodeRoster: e2ee.encodeRoster,
  encodePlaintextPrefix: e2ee.encodePlaintextPrefix,
  encodeWrapAad: e2ee.encodeWrapAad,
  encodeGrantManifest: e2ee.encodeGrantManifest,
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
  assert.doesNotMatch(moduleSource, /^\s*import\s/mu);
  assert.doesNotMatch(moduleSource, /\brequire\s*\(/u);
});

test("the fixture covers every canonical vector exactly once", () => {
  const covered = [
    ...Object.keys(encoders),
    ...envelopeVectors,
    ...keyStateVectors,
  ].toSorted();
  assert.deepEqual(Object.keys(fixture.vectors).toSorted(), covered);
  assert.deepEqual(Object.keys(fixture.hkdf_info).toSorted(), [
    "confirmation",
    "grant",
    "membership",
    "sas",
    "wrap",
  ]);
});

test("the golden fixture names the protocol, suite, and limits", () => {
  assert.equal(fixture.fixture_version, 2);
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
  assert.equal(fixture.limits.maxActiveEpochShares, 64);
  assert.equal(Object.hasOwn(fixture.limits, "maxEpochShares"), false);
  assert.equal(
    fixture.limits.deviceNonceShare * fixture.limits.maxActiveEpochShares,
    fixture.limits.epochAppendCap,
  );
  assert.ok(
    fixture.limits.epochAppendCap <= fixture.limits.nonceBudgetPerKey,
    "the active-epoch cap stays inside the NIST aggregate bound",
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
  for (const name of recordEncoders) {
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
    assert.equal(validateByName(name, vector.wire), vector.wire);
  }
});

function validateByName(name, wire) {
  return recordValidators[name](wire);
}

test("roster, prefix, key envelope, and key state validate", () => {
  for (const name of [
    "roster_epoch_1",
    "roster_epoch_1_enrolled",
    "roster_epoch_1_three_devices",
    "roster_epoch_2",
  ]) {
    const vector = fixture.vectors[name];
    e2ee.encodeRoster(vector.record);
    assert.equal(
      e2ee.encodeBase64Url(sha256(e2ee.encodeRoster(vector.record))),
      vector.roster_hash,
    );
  }
  assert.equal(
    e2ee.encodeBase64Url(
      sha256(
        e2ee.encodePlaintextPrefix(fixture.vectors.plaintext_prefix.record),
      ),
    ),
    fixture.vectors.plaintext_prefix.digest,
  );
  for (const name of envelopeVectors) {
    assert.equal(
      e2ee.validateKeyEnvelope(fixture.vectors[name].record),
      fixture.vectors[name].record,
    );
  }
  for (const name of keyStateVectors) {
    assert.equal(
      e2ee.validateKeyState(fixture.vectors[name].record),
      fixture.vectors[name].record,
    );
  }
});

test("the keyed SAS outputs and six-digit code follow the pinned rule", () => {
  const key = syntheticKey("sas");
  const transcript = e2ee.encodeSasTranscript(
    fixture.vectors.sas_transcript.record,
  );
  const binding = e2ee.encodeSasTranscriptBinding(
    fixture.vectors.sas_transcript_binding.record,
  );
  const codeHash = hmac(key, transcript);
  const transcriptBinding = hmac(key, binding);
  assert.equal(e2ee.encodeBase64Url(codeHash), fixture.sas.code_hash);
  assert.equal(hex(codeHash), fixture.sas.code_hash_hex);
  assert.equal(
    e2ee.encodeBase64Url(transcriptBinding),
    fixture.sas.transcript_binding,
  );
  assert.equal(hex(transcriptBinding), fixture.sas.transcript_binding_hex);
  assert.notEqual(fixture.sas.code_hash, fixture.sas.transcript_binding);
  assert.equal(e2ee.sasCodeFromTranscriptHash(codeHash), fixture.sas.code);
  assert.equal(e2ee.formatSasCode(fixture.sas.code), fixture.sas.display);
  assert.match(fixture.sas.display, /^[0-9]{3} [0-9]{3}$/u);
});

test("the fixture MACs and commitments re-derive from the synthetic keys", () => {
  const membershipOne = syntheticKey("membership_epoch_1");
  const membershipTwo = syntheticKey("membership_epoch_2");
  const confirmationOne = syntheticKey("confirmation_epoch_1");
  const confirmationTwo = syntheticKey("confirmation_epoch_2");

  for (const name of [
    "membership_self_epoch_1",
    "membership_enrolled_epoch_1",
  ]) {
    const { record, wire } = fixture.vectors[name];
    assert.equal(
      wire.mac,
      e2ee.encodeBase64Url(
        hmac(membershipOne, e2ee.encodeMembershipRecord(record)),
      ),
    );
  }
  for (const name of [
    "membership_rotation_self_epoch_2",
    "membership_rotation_enrolled_epoch_2",
  ]) {
    const { record, wire } = fixture.vectors[name];
    assert.equal(
      wire.mac,
      e2ee.encodeBase64Url(
        hmac(membershipTwo, e2ee.encodeMembershipRecord(record)),
      ),
    );
  }
  for (const name of [
    "confirmation_epoch_1_self",
    "confirmation_epoch_1_reissued",
    "confirmation_enrolled_epoch_1",
  ]) {
    const vector = fixture.vectors[name];
    assert.equal(
      vector.wire.mac,
      e2ee.encodeBase64Url(
        hmac(confirmationOne, e2ee.encodeEpochConfirmation(vector.record)),
      ),
    );
  }
  for (const name of ["confirmation_epoch_2_a", "confirmation_epoch_2_b"]) {
    const vector = fixture.vectors[name];
    assert.equal(
      vector.wire.mac,
      e2ee.encodeBase64Url(
        hmac(confirmationTwo, e2ee.encodeEpochConfirmation(vector.record)),
      ),
    );
  }

  const transition = fixture.vectors.epoch_transition_1_2;
  const commitment = e2ee.encodeBase64Url(
    hmac(
      membershipOne,
      e2ee.encodeSuccessorKeyCommitment(
        fixture.vectors.successor_key_commitment.record,
      ),
    ),
  );
  assert.equal(transition.record.successor_key_commitment, commitment);
  const preimage = e2ee.encodeEpochTransition(transition.record);
  assert.equal(
    transition.wire.mac_from,
    e2ee.encodeBase64Url(hmac(membershipOne, preimage)),
  );
  assert.equal(
    transition.wire.mac_to,
    e2ee.encodeBase64Url(hmac(membershipTwo, preimage)),
  );
});

test("the grant manifest is ordered, authenticated, and substitution-resistant", () => {
  const key = syntheticKey("grant");
  const bytes = e2ee.encodeGrantManifest(fixture.vectors.grant_manifest.record);
  assert.equal(e2ee.encodeBase64Url(bytes), fixture.grant.manifest_base64url);
  assert.equal(hex(sha256(bytes)), fixture.grant.manifest_sha256);
  assert.equal(e2ee.encodeBase64Url(hmac(key, bytes)), fixture.grant.mac);
  const decoded = JSON.parse(decoder.decode(bytes));
  assert.equal(
    decoded[17][0][2],
    fixture.vectors.grant_manifest.record.base_memberships[0].device_id,
  );
  assert.ok(decoded[17].every((tuple) => tuple.length === 8));
  assert.equal(
    decoded[18][0][2],
    fixture.vectors.grant_manifest.record.base_confirmations[0].device_id,
  );
  assert.ok(decoded[18].every((tuple) => tuple.length === 9));
  assert.deepEqual(decoded[19], []);

  assert.equal(
    e2ee.validateGrantManifest(fixture.vectors.grant_manifest.record),
    fixture.vectors.grant_manifest.record,
  );

  const third = fixture.vectors.grant_manifest_third_device;
  assert.equal(e2ee.validateGrantManifest(third.record), third.record);
  const thirdBytes = e2ee.encodeGrantManifest(third.record);
  assert.equal(
    e2ee.encodeBase64Url(thirdBytes),
    fixture.grant_third.manifest_base64url,
  );
  assert.equal(
    e2ee.encodeBase64Url(hmac(syntheticKey("grant_third"), thirdBytes)),
    fixture.grant_third.mac,
  );
  const thirdDecoded = JSON.parse(decoder.decode(thirdBytes));
  assert.deepEqual(
    thirdDecoded[17].map((tuple) => tuple[2]),
    third.record.base_memberships.map((membership) => membership.device_id),
  );
  assert.deepEqual(
    thirdDecoded[18].map((tuple) => tuple[2]),
    third.record.base_confirmations.map(
      (confirmation) => confirmation.device_id,
    ),
  );
  assert.ok(thirdDecoded[17].every((tuple) => tuple.length === 8));
  assert.ok(thirdDecoded[18].every((tuple) => tuple.length === 9));
  assert.deepEqual(thirdDecoded[19], []);
  assert.equal(third.record.round, 1);
  assert.equal(third.record.base_memberships.length, 2);
  assert.equal(third.record.base_confirmations.length, 2);
  const baseA = third.record.base_memberships.find(
    (membership) =>
      membership.device_id ===
      fixture.vectors.membership_self_epoch_1.wire.device_id,
  );
  const baseB = third.record.base_memberships.find(
    (membership) =>
      membership.device_id ===
      fixture.vectors.membership_enrolled_epoch_1.wire.device_id,
  );
  assert.deepEqual(baseA, fixture.vectors.membership_self_epoch_1.wire);
  assert.deepEqual(baseB, fixture.vectors.membership_enrolled_epoch_1.wire);
  assert.notEqual(baseB.pairing_id, third.record.pairing_id);
  assert.deepEqual(
    third.record.base_confirmations.find(
      (confirmation) =>
        confirmation.device_id ===
        fixture.vectors.confirmation_epoch_1_reissued.wire.device_id,
    ),
    fixture.vectors.confirmation_epoch_1_reissued.wire,
  );
  assert.deepEqual(
    third.record.base_confirmations.find(
      (confirmation) =>
        confirmation.device_id ===
        fixture.vectors.confirmation_enrolled_epoch_1.wire.device_id,
    ),
    fixture.vectors.confirmation_enrolled_epoch_1.wire,
  );

  const rosterEnrolled = fixture.vectors.roster_epoch_1_enrolled.record;
  const rosterThree = fixture.vectors.roster_epoch_1_three_devices.record;
  assert.equal(
    e2ee.encodeBase64Url(sha256(e2ee.encodeRoster(rosterEnrolled))),
    third.record.base_roster_hash,
  );
  assert.equal(
    e2ee.encodeBase64Url(sha256(e2ee.encodeRoster(rosterThree))),
    third.record.proposed_roster_hash,
  );
  const membershipKey = syntheticKey("membership_epoch_1");
  for (const membership of third.record.memberships) {
    assert.equal(
      membership.mac,
      e2ee.encodeBase64Url(
        hmac(
          membershipKey,
          e2ee.encodeMembershipRecord(without(membership, "mac")),
        ),
      ),
      `third membership ${membership.device_id}`,
    );
  }
  const confirmationKey = syntheticKey("confirmation_epoch_1");
  for (const confirmation of third.record.confirmations) {
    assert.equal(
      confirmation.mac,
      e2ee.encodeBase64Url(
        hmac(
          confirmationKey,
          e2ee.encodeEpochConfirmation(without(confirmation, "mac")),
        ),
      ),
      `third confirmation ${confirmation.device_id}`,
    );
  }
  const newMembership = third.record.memberships.find(
    (membership) => membership.device_id === third.record.new_device_id,
  );
  assert.equal(newMembership.role, "enrolled");
  assert.equal(newMembership.pairing_id, third.record.pairing_id);
  assert.equal(newMembership.device_id, fixture.identifiers.device_c.device_id);
  assert.deepEqual(
    newMembership.public_key,
    fixture.identifiers.device_c.public_key,
  );
  assert.equal(
    third.record.memberships.filter(
      (membership) => membership.role === "enrolled",
    ).length,
    2,
  );

  const record = fixture.vectors.grant_manifest.record;
  assert.equal(
    record.memberships.map((membership) => membership.device_id).length,
    record.confirmations.length,
  );
  assert.deepEqual(
    record.memberships.map((membership) => membership.device_id).toSorted(),
    record.confirmations
      .map((confirmation) => confirmation.device_id)
      .toSorted(),
  );

  assert.equal(
    e2ee.validateGrant({
      manifest: record,
      mac: fixture.grant.mac,
    }).mac,
    fixture.grant.mac,
  );
  assertMalformed(() => e2ee.validateGrant({ manifest: record, mac: "AAAA" }));

  const tampered = structuredClone(record);
  tampered.wraps[0].wrapped_key = e2ee.encodeBase64Url(new Uint8Array(48));
  assert.notEqual(
    e2ee.encodeBase64Url(hmac(key, e2ee.encodeGrantManifest(tampered))),
    fixture.grant.mac,
  );

  const swappedTogether = structuredClone(record);
  swappedTogether.wraps[0].wrapped_key = e2ee.encodeBase64Url(
    new Uint8Array(48),
  );
  swappedTogether.confirmations[0].mac = e2ee.encodeBase64Url(
    new Uint8Array(32),
  );
  assert.notEqual(
    e2ee.encodeBase64Url(hmac(key, e2ee.encodeGrantManifest(swappedTogether))),
    fixture.grant.mac,
  );
});

test("the canonical grant decoder round-trips both fixture manifests", () => {
  for (const name of ["grant_manifest", "grant_manifest_third_device"]) {
    const vector = fixture.vectors[name];
    const bytes = e2ee.encodeGrantManifest(vector.record);
    assert.deepEqual(e2ee.decodeGrantManifest(bytes), vector.record);
    assert.deepEqual(
      e2ee.encodeGrantManifest(e2ee.decodeGrantManifest(bytes)),
      bytes,
    );
  }
  assert.throws(
    () => e2ee.decodeGrantManifest(new Uint8Array([1, 2, 3])),
    (error) =>
      error instanceof e2ee.E2eeError && error.code === "malformed_request",
  );
  const oversized = JSON.parse(
    decoder.decode(
      e2ee.encodeGrantManifest(fixture.vectors.grant_manifest.record),
    ),
  );
  oversized[5] = 4097;
  oversized[14].push(structuredClone(oversized[14][0]));
  assert.throws(
    () =>
      e2ee.decodeGrantManifest(
        new TextEncoder().encode(JSON.stringify(oversized)),
      ),
    (error) =>
      error instanceof e2ee.E2eeError &&
      error.code === "malformed_request" &&
      error.field === "grant_manifest.bytes",
    "the decoded cap must win before any wrap tuple is walked",
  );
});

test("domain-separated HKDF info is pinned and distinct", () => {
  const encodersByKey = {
    wrap: e2ee.wrapHkdfInfo,
    membership: e2ee.membershipHkdfInfo,
    confirmation: e2ee.confirmationHkdfInfo,
    sas: e2ee.sasHkdfInfo,
    grant: e2ee.grantHkdfInfo,
  };
  const seen = new Set();
  for (const [name, vector] of Object.entries(fixture.hkdf_info)) {
    const bytes = encodersByKey[name](vector.record);
    assert.equal(
      e2ee.encodeBase64Url(bytes),
      vector.canonical_base64url,
      `${name} info`,
    );
    assert.equal(decoder.decode(bytes), vector.canonical, `${name} text`);
    assert.equal(hex(sha256(bytes)), vector.canonical_sha256, `${name} sha256`);
    seen.add(decoder.decode(bytes));
  }
  assert.equal(seen.size, 5);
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
  assert.ok(fixture.rejections.length >= 10);
  for (const rejection of fixture.rejections) {
    const validate = rejectionValidators[rejection.validator];
    assert.equal(typeof validate, "function", rejection.validator);
    assertMalformed(() => validate(rejection.record), rejection.validator);
  }
});

test("missing, undefined, and null fields are rejected for every top-level record", () => {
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
});

test("nested public keys, arrays, MAC fields, and grant entries are strict", () => {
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

  const grant = fixture.vectors.grant_manifest.record;
  assertMalformed(() =>
    e2ee.encodeGrantManifest({
      ...grant,
      wraps: grant.wraps.map((wrap) => ({ ...wrap, key_version: 2 })),
    }),
  );
  assertMalformed(() =>
    e2ee.encodeGrantManifest({
      ...grant,
      wrappers: grant.wraps,
    }),
  );
  assertMalformed(() =>
    e2ee.encodeGrantManifest({
      ...grant,
      confirmations: grant.confirmations.map((confirmation, index) =>
        index === 0
          ? { ...confirmation, roster_hash: grant.base_roster_hash }
          : confirmation,
      ),
    }),
  );
});

test("custom array serialization cannot change sealed-prefix bytes", () => {
  const record = fixture.vectors.plaintext_prefix.record;
  const hostile = [...record.change_ids];
  hostile.toJSON = () => ["d".repeat(64), "e".repeat(64), "f".repeat(64)];
  const bytes = e2ee.encodePlaintextPrefix({ ...record, change_ids: hostile });
  assert.deepEqual(bytes, e2ee.encodePlaintextPrefix(record));
  assert.equal(decoder.decode(bytes).includes("d".repeat(64)), false);

  const sparse = [];
  sparse.length = 3;
  sparse[0] = record.change_ids[0];
  sparse[2] = record.change_ids[2];
  assertMalformed(() =>
    e2ee.encodePlaintextPrefix({ ...record, change_ids: sparse }),
  );
});

test("out-of-range epochs, counters, and non-canonical base64url fail", () => {
  const membership = fixture.vectors.membership_self_epoch_1.record;
  for (const epoch of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1"]) {
    assertMalformed(() =>
      e2ee.encodeMembershipRecord({ ...membership, key_version: epoch }),
    );
  }
  const confirmation = fixture.vectors.confirmation_epoch_1_self.record;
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
  assertMalformed(() => e2ee.sasCodeFromTranscriptHash(new Uint8Array(31)));
  assertMalformed(() => e2ee.sasCodeFromTranscriptHash("9f65"));
  assertMalformed(() => e2ee.formatSasCode("12345"));
  assertMalformed(() => e2ee.formatSasCode(123456));
});

test("wrap context, pairing, and role rules are enforced", () => {
  const enrollment = fixture.vectors.wrap_aad_enrollment.record;
  assertMalformed(() => e2ee.encodeWrapAad({ ...enrollment, pairing_id: "" }));
  assertMalformed(() =>
    e2ee.encodeWrapAad({ ...enrollment, sas_transcript_binding: "" }),
  );
  assertMalformed(() =>
    e2ee.encodeWrapAad({
      ...enrollment,
      recipient_device_id: enrollment.sender_device_id,
    }),
  );
  assertMalformed(() =>
    e2ee.encodeWrapAad({
      ...enrollment,
      recipient_public_key: enrollment.sender_public_key,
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

  const paused = fixture.vectors.key_state_epoch_1_paused.record;
  assert.equal(paused.write_paused, true);
  assert.equal(paused.pending_cutover, true);
  assertMalformed(() =>
    e2ee.validateKeyState({ ...paused, write_paused: false }),
  );
  assertMalformed(() =>
    e2ee.validateKeyState({ ...paused, pending_cutover: false }),
  );

  const keyState = fixture.vectors.key_state_epoch_2.record;
  assertMalformed(() =>
    e2ee.validateKeyState({ ...keyState, active_key_version: 0 }),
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

test("the grant manifest caps the retained epoch set before walking it", () => {
  const base = fixture.vectors.grant_manifest_third_device.record;
  const wrap = base.wraps[0];
  const atEpoch = (count, corruptWrap = false) => {
    const rotationId = e2ee.encodeBase64Url(new Uint8Array(16));
    return {
      ...base,
      round: 1,
      base_key_version: count,
      base_rotation_id: rotationId,
      wraps: Array.from({ length: count }, (_, index) => ({
        ...wrap,
        key_version: index + 1,
        ...(corruptWrap && index === 0 ? { wrapped_key: "bad" } : {}),
      })),
      base_memberships: base.base_memberships.map((membership) => ({
        ...membership,
        key_version: count,
      })),
      base_confirmations: base.base_confirmations.map((confirmation) => ({
        ...confirmation,
        key_version: count,
      })),
      memberships: base.memberships.map((membership) => ({
        ...membership,
        key_version: count,
      })),
      confirmations: base.confirmations.map((confirmation) => ({
        ...confirmation,
        key_version: count,
      })),
      base_transition:
        count === 1
          ? []
          : {
              document_id: base.document_id,
              from_key_version: count - 1,
              to_key_version: count,
              rotation_id: rotationId,
              roster_hash_from: base.base_roster_hash,
              roster_hash_to: base.proposed_roster_hash,
              successor_key_commitment:
                fixture.vectors.epoch_transition_1_2.record
                  .successor_key_commitment,
              mac_from: fixture.vectors.epoch_transition_1_2.wire.mac_from,
              mac_to: fixture.vectors.epoch_transition_1_2.wire.mac_to,
            },
    };
  };
  assert.ok(e2ee.encodeGrantManifest(atEpoch(4096)).length > 0);
  for (const record of [atEpoch(4097), atEpoch(4097, true)]) {
    assert.throws(
      () => e2ee.encodeGrantManifest(record),
      (error) =>
        error instanceof e2ee.E2eeError &&
        error.code === "malformed_request" &&
        error.field === "grant_manifest.base_key_version",
      "the cap must win before any wrap entry is read",
    );
  }
});

test("grant manifests reject cross-set sealed-prefix mismatches", () => {
  const grant = fixture.vectors.grant_manifest.record;
  assertMalformed(() =>
    e2ee.encodeGrantManifest({
      ...grant,
      confirmations: grant.confirmations.map((confirmation) => ({
        ...confirmation,
        plaintext_cutoff_seq: confirmation.plaintext_cutoff_seq + 1,
      })),
    }),
  );
  assertMalformed(() =>
    e2ee.encodeGrantManifest({
      ...grant,
      confirmations: grant.confirmations.map((confirmation) => ({
        ...confirmation,
        plaintext_prefix_digest: e2ee.encodeBase64Url(new Uint8Array(32)),
      })),
    }),
  );
});

test("a rotated base pins the transition entering it", () => {
  const third = fixture.vectors.grant_manifest_third_device.record;
  const membershipKey = syntheticKey("membership_epoch_2");
  const confirmationKey = syntheticKey("confirmation_epoch_2");
  const idA = fixture.identifiers.device_a.device_id;
  const idB = fixture.identifiers.device_b.device_id;
  const idC = fixture.identifiers.device_c.device_id;
  const baseA = fixture.vectors.membership_rotation_self_epoch_2.wire;
  const baseB = fixture.vectors.membership_rotation_enrolled_epoch_2.wire;
  const cMembership = {
    document_id: third.document_id,
    key_version: 2,
    device_id: idC,
    public_key: fixture.identifiers.device_c.public_key,
    role: "enrolled",
    approver_device_id: idA,
    pairing_id: fixture.identifiers.pairing_id_two,
  };
  cMembership.mac = e2ee.encodeBase64Url(
    hmac(
      membershipKey,
      e2ee.encodeMembershipRecord(without(cMembership, "mac")),
    ),
  );
  const proposedMembers = [baseA, baseB, cMembership].toSorted(byDevice);
  const proposedRoster = {
    document_id: third.document_id,
    key_version: 2,
    members: proposedMembers.map((membership) => ({
      device_id: membership.device_id,
      public_key: membership.public_key,
      mac: membership.mac,
    })),
  };
  const proposedHash = e2ee.encodeBase64Url(
    sha256(e2ee.encodeRoster(proposedRoster)),
  );
  const baseAConf = fixture.vectors.confirmation_epoch_2_a.wire;
  const baseBConf = fixture.vectors.confirmation_epoch_2_b.wire;
  const cutoff = baseAConf.plaintext_cutoff_seq;
  const digest = baseAConf.plaintext_prefix_digest;
  const confirmation = (deviceIdValue, publicKey) => {
    const record = {
      document_id: third.document_id,
      key_version: 2,
      device_id: deviceIdValue,
      public_key: publicKey,
      context: "enrollment",
      roster_hash: proposedHash,
      plaintext_cutoff_seq: cutoff,
      plaintext_prefix_digest: digest,
    };
    record.mac = e2ee.encodeBase64Url(
      hmac(
        confirmationKey,
        e2ee.encodeEpochConfirmation(without(record, "mac")),
      ),
    );
    return record;
  };
  const proposedConfirmations = [
    confirmation(idA, fixture.identifiers.device_a.public_key),
    confirmation(idB, fixture.identifiers.device_b.public_key),
    confirmation(idC, fixture.identifiers.device_c.public_key),
  ].toSorted(byDevice);
  const epochTwo = {
    ...third,
    round: 1,
    base_key_version: 2,
    base_rotation_id: fixture.identifiers.rotation_id,
    base_roster_hash: fixture.vectors.roster_epoch_2.roster_hash,
    proposed_roster_hash: proposedHash,
    new_device_id: idC,
    new_public_key: fixture.identifiers.device_c.public_key,
    wraps: [third.wraps[0], { ...third.wraps[0], key_version: 2 }],
    memberships: proposedMembers,
    confirmations: proposedConfirmations,
    base_memberships: [baseA, baseB].toSorted(byDevice),
    base_confirmations: [baseAConf, baseBConf].toSorted(byDevice),
    base_transition: fixture.vectors.epoch_transition_1_2.wire,
  };
  const bytes = e2ee.encodeGrantManifest(epochTwo);
  const decoded = JSON.parse(decoder.decode(bytes));
  const transitionWire = fixture.vectors.epoch_transition_1_2.wire;
  assert.deepEqual(decoded[19], [
    transitionWire.document_id,
    transitionWire.from_key_version,
    transitionWire.to_key_version,
    transitionWire.rotation_id,
    transitionWire.roster_hash_from,
    transitionWire.roster_hash_to,
    transitionWire.successor_key_commitment,
    transitionWire.mac_from,
    transitionWire.mac_to,
  ]);
  assertMalformed(() =>
    e2ee.encodeGrantManifest({ ...epochTwo, base_transition: [] }),
  );
  assertMalformed(() =>
    e2ee.encodeGrantManifest({
      ...epochTwo,
      base_transition: {
        ...fixture.vectors.epoch_transition_1_2.wire,
        from_key_version: 2,
        to_key_version: 3,
      },
    }),
  );
});

test("grant manifests preserve the committed base confirmation context", () => {
  const selfBase = fixture.vectors.grant_manifest.record;
  assert.ok(e2ee.encodeGrantManifest(selfBase).length > 0);

  const rotationBase = structuredClone(
    fixture.vectors.grant_manifest_third_device.record,
  );
  rotationBase.base_confirmations = rotationBase.base_confirmations.map(
    (confirmation) => ({ ...confirmation, context: "rotation" }),
  );
  assert.ok(e2ee.encodeGrantManifest(rotationBase).length > 0);

  assertMalformed(() =>
    e2ee.encodeGrantManifest({
      ...rotationBase,
      confirmations: rotationBase.confirmations.map((confirmation) => ({
        ...confirmation,
        context: "rotation",
      })),
    }),
  );
});

test("device recovery preimage and raw ECDSA signature encoding are pinned", () => {
  const vector = fixture.vectors.device_recovery;
  const bytes = e2ee.encodeDeviceRecoveryPreimage(vector.record);
  assert.equal(e2ee.encodeBase64Url(bytes), vector.canonical_base64url);
  assert.equal(decoder.decode(bytes), vector.canonical);

  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const signature = new Uint8Array(
    sign("sha256", bytes, { key: privateKey, dsaEncoding: "ieee-p1363" }),
  );
  assert.equal(signature.length, 64);
  assert.ok(
    verify(
      "sha256",
      bytes,
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      signature,
    ),
  );
  e2ee.validateEcdsaSignature(e2ee.encodeBase64Url(signature));
  e2ee.validateDeviceRecoveryKey(fixture.identifiers.device_a.public_key);
  e2ee.validateDeviceCredential(fixture.identifiers.device_a.device_id);
  e2ee.validateDeviceChallenge(fixture.sas.transcript_binding);
  e2ee.validateChallengeId(fixture.identifiers.pairing_id);
  for (const run of [
    () => e2ee.validateDeviceCredential("AAAA"),
    () => e2ee.validateDeviceChallenge("AAAA"),
    () => e2ee.validateChallengeId("AAAA"),
    () => e2ee.validateEcdsaSignature("AAAA"),
    () => e2ee.validateDeviceRecoveryKey({ crv: "P-384", x: "A", y: "B" }),
    () =>
      e2ee.encodeDeviceRecoveryPreimage({
        ...vector.record,
        challenge: "AAAA",
      }),
  ]) {
    assertMalformed(run);
  }
});

test("all fixture public keys are valid P-256 points and derive their IDs", () => {
  for (const key of [
    fixture.identifiers.device_a.public_key,
    fixture.identifiers.device_b.public_key,
    fixture.identifiers.device_c.public_key,
    fixture.identifiers.ephemeral_self,
    fixture.identifiers.ephemeral_enrollment,
    fixture.identifiers.ephemeral_rotation,
    fixture.identifiers.ephemeral_third,
  ]) {
    assert.ok(importPublicKey(key).asymmetricKeyType === "ec");
  }
  for (const device of [
    fixture.identifiers.device_a,
    fixture.identifiers.device_b,
    fixture.identifiers.device_c,
  ]) {
    assert.equal(
      e2ee.encodeBase64Url(
        sha256(e2ee.encodeDeviceIdPreimage({ public_key: device.public_key })),
      ),
      device.device_id,
    );
    assert.match(device.device_id, /^[A-Za-z0-9_-]{43}$/u);
  }
  const invalid = {
    crv: "P-256",
    x: "A".repeat(43),
    y: fixture.identifiers.device_a.public_key.y,
  };
  assert.throws(() =>
    createPublicKey({
      key: { kty: "EC", crv: "P-256", x: invalid.x, y: invalid.y },
      format: "jwk",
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

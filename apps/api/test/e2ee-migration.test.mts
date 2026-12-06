import { applyD1Migrations, env, reset } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";

import {
  NOW,
  b64url,
  bytes,
  candidateRow,
  confirmationRow,
  credentialOperationRow,
  createDevice,
  deviceA,
  deviceB,
  deviceC,
  deviceRow,
  documentId,
  envelopeRow,
  epochRow,
  fixture,
  foreignDocumentId,
  foreignOwnerId,
  insertRow,
  keyStateRow,
  membershipRow,
  ownerId,
  pairingId,
  pairingRow,
  recoveryChallengeRow,
  roundResetRow,
  seedAccount,
  seedDocument,
  sessionNonceRow,
  snapshotRow,
  transitionRow,
} from "./e2ee-fixtures.mts";

function migrationsNamed(...names) {
  return names.map((name) => {
    const migration = env.TEST_MIGRATIONS.find((entry) => entry.name === name);
    expect(migration, `missing migration ${name}`).toBeDefined();
    return migration;
  });
}

async function queryAll(sql) {
  return (await env.DB.prepare(sql).all()).results;
}

async function queryFirst(sql) {
  return env.DB.prepare(sql).first();
}

async function seedE2eeBase({ keyState = false, epoch = false } = {}) {
  await seedAccount();
  await seedDocument({ lastSeq: 0 });
  await createDevice({ device: deviceA });
  await createDevice({
    device: deviceB,
    credentialDigest: bytes(11, 32),
    registrationRecoveryDigest: bytes(12, 32),
  });
  await createDevice({
    device: deviceC,
    credentialDigest: bytes(13, 32),
    registrationRecoveryDigest: bytes(14, 32),
  });
  if (keyState) await insertRow("document_key_state", keyStateRow());
  if (epoch) await insertRow("document_epochs", epochRow());
}

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

it("migrates a populated Phase 5 database forward without rewriting rows", async () => {
  await reset();
  await applyD1Migrations(
    env.DB,
    migrationsNamed(
      "0001_sync.sql",
      "0002_auth_storage.sql",
      "0003_auth_rate_limits.sql",
    ),
  );

  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO users (id, handle, display_name, created_at) VALUES (?1, ?2, ?3, ?4)",
    ).bind(ownerId, "A".repeat(43), "Alice", NOW),
    env.DB.prepare(
      "INSERT INTO documents (id, owner_id, last_seq, created_at) VALUES (?1, ?2, 3, ?3)",
    ).bind(documentId, ownerId, NOW),
    env.DB.prepare(
      "INSERT INTO changes (document_id, seq, change_id, payload, envelope_version, crypto_alg, key_version, nonce, envelope, created_at) VALUES (?1, 1, ?2, ?3, 1, 'none', 0, NULL, ?4, ?5)",
    ).bind(
      documentId,
      "a".repeat(64),
      bytes(1, 2),
      new TextEncoder().encode("legacy-one"),
      NOW,
    ),
    env.DB.prepare(
      "INSERT INTO changes (document_id, seq, change_id, payload, envelope_version, crypto_alg, key_version, nonce, envelope, created_at) VALUES (?1, 2, ?2, ?3, 1, 'none', 0, NULL, ?4, ?5)",
    ).bind(
      documentId,
      "b".repeat(64),
      bytes(2, 2),
      new TextEncoder().encode("legacy-two"),
      NOW,
    ),
    env.DB.prepare(
      "INSERT INTO changes (document_id, seq, change_id, payload, envelope_version, crypto_alg, key_version, nonce, envelope, created_at) VALUES (?1, 3, ?2, ?3, 1, 'AES-256-GCM', 1, ?4, ?5, ?6)",
    ).bind(
      documentId,
      "c".repeat(64),
      bytes(3, 17),
      bytes(0x31, 12),
      new TextEncoder().encode("legacy-aes"),
      NOW,
    ),
    env.DB.prepare(
      "INSERT INTO credentials (credential_id, user_id, public_key, counter, backup_eligible, backup_state, created_at, last_used_at) VALUES ('cred_1', ?1, ?2, 0, 0, 0, ?3, ?3)",
    ).bind(ownerId, bytes(4, 64), NOW),
    env.DB.prepare(
      "INSERT INTO challenges (id, challenge_digest, binding_digest, purpose, account_handle, display_name, user_id, session_digest, created_at, expires_at, consumed_at) VALUES (?1, ?2, ?3, 'register', ?4, 'Alice', NULL, NULL, ?5, ?6, NULL)",
    ).bind(
      "C".repeat(22),
      bytes(5, 32),
      bytes(6, 32),
      "D".repeat(43),
      NOW,
      NOW + 300_000,
    ),
    env.DB.prepare(
      "INSERT INTO sessions (digest, user_id, csrf_digest, created_at, last_seen_at, expires_at, idle_expires_at, recent_auth_at, revoked_at, revoke_reason) VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?6, ?4, NULL, NULL)",
    ).bind(
      bytes(7, 32),
      ownerId,
      bytes(8, 32),
      NOW,
      NOW + 43_200_000,
      NOW + 1_800_000,
    ),
    env.DB.prepare(
      "INSERT INTO auth_rate_limit_counters (bucket_key, window_start, count, expires_at) VALUES (?1, ?2, 1, ?3)",
    ).bind("E".repeat(43), NOW, NOW + 600_000),
  ]);

  await applyD1Migrations(env.DB, migrationsNamed("0004_e2ee_storage.sql"));
  await applyD1Migrations(
    env.DB,
    migrationsNamed("0005_e2ee_transaction_ledgers.sql"),
  );

  expect(
    (await queryAll("SELECT name FROM d1_migrations ORDER BY name")).map(
      (row) => row.name,
    ),
  ).toEqual([
    "0001_sync.sql",
    "0002_auth_storage.sql",
    "0003_auth_rate_limits.sql",
    "0004_e2ee_storage.sql",
    "0005_e2ee_transaction_ledgers.sql",
  ]);
  expect(
    await queryAll(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf%' AND name <> 'd1_migrations' ORDER BY name",
    ),
  ).toEqual([
    { name: "auth_rate_limit_counters" },
    { name: "challenges" },
    { name: "changes" },
    { name: "credentials" },
    { name: "device_credential_candidates" },
    { name: "device_credential_operations" },
    { name: "device_key_envelopes" },
    { name: "device_memberships" },
    { name: "device_recovery_challenges" },
    { name: "device_recovery_key_operations" },
    { name: "devices" },
    { name: "document_epochs" },
    { name: "document_key_state" },
    { name: "documents" },
    { name: "e2ee_operation_ledger" },
    { name: "epoch_transitions" },
    { name: "key_confirmations" },
    { name: "pairing_grant_snapshots" },
    { name: "pairing_round_resets" },
    { name: "pairings" },
    { name: "session_change_nonces" },
    { name: "sessions" },
    { name: "users" },
  ]);

  expect(
    await queryFirst(
      "SELECT id, owner_id, last_seq, created_at FROM documents",
    ),
  ).toEqual({
    id: documentId,
    owner_id: ownerId,
    last_seq: 3,
    created_at: NOW,
  });
  expect(
    await queryAll(
      "SELECT seq, change_id, crypto_alg, key_version, length(nonce) AS nonce_bytes FROM changes ORDER BY seq",
    ),
  ).toEqual([
    {
      seq: 1,
      change_id: "a".repeat(64),
      crypto_alg: "none",
      key_version: 0,
      nonce_bytes: null,
    },
    {
      seq: 2,
      change_id: "b".repeat(64),
      crypto_alg: "none",
      key_version: 0,
      nonce_bytes: null,
    },
    {
      seq: 3,
      change_id: "c".repeat(64),
      crypto_alg: "AES-256-GCM",
      key_version: 1,
      nonce_bytes: 12,
    },
  ]);
  expect(await queryFirst("SELECT COUNT(*) AS count FROM credentials")).toEqual(
    {
      count: 1,
    },
  );
  expect(await queryFirst("SELECT COUNT(*) AS count FROM sessions")).toEqual({
    count: 1,
  });
  expect(
    await queryFirst("SELECT COUNT(*) AS count FROM auth_rate_limit_counters"),
  ).toEqual({ count: 1 });

  // Existing Phase 5 constraints still hold.
  await expect(
    env.DB.prepare(
      "INSERT INTO documents (id, owner_id, last_seq, created_at) VALUES (?1, ?2, 0, ?3)",
    )
      .bind("33333333-3333-4333-8333-333333333333", ownerId, NOW)
      .run(),
  ).rejects.toThrow(/UNIQUE constraint failed: documents\.owner_id/u);
});

it("applies 0004 over a Phase 5 log that already reuses an AES nonce", async () => {
  await reset();
  await applyD1Migrations(
    env.DB,
    migrationsNamed(
      "0001_sync.sql",
      "0002_auth_storage.sql",
      "0003_auth_rate_limits.sql",
    ),
  );
  await env.DB.batch([
    env.DB.prepare("INSERT INTO users (id, created_at) VALUES (?1, ?2)").bind(
      ownerId,
      NOW,
    ),
    env.DB.prepare(
      "INSERT INTO documents (id, owner_id, last_seq, created_at) VALUES (?1, ?2, 2, ?3)",
    ).bind(documentId, ownerId, NOW),
  ]);
  const insertAes = env.DB.prepare(
    "INSERT INTO changes (document_id, seq, change_id, payload, envelope_version, crypto_alg, key_version, nonce, envelope, created_at) VALUES (?1, ?2, ?3, ?4, 1, 'AES-256-GCM', 1, ?5, ?6, ?7)",
  );
  await insertAes
    .bind(
      documentId,
      1,
      "a".repeat(64),
      bytes(1, 17),
      bytes(0x40, 12),
      new TextEncoder().encode("first"),
      NOW,
    )
    .run();
  await insertAes
    .bind(
      documentId,
      2,
      "b".repeat(64),
      bytes(2, 17),
      bytes(0x40, 12),
      new TextEncoder().encode("second"),
      NOW,
    )
    .run();
  await applyD1Migrations(env.DB, migrationsNamed("0004_e2ee_storage.sql"));
  expect(
    await queryAll("SELECT seq, change_id, nonce FROM changes ORDER BY seq"),
  ).toEqual([
    { seq: 1, change_id: "a".repeat(64), nonce: Array.from(bytes(0x40, 12)) },
    { seq: 2, change_id: "b".repeat(64), nonce: Array.from(bytes(0x40, 12)) },
  ]);
  expect(
    await queryFirst("SELECT COUNT(*) AS count FROM session_change_nonces"),
  ).toEqual({ count: 0 });
  const indexes = await queryAll(
    "SELECT name FROM sqlite_schema WHERE type = 'index' AND name = 'changes_aes_nonce_unique'",
  );
  expect(indexes).toEqual([]);
});

it("creates the accepted Phase 6 column sets", async () => {
  async function columns(table) {
    return (await queryAll(`PRAGMA table_info(${table})`)).map(
      (row) => row.name,
    );
  }
  expect(await columns("devices")).toEqual([
    "device_id",
    "owner_id",
    "key_algorithm",
    "public_key_crv",
    "public_key_x",
    "public_key_y",
    "recovery_public_key_crv",
    "recovery_public_key_x",
    "recovery_public_key_y",
    "state",
    "credential_digest",
    "credential_expires_at",
    "grace_credential_digest",
    "grace_expires_at",
    "registration_recovery_digest",
    "credential_revision",
    "recovery_key_revision",
    "last_credential_operation_id",
    "last_credential_operation_purpose",
    "last_credential_operation_expires_at",
    "created_at",
    "activated_at",
    "revoked_at",
    "revoked_at_key_version",
  ]);
  expect(await columns("document_key_state")).toEqual([
    "document_id",
    "active_key_version",
    "roster_hash",
    "roster_revision",
    "plaintext_cutoff_seq",
    "plaintext_prefix_digest",
    "write_paused",
    "pending_cutover",
    "rotation_id",
    "updated_at",
  ]);
  expect(await columns("document_epochs")).toEqual([
    "document_id",
    "key_version",
    "created_at",
    "closed_at",
    "change_count",
    "roster_hash",
    "share_count",
  ]);
  expect(await columns("device_key_envelopes")).toEqual([
    "document_id",
    "key_version",
    "device_id",
    "wrap_algorithm",
    "suite",
    "context",
    "sender_device_id",
    "sender_public_key_crv",
    "sender_public_key_x",
    "sender_public_key_y",
    "recipient_device_id",
    "recipient_public_key_crv",
    "recipient_public_key_x",
    "recipient_public_key_y",
    "ephemeral_public_key_crv",
    "ephemeral_public_key_x",
    "ephemeral_public_key_y",
    "hkdf_salt",
    "nonce",
    "wrapped_key",
    "pairing_id",
    "sas_transcript_binding",
    "created_at",
  ]);
  for (const table of [
    "device_memberships",
    "key_confirmations",
    "epoch_transitions",
    "pairings",
    "pairing_round_resets",
    "pairing_grant_snapshots",
    "device_credential_candidates",
    "device_credential_operations",
    "device_recovery_challenges",
    "device_recovery_key_operations",
  ]) {
    expect(await columns(table)).not.toContain("seq");
    expect(await columns(table)).not.toContain("change_id");
  }
  const indexes = (
    await queryAll(
      "SELECT name FROM sqlite_schema WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
  ).map((row) => row.name);
  for (const index of [
    "changes_aes_nonce_lookup",
    "document_epochs_one_open",
    "pairings_one_live",
    "pairings_scope",
    "session_change_nonces_change",
  ]) {
    expect(indexes).toContain(index);
  }
});

it("enforces every devices constraint", async () => {
  await seedAccount();
  await insertRow("devices", deviceRow());

  await expect(insertRow("devices", deviceRow())).rejects.toThrow(
    /UNIQUE constraint failed: devices\.device_id/u,
  );
  await expect(
    insertRow(
      "devices",
      deviceRow({ device_id: deviceB.device_id, owner_id: foreignOwnerId }),
    ),
  ).rejects.toThrow(/FOREIGN KEY constraint failed/u);
  await expect(
    insertRow(
      "devices",
      deviceRow({ device_id: b64url(bytes(0x71, 32)), state: "active" }),
    ),
  ).rejects.toThrow(/device_state_timestamps/u);
  await expect(
    insertRow(
      "devices",
      deviceRow({
        device_id: b64url(bytes(0x72, 32)),
        state: "revoked",
        revoked_at: NOW + 1,
      }),
    ),
  ).rejects.toThrow(/device_state_timestamps/u);
  await expect(
    insertRow(
      "devices",
      deviceRow({
        device_id: b64url(bytes(0x73, 32)),
        state: "active",
        activated_at: NOW + 1,
        revoked_at: NOW + 2,
        revoked_at_key_version: 1,
      }),
    ),
  ).rejects.toThrow(/device_state_timestamps/u);
  await expect(
    insertRow(
      "devices",
      deviceRow({
        device_id: b64url(bytes(0x74, 32)),
        state: "pending",
        activated_at: NOW + 1,
      }),
    ),
  ).rejects.toThrow(/device_state_timestamps/u);
  await expect(
    insertRow(
      "devices",
      deviceRow({
        device_id: b64url(bytes(0x75, 32)),
        credential_revision: -1,
      }),
    ),
  ).rejects.toThrow(/device_credential_revision_range/u);
  await expect(
    insertRow(
      "devices",
      deviceRow({
        device_id: b64url(bytes(0x8b, 32)),
        last_credential_operation_id: b64url(bytes(0x8c, 16)),
      }),
    ),
  ).rejects.toThrow(/device_last_credential_operation/u);
  await expect(
    insertRow(
      "devices",
      deviceRow({
        device_id: b64url(bytes(0x8d, 32)),
        last_credential_operation_id: "short",
        last_credential_operation_purpose: "renewal",
        last_credential_operation_expires_at: NOW + 1,
      }),
    ),
  ).rejects.toThrow(/device_last_credential_operation/u);
  await expect(
    insertRow(
      "devices",
      deviceRow({
        device_id: b64url(bytes(0x8e, 32)),
        last_credential_operation_id: b64url(bytes(0x8f, 16)),
        last_credential_operation_purpose: "other",
        last_credential_operation_expires_at: NOW + 1,
      }),
    ),
  ).rejects.toThrow(/device_last_credential_operation/u);
  await expect(
    insertRow(
      "devices",
      deviceRow({
        device_id: b64url(bytes(0x90, 32)),
        last_credential_operation_id: null,
        last_credential_operation_purpose: "renewal",
        last_credential_operation_expires_at: NOW + 1,
      }),
    ),
  ).rejects.toThrow(/device_last_credential_operation/u);
  await expect(
    insertRow(
      "devices",
      deviceRow({
        device_id: b64url(bytes(0x91, 32)),
        last_credential_operation_id: b64url(bytes(0x92, 16)),
        last_credential_operation_purpose: null,
        last_credential_operation_expires_at: NOW + 1,
      }),
    ),
  ).rejects.toThrow(/device_last_credential_operation/u);
  await expect(
    insertRow(
      "devices",
      deviceRow({
        device_id: b64url(bytes(0x76, 32)),
        grace_credential_digest: bytes(1, 32),
      }),
    ),
  ).rejects.toThrow(/device_grace_pair/u);
  await expect(
    insertRow(
      "devices",
      deviceRow({
        device_id: b64url(bytes(0x77, 32)),
        credential_digest: bytes(1, 31),
      }),
    ),
  ).rejects.toThrow(/device_credential_digest_shape/u);
  await expect(
    insertRow(
      "devices",
      deviceRow({ device_id: "short", public_key_x: "short" }),
    ),
  ).rejects.toThrow(/CHECK constraint failed/u);
  await expect(
    insertRow(
      "devices",
      deviceRow({
        device_id: b64url(bytes(0x78, 32)),
        credential_expires_at: NOW - 1,
      }),
    ),
  ).rejects.toThrow(/device_credential_expiry_range/u);

  await insertRow(
    "devices",
    deviceRow({
      device_id: b64url(bytes(0x79, 32)),
      state: "revoked",
      activated_at: NOW + 1,
      revoked_at: NOW + 2,
      revoked_at_key_version: 1,
    }),
  );
  expect(
    await env.DB.prepare(
      "SELECT state, activated_at, revoked_at, revoked_at_key_version FROM devices WHERE device_id = ?1",
    )
      .bind(b64url(bytes(0x79, 32)))
      .first(),
  ).toEqual({
    state: "revoked",
    activated_at: NOW + 1,
    revoked_at: NOW + 2,
    revoked_at_key_version: 1,
  });
});

it("enforces document key-state constraints and sealed-prefix immutability", async () => {
  await seedAccount();
  await seedDocument({ lastSeq: 0 });
  await insertRow("document_key_state", keyStateRow());

  await expect(
    insertRow(
      "document_key_state",
      keyStateRow({ document_id: "22222222-2222-4222-8222-222222222222" }),
    ),
  ).rejects.toThrow(/FOREIGN KEY constraint failed/u);
  await env.DB.prepare("DELETE FROM document_key_state").run();
  await expect(
    insertRow("document_key_state", keyStateRow({ active_key_version: 0 })),
  ).rejects.toThrow(/key_state_active_version_range/u);
  await expect(
    insertRow("document_key_state", keyStateRow({ active_key_version: -1 })),
  ).rejects.toThrow(/key_state_active_version_range/u);
  await expect(
    insertRow("document_key_state", keyStateRow({ plaintext_cutoff_seq: -1 })),
  ).rejects.toThrow(/key_state_cutoff_range/u);
  await expect(
    insertRow("document_key_state", keyStateRow({ roster_revision: -1 })),
  ).rejects.toThrow(/key_state_roster_revision_range/u);
  await expect(
    insertRow("document_key_state", keyStateRow({ roster_revision: 1.5 })),
  ).rejects.toThrow(/key_state_roster_revision_range/u);
  await expect(
    insertRow(
      "document_key_state",
      keyStateRow({ write_paused: 1, pending_cutover: 0 }),
    ),
  ).rejects.toThrow(/key_state_pause_pair/u);
  await expect(
    insertRow(
      "document_key_state",
      keyStateRow({ rotation_id: fixture.identifiers.rotation_id }),
    ),
  ).rejects.toThrow(/key_state_rotation_id_shape/u);
  await expect(
    insertRow(
      "document_key_state",
      keyStateRow({ active_key_version: 2, rotation_id: "" }),
    ),
  ).rejects.toThrow(/key_state_rotation_id_shape/u);
  await expect(
    insertRow(
      "document_key_state",
      keyStateRow({ active_key_version: 2, rotation_id: "short" }),
    ),
  ).rejects.toThrow(/key_state_rotation_id_shape/u);

  await insertRow(
    "document_key_state",
    keyStateRow({
      active_key_version: 2,
      rotation_id: fixture.identifiers.rotation_id,
    }),
  );
  await expect(
    env.DB.prepare(
      "UPDATE document_key_state SET plaintext_cutoff_seq = 1 WHERE document_id = ?1",
    )
      .bind(documentId)
      .run(),
  ).rejects.toThrow(/sealed_prefix_immutable/u);
  await expect(
    env.DB.prepare(
      "UPDATE document_key_state SET plaintext_prefix_digest = ?2 WHERE document_id = ?1",
    )
      .bind(documentId, bytes(9, 32))
      .run(),
  ).rejects.toThrow(/sealed_prefix_immutable/u);
  await env.DB.prepare(
    "UPDATE document_key_state SET updated_at = ?2, write_paused = 1, pending_cutover = 1 WHERE document_id = ?1",
  )
    .bind(documentId, NOW + 1)
    .run();
  expect(
    await queryFirst(
      "SELECT write_paused, pending_cutover, updated_at FROM document_key_state",
    ),
  ).toEqual({ write_paused: 1, pending_cutover: 1, updated_at: NOW + 1 });
});

it("enforces epoch uniqueness, the single open epoch, and range checks", async () => {
  await seedAccount();
  await seedDocument({ lastSeq: 0 });
  await insertRow("document_epochs", epochRow());

  await expect(insertRow("document_epochs", epochRow())).rejects.toThrow(
    /UNIQUE constraint failed: document_epochs\.document_id/u,
  );
  await expect(
    insertRow("document_epochs", epochRow({ key_version: 0 })),
  ).rejects.toThrow(/epoch_key_version_range/u);
  await expect(
    insertRow(
      "document_epochs",
      epochRow({ key_version: 2, change_count: 1_073_741_825 }),
    ),
  ).rejects.toThrow(/epoch_change_count_budget/u);
  await expect(
    insertRow(
      "document_epochs",
      epochRow({ key_version: 2, change_count: -1 }),
    ),
  ).rejects.toThrow(/epoch_change_count_budget/u);
  await expect(
    insertRow("document_epochs", epochRow({ key_version: 2, share_count: 65 })),
  ).rejects.toThrow(/epoch_share_count_range/u);
  await expect(
    insertRow(
      "document_epochs",
      epochRow({ key_version: 2, share_count: 1, closed_at: NOW - 1 }),
    ),
  ).rejects.toThrow(/epoch_closed_at_range/u);

  await env.DB.prepare(
    "UPDATE document_epochs SET share_count = 1 WHERE key_version = 1",
  ).run();
  await expect(
    env.DB.prepare(
      "UPDATE document_epochs SET share_count = 0 WHERE key_version = 1",
    ).run(),
  ).rejects.toThrow(/share_count_decreased/u);
  await env.DB.prepare(
    "UPDATE document_epochs SET closed_at = ?1 WHERE key_version = 1",
  )
    .bind(NOW)
    .run();
  for (const column of [
    "change_count = 1",
    "share_count = 2",
    "roster_hash = NULL",
  ]) {
    await expect(
      env.DB.prepare(
        `UPDATE document_epochs SET ${column} WHERE key_version = 1`,
      ).run(),
    ).rejects.toThrow(/epoch_closed_immutable/u);
  }
  await insertRow("document_epochs", epochRow({ key_version: 2 }));
  await expect(
    insertRow("document_epochs", epochRow({ key_version: 3 })),
  ).rejects.toThrow(/UNIQUE constraint failed: document_epochs\.document_id/u);
  await env.DB.prepare(
    "UPDATE document_epochs SET closed_at = ?1 WHERE key_version = 2",
  )
    .bind(NOW)
    .run();
  await insertRow("document_epochs", epochRow({ key_version: 3 }));
  expect(
    await queryFirst(
      "SELECT COUNT(*) AS count FROM document_epochs WHERE closed_at IS NULL",
    ),
  ).toEqual({ count: 1 });
});

it("enforces envelope slot uniqueness, context binding, and foreign devices", async () => {
  await seedE2eeBase({ epoch: true });

  await insertRow("device_key_envelopes", envelopeRow());
  await expect(
    insertRow("device_key_envelopes", envelopeRow()),
  ).rejects.toThrow(/UNIQUE constraint failed: device_key_envelopes/u);

  const enrollment = {
    device_id: deviceB.device_id,
    recipient_device_id: deviceB.device_id,
    recipient_public_key_x: deviceB.public_key.x,
    recipient_public_key_y: deviceB.public_key.y,
    context: "enrollment",
    pairing_id: pairingId,
    sas_transcript_binding: bytes(0x21, 32),
  };
  await insertRow("device_key_envelopes", envelopeRow(enrollment));
  await expect(
    insertRow(
      "device_key_envelopes",
      envelopeRow({
        ...enrollment,
        device_id: deviceA.device_id,
        recipient_device_id: deviceA.device_id,
      }),
    ),
  ).rejects.toThrow(/key_envelope_context_binding/u);
  await expect(
    insertRow(
      "device_key_envelopes",
      envelopeRow({ ...enrollment, pairing_id: "" }),
    ),
  ).rejects.toThrow(/key_envelope_context_binding/u);
  await expect(
    insertRow(
      "device_key_envelopes",
      envelopeRow({ ...enrollment, sas_transcript_binding: null }),
    ),
  ).rejects.toThrow(/key_envelope_context_binding/u);
  await expect(
    insertRow(
      "device_key_envelopes",
      envelopeRow({
        device_id: deviceB.device_id,
        recipient_device_id: deviceA.device_id,
      }),
    ),
  ).rejects.toThrow(/key_envelope_recipient/u);
  const missingDeviceId = b64url(bytes(0x7a, 32));
  await expect(
    insertRow(
      "device_key_envelopes",
      envelopeRow({
        device_id: missingDeviceId,
        recipient_device_id: missingDeviceId,
        sender_device_id: missingDeviceId,
      }),
    ),
  ).rejects.toThrow(/FOREIGN KEY constraint failed/u);
  await expect(
    insertRow(
      "device_key_envelopes",
      envelopeRow({
        key_version: 2,
        device_id: deviceB.device_id,
        recipient_device_id: deviceB.device_id,
        sender_device_id: deviceB.device_id,
        sender_public_key_x: deviceB.public_key.x,
        sender_public_key_y: deviceB.public_key.y,
        recipient_public_key_x: deviceB.public_key.x,
        recipient_public_key_y: deviceB.public_key.y,
      }),
    ),
  ).rejects.toThrow(/FOREIGN KEY constraint failed/u);
  const selfForC = {
    device_id: deviceC.device_id,
    recipient_device_id: deviceC.device_id,
    sender_device_id: deviceC.device_id,
    sender_public_key_x: deviceC.public_key.x,
    sender_public_key_y: deviceC.public_key.y,
    recipient_public_key_x: deviceC.public_key.x,
    recipient_public_key_y: deviceC.public_key.y,
  };
  await expect(
    insertRow(
      "device_key_envelopes",
      envelopeRow({
        sender_public_key_x: deviceB.public_key.x,
        sender_public_key_y: deviceB.public_key.y,
      }),
    ),
  ).rejects.toThrow(/key_envelope_context_binding/u);
  await expect(
    insertRow(
      "device_key_envelopes",
      envelopeRow({ ...selfForC, nonce: bytes(1, 11) }),
    ),
  ).rejects.toThrow(/key_envelope_nonce_shape/u);
  await expect(
    insertRow(
      "device_key_envelopes",
      envelopeRow({ ...selfForC, hkdf_salt: bytes(1, 31) }),
    ),
  ).rejects.toThrow(/key_envelope_salt_shape/u);
  await expect(
    insertRow(
      "device_key_envelopes",
      envelopeRow({ ...selfForC, wrapped_key: bytes(1, 47) }),
    ),
  ).rejects.toThrow(/key_envelope_wrapped_key_shape/u);
  await expect(
    insertRow(
      "device_key_envelopes",
      envelopeRow({
        device_id: deviceB.device_id,
        recipient_device_id: deviceB.device_id,
        wrap_algorithm: "AES-KW",
      }),
    ),
  ).rejects.toThrow(/key_envelope_algorithm/u);
  await insertRow(
    "device_key_envelopes",
    envelopeRow({
      device_id: deviceC.device_id,
      recipient_device_id: deviceC.device_id,
      recipient_public_key_x: deviceC.public_key.x,
      recipient_public_key_y: deviceC.public_key.y,
      context: "rotation",
      sender_device_id: deviceA.device_id,
    }),
  );
});

it("enforces membership, confirmation, and transition constraints", async () => {
  await seedE2eeBase({ epoch: true });

  await insertRow("device_memberships", membershipRow());
  await expect(
    insertRow("device_memberships", membershipRow()),
  ).rejects.toThrow(/UNIQUE constraint failed: device_memberships/u);
  await expect(
    insertRow(
      "device_memberships",
      membershipRow({ role: "self", approver_device_id: deviceA.device_id }),
    ),
  ).rejects.toThrow(/membership_approver_shape/u);
  await expect(
    insertRow(
      "device_memberships",
      membershipRow({
        role: "enrolled",
        approver_device_id: deviceA.device_id,
        pairing_id: "",
      }),
    ),
  ).rejects.toThrow(/membership_pairing_shape/u);
  await expect(
    insertRow(
      "device_memberships",
      membershipRow({
        device_id: deviceB.device_id,
        public_key_x: deviceB.public_key.x,
        public_key_y: deviceB.public_key.y,
        role: "enrolled",
        approver_device_id: deviceB.device_id,
        pairing_id: pairingId,
      }),
    ),
  ).rejects.toThrow(/membership_enrolled_approver/u);
  await expect(
    insertRow("device_memberships", membershipRow({ mac: bytes(1, 31) })),
  ).rejects.toThrow(/membership_mac_shape/u);

  await insertRow("key_confirmations", confirmationRow());
  await expect(
    insertRow("key_confirmations", confirmationRow()),
  ).rejects.toThrow(/UNIQUE constraint failed: key_confirmations/u);
  await expect(
    insertRow(
      "key_confirmations",
      confirmationRow({ device_id: deviceB.device_id, context: "bogus" }),
    ),
  ).rejects.toThrow(/confirmation_context/u);
  await expect(
    insertRow(
      "key_confirmations",
      confirmationRow({
        device_id: deviceB.device_id,
        plaintext_cutoff_seq: -1,
      }),
    ),
  ).rejects.toThrow(/confirmation_cutoff_range/u);
  await expect(
    insertRow(
      "key_confirmations",
      confirmationRow({ device_id: deviceB.device_id, mac: bytes(1, 31) }),
    ),
  ).rejects.toThrow(/confirmation_mac_shape/u);

  await env.DB.prepare(
    "UPDATE document_epochs SET share_count = 1 WHERE key_version = 1",
  ).run();
  await expect(
    env.DB.prepare(
      "UPDATE document_epochs SET share_count = 0 WHERE key_version = 1",
    ).run(),
  ).rejects.toThrow(/share_count_decreased/u);
  await env.DB.prepare(
    "UPDATE document_epochs SET closed_at = ?1 WHERE key_version = 1",
  )
    .bind(NOW)
    .run();
  for (const column of [
    "change_count = 1",
    "share_count = 2",
    "roster_hash = NULL",
  ]) {
    await expect(
      env.DB.prepare(
        `UPDATE document_epochs SET ${column} WHERE key_version = 1`,
      ).run(),
    ).rejects.toThrow(/epoch_closed_immutable/u);
  }
  await insertRow("document_epochs", epochRow({ key_version: 2 }));
  await insertRow("epoch_transitions", transitionRow());
  await expect(insertRow("epoch_transitions", transitionRow())).rejects.toThrow(
    /UNIQUE constraint failed: epoch_transitions/u,
  );
  await expect(
    insertRow(
      "epoch_transitions",
      transitionRow({ to_key_version: 3, from_key_version: 2 }),
    ),
  ).rejects.toThrow(/FOREIGN KEY constraint failed/u);
  await expect(
    insertRow(
      "epoch_transitions",
      transitionRow({ to_key_version: 3, from_key_version: 1 }),
    ),
  ).rejects.toThrow(/transition_version_step/u);
  await expect(
    insertRow(
      "epoch_transitions",
      transitionRow({ from_key_version: 3, to_key_version: 4 }),
    ),
  ).rejects.toThrow(/FOREIGN KEY constraint failed/u);
});

it("enforces pairing, terminal, snapshot, candidate, challenge, and credential-ledger constraints", async () => {
  await seedE2eeBase({ epoch: true });
  await seedAccount(foreignOwnerId);
  await seedDocument({ owner: foreignOwnerId, document: foreignDocumentId });

  await insertRow("pairings", pairingRow());
  await expect(insertRow("pairings", pairingRow())).rejects.toThrow(
    /UNIQUE constraint failed: pairings/u,
  );
  await env.DB.prepare(
    "UPDATE pairings SET state = 'canceled' WHERE pairing_id = ?1",
  )
    .bind(pairingId)
    .run();
  await insertRow(
    "pairings",
    pairingRow({ pairing_id: b64url(bytes(0x61, 16)) }),
  );
  await expect(
    insertRow("pairings", pairingRow({ pairing_id: b64url(bytes(0x62, 16)) })),
  ).rejects.toThrow(/UNIQUE constraint failed: pairings/u);
  for (const state of ["bogus", "live"]) {
    await expect(
      insertRow(
        "pairings",
        pairingRow({
          pairing_id: b64url(bytes(0x63, 16)),
          new_device_id: deviceC.device_id,
          state,
        }),
      ),
    ).rejects.toThrow(/pairing_state/u);
  }
  await expect(
    insertRow(
      "pairings",
      pairingRow({
        pairing_id: b64url(bytes(0x64, 16)),
        new_device_id: deviceC.device_id,
        round: 0,
      }),
    ),
  ).rejects.toThrow(/pairing_round_range/u);
  await expect(
    insertRow(
      "pairings",
      pairingRow({
        pairing_id: b64url(bytes(0x73, 16)),
        new_device_id: deviceC.device_id,
        round: 1.5,
      }),
    ),
  ).rejects.toThrow(/pairing_round_range/u);
  await expect(
    insertRow(
      "pairings",
      pairingRow({
        pairing_id: b64url(bytes(0x74, 16)),
        new_device_id: deviceC.device_id,
        attempts: 0.5,
      }),
    ),
  ).rejects.toThrow(/pairing_attempts_range/u);
  await expect(
    insertRow(
      "pairings",
      pairingRow({
        pairing_id: b64url(bytes(0x65, 16)),
        new_device_id: deviceC.device_id,
        round: 1,
        attempts: 2,
      }),
    ),
  ).rejects.toThrow(/pairing_attempts_within_rounds/u);
  await expect(
    insertRow(
      "pairings",
      pairingRow({
        pairing_id: b64url(bytes(0x66, 16)),
        new_device_id: deviceC.device_id,
        attempts: 4,
      }),
    ),
  ).rejects.toThrow(/pairing_attempts_range/u);
  await expect(
    insertRow(
      "pairings",
      pairingRow({
        pairing_id: b64url(bytes(0x67, 16)),
        new_device_id: deviceC.device_id,
        state: "failed_attempts",
        round: 3,
        attempts: 2,
        terminal_reject_id: b64url(bytes(0x85, 16)),
      }),
    ),
  ).rejects.toThrow(/pairing_terminal_attempts/u);
  await expect(
    insertRow(
      "pairings",
      pairingRow({
        pairing_id: b64url(bytes(0x75, 16)),
        new_device_id: deviceC.device_id,
        state: "reserved",
        round: 3,
        attempts: 3,
      }),
    ),
  ).rejects.toThrow(/pairing_terminal_attempts/u);
  await insertRow(
    "pairings",
    pairingRow({
      pairing_id: b64url(bytes(0x72, 16)),
      new_device_id: deviceC.device_id,
      state: "failed_attempts",
      round: 3,
      attempts: 3,
      terminal_reject_id: b64url(bytes(0x86, 16)),
    }),
  );
  await expect(
    insertRow(
      "pairings",
      pairingRow({
        pairing_id: b64url(bytes(0x68, 16)),
        new_device_id: deviceC.device_id,
        expires_at: NOW + 1,
      }),
    ),
  ).rejects.toThrow(/pairing_lifetime/u);
  await expect(
    insertRow(
      "pairings",
      pairingRow({
        pairing_id: b64url(bytes(0x69, 16)),
        new_device_id: deviceC.device_id,
        trusted_device_id: deviceC.device_id,
      }),
    ),
  ).rejects.toThrow(/pairing_distinct_participants/u);
  await expect(
    insertRow(
      "pairings",
      pairingRow({
        pairing_id: b64url(bytes(0x76, 16)),
        new_device_id: deviceC.device_id,
        cancel_reason: "other",
      }),
    ),
  ).rejects.toThrow(/pairing_cancel_reason/u);
  await expect(
    insertRow(
      "pairings",
      pairingRow({
        pairing_id: b64url(bytes(0x77, 16)),
        new_device_id: deviceC.device_id,
        updated_at: NOW - 1,
      }),
    ),
  ).rejects.toThrow(/pairing_updated_at_range/u);

  await insertRow("pairing_round_resets", roundResetRow());
  await expect(
    insertRow("pairing_round_resets", roundResetRow()),
  ).rejects.toThrow(/UNIQUE constraint failed: pairing_round_resets/u);
  await expect(
    insertRow(
      "pairing_round_resets",
      roundResetRow({
        pairing_id: b64url(bytes(0x72, 16)),
        from_round: 1,
        to_round: 3,
      }),
    ),
  ).rejects.toThrow(/pairing_reset_round_step/u);
  await expect(
    insertRow(
      "pairing_round_resets",
      roundResetRow({
        pairing_id: b64url(bytes(0x6c, 16)),
        reject_id: b64url(bytes(0x78, 16)),
      }),
    ),
  ).rejects.toThrow(/FOREIGN KEY constraint failed/u);
  await expect(
    insertRow(
      "pairing_round_resets",
      roundResetRow({
        pairing_id: b64url(bytes(0x72, 16)),
        from_round: 2,
        to_round: 3,
        reject_id: "!",
      }),
    ),
  ).rejects.toThrow(/pairing_reset_reject_id_shape/u);
  await expect(
    insertRow(
      "pairing_round_resets",
      roundResetRow({
        pairing_id: b64url(bytes(0x72, 16)),
        from_round: 1.5,
        to_round: 2.5,
      }),
    ),
  ).rejects.toThrow(/pairing_reset_from_round_range/u);

  await expect(
    insertRow(
      "pairings",
      pairingRow({
        pairing_id: b64url(bytes(0x87, 16)),
        new_device_id: deviceC.device_id,
        state: "failed_attempts",
        round: 3,
        attempts: 3,
      }),
    ),
  ).rejects.toThrow(/pairing_terminal_reject_identity/u);
  await expect(
    insertRow(
      "pairings",
      pairingRow({
        pairing_id: b64url(bytes(0x88, 16)),
        new_device_id: deviceC.device_id,
        state: "reserved",
        terminal_reject_id: b64url(bytes(0x89, 16)),
      }),
    ),
  ).rejects.toThrow(/pairing_terminal_reject_identity/u);
  await expect(
    insertRow(
      "pairings",
      pairingRow({
        pairing_id: b64url(bytes(0x8a, 16)),
        new_device_id: deviceC.device_id,
        state: "failed_attempts",
        round: 3,
        attempts: 3,
        terminal_reject_id: "!",
      }),
    ),
  ).rejects.toThrow(/pairing_terminal_reject_identity/u);

  await insertRow("pairing_grant_snapshots", snapshotRow());
  await expect(
    insertRow(
      "pairing_grant_snapshots",
      snapshotRow({ grant_id: b64url(bytes(0x6a, 16)) }),
    ),
  ).rejects.toThrow(/UNIQUE constraint failed: pairing_grant_snapshots/u);
  await expect(
    insertRow(
      "pairing_grant_snapshots",
      snapshotRow({
        grant_id: b64url(bytes(0x6b, 16)),
        pairing_id: b64url(bytes(0x6c, 16)),
      }),
    ),
  ).rejects.toThrow(/FOREIGN KEY constraint failed/u);
  await expect(
    insertRow(
      "pairing_grant_snapshots",
      snapshotRow({
        grant_id: b64url(bytes(0x6e, 16)),
        pairing_id: b64url(bytes(0x72, 16)),
        document_id: foreignDocumentId,
      }),
    ),
  ).rejects.toThrow(/FOREIGN KEY constraint failed/u);
  await expect(
    insertRow(
      "pairing_grant_snapshots",
      snapshotRow({ grant_id: b64url(bytes(0x6d, 16)), expires_at: NOW }),
    ),
  ).rejects.toThrow(/grant_expiry_mismatch/u);
  await expect(
    env.DB.prepare(
      "UPDATE pairing_grant_snapshots SET manifest = ?2 WHERE pairing_id = ?1",
    )
      .bind(pairingId, new TextEncoder().encode("changed manifest"))
      .run(),
  ).rejects.toThrow(/grant_snapshot_immutable/u);
  await expect(
    env.DB.prepare(
      "UPDATE pairings SET created_at = created_at - 1 WHERE pairing_id = ?1",
    )
      .bind(pairingId)
      .run(),
  ).rejects.toThrow(/pairing_frozen/u);
  await expect(
    env.DB.prepare(
      "UPDATE pairings SET expires_at = expires_at + 1 WHERE pairing_id = ?1",
    )
      .bind(pairingId)
      .run(),
  ).rejects.toThrow(/pairing_frozen/u);
  await expect(
    insertRow(
      "pairing_grant_snapshots",
      snapshotRow({
        grant_id: b64url(bytes(0x6f, 16)),
        manifest: new Uint8Array(),
      }),
    ),
  ).rejects.toThrow(/grant_manifest_shape/u);

  await insertRow("device_credential_candidates", candidateRow());
  await expect(
    insertRow("device_credential_candidates", candidateRow()),
  ).rejects.toThrow(/UNIQUE constraint failed: device_credential_candidates/u);
  await expect(
    insertRow(
      "device_credential_candidates",
      candidateRow({ purpose: "bogus" }),
    ),
  ).rejects.toThrow(/credential_candidate_purpose/u);
  await expect(
    insertRow(
      "device_credential_candidates",
      candidateRow({ purpose: "recovery", expires_at: NOW + 1 }),
    ),
  ).rejects.toThrow(/credential_candidate_lifetime/u);
  await expect(
    insertRow(
      "device_credential_candidates",
      candidateRow({ purpose: "recovery", operation_id: "short" }),
    ),
  ).rejects.toThrow(/credential_candidate_operation_shape/u);

  await insertRow("device_recovery_challenges", recoveryChallengeRow());
  await expect(
    insertRow(
      "device_recovery_challenges",
      recoveryChallengeRow({ challenge_id: b64url(bytes(0x6f, 16)) }),
    ),
  ).rejects.toThrow(/UNIQUE constraint failed: device_recovery_challenges/u);
  await env.DB.prepare(
    "UPDATE device_recovery_challenges SET consumed_at = ?2 WHERE challenge_id = ?1",
  )
    .bind(b64url(bytes(0x55, 16)), NOW + 1)
    .run();
  await expect(
    insertRow(
      "device_recovery_challenges",
      recoveryChallengeRow({
        challenge_id: b64url(bytes(0x70, 16)),
        expires_at: NOW + 1,
      }),
    ),
  ).rejects.toThrow(/recovery_challenge_lifetime/u);
  await expect(
    insertRow(
      "device_recovery_challenges",
      recoveryChallengeRow({
        challenge_id: b64url(bytes(0x71, 16)),
        purpose: "other",
      }),
    ),
  ).rejects.toThrow(/recovery_challenge_purpose/u);
  await insertRow(
    "device_recovery_challenges",
    recoveryChallengeRow({ challenge_id: b64url(bytes(0xf0, 16)) }),
  );

  await insertRow("device_recovery_key_operations", {
    operation_id: b64url(bytes(0x7a, 16)),
    device_id: deviceA.device_id,
    recovery_public_key_crv: "P-256",
    recovery_public_key_x: deviceC.public_key.x,
    recovery_public_key_y: deviceC.public_key.y,
    credential_revision: 0,
    created_at: NOW,
  });
  await expect(
    insertRow("device_recovery_key_operations", {
      operation_id: b64url(bytes(0x7a, 16)),
      device_id: deviceA.device_id,
      recovery_public_key_crv: "P-256",
      recovery_public_key_x: deviceC.public_key.x,
      recovery_public_key_y: deviceC.public_key.y,
      credential_revision: 0,
      created_at: NOW,
    }),
  ).rejects.toThrow(
    /UNIQUE constraint failed: device_recovery_key_operations/u,
  );
  await expect(
    insertRow("device_recovery_key_operations", {
      operation_id: b64url(bytes(0x7b, 16)),
      device_id: b64url(bytes(0x7c, 32)),
      recovery_public_key_crv: "P-256",
      recovery_public_key_x: deviceC.public_key.x,
      recovery_public_key_y: deviceC.public_key.y,
      credential_revision: 0,
      created_at: NOW,
    }),
  ).rejects.toThrow(/FOREIGN KEY constraint failed/u);
  await expect(
    insertRow("device_recovery_key_operations", {
      operation_id: "short",
      device_id: deviceA.device_id,
      recovery_public_key_crv: "P-256",
      recovery_public_key_x: deviceC.public_key.x,
      recovery_public_key_y: deviceC.public_key.y,
      credential_revision: 0,
      created_at: NOW,
    }),
  ).rejects.toThrow(/recovery_key_operation_identifier_shape/u);
  await expect(
    insertRow("device_recovery_key_operations", {
      operation_id: b64url(bytes(0x7d, 16)),
      device_id: deviceA.device_id,
      recovery_public_key_crv: "P-256",
      recovery_public_key_x: "short",
      recovery_public_key_y: deviceC.public_key.y,
      credential_revision: 0,
      created_at: NOW,
    }),
  ).rejects.toThrow(/recovery_key_operation_x_shape/u);
  await expect(
    insertRow("device_recovery_key_operations", {
      operation_id: b64url(bytes(0x7e, 16)),
      device_id: deviceA.device_id,
      recovery_public_key_crv: "P-256",
      recovery_public_key_x: deviceC.public_key.x,
      recovery_public_key_y: deviceC.public_key.y,
      credential_revision: -1,
      created_at: NOW,
    }),
  ).rejects.toThrow(/recovery_key_operation_revision_range/u);

  await insertRow("device_credential_operations", credentialOperationRow());
  await expect(
    insertRow("device_credential_operations", credentialOperationRow()),
  ).rejects.toThrow(/UNIQUE constraint failed: device_credential_operations/u);
  await expect(
    insertRow(
      "device_credential_operations",
      credentialOperationRow({
        operation_id: b64url(bytes(0x7f, 16)),
        device_id: b64url(bytes(0x80, 32)),
      }),
    ),
  ).rejects.toThrow(/FOREIGN KEY constraint failed/u);
  await expect(
    insertRow(
      "device_credential_operations",
      credentialOperationRow({
        operation_id: b64url(bytes(0x81, 16)),
        purpose: "other",
      }),
    ),
  ).rejects.toThrow(/credential_operation_purpose/u);
  await expect(
    insertRow(
      "device_credential_operations",
      credentialOperationRow({
        operation_id: b64url(bytes(0x82, 16)),
        credential_digest: bytes(1, 31),
      }),
    ),
  ).rejects.toThrow(/credential_operation_digest_shape/u);
  await expect(
    insertRow(
      "device_credential_operations",
      credentialOperationRow({
        operation_id: b64url(bytes(0x83, 16)),
        credential_revision: -1,
      }),
    ),
  ).rejects.toThrow(/credential_operation_revision_range/u);
  await expect(
    insertRow(
      "device_credential_operations",
      credentialOperationRow({
        operation_id: b64url(bytes(0x85, 16)),
        credential_revision: 0,
      }),
    ),
  ).rejects.toThrow(/credential_operation_revision_range/u);
  await expect(
    insertRow(
      "device_credential_operations",
      credentialOperationRow({
        purpose: "recovery",
        operation_id: b64url(bytes(0x86, 16)),
      }),
    ),
  ).rejects.toThrow(
    /UNIQUE constraint failed: device_credential_operations.device_id, device_credential_operations.credential_revision/u,
  );
  await expect(
    insertRow(
      "device_credential_operations",
      credentialOperationRow({
        operation_id: b64url(bytes(0x84, 16)),
        created_at: NOW,
        expires_at: NOW,
      }),
    ),
  ).rejects.toThrow(/credential_operation_lifetime/u);

  await env.DB.prepare("DELETE FROM pairings WHERE pairing_id = ?1")
    .bind(pairingId)
    .run();
  expect(
    await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM pairing_round_resets WHERE pairing_id = ?1",
    )
      .bind(pairingId)
      .first(),
  ).toEqual({ count: 0 });
  expect(
    await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM pairing_grant_snapshots WHERE pairing_id = ?1",
    )
      .bind(pairingId)
      .first(),
  ).toEqual({ count: 0 });
  await env.DB.prepare("DELETE FROM pairings WHERE pairing_id = ?1")
    .bind(b64url(bytes(0x72, 16)))
    .run();
});

it("permits repeated AES nonces in the change log and enforces the session ledger", async () => {
  await seedAccount();
  await seedDocument({ lastSeq: 0 });
  const insertAes = env.DB.prepare(
    "INSERT INTO changes (document_id, seq, change_id, payload, envelope_version, crypto_alg, key_version, nonce, envelope, created_at) VALUES (?1, ?2, ?3, ?4, 1, 'AES-256-GCM', ?5, ?6, ?7, ?8)",
  );
  await insertAes
    .bind(
      documentId,
      1,
      "a".repeat(64),
      bytes(1, 17),
      1,
      bytes(0x40, 12),
      bytes(1, 3),
      NOW,
    )
    .run();
  // A Phase 5 or dev-bearer log may already contain this exact tuple.
  await insertAes
    .bind(
      documentId,
      2,
      "b".repeat(64),
      bytes(1, 17),
      1,
      bytes(0x40, 12),
      bytes(1, 3),
      NOW,
    )
    .run();
  await insertRow("changes", {
    document_id: documentId,
    seq: 3,
    change_id: "c".repeat(64),
    payload: bytes(1, 2),
    envelope_version: 1,
    crypto_alg: "none",
    key_version: 0,
    nonce: null,
    envelope: bytes(1, 3),
    created_at: NOW,
  });
  expect(await queryFirst("SELECT COUNT(*) AS count FROM changes")).toEqual({
    count: 3,
  });

  await insertRow(
    "session_change_nonces",
    sessionNonceRow({ change_id: "a".repeat(64) }),
  );
  await expect(
    insertRow(
      "session_change_nonces",
      sessionNonceRow({ change_id: "b".repeat(64) }),
    ),
  ).rejects.toThrow(/UNIQUE constraint failed: session_change_nonces/u);
  await expect(
    insertRow(
      "session_change_nonces",
      sessionNonceRow({
        document_id: "22222222-2222-4222-8222-222222222222",
        change_id: "a".repeat(64),
      }),
    ),
  ).rejects.toThrow(/FOREIGN KEY constraint failed/u);
  await expect(
    insertRow(
      "session_change_nonces",
      sessionNonceRow({
        nonce: bytes(0x41, 12),
        change_id: "f".repeat(64),
      }),
    ),
  ).rejects.toThrow(/FOREIGN KEY constraint failed/u);
  await expect(
    insertRow(
      "session_change_nonces",
      sessionNonceRow({
        nonce: bytes(0x42, 11),
        change_id: "a".repeat(64),
      }),
    ),
  ).rejects.toThrow(/session_nonce_shape/u);
  await expect(
    insertRow(
      "session_change_nonces",
      sessionNonceRow({
        key_version: 0,
        nonce: bytes(0x43, 12),
        change_id: "a".repeat(64),
      }),
    ),
  ).rejects.toThrow(/session_nonce_key_version_range/u);
  await expect(
    insertRow(
      "session_change_nonces",
      sessionNonceRow({
        nonce: bytes(0x44, 12),
        change_id: "not-a-change-id",
      }),
    ),
  ).rejects.toThrow(/session_nonce_change_id_shape/u);

  await env.DB.prepare(
    "INSERT INTO e2ee_operation_ledger (document_id, operation_kind, operation_id, request_digest, result_json, committed_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
  )
    .bind(
      documentId,
      "rotation",
      "z".repeat(22),
      bytes(0x51, 32),
      new TextEncoder().encode('{"status":"committed"}'),
      NOW,
    )
    .run();
  await expect(
    env.DB.prepare(
      "UPDATE e2ee_operation_ledger SET result_json = ?2 WHERE operation_id = ?1",
    )
      .bind("z".repeat(22), new TextEncoder().encode('{"status":"other"}'))
      .run(),
  ).rejects.toThrow(/ledger_immutable/u);
  await expect(
    env.DB.prepare("DELETE FROM e2ee_operation_ledger WHERE operation_id = ?1")
      .bind("z".repeat(22))
      .run(),
  ).rejects.toThrow(/ledger_immutable/u);
  await expect(
    insertRow("e2ee_operation_ledger", {
      document_id: documentId,
      operation_kind: "activation",
      operation_id: "y".repeat(22),
      request_digest: bytes(0x52, 32),
      result_json: new TextEncoder().encode('{"status":"committed"}'),
      committed_at: NOW,
    }),
  ).rejects.toThrow(/ledger_operation_kind/u);
  await expect(
    insertRow("e2ee_operation_ledger", {
      document_id: documentId,
      operation_kind: "rotation",
      operation_id: "short",
      request_digest: bytes(0x53, 32),
      result_json: new TextEncoder().encode('{"status":"committed"}'),
      committed_at: NOW,
    }),
  ).rejects.toThrow(/ledger_operation_identifier_shape/u);
  await expect(
    insertRow("e2ee_operation_ledger", {
      document_id: documentId,
      operation_kind: "revocation",
      operation_id: "x".repeat(22),
      request_digest: bytes(0x54, 31),
      result_json: new TextEncoder().encode('{"status":"committed"}'),
      committed_at: NOW,
    }),
  ).rejects.toThrow(/ledger_request_digest_shape/u);
});

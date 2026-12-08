// #208 single-device real session-mode proof.
//
// Two isolated Chromium contexts of the same account are a #209 enrollment
// case: the second profile is a pending device and cannot hold the epoch-1 key.
// This migration keeps every security assertion from the #185 two-profile proof
// on one device: real passkey registration, real session cookies and CSRF, the
// account-bound planner, offline edits and reload, the exact duplicate retry,
// unique Automerge heads, one document and one active session, outbox drainage,
// and sanitized evidence. The removed two-profile case names are recorded in
// docs/PHASE_6_SESSION_SYNC.md and handed to #209.
//
// Chromium's virtual authenticator supplies the passkey. The disposable
// loopback certificate is trusted only by the harness contexts.

import assert from "node:assert/strict";
import test from "node:test";

import { waitForPersistence } from "./planner-harness.mjs";
import {
  AUTH_ORIGIN,
  SESSION_COOKIE,
  activeSession,
  assertEvidenceSanitized,
  assertHarnessCleaned,
  assertSessionCookieFlags,
  d1Counts,
  enrollReplica,
  registerAndSync,
  resetReplicaToServer,
  signInNewReplica,
  waitForAuthState,
  waitForSyncText,
  waitSynced,
} from "./session-proof-helpers.mjs";
import {
  addCustomCourse,
  addOffering,
  installApiGate,
} from "./sync-browser-helpers.mjs";
import {
  assertConverged,
  readD1State,
  readOutboxEntries,
  readPlannerState,
  readSyncState,
  syncNow,
  waitFor,
} from "./sync-convergence-helpers.mjs";
import { SyncHarness, acceptBrowserFaults } from "./sync-harness.mjs";

test(
  "one Alice device converges over real session HTTP and retains duplicate and reload behavior",
  { timeout: 300_000 },
  async (t) => {
    const harness = new SyncHarness({ mode: "session" });
    t.after(() => harness.close());
    await harness.start();
    const canary = "Session single-device planner canary 208";
    const offering = "phy302-s";
    let cookieState = null;
    let alice = null;
    let credentialId = null;
    let converged = null;
    let server = null;

    await harness.runJourneyGroup(
      "session-single-device",
      [{ label: "alice", identity: "alice", session: true }],
      async ([page], _errors, states) => {
        const aliceState = states[0];
        await waitForPersistence(page);
        await registerAndSync(page, "Alice Single Device");
        await syncNow(page, "同期済み");
        alice = await activeSession(page);
        const [{ id: documentId }] = await harness.d1Query(
          "SELECT id FROM documents",
        );
        const documentRow = (
          await harness.d1Query(
            `SELECT last_seq FROM documents WHERE id = '${documentId}'`,
          )
        )[0];
        assert.ok(
          Number(documentRow.last_seq) > 0,
          "the first device committed an encrypted change",
        );
        const encrypted = await harness.d1Query(
          `SELECT crypto_alg, key_version, hex(nonce) AS nonce_hex FROM changes WHERE document_id = '${documentId}'`,
        );
        for (const row of encrypted) {
          assert.equal(row.crypto_alg, "AES-256-GCM");
          assert.equal(row.key_version, 1);
          assert.equal(row.nonce_hex.length, 24);
        }
        cookieState = await assertSessionCookieFlags(aliceState.context);
        assert.equal(
          await page.evaluate(() => document.cookie),
          "",
          "HttpOnly cookies are invisible to page script",
        );
        const credentials = await harness.exportCredentials(
          aliceState.authenticator,
        );
        assert.equal(credentials.length, 1);
        credentialId = credentials[0].credentialId;
        const start = await readPlannerState(page, {
          apiOrigin: AUTH_ORIGIN,
          documentId,
          accountHandle: alice.accountHandle,
        });
        assert.ok(start.source, "Alice has a committed account planner");
        assert.ok(start.metadata.mergedCursor > 0);
        const sessions = await harness.d1Query(
          "SELECT COUNT(*) AS count FROM sessions WHERE revoked_at IS NULL",
        );
        assert.equal(Number(sessions[0].count), 1);
        assert.equal(
          (await harness.d1Query("SELECT id FROM documents")).length,
          1,
        );

        const gate = await installApiGate(page);
        gate.offline = true;
        await addOffering(page, offering);
        await waitForPersistence(page);
        await addCustomCourse(page, canary);
        await waitForPersistence(page);
        await waitFor(
          async () =>
            (
              await readOutboxEntries(page, {
                apiOrigin: AUTH_ORIGIN,
                documentId,
                accountHandle: alice.accountHandle,
              })
            ).length > 0,
          "Alice queued an offline encrypted change",
          20_000,
        );
        const queued = await readOutboxEntries(page, {
          apiOrigin: AUTH_ORIGIN,
          documentId,
          accountHandle: alice.accountHandle,
        });
        const duplicateEnvelope = queued[0].envelope;
        assert.equal(duplicateEnvelope.document_id, documentId);
        assert.equal(duplicateEnvelope.crypto_algorithm, "AES-256-GCM");
        assert.equal(duplicateEnvelope.key_version, 1);

        await page.reload();
        await waitForPersistence(page);
        const offline = await readPlannerState(page, {
          apiOrigin: AUTH_ORIGIN,
          documentId,
          accountHandle: alice.accountHandle,
        });
        assert.ok(
          offline.source.enrollments.some(
            (row) => row.offering_id === offering,
          ),
          "the offline offering survived reload",
        );
        assert.ok(
          offline.source.catalogue.some((row) => row.name === canary),
          "the offline custom course survived reload",
        );

        await waitFor(
          async () =>
            (await page.evaluate(
              () => globalThis.tanikunSyncShell.status.text,
            )) === "オフライン",
          "the reloaded device reports the offline state",
          30_000,
        );
        gate.offline = false;
        await page.locator("#sync-retry").click();
        await waitSynced(page);
        await syncNow(page, "同期済み");
        converged = await readPlannerState(page, {
          apiOrigin: AUTH_ORIGIN,
          documentId,
          accountHandle: alice.accountHandle,
        });
        assertConverged(offline, converged, "single Alice device after upload");
        assert.ok(
          converged.source.enrollments.some(
            (row) => row.offering_id === offering,
          ),
        );
        assert.ok(
          converged.source.catalogue.some((row) => row.name === canary),
        );
        assert.equal(
          new Set(converged.heads).size,
          converged.heads.length,
          "merged Automerge heads are unique",
        );
        server = await readD1State(harness);
        const serverDocument = server.documents.find(
          (row) => row.id === documentId,
        );
        assert.equal(server.changes.length, Number(serverDocument.last_seq));
        assert.equal(
          new Set(server.changes.map((row) => row.change_id)).size,
          server.changes.length,
        );
        assert.deepEqual(
          (
            await readSyncState(page, {
              apiOrigin: AUTH_ORIGIN,
              documentId,
              accountHandle: alice.accountHandle,
            })
          ).outbox,
          [],
        );

        // Retry the exact client-generated envelope twice through the real
        // session cookie and CSRF header. Both responses are idempotent and no
        // row is added.
        const beforeDuplicate = await d1Counts(harness);
        const appendDuplicate = () =>
          page.evaluate(
            async ({ documentId: targetDocument, csrfToken, envelope }) => {
              const response = await fetch(
                `/api/v1/sync/documents/${targetDocument}/changes`,
                {
                  method: "POST",
                  credentials: "same-origin",
                  headers: {
                    "Content-Type": "application/json",
                    "X-CSRF-Token": csrfToken,
                  },
                  body: JSON.stringify({ changes: [envelope] }),
                },
              );
              return { status: response.status, json: await response.json() };
            },
            {
              documentId,
              csrfToken: alice.csrfToken,
              envelope: duplicateEnvelope,
            },
          );
        const first = await appendDuplicate();
        const second = await appendDuplicate();
        assert.equal(first.status, 200);
        assert.equal(second.status, 200);
        assert.deepEqual(second.json, first.json);
        assert.equal(first.json.accepted.length, 1);
        assert.deepEqual(await d1Counts(harness), beforeDuplicate);

        await page.reload();
        await waitForPersistence(page);
        await waitSynced(page);
        await syncNow(page, "同期済み");
        assertConverged(
          converged,
          await readPlannerState(page, {
            apiOrigin: AUTH_ORIGIN,
            documentId,
            accountHandle: alice.accountHandle,
          }),
          "Alice device after reload",
        );
        assert.deepEqual(await readD1State(harness), server);

        // A pending first device may observe one 403 key-state read before
        // initialization. The offline session-status probes are the expected
        // console faults while the real API is gated down.
        for (const fault of states[0].faults ?? []) {
          if (
            (fault.url ?? "").endsWith("/key-state") &&
            /403 \(Forbidden\)/u.test(fault.text)
          )
            fault.accepted =
              "the pending first device attempted one key-state read before epoch-1 initialization";
        }
        const offlineFaults = (states[0].faults ?? []).filter(
          (fault) =>
            !fault.accepted &&
            (fault.url ?? "").endsWith("/api/v1/auth/session") &&
            /net::ERR_FAILED/u.test(fault.text),
        );
        acceptBrowserFaults(
          states[0],
          offlineFaults.length === 0
            ? []
            : [
                {
                  kind: "console",
                  text: /net::ERR_FAILED/u,
                  url: "https://localhost:4300/api/v1/auth/session",
                  count: offlineFaults.length,
                  reason:
                    "Alice edited and reloaded while the real API was gated offline",
                },
              ],
        );
      },
    );

    assert.ok(cookieState?.session?.value);
    assert.ok(alice?.accountHandle);
    assert.ok(credentialId);
    await harness.close();
    await assertEvidenceSanitized(harness, [
      cookieState.session.value,
      alice.csrfToken,
      credentialId,
      canary,
      "clientExtensionResults",
      "attestationObject",
      "authenticatorData",
      "signature",
      "userHandle",
      "X-CSRF-Token",
      "Authorization",
    ]);
    await assertHarnessCleaned(harness);
    assert.equal(SESSION_COOKIE.startsWith("__Host-"), true);
  },
);

test(
  "two Alice replicas enroll, converge, and retain duplicate and reload behavior over real session HTTP",
  { timeout: 360_000 },
  async (t) => {
    const harness = new SyncHarness({ mode: "session" });
    t.after(() => harness.close());
    await harness.start();
    const canary = "Session replica planner canary 209";
    let cookieState = null;
    let alice = null;
    let replicaSession = null;
    let credentialId = null;
    let aliceOffline = null;
    let beforeDuplicate = null;
    let server = null;

    await harness.runJourneyGroup(
      "session-enrollment-replica",
      [
        { label: "alice-a", identity: "alice", session: true },
        { label: "alice-b", identity: "alice", session: true },
      ],
      async ([pageA, pageB], _errors, states) => {
        const [aliceA, aliceB] = states;
        await waitForPersistence(pageA);
        await waitForPersistence(pageB);
        await registerAndSync(pageA, "Alice Replica");
        await syncNow(pageA, "同期済み");
        alice = await activeSession(pageA);
        const [{ id: documentId }] = await harness.d1Query(
          "SELECT id FROM documents",
        );
        cookieState = await assertSessionCookieFlags(aliceA.context);
        assert.equal(
          await pageA.evaluate(() => document.cookie),
          "",
          "HttpOnly cookies are invisible to page script",
        );
        const credentials = await harness.exportCredentials(
          aliceA.authenticator,
        );
        assert.equal(credentials.length, 1);
        credentialId = credentials[0].credentialId;
        const aliceStart = await readPlannerState(pageA, {
          apiOrigin: AUTH_ORIGIN,
          documentId,
          accountHandle: alice.accountHandle,
        });
        assert.ok(aliceStart.source, "Alice has a committed account planner");
        assert.ok(aliceStart.metadata.mergedCursor > 0);

        // The second profile signs in with the same discoverable passkey. It is
        // a pending device: without the #209 ceremony it can only report
        // `device_pending` and cannot hold epoch 1.
        await harness.importCredentials(aliceB.authenticator, credentials);
        await signInNewReplica(pageB);
        const replica = await waitForAuthState(pageB, "active");
        assert.equal(replica.accountHandle, alice.accountHandle);
        await waitForSyncText(pageB, "端末の承認待ちです");
        const enrolled = await enrollReplica({
          trustedPage: pageA,
          newPage: pageB,
          documentId,
        });
        assert.equal(enrolled.keyVersion, 1);
        assert.equal(
          (
            await harness.d1Query(
              "SELECT state FROM devices ORDER BY created_at, device_id",
            )
          ).filter((row) => row.state === "active").length,
          2,
        );
        const rows = await harness.d1Query(
          `SELECT crypto_alg, key_version FROM changes WHERE document_id = '${documentId}'`,
        );
        for (const row of rows) {
          assert.equal(row.crypto_alg, "AES-256-GCM");
          assert.equal(row.key_version, 1);
        }

        await resetReplicaToServer(pageB);
        await waitSynced(pageB);
        await syncNow(pageB, "同期済み");
        replicaSession = await activeSession(pageB);
        assertConverged(
          aliceStart,
          await readPlannerState(pageB, {
            apiOrigin: AUTH_ORIGIN,
            documentId,
            accountHandle: alice.accountHandle,
          }),
          "second Alice replica after approval and discoverable sign-in",
        );
        const activeSessions = await harness.d1Query(
          "SELECT COUNT(*) AS count FROM sessions WHERE revoked_at IS NULL",
        );
        assert.equal(Number(activeSessions[0].count), 2);
        assert.equal(
          (await harness.d1Query("SELECT id FROM documents")).length,
          1,
        );
        assert.equal(
          (await harness.d1Query("SELECT COUNT(*) AS count FROM devices")).at(0)
            .count,
          2,
        );

        const gateA = await installApiGate(pageA);
        const gateB = await installApiGate(pageB);
        gateA.offline = true;
        gateB.offline = true;
        await addOffering(pageA, "phy302-s");
        await waitForPersistence(pageA);
        await addCustomCourse(pageB, canary);
        await waitForPersistence(pageB);
        await waitForSyncText(pageA, "オフライン");
        await waitForSyncText(pageB, "オフライン");
        aliceOffline = await readPlannerState(pageA, {
          apiOrigin: AUTH_ORIGIN,
          documentId,
          accountHandle: alice.accountHandle,
        });
        await waitFor(
          async () => {
            const state = await readPlannerState(pageA, {
              apiOrigin: AUTH_ORIGIN,
              documentId,
              accountHandle: alice.accountHandle,
            });
            return state.source.enrollments.some(
              (row) => row.offering_id === "phy302-s",
            );
          },
          "Alice replica A committed its offline offering",
          30_000,
        );
        await waitFor(
          async () => {
            const state = await readPlannerState(pageB, {
              apiOrigin: AUTH_ORIGIN,
              documentId,
              accountHandle: alice.accountHandle,
            });
            return state.source.catalogue.some((row) => row.name === canary);
          },
          "Alice replica B committed its offline custom course",
          30_000,
        );
        const queued = await waitFor(
          async () => {
            const entries = await readOutboxEntries(pageA, {
              apiOrigin: AUTH_ORIGIN,
              documentId,
              accountHandle: alice.accountHandle,
            });
            return entries.length > 0 ? entries : null;
          },
          "Alice replica A queued its offline change",
          10_000,
        );
        const duplicateEnvelope = queued[0].envelope;
        assert.equal(duplicateEnvelope.document_id, documentId);

        await pageA.reload();
        await waitForPersistence(pageA);
        await waitForSyncText(pageA, "オフライン");
        await pageB.reload();
        await waitForPersistence(pageB);
        await waitForSyncText(pageB, "オフライン");
        await waitFor(
          async () => {
            const state = await readPlannerState(pageA, {
              apiOrigin: AUTH_ORIGIN,
              documentId,
              accountHandle: alice.accountHandle,
            });
            return state.source.enrollments.some(
              (row) => row.offering_id === "phy302-s",
            );
          },
          "Alice replica A offline offering survived reload",
          30_000,
        );
        await waitFor(
          async () => {
            const state = await readPlannerState(pageB, {
              apiOrigin: AUTH_ORIGIN,
              documentId,
              accountHandle: alice.accountHandle,
            });
            return state.source.catalogue.some((row) => row.name === canary);
          },
          "Alice replica B offline custom course survived reload",
          30_000,
        );

        gateA.offline = false;
        gateB.offline = false;
        await pageA.locator("#sync-retry").click();
        await waitSynced(pageA);
        await pageB.locator("#sync-retry").click();
        await waitSynced(pageB);
        await syncNow(pageA, "同期済み");
        await syncNow(pageB, "同期済み");

        const convergedA = await readPlannerState(pageA, {
          apiOrigin: AUTH_ORIGIN,
          documentId,
          accountHandle: alice.accountHandle,
        });
        const convergedB = await readPlannerState(pageB, {
          apiOrigin: AUTH_ORIGIN,
          documentId,
          accountHandle: alice.accountHandle,
        });
        assertConverged(
          convergedA,
          convergedB,
          "two Alice replicas after exchange",
        );
        assert.ok(
          convergedA.source.enrollments.some(
            (row) => row.offering_id === "phy302-s",
          ),
        );
        assert.ok(
          convergedA.source.catalogue.some((row) => row.name === canary),
        );
        assert.equal(
          new Set(convergedA.heads).size,
          convergedA.heads.length,
          "merged Automerge heads are unique",
        );
        server = await readD1State(harness);
        const documentRow = server.documents.find(
          (row) => row.id === documentId,
        );
        assert.equal(server.changes.length, Number(documentRow.last_seq));
        assert.equal(
          new Set(server.changes.map((row) => row.change_id)).size,
          server.changes.length,
        );
        for (const page of [pageA, pageB]) {
          assert.deepEqual(
            (
              await readSyncState(page, {
                apiOrigin: AUTH_ORIGIN,
                documentId,
                accountHandle: alice.accountHandle,
              })
            ).outbox,
            [],
          );
        }

        beforeDuplicate = await d1Counts(harness);
        const appendDuplicate = () =>
          pageB.evaluate(
            async ({ documentId: targetDocument, csrfToken, envelope }) => {
              const response = await fetch(
                `/api/v1/sync/documents/${targetDocument}/changes`,
                {
                  method: "POST",
                  credentials: "same-origin",
                  headers: {
                    "Content-Type": "application/json",
                    "X-CSRF-Token": csrfToken,
                  },
                  body: JSON.stringify({ changes: [envelope] }),
                },
              );
              return { status: response.status, json: await response.json() };
            },
            {
              documentId,
              csrfToken: replicaSession.csrfToken,
              envelope: duplicateEnvelope,
            },
          );
        const first = await appendDuplicate();
        const second = await appendDuplicate();
        assert.equal(first.status, 200);
        assert.equal(second.status, 200);
        assert.deepEqual(second.json, first.json);
        assert.equal(first.json.accepted.length, 1);
        assert.deepEqual(await d1Counts(harness), beforeDuplicate);

        await pageA.reload();
        await waitForPersistence(pageA);
        await waitSynced(pageA);
        await pageB.reload();
        await waitForPersistence(pageB);
        await waitSynced(pageB);
        await syncNow(pageA, "同期済み");
        await syncNow(pageB, "同期済み");
        assertConverged(
          convergedA,
          await readPlannerState(pageA, {
            apiOrigin: AUTH_ORIGIN,
            documentId,
            accountHandle: alice.accountHandle,
          }),
          "Alice replica A after reload",
        );
        assertConverged(
          convergedA,
          await readPlannerState(pageB, {
            apiOrigin: AUTH_ORIGIN,
            documentId,
            accountHandle: alice.accountHandle,
          }),
          "Alice replica B after reload",
        );
        assert.deepEqual(await readD1State(harness), server);
        const lastSeq = Number(documentRow.last_seq);
        const [cursorA, cursorB] = await Promise.all([
          readPlannerState(pageA, {
            apiOrigin: AUTH_ORIGIN,
            documentId,
            accountHandle: alice.accountHandle,
          }),
          readPlannerState(pageB, {
            apiOrigin: AUTH_ORIGIN,
            documentId,
            accountHandle: alice.accountHandle,
          }),
        ]);
        assert.equal(cursorA.metadata.mergedCursor, lastSeq);
        assert.equal(cursorB.metadata.mergedCursor, lastSeq);
        assert.ok(
          aliceOffline.source.enrollments.some(
            (row) => row.offering_id === "phy302-s",
          ),
        );

        acceptBrowserFaults(states[0], [
          {
            kind: "console",
            text: /Failed to load resource: net::ERR_FAILED/u,
            count: 3,
            reason:
              "Alice replica A edited and reloaded while the real API was gated offline",
          },
        ]);
        acceptBrowserFaults(states[1], [
          {
            kind: "console",
            text: /Failed to load resource: net::ERR_FAILED/u,
            count: 3,
            reason:
              "Alice replica B edited and reloaded while the real API was gated offline",
          },
        ]);
      },
    );

    assert.ok(cookieState?.session?.value);
    assert.ok(alice?.accountHandle);
    assert.ok(credentialId);
    await harness.close();
    await assertEvidenceSanitized(harness, [
      cookieState.session.value,
      alice.csrfToken,
      credentialId,
      canary,
      "clientExtensionResults",
      "attestationObject",
      "authenticatorData",
      "signature",
      "userHandle",
      "X-CSRF-Token",
      "Authorization",
      "tanikun-e2ee",
    ]);
    await assertHarnessCleaned(harness);
    assert.equal(SESSION_COOKIE.startsWith("__Host-"), true);
  },
);

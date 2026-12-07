/*
 * Phase 6 approved-device enrollment browser proof (#209).
 *
 * This test drives `apps/web/public/e2ee-enrollment.js` in Chromium with real
 * Web Crypto and IndexedDB. A fake in-page pairing/key-material Worker models
 * the HTTP request and response shapes, while every SAS value, membership,
 * confirmation, transition, grant MAC, wrap, and proof-of-key digest is real.
 * The Worker never sees a DEK, an ECDH secret, a wrap key, the SAS, or the code.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";

const playwrightCore = process.env.PLAYWRIGHT_CORE;
assert.ok(
  playwrightCore,
  "run this test in `nix develop` so PLAYWRIGHT_CORE is set",
);
const { chromium } = await import(
  pathToFileURL(join(playwrightCore, "index.mjs")).href
);

const repositoryRoot = resolve(import.meta.dirname, "../..");
const DOCUMENT_ID = "11111111-1111-4111-8111-111111111111";
const E2EE_ENROLLMENT = resolve(
  repositoryRoot,
  "apps/web/public/e2ee-enrollment.js",
);
const E2EE = resolve(repositoryRoot, "apps/web/public/e2ee-sync.js");
const DEVICE_KEYS = resolve(repositoryRoot, "apps/web/public/device-keys.js");
const CONTRACT = resolve(repositoryRoot, "packages/sync-contract/contract.mjs");
const E2EE_CONTRACT = resolve(
  repositoryRoot,
  "packages/sync-contract/e2ee.mjs",
);
const AUTOMERGE_DIST = resolve(
  process.env.TANIKUN_WEB_DIST ?? resolve(repositoryRoot, "apps/web/dist"),
  "automerge.js",
);
const AUTOMERGE = existsSync(AUTOMERGE_DIST)
  ? AUTOMERGE_DIST
  : resolve(repositoryRoot, "apps/web/public/automerge.js");

const PAGE = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><title>e2ee enrollment</title></head>
  <body>
    <script type="module">
      import {
        createEnrollmentCoordinator,
        createPairingHttpTransport,
      } from "/e2ee-enrollment.js";
      import {
        createE2eeStore,
        createEpochRecords,
        encryptSessionChange,
        sealConfirmation,
        sealedPrefixDigest,
        unwrapEpochDek,
      } from "/e2ee-sync.js";
      import {
        decodeBase64Url,
        encodeBase64Url,
        encodeDeviceIdPreimage,
        encodeEpochConfirmation,
        encodeEpochTransition,
        encodeMembershipRecord,
        encodeRoster,
        sasHkdfInfo,
        encodeSasTranscript,
        encodeSasTranscriptBinding,
        encodeSuccessorKeyCommitment,
        encodeWrapAad,
        wrapHkdfInfo,
      } from "/sync-contract-e2ee.mjs";

      const encoder = new TextEncoder();
      const DOC = ${JSON.stringify(DOCUMENT_ID)};
      const HANDLE = "A".repeat(43);
      const ORIGIN = location.origin;
      const b64 = (bytes) => encodeBase64Url(bytes);
      const text = (value) => encoder.encode(value);
      const random = (length) => crypto.getRandomValues(new Uint8Array(length));
      const sha256 = async (value) =>
        new Uint8Array(await crypto.subtle.digest("SHA-256", value));
      const sha256b64 = async (value) => b64(await sha256(value));
      const hex = (bytes) =>
        [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
      const uuid = () => crypto.randomUUID();
      const pairId = () => b64(random(16));
      const json = (value, status = 200) =>
        new Response(JSON.stringify(value), {
          status,
          headers: { "Content-Type": "application/json" },
        });
      const error = (code, status) =>
        json({ error: { code } }, status);

      async function makeDevice() {
        const pair = await crypto.subtle.generateKey(
          { name: "ECDH", namedCurve: "P-256" },
          false,
          ["deriveBits"],
        );
        const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
        const publicKey = { crv: "P-256", x: jwk.x, y: jwk.y };
        const deviceId = await sha256b64(
          encodeDeviceIdPreimage({ public_key: publicKey }),
        );
        return { deviceId, publicKey, devicePrivateKey: pair.privateKey };
      }

      function scopeFor(profileId) {
        return {
          accountHandle: HANDLE,
          apiOrigin: ORIGIN,
          documentId: DOC,
          profileId,
        };
      }

      class FakeWorker {
        constructor({ documentId = DOC } = {}) {
          this.documentId = documentId;
          this.devices = new Map();
          this.credentials = new Map();
          this.pairings = new Map();
          this.snapshots = new Map();
          this.requests = [];
          this.resets = new Map();
          this.keyState = null;
          this.epochs = [];
          this.memberships = [];
          this.confirmations = [];
          this.transitions = [];
          this.changes = [];
          this.ownWraps = new Map();
          this.failActivationOnce = false;
          this.wrapOverride = null;
          this.activationCalls = 0;
          this.reserveCalls = 0;
        }

        addDevice(device, { state = "active", credential = b64(random(32)) } = {}) {
          this.devices.set(device.deviceId, {
            ...device,
            state,
            credential,
          });
          this.credentials.set(credential, device.deviceId);
          return credential;
        }

        deviceFor(request) {
          const credential =
            request.headers?.["X-Tanikun-Device"] ??
            request.headers?.get?.("X-Tanikun-Device");
          const deviceId = this.credentials.get(credential);
          return deviceId ? this.devices.get(deviceId) : null;
        }

        pairingWire(pairing) {
          return {
            pairing_id: pairing.pairing_id,
            document_id: pairing.document_id,
            new_device_id: pairing.new_device_id,
            trusted_device_id: pairing.trusted_device_id,
            state: pairing.state,
            round: pairing.round,
            attempts: pairing.attempts,
            new_commitment: pairing.new_commitment,
            trusted_commitment: pairing.trusted_commitment,
            new_nonce: pairing.new_nonce,
            trusted_nonce: pairing.trusted_nonce,
            new_reveal_mac: pairing.new_reveal_mac,
            trusted_reveal_mac: pairing.trusted_reveal_mac,
            cancel_reason: pairing.cancel_reason ?? null,
            terminal_reject_id: pairing.terminal_reject_id ?? null,
            created_at: pairing.created_at,
            updated_at: pairing.updated_at,
            expires_at: pairing.expires_at,
          };
        }

        enrollmentWrap(manifest, entry) {
          return {
            document_id: this.documentId,
            key_version: entry.key_version,
            device_id: manifest.new_device_id,
            wrap_algorithm: "AES-256-GCM",
            suite: "P-256/HKDF-SHA-256/AES-256-GCM",
            context: "enrollment",
            sender_device_id: manifest.trusted_device_id,
            sender_public_key: manifest.trusted_public_key,
            recipient_device_id: manifest.new_device_id,
            recipient_public_key: manifest.new_public_key,
            ephemeral_public_key: entry.ephemeral_public_key,
            hkdf_salt: entry.hkdf_salt,
            nonce: entry.nonce,
            wrapped_key: entry.wrapped_key,
            pairing_id: manifest.pairing_id,
            sas_transcript_binding: manifest.sas_transcript_binding,
          };
        }

        keyMaterialBody(pairing, after, limit) {
          const snapshot = this.snapshots.get(pairing.pairing_id);
          if (!snapshot) return null;
          const manifest = snapshot.manifest;
          const baseVersion = manifest.base_key_version;
          const closed = this.epochs
            .filter(
              (epoch) =>
                epoch.key_version < baseVersion && epoch.key_version > after,
            )
            .slice(0, limit);
          const versions = new Set(closed.map((epoch) => epoch.key_version));
          return {
            pairing: this.pairingWire(pairing),
            grant: snapshot,
            base: {
              key_version: baseVersion,
              rotation_id: manifest.base_rotation_id,
              roster_hash: snapshot.base_roster_hash,
              proposed_roster_hash: manifest.proposed_roster_hash,
            },
            wraps: manifest.wraps.map((entry) => {
              const wrap = this.enrollmentWrap(manifest, entry);
              if (this.wrapOverride?.key_version === entry.key_version)
                wrap.wrapped_key = this.wrapOverride.wrapped_key;
              return wrap;
            }),
            epochs: closed,
            memberships: this.memberships.filter((record) =>
              versions.has(record.key_version),
            ),
            confirmations: this.confirmations.filter((record) =>
              versions.has(record.key_version),
            ),
            transitions: this.transitions.filter((record) =>
              versions.has(record.to_key_version),
            ),
            page: {
              after,
              next_after: closed.length ? closed.at(-1).key_version : after,
              has_more:
                this.epochs.some(
                  (epoch) =>
                    epoch.key_version < baseVersion &&
                    epoch.key_version > (closed.at(-1)?.key_version ?? after),
                ) && closed.length === limit,
            },
          };
        }

        async fetch(url, init = {}) {
          const parsed = new URL(url);
          const method = init.method ?? "GET";
          const headers = init.headers ?? {};
          let body = null;
          if (init.body !== undefined) body = JSON.parse(init.body);
          this.requests.push({
            method,
            path: parsed.pathname + parsed.search,
            headers,
            body,
          });
          const match =
            /^\\/api\\/v1\\/sync\\/documents\\/([^/]+)\\/pairings(?:\\/([^/]+))?(?:\\/([^/]+))?$/u.exec(
              parsed.pathname,
            );
          if (!match) return error("not_found", 404);
          if (match[1] !== this.documentId) return error("not_found", 404);
          const device = this.deviceFor(init);
          if (!device) return error("device_session_invalid", 403);
          const pairingId = match[2] ?? null;
          const action = match[3] ?? null;
          const pairing = pairingId ? this.pairings.get(pairingId) : null;
          const round = body?.expected_round;

          if (method === "POST" && pairingId === null) {
            this.reserveCalls += 1;
            if (device.state !== "pending") return error("device_pending", 409);
            const live = [...this.pairings.values()].find(
              (row) =>
                row.document_id === DOC &&
                row.new_device_id === device.deviceId &&
                ["reserved", "new_committed", "trusted_committed", "revealed", "approved"].includes(
                  row.state,
                ),
            );
            if (live) return error("pairing_replayed", 409);
            const row = {
              pairing_id: pairId(),
              document_id: DOC,
              new_device_id: device.deviceId,
              trusted_device_id: null,
              state: "reserved",
              round: 1,
              attempts: 0,
              new_commitment: null,
              trusted_commitment: null,
              new_nonce: null,
              trusted_nonce: null,
              new_reveal_mac: null,
              trusted_reveal_mac: null,
              created_at: Date.now(),
              updated_at: Date.now(),
              expires_at: Date.now() + 600_000,
            };
            this.pairings.set(row.pairing_id, row);
            return json({ pairing: this.pairingWire(row) });
          }
          if (!pairing) return error("not_found", 404);
          if (pairing.expires_at <= Date.now()) return error("pairing_expired", 409);
          if (round !== undefined && round !== pairing.round)
            return error("pairing_round_stale", 409);

          if (method === "GET" && action === null) {
            const newDevice = this.devices.get(pairing.new_device_id);
            const trustedDevice = pairing.trusted_device_id
              ? this.devices.get(pairing.trusted_device_id)
              : null;
            return json({
              pairing: this.pairingWire(pairing),
              last_reset: this.resets.get(pairing.pairing_id) ?? null,
              new_device: {
                device_id: pairing.new_device_id,
                state: newDevice?.state ?? "pending",
                public_key: newDevice?.publicKey,
              },
              trusted_device: trustedDevice
                ? {
                    device_id: trustedDevice.deviceId,
                    state: trustedDevice.state,
                    public_key: trustedDevice.publicKey,
                  }
                : null,
            });
          }
          if (method === "POST" && action === "commit") {
            if (device.deviceId === pairing.new_device_id) {
              if (pairing.state === "new_committed") {
                if (pairing.new_commitment === body.commitment)
                  return json({ status: "committed", pairing: this.pairingWire(pairing) });
                return error("pairing_replayed", 409);
              }
              if (pairing.state !== "reserved") return error("malformed_request", 400);
              pairing.new_commitment = body.commitment;
              pairing.state = "new_committed";
            } else {
              if (pairing.state === "trusted_committed") {
                if (pairing.trusted_commitment === body.commitment)
                  return json({ status: "committed", pairing: this.pairingWire(pairing) });
                return error("pairing_replayed", 409);
              }
              if (pairing.state !== "new_committed")
                return error("malformed_request", 400);
              pairing.trusted_device_id = device.deviceId;
              pairing.trusted_commitment = body.commitment;
              pairing.state = "trusted_committed";
            }
            return json({ status: "committed", pairing: this.pairingWire(pairing) });
          }
          if (method === "POST" && action === "reveal") {
            if (pairing.state !== "trusted_committed" && pairing.state !== "revealed")
              return error("malformed_request", 400);
            if (device.deviceId === pairing.new_device_id) {
              pairing.new_nonce = body.nonce;
              pairing.new_reveal_mac = body.reveal_mac;
            } else {
              pairing.trusted_nonce = body.nonce;
              pairing.trusted_reveal_mac = body.reveal_mac;
            }
            if (
              pairing.new_nonce &&
              pairing.new_reveal_mac &&
              pairing.trusted_nonce &&
              pairing.trusted_reveal_mac
            )
              pairing.state = "revealed";
            return json({ status: "revealed", pairing: this.pairingWire(pairing) });
          }
          if (method === "POST" && action === "reject") {
            if (device.deviceId !== pairing.trusted_device_id)
              return error("not_found", 404);
            if (pairing.round === 3) {
              pairing.state = "failed_attempts";
              pairing.terminal_reject_id = body.reject_id;
              return error("attempts_exceeded", 409);
            }
            const from = pairing.round;
            pairing.round += 1;
            pairing.attempts += 1;
            pairing.state = "reserved";
            pairing.new_commitment = null;
            pairing.trusted_commitment = null;
            pairing.new_nonce = null;
            pairing.trusted_nonce = null;
            pairing.new_reveal_mac = null;
            pairing.trusted_reveal_mac = null;
            const reset = {
              from_round: from,
              to_round: pairing.round,
              reject_id: body.reject_id,
              created_at: Date.now(),
            };
            this.resets.set(pairing.pairing_id, reset);
            return json({
              status: "reset",
              pairing: this.pairingWire(pairing),
              reset,
            });
          }
          if (method === "POST" && action === "approve") {
            if (device.deviceId !== pairing.trusted_device_id)
              return error("not_found", 404);
            if (pairing.state === "approved") {
              const existing = this.snapshots.get(pairing.pairing_id);
              if (existing?.mac === body.grant.mac)
                return json({
                  status: "read_back",
                  pairing: this.pairingWire(pairing),
                  grant: existing,
                  key_state: this.keyState,
                });
              return error("key_state_conflict", 409);
            }
            if (pairing.state !== "revealed")
              return error("malformed_request", 400);
            const snapshot = {
              grant_id: body.grant_id,
              manifest: body.grant.manifest,
              mac: body.grant.mac,
              sas_transcript_binding:
                body.grant.manifest.sas_transcript_binding,
              base_roster_hash: body.grant.manifest.base_roster_hash,
            };
            this.snapshots.set(pairing.pairing_id, snapshot);
            pairing.state = "approved";
            return json({
              status: "approved",
              pairing: this.pairingWire(pairing),
              grant: snapshot,
              key_state: this.keyState,
            });
          }
          if (method === "POST" && action === "activate") {
            this.activationCalls += 1;
            if (device.deviceId !== pairing.new_device_id)
              return error("not_found", 404);
            if (pairing.state === "activated") {
              return json({
                status: "read_back",
                pairing: this.pairingWire(pairing),
                device: {
                  device_id: device.deviceId,
                  state: "active",
                  activated_at: Date.now(),
                },
                key_state: this.keyState,
              });
            }
            if (pairing.state !== "approved")
              return error("device_pending", 409);
            pairing.state = "activated";
            device.state = "active";
            if (this.failActivationOnce) {
              this.failActivationOnce = false;
          this.wrapOverride = null;
              throw new TypeError("network");
            }
            return json({
              status: "activated",
              pairing: this.pairingWire(pairing),
              device: {
                device_id: device.deviceId,
                state: "active",
                activated_at: Date.now(),
              },
              key_state: this.keyState,
            });
          }
          if (method === "POST" && action === "cancel") {
            pairing.state =
              body.reason === "user_cancel" ? "canceled" : "failed";
            pairing.cancel_reason = body.reason;
            return json({ status: pairing.state, pairing: this.pairingWire(pairing) });
          }
          if (method === "GET" && action?.startsWith("key-material")) {
            const query = parsed.searchParams;
            const after = Number(query.get("after") ?? 0);
            const limit = Number(query.get("limit") ?? 16);
            const material = this.keyMaterialBody(pairing, after, limit);
            if (!material) return error("not_found", 404);
            return json(material);
          }
          return error("not_found", 404);
        }
      }

      function fakeKeyState(worker, device) {
        return {
          async get() {
            return {
              key_state: worker.keyState,
              cursor: 3,
              caller: { device_id: device.deviceId, state: device.state },
              epochs: worker.epochs,
              wraps: worker.ownWraps.get(device.deviceId) ?? [],
              memberships: worker.memberships,
              confirmations: worker.confirmations,
              transitions: worker.transitions,
            };
          },
        };
      }

      function fakeSync(worker) {
        return {
          async pull(_documentId, { after = 0, limit = 100 } = {}) {
            const rows = worker.changes.filter(
              (change) => change.server_sequence > after,
            );
            const page = rows.slice(0, limit);
            const next = page.length
              ? page.at(-1).server_sequence
              : after;
            return {
              kind: "pulled",
              cursor: after,
              next_cursor: next,
              changes: page,
              has_more: rows.length > page.length,
            };
          },
        };
      }

      async function buildSingleEpochState(trusted, worker) {
        const epoch = await createEpochRecords(crypto, {
          documentId: DOC,
          keyVersion: 1,
          device: trusted,
        });
        const prefixIds = [
          hex(await sha256(text("prefix one"))),
          hex(await sha256(text("prefix two"))),
        ];
        const digest = await sealedPrefixDigest(crypto, {
          documentId: DOC,
          cutoff: 2,
          changeIds: prefixIds,
        });
        const confirmation = await sealConfirmation(crypto, {
          confirmationKey: epoch.confirmationKey,
          record: {
            ...epoch.confirmation,
            plaintext_cutoff_seq: 2,
            plaintext_prefix_digest: digest,
          },
        });
        worker.keyState = {
          document_id: DOC,
          active_key_version: 1,
          roster_hash: epoch.rosterHash,
          plaintext_cutoff_seq: 2,
          plaintext_prefix_digest: digest,
          write_paused: false,
          pending_cutover: false,
          rotation_id: "",
          updated_at: 1,
        };
        worker.epochs = [
          {
            document_id: DOC,
            key_version: 1,
            created_at: 1,
            closed_at: null,
            change_count: 1,
            roster_hash: epoch.rosterHash,
            share_count: 2,
          },
        ];
        worker.memberships = [epoch.membership];
        worker.confirmations = [confirmation];
        worker.transitions = [];
        worker.changes = [
          {
            document_id: DOC,
            change_id: prefixIds[0],
            server_sequence: 1,
            crypto_algorithm: "none",
            key_version: 0,
            payload: "",
            nonce: null,
          },
          {
            document_id: DOC,
            change_id: prefixIds[1],
            server_sequence: 2,
            crypto_algorithm: "none",
            key_version: 0,
            payload: "",
            nonce: null,
          },
        ];
        const plaintext = text("retained epoch one change");
        const changeId = hex(await sha256(plaintext));
        const encrypted = await encryptSessionChange(crypto, {
          documentHandle: epoch.documentHandle,
          keyVersion: 1,
          documentId: DOC,
          changeId,
          plaintext,
        });
        worker.changes.push({ ...encrypted, server_sequence: 3 });
        worker.ownWraps.set(trusted.deviceId, [epoch.wrap]);
        return { epoch, confirmation, prefixIds, digest, changeId, encrypted };
      }

      async function rotateToSecondEpoch(trusted, worker, one) {
        const second = await createEpochRecords(crypto, {
          documentId: DOC,
          keyVersion: 2,
          device: trusted,
        });
        const recovered = await unwrapEpochDek(crypto, {
          documentId: DOC,
          keyVersion: 2,
          devicePrivateKey: trusted.devicePrivateKey,
          wrap: second.wrap,
        });
        const rotationMembership = {
          ...second.membership,
          role: "rotation",
          approver_device_id: trusted.deviceId,
        };
        const membershipMac = await crypto.subtle.sign(
          "HMAC",
          second.membershipKey,
          encodeMembershipRecord({
            document_id: DOC,
            key_version: 2,
            device_id: trusted.deviceId,
            public_key: trusted.publicKey,
            role: "rotation",
            approver_device_id: trusted.deviceId,
            pairing_id: "",
          }),
        );
        rotationMembership.mac = b64(new Uint8Array(membershipMac));
        const rosterHash = await sha256b64(
          encodeRoster({
            document_id: DOC,
            key_version: 2,
            members: [
              {
                device_id: trusted.deviceId,
                public_key: trusted.publicKey,
                mac: rotationMembership.mac,
              },
            ],
          }),
        );
        const confirmationPreimage = {
          document_id: DOC,
          key_version: 2,
          device_id: trusted.deviceId,
          public_key: trusted.publicKey,
          context: "rotation",
          roster_hash: rosterHash,
          plaintext_cutoff_seq: 2,
          plaintext_prefix_digest: one.digest,
        };
        const confirmationMac = await crypto.subtle.sign(
          "HMAC",
          second.confirmationKey,
          encodeEpochConfirmation(confirmationPreimage),
        );
        const rotationConfirmation = {
          ...confirmationPreimage,
          mac: b64(new Uint8Array(confirmationMac)),
        };
        const rotationId = b64(random(16));
        const successorCommitment = await crypto.subtle.sign(
          "HMAC",
          one.epoch.membershipKey,
          encodeSuccessorKeyCommitment({
            document_id: DOC,
            key_version: 2,
            dek: b64(recovered.dekBytes),
          }),
        );
        const transitionPreimage = {
          document_id: DOC,
          from_key_version: 1,
          to_key_version: 2,
          rotation_id: rotationId,
          roster_hash_from: one.epoch.rosterHash,
          roster_hash_to: rosterHash,
          successor_key_commitment: b64(new Uint8Array(successorCommitment)),
        };
        const canonical = encodeEpochTransition(transitionPreimage);
        const macFrom = await crypto.subtle.sign(
          "HMAC",
          one.epoch.membershipKey,
          canonical,
        );
        const macTo = await crypto.subtle.sign(
          "HMAC",
          second.membershipKey,
          canonical,
        );
        const transition = {
          ...transitionPreimage,
          mac_from: b64(new Uint8Array(macFrom)),
          mac_to: b64(new Uint8Array(macTo)),
        };
        worker.keyState = {
          ...worker.keyState,
          active_key_version: 2,
          rotation_id: rotationId,
          roster_hash: rosterHash,
          updated_at: 2,
        };
        worker.epochs[0].closed_at = 2;
        worker.epochs.push({
          document_id: DOC,
          key_version: 2,
          created_at: 2,
          closed_at: null,
          change_count: 0,
          roster_hash: rosterHash,
          share_count: 2,
        });
        worker.memberships.push(rotationMembership);
        worker.confirmations.push(rotationConfirmation);
        worker.transitions.push(transition);
        worker.ownWraps.set(trusted.deviceId, [one.epoch.wrap, second.wrap]);
        recovered.dekBytes.fill(0);
        return { second, rotationMembership, rotationConfirmation, transition };
      }

      async function makeHarness({
        rotated = false,
        storeNew = true,
      } = {}) {
        const worker = new FakeWorker();
        const trusted = await makeDevice();
        const newDevice = await makeDevice();
        const trustedCredential = worker.addDevice(trusted, { state: "active" });
        const newCredential = worker.addDevice(newDevice, { state: "pending" });
        const trustedScope = scopeFor("trusted");
        const newScope = scopeFor("new");
        const trustedStore = createE2eeStore({ indexedDB, crypto });
        const newStore = createE2eeStore({ indexedDB, crypto });
        await trustedStore.clearAll(trustedScope);
        await newStore.clearAll(newScope);
        const one = await buildSingleEpochState(trusted, worker);
        await trustedStore.persistEpoch(
          trustedScope,
          {
            keyVersion: 1,
            documentHandle: one.epoch.documentHandle,
            membershipKey: one.epoch.membershipKey,
            confirmationKey: one.epoch.confirmationKey,
            rosterHash: one.epoch.rosterHash,
            cutoff: 2,
            digest: one.digest,
          },
          { createClaim: true },
        );
        await trustedStore.writeWrap(trustedScope, 1, one.epoch.wrap);
        if (rotated) {
          const two = await rotateToSecondEpoch(trusted, worker, one);
          await trustedStore.writeWrap(trustedScope, 2, two.second.wrap);
        }
        const trustedTransport = createPairingHttpTransport({
          fetch: (url, init) => worker.fetch(url, init),
          baseUrl: ORIGIN,
          getCsrfToken: () => "csrf",
          getDeviceCredential: () => trustedCredential,
        });
        const newTransport = createPairingHttpTransport({
          fetch: (url, init) => worker.fetch(url, init),
          baseUrl: ORIGIN,
          getCsrfToken: () => "csrf",
          getDeviceCredential: () => newCredential,
        });
        const trustedCoordinator = createEnrollmentCoordinator({
          scope: trustedScope,
          deviceStore: {
            readDeviceKeyMaterial: async () => ({
              deviceId: trusted.deviceId,
              publicKey: trusted.publicKey,
              devicePrivateKey: trusted.devicePrivateKey,
            }),
          },
          transport: trustedTransport,
          keyState: fakeKeyState(worker, trusted),
          store: trustedStore,
        });
        const newCoordinator = createEnrollmentCoordinator({
          scope: newScope,
          deviceStore: {
            readDeviceKeyMaterial: async () => ({
              deviceId: newDevice.deviceId,
              publicKey: newDevice.publicKey,
              devicePrivateKey: newDevice.devicePrivateKey,
            }),
          },
          transport: newTransport,
          syncTransport: fakeSync(worker),
          store: storeNew ? newStore : undefined,
          ...(storeNew ? {} : { indexedDB }),
        });
        return {
          worker,
          trusted,
          newDevice,
          trustedCredential,
          newCredential,
          trustedScope,
          newScope,
          trustedStore,
          newStore,
          trustedCoordinator,
          newCoordinator,
          one,
        };
      }

      async function runCeremonyOn(harness, pairingId) {
        await harness.trustedCoordinator.joinAsTrustedDevice(pairingId);
        await harness.newCoordinator.readSas(pairingId);
        await harness.trustedCoordinator.readSas(pairingId);
        return {
          newSas: await harness.newCoordinator.readSas(pairingId),
          trustedSas: await harness.trustedCoordinator.readSas(pairingId),
        };
      }

      async function runCeremony(harness, { rounds = 1 } = {}) {
        const reserved = await harness.newCoordinator.reserveAsNewDevice();
        const pairingId = reserved.pairingId;
        let round = reserved.round;
        await harness.trustedCoordinator.joinAsTrustedDevice(pairingId);
        let newSas = await harness.newCoordinator.readSas(pairingId);
        let trustedSas = await harness.trustedCoordinator.readSas(pairingId);
        newSas = await harness.newCoordinator.readSas(pairingId);
        trustedSas = await harness.trustedCoordinator.readSas(pairingId);
        return { pairingId, round, newSas, trustedSas };
      }

      async function derivedSecretsForTest(harness, pairingId) {
        const pairing = harness.worker.pairings.get(pairingId);
        const wrap = harness.worker.snapshots.get(pairingId).manifest.wraps[0];
        const recovered = await unwrapEpochDek(crypto, {
          documentId: DOC,
          keyVersion: 1,
          devicePrivateKey: harness.trusted.devicePrivateKey,
          wrap: harness.one.epoch.wrap,
        });
        const peer = await crypto.subtle.importKey(
          "jwk",
          {
            kty: "EC",
            crv: harness.newDevice.publicKey.crv,
            x: harness.newDevice.publicKey.x,
            y: harness.newDevice.publicKey.y,
          },
          { name: "ECDH", namedCurve: "P-256" },
          false,
          [],
        );
        const shared = new Uint8Array(
          await crypto.subtle.deriveBits(
            { name: "ECDH", public: peer },
            harness.trusted.devicePrivateKey,
            256,
          ),
        );
        const hkdf = await crypto.subtle.importKey("raw", shared, "HKDF", false, [
          "deriveBits",
        ]);
        const derive = async (info) =>
          new Uint8Array(
            await crypto.subtle.deriveBits(
              { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info },
              hkdf,
              256,
            ),
          );
        const sas = await derive(
          sasHkdfInfo({ document_id: DOC, pairing_id: pairingId }),
        );
        const ephemeral = await crypto.subtle.importKey(
          "jwk",
          {
            kty: "EC",
            crv: wrap.ephemeral_public_key.crv,
            x: wrap.ephemeral_public_key.x,
            y: wrap.ephemeral_public_key.y,
          },
          { name: "ECDH", namedCurve: "P-256" },
          false,
          [],
        );
        const wrapShared = new Uint8Array(
          await crypto.subtle.deriveBits(
            { name: "ECDH", public: ephemeral },
            harness.newDevice.devicePrivateKey,
            256,
          ),
        );
        const wrapHkdf = await crypto.subtle.importKey(
          "raw",
          wrapShared,
          "HKDF",
          false,
          ["deriveBits"],
        );
        const wrapKey = new Uint8Array(
          await crypto.subtle.deriveBits(
            {
              name: "HKDF",
              hash: "SHA-256",
              salt: decodeBase64Url(wrap.hkdf_salt, 32, "salt"),
              info: wrapHkdfInfo({ document_id: DOC, key_version: 1 }),
            },
            wrapHkdf,
            256,
          ),
        );
        const transcript = {
          document_id: DOC,
          pairing_id: pairingId,
          new_device_id: pairing.new_device_id,
          new_public_key: harness.newDevice.publicKey,
          trusted_device_id: pairing.trusted_device_id,
          trusted_public_key: harness.trusted.publicKey,
          new_nonce: pairing.new_nonce,
          trusted_nonce: pairing.trusted_nonce,
        };
        return {
          dek: b64(recovered.dekBytes),
          shared: b64(shared),
          sas: b64(sas),
          wrapKey: b64(wrapKey),
          wrapAad: b64(
            encodeWrapAad({
              document_id: DOC,
              key_version: 1,
              context: "enrollment",
              sender_device_id: pairing.trusted_device_id,
              sender_public_key: harness.trusted.publicKey,
              recipient_device_id: pairing.new_device_id,
              recipient_public_key: harness.newDevice.publicKey,
              ephemeral_public_key: wrap.ephemeral_public_key,
              pairing_id: pairingId,
              sas_transcript_binding:
                harness.worker.snapshots.get(pairingId).sas_transcript_binding,
            }),
          ),
          transcript: b64(encodeSasTranscript(transcript)),
          binding: b64(encodeSasTranscriptBinding(transcript)),
        };
      }

      globalThis.enrollmentTest = {
        makeHarness,
        runCeremony,
        runCeremonyOn,
        derivedSecretsForTest,
        createEnrollmentCoordinator,
        createPairingHttpTransport,
        createE2eeStore,
        encodeSasTranscript,
        encodeSasTranscriptBinding,
        encodeWrapAad,
        encodeBase64Url,
        b64,
        text,
        sha256,
        hex,
        random,
        decodeBase64Url,
        sasHkdfInfo,
        wrapHkdfInfo,
      };
    </script>
  </body>
</html>
`;

let server;
let browser;
let baseUrl;

async function startServer() {
  const files = new Map([
    ["/", ["page.html", PAGE, "text/html"]],
    ["/e2ee-enrollment.js", ["e2ee-enrollment.js", null, "text/javascript"]],
    ["/e2ee-sync.js", ["e2ee-sync.js", null, "text/javascript"]],
    ["/device-keys.js", ["device-keys.js", null, "text/javascript"]],
    ["/automerge.js", ["automerge.js", null, "text/javascript"]],
    ["/sync-contract.mjs", ["sync-contract.mjs", null, "text/javascript"]],
    [
      "/sync-contract-e2ee.mjs",
      ["sync-contract-e2ee.mjs", null, "text/javascript"],
    ],
  ]);
  const paths = new Map([
    ["e2ee-enrollment.js", E2EE_ENROLLMENT],
    ["e2ee-sync.js", E2EE],
    ["device-keys.js", DEVICE_KEYS],
    ["automerge.js", AUTOMERGE],
    ["sync-contract.mjs", CONTRACT],
    ["sync-contract-e2ee.mjs", E2EE_CONTRACT],
  ]);
  for (const [name, path] of paths) files.get(`/${name}`)[1] = path;
  return createServer(async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    const entry = files.get(url.pathname);
    if (!entry) {
      response.writeHead(404).end("not found");
      return;
    }
    const [name, source, type] = entry;
    const body = name === "page.html" ? source : await readFile(source, "utf8");
    response.writeHead(200, { "Content-Type": type });
    response.end(body);
  });
}

before(async () => {
  server = await startServer();
  await new Promise((resolveListen) =>
    server.listen(0, "127.0.0.1", resolveListen),
  );
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  await browser?.close();
  await new Promise((resolveClose) => server.close(resolveClose));
});

async function withPage(run) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const failures = [];
  page.on("pageerror", (error) => failures.push(error));
  try {
    await page.goto(baseUrl, { waitUntil: "load" });
    await page.waitForFunction(() => globalThis.enrollmentTest);
    const result = await run(page);
    assert.deepEqual(
      failures.map((error) => String(error)),
      [],
      "no page errors",
    );
    return result;
  } finally {
    await context.close();
  }
}

test("two devices commit, reveal, compare the same six-digit code, and activate", async () => {
  const result = await withPage(async (page) =>
    page.evaluate(async () => {
      const harness = await globalThis.enrollmentTest.makeHarness();
      const ceremony = await globalThis.enrollmentTest.runCeremony(harness);
      if (ceremony.newSas.kind !== "awaiting_comparison")
        throw new Error("new device did not reach comparison");
      if (ceremony.trustedSas.kind !== "awaiting_comparison")
        throw new Error("trusted device did not reach comparison");
      await harness.newCoordinator.confirmCompared(ceremony.pairingId);
      await harness.trustedCoordinator.confirmCompared(ceremony.pairingId);
      const approved = await harness.trustedCoordinator.approveAsTrusted(
        ceremony.pairingId,
      );
      await harness.newCoordinator.downloadGrant(ceremony.pairingId);
      const activated = await harness.newCoordinator.activate(
        ceremony.pairingId,
      );
      const epoch = await harness.newStore.readEpoch(harness.newScope);
      const wrap = await harness.newStore.readWrap(harness.newScope, 1);
      return {
        newCode: ceremony.newSas.formattedCode,
        trustedCode: ceremony.trustedSas.formattedCode,
        binding: ceremony.newSas.transcriptBinding,
        binding2: ceremony.trustedSas.transcriptBinding,
        approved: approved.status,
        activated,
        epochVersion: epoch?.keyVersion ?? null,
        counter: await harness.newStore.readCounter(harness.newScope, 1),
        wrapDevice: wrap?.wrap?.device_id ?? null,
        deviceState: harness.worker.devices.get(harness.newDevice.deviceId)
          .state,
        requests: harness.worker.requests.length,
        newDeviceId: harness.newDevice.deviceId,
      };
    }),
  );
  assert.match(result.newCode, /^[0-9]{3} [0-9]{3}$/u);
  assert.equal(result.newCode, result.trustedCode);
  assert.equal(result.binding, result.binding2);
  assert.equal(result.approved, "approved");
  assert.equal(result.activated.state, "active");
  assert.equal(result.epochVersion, 1);
  assert.equal(result.counter.counter, 0);
  assert.equal(result.wrapDevice, result.newDeviceId);
  assert.equal(result.deviceState, "active");
  assert.ok(result.requests > 5);
});

test("a staged grant is never unwrapped or activated before local confirmation", async () => {
  const result = await withPage(async (page) =>
    page.evaluate(async () => {
      const harness = await globalThis.enrollmentTest.makeHarness();
      const ceremony = await globalThis.enrollmentTest.runCeremony(harness);
      await harness.trustedCoordinator.confirmCompared(ceremony.pairingId);
      await harness.trustedCoordinator.approveAsTrusted(ceremony.pairingId);
      await harness.newCoordinator.downloadGrant(ceremony.pairingId);
      let activationCode = null;
      try {
        await harness.newCoordinator.activate(ceremony.pairingId);
      } catch (error) {
        activationCode = error.code;
      }
      const pin = await harness.newStore.readPairingPin(harness.newScope);
      const grant = await harness.newStore.readGrant(
        harness.newScope,
        ceremony.pairingId,
      );
      return {
        activationCode,
        stagedState: pin?.state ?? null,
        localConfirmed: pin?.localConfirmed ?? null,
        staged: grant !== null,
        hasEpoch: (await harness.newStore.readEpoch(harness.newScope)) !== null,
        activationCalls: harness.worker.activationCalls,
      };
    }),
  );
  assert.equal(result.activationCode, "malformed_request");
  assert.equal(result.stagedState, "staged");
  assert.equal(result.localConfirmed, false);
  assert.equal(result.staged, true);
  assert.equal(result.hasEpoch, false);
  assert.equal(result.activationCalls, 0);
});

test("human rejections reset rounds with fresh codes and exhaust at the third attempt", async () => {
  const result = await withPage(async (page) =>
    page.evaluate(async () => {
      const harness = await globalThis.enrollmentTest.makeHarness();
      const reserved = await harness.newCoordinator.reserveAsNewDevice();
      const pairingId = reserved.pairingId;
      const codes = [];
      let ceremony = await globalThis.enrollmentTest.runCeremonyOn(
        harness,
        pairingId,
      );
      codes.push(ceremony.newSas.formattedCode);
      const firstReset = await harness.trustedCoordinator.rejectAsTrusted(
        pairingId,
        { rejectId: "first-reject" },
      );
      const observed = await harness.newCoordinator.observeReset(pairingId);
      await harness.newCoordinator.continueRoundAsNewDevice(pairingId);
      ceremony = await globalThis.enrollmentTest.runCeremonyOn(
        harness,
        pairingId,
      );
      codes.push(ceremony.newSas.formattedCode);
      const secondReset = await harness.trustedCoordinator.rejectAsTrusted(
        pairingId,
        { rejectId: "second-reject" },
      );
      await harness.newCoordinator.observeReset(pairingId);
      await harness.newCoordinator.continueRoundAsNewDevice(pairingId);
      ceremony = await globalThis.enrollmentTest.runCeremonyOn(
        harness,
        pairingId,
      );
      codes.push(ceremony.newSas.formattedCode);
      let thirdCode = null;
      try {
        await harness.trustedCoordinator.rejectAsTrusted(pairingId, {
          rejectId: "third-reject",
        });
      } catch (error) {
        thirdCode = error.code;
      }
      let observationCode = null;
      try {
        await harness.newCoordinator.readSas(pairingId);
      } catch (error) {
        observationCode = error.code;
      }
      return {
        codes,
        firstRound: firstReset.reset?.to_round ?? null,
        observedRound: observed.reset?.to_round ?? null,
        secondRound: secondReset.reset?.to_round ?? null,
        thirdCode,
        observationCode,
        pairingState: harness.worker.pairings.get(pairingId).state,
        attempts: harness.worker.pairings.get(pairingId).attempts,
        pin: await harness.newStore.readPairingPin(harness.newScope),
      };
    }),
  );
  assert.equal(new Set(result.codes).size, 3, "each round has a fresh code");
  for (const code of result.codes) assert.match(code, /^[0-9]{3} [0-9]{3}$/u);
  assert.equal(result.firstRound, 2);
  assert.equal(result.observedRound, 2);
  assert.equal(result.secondRound, 3);
  assert.equal(result.thirdCode, "attempts_exceeded");
  assert.equal(result.observationCode, "attempts_exceeded");
  assert.equal(result.pairingState, "failed_attempts");
  assert.equal(result.attempts, 2);
  assert.equal(result.pin, null);
});

test("a changed peer commitment burns the pairing with sas_mismatch", async () => {
  const result = await withPage(async (page) =>
    page.evaluate(async () => {
      const harness = await globalThis.enrollmentTest.makeHarness();
      const reserved = await harness.newCoordinator.reserveAsNewDevice();
      const pairingId = reserved.pairingId;
      await harness.trustedCoordinator.joinAsTrustedDevice(pairingId);
      const first = await harness.newCoordinator.readSas(pairingId);
      const pairingRow = harness.worker.pairings.get(pairingId);
      pairingRow.trusted_commitment = globalThis.enrollmentTest.b64(
        globalThis.enrollmentTest.random(32),
      );
      let code = null;
      try {
        await harness.newCoordinator.readSas(pairingId);
      } catch (error) {
        code = error.code;
      }
      const row = harness.worker.pairings.get(pairingId);
      const cancel = harness.worker.requests.filter((request) =>
        request.path.endsWith("/cancel"),
      );
      return {
        firstKind: first.kind,
        code,
        state: row.state,
        reason: row.cancel_reason,
        cancelReason: cancel.at(-1)?.body?.reason ?? null,
        pin: await harness.newStore.readPairingPin(harness.newScope),
      };
    }),
  );
  assert.equal(result.firstKind, "waiting");
  assert.equal(result.code, "sas_mismatch");
  assert.equal(result.state, "failed");
  assert.equal(result.reason, "sas_mismatch");
  assert.equal(result.cancelReason, "sas_mismatch");
  assert.equal(result.pin, null);
});

test("retained epochs transfer, verify the transition chain, and prove one epoch by decrypt and one by confirmation", async () => {
  const result = await withPage(async (page) =>
    page.evaluate(async () => {
      const harness = await globalThis.enrollmentTest.makeHarness({
        rotated: true,
      });
      const ceremony = await globalThis.enrollmentTest.runCeremony(harness);
      await harness.newCoordinator.confirmCompared(ceremony.pairingId);
      await harness.trustedCoordinator.confirmCompared(ceremony.pairingId);
      await harness.trustedCoordinator.approveAsTrusted(ceremony.pairingId);
      await harness.newCoordinator.downloadGrant(ceremony.pairingId);
      const activated = await harness.newCoordinator.activate(
        ceremony.pairingId,
      );
      const pin = await harness.newStore.readPairingPin(harness.newScope);
      return {
        activated,
        epoch: await harness.newStore.readEpoch(harness.newScope),
        wrapOne: await harness.newStore.readWrap(harness.newScope, 1),
        wrapTwo: await harness.newStore.readWrap(harness.newScope, 2),
        pin,
        deviceState: harness.worker.devices.get(harness.newDevice.deviceId)
          .state,
        epoch1Changes: harness.worker.changes.filter(
          (change) =>
            change.key_version === 1 &&
            change.crypto_algorithm === "AES-256-GCM",
        ).length,
        epoch2Changes: harness.worker.changes.filter(
          (change) =>
            change.key_version === 2 &&
            change.crypto_algorithm === "AES-256-GCM",
        ).length,
      };
    }),
  );
  assert.equal(result.activated.keyVersion, 2);
  assert.equal(result.epoch.keyVersion, 2);
  assert.equal(result.wrapOne.wrap.key_version, 1);
  assert.equal(result.wrapTwo.wrap.key_version, 2);
  assert.equal(result.pin, null);
  assert.equal(result.deviceState, "active");
  assert.equal(result.epoch1Changes, 1);
  assert.equal(result.epoch2Changes, 0);
});

test("a retained change that does not hash to its change_id fails the proof and never activates", async () => {
  const result = await withPage(async (page) =>
    page.evaluate(async () => {
      const harness = await globalThis.enrollmentTest.makeHarness();
      const ceremony = await globalThis.enrollmentTest.runCeremony(harness);
      await harness.newCoordinator.confirmCompared(ceremony.pairingId);
      await harness.trustedCoordinator.confirmCompared(ceremony.pairingId);
      await harness.trustedCoordinator.approveAsTrusted(ceremony.pairingId);
      await harness.newCoordinator.downloadGrant(ceremony.pairingId);
      const plaintext = globalThis.enrollmentTest.text("decryptable but wrong");
      const changeId = globalThis.enrollmentTest.hex(
        await globalThis.enrollmentTest.sha256(
          globalThis.enrollmentTest.text("some other bytes"),
        ),
      );
      const wrong = await harness.one.epoch.documentHandle;
      const encrypted = await (
        await import("/e2ee-sync.js")
      ).encryptSessionChange(crypto, {
        documentHandle: wrong,
        keyVersion: 1,
        documentId: harness.newScope.documentId,
        changeId,
        plaintext,
      });
      harness.worker.changes[2] = { ...encrypted, server_sequence: 3 };
      let code = null;
      try {
        await harness.newCoordinator.activate(ceremony.pairingId);
      } catch (error) {
        code = error.code;
      }
      return {
        code,
        hasEpoch: (await harness.newStore.readEpoch(harness.newScope)) !== null,
        activationCalls: harness.worker.activationCalls,
        deviceState: harness.worker.devices.get(harness.newDevice.deviceId)
          .state,
      };
    }),
  );
  assert.equal(result.code, "decrypt_failed");
  assert.equal(result.hasEpoch, false);
  assert.equal(result.activationCalls, 0);
  assert.equal(result.deviceState, "pending");
});

test("a substituted wrap fails the pre-activation proof and never activates", async () => {
  const result = await withPage(async (page) =>
    page.evaluate(async () => {
      const harness = await globalThis.enrollmentTest.makeHarness();
      const ceremony = await globalThis.enrollmentTest.runCeremony(harness);
      await harness.newCoordinator.confirmCompared(ceremony.pairingId);
      await harness.trustedCoordinator.confirmCompared(ceremony.pairingId);
      await harness.trustedCoordinator.approveAsTrusted(ceremony.pairingId);
      harness.worker.wrapOverride = {
        key_version: 1,
        wrapped_key: globalThis.enrollmentTest.b64(
          globalThis.enrollmentTest.random(48),
        ),
      };
      await harness.newCoordinator.downloadGrant(ceremony.pairingId);
      let code = null;
      try {
        await harness.newCoordinator.activate(ceremony.pairingId);
      } catch (error) {
        code = error.code;
      }
      return {
        code,
        hasEpoch: (await harness.newStore.readEpoch(harness.newScope)) !== null,
        activationCalls: harness.worker.activationCalls,
      };
    }),
  );
  assert.equal(result.code, "decrypt_failed");
  assert.equal(result.hasEpoch, false);
  assert.equal(result.activationCalls, 0);
});

test("two tabs serialize on the pairing lock and a generation fence aborts enrollment", async () => {
  const result = await withPage(async (page) =>
    page.evaluate(async () => {
      const harness = await globalThis.enrollmentTest.makeHarness();
      const deviceStore = {
        readDeviceKeyMaterial: async () => ({
          deviceId: harness.newDevice.deviceId,
          publicKey: harness.newDevice.publicKey,
          devicePrivateKey: harness.newDevice.devicePrivateKey,
        }),
      };
      const transport = globalThis.enrollmentTest.createPairingHttpTransport({
        fetch: (url, init) => harness.worker.fetch(url, init),
        baseUrl: location.origin,
        getCsrfToken: () => "csrf",
        getDeviceCredential: () => harness.newCredential,
      });
      const second = globalThis.enrollmentTest.createEnrollmentCoordinator({
        scope: harness.newScope,
        deviceStore,
        transport,
        store: harness.newStore,
        locks: navigator.locks,
      });
      const results = await Promise.allSettled([
        harness.newCoordinator.reserveAsNewDevice(),
        second.reserveAsNewDevice(),
      ]);
      const rejected = results.filter((entry) => entry.status === "rejected");
      const forbidden = globalThis.enrollmentTest.createEnrollmentCoordinator({
        scope: harness.newScope,
        deviceStore,
        transport,
        store: harness.newStore,
        locks: navigator.locks,
        verifySession: async () => {
          const error = new Error("unauthorized");
          error.code = "unauthorized";
          throw error;
        },
      });
      let fenceCode = null;
      try {
        await forbidden.reserveAsNewDevice();
      } catch (error) {
        fenceCode = error.code;
      }
      return {
        fulfilled: results.filter((entry) => entry.status === "fulfilled")
          .length,
        rejected: rejected.length,
        rejectedCode: rejected[0]?.reason?.code ?? null,
        reserveCalls: harness.worker.reserveCalls,
        fenceCode,
        pin: await harness.newStore.readPairingPin(harness.newScope),
      };
    }),
  );
  assert.equal(result.fulfilled, 1);
  assert.equal(result.rejected, 1);
  assert.equal(result.rejectedCode, "pairing_replayed");
  assert.equal(result.reserveCalls, 1);
  assert.equal(result.fenceCode, "unauthorized");
  assert.equal(result.pin.pairingId.length, 22);
});

test("expiry and a revoked session abort approval and activation without activating", async () => {
  const result = await withPage(async (page) =>
    page.evaluate(async () => {
      const harness = await globalThis.enrollmentTest.makeHarness();
      const ceremony = await globalThis.enrollmentTest.runCeremony(harness);
      await harness.newCoordinator.confirmCompared(ceremony.pairingId);
      await harness.trustedCoordinator.confirmCompared(ceremony.pairingId);
      harness.worker.pairings.get(ceremony.pairingId).expires_at =
        Date.now() - 1;
      let expiredCode = null;
      try {
        await harness.trustedCoordinator.approveAsTrusted(ceremony.pairingId);
      } catch (error) {
        expiredCode = error.code;
      }

      const fresh = await globalThis.enrollmentTest.makeHarness();
      const second = await globalThis.enrollmentTest.runCeremony(fresh);
      await fresh.newCoordinator.confirmCompared(second.pairingId);
      await fresh.trustedCoordinator.confirmCompared(second.pairingId);
      await fresh.trustedCoordinator.approveAsTrusted(second.pairingId);
      await fresh.newCoordinator.downloadGrant(second.pairingId);
      const revoked = globalThis.enrollmentTest.createEnrollmentCoordinator({
        scope: fresh.newScope,
        deviceStore: {
          readDeviceKeyMaterial: async () => ({
            deviceId: fresh.newDevice.deviceId,
            publicKey: fresh.newDevice.publicKey,
            devicePrivateKey: fresh.newDevice.devicePrivateKey,
          }),
        },
        transport: globalThis.enrollmentTest.createPairingHttpTransport({
          fetch: (url, init) => fresh.worker.fetch(url, init),
          baseUrl: location.origin,
          getCsrfToken: () => "csrf",
          getDeviceCredential: () => fresh.newCredential,
        }),
        syncTransport: {
          async pull() {
            return { changes: [], next_cursor: 0, has_more: false };
          },
        },
        store: fresh.newStore,
        verifySession: async () => {
          const error = new Error("unauthorized");
          error.code = "unauthorized";
          throw error;
        },
      });
      let revokedCode = null;
      try {
        await revoked.activate(second.pairingId);
      } catch (error) {
        revokedCode = error.code;
      }
      return {
        expiredCode,
        revokedCode,
        activationCalls: fresh.worker.activationCalls,
        deviceState: fresh.worker.devices.get(fresh.newDevice.deviceId).state,
        hasEpoch: (await fresh.newStore.readEpoch(fresh.newScope)) !== null,
      };
    }),
  );
  assert.equal(result.expiredCode, "pairing_expired");
  assert.equal(result.revokedCode, "unauthorized");
  assert.equal(result.activationCalls, 0);
  assert.equal(result.deviceState, "pending");
  assert.equal(result.hasEpoch, false);
});

test("no raw DEK, ECDH secret, wrap key, wrap AAD, SAS, or transcript preimage is sent on the wire", async () => {
  const result = await withPage(async (page) =>
    page.evaluate(async () => {
      const harness = await globalThis.enrollmentTest.makeHarness();
      const ceremony = await globalThis.enrollmentTest.runCeremony(harness);
      await harness.newCoordinator.confirmCompared(ceremony.pairingId);
      await harness.trustedCoordinator.confirmCompared(ceremony.pairingId);
      await harness.trustedCoordinator.approveAsTrusted(ceremony.pairingId);
      await harness.newCoordinator.downloadGrant(ceremony.pairingId);
      const secrets = await globalThis.enrollmentTest.derivedSecretsForTest(
        harness,
        ceremony.pairingId,
      );
      const wire = harness.worker.requests.map((request) =>
        JSON.stringify({ path: request.path, body: request.body }),
      );
      const forbidden = [
        ["dek", secrets.dek],
        ["ecdh", secrets.shared],
        ["wrap_key", secrets.wrapKey],
        ["wrap_aad", secrets.wrapAad],
        ["sas", secrets.sas],
        ["transcript", secrets.transcript],
        ["binding_preimage", secrets.binding],
        ["sas_code", ceremony.newSas.code],
      ];
      const leaks = forbidden.filter(([, value]) =>
        wire.some((text) => text.includes(value)),
      );
      return {
        leaks,
        pin: await harness.newStore.readPairingPin(harness.newScope),
        codeStored: JSON.stringify(
          await harness.newStore.readPairingPin(harness.newScope),
        ).includes(ceremony.newSas.code),
        formattedStored: JSON.stringify(
          await harness.newStore.readPairingPin(harness.newScope),
        ).includes(ceremony.newSas.formattedCode),
        consentBinding:
          (await harness.newStore.readPairingPin(harness.newScope))?.consent
            ?.sas_transcript_binding ?? null,
        sasBinding: ceremony.newSas.transcriptBinding,
      };
    }),
  );
  assert.deepEqual(result.leaks, []);
  assert.equal(result.codeStored, false);
  assert.equal(result.formattedStored, false);
  assert.equal(result.consentBinding, result.sasBinding);
});

test("a lost activation response recovers through the idempotent read-back", async () => {
  const result = await withPage(async (page) =>
    page.evaluate(async () => {
      const harness = await globalThis.enrollmentTest.makeHarness();
      const ceremony = await globalThis.enrollmentTest.runCeremony(harness);
      await harness.newCoordinator.confirmCompared(ceremony.pairingId);
      await harness.trustedCoordinator.confirmCompared(ceremony.pairingId);
      await harness.trustedCoordinator.approveAsTrusted(ceremony.pairingId);
      await harness.newCoordinator.downloadGrant(ceremony.pairingId);
      harness.worker.failActivationOnce = true;
      const activated = await harness.newCoordinator.activate(
        ceremony.pairingId,
      );
      return {
        activated,
        activationCalls: harness.worker.activationCalls,
        deviceState: harness.worker.devices.get(harness.newDevice.deviceId)
          .state,
        epoch: await harness.newStore.readEpoch(harness.newScope),
      };
    }),
  );
  assert.equal(result.activated.state, "active");
  assert.equal(result.activationCalls, 2);
  assert.equal(result.deviceState, "active");
  assert.equal(result.epoch.keyVersion, 1);
});

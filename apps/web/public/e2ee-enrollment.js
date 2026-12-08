/*
 * Phase 6 approved-device enrollment and retained-epoch key transfer (#209).
 *
 * This module is the browser-side owner of the two-round commit/reveal SAS
 * ceremony, the trusted device's enrollment grant, and the new device's
 * pre-activation proof of key. The Worker never receives the SAS key, the code
 * hash or six-digit code, the grant key, a DEK, a wrap key, an ECDH shared
 * secret, or the wrap AAD bytes. Every derivation, MAC, digest, unwrap, and
 * comparison happens here through Web Crypto with the shared canonical
 * encoders in `sync-contract-e2ee.mjs`.
 *
 * Local state lives in the existing `tanikun-e2ee` database. A pinned ceremony
 * and a staged grant use the `grants` store under namespaced keys; a staged
 * grant is never unwrapped before the local comparison gate. Pins are deleted
 * on expiry, cancel, round reset, and activation.
 *
 * This module has no UI. `sync-shell.js` wires it for the future #211 surface;
 * the tests drive the same public coordinator.
 */

import {
  createE2eeStore,
  decryptSessionEnvelope,
  E2eeSessionError,
  sealedPrefixDigest,
  unwrapEpochDek,
} from "./e2ee-sync.js";
import {
  decodeBase64Url,
  encodeBase64Url,
  encodeDeviceIdPreimage,
  encodeEpochConfirmation,
  encodeEpochTransition,
  encodeGrantManifest,
  encodeMembershipRecord,
  encodeRoster,
  encodeSasCommitment,
  encodeSasReveal,
  encodeSasTranscript,
  encodeSasTranscriptBinding,
  encodeSuccessorKeyCommitment,
  encodeWrapAad,
  E2EE_LIMITS,
  formatSasCode,
  grantHkdfInfo,
  sasCodeFromTranscriptHash,
  sasHkdfInfo,
  validateEpochConfirmation,
  validateEpochTransition,
  validateGrant,
  validateKeyEnvelope,
  validateKeyState,
  validateMembershipRecord,
  wrapHkdfInfo,
} from "./sync-contract-e2ee.mjs";

const canonicalToken = /^[A-Za-z0-9_-]{43}$/u;
const documentPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const profilePattern = /^[A-Za-z0-9_-]{1,64}$/u;
const ZERO_SALT = new Uint8Array(32);
const RECORD_VERSION = 1;
const PAIRING_LOCK_PREFIX = "tanikun-e2ee-pairing:";
const ENROLLMENT_PAGE_LIMIT = E2EE_LIMITS.maxEpochPage;

export const ENROLLMENT_EXPIRY_MS = E2EE_LIMITS.pairingLifetimeMs;
export const ENROLLMENT_GRANT_MAX_PAGES = 256;
export const ENROLLMENT_SCAN_MAX_PAGES = 10_000;

const fail = (code, options) => {
  throw new E2eeSessionError(code, options);
};

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeScope(scope) {
  if (!isRecord(scope)) fail("invalid_scope");
  const accountHandle = scope.accountHandle;
  if (typeof accountHandle !== "string" || !canonicalToken.test(accountHandle))
    fail("invalid_scope");
  if (
    typeof scope.documentId !== "string" ||
    !documentPattern.test(scope.documentId)
  )
    fail("invalid_scope");
  let url;
  try {
    url = new URL(scope.apiOrigin);
  } catch {
    fail("invalid_scope");
  }
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "")
    fail("invalid_scope");
  const profileId = scope.profileId ?? "default";
  if (typeof profileId !== "string" || !profilePattern.test(profileId))
    fail("invalid_scope");
  return Object.freeze({
    accountHandle,
    apiOrigin: url.origin,
    documentId: scope.documentId,
    profileId,
  });
}

function lockName(prefix, scope, suffix = "") {
  return `${prefix}${scope.accountHandle}:${scope.apiOrigin}:${scope.documentId}:${scope.profileId}${suffix}`;
}

function randomBytes(cryptoProvider, length) {
  return cryptoProvider.getRandomValues(new Uint8Array(length));
}

async function sha256(cryptoProvider, bytes) {
  return new Uint8Array(await cryptoProvider.subtle.digest("SHA-256", bytes));
}

async function sha256Base64Url(cryptoProvider, bytes) {
  return encodeBase64Url(await sha256(cryptoProvider, bytes));
}

async function importHmac(cryptoProvider, raw) {
  return cryptoProvider.subtle.importKey(
    "raw",
    raw,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

async function hmacSign(cryptoProvider, key, bytes) {
  return new Uint8Array(await cryptoProvider.subtle.sign("HMAC", key, bytes));
}

async function hmacVerify(cryptoProvider, key, signature, bytes) {
  return cryptoProvider.subtle.verify("HMAC", key, signature, bytes);
}

async function importPeerKey(cryptoProvider, publicKey) {
  return cryptoProvider.subtle.importKey(
    "jwk",
    { kty: "EC", crv: publicKey.crv, x: publicKey.x, y: publicKey.y },
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
}

// Static-static ECDH between the local device private key and the peer's PIN
// public key. The 32-byte secret is HKDF input for the SAS and grant keys; it
// never leaves this module.
async function pairingSecrets(
  cryptoProvider,
  { documentId, pairingId, devicePrivateKey, peerPublicKey },
) {
  const peer = await importPeerKey(cryptoProvider, peerPublicKey);
  const shared = new Uint8Array(
    await cryptoProvider.subtle.deriveBits(
      { name: "ECDH", public: peer },
      devicePrivateKey,
      256,
    ),
  );
  const hkdf = await cryptoProvider.subtle.importKey(
    "raw",
    shared,
    "HKDF",
    false,
    ["deriveBits"],
  );
  const derive = async (info) =>
    new Uint8Array(
      await cryptoProvider.subtle.deriveBits(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: ZERO_SALT,
          info,
        },
        hkdf,
        256,
      ),
    );
  const sas = await derive(
    sasHkdfInfo({ document_id: documentId, pairing_id: pairingId }),
  );
  const grant = await derive(
    grantHkdfInfo({ document_id: documentId, pairing_id: pairingId }),
  );
  return {
    sasKey: await importHmac(cryptoProvider, sas),
    grantKey: await importHmac(cryptoProvider, grant),
  };
}

async function deriveDeviceId(cryptoProvider, publicKey) {
  return sha256Base64Url(
    cryptoProvider,
    encodeDeviceIdPreimage({ public_key: publicKey }),
  );
}

async function commitmentFor(cryptoProvider, record) {
  return encodeBase64Url(
    await sha256(cryptoProvider, encodeSasCommitment(record)),
  );
}

async function revealMacFor(cryptoProvider, sasKey, record) {
  return encodeBase64Url(
    await hmacSign(cryptoProvider, sasKey, encodeSasReveal(record)),
  );
}

function transcriptRecord({ documentId, pairingId, newDevice, trustedDevice }) {
  return {
    document_id: documentId,
    pairing_id: pairingId,
    new_device_id: newDevice.deviceId,
    new_public_key: newDevice.publicKey,
    trusted_device_id: trustedDevice.deviceId,
    trusted_public_key: trustedDevice.publicKey,
    new_nonce: newDevice.confirmNonce,
    trusted_nonce: trustedDevice.confirmNonce,
  };
}

// ---------------------------------------------------------------------------
// HTTP transport
// ---------------------------------------------------------------------------

export function createPairingHttpTransport({
  fetch,
  baseUrl,
  getCsrfToken = () => "",
  getDeviceCredential = () => "",
  timeoutMs = 15_000,
} = {}) {
  if (typeof fetch !== "function") throw new TypeError("fetch is required");
  const base = new URL(baseUrl);
  let credential = getDeviceCredential;

  const path = (documentId, pairingId = null, action = null) => {
    const collection = `/api/v1/sync/documents/${documentId}/pairings`;
    if (pairingId === null) return new URL(collection, base.origin).href;
    if (action === null)
      return new URL(`${collection}/${pairingId}`, base.origin).href;
    return new URL(`${collection}/${pairingId}/${action}`, base.origin).href;
  };

  async function request({
    documentId,
    pairingId = null,
    action = null,
    method = "GET",
    body,
    signal,
  }) {
    const controller = new AbortController();
    if (signal?.aborted) controller.abort();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const headers = {
      Accept: "application/json",
      "X-Tanikun-Device": credential(),
    };
    if (method !== "GET") {
      headers["Content-Type"] = "application/json";
      headers["X-CSRF-Token"] = getCsrfToken();
    }
    try {
      const response = await fetch(path(documentId, pairingId, action), {
        method,
        cache: "no-store",
        credentials: "same-origin",
        headers,
        ...(method === "GET" || body === undefined
          ? {}
          : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
      let json = null;
      let text = "";
      try {
        text = await response.text();
        json = text === "" ? null : JSON.parse(text);
      } catch (error) {
        if (error?.name === "AbortError") throw error;
        throw new E2eeSessionError("malformed_response", {
          status: response.status,
        });
      }
      if (!response.ok) {
        const code =
          typeof json?.error?.code === "string" &&
          /^[a-z0-9_]{1,64}$/u.test(json.error.code)
            ? json.error.code
            : "malformed_response";
        const error = new E2eeSessionError(code, {
          status: response.status,
          retryAfter: Number(response.headers.get("Retry-After")) || undefined,
        });
        if (isRecord(json?.key_state)) error.keyState = json.key_state;
        if (isRecord(json?.cutoff)) error.cutoff = json.cutoff;
        throw error;
      }
      if (!isRecord(json)) fail("malformed_response");
      return json;
    } catch (error) {
      if (error instanceof E2eeSessionError) throw error;
      if (error?.name === "AbortError")
        throw new E2eeSessionError("timeout", { status: 0 });
      throw new E2eeSessionError("network", { status: 0 });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  return Object.freeze({
    reserve: (documentId) => request({ documentId, method: "POST" }),
    status: (documentId, pairingId) => request({ documentId, pairingId }),
    commit: (documentId, pairingId, body) =>
      request({
        documentId,
        pairingId,
        action: "commit",
        method: "POST",
        body,
      }),
    reveal: (documentId, pairingId, body) =>
      request({
        documentId,
        pairingId,
        action: "reveal",
        method: "POST",
        body,
      }),
    reject: (documentId, pairingId, body) =>
      request({
        documentId,
        pairingId,
        action: "reject",
        method: "POST",
        body,
      }),
    approve: (documentId, pairingId, body) =>
      request({
        documentId,
        pairingId,
        action: "approve",
        method: "POST",
        body,
      }),
    activate: (documentId, pairingId, body) =>
      request({
        documentId,
        pairingId,
        action: "activate",
        method: "POST",
        body,
      }),
    cancel: (documentId, pairingId, body) =>
      request({
        documentId,
        pairingId,
        action: "cancel",
        method: "POST",
        body,
      }),
    keyMaterial: (documentId, pairingId, query = "") =>
      request({
        documentId,
        pairingId,
        action: `key-material${query}`,
      }),
    setCredential(value) {
      const next = typeof value === "string" ? value : "";
      credential = () => next;
    },
  });
}

// ---------------------------------------------------------------------------
// Grant construction (trusted device)
// ---------------------------------------------------------------------------

async function wrapDekForDevice(
  cryptoProvider,
  {
    documentId,
    keyVersion,
    pairingId,
    sasBinding,
    sender,
    recipient,
    dekBytes,
  },
) {
  const ephemeral = await cryptoProvider.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"],
  );
  const ephemeralJwk = await cryptoProvider.subtle.exportKey(
    "jwk",
    ephemeral.publicKey,
  );
  const ephemeralPublicKey = {
    crv: "P-256",
    x: ephemeralJwk.x,
    y: ephemeralJwk.y,
  };
  const salt = randomBytes(cryptoProvider, 32);
  const nonce = randomBytes(cryptoProvider, 12);
  const aad = encodeWrapAad({
    document_id: documentId,
    key_version: keyVersion,
    context: "enrollment",
    sender_device_id: sender.deviceId,
    sender_public_key: sender.publicKey,
    recipient_device_id: recipient.deviceId,
    recipient_public_key: recipient.publicKey,
    ephemeral_public_key: ephemeralPublicKey,
    pairing_id: pairingId,
    sas_transcript_binding: sasBinding,
  });
  const recipientKey = await importPeerKey(cryptoProvider, recipient.publicKey);
  const shared = new Uint8Array(
    await cryptoProvider.subtle.deriveBits(
      { name: "ECDH", public: recipientKey },
      ephemeral.privateKey,
      256,
    ),
  );
  const hkdf = await cryptoProvider.subtle.importKey(
    "raw",
    shared,
    "HKDF",
    false,
    ["deriveBits"],
  );
  const wrapKeyBytes = new Uint8Array(
    await cryptoProvider.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt,
        info: wrapHkdfInfo({
          document_id: documentId,
          key_version: keyVersion,
        }),
      },
      hkdf,
      256,
    ),
  );
  const wrapKey = await cryptoProvider.subtle.importKey(
    "raw",
    wrapKeyBytes,
    { name: "AES-GCM", length: 256 },
    false,
    ["wrapKey"],
  );
  const source = await cryptoProvider.subtle.importKey(
    "raw",
    dekBytes,
    { name: "AES-GCM", length: 256 },
    true,
    ["encrypt", "decrypt"],
  );
  let wrapped;
  try {
    wrapped = new Uint8Array(
      await cryptoProvider.subtle.wrapKey("raw", source, wrapKey, {
        name: "AES-GCM",
        iv: nonce,
        additionalData: aad,
        tagLength: 128,
      }),
    );
  } finally {
    if (typeof source === "object" && source !== null) {
      // The extractable handle is dropped with its reference.
    }
  }
  return {
    key_version: keyVersion,
    ephemeral_public_key: ephemeralPublicKey,
    hkdf_salt: encodeBase64Url(salt),
    nonce: encodeBase64Url(nonce),
    wrapped_key: encodeBase64Url(wrapped),
  };
}

// Build the complete ordered grant from the authenticated base key state. The
// trusted device recovers every retained epoch DEK first and fails
// `retained_epoch_missing` rather than enrolling a partial set.
export async function buildApprovalGrant({
  crypto: cryptoProvider,
  scope,
  documentId,
  pairingId,
  round,
  sasBinding,
  trustedDevice,
  newDevice,
  keyState,
  grants,
}) {
  if (!isRecord(keyState) || !isRecord(keyState.key_state))
    fail("malformed_response");
  const state = keyState.key_state;
  try {
    validateKeyState(state);
  } catch {
    fail("malformed_response");
  }
  const baseVersion = state.active_key_version;
  const baseMemberships = (keyState.memberships ?? []).filter(
    (record) => record.key_version === baseVersion,
  );
  const baseConfirmations = (keyState.confirmations ?? []).filter(
    (record) => record.key_version === baseVersion,
  );
  if (baseMemberships.length === 0 || baseConfirmations.length === 0)
    fail("membership_unverified");
  const baseTransition =
    baseVersion === 1
      ? []
      : ((keyState.transitions ?? []).find(
          (record) => record.to_key_version === baseVersion,
        ) ?? null);
  if (baseVersion > 1 && !baseTransition) fail("transition_unverified");
  if (
    baseConfirmations[0].plaintext_cutoff_seq !== state.plaintext_cutoff_seq ||
    baseConfirmations[0].plaintext_prefix_digest !==
      state.plaintext_prefix_digest
  )
    fail("membership_unverified");

  const ownWraps = new Map(
    (keyState.wraps ?? [])
      .filter(
        (wrap) =>
          wrap.device_id === trustedDevice.deviceId &&
          wrap.recipient_device_id === trustedDevice.deviceId,
      )
      .map((wrap) => [wrap.key_version, wrap]),
  );
  const epochs = [];
  for (let keyVersion = 1; keyVersion <= baseVersion; keyVersion += 1) {
    const stored = await grants.readWrap(scope, keyVersion);
    const cached = stored?.wrap ?? null;
    const wrap = cached ?? ownWraps.get(keyVersion) ?? null;
    if (!wrap) fail("retained_epoch_missing");
    try {
      validateKeyEnvelope(wrap);
    } catch {
      fail("retained_epoch_missing");
    }
    if (
      wrap.document_id !== scope.documentId ||
      wrap.key_version !== keyVersion ||
      wrap.device_id !== trustedDevice.deviceId ||
      wrap.recipient_device_id !== trustedDevice.deviceId
    )
      fail("retained_epoch_missing");
    let recovered;
    try {
      recovered = await unwrapEpochDek(cryptoProvider, {
        documentId,
        keyVersion,
        devicePrivateKey: trustedDevice.devicePrivateKey,
        wrap,
      });
    } catch {
      fail("retained_epoch_missing");
    }
    epochs.push({ keyVersion, documentId, ...recovered });
  }
  const epochRows = new Map(
    (keyState.epochs ?? []).map((row) => [
      row.key_version ?? row.keyVersion,
      row,
    ]),
  );
  const transitionRows = new Map(
    (keyState.transitions ?? []).map((row) => [
      row.to_key_version ?? row.toKeyVersion,
      row,
    ]),
  );
  // Before uploading anything, the trusted device proves every retained epoch
  // it can already read: membership MACs, confirmation MACs, the roster hash,
  // and the transition chain. A server that substitutes a base row fails here
  // as well as on the new device.
  for (let keyVersion = 1; keyVersion <= baseVersion; keyVersion += 1) {
    const row = epochRows.get(keyVersion);
    if (!row) fail("epoch_unknown");
    const keys = epochs[keyVersion - 1];
    const memberships = (keyState.memberships ?? []).filter(
      (record) => record.key_version === keyVersion,
    );
    const confirmations = (keyState.confirmations ?? []).filter(
      (record) => record.key_version === keyVersion,
    );
    await verifyMembershipSet(cryptoProvider, {
      keys,
      memberships,
      rosterHash: row.roster_hash ?? row.rosterHash,
      cutoff: state.plaintext_cutoff_seq,
      digest: state.plaintext_prefix_digest,
      confirmations,
      epoch: keyVersion,
    });
    if (keyVersion === 1) continue;
    const transition =
      keyVersion === baseVersion
        ? baseTransition
        : (transitionRows.get(keyVersion) ?? null);
    if (!transition) fail("transition_unverified");
    await verifyTransition(cryptoProvider, {
      documentId,
      transition,
      fromKeys: epochs[keyVersion - 2],
      toKeys: keys,
      expectedFrom: keyVersion - 1,
      expectedTo: keyVersion,
      expectedRosterFrom: epochRows.get(keyVersion - 1)?.roster_hash,
      toDekBytes: keys.dekBytes,
    });
  }
  const baseKeys = epochs[baseVersion - 1];
  const newMembership = {
    document_id: documentId,
    key_version: baseVersion,
    device_id: newDevice.deviceId,
    public_key: newDevice.publicKey,
    role: "enrolled",
    approver_device_id: trustedDevice.deviceId,
    pairing_id: pairingId,
  };
  const membershipMac = await hmacSign(
    cryptoProvider,
    baseKeys.membershipKey,
    encodeMembershipRecord(newMembership),
  );
  const enrolledMembership = {
    ...newMembership,
    mac: encodeBase64Url(membershipMac),
  };
  const memberships = [...baseMemberships, enrolledMembership].toSorted(
    (left, right) => (left.device_id < right.device_id ? -1 : 1),
  );
  const proposedRosterHash = await sha256Base64Url(
    cryptoProvider,
    encodeRoster({
      document_id: documentId,
      key_version: baseVersion,
      members: memberships.map((record) => ({
        device_id: record.device_id,
        public_key: record.public_key,
        mac: record.mac,
      })),
    }),
  );
  const confirmations = [];
  for (const membership of memberships) {
    const preimage = {
      document_id: documentId,
      key_version: baseVersion,
      device_id: membership.device_id,
      public_key: membership.public_key,
      context: "enrollment",
      roster_hash: proposedRosterHash,
      plaintext_cutoff_seq: state.plaintext_cutoff_seq,
      plaintext_prefix_digest: state.plaintext_prefix_digest,
    };
    const mac = await hmacSign(
      cryptoProvider,
      baseKeys.confirmationKey,
      encodeEpochConfirmation(preimage),
    );
    confirmations.push({ ...preimage, mac: encodeBase64Url(mac) });
  }
  const wraps = [];
  for (const epoch of epochs) {
    wraps.push(
      await wrapDekForDevice(cryptoProvider, {
        documentId,
        keyVersion: epoch.keyVersion,
        pairingId,
        sasBinding,
        sender: trustedDevice,
        recipient: newDevice,
        dekBytes: epoch.dekBytes,
      }),
    );
  }
  for (const epoch of epochs)
    if (epoch.dekBytes instanceof Uint8Array) epoch.dekBytes.fill(0);
  const manifest = {
    document_id: documentId,
    pairing_id: pairingId,
    round,
    base_key_version: baseVersion,
    base_rotation_id: state.rotation_id,
    base_roster_hash: state.roster_hash,
    proposed_roster_hash: proposedRosterHash,
    new_device_id: newDevice.deviceId,
    new_public_key: newDevice.publicKey,
    trusted_device_id: trustedDevice.deviceId,
    trusted_public_key: trustedDevice.publicKey,
    sas_transcript_binding: sasBinding,
    wraps,
    memberships,
    confirmations,
    base_memberships: baseMemberships,
    base_confirmations: baseConfirmations,
    base_transition: baseTransition ?? [],
  };
  const secrets = await pairingSecrets(cryptoProvider, {
    documentId,
    pairingId,
    devicePrivateKey: trustedDevice.devicePrivateKey,
    peerPublicKey: newDevice.publicKey,
  });
  const mac = await hmacSign(
    cryptoProvider,
    secrets.grantKey,
    encodeGrantManifest(manifest),
  );
  return {
    grantId: encodeBase64Url(randomBytes(cryptoProvider, 16)),
    grant: { manifest, mac: encodeBase64Url(mac) },
    manifest,
  };
}

// ---------------------------------------------------------------------------
// Proof of key (new device)
// ---------------------------------------------------------------------------

async function verifyMembershipSet(
  cryptoProvider,
  { keys, memberships, rosterHash, cutoff, digest, confirmations, epoch },
) {
  if (!Array.isArray(memberships) || memberships.length === 0)
    fail("membership_unverified");
  const ids = [];
  for (const membership of memberships) {
    try {
      validateMembershipRecord(membership);
    } catch {
      fail("membership_unverified");
    }
    if (
      membership.key_version !== epoch ||
      membership.document_id !== keys.documentId
    )
      fail("membership_unverified");
    if (
      (await deriveDeviceId(cryptoProvider, membership.public_key)) !==
      membership.device_id
    )
      fail("membership_unverified");
    const preimage = {
      document_id: membership.document_id,
      key_version: membership.key_version,
      device_id: membership.device_id,
      public_key: membership.public_key,
      role: membership.role,
      approver_device_id: membership.approver_device_id,
      pairing_id: membership.pairing_id,
    };
    const valid = await hmacVerify(
      cryptoProvider,
      keys.membershipKey,
      decodeBase64Url(membership.mac, 32, "membership.mac"),
      encodeMembershipRecord(preimage),
    );
    if (!valid) fail("membership_unverified");
    if (ids.length > 0 && membership.device_id <= ids.at(-1))
      fail("membership_unverified");
    ids.push(membership.device_id);
  }
  const computedHash = await sha256Base64Url(
    cryptoProvider,
    encodeRoster({
      document_id: keys.documentId,
      key_version: epoch,
      members: memberships.map((record) => ({
        device_id: record.device_id,
        public_key: record.public_key,
        mac: record.mac,
      })),
    }),
  );
  if (computedHash !== rosterHash) fail("roster_mismatch");
  if (!Array.isArray(confirmations) || confirmations.length !== ids.length)
    fail("membership_unverified");
  const confirmationIds = [];
  for (const confirmation of confirmations) {
    try {
      validateEpochConfirmation(confirmation);
    } catch {
      fail("membership_unverified");
    }
    if (
      confirmation.document_id !== keys.documentId ||
      confirmation.key_version !== epoch ||
      confirmation.roster_hash !== rosterHash ||
      confirmation.plaintext_cutoff_seq !== cutoff ||
      confirmation.plaintext_prefix_digest !== digest
    )
      fail("membership_unverified");
    const valid = await hmacVerify(
      cryptoProvider,
      keys.confirmationKey,
      decodeBase64Url(confirmation.mac, 32, "confirmation.mac"),
      encodeEpochConfirmation({
        document_id: confirmation.document_id,
        key_version: confirmation.key_version,
        device_id: confirmation.device_id,
        public_key: confirmation.public_key,
        context: confirmation.context,
        roster_hash: confirmation.roster_hash,
        plaintext_cutoff_seq: confirmation.plaintext_cutoff_seq,
        plaintext_prefix_digest: confirmation.plaintext_prefix_digest,
      }),
    );
    if (!valid) fail("membership_unverified");
    if (
      confirmationIds.length > 0 &&
      confirmation.device_id <= confirmationIds.at(-1)
    )
      fail("membership_unverified");
    confirmationIds.push(confirmation.device_id);
  }
  if (ids.join() !== confirmationIds.join()) fail("membership_unverified");
  return { memberships, confirmations };
}

async function verifyTransition(
  cryptoProvider,
  {
    documentId,
    transition,
    fromKeys,
    toKeys,
    expectedFrom,
    expectedTo,
    expectedRotationId,
    expectedRosterFrom,
    toDekBytes,
  },
) {
  try {
    validateEpochTransition(transition);
  } catch {
    fail("transition_unverified");
  }
  if (
    transition.document_id !== documentId ||
    transition.from_key_version !== expectedFrom ||
    transition.to_key_version !== expectedTo ||
    (expectedRotationId !== undefined &&
      transition.rotation_id !== expectedRotationId) ||
    (expectedRosterFrom !== undefined &&
      transition.roster_hash_from !== expectedRosterFrom)
  )
    fail("transition_unverified");
  const preimage = encodeEpochTransition({
    document_id: transition.document_id,
    from_key_version: transition.from_key_version,
    to_key_version: transition.to_key_version,
    rotation_id: transition.rotation_id,
    roster_hash_from: transition.roster_hash_from,
    roster_hash_to: transition.roster_hash_to,
    successor_key_commitment: transition.successor_key_commitment,
  });
  const fromValid = await hmacVerify(
    cryptoProvider,
    fromKeys.membershipKey,
    decodeBase64Url(transition.mac_from, 32, "transition.mac_from"),
    preimage,
  );
  const toValid = await hmacVerify(
    cryptoProvider,
    toKeys.membershipKey,
    decodeBase64Url(transition.mac_to, 32, "transition.mac_to"),
    preimage,
  );
  if (!fromValid || !toValid) fail("transition_unverified");
  if (expectedTo > 1 || toDekBytes !== undefined) {
    const commitment = await hmacSign(
      cryptoProvider,
      fromKeys.membershipKey,
      encodeSuccessorKeyCommitment({
        document_id: documentId,
        key_version: expectedTo,
        dek: encodeBase64Url(toDekBytes),
      }),
    );
    if (encodeBase64Url(commitment) !== transition.successor_key_commitment)
      fail("transition_unverified");
  }
  return transition;
}

const ENROLLMENT_SCAN_PAGE = 100;

async function collectPrefix({ syncTransport, documentId, cutoff }, signal) {
  if (cutoff === 0) return [];
  const changeIds = [];
  let cursor = 0;
  let highWater = null;
  let pages = 0;
  while (changeIds.length < cutoff) {
    const result = await syncTransport.pull(documentId, {
      after: cursor,
      limit: ENROLLMENT_SCAN_PAGE,
      signal,
    });
    if (!isRecord(result) || !Array.isArray(result.changes))
      fail("malformed_response");
    if (
      !Number.isSafeInteger(result.cursor) ||
      !Number.isSafeInteger(result.next_cursor)
    )
      fail("malformed_response");
    if (highWater === null) {
      highWater = result.cursor;
      if (highWater < cutoff) fail("plaintext_prefix_mismatch");
    }
    if (result.cursor < highWater) fail("plaintext_prefix_mismatch");
    highWater = Math.max(highWater, result.cursor);
    if (result.next_cursor < cursor) fail("plaintext_prefix_mismatch");
    if (result.next_cursor === cursor && result.has_more === true)
      fail("plaintext_prefix_mismatch");
    for (const change of result.changes) {
      const sequence = change.server_sequence;
      if (!Number.isSafeInteger(sequence)) fail("malformed_response");
      if (sequence > cutoff) {
        if (change.crypto_algorithm === "none")
          fail("plaintext_prefix_mismatch");
        continue;
      }
      if (sequence !== changeIds.length + 1) fail("plaintext_prefix_mismatch");
      if (change.crypto_algorithm !== "none") fail("plaintext_prefix_mismatch");
      changeIds.push(change.change_id);
    }
    cursor = result.next_cursor;
    pages += 1;
    if (changeIds.length === cutoff) break;
    if (result.has_more !== true) fail("plaintext_prefix_mismatch");
    if (pages >= ENROLLMENT_SCAN_MAX_PAGES) fail("plaintext_prefix_mismatch");
  }
  if (changeIds.length !== cutoff) fail("plaintext_prefix_mismatch");
  return changeIds;
}

async function sampleRetainedChanges(
  { crypto: cryptoProvider, syncTransport, documentId, epochs, keysByVersion },
  signal,
) {
  const lowest = new Map();
  let cursor = 0;
  let highWater = null;
  let expected = 1;
  let pages = 0;
  for (;;) {
    const result = await syncTransport.pull(documentId, {
      after: cursor,
      limit: ENROLLMENT_SCAN_PAGE,
      signal,
    });
    if (!isRecord(result) || !Array.isArray(result.changes))
      fail("malformed_response");
    if (
      !Number.isSafeInteger(result.cursor) ||
      !Number.isSafeInteger(result.next_cursor)
    )
      fail("malformed_response");
    if (highWater === null) highWater = result.cursor;
    if (result.cursor < highWater) fail("decrypt_failed");
    highWater = Math.max(highWater, result.cursor);
    if (result.next_cursor < cursor) fail("decrypt_failed");
    if (result.next_cursor === cursor && result.has_more === true)
      fail("decrypt_failed");
    for (const change of result.changes) {
      if (change.server_sequence !== expected) fail("decrypt_failed");
      expected += 1;
      if (
        change.crypto_algorithm === "AES-256-GCM" &&
        !lowest.has(change.key_version)
      )
        lowest.set(change.key_version, change);
    }
    cursor = result.next_cursor;
    pages += 1;
    if (result.has_more !== true) break;
    if (pages >= ENROLLMENT_SCAN_MAX_PAGES) fail("decrypt_failed");
  }
  if (expected - 1 !== highWater) fail("decrypt_failed");
  const automerge = globalThis.Automerge;
  if (typeof automerge?.decodeChange !== "function") fail("decrypt_failed");
  for (const [keyVersion, change] of lowest) {
    if (!epochs.includes(keyVersion)) continue;
    const keys = keysByVersion.get(keyVersion);
    if (!keys) fail("epoch_unknown");
    let plaintext;
    try {
      plaintext = await decryptSessionEnvelope(cryptoProvider, {
        documentHandle: keys.documentHandle,
        keyVersion,
        envelope: change,
      });
    } catch {
      fail("decrypt_failed");
    }
    let decoded;
    try {
      decoded = automerge.decodeChange(plaintext);
    } catch {
      fail("decrypt_failed");
    }
    if (!decoded || decoded.hash !== change.change_id) fail("decrypt_failed");
  }
}

function isRetryableTransportFailure(error) {
  if (error?.status === 0 || error?.status === 429 || error?.status >= 500)
    return true;
  return new Set([
    "timeout",
    "network",
    "offline",
    "rate_limited",
    "unauthorized",
    "recent_auth_required",
    "device_session_invalid",
    "csrf_forbidden",
    "origin_forbidden",
    "temporarily_unavailable",
  ]).has(error?.code);
}

function sameEnvelope(left, right) {
  return (
    left.document_id === right.document_id &&
    left.key_version === right.key_version &&
    left.device_id === right.device_id &&
    left.wrap_algorithm === right.wrap_algorithm &&
    left.suite === right.suite &&
    left.context === right.context &&
    left.sender_device_id === right.sender_device_id &&
    left.sender_public_key?.crv === right.sender_public_key.crv &&
    left.sender_public_key?.x === right.sender_public_key.x &&
    left.sender_public_key?.y === right.sender_public_key.y &&
    left.recipient_device_id === right.recipient_device_id &&
    left.recipient_public_key?.crv === right.recipient_public_key.crv &&
    left.recipient_public_key?.x === right.recipient_public_key.x &&
    left.recipient_public_key?.y === right.recipient_public_key.y &&
    left.ephemeral_public_key?.crv === right.ephemeral_public_key.crv &&
    left.ephemeral_public_key?.x === right.ephemeral_public_key.x &&
    left.ephemeral_public_key?.y === right.ephemeral_public_key.y &&
    left.hkdf_salt === right.hkdf_salt &&
    left.nonce === right.nonce &&
    left.wrapped_key === right.wrapped_key &&
    left.pairing_id === right.pairing_id &&
    left.sas_transcript_binding === right.sas_transcript_binding
  );
}

async function verifyGrantProof({
  crypto: cryptoProvider,
  documentId,
  pairingId,
  pins,
  grant,
  keyMaterial,
  device,
  syncTransport,
  signal,
}) {
  if (!isRecord(grant) || !isRecord(grant.manifest)) fail("grant_unverified");
  let manifest;
  try {
    validateGrant({ manifest: grant.manifest, mac: grant.mac });
    manifest = grant.manifest;
  } catch {
    fail("grant_unverified");
  }
  if (
    !pins?.newDevice ||
    !pins?.trustedDevice ||
    !isRecord(pins.trustedDevice.publicKey)
  )
    fail("grant_unverified");

  // Step 1 and 2: the header must match the pinned ceremony before the
  // manifest's own trusted-key field is allowed to influence any derivation.
  if (
    manifest.document_id !== documentId ||
    manifest.pairing_id !== pairingId ||
    manifest.round !== pins.round ||
    pins.newDevice.commitment === null ||
    manifest.new_device_id !== pins.newDevice.deviceId ||
    manifest.new_public_key.x !== pins.newDevice.publicKey.x ||
    manifest.new_public_key.y !== pins.newDevice.publicKey.y ||
    manifest.trusted_device_id !== pins.trustedDevice.deviceId ||
    manifest.trusted_public_key.x !== pins.trustedDevice.publicKey.x ||
    manifest.trusted_public_key.y !== pins.trustedDevice.publicKey.y ||
    manifest.sas_transcript_binding !== pins.transcriptBinding
  )
    fail("grant_unverified");

  // The grant key comes from the locally pinned trusted static key, not the
  // relay-supplied manifest field that was just compared with it.
  const secrets = await pairingSecrets(cryptoProvider, {
    documentId,
    pairingId,
    devicePrivateKey: device.devicePrivateKey,
    peerPublicKey: pins.trustedDevice.publicKey,
  });
  const macValid = await hmacVerify(
    cryptoProvider,
    secrets.grantKey,
    decodeBase64Url(grant.mac, 32, "grant.mac"),
    encodeGrantManifest(manifest),
  );
  if (!macValid) fail("grant_unverified");

  const baseVersion = manifest.base_key_version;
  if (
    manifest.base_key_version !== keyMaterial.base.key_version ||
    manifest.base_rotation_id !== keyMaterial.base.rotation_id ||
    manifest.base_roster_hash !== keyMaterial.base.roster_hash ||
    manifest.proposed_roster_hash !== keyMaterial.base.proposed_roster_hash
  )
    fail("grant_unverified");

  // Step 3: rebuild every full envelope from the MAC-authenticated manifest
  // header and ordered wrap entries. A redundant wire array is only accepted
  // when it is byte-for-byte equivalent; it is never the source of an unwrap.
  if (manifest.wraps.length !== baseVersion) fail("grant_unverified");
  const authenticatedWraps = new Map();
  for (let index = 0; index < manifest.wraps.length; index += 1) {
    const entry = manifest.wraps[index];
    if (entry.key_version !== index + 1) fail("grant_unverified");
    const wrap = {
      document_id: documentId,
      key_version: entry.key_version,
      device_id: device.deviceId,
      wrap_algorithm: "AES-256-GCM",
      suite: "P-256/HKDF-SHA-256/AES-256-GCM",
      context: "enrollment",
      sender_device_id: manifest.trusted_device_id,
      sender_public_key: manifest.trusted_public_key,
      recipient_device_id: device.deviceId,
      recipient_public_key: manifest.new_public_key,
      ephemeral_public_key: entry.ephemeral_public_key,
      hkdf_salt: entry.hkdf_salt,
      nonce: entry.nonce,
      wrapped_key: entry.wrapped_key,
      pairing_id: pairingId,
      sas_transcript_binding: manifest.sas_transcript_binding,
    };
    try {
      validateKeyEnvelope(wrap);
    } catch {
      fail("grant_unverified");
    }
    if (
      wrap.recipient_public_key.x !== device.publicKey.x ||
      wrap.recipient_public_key.y !== device.publicKey.y ||
      wrap.sender_public_key.x !== pins.trustedDevice.publicKey.x ||
      wrap.sender_public_key.y !== pins.trustedDevice.publicKey.y
    )
      fail("grant_unverified");
    authenticatedWraps.set(entry.key_version, wrap);
  }
  if (keyMaterial.wraps !== undefined) {
    if (!Array.isArray(keyMaterial.wraps)) fail("grant_unverified");
    const supplied = new Map();
    for (const candidate of keyMaterial.wraps) {
      if (!isRecord(candidate) || !Number.isSafeInteger(candidate.key_version))
        fail("grant_unverified");
      if (supplied.has(candidate.key_version)) fail("grant_unverified");
      supplied.set(candidate.key_version, candidate);
    }
    if (supplied.size !== baseVersion) fail("grant_unverified");
    for (const [keyVersion, candidate] of supplied) {
      const expected = authenticatedWraps.get(keyVersion);
      if (!expected || !sameEnvelope(candidate, expected))
        fail("grant_unverified");
    }
  }
  const keysByVersion = new Map();
  const dekByVersion = new Map();
  for (let keyVersion = 1; keyVersion <= baseVersion; keyVersion += 1) {
    const wrap = authenticatedWraps.get(keyVersion);
    if (!wrap) fail("grant_unverified");
    let recovered;
    try {
      recovered = await unwrapEpochDek(cryptoProvider, {
        documentId,
        keyVersion,
        devicePrivateKey: device.devicePrivateKey,
        wrap,
      });
    } catch {
      fail("decrypt_failed");
    }
    keysByVersion.set(keyVersion, { ...recovered, documentId });
    dekByVersion.set(keyVersion, recovered.dekBytes);
  }

  // Step 4 and 5: proposed and base rosters, memberships, and confirmations.
  const proposed = await verifyMembershipSet(cryptoProvider, {
    keys: keysByVersion.get(baseVersion),
    memberships: manifest.memberships,
    rosterHash: manifest.proposed_roster_hash,
    cutoff: manifest.base_confirmations[0].plaintext_cutoff_seq,
    digest: manifest.base_confirmations[0].plaintext_prefix_digest,
    confirmations: manifest.confirmations,
    epoch: baseVersion,
  });
  const baseRosterHash = await sha256Base64Url(
    cryptoProvider,
    encodeRoster({
      document_id: documentId,
      key_version: baseVersion,
      members: manifest.base_memberships.map((record) => ({
        device_id: record.device_id,
        public_key: record.public_key,
        mac: record.mac,
      })),
    }),
  );
  if (baseRosterHash !== manifest.base_roster_hash) fail("roster_mismatch");
  await verifyMembershipSet(cryptoProvider, {
    keys: keysByVersion.get(baseVersion),
    memberships: manifest.base_memberships,
    rosterHash: manifest.base_roster_hash,
    cutoff: manifest.base_confirmations[0].plaintext_cutoff_seq,
    digest: manifest.base_confirmations[0].plaintext_prefix_digest,
    confirmations: manifest.base_confirmations,
    epoch: baseVersion,
  });
  const baseIds = manifest.base_memberships.map((record) => record.device_id);
  const proposedIds = manifest.memberships.map((record) => record.device_id);
  if (proposedIds.length !== baseIds.length + 1) fail("membership_unverified");
  let added = 0;
  for (const record of manifest.base_memberships) {
    const candidate = manifest.memberships.find(
      (row) => row.device_id === record.device_id,
    );
    if (!candidate || JSON.stringify(candidate) !== JSON.stringify(record))
      fail("membership_unverified");
  }
  const own = manifest.memberships.filter(
    (record) => record.device_id === device.deviceId,
  );
  if (own.length !== 1) fail("membership_unverified");
  if (
    own[0].role !== "enrolled" ||
    own[0].approver_device_id !== manifest.trusted_device_id ||
    own[0].pairing_id !== pairingId ||
    own[0].public_key.x !== device.publicKey.x ||
    own[0].public_key.y !== device.publicKey.y
  )
    fail("membership_unverified");
  for (const record of manifest.memberships)
    if (!baseIds.includes(record.device_id)) added += 1;
  if (added !== 1) fail("membership_unverified");
  const cutoff = manifest.base_confirmations[0].plaintext_cutoff_seq;
  const digest = manifest.base_confirmations[0].plaintext_prefix_digest;
  if (
    proposed.confirmations.length !== manifest.memberships.length ||
    manifest.confirmations.some(
      (record) =>
        record.context !== "enrollment" ||
        record.plaintext_cutoff_seq !== cutoff ||
        record.plaintext_prefix_digest !== digest,
    )
  )
    fail("membership_unverified");

  // Step 6: the entering base transition.
  if (baseVersion === 1) {
    if (
      !Array.isArray(manifest.base_transition) ||
      manifest.base_transition.length !== 0
    )
      fail("transition_unverified");
  } else {
    await verifyTransition(cryptoProvider, {
      documentId,
      transition: manifest.base_transition,
      fromKeys: keysByVersion.get(baseVersion - 1),
      toKeys: keysByVersion.get(baseVersion),
      expectedFrom: baseVersion - 1,
      expectedTo: baseVersion,
      expectedRotationId: manifest.base_rotation_id,
      toDekBytes: dekByVersion.get(baseVersion),
    });
  }

  // Step 7: every closed historical epoch and its entering transition.
  const historical = new Map();
  for (const epoch of keyMaterial.epochs) {
    if (historical.has(epoch.key_version)) fail("transition_unverified");
    historical.set(epoch.key_version, epoch);
  }
  if (historical.size !== baseVersion - 1) fail("transition_unverified");
  const historicalMemberships = new Map();
  const historicalConfirmations = new Map();
  const historicalTransitions = new Map();
  for (const record of keyMaterial.memberships) {
    const list = historicalMemberships.get(record.key_version) ?? [];
    list.push(record);
    historicalMemberships.set(record.key_version, list);
  }
  for (const record of keyMaterial.confirmations) {
    const list = historicalConfirmations.get(record.key_version) ?? [];
    list.push(record);
    historicalConfirmations.set(record.key_version, list);
  }
  for (const record of keyMaterial.transitions) {
    historicalTransitions.set(record.to_key_version, record);
  }
  for (let keyVersion = 1; keyVersion < baseVersion; keyVersion += 1) {
    const epoch = historical.get(keyVersion);
    if (!epoch || epoch.closed_at === null) fail("transition_unverified");
    const keys = keysByVersion.get(keyVersion);
    if (!keys) fail("epoch_unknown");
    await verifyMembershipSet(cryptoProvider, {
      keys,
      memberships: historicalMemberships.get(keyVersion) ?? [],
      rosterHash: epoch.roster_hash,
      cutoff,
      digest,
      confirmations: historicalConfirmations.get(keyVersion) ?? [],
      epoch: keyVersion,
    });
    if (
      epoch.roster_hash !==
      (await sha256Base64Url(
        cryptoProvider,
        encodeRoster({
          document_id: documentId,
          key_version: keyVersion,
          members: (historicalMemberships.get(keyVersion) ?? []).map(
            (record) => ({
              device_id: record.device_id,
              public_key: record.public_key,
              mac: record.mac,
            }),
          ),
        }),
      ))
    )
      fail("transition_unverified");
    if (keyVersion > 1) {
      const transition = historicalTransitions.get(keyVersion);
      if (!transition) fail("transition_unverified");
      await verifyTransition(cryptoProvider, {
        documentId,
        transition,
        fromKeys: keysByVersion.get(keyVersion - 1),
        toKeys: keys,
        expectedFrom: keyVersion - 1,
        expectedTo: keyVersion,
        expectedRosterFrom: historical.get(keyVersion - 1)?.roster_hash,
        toDekBytes: dekByVersion.get(keyVersion),
      });
    }
  }

  if (
    baseVersion > 1 &&
    manifest.base_transition.roster_hash_from !==
      historical.get(baseVersion - 1)?.roster_hash
  )
    fail("transition_unverified");

  // Step 8: the sealed prefix from the authenticated base values.
  const prefix = await collectPrefix(
    {
      syncTransport,
      documentId,
      cutoff,
    },
    signal,
  );
  const prefixDigest = await sealedPrefixDigest(cryptoProvider, {
    documentId,
    cutoff,
    changeIds: prefix,
  });
  if (prefixDigest !== digest) fail("plaintext_prefix_mismatch");

  // Step 9: our own confirmation (the empty-log proof) and one retained change
  // per transferred epoch that still has one.
  const ownConfirmation = manifest.confirmations.find(
    (record) => record.device_id === device.deviceId,
  );
  if (
    !ownConfirmation ||
    ownConfirmation.roster_hash !== manifest.proposed_roster_hash ||
    ownConfirmation.plaintext_cutoff_seq !== cutoff ||
    ownConfirmation.plaintext_prefix_digest !== digest
  )
    fail("membership_unverified");
  await sampleRetainedChanges(
    {
      crypto: cryptoProvider,
      syncTransport,
      documentId,
      epochs: [...keysByVersion.keys()],
      keysByVersion,
    },
    signal,
  );

  for (const dek of dekByVersion.values())
    if (dek instanceof Uint8Array) dek.fill(0);
  return {
    keyVersion: baseVersion,
    keys: keysByVersion.get(baseVersion),
    keysByVersion,
    wraps: authenticatedWraps,
    rosterHash: manifest.proposed_roster_hash,
    cutoff,
    digest,
    memberships: proposed.memberships,
    confirmations: proposed.confirmations,
  };
}

// ---------------------------------------------------------------------------
// Coordinator
// ---------------------------------------------------------------------------

function samePublicKey(left, right) {
  return (
    left?.crv === right?.crv && left?.x === right?.x && left?.y === right?.y
  );
}

function isTerminalServerState(error) {
  return new Set([
    "pairing_expired",
    "pairing_replayed",
    "attempts_exceeded",
    "not_found",
    "device_revoked",
  ]).has(error?.code);
}

function isTerminalCancelState(state) {
  return new Set(["canceled", "failed", "expired", "failed_attempts"]).has(
    state,
  );
}

export function createEnrollmentCoordinator({
  scope: scopeInput,
  crypto: cryptoProvider = globalThis.crypto,
  indexedDB = globalThis.indexedDB,
  deviceStore,
  transport,
  keyState = null,
  syncTransport = null,
  verifySession = null,
  fence = null,
  requestRecentAuth = null,
  locks = globalThis.navigator?.locks,
  authLock = "tanikun-auth-v1",
  sweepIntervalMs = 30_000,
  now = Date.now,
  store: providedStore = null,
} = {}) {
  if (!cryptoProvider?.subtle) fail("crypto_unavailable");
  const scope = normalizeScope(scopeInput);
  if (!deviceStore) fail("invalid_device_store");
  if (!transport) fail("invalid_pairing_transport");
  const grants =
    providedStore ??
    createE2eeStore({ indexedDB, crypto: cryptoProvider, now });
  let active = null;
  let generation = 0;
  let disposed = false;
  // Startup cleanup takes the same per-device lock as every ceremony write.
  // The lock call is direct here so it cannot await its own readiness promise.
  const readyPromise = (async () => {
    try {
      const material = await deviceMaterial();
      const run = async () => {
        if (disposed) return;
        await sweepExpiredUnlocked();
      };
      if (locks?.request)
        await locks.request(
          lockName(PAIRING_LOCK_PREFIX, scope, `:${material.deviceId}`),
          { mode: "exclusive" },
          run,
        );
      else await run();
    } catch {
      // Cleanup is opportunistic; a failed startup sweep leaves the
      // coordinator usable and the next timer/method retries.
    }
  })();
  const expiryTimer =
    typeof globalThis.setInterval === "function"
      ? globalThis.setInterval(() => {
          void withDeviceLock(() => sweepExpiredUnlocked(), {
            authorize: false,
          }).catch(() => {});
        }, sweepIntervalMs)
      : null;

  async function expireLocally(pin) {
    const record = await recordCancelIntent(pin.pairingId, pin, "user_cancel");
    await reconcileCancel(record);
  }

  async function sweepExpiredUnlocked() {
    const pin = await readPin();
    if (pin && pin.expiresAt <= now()) {
      await expireLocally(pin);
      return;
    }
    if (pin) {
      const draft = await grants.readGrant(scope, pin.pairingId);
      if (draft && draft.expiresAt <= now()) await expireLocally(pin);
    }
    const cancel = await grants.readCancel(scope);
    if (cancel) await reconcileCancel(cancel);
  }

  async function recheck() {
    if (verifySession) await verifySession();
    if (fence) await fence();
  }

  async function withDeviceLock(operation, { authorize = true } = {}) {
    if (disposed) fail("aborted");
    const operationGeneration = generation;
    // Await readiness BEFORE requesting the shared lock so the startup sweep
    // can never wait for a method that is itself waiting for the startup sweep.
    await readyPromise;
    if (disposed || operationGeneration !== generation) fail("aborted");
    const material = await deviceMaterial();
    const run = async () => {
      if (disposed || operationGeneration !== generation) fail("aborted");
      if (authorize) {
        await recheck();
        if (disposed || operationGeneration !== generation) fail("aborted");
      }
      return operation(operationGeneration);
    };
    if (locks?.request)
      return locks.request(
        lockName(PAIRING_LOCK_PREFIX, scope, `:${material.deviceId}`),
        { mode: "exclusive" },
        run,
      );
    return run();
  }

  async function withDurableFence(currentGeneration, operation) {
    const run = async () => {
      if (fence) await fence();
      if (currentGeneration !== generation) fail("aborted");
      return operation();
    };
    if (locks?.request)
      return locks.request(authLock, { mode: "exclusive" }, run);
    return run();
  }

  async function deviceMaterial() {
    const material = await deviceStore.readDeviceKeyMaterial(scope);
    if (!material) fail("device_missing");
    return material;
  }

  async function readPin() {
    return grants.readPairingPin(scope);
  }

  async function clearCeremony(pairingId, round = null) {
    const pin = await readPin();
    if (pin && pin.pairingId !== pairingId) return;
    if (pin && round !== null && pin.round !== round) return;
    await grants.clearPairingPin(scope);
    if (pairingId) {
      await grants.clearGrant(scope, pairingId);
      await grants.clearApproval(scope, pairingId);
    }
  }

  async function assertLivePin(pin) {
    if (!pin) fail("pairing_expired");
    if (pin.expiresAt <= now()) {
      await burnGrantFailure(pin.pairingId, pin, "user_cancel");
      fail("pairing_expired");
    }
  }

  async function pairingStatus(pairingId) {
    const response = await transport.status(scope.documentId, pairingId);
    if (!isRecord(response?.pairing)) fail("malformed_response");
    return response;
  }

  async function resolveRound(pairingId, pin) {
    const status = await pairingStatus(pairingId);
    if (
      status.pairing.document_id !== scope.documentId ||
      status.pairing.pairing_id !== pairingId
    )
      return { reset: null, status, mismatch: true };
    if (status.last_reset) {
      if (
        status.last_reset.to_round !== status.pairing.round ||
        status.last_reset.from_round !== status.pairing.round - 1
      )
        return { reset: null, status, resetMismatch: true };
      if (
        status.last_reset.from_round === pin.round &&
        status.last_reset.to_round === status.pairing.round &&
        status.pairing.round === pin.round + 1
      ) {
        let validParticipants = false;
        try {
          validParticipants =
            status.pairing.new_device_id === pin.newDevice.deviceId &&
            isRecord(status.new_device?.public_key) &&
            samePublicKey(
              status.new_device.public_key,
              pin.newDevice.publicKey,
            ) &&
            (pin.trustedDevice === null ||
              (status.pairing.trusted_device_id ===
                pin.trustedDevice.deviceId &&
                isRecord(status.trusted_device?.public_key) &&
                samePublicKey(
                  status.trusted_device.public_key,
                  pin.trustedDevice.publicKey,
                )));
        } catch {
          validParticipants = false;
        }
        if (!validParticipants)
          return { reset: null, status, resetMismatch: true };
        await grants.writeReset(scope, {
          version: RECORD_VERSION,
          pairingId,
          fromRound: pin.round,
          toRound: status.pairing.round,
          newDeviceId: status.pairing.new_device_id,
          newPublicKey: status.new_device?.public_key ?? null,
          trustedDeviceId: status.pairing.trusted_device_id,
          trustedPublicKey: status.trusted_device?.public_key ?? null,
          rejectId: status.last_reset.reject_id,
          observedAt: now(),
        });
        await clearCeremony(pairingId, pin.round);
        return { reset: status.last_reset, status };
      }
    }
    if (status.pairing.round !== pin.round)
      return { reset: null, status, stale: true };
    return { reset: null, status };
  }

  // Every status response is compared with the pinned tuple before any reveal
  // or display value is trusted. The peer device identifier is re-derived from
  // the advertised key for both roles.
  async function statusMatchesPins(pin, response, device) {
    const status = response?.pairing;
    if (
      !isRecord(status) ||
      status.document_id !== scope.documentId ||
      status.pairing_id !== pin.pairingId ||
      status.round !== pin.round ||
      status.new_device_id !== pin.newDevice.deviceId
    )
      return false;
    const newKey = response.new_device?.public_key;
    if (!isRecord(newKey) || !samePublicKey(newKey, pin.newDevice.publicKey))
      return false;
    if ((await deriveDeviceId(cryptoProvider, newKey)) !== status.new_device_id)
      return false;
    if (
      status.new_commitment !== null &&
      status.new_commitment !== pin.newDevice.commitment
    )
      return false;
    if (pin.role === "trusted") {
      if (
        status.trusted_device_id !== pin.trustedDevice.deviceId ||
        status.trusted_commitment !== pin.trustedDevice.commitment
      )
        return false;
      const ownKey = response.trusted_device?.public_key;
      return isRecord(ownKey) && samePublicKey(ownKey, device.publicKey);
    }
    if (status.trusted_device_id === null) return true;
    const trustedKey = response.trusted_device?.public_key;
    if (
      !isRecord(trustedKey) ||
      (await deriveDeviceId(cryptoProvider, trustedKey)) !==
        status.trusted_device_id
    )
      return false;
    if (!pin.trustedDevice) return true;
    return (
      status.trusted_device_id === pin.trustedDevice.deviceId &&
      samePublicKey(trustedKey, pin.trustedDevice.publicKey) &&
      status.trusted_commitment === pin.trustedDevice.commitment
    );
  }

  async function recordCancelIntent(pairingId, pin, reason) {
    if (!pin) return null;
    const record = {
      version: RECORD_VERSION,
      pairingId,
      round: pin.round,
      reason,
      createdAt: now(),
    };
    await grants.writeCancel(scope, record);
    return record;
  }

  async function reconcileCancel(record) {
    if (!record) return;
    const pin = await readPin();
    if (pin && pin.pairingId !== record.pairingId) {
      await grants.clearGrant(scope, record.pairingId);
      await grants.clearApproval(scope, record.pairingId);
      return;
    }
    if (pin && pin.round > record.round) return;
    if (pin && pin.round === record.round) {
      await clearCeremony(pin.pairingId, pin.round);
      return;
    }
    const reset = await grants.readReset(scope);
    if (
      reset &&
      reset.pairingId === record.pairingId &&
      reset.toRound > record.round
    )
      return;
    await grants.clearGrant(scope, record.pairingId);
    await grants.clearApproval(scope, record.pairingId);
  }

  async function burnSasMismatch(pairingId, pin) {
    const record = await recordCancelIntent(pairingId, pin, "sas_mismatch");
    await reconcileCancel(record);
    await clearCeremony(pairingId, pin?.round);
    const confirmed = await cancelRound(pairingId, pin, "sas_mismatch");
    if (confirmed) await grants.clearCancel(scope);
    fail("sas_mismatch");
  }

  async function verifyPeerCommitment(pin, peer, revealedNonce) {
    const expected = await commitmentFor(cryptoProvider, {
      document_id: scope.documentId,
      pairing_id: pin.pairingId,
      role: peer.role,
      device_id: peer.deviceId,
      public_key: peer.publicKey,
      nonce: revealedNonce,
    });
    if (expected !== peer.commitment) fail("sas_mismatch");
    const pinned = JSON.stringify([
      pin.pairingId,
      pin.round,
      pin.role,
      peer.role,
      peer.deviceId,
      peer.publicKey.crv,
      peer.publicKey.x,
      peer.publicKey.y,
      peer.commitment,
    ]);
    if (peer.pinnedTuple !== undefined && pinned !== peer.pinnedTuple)
      fail("sas_mismatch");
    return expected;
  }

  async function cancelRound(pairingId, pin, reason) {
    if (!pin) return true;
    try {
      const response = await transport.cancel(scope.documentId, pairingId, {
        expected_round: pin.round,
        reason,
      });
      const state = response?.pairing?.state ?? response?.status;
      return isTerminalCancelState(state);
    } catch (error) {
      // A burn is tied to the round that failed. A stale result means that
      // round is already gone, so do not retarget a newer live round.
      if (error?.code === "pairing_round_stale") return true;
      if (isTerminalServerState(error)) return true;
      return false;
    }
  }

  async function clearResetFor(record) {
    const reset = await grants.readReset(scope);
    if (
      reset &&
      reset.pairingId === record.pairingId &&
      reset.toRound <= record.round
    )
      await grants.clearReset(scope);
  }

  async function attemptCancel(record) {
    await reconcileCancel(record);
    try {
      const response = await transport.cancel(
        scope.documentId,
        record.pairingId,
        {
          expected_round: record.round,
          reason: record.reason,
        },
      );
      const state = response?.pairing?.state ?? response?.status;
      if (!isTerminalCancelState(state)) return { confirmed: false, response };
      await grants.clearCancel(scope);
      await clearResetFor(record);
      return { confirmed: true, response };
    } catch (error) {
      if (isTerminalServerState(error)) {
        await grants.clearCancel(scope);
        await clearResetFor(record);
        return { confirmed: true, response: null };
      }
      return { confirmed: false, error };
    }
  }

  async function resolveCancelTarget(pairingId) {
    const pin = await readPin();
    if (pin && pin.pairingId === pairingId) {
      const observed = await resolveRound(pairingId, pin);
      if (observed.resetMismatch || observed.stale) fail("pairing_round_stale");
      if (observed.mismatch) await burnSasMismatch(pairingId, pin);
      if (!observed.reset) return pin.round;
    }
    const reset = await grants.readReset(scope);
    if (reset && reset.pairingId === pairingId) return reset.toRound;
    return null;
  }

  async function retryStaleCancel(record) {
    const response = await pairingStatus(record.pairingId);
    const status = response.pairing;
    if (
      status.document_id !== scope.documentId ||
      status.pairing_id !== record.pairingId
    )
      return { confirmed: false, error: { code: "pairing_round_stale" } };
    if (isTerminalCancelState(status.state)) {
      await grants.clearCancel(scope);
      await clearResetFor({ ...record, round: status.round });
      return { confirmed: true, response: { status: status.state } };
    }
    if (!Number.isSafeInteger(status.round))
      return { confirmed: false, error: { code: "malformed_response" } };
    const next = await recordCancelIntent(
      record.pairingId,
      { pairingId: record.pairingId, round: status.round },
      record.reason,
    );
    return attemptCancel(next);
  }

  async function flushCancel() {
    const record = await grants.readCancel(scope);
    if (!record) return true;
    let outcome = await attemptCancel(record);
    if (!outcome.confirmed && outcome.error?.code === "pairing_round_stale") {
      if (record.reason === "user_cancel")
        outcome = await retryStaleCancel(record);
      else {
        // A cryptographic burn belongs to the round that failed; never
        // retarget it at a newer live round.
        await grants.clearCancel(scope);
        return true;
      }
    }
    return outcome.confirmed;
  }

  async function persistPin(pin) {
    if (pin.expiresAt <= now()) {
      await burnGrantFailure(pin.pairingId, pin, "user_cancel");
      fail("pairing_expired");
    }
    await grants.writePairingPin(scope, pin);
  }

  async function burnGrantFailure(pairingId, pin, reason = "grant_unverified") {
    // The durable retry record is written before the first network wait. The
    // pin and staged grant are dropped immediately so neither consent nor a
    // provisional wrap can be used while cancellation is pending.
    const record = await recordCancelIntent(pairingId, pin, reason);
    await reconcileCancel(record);
    await clearCeremony(pairingId, pin?.round);
    const confirmed = await cancelRound(pairingId, pin, reason);
    if (confirmed) await grants.clearCancel(scope);
  }

  async function settleApprovalError(error, pin, observedState) {
    const ambiguous =
      error?.status === 0 ||
      error?.status >= 500 ||
      error?.code === "timeout" ||
      error?.code === "network" ||
      error?.code === "malformed_response" ||
      error?.code === "rate_limited" ||
      error?.code === "unauthorized" ||
      error?.code === "recent_auth_required" ||
      error?.code === "device_session_invalid";
    if (ambiguous) return error;
    if (error?.code === "key_state_conflict") {
      if (observedState === "approved" || observedState === "activated")
        await clearCeremony(pin.pairingId, pin.round);
      else await burnGrantFailure(pin.pairingId, pin, "user_cancel");
    } else if (
      error?.code === "pairing_expired" ||
      error?.code === "pairing_replayed"
    ) {
      await clearCeremony(pin.pairingId, pin.round);
    } else {
      await burnGrantFailure(pin.pairingId, pin, "grant_unverified");
    }
    return error;
  }

  async function revealOwn({ pin, device, peer }) {
    const secrets = await pairingSecrets(cryptoProvider, {
      documentId: scope.documentId,
      pairingId: pin.pairingId,
      devicePrivateKey: device.devicePrivateKey,
      peerPublicKey: peer.publicKey,
    });
    const role = pin.role;
    const record = {
      document_id: scope.documentId,
      pairing_id: pin.pairingId,
      role,
      device_id: device.deviceId,
      nonce: pin.ownNonce,
    };
    await transport.reveal(scope.documentId, pin.pairingId, {
      expected_round: pin.round,
      nonce: pin.ownNonce,
      reveal_mac: await revealMacFor(cryptoProvider, secrets.sasKey, record),
    });
    pin.ownRevealed = true;
    await persistPin(pin);
  }

  return {
    scope,

    async reserveAsNewDevice(signal) {
      if (signal?.aborted) fail("aborted");
      const device = await deviceMaterial();
      return withDeviceLock(async () => {
        if (!(await flushCancel())) fail("temporarily_unavailable");
        const existing = await readPin();
        if (existing) {
          if (existing.expiresAt > now()) fail("pairing_replayed");
          await clearCeremony(existing.pairingId);
        }
        await grants.clearReset(scope);
        const response = await transport.reserve(scope.documentId);
        if (!isRecord(response?.pairing)) fail("malformed_response");
        const pairingId = response.pairing.pairing_id;
        const round = response.pairing.round;
        const expiresAt = Number.isSafeInteger(response.pairing.expires_at)
          ? Math.min(response.pairing.expires_at, now() + ENROLLMENT_EXPIRY_MS)
          : now() + ENROLLMENT_EXPIRY_MS;
        const nonce = randomBytes(cryptoProvider, 32);
        const ownNonce = encodeBase64Url(nonce);
        const commitment = await commitmentFor(cryptoProvider, {
          document_id: scope.documentId,
          pairing_id: pairingId,
          role: "new",
          device_id: device.deviceId,
          public_key: device.publicKey,
          nonce: ownNonce,
        });
        const pin = {
          version: RECORD_VERSION,
          pairingId,
          round,
          role: "new",
          documentId: scope.documentId,
          ownNonce,
          ownCommitment: commitment,
          ownRevealed: false,
          newDevice: {
            deviceId: device.deviceId,
            publicKey: device.publicKey,
            commitment,
            confirmNonce: null,
          },
          trustedDevice: null,
          localConfirmed: false,
          transcriptBinding: null,
          expiresAt,
          state: "new_committed",
        };
        try {
          await transport.commit(scope.documentId, pairingId, {
            expected_round: round,
            commitment,
          });
        } catch (error) {
          if (
            error?.code === "pairing_round_stale" ||
            error?.code === "pairing_expired"
          )
            throw error;
          if (isRetryableTransportFailure(error)) {
            await clearCeremony(pairingId, pin.round);
            throw error;
          }
          await burnSasMismatch(pairingId, pin);
        }
        await persistPin(pin);
        return {
          pairingId,
          round,
          commitment,
          expiresAt,
        };
      });
    },

    // A human rejection returns the pairing to a fresh `reserved` round under
    // the same identifier. After the peer observes `last_reset` and clears its
    // pins, the new device starts the next round with fresh nonces and
    // commitments; the previous round's gate can never unlock the new one.
    async continueRoundAsNewDevice(pairingId) {
      const device = await deviceMaterial();
      return withDeviceLock(async () => {
        const existingPin = await readPin();
        const observedReset = await grants.readReset(scope);
        const expected =
          existingPin && existingPin.pairingId === pairingId
            ? {
                fromRound: existingPin.round,
                newDeviceId: existingPin.newDevice.deviceId,
                newPublicKey: existingPin.newDevice.publicKey,
                trustedDeviceId: existingPin.trustedDevice?.deviceId ?? null,
                trustedPublicKey: existingPin.trustedDevice?.publicKey ?? null,
              }
            : observedReset && observedReset.pairingId === pairingId
              ? {
                  fromRound: observedReset.fromRound,
                  newDeviceId: observedReset.newDeviceId,
                  newPublicKey: observedReset.newPublicKey,
                  trustedDeviceId: observedReset.trustedDeviceId,
                  trustedPublicKey: observedReset.trustedPublicKey,
                }
              : null;
        if (!expected) fail("pairing_expired");
        const response = await pairingStatus(pairingId);
        const status = response.pairing;
        if (status.state === "failed_attempts") fail("attempts_exceeded");
        if (status.state === "failed" || status.state === "canceled")
          fail("pairing_replayed");
        const newDevicePublicKey = response.new_device?.public_key;
        let validIdentity = false;
        try {
          validIdentity =
            status.document_id === scope.documentId &&
            status.pairing_id === pairingId &&
            status.state === "reserved" &&
            status.round === expected.fromRound + 1 &&
            status.new_device_id === expected.newDeviceId &&
            isRecord(newDevicePublicKey) &&
            isRecord(expected.newPublicKey) &&
            samePublicKey(newDevicePublicKey, expected.newPublicKey) &&
            (await deriveDeviceId(cryptoProvider, newDevicePublicKey)) ===
              status.new_device_id &&
            response.last_reset !== null &&
            response.last_reset.from_round === expected.fromRound &&
            response.last_reset.to_round === status.round &&
            (observedReset === null ||
              response.last_reset.reject_id === observedReset.rejectId) &&
            (expected.trustedDeviceId === null ||
              (status.trusted_device_id === expected.trustedDeviceId &&
                isRecord(response.trusted_device?.public_key) &&
                isRecord(expected.trustedPublicKey) &&
                samePublicKey(
                  response.trusted_device.public_key,
                  expected.trustedPublicKey,
                )));
        } catch {
          validIdentity = false;
        }
        if (!validIdentity) {
          fail("pairing_round_stale");
        }
        const nonce = randomBytes(cryptoProvider, 32);
        const ownNonce = encodeBase64Url(nonce);
        const commitment = await commitmentFor(cryptoProvider, {
          document_id: scope.documentId,
          pairing_id: pairingId,
          role: "new",
          device_id: device.deviceId,
          public_key: device.publicKey,
          nonce: ownNonce,
        });
        const pin = {
          version: RECORD_VERSION,
          pairingId,
          round: status.round,
          role: "new",
          documentId: scope.documentId,
          ownNonce,
          ownCommitment: commitment,
          ownRevealed: false,
          newDevice: {
            deviceId: device.deviceId,
            publicKey: device.publicKey,
            commitment,
            confirmNonce: null,
          },
          trustedDevice: null,
          localConfirmed: false,
          transcriptBinding: null,
          expiresAt: Math.min(status.expires_at, now() + ENROLLMENT_EXPIRY_MS),
          state: "new_committed",
        };
        await grants.clearGrant(scope, pairingId);
        await transport.commit(scope.documentId, pairingId, {
          expected_round: status.round,
          commitment,
        });
        await persistPin(pin);
        await grants.clearReset(scope);
        return { pairingId, round: status.round, commitment };
      });
    },

    async joinAsTrustedDevice(pairingId, { rejectId = null } = {}) {
      const device = await deviceMaterial();
      return withDeviceLock(async () => {
        if (!(await flushCancel())) fail("temporarily_unavailable");
        const response = await pairingStatus(pairingId);
        const status = response.pairing;
        if (status.document_id !== scope.documentId)
          await burnSasMismatch(pairingId, { round: status.round });
        const newDevicePublicKey = response.new_device?.public_key;
        let validNewDevice = false;
        try {
          validNewDevice =
            isRecord(newDevicePublicKey) &&
            (await deriveDeviceId(cryptoProvider, newDevicePublicKey)) ===
              status.new_device_id;
        } catch {
          validNewDevice = false;
        }
        if (!validNewDevice)
          await burnSasMismatch(pairingId, { round: status.round });
        if (status.new_commitment === null) fail("malformed_request");
        if (
          status.trusted_device_id !== null &&
          status.trusted_device_id !== device.deviceId
        )
          await burnSasMismatch(pairingId, { round: status.round });
        const nonce = randomBytes(cryptoProvider, 32);
        const ownNonce = encodeBase64Url(nonce);
        const commitment = await commitmentFor(cryptoProvider, {
          document_id: scope.documentId,
          pairing_id: pairingId,
          role: "trusted",
          device_id: device.deviceId,
          public_key: device.publicKey,
          nonce: ownNonce,
        });
        const pin = {
          version: RECORD_VERSION,
          pairingId,
          round: status.round,
          role: "trusted",
          documentId: scope.documentId,
          ownNonce,
          ownCommitment: commitment,
          ownRevealed: false,
          newDevice: {
            deviceId: status.new_device_id,
            publicKey: newDevicePublicKey,
            commitment: status.new_commitment,
            confirmNonce: status.new_nonce ?? null,
            pinnedTuple: JSON.stringify([
              pairingId,
              status.round,
              "trusted",
              "new",
              status.new_device_id,
              newDevicePublicKey.crv,
              newDevicePublicKey.x,
              newDevicePublicKey.y,
              status.new_commitment,
            ]),
          },
          trustedDevice: {
            deviceId: device.deviceId,
            publicKey: device.publicKey,
            commitment,
            confirmNonce: null,
            pinnedTuple: JSON.stringify([
              pairingId,
              status.round,
              "trusted",
              "new",
              status.new_device_id,
              newDevicePublicKey.crv,
              newDevicePublicKey.x,
              newDevicePublicKey.y,
              status.new_commitment,
            ]),
          },
          localConfirmed: false,
          transcriptBinding: null,
          expiresAt: Math.min(status.expires_at, now() + ENROLLMENT_EXPIRY_MS),
          state: "trusted_committed",
          rejectId,
        };
        try {
          await transport.commit(scope.documentId, pairingId, {
            expected_round: status.round,
            commitment,
          });
        } catch (error) {
          if (
            error?.code === "pairing_round_stale" ||
            error?.code === "pairing_expired"
          )
            throw error;
          if (isRetryableTransportFailure(error)) {
            await clearCeremony(pairingId, pin.round);
            throw error;
          }
          await burnSasMismatch(pairingId, pin);
        }
        await persistPin(pin);
        const after = await pairingStatus(pairingId);
        let matches = false;
        try {
          matches = await statusMatchesPins(pin, after, device);
        } catch {
          matches = false;
        }
        if (!matches) await burnSasMismatch(pairingId, pin);
        if (
          after.pairing.state === "trusted_committed" &&
          after.pairing.new_nonce !== null &&
          after.pairing.new_reveal_mac !== null
        ) {
          // The local transcript uses this device's own committed nonce; only
          // the peer value comes from the relay.
          pin.trustedDevice.confirmNonce = pin.ownNonce;
          pin.newDevice.confirmNonce = after.pairing.new_nonce;
          try {
            const secrets = await pairingSecrets(cryptoProvider, {
              documentId: scope.documentId,
              pairingId,
              devicePrivateKey: device.devicePrivateKey,
              peerPublicKey: newDevicePublicKey,
            });
            await transport.reveal(scope.documentId, pairingId, {
              expected_round: pin.round,
              nonce: ownNonce,
              reveal_mac: await revealMacFor(cryptoProvider, secrets.sasKey, {
                document_id: scope.documentId,
                pairing_id: pairingId,
                role: "trusted",
                device_id: device.deviceId,
                nonce: ownNonce,
              }),
            });
          } catch (error) {
            if (
              isRetryableTransportFailure(error) ||
              error?.code === "pairing_round_stale" ||
              error?.code === "pairing_expired"
            )
              throw error;
            await burnSasMismatch(pairingId, pin);
          }
          pin.ownRevealed = true;
          await persistPin(pin);
        }
        return { pairingId, round: pin.round, commitment };
      });
    },

    async readSas(pairingId) {
      const device = await deviceMaterial();
      return withDeviceLock(async () => {
        let pin = await readPin();
        if (!pin || pin.pairingId !== pairingId) {
          pin = null;
          fail("pairing_expired");
        }
        await assertLivePin(pin);
        const observed = await resolveRound(pairingId, pin);
        if (observed.reset) return { kind: "reset", reset: observed.reset };
        if (observed.resetMismatch) fail("pairing_round_stale");
        if (observed.stale) fail("pairing_round_stale");
        if (observed.mismatch) await burnSasMismatch(pairingId, pin);
        const status = observed.status.pairing;
        if (
          status.state === "failed" ||
          status.state === "canceled" ||
          status.state === "failed_attempts" ||
          status.state === "expired"
        ) {
          await clearCeremony(pairingId, pin.round);
          if (status.state === "failed_attempts") fail("attempts_exceeded");
          if (status.state === "expired") fail("pairing_expired");
          fail("pairing_replayed");
        }
        let matches = false;
        try {
          matches = await statusMatchesPins(pin, observed.status, device);
        } catch {
          matches = false;
        }
        if (!matches) await burnSasMismatch(pairingId, pin);
        if (
          pin.role === "new" &&
          status.trusted_commitment !== null &&
          pin.trustedDevice === null
        ) {
          const trustedPublicKey = observed.status.trusted_device?.public_key;
          if (!isRecord(trustedPublicKey))
            await burnSasMismatch(pairingId, pin);
          pin.trustedDevice = {
            deviceId: status.trusted_device_id,
            publicKey: trustedPublicKey,
            commitment: status.trusted_commitment,
            confirmNonce: status.trusted_nonce ?? null,
            pinnedTuple: JSON.stringify([
              pairingId,
              pin.round,
              "new",
              "trusted",
              status.trusted_device_id,
              trustedPublicKey.crv,
              trustedPublicKey.x,
              trustedPublicKey.y,
              status.trusted_commitment,
            ]),
          };
          await persistPin(pin);
        }
        if (pin.role === "new") {
          if (!pin.trustedDevice) return { kind: "waiting" };
          if (
            status.trusted_commitment !== null &&
            status.trusted_commitment !== pin.trustedDevice.commitment
          )
            await burnSasMismatch(pairingId, pin);
          if (status.state === "trusted_committed" && !pin.ownRevealed) {
            try {
              await revealOwn({ pin, device, peer: pin.trustedDevice });
            } catch (error) {
              if (
                isRetryableTransportFailure(error) ||
                error?.code === "pairing_round_stale" ||
                error?.code === "pairing_expired"
              )
                throw error;
              await burnSasMismatch(pairingId, pin);
            }
          }
        } else {
          if (
            status.new_commitment !== null &&
            status.new_commitment !== pin.newDevice.commitment
          )
            await burnSasMismatch(pairingId, pin);
          if (status.state === "trusted_committed" && !pin.ownRevealed) {
            try {
              await revealOwn({ pin, device, peer: pin.newDevice });
            } catch (error) {
              if (
                isRetryableTransportFailure(error) ||
                error?.code === "pairing_round_stale" ||
                error?.code === "pairing_expired"
              )
                throw error;
              await burnSasMismatch(pairingId, pin);
            }
          }
        }
        if (status.state !== "revealed" && status.state !== "approved")
          return { kind: "waiting" };
        if (
          status.new_nonce === null ||
          status.trusted_nonce === null ||
          status.new_reveal_mac === null ||
          status.trusted_reveal_mac === null
        )
          return { kind: "waiting" };
        if (pin.role === "new") {
          pin.newDevice.confirmNonce = pin.ownNonce;
          pin.trustedDevice.confirmNonce = status.trusted_nonce;
        } else {
          pin.trustedDevice.confirmNonce = pin.ownNonce;
          pin.newDevice.confirmNonce = status.new_nonce;
        }
        const peer = pin.role === "new" ? pin.trustedDevice : pin.newDevice;
        try {
          await verifyPeerCommitment(
            pin,
            {
              role: pin.role === "new" ? "trusted" : "new",
              deviceId: peer.deviceId,
              publicKey: peer.publicKey,
              commitment: peer.commitment,
              pinnedTuple: peer.pinnedTuple,
            },
            peer.confirmNonce,
          );
        } catch {
          await burnSasMismatch(pairingId, pin);
        }
        let secrets;
        let peerValid = false;
        const peerRole = pin.role === "new" ? "trusted" : "new";
        const peerMac =
          peerRole === "new"
            ? status.new_reveal_mac
            : status.trusted_reveal_mac;
        try {
          secrets = await pairingSecrets(cryptoProvider, {
            documentId: scope.documentId,
            pairingId,
            devicePrivateKey: device.devicePrivateKey,
            peerPublicKey: peer.publicKey,
          });
          peerValid = await hmacVerify(
            cryptoProvider,
            secrets.sasKey,
            decodeBase64Url(peerMac, 32, "reveal_mac"),
            encodeSasReveal({
              document_id: scope.documentId,
              pairing_id: pairingId,
              role: peerRole,
              device_id: peer.deviceId,
              nonce: peer.confirmNonce,
            }),
          );
        } catch {
          peerValid = false;
        }
        if (!peerValid || !secrets) await burnSasMismatch(pairingId, pin);
        const transcript = transcriptRecord({
          documentId: scope.documentId,
          pairingId,
          newDevice: pin.newDevice,
          trustedDevice: pin.trustedDevice,
        });
        const codeHash = new Uint8Array(
          await cryptoProvider.subtle.sign(
            "HMAC",
            secrets.sasKey,
            encodeSasTranscript(transcript),
          ),
        );
        const binding = await hmacSign(
          cryptoProvider,
          secrets.sasKey,
          encodeSasTranscriptBinding(transcript),
        );
        pin.transcriptBinding = encodeBase64Url(binding);
        pin.state = "awaiting_comparison";
        await persistPin(pin);
        active = { pairingId, role: pin.role, round: pin.round };
        return {
          kind: "awaiting_comparison",
          pairingId,
          round: pin.round,
          role: pin.role,
          code: sasCodeFromTranscriptHash(codeHash),
          formattedCode: formatSasCode(sasCodeFromTranscriptHash(codeHash)),
          transcriptBinding: pin.transcriptBinding,
        };
      });
    },

    async confirmCompared(pairingId) {
      const device = await deviceMaterial();
      return withDeviceLock(async () => {
        const pin = await readPin();
        if (!pin || pin.pairingId !== pairingId) fail("pairing_expired");
        await assertLivePin(pin);
        if (!pin.transcriptBinding) fail("malformed_request");
        const observed = await resolveRound(pairingId, pin);
        if (observed.reset) {
          await clearCeremony(pairingId, pin.round);
          fail("pairing_round_stale");
        }
        if (observed.resetMismatch) fail("pairing_round_stale");
        if (observed.stale) fail("pairing_round_stale");
        if (observed.mismatch) await burnSasMismatch(pairingId, pin);
        let matches = false;
        try {
          matches = await statusMatchesPins(pin, observed.status, device);
        } catch {
          matches = false;
        }
        if (!matches) await burnSasMismatch(pairingId, pin);
        pin.localConfirmed = true;
        pin.consent = {
          pairing_id: pairingId,
          round: pin.round,
          sas_transcript_binding: pin.transcriptBinding,
          confirmed_at: now(),
        };
        await persistPin(pin);
        return {
          pairingId,
          round: pin.round,
          transcriptBinding: pin.transcriptBinding,
        };
      });
    },

    async observeReset(pairingId) {
      return withDeviceLock(async () => {
        const pin = await readPin();
        if (!pin || pin.pairingId !== pairingId) return { reset: null };
        await assertLivePin(pin);
        const observed = await resolveRound(pairingId, pin);
        if (observed.resetMismatch) fail("pairing_round_stale");
        if (observed.mismatch) await burnSasMismatch(pairingId, pin);
        const state = observed.status?.pairing?.state;
        if (
          state === "failed_attempts" ||
          state === "failed" ||
          state === "canceled" ||
          state === "expired"
        ) {
          await clearCeremony(pairingId, pin.round);
          if (state === "failed_attempts") fail("attempts_exceeded");
          if (state === "expired") fail("pairing_expired");
        }
        return { reset: observed.reset ?? null };
      });
    },

    async rejectAsTrusted(pairingId, { rejectId = null } = {}) {
      const device = await deviceMaterial();
      return withDeviceLock(async () => {
        const pin = await readPin();
        if (!pin || pin.pairingId !== pairingId || pin.role !== "trusted")
          fail("pairing_expired");
        await assertLivePin(pin);
        const id = rejectId ?? encodeBase64Url(randomBytes(cryptoProvider, 16));
        const response = await transport.reject(scope.documentId, pairingId, {
          expected_round: pin.round,
          reject_id: id,
        });
        if (response.reset) {
          if (
            response.reset.from_round !== pin.round ||
            response.reset.to_round !== pin.round + 1 ||
            response.pairing?.round !== response.reset.to_round
          )
            fail("pairing_round_stale");
          await grants.writeReset(scope, {
            version: RECORD_VERSION,
            pairingId,
            fromRound: pin.round,
            toRound: response.reset.to_round,
            newDeviceId: response.pairing.new_device_id,
            newPublicKey: response.new_device?.public_key ?? null,
            trustedDeviceId: response.pairing.trusted_device_id,
            trustedPublicKey: response.trusted_device?.public_key ?? null,
            rejectId: response.reset.reject_id,
            observedAt: now(),
          });
        }
        await clearCeremony(pairingId, pin.round);
        return {
          status: response.status,
          reset: response.reset ?? null,
          deviceId: device.deviceId,
        };
      });
    },

    async cancel(pairingId, reason = "user_cancel") {
      return withDeviceLock(async () => {
        const pin = await readPin();
        const reset = await grants.readReset(scope);
        const knownRound =
          pin?.pairingId === pairingId
            ? pin.round
            : reset?.pairingId === pairingId
              ? reset.toRound
              : null;
        if (knownRound === null) {
          if (!(await flushCancel())) fail("temporarily_unavailable");
          return { status: "canceled" };
        }
        // Persist the intent from local state before the first status read so
        // a transient network failure cannot lose the user's cancellation.
        let record = await recordCancelIntent(
          pairingId,
          { pairingId, round: knownRound },
          reason,
        );
        const targetRound = await resolveCancelTarget(pairingId);
        if (targetRound === null) {
          if (!(await flushCancel())) fail("temporarily_unavailable");
          return { status: "canceled" };
        }
        if (record.round !== targetRound)
          record = await recordCancelIntent(
            pairingId,
            { pairingId, round: targetRound },
            reason,
          );
        let outcome = await attemptCancel(record);
        if (
          !outcome.confirmed &&
          outcome.error?.code === "pairing_round_stale" &&
          reason === "user_cancel"
        )
          outcome = await retryStaleCancel(record);
        if (!outcome.confirmed) fail("temporarily_unavailable");
        await clearCeremony(pairingId, targetRound);
        return outcome.response ?? { status: "canceled" };
      });
    },

    async downloadGrant(pairingId) {
      return withDeviceLock(async () => {
        let pin = await readPin();
        if (!pin || pin.pairingId !== pairingId) fail("pairing_expired");
        await assertLivePin(pin);
        if (pin.role !== "new") fail("malformed_request");
        const collected = {
          epochs: [],
          memberships: [],
          confirmations: [],
          transitions: [],
        };
        let grant = null;
        let base = null;
        let wraps = null;
        let after = 0;
        for (let page = 0; page < ENROLLMENT_GRANT_MAX_PAGES; page += 1) {
          const body = await transport.keyMaterial(
            scope.documentId,
            pairingId,
            `?after=${after}&limit=${ENROLLMENT_PAGE_LIMIT}`,
          );
          if (!isRecord(body)) fail("malformed_response");
          if (grant === null) {
            if (
              !isRecord(body.grant) ||
              !isRecord(body.grant.manifest) ||
              typeof body.grant.mac !== "string" ||
              typeof body.grant.grant_id !== "string" ||
              !isRecord(body.base) ||
              !Number.isSafeInteger(body.base.key_version) ||
              typeof body.base.rotation_id !== "string" ||
              typeof body.base.roster_hash !== "string" ||
              typeof body.base.proposed_roster_hash !== "string" ||
              !Array.isArray(body.wraps)
            ) {
              await burnGrantFailure(pairingId, pin, "grant_unverified");
              fail("grant_unverified");
            }
            try {
              encodeGrantManifest(body.grant.manifest);
              decodeBase64Url(body.grant.mac, 32, "grant.mac");
              decodeBase64Url(body.grant.grant_id, 16, "grant.grant_id");
            } catch {
              await burnGrantFailure(pairingId, pin, "grant_unverified");
              fail("grant_unverified");
            }
            grant = body.grant;
            base = body.base;
            wraps = body.wraps;
          }
          collected.epochs.push(...(body.epochs ?? []));
          collected.memberships.push(...(body.memberships ?? []));
          collected.confirmations.push(...(body.confirmations ?? []));
          collected.transitions.push(...(body.transitions ?? []));
          const pageInfo = body.page ?? {};
          if (pageInfo.has_more !== true) break;
          if (
            !Number.isSafeInteger(pageInfo.next_after) ||
            pageInfo.next_after <= after
          )
            fail("malformed_response");
          after = pageInfo.next_after;
        }
        if (!grant || !base || !Array.isArray(wraps))
          fail("malformed_response");
        const device = await deviceMaterial();
        const secrets = await pairingSecrets(cryptoProvider, {
          documentId: scope.documentId,
          pairingId,
          devicePrivateKey: device.devicePrivateKey,
          peerPublicKey: pin.trustedDevice.publicKey,
        });
        const valid = await hmacVerify(
          cryptoProvider,
          secrets.grantKey,
          decodeBase64Url(grant.mac, 32, "grant.mac"),
          encodeGrantManifest(grant.manifest),
        );
        if (!valid) {
          await burnGrantFailure(pairingId, pin, "grant_unverified");
          fail("grant_unverified");
        }
        if (pin.expiresAt <= now()) {
          await burnGrantFailure(pairingId, pin, "user_cancel");
          fail("pairing_expired");
        }
        const draft = {
          version: RECORD_VERSION,
          pairingId,
          round: pin.round,
          documentId: scope.documentId,
          grant,
          base,
          wraps,
          ...collected,
          downloadedAt: now(),
          expiresAt: pin.expiresAt,
        };
        await grants.writeGrant(scope, pairingId, draft);
        pin.state = "staged";
        await persistPin(pin);
        return { pairingId, round: pin.round, state: "staged" };
      });
    },

    async approveAsTrusted(pairingId, signal) {
      const device = await deviceMaterial();
      return withDeviceLock(async (currentGeneration) => {
        const pin = await readPin();
        if (!pin || pin.pairingId !== pairingId || pin.role !== "trusted")
          fail("pairing_expired");
        await assertLivePin(pin);
        if (!pin.localConfirmed || !pin.transcriptBinding)
          fail("malformed_request");
        if (!keyState) fail("invalid_key_state_transport");
        const observed = await resolveRound(pairingId, pin);
        if (observed.reset) {
          await clearCeremony(pairingId, pin.round);
          fail("pairing_round_stale");
        }
        if (observed.resetMismatch) fail("pairing_round_stale");
        if (observed.stale) fail("pairing_round_stale");
        if (observed.mismatch) await burnSasMismatch(pairingId, pin);
        const state = observed.status.pairing.state;
        if (
          state !== "revealed" &&
          state !== "approved" &&
          state !== "activated"
        )
          fail("malformed_request");
        await recheck();
        if (currentGeneration !== generation) fail("aborted");

        // Reuse the exact request across a lost response and across reload. It
        // is persisted before the first POST and cleared only on a confirmed
        // terminal outcome.
        let pending = await grants.readApproval(scope, pairingId);
        if (pending && pending.round !== pin.round) pending = null;
        if (!pending && (state === "approved" || state === "activated")) {
          let matches = false;
          try {
            matches = await statusMatchesPins(pin, observed.status, device);
          } catch {
            matches = false;
          }
          if (!matches) await burnSasMismatch(pairingId, pin);
          // The grant is already committed. Without the exact saved request
          // there is nothing to verify or cancel; clear only local state.
          await clearCeremony(pairingId, pin.round);
          return {
            status: "read_back",
            grantId: null,
            pairingId,
            round: pin.round,
          };
        }
        let request;
        if (pending) {
          request = {
            grantId: pending.grantId,
            grant: { manifest: pending.manifest, mac: pending.mac },
          };
        } else {
          const response = await keyState.get(scope.documentId, { signal });
          await recheck();
          if (currentGeneration !== generation) fail("aborted");
          if (!isRecord(response?.key_state)) fail("malformed_response");
          try {
            validateKeyState(response.key_state);
          } catch {
            fail("malformed_response");
          }
          if (response.key_state.write_paused) fail("write_paused");
          const built = await buildApprovalGrant({
            crypto: cryptoProvider,
            scope,
            documentId: scope.documentId,
            pairingId,
            round: pin.round,
            sasBinding: pin.transcriptBinding,
            trustedDevice: device,
            newDevice: pin.newDevice,
            keyState: response,
            grants,
          });
          request = { grantId: built.grantId, grant: built.grant };
          pending = {
            version: RECORD_VERSION,
            pairingId,
            round: pin.round,
            grantId: built.grantId,
            manifest: built.grant.manifest,
            mac: built.grant.mac,
            createdAt: now(),
          };
          await grants.writeApproval(scope, pairingId, pending);
        }

        const beforePost = async () => {
          await recheck();
          if (currentGeneration !== generation) fail("aborted");
          if (pin.expiresAt <= now()) {
            await burnGrantFailure(pairingId, pin, "user_cancel");
            fail("pairing_expired");
          }
        };
        let result;
        let steppedUp = false;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          await beforePost();
          try {
            result = await transport.approve(scope.documentId, pairingId, {
              expected_round: pin.round,
              grant_id: request.grantId,
              grant: request.grant,
            });
            break;
          } catch (error) {
            if (
              error?.code === "recent_auth_required" &&
              typeof requestRecentAuth === "function" &&
              !steppedUp
            ) {
              steppedUp = true;
              await requestRecentAuth();
              continue;
            }
            const ambiguous =
              error?.status === 0 ||
              error?.status >= 500 ||
              error?.code === "timeout" ||
              error?.code === "network" ||
              error?.code === "malformed_response";
            if (ambiguous && attempt < 2) continue;
            throw await settleApprovalError(error, pin, state);
          }
        }
        if (!result) fail("malformed_response");
        await recheck();
        if (currentGeneration !== generation) fail("aborted");
        await grants.clearApproval(scope, pairingId);
        await clearCeremony(pairingId, pin.round);
        return {
          status: result.status,
          grantId: request.grantId,
          pairingId,
          round: pin.round,
        };
      });
    },

    async activate(pairingId, signal) {
      const device = await deviceMaterial();
      return withDeviceLock(async (currentGeneration) => {
        const pin = await readPin();
        if (!pin || pin.pairingId !== pairingId) fail("pairing_expired");
        await assertLivePin(pin);
        if (pin.role !== "new") fail("malformed_request");
        const draft = await grants.readGrant(scope, pairingId);
        if (!draft) fail("malformed_request");
        if (!pin.localConfirmed) fail("malformed_request");
        if (
          pin.consent?.pairing_id !== pairingId ||
          pin.consent?.round !== pin.round ||
          pin.consent?.sas_transcript_binding !== pin.transcriptBinding
        )
          fail("malformed_request");
        if (!syncTransport) fail("invalid_sync_transport");
        // The proof uses the staged snapshot only: the frozen grant, its
        // wraps, and the closed historical pages downloaded before local
        // confirmation. A later live base row change is visible only at
        // activation's own compare-and-set.
        let proof;
        try {
          proof = await verifyGrantProof({
            crypto: cryptoProvider,
            documentId: scope.documentId,
            pairingId,
            pins: pin,
            grant: draft.grant,
            keyMaterial: {
              base: draft.base,
              wraps: draft.wraps,
              epochs: draft.epochs,
              memberships: draft.memberships,
              confirmations: draft.confirmations,
              transitions: draft.transitions,
            },
            device,
            syncTransport,
            signal,
          });
        } catch (error) {
          const definitive = new Set([
            "grant_unverified",
            "membership_unverified",
            "transition_unverified",
            "decrypt_failed",
            "roster_mismatch",
            "plaintext_prefix_mismatch",
          ]);
          if (definitive.has(error?.code))
            await burnGrantFailure(pairingId, pin, "grant_unverified");
          throw error;
        }
        let response;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          await recheck();
          if (currentGeneration !== generation) fail("aborted");
          if (pin.expiresAt <= now()) {
            await burnGrantFailure(pairingId, pin, "user_cancel");
            fail("pairing_expired");
          }
          try {
            response = await transport.activate(scope.documentId, pairingId, {
              expected_round: pin.round,
              grant_id: draft.grant.grant_id,
              grant: {
                manifest: draft.grant.manifest,
                mac: draft.grant.mac,
              },
            });
            break;
          } catch (error) {
            const retryable =
              error?.status === 0 ||
              error?.status >= 500 ||
              error?.code === "timeout" ||
              error?.code === "network" ||
              error?.code === "malformed_response";
            if (attempt === 0 && retryable) continue;
            if (error?.code === "key_state_conflict") {
              await burnGrantFailure(pairingId, pin, "user_cancel");
            } else if (
              error?.code === "pairing_expired" ||
              error?.code === "pairing_replayed"
            ) {
              await clearCeremony(pairingId, pin.round);
            }
            throw error;
          }
        }
        await recheck();
        if (currentGeneration !== generation) fail("aborted");
        if (!isRecord(response?.key_state)) fail("malformed_response");
        try {
          validateKeyState(response.key_state);
        } catch {
          fail("malformed_response");
        }
        await withDurableFence(currentGeneration, async () => {
          await grants.persistEpoch(
            scope,
            {
              keyVersion: proof.keyVersion,
              documentHandle: proof.keys.documentHandle,
              membershipKey: proof.keys.membershipKey,
              confirmationKey: proof.keys.confirmationKey,
              rosterHash: proof.rosterHash,
              cutoff: proof.cutoff,
              digest: proof.digest,
            },
            { createClaim: true },
          );
          for (const [keyVersion, wrap] of proof.wraps)
            await grants.writeWrap(scope, keyVersion, wrap);
        });
        await clearCeremony(pairingId, pin.round);
        active = { pairingId, role: "new", keyVersion: proof.keyVersion };
        return {
          state: "active",
          pairingId,
          keyVersion: proof.keyVersion,
          plaintextCutoff: proof.cutoff,
        };
      });
    },

    async ready() {
      if (disposed) fail("aborted");
      await readyPromise;
      return active ? { ...active } : null;
    },

    close() {
      disposed = true;
      this.clear();
    },

    get closed() {
      return disposed;
    },

    state() {
      return active ? { ...active } : null;
    },

    clear() {
      generation += 1;
      active = null;
      if (expiryTimer !== null) globalThis.clearInterval(expiryTimer);
    },
  };
}

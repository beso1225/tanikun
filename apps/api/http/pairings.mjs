// Phase 6 approved-device enrollment (#209).
//
// Nine routes own the two-round commit/reveal SAS ceremony, the trusted
// device's immutable grant snapshot, and the new device's activation. They are
// session-authenticated, same-origin, and device-identified by the
// account-scoped `X-Tanikun-Device` credential. The Worker validates structure,
// identifiers, state, and ownership only: it never decrypts, derives a key,
// verifies a MAC, computes a document or SAS digest, or receives the SAS key,
// the six-digit code, a DEK, a wrap key, or an ECDH secret. Every MAC, roster
// hash, SAS value, and sealed-prefix digest stays client-side.
//
// Every route is closed unless the Phase 6 device gate is on. A disabled gate
// is not handled here: the API router leaves the path to the active mode's
// ordinary unknown-route path, so it is indistinguishable from any other
// unknown route, including its Origin and CORS handling.
import {
  SYNC_LIMITS,
  SyncError,
  requireDocumentId,
} from "../../../packages/sync-contract/contract.mjs";
import {
  E2EE_LIMITS,
  decodeBase64Url,
  validateGrant,
} from "../../../packages/sync-contract/e2ee.mjs";
import { createConfiguredAuthRateLimiter } from "../rate-limits/limiter.mjs";
import { randomBytes } from "../repositories/auth-data.mjs";
import { createChangeRepository } from "../repositories/changes.mjs";
import { createDeviceRepository } from "../repositories/devices.mjs";
import {
  bytesToBase64Url,
  requireDigestBytes,
  requirePairingId,
} from "../repositories/e2ee-data.mjs";
import { createE2eeTransactionRepository } from "../repositories/e2ee-transactions.mjs";
import {
  assertSessionOrigin,
  createSessionAdmission,
} from "../session/admission.mjs";
import { readSessionAuthConfig } from "../webauthn/config.mjs";
import { sha256 } from "../webauthn/session-material.mjs";
import { ApiError, methodNotAllowed } from "./errors.mjs";
import { assertEmptyBody, readJsonBody } from "./json.mjs";
import { jsonResponse } from "./respond.mjs";

const GATE_ENV = "PHASE6_DEVICE_GATE";
const GATE_VALUE = "enabled";
const DEVICE_HEADER = "X-Tanikun-Device";
const CANONICAL_TOKEN = /^[A-Za-z0-9_-]{43}$/u;
const SMALL_BODY_MAX_BYTES = 16 * 1024;

const collectionPath = /^\/api\/v1\/sync\/documents\/([^/]+)\/pairings$/u;
const itemPath = /^\/api\/v1\/sync\/documents\/([^/]+)\/pairings\/([^/]+)$/u;
const actionPath =
  /^\/api\/v1\/sync\/documents\/([^/]+)\/pairings\/([^/]+)\/(commit|reveal|reject|approve|activate|cancel|key-material)$/u;

// The contract table in docs/PHASE_6.md. A pairing mutation carries
// `expected_round`; the initial reservation creates round 1 and takes no round.
const PAIRING_ROUTES = Object.freeze({
  reserve: Object.freeze({
    methods: Object.freeze(["POST"]),
    allow: "POST",
    body: "empty",
    csrf: true,
    recent: false,
  }),
  status: Object.freeze({
    methods: Object.freeze(["GET"]),
    allow: "GET",
    body: "empty",
    csrf: false,
    recent: false,
  }),
  commit: Object.freeze({
    methods: Object.freeze(["POST"]),
    allow: "POST",
    body: "small",
    csrf: true,
    recent: false,
  }),
  reveal: Object.freeze({
    methods: Object.freeze(["POST"]),
    allow: "POST",
    body: "small",
    csrf: true,
    recent: false,
  }),
  reject: Object.freeze({
    methods: Object.freeze(["POST"]),
    allow: "POST",
    body: "small",
    csrf: true,
    recent: false,
  }),
  approve: Object.freeze({
    methods: Object.freeze(["POST"]),
    allow: "POST",
    body: "grant",
    csrf: true,
    recent: true,
  }),
  activate: Object.freeze({
    methods: Object.freeze(["POST"]),
    allow: "POST",
    body: "grant",
    csrf: true,
    recent: false,
  }),
  cancel: Object.freeze({
    methods: Object.freeze(["POST"]),
    allow: "POST",
    body: "small",
    csrf: true,
    recent: false,
  }),
  "key-material": Object.freeze({
    methods: Object.freeze(["GET"]),
    allow: "GET",
    body: "empty",
    csrf: false,
    recent: false,
  }),
});

const statusByCode = Object.freeze({
  malformed_request: 400,
  unauthorized: 401,
  origin_forbidden: 403,
  csrf_forbidden: 403,
  recent_auth_required: 403,
  device_revoked: 403,
  device_session_invalid: 403,
  not_found: 404,
  method_not_allowed: 405,
  key_state_conflict: 409,
  roster_mismatch: 409,
  pairing_expired: 409,
  pairing_replayed: 409,
  pairing_round_stale: 409,
  attempts_exceeded: 409,
  device_pending: 409,
  device_key_conflict: 409,
  device_limit_exceeded: 409,
  key_not_initialized: 409,
  write_paused: 409,
  epoch_budget_exhausted: 409,
  request_too_large: 413,
  unsupported_media_type: 415,
  rate_limited: 429,
  temporarily_unavailable: 503,
});

export function readPhase6PairingConfig(env) {
  const session = readSessionAuthConfig(env);
  if (!session) return null;
  if (env[GATE_ENV] !== GATE_VALUE) return null;
  return Object.freeze({ ...session, pairingRoutes: true });
}

export function matchPairingRoute(pathname) {
  if (typeof pathname !== "string") return null;
  const collection = collectionPath.exec(pathname);
  if (collection) return { kind: "reserve", documentId: collection[1] };
  const action = actionPath.exec(pathname);
  if (action)
    return {
      kind: action[3],
      documentId: action[1],
      pairingId: action[2],
    };
  const item = itemPath.exec(pathname);
  if (item) return { kind: "status", documentId: item[1], pairingId: item[2] };
  return null;
}

export function pairingErrorResponse(error) {
  const code =
    typeof error?.code === "string" && Object.hasOwn(statusByCode, error.code)
      ? error.code
      : "temporarily_unavailable";
  const headers = {};
  if (code === "method_not_allowed" && typeof error?.allow === "string")
    headers.Allow = error.allow;
  if (code === "rate_limited" && Number.isSafeInteger(error?.retryAfter))
    headers["Retry-After"] = String(error.retryAfter);
  const body = { error: { code } };
  if (code === "key_state_conflict" && error?.keyState)
    body.key_state = error.keyState;
  return jsonResponse(statusByCode[code], body, headers);
}

function assertJsonRequest(request) {
  const contentType = request.headers.get("Content-Type");
  if (contentType === null) throw new ApiError("unsupported_media_type");
  const mediaType = contentType.split(";", 1)[0].trim().toLowerCase();
  if (mediaType !== "application/json")
    throw new ApiError("unsupported_media_type");
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactObject(value, keys) {
  if (!isRecord(value)) throw new ApiError("malformed_request");
  const actual = Object.keys(value);
  if (
    actual.length !== keys.length ||
    !keys.every((key) => Object.hasOwn(value, key))
  )
    throw new ApiError("malformed_request");
  return value;
}

function requireRound(value) {
  if (
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > E2EE_LIMITS.pairingAttempts
  )
    throw new ApiError("malformed_request");
  return value;
}

function requireCanonicalDigest(value, field) {
  if (typeof value !== "string") throw new ApiError("malformed_request");
  try {
    requireDigestBytes(decodeBase64Url(value, 32, field), field);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError("malformed_request");
  }
  return value;
}

function requireGrantId(value) {
  if (typeof value !== "string") throw new ApiError("malformed_request");
  try {
    decodeBase64Url(value, 16, "grant_id");
  } catch {
    throw new ApiError("malformed_request");
  }
  return value;
}

function requireRejectId(value) {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 64 ||
    !/^[A-Za-z0-9_-]+$/u.test(value)
  )
    throw new ApiError("malformed_request");
  return value;
}

const CANCEL_REASONS = new Set([
  "user_cancel",
  "sas_mismatch",
  "grant_unverified",
]);

function parseSmallBody(kind, body) {
  if (kind === "commit") {
    exactObject(body, ["expected_round", "commitment"]);
    return {
      expectedRound: requireRound(body.expected_round),
      commitment: requireCanonicalDigest(body.commitment, "commitment"),
    };
  }
  if (kind === "reveal") {
    exactObject(body, ["expected_round", "nonce", "reveal_mac"]);
    return {
      expectedRound: requireRound(body.expected_round),
      nonce: requireCanonicalDigest(body.nonce, "nonce"),
      revealMac: requireCanonicalDigest(body.reveal_mac, "reveal_mac"),
    };
  }
  if (kind === "reject") {
    exactObject(body, ["expected_round", "reject_id"]);
    return {
      expectedRound: requireRound(body.expected_round),
      rejectId: requireRejectId(body.reject_id),
    };
  }
  if (kind === "cancel") {
    exactObject(body, ["expected_round", "reason"]);
    if (!CANCEL_REASONS.has(body.reason))
      throw new ApiError("malformed_request");
    return {
      expectedRound: requireRound(body.expected_round),
      reason: body.reason,
    };
  }
  throw new ApiError("malformed_request");
}

function parseGrantBody(body) {
  exactObject(body, ["expected_round", "grant_id", "grant"]);
  const expectedRound = requireRound(body.expected_round);
  const grantId = requireGrantId(body.grant_id);
  try {
    validateGrant(body.grant);
  } catch {
    throw new ApiError("malformed_request");
  }
  return { expectedRound, grantId, grant: body.grant };
}

function pairingWire(record) {
  return {
    pairing_id: record.pairingId,
    document_id: record.documentId,
    new_device_id: record.newDeviceId,
    trusted_device_id: record.trustedDeviceId,
    state: record.state,
    round: record.round,
    attempts: record.attempts,
    new_commitment: record.newCommitment,
    trusted_commitment: record.trustedCommitment,
    new_nonce: record.newNonce,
    trusted_nonce: record.trustedNonce,
    new_reveal_mac: record.newRevealMac,
    trusted_reveal_mac: record.trustedRevealMac,
    cancel_reason: record.cancelReason,
    terminal_reject_id: record.terminalRejectId,
    created_at: record.createdAt,
    updated_at: record.updatedAt,
    expires_at: record.expiresAt,
  };
}

function resetWire(record) {
  return {
    from_round: record.fromRound,
    to_round: record.toRound,
    reject_id: record.rejectId,
    created_at: record.createdAt,
  };
}

function epochWire(record) {
  return {
    document_id: record.documentId,
    key_version: record.keyVersion,
    created_at: record.createdAt,
    closed_at: record.closedAt,
    change_count: record.changeCount,
    roster_hash: record.rosterHash,
    share_count: record.shareCount,
  };
}

function publicDeviceWire(record) {
  return {
    device_id: record.deviceId,
    state: record.state,
    public_key: record.publicKey,
  };
}

function grantWire(record) {
  return {
    grant_id: record.grantId,
    manifest: bytesToBase64Url(record.manifest),
    mac: record.manifestMac,
  };
}

async function readDeviceCredential(request) {
  const raw = request.headers.get(DEVICE_HEADER);
  if (raw === null || !CANONICAL_TOKEN.test(raw))
    throw new SyncError("device_session_invalid");
  try {
    return decodeBase64Url(raw, 32, "device_credential");
  } catch {
    throw new SyncError("device_session_invalid");
  }
}

async function resolveDevice({ request, env, ownerId, now }) {
  const credential = await readDeviceCredential(request);
  const credentialDigest = await sha256(credential);
  const repository = createDeviceRepository(env.DB, { now: () => now });
  const device = await repository.findDeviceByCredentialDigest(
    ownerId,
    credentialDigest,
    now,
  );
  if (!device) throw new SyncError("device_session_invalid");
  return { device, credentialDigest };
}

function parseQuery(url, kind) {
  if (kind !== "key-material") {
    if (url.search !== "") throw new ApiError("malformed_request");
    return null;
  }
  let after = 0;
  let limit = E2EE_LIMITS.maxEpochPage;
  const seen = new Set();
  for (const [key, value] of url.searchParams) {
    if ((key !== "after" && key !== "limit") || seen.has(key))
      throw new ApiError("malformed_request");
    seen.add(key);
    if (!/^(0|[1-9][0-9]*)$/u.test(value))
      throw new ApiError("malformed_request");
    const number = Number(value);
    if (!Number.isSafeInteger(number)) throw new ApiError("malformed_request");
    if (key === "after") after = number;
    else limit = number;
  }
  if (limit < 1 || limit > E2EE_LIMITS.maxEpochPage)
    throw new ApiError("malformed_request");
  return { after, limit };
}

async function dispatch(request, env, dependencies) {
  const config = readPhase6PairingConfig(env);
  if (!config) throw new SyncError("not_found");
  assertSessionOrigin(request, config);
  const url = new URL(request.url);
  const route = matchPairingRoute(url.pathname);
  if (!route) throw new SyncError("not_found");
  const spec = PAIRING_ROUTES[route.kind];
  if (!spec) throw new SyncError("not_found");
  if (!spec.methods.includes(request.method))
    throw methodNotAllowed(spec.allow);

  const admission = createSessionAdmission({
    db: env.DB,
    ...(dependencies.now ? { now: dependencies.now } : {}),
  });
  const admitted = await admission.admitRequest(request, config, {
    csrf: spec.csrf,
    recent: spec.recent,
    touch: true,
  });

  requireDocumentId(route.documentId);
  if (route.pairingId !== undefined) requirePairingId(route.pairingId);
  const query = parseQuery(url, route.kind);

  const now = (dependencies.now ?? Date.now)();
  const changeRepository = createChangeRepository(
    env.DB,
    dependencies.now
      ? { now: dependencies.now, mode: "session" }
      : { mode: "session" },
  );
  // A missing and a foreign document are indistinguishable 404 before the body
  // or device policy is interpreted.
  await changeRepository.findOwnedDocument(
    admitted.session.userId,
    route.documentId,
  );
  const { device, credentialDigest } = await resolveDevice({
    request,
    env,
    ownerId: admitted.session.userId,
    now,
  });

  let parsed = null;
  if (spec.body === "empty") {
    await assertEmptyBody(request);
  } else {
    assertJsonRequest(request);
    const body = await readJsonBody(
      request,
      spec.body === "grant"
        ? E2EE_LIMITS.maxRequestBytes
        : SMALL_BODY_MAX_BYTES,
    );
    parsed =
      spec.body === "grant"
        ? parseGrantBody(body)
        : parseSmallBody(route.kind, body);
  }

  // Trusted-only routes distinguish a pending caller from a non-participant
  // before the pairing-row lookup, matching the contract's `device_pending`.
  if (route.kind === "reject" || route.kind === "approve") {
    if (device.state === "revoked") throw new SyncError("device_revoked");
    if (device.state !== "active") throw new SyncError("device_pending");
  }

  const limiter = await createConfiguredAuthRateLimiter({
    db: env.DB,
    request,
    env,
    now: dependencies.now,
  });
  const repository = createE2eeTransactionRepository(env.DB, {
    ...(dependencies.now ? { now: dependencies.now } : {}),
    rateLimit: limiter.enforce,
  });
  const base = {
    ownerId: admitted.session.userId,
    documentId: route.documentId,
    deviceId: device.deviceId,
  };

  if (route.kind === "reserve") {
    const pairingId = requirePairingIdBytes(randomBytes(16));
    const result = await repository.reservePairing({
      ownerId: base.ownerId,
      documentId: base.documentId,
      pairingId,
      newDeviceId: base.deviceId,
    });
    return jsonResponse(200, { pairing: pairingWire(result) });
  }

  if (route.kind === "status") {
    const result = await repository.readPairingStatus({
      ...base,
      pairingId: route.pairingId,
    });
    const repositoryDevices = createDeviceRepository(env.DB, {
      now: () => now,
    });
    const newDevice = await repositoryDevices.findDeviceCredentials(
      admitted.session.userId,
      result.pairing.newDeviceId,
    );
    const trustedDevice = result.pairing.trustedDeviceId
      ? await repositoryDevices.findDeviceCredentials(
          admitted.session.userId,
          result.pairing.trustedDeviceId,
        )
      : null;
    return jsonResponse(200, {
      pairing: pairingWire(result.pairing),
      last_reset: result.lastReset ? resetWire(result.lastReset) : null,
      new_device: newDevice ? publicDeviceWire(newDevice) : null,
      trusted_device: trustedDevice ? publicDeviceWire(trustedDevice) : null,
    });
  }

  if (route.kind === "commit") {
    const result = await repository.commitPairing({
      ...base,
      pairingId: route.pairingId,
      expectedRound: parsed.expectedRound,
      commitment: parsed.commitment,
    });
    return jsonResponse(200, {
      status: result.status,
      pairing: pairingWire(result.pairing),
    });
  }

  if (route.kind === "reveal") {
    const result = await repository.revealPairing({
      ...base,
      pairingId: route.pairingId,
      expectedRound: parsed.expectedRound,
      nonce: parsed.nonce,
      revealMac: parsed.revealMac,
    });
    return jsonResponse(200, {
      status: result.status,
      pairing: pairingWire(result.pairing),
    });
  }

  if (route.kind === "reject") {
    const result = await repository.rejectPairing({
      ...base,
      pairingId: route.pairingId,
      expectedRound: parsed.expectedRound,
      rejectId: parsed.rejectId,
    });
    return jsonResponse(200, {
      status: result.status,
      pairing: pairingWire(result.pairing),
      reset: result.reset ? resetWire(result.reset) : null,
    });
  }

  if (route.kind === "approve") {
    const result = await repository.approvePairing({
      ...base,
      pairingId: route.pairingId,
      expectedRound: parsed.expectedRound,
      sessionDigest: admitted.session.digest,
      credentialDigest,
      grantId: parsed.grantId,
      grant: parsed.grant,
    });
    return jsonResponse(200, {
      status: result.status,
      pairing: pairingWire(result.pairing),
      grant: grantWire(result.snapshot),
      key_state: result.keyState,
      epoch: result.epoch ? epochWire(result.epoch) : null,
    });
  }

  if (route.kind === "activate") {
    const result = await repository.activateDeviceFromGrant({
      ...base,
      pairingId: route.pairingId,
      expectedRound: parsed.expectedRound,
      credentialDigest,
      sessionDigest: admitted.session.digest,
      grantId: parsed.grantId,
      grant: parsed.grant,
    });
    return jsonResponse(200, {
      status: result.status,
      pairing: pairingWire(result.pairing),
      device: result.device
        ? {
            device_id: result.device.deviceId,
            state: result.device.state,
            activated_at: result.device.activatedAt,
          }
        : null,
      key_state: result.keyState,
      epoch: result.epoch ? epochWire(result.epoch) : null,
      wraps: result.wraps,
      memberships: result.memberships,
      confirmations: result.confirmations,
    });
  }

  if (route.kind === "cancel") {
    const result = await repository.cancelPairing({
      ...base,
      pairingId: route.pairingId,
      expectedRound: parsed.expectedRound,
      reason: parsed.reason,
    });
    return jsonResponse(200, {
      status: result.status,
      pairing: pairingWire(result.pairing),
    });
  }

  if (route.kind === "key-material") {
    const result = await repository.readPairingKeyMaterial({
      ...base,
      pairingId: route.pairingId,
      after: query.after,
      limit: query.limit,
    });
    const body = {
      pairing: pairingWire(result.pairing),
      ...(query.after === 0
        ? {
            grant: {
              grant_id: result.grantId,
              manifest: result.manifest,
              mac: result.manifestMac,
            },
            base: {
              key_version: result.baseKeyVersion,
              rotation_id: result.baseRotationId,
              roster_hash: result.baseRosterHash,
              proposed_roster_hash: result.proposedRosterHash,
            },
            wraps: result.wraps,
          }
        : {}),
      epochs: result.epochs.map(epochWire),
      memberships: result.memberships,
      confirmations: result.confirmations,
      transitions: result.transitions,
      page: {
        after: result.page.after,
        next_after: result.page.nextAfter,
        has_more: result.page.hasMore,
      },
    };
    if (
      new TextEncoder().encode(JSON.stringify(body)).length >
      Math.min(E2EE_LIMITS.maxResponseBytes, SYNC_LIMITS.maxResponseBytes)
    )
      throw new SyncError("temporarily_unavailable");
    return jsonResponse(200, body);
  }

  throw new SyncError("not_found");
}

function requirePairingIdBytes(value) {
  if (!(value instanceof Uint8Array) || value.length !== 16)
    throw new SyncError("temporarily_unavailable");
  return bytesToBase64Url(value);
}

export async function handlePairingRequest(request, env, dependencies = {}) {
  try {
    return await dispatch(request, env, dependencies);
  } catch (error) {
    return pairingErrorResponse(error);
  }
}

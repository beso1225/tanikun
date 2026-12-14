// Phase 6 epoch rotation and device revocation (#222).
//
// Two routes expose the atomic #206 transactions. Both are session-authenticated,
// same-origin, CSRF-protected, and device-identified by the account-scoped
// `X-Tanikun-Device` credential; revocation additionally requires recent auth.
// Only an active device may call them. The Worker validates structure,
// identifiers, epochs, and ownership only: it never decrypts, derives a key,
// verifies a MAC, or reaches a DEK, wrap key, or ECDH secret.
//
// The repository performs the authorization, compare-and-set, roster, ledger,
// rate-limit, and commit checks, so a route can never bypass them: a caller that
// loses a race reads its own exact committed result back, and any other caller
// receives the documented conflict with the current key state. Both paths are
// closed unless the Phase 6 gate is on; a disabled gate is not handled here, so
// the API router leaves the path to the active mode's ordinary unknown-route
// path and the closed namespace stays indistinguishable.
import {
  SyncError,
  requireDocumentId,
} from "../../../packages/sync-contract/contract.mjs";
import {
  E2EE_LIMITS,
  decodeBase64Url,
  validateEpochConfirmation,
  validateEpochTransition,
  validateKeyEnvelope,
  validateMembershipRecord,
} from "../../../packages/sync-contract/e2ee.mjs";
import { createConfiguredAuthRateLimiter } from "../rate-limits/limiter.mjs";
import { createChangeRepository } from "../repositories/changes.mjs";
import { createDeviceRepository } from "../repositories/devices.mjs";
import {
  requireDeviceId,
  requireDigestBytes,
  requireEpoch,
  requireRotationId,
} from "../repositories/e2ee-data.mjs";
import { createE2eeTransactionRepository } from "../repositories/e2ee-transactions.mjs";
import {
  assertSessionOrigin,
  createSessionAdmission,
} from "../session/admission.mjs";
import { sha256 } from "../webauthn/session-material.mjs";
import { ApiError, methodNotAllowed } from "./errors.mjs";
import { readJsonBody } from "./json.mjs";
import { readPhase6KeyStateConfig } from "./key-state.mjs";
import { jsonResponse } from "./respond.mjs";

const DEVICE_HEADER = "X-Tanikun-Device";
const CANONICAL_TOKEN = /^[A-Za-z0-9_-]{43}$/u;

const rotationPath = /^\/api\/v1\/sync\/documents\/([^/]+)\/rotations$/u;
const revocationPath = /^\/api\/v1\/sync\/documents\/([^/]+)\/revocations$/u;

const ROTATION_KEYS = Object.freeze([
  "expected_active_key_version",
  "expected_rotation_id",
  "expected_roster_hash",
  "rotation_id",
  "roster_hash",
  "survivors",
  "wraps",
  "memberships",
  "confirmations",
  "transition",
]);

// The contract table in docs/PHASE_6.md. `key_state_conflict`,
// `rotation_conflict`, and `roster_mismatch` carry the current key state;
// `rate_limited` carries `Retry-After`.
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
  device_pending: 409,
  device_key_conflict: 409,
  epoch_budget_exhausted: 409,
  epoch_limit_exceeded: 409,
  key_not_initialized: 409,
  key_state_conflict: 409,
  last_device_revocation: 409,
  roster_mismatch: 409,
  rotation_conflict: 409,
  request_too_large: 413,
  unsupported_media_type: 415,
  rate_limited: 429,
  temporarily_unavailable: 503,
});

const KEY_STATE_ERRORS = new Set([
  "key_state_conflict",
  "rotation_conflict",
  "roster_mismatch",
]);

export function matchEpochRoute(pathname) {
  if (typeof pathname !== "string") return null;
  const rotation = rotationPath.exec(pathname);
  if (rotation) return { kind: "rotation", documentId: rotation[1] };
  const revocation = revocationPath.exec(pathname);
  if (revocation) return { kind: "revocation", documentId: revocation[1] };
  return null;
}

export function epochErrorResponse(error) {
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
  if (KEY_STATE_ERRORS.has(code) && error?.keyState)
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

// Both routes are active-device-only. The credential must be current, and the
// row state must allow a key mutation: a revoked device gets `device_revoked`
// and a pending one `device_pending`, neither with any side effect.
async function resolveActiveDevice({ request, env, ownerId, now }) {
  const credential = await readDeviceCredential(request);
  const repository = createDeviceRepository(env.DB, { now: () => now });
  const device = await repository.findDeviceByCredentialDigest(
    ownerId,
    await sha256(credential),
    now,
  );
  if (!device) throw new SyncError("device_session_invalid");
  return device;
}

function requireActiveDevice(device) {
  if (device.state === "revoked") throw new SyncError("device_revoked");
  if (device.state !== "active") throw new SyncError("device_pending");
}

function canonicalDigest(value, field) {
  if (typeof value !== "string") throw new ApiError("malformed_request");
  try {
    return requireDigestBytes(decodeBase64Url(value, 32, field), field);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError("malformed_request");
  }
}

function expectedRotationIdText(version, value) {
  if (typeof value !== "string") throw new ApiError("malformed_request");
  if (version === 1) {
    if (value !== "") throw new ApiError("malformed_request");
    return value;
  }
  try {
    requireRotationId(value);
  } catch {
    throw new ApiError("malformed_request");
  }
  return value;
}

// Rotation ids, revocation ids, and ledger operation ids are one canonical
// 16-byte base64url token shape.
function canonicalRequestId(value) {
  if (typeof value !== "string") throw new ApiError("malformed_request");
  try {
    requireRotationId(value);
  } catch {
    throw new ApiError("malformed_request");
  }
  return value;
}

function requireCanonicalRecord(validate, value) {
  try {
    validate(value);
  } catch {
    throw new ApiError("malformed_request");
  }
  return value;
}

function requireRecordList(value, validate) {
  if (!Array.isArray(value) || value.length < 1)
    throw new ApiError("malformed_request");
  if (value.length > E2EE_LIMITS.maxDevices)
    throw new ApiError("malformed_request");
  return value.map((record) => requireCanonicalRecord(validate, record));
}

function requireSurvivors(value) {
  if (!Array.isArray(value) || value.length < 1)
    throw new ApiError("malformed_request");
  if (value.length > E2EE_LIMITS.maxDevices)
    throw new ApiError("malformed_request");
  return value.map((record) => {
    try {
      return requireDeviceId(record);
    } catch {
      throw new ApiError("malformed_request");
    }
  });
}

function parseRotation(body) {
  exactObject(body, ROTATION_KEYS);
  const expectedActiveKeyVersion = requireEpoch(
    body.expected_active_key_version,
  );
  const expectedRotationId = expectedRotationIdText(
    expectedActiveKeyVersion,
    body.expected_rotation_id,
  );
  const expectedRosterHash = canonicalDigest(
    body.expected_roster_hash,
    "expected_roster_hash",
  );
  const rotationId = canonicalRequestId(body.rotation_id);
  const rosterHash = canonicalDigest(body.roster_hash, "roster_hash");
  const survivors = requireSurvivors(body.survivors);
  const wraps = requireRecordList(body.wraps, validateKeyEnvelope);
  const memberships = requireRecordList(
    body.memberships,
    validateMembershipRecord,
  );
  const confirmations = requireRecordList(
    body.confirmations,
    validateEpochConfirmation,
  );
  const transition = requireCanonicalRecord(
    validateEpochTransition,
    body.transition,
  );
  return {
    expectedActiveKeyVersion,
    expectedRotationId,
    expectedRosterHash,
    rotationId,
    rosterHash,
    survivors,
    wraps,
    memberships,
    confirmations,
    transition,
  };
}

// Rotation data inside a revocation body. The caller identity is never taken
// from the body: the route binds it to the authenticated credential so a
// revoked or pending device cannot claim another device's sender authority.
function parseCutover(value) {
  exactObject(value, [
    "rotation_id",
    "roster_hash",
    "survivors",
    "wraps",
    "memberships",
    "confirmations",
    "transition",
  ]);
  return {
    rotationId: canonicalRequestId(value.rotation_id),
    rosterHash: canonicalDigest(value.roster_hash, "roster_hash"),
    survivors: requireSurvivors(value.survivors),
    wraps: requireRecordList(value.wraps, validateKeyEnvelope),
    memberships: requireRecordList(value.memberships, validateMembershipRecord),
    confirmations: requireRecordList(
      value.confirmations,
      validateEpochConfirmation,
    ),
    transition: requireCanonicalRecord(
      validateEpochTransition,
      value.transition,
    ),
  };
}

function parseRevocation(body) {
  if (!isRecord(body)) throw new ApiError("malformed_request");
  const keys = Object.keys(body);
  for (const key of keys) {
    if (
      ![
        "revocation_id",
        "device_id",
        "expected_active_key_version",
        "expected_rotation_id",
        "expected_roster_hash",
        "acknowledge_unrecoverable",
        "cutover",
      ].includes(key)
    )
      throw new ApiError("malformed_request");
  }
  for (const required of [
    "revocation_id",
    "device_id",
    "expected_active_key_version",
    "expected_rotation_id",
    "expected_roster_hash",
  ]) {
    if (!Object.hasOwn(body, required)) throw new ApiError("malformed_request");
  }
  if (
    Object.hasOwn(body, "acknowledge_unrecoverable") &&
    typeof body.acknowledge_unrecoverable !== "boolean"
  )
    throw new ApiError("malformed_request");
  const revocationId = canonicalRequestId(body.revocation_id);
  const deviceId = (() => {
    try {
      return requireDeviceId(body.device_id);
    } catch {
      throw new ApiError("malformed_request");
    }
  })();
  const expectedActiveKeyVersion = requireEpoch(
    body.expected_active_key_version,
  );
  const expectedRotationId = expectedRotationIdText(
    expectedActiveKeyVersion,
    body.expected_rotation_id,
  );
  const expectedRosterHash = canonicalDigest(
    body.expected_roster_hash,
    "expected_roster_hash",
  );
  const acknowledgeUnrecoverable = body.acknowledge_unrecoverable === true;
  let cutover = null;
  if (Object.hasOwn(body, "cutover") && body.cutover !== null)
    cutover = parseCutover(body.cutover);
  return {
    revocationId,
    deviceId,
    expectedActiveKeyVersion,
    expectedRotationId,
    expectedRosterHash,
    acknowledgeUnrecoverable,
    cutover,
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

function rotationWire(result) {
  return {
    status: result.status,
    key_state: result.keyState,
    epoch: result.epoch ? epochWire(result.epoch) : null,
    wraps: result.wraps,
    memberships: result.memberships,
    confirmations: result.confirmations,
    transition: result.transition,
  };
}

// Only public identity and state are returned. The credential, its digest, the
// expiry, and the recovery public key never leave the Worker here.
function deviceWire(record) {
  return {
    device_id: record.deviceId,
    state: record.state,
    created_at: record.createdAt,
    activated_at: record.activatedAt ?? null,
    revoked_at: record.revokedAt ?? null,
    revoked_at_key_version: record.revokedAtKeyVersion ?? null,
  };
}

function revocationWire(result) {
  return {
    status: result.status,
    device: deviceWire(result.device),
    key_state: result.keyState,
    ...(result.epoch ? { epoch: epochWire(result.epoch) } : {}),
    cutover: result.cutover
      ? {
          rotation_id: result.cutover.rotationId,
          wraps: result.cutover.wraps,
          memberships: result.cutover.memberships,
          confirmations: result.cutover.confirmations,
          transition: result.cutover.transition,
        }
      : null,
  };
}

async function rotate({
  request,
  env,
  dependencies,
  admitted,
  documentId,
  device,
}) {
  assertJsonRequest(request);
  const body = await readJsonBody(request, E2EE_LIMITS.maxRequestBytes);
  const parsed = parseRotation(body);
  requireActiveDevice(device);

  // Rotation carries no recent-auth requirement; the fixed-window bucket and the
  // 60-second spacing live in the repository beside the commit.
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
  const result = await repository.rotateDocumentEpoch({
    ownerId: admitted.session.userId,
    documentId,
    deviceId: device.deviceId,
    expectedActiveKeyVersion: parsed.expectedActiveKeyVersion,
    expectedRotationId: parsed.expectedRotationId,
    expectedRosterHash: parsed.expectedRosterHash,
    rotationId: parsed.rotationId,
    rosterHash: parsed.rosterHash,
    survivors: parsed.survivors,
    wraps: parsed.wraps,
    memberships: parsed.memberships,
    confirmations: parsed.confirmations,
    transition: parsed.transition,
  });
  return jsonResponse(200, rotationWire(result));
}

async function revoke({
  request,
  env,
  dependencies,
  admitted,
  documentId,
  device,
}) {
  assertJsonRequest(request);
  const body = await readJsonBody(request, E2EE_LIMITS.maxRequestBytes);
  const parsed = parseRevocation(body);
  requireActiveDevice(device);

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
  const result = await repository.revokeDevice({
    ownerId: admitted.session.userId,
    documentId,
    deviceId: parsed.deviceId,
    revocationId: parsed.revocationId,
    expectedActiveKeyVersion: parsed.expectedActiveKeyVersion,
    expectedRotationId: parsed.expectedRotationId,
    expectedRosterHash: parsed.expectedRosterHash,
    acknowledgeUnrecoverable: parsed.acknowledgeUnrecoverable,
    cutover: parsed.cutover
      ? { ...parsed.cutover, callerDeviceId: device.deviceId }
      : null,
  });
  return jsonResponse(200, revocationWire(result));
}

async function dispatch(request, env, dependencies) {
  const config = readPhase6KeyStateConfig(env);
  if (!config) throw new SyncError("not_found");
  assertSessionOrigin(request, config);
  const url = new URL(request.url);
  const route = matchEpochRoute(url.pathname);
  if (!route) throw new SyncError("not_found");
  if (request.method !== "POST") throw methodNotAllowed("POST");

  const isRevocation = route.kind === "revocation";
  const admission = createSessionAdmission({
    db: env.DB,
    ...(dependencies.now ? { now: dependencies.now } : {}),
  });
  const admitted = await admission.admitRequest(request, config, {
    csrf: true,
    recent: isRevocation,
    touch: true,
  });

  requireDocumentId(route.documentId);
  if (url.search !== "") throw new ApiError("malformed_request");
  const now = (dependencies.now ?? Date.now)();
  const changeRepository = createChangeRepository(
    env.DB,
    dependencies.now
      ? { now: dependencies.now, mode: "session" }
      : { mode: "session" },
  );
  // A missing and a foreign document are indistinguishable 404 before the body
  // or the device state is interpreted.
  await changeRepository.findOwnedDocument(
    admitted.session.userId,
    route.documentId,
  );
  const device = await resolveActiveDevice({
    request,
    env,
    ownerId: admitted.session.userId,
    now,
  });

  const context = {
    request,
    env,
    dependencies,
    admitted,
    documentId: route.documentId,
    device,
  };
  return isRevocation ? revoke(context) : rotate(context);
}

export async function handleEpochRequest(request, env, dependencies = {}) {
  try {
    return await dispatch(request, env, dependencies);
  } catch (error) {
    return epochErrorResponse(error);
  }
}

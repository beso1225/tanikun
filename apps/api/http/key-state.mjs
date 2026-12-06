// Phase 6 document key state (#208).
//
// Two routes own the epoch-1 initialization and the authenticated key-state
// read. They are session-authenticated, same-origin, and device-identified by
// the account-scoped `X-Tanikun-Device` credential. The Worker validates
// structure, identifiers, epochs, state, and ownership only: it never decrypts,
// verifies an AES-GCM tag, derives a key, or computes a document, record, or
// MAC digest. Every MAC, roster hash, and sealed-prefix digest is client-side.
//
// The route is closed unless the Phase 6 gate is on. A disabled gate is not
// handled here: the API router leaves the path to the active mode's ordinary
// unknown-route path, so it is indistinguishable from any other unknown route.
import {
  SYNC_LIMITS,
  SyncError,
  requireDocumentId,
} from "../../../packages/sync-contract/contract.mjs";
import {
  decodeBase64Url,
  validateEpochConfirmation,
  validateKeyEnvelope,
  validateMembershipRecord,
} from "../../../packages/sync-contract/e2ee.mjs";
import { createConfiguredAuthRateLimiter } from "../rate-limits/limiter.mjs";
import { KEY_STATE_RATE_LIMIT_POLICIES } from "../rate-limits/policy.mjs";
import { createChangeRepository } from "../repositories/changes.mjs";
import { createDeviceRepository } from "../repositories/devices.mjs";
import { requireDigestBytes } from "../repositories/e2ee-data.mjs";
import { createKeyEnvelopeRepository } from "../repositories/key-envelopes.mjs";
import { createKeyStateRepository } from "../repositories/key-state.mjs";
import { createE2eeSideRecordRepository } from "../repositories/side-records.mjs";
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
const BODY_MAX_BYTES = 64 * 1024;
const CANONICAL_TOKEN = /^[A-Za-z0-9_-]{43}$/u;
const keyStatePath = /^\/api\/v1\/sync\/documents\/([^/]+)\/key-state$/u;

const statusByCode = Object.freeze({
  malformed_request: 400,
  unauthorized: 401,
  origin_forbidden: 403,
  csrf_forbidden: 403,
  recent_auth_required: 403,
  device_revoked: 403,
  device_session_invalid: 403,
  device_key_conflict: 409,
  not_found: 404,
  method_not_allowed: 405,
  key_state_conflict: 409,
  cutoff_conflict: 409,
  key_not_initialized: 409,
  change_conflict: 409,
  request_too_large: 413,
  unsupported_media_type: 415,
  rate_limited: 429,
  temporarily_unavailable: 503,
});

export function matchKeyStateRoute(pathname) {
  if (typeof pathname !== "string") return null;
  const match = keyStatePath.exec(pathname);
  return match ? { documentId: match[1] } : null;
}

// The Phase 6 route gate is the same explicit local/test switch #207 uses.
// Session mode, a local or test app environment, and the exact configured
// Origin/RP ID are required in addition to the gate value. A missing or unknown
// configuration keeps the namespace closed.
export function readPhase6KeyStateConfig(env) {
  const session = readSessionAuthConfig(env);
  if (!session) return null;
  if (env[GATE_ENV] !== GATE_VALUE) return null;
  return Object.freeze({ ...session, keyStateRoutes: true });
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireCount(value) {
  if (!Number.isSafeInteger(value) || value < 0)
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

// The initialization request body. Every field is shape-checked before the rate
// bucket or repository work. The record validators are the shared canonical
// ones, so the Worker rejects a non-canonical MAC, point, or base64url value
// before it reaches D1.
function parseInitialization(body) {
  if (
    !isRecord(body) ||
    Object.keys(body).length !== 6 ||
    !Object.hasOwn(body, "expected_cutoff") ||
    !Object.hasOwn(body, "roster_hash") ||
    !Object.hasOwn(body, "plaintext_prefix_digest") ||
    !Object.hasOwn(body, "wrap") ||
    !Object.hasOwn(body, "membership") ||
    !Object.hasOwn(body, "confirmation")
  )
    throw new ApiError("malformed_request");
  const expectedCutoff = requireCount(body.expected_cutoff);
  const rosterHash = requireDigestBytes(
    decodeBase64Url(body.roster_hash, 32, "roster_hash"),
    "roster_hash",
  );
  const prefixDigest = requireDigestBytes(
    decodeBase64Url(
      body.plaintext_prefix_digest,
      32,
      "plaintext_prefix_digest",
    ),
    "plaintext_prefix_digest",
  );
  validateKeyEnvelope(body.wrap);
  validateMembershipRecord(body.membership);
  validateEpochConfirmation(body.confirmation);
  return {
    expectedCutoff,
    rosterHash,
    plaintextPrefixDigest: prefixDigest,
    wrap: body.wrap,
    membership: body.membership,
    confirmation: body.confirmation,
  };
}

async function resolveDevice({ request, env, ownerId, now, allowPending }) {
  const credential = await readDeviceCredential(request);
  const deviceRepository = createDeviceRepository(env.DB, { now: () => now });
  const device = await deviceRepository.findDeviceByCredentialDigest(
    ownerId,
    await sha256(credential),
    now,
  );
  if (!device) throw new SyncError("device_session_invalid");
  // A revoked device may still read its own key state and records; it may not
  // initialize an epoch, and it holds no usable epoch key anyway.
  if (device.state === "revoked") return device;
  if (device.state === "pending" && !allowPending)
    throw new SyncError("device_session_invalid");
  return device;
}

async function dispatch(request, env, dependencies) {
  const config = readPhase6KeyStateConfig(env);
  if (!config) throw new SyncError("not_found");
  assertSessionOrigin(request, config);
  const url = new URL(request.url);
  const route = matchKeyStateRoute(url.pathname);
  if (!route) throw new SyncError("not_found");
  const isPost = request.method === "POST";
  if (request.method !== "GET" && !isPost) throw methodNotAllowed("GET, POST");

  const admission = createSessionAdmission({
    db: env.DB,
    ...(dependencies.now ? { now: dependencies.now } : {}),
  });
  const admitted = await admission.admitRequest(request, config, {
    csrf: isPost,
    recent: isPost,
    touch: true,
  });

  requireDocumentId(route.documentId);
  if (url.search !== "") throw new ApiError("malformed_request");
  const ownerId = admitted.session.userId;
  const now = (dependencies.now ?? Date.now)();

  // A missing and a foreign document are indistinguishable 404 before the
  // request body or device policy is interpreted.
  const changeRepository = createChangeRepository(env.DB, {
    now: dependencies.now,
    mode: "session",
  });
  await changeRepository.findOwnedDocument(ownerId, route.documentId);

  const device = await resolveDevice({
    request,
    env,
    ownerId,
    now,
    allowPending: isPost,
  });

  if (!isPost) {
    return readKeyState(request, env, dependencies, {
      ownerId,
      documentId: route.documentId,
      device,
      now,
    });
  }
  return initializeEpochOne(request, env, dependencies, {
    ownerId,
    documentId: route.documentId,
    device,
    now,
    admitted,
  });
}

async function readKeyState(
  request,
  env,
  dependencies,
  { ownerId, documentId, device, now },
) {
  await assertEmptyBody(request);

  const keyStateRepository = createKeyStateRepository(env.DB, {
    now: () => now,
  });
  const envelopeRepository = createKeyEnvelopeRepository(env.DB, {
    now: () => now,
  });
  const sideRecords = createE2eeSideRecordRepository(env.DB, {
    now: () => now,
  });
  const [keyState, epochs, wraps, memberships, confirmations, transitions] =
    await Promise.all([
      keyStateRepository.readKeyState(ownerId, documentId),
      keyStateRepository.listEpochs(ownerId, documentId),
      envelopeRepository.listDeviceEnvelopes(
        ownerId,
        documentId,
        device.deviceId,
      ),
      readAllMemberships(sideRecords, keyStateRepository, ownerId, documentId),
      readAllConfirmations(
        sideRecords,
        keyStateRepository,
        ownerId,
        documentId,
      ),
      sideRecords.listTransitions(ownerId, documentId),
    ]);
  const document = await changeCursor(env.DB, ownerId, documentId);
  const body = {
    key_state: keyState,
    cursor: document,
    caller: { device_id: device.deviceId, state: device.state },
    epochs: epochs.map(epochWire),
    wraps,
    memberships,
    confirmations,
    transitions,
  };
  // #208 has exactly one epoch. #210 owns epoch paging; keep the unchanged
  // ADR-0013 response cap as a defensive bound in the meantime.
  if (
    new TextEncoder().encode(JSON.stringify(body)).length >
    SYNC_LIMITS.maxResponseBytes
  )
    throw new SyncError("temporarily_unavailable");
  return jsonResponse(200, body);
}

async function changeCursor(db, ownerId, documentId) {
  const row = await db
    .prepare("SELECT last_seq FROM documents WHERE id = ?1 AND owner_id = ?2")
    .bind(documentId, ownerId)
    .first();
  return row ? row.last_seq : null;
}

async function epochVersions(keyStateRepository, ownerId, documentId) {
  const epochs = await keyStateRepository.listEpochs(ownerId, documentId);
  return epochs.map((epoch) => epoch.keyVersion);
}

async function readAllMemberships(
  sideRecords,
  keyStateRepository,
  ownerId,
  documentId,
) {
  const versions = await epochVersions(keyStateRepository, ownerId, documentId);
  const records = [];
  for (const keyVersion of versions)
    records.push(
      ...(await sideRecords.listMemberships(ownerId, documentId, keyVersion)),
    );
  return records;
}

async function readAllConfirmations(
  sideRecords,
  keyStateRepository,
  ownerId,
  documentId,
) {
  const versions = await epochVersions(keyStateRepository, ownerId, documentId);
  const records = [];
  for (const keyVersion of versions)
    records.push(
      ...(await sideRecords.listConfirmations(ownerId, documentId, keyVersion)),
    );
  return records;
}

async function initializeEpochOne(
  request,
  env,
  dependencies,
  { ownerId, documentId, device, now, admitted },
) {
  assertJsonRequest(request);
  const body = await readJsonBody(request, BODY_MAX_BYTES);
  const parsed = parseInitialization(body);

  // Request shape and canonical values are validated before the fixed-window
  // initialization bucket. The bucket is an account budget (5 per hour).
  const limiter = await createConfiguredAuthRateLimiter({
    db: env.DB,
    request,
    env,
    now: dependencies.now,
  });
  await limiter.enforce([KEY_STATE_RATE_LIMIT_POLICIES.initializationAccount], {
    session: admitted.session.digest,
    account: ownerId,
  });

  const repository = createKeyStateRepository(env.DB, { now: () => now });
  const result = await repository.initializeEpoch1(ownerId, documentId, {
    deviceId: device.deviceId,
    expectedCutoff: parsed.expectedCutoff,
    rosterHash: parsed.rosterHash,
    plaintextPrefixDigest: parsed.plaintextPrefixDigest,
    wrap: parsed.wrap,
    membership: parsed.membership,
    confirmation: parsed.confirmation,
  });
  return jsonResponse(200, {
    status: result.status,
    key_state: result.keyState,
    epoch: result.epoch ? epochWire(result.epoch) : null,
    wrap: result.wrap ?? null,
    membership: result.membership ?? null,
    confirmation: result.confirmation ?? null,
  });
}

function assertJsonRequest(request) {
  const contentType = request.headers.get("Content-Type");
  if (contentType === null) throw new ApiError("unsupported_media_type");
  const mediaType = contentType.split(";", 1)[0].trim().toLowerCase();
  if (mediaType !== "application/json")
    throw new ApiError("unsupported_media_type");
}

export function keyStateErrorResponse(error) {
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
  if (code === "cutoff_conflict" && Number.isSafeInteger(error?.cutoff))
    body.cutoff = error.cutoff;
  return jsonResponse(statusByCode[code], body, headers);
}

export async function handleKeyStateRequest(request, env, dependencies = {}) {
  try {
    return await dispatch(request, env, dependencies);
  } catch (error) {
    return keyStateErrorResponse(error);
  }
}

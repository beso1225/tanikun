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
  E2EE_LIMITS,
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
import { ApiError, STATUS_BY_CODE, methodNotAllowed } from "./errors.mjs";
import { assertEmptyBody, readJsonBody } from "./json.mjs";
import { jsonResponse } from "./respond.mjs";

const GATE_ENV = "PHASE6_DEVICE_GATE";
const GATE_VALUE = "enabled";
const DEVICE_HEADER = "X-Tanikun-Device";
const BODY_MAX_BYTES = 64 * 1024;
const CANONICAL_TOKEN = /^[A-Za-z0-9_-]{43}$/u;
const keyStatePath = /^\/api\/v1\/sync\/documents\/([^/]+)\/key-state$/u;

// The shared Phase 6 status table; a local subset would drift from the
// contract when a new code is added.
const statusByCode = STATUS_BY_CODE;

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
  // The GET page owns its cursor query; initialization accepts none. The query
  // is request shape, so it is validated before document ownership and device
  // policy, exactly as the pre-paging route validated its empty query.
  if (isPost && url.search !== "") throw new ApiError("malformed_request");
  const page = isPost ? null : parseKeyStatePage(url);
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
      page,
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
  { ownerId, documentId, device, now, page },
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
  // The cursor pins the authenticated chain identity. Epoch and transition rows
  // change only through a rotation, and the roster only through an enrollment
  // or revocation; both write the key state in the same batch. Reading the
  // snapshot before and after the page therefore bounds a concurrent commit:
  // a change between the reads is an explicit abort, never a torn chain.
  const keyState = await keyStateRepository.readKeyState(ownerId, documentId);
  if (
    page.paged &&
    page.snapshot !== null &&
    !matchesSnapshot(page.snapshot, keyState)
  )
    throw keyStateConflict(keyState);

  let epochs;
  let hasMore = false;
  let wraps = [];
  let memberships = [];
  let confirmations = [];
  let transitions = [];
  if (!page.paged) {
    // The legacy no-query read: every retained epoch, the caller's wraps, and
    // every transition in one response, exactly as before paging existed.
    epochs = await keyStateRepository.listEpochs(ownerId, documentId);
    [wraps, transitions, memberships, confirmations] = await Promise.all([
      envelopeRepository.listDeviceEnvelopes(
        ownerId,
        documentId,
        device.deviceId,
      ),
      sideRecords.listTransitions(ownerId, documentId),
      sideRecords.listMembershipsBetween(ownerId, documentId),
      sideRecords.listConfirmationsBetween(ownerId, documentId),
    ]);
  } else {
    ({ epochs, hasMore } = await keyStateRepository.listEpochPage(
      ownerId,
      documentId,
      { afterKeyVersion: page.after, limit: page.limit },
    ));
    if (epochs.length > 0) {
      const lastVersion = epochs[epochs.length - 1].keyVersion;
      [wraps, transitions, memberships, confirmations] = await Promise.all([
        envelopeRepository.listDeviceEnvelopes(
          ownerId,
          documentId,
          device.deviceId,
          { afterKeyVersion: page.after, throughKeyVersion: lastVersion },
        ),
        sideRecords.listTransitionPage(ownerId, documentId, {
          afterKeyVersion: page.after,
          throughKeyVersion: lastVersion,
        }),
        sideRecords.listMembershipsBetween(ownerId, documentId, {
          afterKeyVersion: page.after,
          throughKeyVersion: lastVersion,
        }),
        sideRecords.listConfirmationsBetween(ownerId, documentId, {
          afterKeyVersion: page.after,
          throughKeyVersion: lastVersion,
        }),
      ]);
    }
  }
  const document = await changeCursor(env.DB, ownerId, documentId);
  const current = await keyStateRepository.readKeyState(ownerId, documentId);
  if (!sameSnapshot(pinOf(keyState), pinOf(current)))
    throw keyStateConflict(current);
  const lastVersion =
    epochs.length > 0
      ? epochs[epochs.length - 1].keyVersion
      : page.paged
        ? page.after
        : 0;
  const body = {
    key_state: current,
    cursor: document,
    caller: { device_id: device.deviceId, state: device.state },
    epochs: epochs.map(epochWire),
    wraps,
    memberships,
    confirmations,
    transitions,
  };
  if (page.paged)
    body.page = {
      after_key_version: lastVersion,
      limit: page.limit,
      next: hasMore
        ? nextCursor(lastVersion, page.limit, pinOf(current))
        : null,
      has_more: hasMore,
    };
  // A page keeps the unchanged ADR-0013 response cap as a defensive bound.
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

function keyStateConflict(keyState) {
  const error = new SyncError("key_state_conflict");
  if (keyState) error.keyState = keyState;
  return error;
}

// The chain identity a page pins. Server write time, append counters, and the
// plaintext cutoff are not part of it: they either never move after epoch 1 or
// are per-epoch statistics that no client uses to accept a page.
function pinOf(keyState) {
  if (!keyState) return null;
  return [
    keyState.active_key_version,
    keyState.rotation_id,
    keyState.roster_hash,
    keyState.write_paused ? 1 : 0,
    keyState.pending_cutover ? 1 : 0,
  ];
}

function sameSnapshot(left, right) {
  if (left === null && right === null) return true;
  if (!left || !right || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function matchesSnapshot(snapshot, keyState) {
  return sameSnapshot(snapshot, pinOf(keyState));
}

function encodeSnapshot(pin) {
  return [
    "v1",
    String(pin[0]),
    pin[1],
    pin[2],
    String(pin[3]),
    String(pin[4]),
  ].join(".");
}

const POSITIVE_INTEGER = /^[1-9][0-9]*$/u;
const COUNT_INTEGER = /^(0|[1-9][0-9]*)$/u;
const FLAG = /^[01]$/u;

function canonicalDigestText(value, field) {
  if (typeof value !== "string") throw new ApiError("malformed_request");
  try {
    decodeBase64Url(value, 32, field);
  } catch {
    throw new ApiError("malformed_request");
  }
  return value;
}

// The snapshot token is `v1.<epoch>.<rotation_id>.<roster_hash>.<paused>.<pending>`.
// Rotation id is empty for epoch 1 and a 16-byte canonical token afterwards.
function decodeSnapshot(text) {
  const parts = text.split(".");
  if (parts.length !== 6 || parts[0] !== "v1")
    throw new ApiError("malformed_request");
  if (!POSITIVE_INTEGER.test(parts[1])) throw new ApiError("malformed_request");
  const version = Number(parts[1]);
  if (!Number.isSafeInteger(version) || version < 1)
    throw new ApiError("malformed_request");
  if (version === 1) {
    if (parts[2] !== "") throw new ApiError("malformed_request");
  } else if (typeof parts[2] !== "string" || parts[2].length === 0) {
    throw new ApiError("malformed_request");
  } else {
    try {
      decodeBase64Url(parts[2], 16, "rotation_id");
    } catch {
      throw new ApiError("malformed_request");
    }
  }
  const rosterHash = canonicalDigestText(parts[3], "roster_hash");
  if (!FLAG.test(parts[4]) || !FLAG.test(parts[5]))
    throw new ApiError("malformed_request");
  return [version, parts[2], rosterHash, Number(parts[4]), Number(parts[5])];
}

function parseKeyStatePage(url) {
  // An empty query keeps the legacy full response so an existing client that
  // reads `epochs` and `wraps` directly keeps working beyond 16 epochs. Paging
  // applies only when the client sends at least one cursor parameter.
  const keys = [...url.searchParams.keys()];
  if (keys.length === 0)
    return { paged: false, after: 0, limit: null, snapshot: null };
  const values = new Map();
  for (const [key, value] of url.searchParams) {
    if (
      (key !== "after_key_version" && key !== "limit" && key !== "snapshot") ||
      values.has(key)
    )
      throw new ApiError("malformed_request");
    values.set(key, value);
  }
  const readInteger = (name, fallback) => {
    if (!values.has(name)) return fallback;
    const raw = values.get(name);
    if (!COUNT_INTEGER.test(raw)) throw new ApiError("malformed_request");
    const number = Number(raw);
    if (!Number.isSafeInteger(number)) throw new ApiError("malformed_request");
    return number;
  };
  const after = readInteger("after_key_version", 0);
  const limit = readInteger("limit", E2EE_LIMITS.maxEpochPage);
  if (limit < 1 || limit > E2EE_LIMITS.maxEpochPage)
    throw new ApiError("malformed_request");
  const snapshot = values.has("snapshot")
    ? decodeSnapshot(values.get("snapshot"))
    : null;
  // A continuation without its pinned chain cannot be verified, so it is a
  // malformed request rather than an unverified page.
  if (snapshot === null && after > 0) throw new ApiError("malformed_request");
  return { paged: true, after, limit, snapshot };
}

function nextCursor(lastVersion, limit, pin) {
  const params = new URLSearchParams();
  params.set("after_key_version", String(lastVersion));
  params.set("limit", String(limit));
  params.set("snapshot", encodeSnapshot(pin));
  return params.toString();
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

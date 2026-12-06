// Phase 6 device identity and credential maintenance (#207).
//
// These routes add a device row, a device credential, and the two-phase
// renewal, ECDSA recovery, and recovery-key replacement flows. They do not
// encrypt planner payloads, initialize key state, or expose pairing routes;
// those belong to #208, #209, and #210. The Worker never sees a device private
// key, a document key, or a payload. It stores opaque credential digests and
// verifies a device-recovery ECDSA signature as authentication plumbing.
//
// Every route is closed unless `PHASE6_DEVICE_GATE` is exactly `enabled` in a
// local or test session configuration. A disabled device path is not handled
// here: the API router leaves it to the active mode's ordinary unknown-route
// path, so it is indistinguishable from any other unknown route (including its
// Origin, CORS, status, body, and headers).
import {
  SyncError,
  requireDocumentId,
} from "../../../packages/sync-contract/contract.mjs";
import {
  decodeBase64Url,
  encodeBase64Url,
  encodeDeviceRecoveryPreimage,
} from "../../../packages/sync-contract/e2ee.mjs";
import { createConfiguredAuthRateLimiter } from "../rate-limits/limiter.mjs";
import { DEVICE_ROUTE_RATE_LIMIT_POLICIES } from "../rate-limits/policy.mjs";
import { createChangeRepository } from "../repositories/changes.mjs";
import { createDeviceRepository } from "../repositories/devices.mjs";
import {
  E2EE_STORAGE_LIMITS,
  requireChallengeId,
  requireCredential,
  requireDeviceId,
  requireOperationId,
  requirePublicKey,
  requireRecoveryId,
  requireRotationId,
  requireSignature,
} from "../repositories/e2ee-data.mjs";
import {
  assertSessionOrigin,
  createSessionAdmission,
} from "../session/admission.mjs";
import { readSessionAuthConfig } from "../webauthn/config.mjs";
import { constantTimeEqual, sha256 } from "../webauthn/session-material.mjs";
import { ApiError, methodNotAllowed } from "./errors.mjs";
import { assertEmptyBody, readJsonBody } from "./json.mjs";
import { jsonResponse } from "./respond.mjs";

const GATE_ENV = "PHASE6_DEVICE_GATE";
const GATE_VALUE = "enabled";
const DEVICE_HEADER = "X-Tanikun-Device";
const DEVICE_BODY_MAX_BYTES = 8 * 1024;
const CANONICAL_TOKEN = /^[A-Za-z0-9_-]{43}$/u;

const devicesPath = /^\/api\/v1\/sync\/documents\/([^/]+)\/devices$/u;
const deviceActionPath =
  /^\/api\/v1\/sync\/documents\/([^/]+)\/devices\/([^/]+)\/(renew\/options|renew\/confirm|recovery\/options|recovery\/verify|recovery\/confirm|recovery-key)$/u;

// Route table from docs/PHASE_6.md. `recent` maps ADR-0015's five-minute
// window. Recovery options, verify, and confirm are the only header-exempt
// device routes.
const DEVICE_ROUTES = Object.freeze({
  register: Object.freeze({
    methods: Object.freeze(["POST"]),
    allow: "POST",
    csrf: true,
    recent: false,
    body: "json",
  }),
  list: Object.freeze({
    methods: Object.freeze(["GET"]),
    allow: "GET",
    csrf: false,
    recent: false,
    body: "empty",
  }),
  renew_options: Object.freeze({
    methods: Object.freeze(["POST"]),
    allow: "POST",
    csrf: true,
    recent: false,
    body: "empty",
  }),
  renew_confirm: Object.freeze({
    methods: Object.freeze(["POST"]),
    allow: "POST",
    csrf: true,
    recent: false,
    body: "json",
  }),
  recovery_options: Object.freeze({
    methods: Object.freeze(["POST"]),
    allow: "POST",
    csrf: true,
    recent: true,
    body: "empty",
  }),
  recovery_verify: Object.freeze({
    methods: Object.freeze(["POST"]),
    allow: "POST",
    csrf: true,
    recent: true,
    body: "json",
  }),
  recovery_confirm: Object.freeze({
    methods: Object.freeze(["POST"]),
    allow: "POST",
    csrf: true,
    recent: true,
    body: "json",
  }),
  recovery_key: Object.freeze({
    methods: Object.freeze(["POST"]),
    allow: "POST",
    csrf: true,
    recent: true,
    body: "json",
  }),
});

const statusByCode = Object.freeze({
  malformed_request: 400,
  unauthorized: 401,
  authentication_failed: 401,
  device_recovery_failed: 401,
  origin_forbidden: 403,
  csrf_forbidden: 403,
  recent_auth_required: 403,
  device_revoked: 403,
  device_session_invalid: 403,
  not_found: 404,
  method_not_allowed: 405,
  device_key_conflict: 409,
  device_limit_exceeded: 409,
  device_pending: 409,
  credential_rotation_stale: 409,
  request_too_large: 413,
  unsupported_media_type: 415,
  rate_limited: 429,
  temporarily_unavailable: 503,
});

// The Phase 6 device gate is fail-closed and layered on the Phase 5 session
// configuration: session mode, a local or test app environment, the exact
// configured origin and RP ID, and a valid rate-limit key are all required in
// addition to the explicit gate value. A missing, unknown, or conflicting
// configuration returns null, which the API router treats as a disabled
// namespace.
export function readPhase6DeviceConfig(env) {
  const session = readSessionAuthConfig(env);
  if (!session) return null;
  if (env[GATE_ENV] !== GATE_VALUE) return null;
  return Object.freeze({ ...session, deviceRoutes: true });
}

export function matchDeviceRoute(pathname) {
  if (typeof pathname !== "string") return null;
  const list = devicesPath.exec(pathname);
  // The collection path is a POST registration and a GET list; the caller
  // resolves the method-specific kind after the route match.
  if (list) return { kind: "collection", documentId: list[1] };
  const action = deviceActionPath.exec(pathname);
  if (!action) return null;
  return {
    kind: action[3].replaceAll("/", "_").replaceAll("-", "_"),
    documentId: action[1],
    deviceId: action[2],
  };
}

export function deviceErrorResponse(error) {
  const code =
    typeof error?.code === "string" && Object.hasOwn(statusByCode, error.code)
      ? error.code
      : "temporarily_unavailable";
  const headers = {};
  if (code === "method_not_allowed" && typeof error?.allow === "string")
    headers.Allow = error.allow;
  if (code === "rate_limited" && Number.isSafeInteger(error?.retryAfter))
    headers["Retry-After"] = String(error.retryAfter);
  return jsonResponse(statusByCode[code], { error: { code } }, headers);
}

function deviceWire(record) {
  // Server-derivable metadata only. `last_seen` is deliberately absent because
  // the device-blind append cannot be attributed to a device. The credential,
  // the recovery private key, and every key material field stay server-side.
  return {
    device_id: record.deviceId,
    created_at: record.createdAt,
    state: record.state,
    activated_at: record.activatedAt,
    revoked_at: record.revokedAt,
    credential_expires_at: record.credentialExpiresAt,
  };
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

function shapeObject(value, required, optional = []) {
  if (!isRecord(value)) throw new ApiError("malformed_request");
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new ApiError("malformed_request");
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) throw new ApiError("malformed_request");
  }
  return value;
}

function assertJsonRequest(request) {
  const contentType = request.headers.get("Content-Type");
  if (contentType === null) throw new ApiError("unsupported_media_type");
  const mediaType = contentType.split(";", 1)[0].trim().toLowerCase();
  if (mediaType !== "application/json")
    throw new ApiError("unsupported_media_type");
}

function randomBytes(length) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

function requireGenerator(generator, length) {
  const bytes = generator();
  if (!(bytes instanceof Uint8Array) || bytes.length !== length)
    throw new SyncError("temporarily_unavailable");
  return bytes;
}

function sameBytes(left, right) {
  if (!(left instanceof Uint8Array) || !(right instanceof Uint8Array))
    return false;
  return constantTimeEqual(left, right);
}

async function readCredentialHeader(request) {
  const raw = request.headers.get(DEVICE_HEADER);
  if (raw === null || !CANONICAL_TOKEN.test(raw))
    throw new SyncError("device_session_invalid");
  try {
    return decodeBase64Url(raw, 32, "device_credential");
  } catch {
    throw new SyncError("device_session_invalid");
  }
}

// A presented credential is classified against the current digest and, only
// where the route allows it, the ten-minute grace predecessor. An expired
// current credential never authenticates anything.
function credentialKind(device, digest, current) {
  if (
    device.credentialExpiresAt > current &&
    sameBytes(device.credentialDigest, digest)
  )
    return "current";
  if (
    device.graceCredentialDigest !== null &&
    device.graceExpiresAt !== null &&
    device.graceExpiresAt > current &&
    sameBytes(device.graceCredentialDigest, digest)
  )
    return "grace";
  return null;
}

function requireMaintenanceState(device) {
  if (device.state === "pending") throw new SyncError("device_pending");
  if (device.state !== "active" && device.state !== "revoked")
    throw new SyncError("device_revoked");
}

async function verifyRecoverySignature({
  publicKey,
  accountHandle,
  deviceId,
  challenge,
  signature,
}) {
  let key;
  try {
    key = await crypto.subtle.importKey(
      "jwk",
      { kty: "EC", crv: "P-256", x: publicKey.x, y: publicKey.y },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
  } catch {
    return false;
  }
  let preimage;
  try {
    preimage = encodeDeviceRecoveryPreimage({
      account_handle: accountHandle,
      device_id: deviceId,
      challenge,
    });
  } catch {
    return false;
  }
  try {
    return await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      signature,
      preimage,
    );
  } catch {
    return false;
  }
}

// Request shape and canonical values are validated before the fixed-window
// rate bucket. The handlers keep state, window, session-binding, and signature
// validation after it, matching the Phase 5 order.
function parseDeviceBody(kind, body) {
  if (kind === "register") {
    shapeObject(
      body,
      ["device_id", "public_key", "recovery_public_key"],
      ["registration_recovery"],
    );
    const deviceId = requireDeviceId(body.device_id);
    const publicKey = requirePublicKey(body.public_key);
    const recoveryPublicKey = requirePublicKey(
      body.recovery_public_key,
      "recovery_public_key",
    );
    const registrationRecovery =
      body.registration_recovery === undefined
        ? null
        : decodeBase64Url(
            requireCredential(body.registration_recovery),
            32,
            "device_credential",
          );
    return { deviceId, publicKey, recoveryPublicKey, registrationRecovery };
  }
  if (kind === "renew_confirm") {
    exactObject(body, ["rotation_id", "credential"]);
    return {
      rotationId: requireRotationId(body.rotation_id),
      credential: decodeBase64Url(
        requireCredential(body.credential),
        32,
        "device_credential",
      ),
    };
  }
  if (kind === "recovery_verify") {
    exactObject(body, ["challenge_id", "signature"]);
    return {
      challengeId: requireChallengeId(body.challenge_id),
      signature: decodeBase64Url(
        requireSignature(body.signature),
        64,
        "ecdsa_signature",
      ),
    };
  }
  if (kind === "recovery_confirm") {
    exactObject(body, ["recovery_id", "credential"]);
    return {
      recoveryId: requireRecoveryId(body.recovery_id),
      credential: decodeBase64Url(
        requireCredential(body.credential),
        32,
        "device_credential",
      ),
    };
  }
  if (kind === "recovery_key") {
    exactObject(body, ["operation_id", "recovery_public_key"]);
    return {
      operationId: requireOperationId(body.operation_id),
      recoveryPublicKey: requirePublicKey(
        body.recovery_public_key,
        "recovery_public_key",
      ),
    };
  }
  throw new ApiError("not_found");
}

async function enforceRouteRate({
  request,
  env,
  dependencies,
  admitted,
  kind,
  deviceId,
}) {
  const policies = DEVICE_ROUTE_RATE_LIMIT_POLICIES[kind];
  if (!policies) throw new ApiError("not_found");
  if (policies.length === 0) return;
  const limiter = await createConfiguredAuthRateLimiter({
    db: env.DB,
    request,
    env,
    now: dependencies.now,
  });
  await limiter.enforce(policies, {
    session: admitted.session.digest,
    account: admitted.session.userId,
    ...(deviceId === undefined ? {} : { device: deviceId }),
  });
}

async function readRouteBody(request, spec) {
  if (spec.body === "json") {
    assertJsonRequest(request);
    return readJsonBody(request, DEVICE_BODY_MAX_BYTES);
  }
  await assertEmptyBody(request);
  return null;
}

async function registerDevice({
  request,
  admitted,
  dependencies,
  deviceRepository,
  clock,
  parsed,
}) {
  const sessionDigest = admitted.session.digest;
  const now = clock();
  const credentialLifetime = E2EE_STORAGE_LIMITS.deviceCredentialLifetimeMs;
  const credential = requireGenerator(
    dependencies.newCredential ?? (() => randomBytes(32)),
    32,
  );
  const credentialDigest = await sha256(credential);
  const credentialExpiresAt = now + credentialLifetime;

  let outcome = null;
  if (parsed.registrationRecovery !== null) {
    outcome = await deviceRepository.registerPendingDevice({
      ownerId: admitted.session.userId,
      deviceId: parsed.deviceId,
      publicKey: parsed.publicKey,
      recoveryPublicKey: parsed.recoveryPublicKey,
      credentialDigest,
      registrationRecoveryDigest: await sha256(parsed.registrationRecovery),
      credentialExpiresAt,
      sessionDigest,
    });
  }
  let existing;
  if (outcome !== null && outcome.created) {
    return jsonResponse(200, {
      device: deviceWire(outcome.device),
      credential: encodeBase64Url(credential),
      credential_revision: outcome.device.credentialRevision,
    });
  }
  existing = await deviceRepository.findDeviceCredentials(
    admitted.session.userId,
    parsed.deviceId,
  );
  if (existing === null) {
    // A new row always needs the browser's pre-written bootstrap proof.
    if (parsed.registrationRecovery === null)
      throw new ApiError("malformed_request");
    throw new SyncError("not_found");
  }
  if (outcome === null && !samePublicKey(existing.publicKey, parsed.publicKey))
    throw new SyncError("device_key_conflict");

  // A current credential, including one held by an active or revoked row, is
  // idempotent and never re-issues. It also proves the credential is installed,
  // so this is the authenticated completion acknowledgement that clears the
  // retained bootstrap digest on a pending row. A plain session-only
  // re-registration is refused because the server cannot distinguish it from
  // another same-account browser.
  let presented = null;
  try {
    presented = await readCredentialHeader(request);
  } catch {
    presented = null;
  }
  if (presented !== null) {
    const presentedDigest = await sha256(presented);
    if (
      credentialKind(existing, presentedDigest, now) === "current" &&
      existing.publicKey.crv === parsed.publicKey.crv &&
      existing.publicKey.x === parsed.publicKey.x &&
      existing.publicKey.y === parsed.publicKey.y
    ) {
      // A pending row with a live bootstrap proof acknowledges only when the
      // presented credential is still the installed one and the digest is
      // cleared (or was already absent). A zero-row clear after a concurrent
      // replacement is not a successful acknowledgement.
      if (
        existing.state === "pending" &&
        existing.registrationRecoveryDigest !== null
      ) {
        const acknowledged =
          await deviceRepository.clearRegistrationRecoveryDigest({
            ownerId: admitted.session.userId,
            deviceId: parsed.deviceId,
            credentialDigest: presentedDigest,
            sessionDigest,
          });
        if (!acknowledged.acknowledged)
          throw new SyncError("device_session_invalid");
        return jsonResponse(200, {
          device: deviceWire(acknowledged.device),
        });
      }
      return jsonResponse(200, { device: deviceWire(existing) });
    }
  }

  // A lost first response is recovered once by the bootstrap recovery secret
  // the browser wrote before the request. The conditional update clears the
  // digest, so a second presentation is refused.
  if (
    parsed.registrationRecovery !== null &&
    existing.state === "pending" &&
    existing.activatedAt === null &&
    existing.registrationRecoveryDigest !== null &&
    sameBytes(
      existing.registrationRecoveryDigest,
      await sha256(parsed.registrationRecovery),
    )
  ) {
    const issued = requireGenerator(
      dependencies.newCredential ?? (() => randomBytes(32)),
      32,
    );
    const installed = await deviceRepository.installRegistrationCredential({
      ownerId: admitted.session.userId,
      deviceId: parsed.deviceId,
      expectedRegistrationRecoveryDigest: await sha256(
        parsed.registrationRecovery,
      ),
      credentialDigest: await sha256(issued),
      credentialExpiresAt: now + credentialLifetime,
      sessionDigest,
    });
    if (installed.updated)
      return jsonResponse(200, {
        device: deviceWire(installed.device),
        credential: encodeBase64Url(issued),
        credential_revision: installed.device.credentialRevision,
      });
  }
  throw new SyncError("device_session_invalid");
}

function samePublicKey(left, right) {
  return left.crv === right.crv && left.x === right.x && left.y === right.y;
}

async function listDevices({ admitted, deviceRepository }) {
  const devices = await deviceRepository.listDevices(admitted.session.userId);
  return jsonResponse(200, { devices: devices.map(deviceWire) });
}

async function renewOptions({
  request,
  admitted,
  dependencies,
  device,
  deviceId,
  deviceRepository,
  clock,
}) {
  const now = clock();
  const presented = await readCredentialHeader(request);
  const presentedDigest = await sha256(presented);
  if (credentialKind(device, presentedDigest, now) !== "current")
    throw new SyncError("device_session_invalid");
  requireMaintenanceState(device);
  if (
    now <
    device.credentialExpiresAt - E2EE_STORAGE_LIMITS.credentialRenewalWindowMs
  )
    throw new SyncError("credential_rotation_stale");

  const rotationId = requireGenerator(
    dependencies.newRotationId ?? (() => randomBytes(16)),
    16,
  );
  const credential = requireGenerator(
    dependencies.newCredential ?? (() => randomBytes(32)),
    32,
  );
  const staged = await deviceRepository.stageCredentialCandidate({
    ownerId: admitted.session.userId,
    deviceId,
    purpose: "renewal",
    operationId: encodeBase64Url(rotationId),
    credentialDigest: await sha256(credential),
    sessionDigest: admitted.session.digest,
    expectedCredentialRevision: device.credentialRevision,
    expectedRecoveryKeyRevision: device.recoveryKeyRevision,
    expectedCredentialDigest: presentedDigest,
    requireRecentAuth: false,
  });
  return jsonResponse(200, {
    rotation_id: encodeBase64Url(rotationId),
    credential: encodeBase64Url(credential),
    expires_at: staged.expiresAt,
  });
}

async function readCommittedRenewalView({
  admitted,
  deviceRepository,
  deviceId,
  rotationId,
  candidateDigest,
  presentedDigest,
  clock,
}) {
  const view = await deviceRepository.findCommittedCredentialOperationView({
    ownerId: admitted.session.userId,
    deviceId,
    purpose: "renewal",
    operationId: rotationId,
  });
  if (
    view === null ||
    !sameBytes(view.operation.credentialDigest, candidateDigest)
  )
    return null;
  const kind = credentialKind(view.device, presentedDigest, clock());
  if (kind === "current") return view;
  if (kind === "grace" && view.device.graceExpiresAt > clock()) return view;
  // The exact operation exists, but this header is not the installed candidate
  // or its live grace predecessor: credential misuse, not stale state.
  throw new SyncError("device_session_invalid");
}

async function renewConfirm({
  request,
  admitted,
  device,
  deviceId,
  deviceRepository,
  clock,
  parsed,
}) {
  const candidateDigest = await sha256(parsed.credential);
  const presented = await readCredentialHeader(request);
  const presentedDigest = await sha256(presented);

  // Resolve an exact committed read-back against one guarded view before any
  // local snapshot classification, so a concurrent duplicate or a previous
  // commit returns the same committed expiry and grace projection.
  const committedView = await readCommittedRenewalView({
    admitted,
    deviceRepository,
    deviceId,
    rotationId: parsed.rotationId,
    candidateDigest,
    presentedDigest,
    clock,
  });
  if (committedView !== null)
    return jsonResponse(200, {
      device: deviceWire(committedView.device),
      grace_expires_at: committedView.device.graceExpiresAt,
      credential_revision: committedView.device.credentialRevision,
    });

  const now = clock();
  const kind = credentialKind(device, presentedDigest, now);
  if (kind === null) throw new SyncError("device_session_invalid");
  requireMaintenanceState(device);
  // A grace predecessor authorizes only the exact committed read-back handled
  // above. Anything else with it is credential misuse.
  if (kind === "grace") throw new SyncError("device_session_invalid");

  const lifetime = E2EE_STORAGE_LIMITS.deviceCredentialLifetimeMs;
  const graceLifetime = E2EE_STORAGE_LIMITS.credentialGraceLifetimeMs;
  try {
    const installed = await deviceRepository.installCredentialCandidate({
      ownerId: admitted.session.userId,
      deviceId,
      purpose: "renewal",
      operationId: parsed.rotationId,
      sessionDigest: admitted.session.digest,
      expectedCandidateDigest: candidateDigest,
      expectedCredentialRevision: device.credentialRevision,
      expectedRecoveryKeyRevision: device.recoveryKeyRevision,
      credentialExpiresAt: now + lifetime,
      graceExpiresAt: now + graceLifetime,
      // Keep the committed read-back available beyond the predecessor's
      // ten-minute grace, until the installed credential itself expires.
      readBackExpiresAt: now + lifetime,
      requireRecentAuth: false,
    });
    return jsonResponse(200, {
      device: deviceWire(installed.device),
      grace_expires_at: installed.graceExpiresAt,
      credential_revision: installed.device.credentialRevision,
    });
  } catch (error) {
    if (error?.code !== "credential_rotation_stale") throw error;
    // A concurrent duplicate can lose the CAS after the operation committed.
    const readBack = await readCommittedRenewalView({
      admitted,
      deviceRepository,
      deviceId,
      rotationId: parsed.rotationId,
      candidateDigest,
      presentedDigest,
      clock,
    });
    if (readBack !== null)
      return jsonResponse(200, {
        device: deviceWire(readBack.device),
        grace_expires_at: readBack.device.graceExpiresAt,
        credential_revision: readBack.device.credentialRevision,
      });
    throw error;
  }
}

async function recoveryOptions({
  dependencies,
  admitted,
  device,
  deviceId,
  deviceRepository,
}) {
  requireMaintenanceState(device);
  const challengeId = requireGenerator(
    dependencies.newDeviceChallengeId ?? (() => randomBytes(16)),
    16,
  );
  const challenge = requireGenerator(
    dependencies.newChallenge ?? (() => randomBytes(32)),
    32,
  );
  const staged = await deviceRepository.stageRecoveryChallenge({
    ownerId: admitted.session.userId,
    deviceId,
    challengeId: encodeBase64Url(challengeId),
    challenge: encodeBase64Url(challenge),
    sessionDigest: admitted.session.digest,
    expectedCredentialRevision: device.credentialRevision,
    expectedRecoveryKeyRevision: device.recoveryKeyRevision,
    requireRecentAuth: true,
  });
  return jsonResponse(200, {
    challenge_id: encodeBase64Url(challengeId),
    challenge: encodeBase64Url(challenge),
    expires_at: staged.expiresAt,
  });
}

async function recoveryVerify({
  dependencies,
  admitted,
  device,
  deviceId,
  deviceRepository,
  clock,
  parsed,
}) {
  const now = clock();
  requireMaintenanceState(device);

  const challenge = await deviceRepository.findRecoveryChallenge(
    admitted.session.userId,
    deviceId,
    parsed.challengeId,
  );
  if (
    challenge === null ||
    challenge.consumedAt !== null ||
    challenge.expiresAt <= now ||
    !sameBytes(challenge.sessionDigest, admitted.session.digest) ||
    challenge.credentialRevision !== device.credentialRevision ||
    challenge.recoveryKeyRevision !== device.recoveryKeyRevision
  )
    throw new SyncError("device_recovery_failed");

  const verified = await verifyRecoverySignature({
    publicKey: device.recoveryPublicKey,
    accountHandle: admitted.session.account.handle,
    deviceId,
    challenge: encodeBase64Url(challenge.challenge),
    signature: parsed.signature,
  });
  if (!verified) {
    // A failed signature still consumes the one-time challenge, so it cannot
    // be retried with a different signature.
    await deviceRepository.consumeRecoveryChallenge({
      ownerId: admitted.session.userId,
      deviceId,
      challengeId: parsed.challengeId,
      sessionDigest: admitted.session.digest,
      requireRecentAuth: true,
    });
    throw new SyncError("device_recovery_failed");
  }

  const recoveryId = requireGenerator(
    dependencies.newRecoveryId ?? (() => randomBytes(16)),
    16,
  );
  const credential = requireGenerator(
    dependencies.newCredential ?? (() => randomBytes(32)),
    32,
  );
  const staged = await deviceRepository.stageRecoveryCandidate({
    ownerId: admitted.session.userId,
    deviceId,
    challengeId: parsed.challengeId,
    recoveryId: encodeBase64Url(recoveryId),
    credentialDigest: await sha256(credential),
    sessionDigest: admitted.session.digest,
    expectedCredentialRevision: device.credentialRevision,
    expectedRecoveryKeyRevision: device.recoveryKeyRevision,
    requireRecentAuth: true,
  });
  return jsonResponse(200, {
    recovery_id: encodeBase64Url(recoveryId),
    credential: encodeBase64Url(credential),
    expires_at: staged.expiresAt,
  });
}

async function recoveryConfirm({
  admitted,
  device,
  deviceId,
  deviceRepository,
  clock,
  parsed,
}) {
  const candidateDigest = await sha256(parsed.credential);
  const now = clock();
  requireMaintenanceState(device);

  const view = await deviceRepository.findCommittedCredentialOperationView({
    ownerId: admitted.session.userId,
    deviceId,
    purpose: "recovery",
    operationId: parsed.recoveryId,
  });
  if (
    view !== null &&
    sameBytes(view.operation.credentialDigest, candidateDigest)
  )
    return jsonResponse(200, {
      device: deviceWire(view.device),
      grace_expires_at: view.device.graceExpiresAt,
      credential_revision: view.device.credentialRevision,
    });

  const lifetime = E2EE_STORAGE_LIMITS.deviceCredentialLifetimeMs;
  const graceLifetime = E2EE_STORAGE_LIMITS.credentialGraceLifetimeMs;
  try {
    const installed = await deviceRepository.installCredentialCandidate({
      ownerId: admitted.session.userId,
      deviceId,
      purpose: "recovery",
      operationId: parsed.recoveryId,
      sessionDigest: admitted.session.digest,
      expectedCandidateDigest: candidateDigest,
      expectedCredentialRevision: device.credentialRevision,
      expectedRecoveryKeyRevision: device.recoveryKeyRevision,
      credentialExpiresAt: now + lifetime,
      graceExpiresAt: now + graceLifetime,
      readBackExpiresAt: now + lifetime,
      requireRecentAuth: true,
    });
    return jsonResponse(200, {
      device: deviceWire(installed.device),
      grace_expires_at: installed.graceExpiresAt,
      credential_revision: installed.device.credentialRevision,
    });
  } catch (error) {
    if (error?.code !== "credential_rotation_stale") throw error;
    // A concurrent duplicate can lose the CAS after the operation committed.
    const readBack =
      await deviceRepository.findCommittedCredentialOperationView({
        ownerId: admitted.session.userId,
        deviceId,
        purpose: "recovery",
        operationId: parsed.recoveryId,
      });
    if (
      readBack !== null &&
      sameBytes(readBack.operation.credentialDigest, candidateDigest)
    )
      return jsonResponse(200, {
        device: deviceWire(readBack.device),
        grace_expires_at: readBack.device.graceExpiresAt,
        credential_revision: readBack.device.credentialRevision,
      });
    throw error;
  }
}

async function replaceRecoveryKey({
  request,
  admitted,
  dependencies,
  device,
  deviceId,
  deviceRepository,
  clock,
  parsed,
}) {
  const now = clock();
  const presented = await readCredentialHeader(request);
  const presentedDigest = await sha256(presented);
  if (credentialKind(device, presentedDigest, now) !== "current")
    throw new SyncError("device_session_invalid");
  requireMaintenanceState(device);

  // Test-only deterministic interleaving point: the snapshot above was read by
  // the route; a test may advance the credential here before the joined
  // operation lookup. Production never supplies this dependency.
  if (typeof dependencies?.beforeRecoveryKeyLookup === "function")
    await dependencies.beforeRecoveryKeyLookup();

  const existing = await deviceRepository.findRecoveryKeyOperationView(
    admitted.session.userId,
    parsed.operationId,
  );
  if (existing !== null) {
    // The retry is authorized only by the credential that is current in the
    // same joined row that produced this retry result.
    if (credentialKind(existing.device, presentedDigest, clock()) !== "current")
      throw new SyncError("device_session_invalid");
    const sameKey =
      existing.operation.recoveryPublicKey.crv ===
        parsed.recoveryPublicKey.crv &&
      existing.operation.recoveryPublicKey.x === parsed.recoveryPublicKey.x &&
      existing.operation.recoveryPublicKey.y === parsed.recoveryPublicKey.y;
    if (existing.operation.deviceId === deviceId && sameKey)
      return jsonResponse(200, { device: deviceWire(existing.device) });
    throw new SyncError("device_key_conflict");
  }

  try {
    const replaced = await deviceRepository.replaceRecoveryKey({
      ownerId: admitted.session.userId,
      deviceId,
      operationId: parsed.operationId,
      recoveryPublicKey: parsed.recoveryPublicKey,
      expectedCredentialRevision: device.credentialRevision,
      expectedRecoveryKeyRevision: device.recoveryKeyRevision,
      credentialDigest: presentedDigest,
      sessionDigest: admitted.session.digest,
    });
    return jsonResponse(200, { device: deviceWire(replaced.device) });
  } catch (error) {
    if (
      error?.code !== "credential_rotation_stale" &&
      error?.code !== "device_key_conflict"
    )
      throw error;
    // A concurrent duplicate with the same operation id can lose the insert.
    // Resolve the exact committed operation before reporting a conflict.
    const committed = await deviceRepository.findRecoveryKeyOperationView(
      admitted.session.userId,
      parsed.operationId,
    );
    if (committed !== null) {
      if (
        credentialKind(committed.device, presentedDigest, clock()) !== "current"
      )
        throw new SyncError("device_session_invalid");
    }
    if (
      committed !== null &&
      committed.operation.deviceId === deviceId &&
      committed.operation.recoveryPublicKey.crv ===
        parsed.recoveryPublicKey.crv &&
      committed.operation.recoveryPublicKey.x === parsed.recoveryPublicKey.x &&
      committed.operation.recoveryPublicKey.y === parsed.recoveryPublicKey.y
    )
      return jsonResponse(200, { device: deviceWire(committed.device) });
    throw error;
  }
}

async function dispatch(request, env, dependencies) {
  const config = readPhase6DeviceConfig(env);
  if (!config) throw new SyncError("not_found");

  assertSessionOrigin(request, config);
  const url = new URL(request.url);
  const matched = matchDeviceRoute(url.pathname);
  if (!matched) throw new SyncError("not_found");
  if (
    matched.kind === "collection" &&
    request.method !== "GET" &&
    request.method !== "POST"
  )
    throw methodNotAllowed("GET, POST");
  const kind =
    matched.kind === "collection"
      ? request.method === "POST"
        ? "register"
        : "list"
      : matched.kind;
  const route = { ...matched, kind };
  const spec = DEVICE_ROUTES[kind];
  if (!spec) throw new SyncError("not_found");
  if (!spec.methods.includes(request.method))
    throw methodNotAllowed(spec.allow);

  const admission = createSessionAdmission({
    db: env.DB,
    ...(dependencies.now ? { now: dependencies.now } : {}),
  });
  const admitted = await admission.admitRequest(request, config, {
    csrf: spec.csrf && request.method !== "GET",
    recent: spec.recent,
    touch: true,
  });

  // Path identifiers are request shape, validated after authentication and
  // before the body or any rate bucket or repository work.
  requireDocumentId(route.documentId);
  if (route.deviceId !== undefined) requireDeviceId(route.deviceId);
  if (url.search !== "") throw new ApiError("malformed_request");

  const clock = dependencies.now ?? Date.now;
  const changeRepository = createChangeRepository(
    env.DB,
    dependencies.now
      ? { now: dependencies.now, mode: "session" }
      : { mode: "session" },
  );
  // A missing and a foreign document are indistinguishable 404 before the
  // request body is interpreted for ownership.
  await changeRepository.findOwnedDocument(
    admitted.session.userId,
    route.documentId,
  );

  const deviceRepository = createDeviceRepository(
    env.DB,
    dependencies.now ? { now: dependencies.now } : {},
  );
  let device = null;
  if (route.deviceId !== undefined) {
    device = await deviceRepository.findDeviceCredentials(
      admitted.session.userId,
      route.deviceId,
    );
    if (!device) throw new SyncError("not_found");
  }

  const body = await readRouteBody(request, spec);
  const parsed = spec.body === "json" ? parseDeviceBody(kind, body) : null;

  // Shape and canonical field validation run before the fixed-window bucket;
  // state, window, session binding, and signature validation run after it.
  await enforceRouteRate({
    request,
    env,
    dependencies,
    admitted,
    kind,
    deviceId: route.deviceId,
  });

  const context = {
    request,
    admitted,
    dependencies,
    device,
    deviceId: route.deviceId,
    deviceRepository,
    clock,
    parsed,
  };
  if (kind === "register") return registerDevice(context);
  if (kind === "list") return listDevices(context);
  if (kind === "renew_options") return renewOptions(context);
  if (kind === "renew_confirm") return renewConfirm(context);
  if (kind === "recovery_options") return recoveryOptions(context);
  if (kind === "recovery_verify") return recoveryVerify(context);
  if (kind === "recovery_confirm") return recoveryConfirm(context);
  if (kind === "recovery_key") return replaceRecoveryKey(context);
  throw new SyncError("not_found");
}

export async function handleDeviceRequest(request, env, dependencies = {}) {
  try {
    return await dispatch(request, env, dependencies);
  } catch (error) {
    return deviceErrorResponse(error);
  }
}

// Canonical Phase 5 and Phase 6 abuse-limit policy. docs/PHASE_5.md and
// docs/PHASE_6.md own the accepted tables; this module is the only production
// owner of their numeric values.
//
// Scopes are server-owned values:
// - address: the Cloudflare-supplied client address, or the shared unknown
//   bucket when the trusted metadata is absent or malformed.
// - binding: SHA-256 of the __Host-tanikun_binding cookie value.
// - credential: the submitted canonical credential ID.
// - session: the SHA-256 session digest. Raw session tokens never reach this
//   module.
// - account: the internal server-owned user ID.
//
// Every bucket key is a keyed digest. A scope value is never stored raw.
const policy = (id, scope, limit, windowMs) =>
  Object.freeze({ id, scope, limit, windowMs });

export const AUTH_RATE_LIMIT_POLICIES = Object.freeze({
  challengeAddress: policy("challenge_address", "address", 30, 600_000),
  challengeBinding: policy("challenge_binding", "binding", 5, 600_000),
  registrationAddress: policy("registration_address", "address", 10, 3_600_000),
  registrationBinding: policy("registration_binding", "binding", 5, 600_000),
  signInAddress: policy("sign_in_address", "address", 60, 600_000),
  signInBinding: policy("sign_in_binding", "binding", 10, 600_000),
  signInCredential: policy("sign_in_credential", "credential", 10, 600_000),
  stepUpSession: policy("step_up_session", "session", 10, 600_000),
  credentialAccount: policy("credential_account", "account", 10, 3_600_000),
  logoutAllAccount: policy("logout_all_account", "account", 5, 3_600_000),
  sessionStatusSession: policy(
    "session_status_session",
    "session",
    120,
    60_000,
  ),
  syncSession: policy("sync_session", "session", 120, 60_000),
});

// Phase 6 device routes. The contract owns the values in docs/PHASE_6.md
// ("Caps and rate limits"); this module is the only production owner of the
// numeric copies. The `device` scope is the canonical device identifier for
// the route's own device, never a credential or a key.
export const DEVICE_RATE_LIMIT_POLICIES = Object.freeze({
  registrationAccount: policy(
    "device_registration_account",
    "account",
    10,
    3_600_000,
  ),
  renewOptionsAccount: policy(
    "device_renew_options_account",
    "account",
    10,
    3_600_000,
  ),
  renewConfirmAccount: policy(
    "device_renew_confirm_account",
    "account",
    20,
    3_600_000,
  ),
  recoveryOptionsDevice: policy(
    "device_recovery_options_device",
    "device",
    5,
    600_000,
  ),
  recoveryOptionsAccount: policy(
    "device_recovery_options_account",
    "account",
    20,
    3_600_000,
  ),
  recoveryVerifyDevice: policy(
    "device_recovery_verify_device",
    "device",
    10,
    600_000,
  ),
  recoveryConfirmAccount: policy(
    "device_recovery_confirm_account",
    "account",
    20,
    3_600_000,
  ),
  recoveryKeyAccount: policy(
    "device_recovery_key_account",
    "account",
    5,
    3_600_000,
  ),
});

// Device list is an unbudgeted authenticated read, like the Phase 5 credential
// list. Every mutating device route charges at least one account bucket.
// Phase 6 key state (#208). The contract owns the initialization budget in
// docs/PHASE_6.md ("Caps and rate limits"). The GET key-state read is an
// authenticated, unbudgeted read like the device list.
export const KEY_STATE_RATE_LIMIT_POLICIES = Object.freeze({
  initializationAccount: policy(
    "key_state_initialization_account",
    "account",
    5,
    3_600_000,
  ),
});

// Device list is an unbudgeted authenticated read, like the Phase 5 credential
// list. Every mutating device route charges at least one account bucket.
export const DEVICE_ROUTE_RATE_LIMIT_POLICIES = Object.freeze({
  register: Object.freeze([DEVICE_RATE_LIMIT_POLICIES.registrationAccount]),
  list: Object.freeze([]),
  renew_options: Object.freeze([
    DEVICE_RATE_LIMIT_POLICIES.renewOptionsAccount,
  ]),
  renew_confirm: Object.freeze([
    DEVICE_RATE_LIMIT_POLICIES.renewConfirmAccount,
  ]),
  recovery_options: Object.freeze([
    DEVICE_RATE_LIMIT_POLICIES.recoveryOptionsDevice,
    DEVICE_RATE_LIMIT_POLICIES.recoveryOptionsAccount,
  ]),
  recovery_verify: Object.freeze([
    DEVICE_RATE_LIMIT_POLICIES.recoveryVerifyDevice,
  ]),
  recovery_confirm: Object.freeze([
    DEVICE_RATE_LIMIT_POLICIES.recoveryConfirmAccount,
  ]),
  recovery_key: Object.freeze([DEVICE_RATE_LIMIT_POLICIES.recoveryKeyAccount]),
});

// The route IDs come from apps/api/http/auth-routes.mjs. A missing entry is a
// programming error, not an implicit exemption. Session sync uses sync_request;
// credential removal uses the account budget, and list is an unbudgeted
// authenticated read.
export const AUTH_ROUTE_RATE_LIMIT_POLICIES = Object.freeze({
  registration_options: Object.freeze([
    AUTH_RATE_LIMIT_POLICIES.challengeAddress,
    AUTH_RATE_LIMIT_POLICIES.challengeBinding,
  ]),
  registration_verify: Object.freeze([
    AUTH_RATE_LIMIT_POLICIES.registrationAddress,
    AUTH_RATE_LIMIT_POLICIES.registrationBinding,
  ]),
  sign_in_options: Object.freeze([
    AUTH_RATE_LIMIT_POLICIES.challengeAddress,
    AUTH_RATE_LIMIT_POLICIES.challengeBinding,
  ]),
  sign_in_verify: Object.freeze([
    AUTH_RATE_LIMIT_POLICIES.signInAddress,
    AUTH_RATE_LIMIT_POLICIES.signInBinding,
    AUTH_RATE_LIMIT_POLICIES.signInCredential,
  ]),
  session_status: Object.freeze([
    AUTH_RATE_LIMIT_POLICIES.sessionStatusSession,
  ]),
  logout: Object.freeze([]),
  logout_all: Object.freeze([AUTH_RATE_LIMIT_POLICIES.logoutAllAccount]),
  step_up_options: Object.freeze([
    AUTH_RATE_LIMIT_POLICIES.challengeAddress,
    AUTH_RATE_LIMIT_POLICIES.challengeBinding,
  ]),
  step_up_verify: Object.freeze([AUTH_RATE_LIMIT_POLICIES.stepUpSession]),
  credential_add_options: Object.freeze([
    AUTH_RATE_LIMIT_POLICIES.challengeAddress,
    AUTH_RATE_LIMIT_POLICIES.challengeBinding,
    AUTH_RATE_LIMIT_POLICIES.credentialAccount,
  ]),
  credential_add_verify: Object.freeze([
    AUTH_RATE_LIMIT_POLICIES.credentialAccount,
  ]),
  credential_list: Object.freeze([]),
  credential_remove: Object.freeze([
    AUTH_RATE_LIMIT_POLICIES.credentialAccount,
  ]),
  sync_request: Object.freeze([AUTH_RATE_LIMIT_POLICIES.syncSession]),
});

// Phase 6 enrollment, approval, and rotation windows. The limiter scope only
// selects the subject field, so a device- or document-scoped Phase 6 window
// uses the `account` scope with a composite subject: the account id, the
// `account\0device` pair, or the document id. The policy id keeps every keyed
// domain separate. The three-human-attempt bound is a state-machine cap, not a
// fixed window, so it is not listed here.
export const E2EE_RATE_LIMIT_POLICIES = Object.freeze({
  pairingCreationDevice: policy(
    "e2ee_pairing_creation_device",
    "account",
    5,
    600_000,
  ),
  pairingCreationAccount: policy(
    "e2ee_pairing_creation_account",
    "account",
    20,
    3_600_000,
  ),
  pairingApprovalAccount: policy(
    "e2ee_pairing_approval_account",
    "account",
    10,
    3_600_000,
  ),
  epochRotationDocument: policy(
    "e2ee_epoch_rotation_document",
    "account",
    5,
    3_600_000,
  ),
});

// Committed rotations must be at least this far apart. It is a durability and
// replay bound rather than a request window, so it lives beside the Phase 6
// policies instead of inside the fixed-window limiter.
export const E2EE_ROTATION_SPACING_MS = 60_000;

// Enforcement rows live for one fixed window plus one hour. Cleanup is bounded
// and opportunistic; it is not part of the admission decision.
export const AUTH_RATE_LIMIT_STORAGE = Object.freeze({
  retentionMs: 3_600_000,
  cleanupBatch: 100,
});

export function rateLimitPoliciesForRoute(routeId) {
  return AUTH_ROUTE_RATE_LIMIT_POLICIES[routeId] ?? null;
}

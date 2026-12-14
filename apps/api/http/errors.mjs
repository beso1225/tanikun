export class ApiError extends Error {
  constructor(code, { allow, cursor } = {}) {
    super(code);
    this.name = "ApiError";
    this.code = code;
    if (allow !== undefined) this.allow = allow;
    if (cursor !== undefined) this.cursor = cursor;
  }
}

export function methodNotAllowed(allow) {
  return new ApiError("method_not_allowed", { allow });
}

// One status table for every Phase 6 route family and the session-sync
// envelope. Each route used to carry its own subset, so adding a code to the
// contract could map to 409 on one route and silently degrade to a 503
// `temporarily_unavailable` on another. A code that is not in this table is
// genuinely unexpected and still fails closed as 503. The table intentionally
// carries codes a given route cannot emit, so every family shares one contract
// mapping instead of a route-specific subset. Values come from the error table
// in docs/PHASE_6.md and ADR-0013.
export const STATUS_BY_CODE = Object.freeze({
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
  attempts_exceeded: 409,
  change_conflict: 409,
  credential_rotation_stale: 409,
  cursor_ahead: 409,
  cutoff_conflict: 409,
  device_key_conflict: 409,
  device_limit_exceeded: 409,
  device_pending: 409,
  epoch_budget_exhausted: 409,
  epoch_limit_exceeded: 409,
  epoch_superseded: 409,
  epoch_unknown: 409,
  key_not_initialized: 409,
  key_state_conflict: 409,
  last_device_revocation: 409,
  log_gap: 409,
  nonce_reuse: 409,
  pairing_expired: 409,
  pairing_replayed: 409,
  pairing_round_stale: 409,
  plaintext_not_allowed: 409,
  roster_mismatch: 409,
  rotation_conflict: 409,
  write_paused: 409,
  request_too_large: 413,
  unsupported_media_type: 415,
  rate_limited: 429,
  sequence_exhausted: 503,
  temporarily_unavailable: 503,
});

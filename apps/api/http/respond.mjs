import { ALLOWED_ORIGIN } from "./auth.mjs";

const statusByCode = Object.freeze({
  malformed_request: 400,
  unauthorized: 401,
  origin_forbidden: 403,
  csrf_forbidden: 403,
  not_found: 404,
  method_not_allowed: 405,
  change_conflict: 409,
  cursor_ahead: 409,
  log_gap: 409,
  // Phase 6 session append policy. These codes exist only in session mode;
  // dev-bearer never runs the key-state, pause, epoch, nonce, or budget rules.
  cutoff_conflict: 409,
  epoch_budget_exhausted: 409,
  epoch_superseded: 409,
  epoch_unknown: 409,
  key_not_initialized: 409,
  key_state_conflict: 409,
  last_device_revocation: 409,
  nonce_reuse: 409,
  plaintext_not_allowed: 409,
  roster_mismatch: 409,
  rotation_conflict: 409,
  write_paused: 409,
  device_revoked: 403,
  device_session_invalid: 403,
  recent_auth_required: 403,
  request_too_large: 413,
  unsupported_media_type: 415,
  rate_limited: 429,
  temporarily_unavailable: 503,
  sequence_exhausted: 503,
});

export function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...headers,
    },
  });
}

export function emptyResponse(status, headers = {}) {
  return new Response(null, {
    status,
    headers: { "Cache-Control": "no-store", ...headers },
  });
}

function syncError(error, { bearer }) {
  const code =
    typeof error?.code === "string" && Object.hasOwn(statusByCode, error.code)
      ? error.code
      : "temporarily_unavailable";
  const body = { error: { code } };
  if (
    (code === "cursor_ahead" || code === "log_gap") &&
    Number.isSafeInteger(error?.cursor)
  )
    body.cursor = error.cursor;
  const headers = {};
  if (bearer && code === "unauthorized") headers["WWW-Authenticate"] = "Bearer";
  if (code === "method_not_allowed" && typeof error?.allow === "string")
    headers.Allow = error.allow;
  if (code === "rate_limited" && Number.isSafeInteger(error?.retryAfter))
    headers["Retry-After"] = String(error.retryAfter);
  return jsonResponse(statusByCode[code], body, headers);
}

export function errorResponse(error) {
  return syncError(error, { bearer: true });
}

// Session-mode sync errors keep ADR-0013's protocol body and cursor shape but
// add no CORS and no WWW-Authenticate header. A browser session is not a
// bearer challenge, and the same-origin topology has no preflight path.
export function sessionErrorResponse(error) {
  return syncError(error, { bearer: false });
}

// Apply the exact-Origin CORS result after every response, including gate and
// origin failures. A disallowed or missing Origin never receives an allow
// header, but every response is origin-dependent.
export function withCors(response, request) {
  const headers = new Headers(response.headers);
  const vary = headers.get("Vary");
  if (!vary) headers.set("Vary", "Origin");
  else if (!vary.split(/\s*,\s*/i).includes("Origin"))
    headers.set("Vary", `${vary}, Origin`);
  if (request.headers.get("Origin") === ALLOWED_ORIGIN) {
    headers.set("Access-Control-Allow-Origin", ALLOWED_ORIGIN);
    headers.set("Access-Control-Expose-Headers", "Retry-After");
  } else {
    headers.delete("Access-Control-Allow-Origin");
    headers.delete("Access-Control-Expose-Headers");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

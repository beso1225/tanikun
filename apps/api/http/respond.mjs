import { ALLOWED_ORIGIN } from "./auth.mjs";
import { STATUS_BY_CODE } from "./errors.mjs";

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
    typeof error?.code === "string" && Object.hasOwn(STATUS_BY_CODE, error.code)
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
  return jsonResponse(STATUS_BY_CODE[code], body, headers);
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

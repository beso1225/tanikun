import {
  handleDeviceRequest,
  matchDeviceRoute,
  readPhase6DeviceConfig,
} from "./devices.mjs";
import { handleEpochRequest, matchEpochRoute } from "./epochs.mjs";
import {
  handleKeyStateRequest,
  matchKeyStateRoute,
  readPhase6KeyStateConfig,
} from "./key-state.mjs";
import {
  handlePairingRequest,
  matchPairingRoute,
  readPhase6PairingConfig,
} from "./pairings.mjs";
import { jsonResponse } from "./respond.mjs";
import { handleSessionAuthRequest } from "./session-auth.mjs";
import { handleSyncRequest } from "./sync.mjs";

const EXPLICIT_AUTH_MODES = new Set(["dev_bearer", "session"]);

// One Worker entry for the Phase 5 auth and sync areas plus the Phase 6 device
// routes. The mode gate runs before dispatch: an absent, unknown, or
// conflicting AUTH_MODE is an empty 404 for every auth and sync route, and no
// handler can infer a default identity. A disabled Phase 6 device gate never
// reaches the device handler: the path falls through to the active mode's
// ordinary unknown-route path, so it is indistinguishable from any other
// unknown route (including Origin, CORS, status, body, and headers) while the
// device namespace stays closed. The health endpoint stays outside this
// router.
export async function handleApiRequest(request, env, dependencies = {}) {
  if (!env || !EXPLICIT_AUTH_MODES.has(env.AUTH_MODE))
    return jsonResponse(404, { error: { code: "not_found" } });

  const { pathname } = new URL(request.url);
  if (pathname.startsWith("/api/v1/auth/"))
    return handleSessionAuthRequest(request, env, dependencies);
  if (matchDeviceRoute(pathname) && readPhase6DeviceConfig(env))
    return handleDeviceRequest(request, env, dependencies);
  // The key-state routes share the Phase 6 gate. A closed gate falls through to
  // the active mode's ordinary unknown-route path, exactly like the device
  // namespace, so the closed response stays indistinguishable.
  if (matchKeyStateRoute(pathname) && readPhase6KeyStateConfig(env))
    return handleKeyStateRequest(request, env, dependencies);
  // Epoch rotation and device revocation reuse the key-state Phase 6 gate: the
  // same session, environment, gate, and exact Origin checks. A closed gate
  // falls through to the active mode's ordinary unknown-route path.
  if (matchEpochRoute(pathname) && readPhase6KeyStateConfig(env))
    return handleEpochRequest(request, env, dependencies);
  // Pairing and enrollment share the same fail-closed gate. A closed gate falls
  // through to the active mode's ordinary unknown-route path.
  if (matchPairingRoute(pathname) && readPhase6PairingConfig(env))
    return handlePairingRequest(request, env, dependencies);
  // Sync owns its remaining route matching so the exact development and
  // session rejection orders stay in one place.
  return handleSyncRequest(request, env, dependencies);
}

// Shared Phase 6 route plumbing.
//
// The key-state, pairing, and epoch route families authenticate the same way:
// one JSON media-type check and one canonical `X-Tanikun-Device` credential.
// Keeping both here means a header, token, or error-code change can never land
// in one family and drift in the others. Device-route registration reads the
// header itself because its registration path is credential-optional, so it
// stays separate.
import { SyncError } from "../../../packages/sync-contract/contract.mjs";
import { decodeBase64Url } from "../../../packages/sync-contract/e2ee.mjs";
import { ApiError } from "./errors.mjs";

const DEVICE_HEADER = "X-Tanikun-Device";
const CANONICAL_TOKEN = /^[A-Za-z0-9_-]{43}$/u;

export function assertJsonRequest(request) {
  const contentType = request.headers.get("Content-Type");
  if (contentType === null) throw new ApiError("unsupported_media_type");
  const mediaType = contentType.split(";", 1)[0].trim().toLowerCase();
  if (mediaType !== "application/json")
    throw new ApiError("unsupported_media_type");
}

// The credential is 32 opaque bytes as 43 canonical base64url characters. A
// missing, duplicated, non-canonical, or foreign value is `device_session_invalid`
// before any repository read.
export async function readDeviceCredential(request) {
  const raw = request.headers.get(DEVICE_HEADER);
  if (raw === null || !CANONICAL_TOKEN.test(raw))
    throw new SyncError("device_session_invalid");
  try {
    return decodeBase64Url(raw, 32, "device_credential");
  } catch {
    throw new SyncError("device_session_invalid");
  }
}

import {
  CREDENTIAL_RENEWAL_MARGIN_MS,
  CREDENTIAL_RENEWAL_WINDOW_MS,
  createDeviceKeyStore,
} from "./device-keys.js";
import {
  createEnrollmentCoordinator,
  createPairingHttpTransport,
} from "./e2ee-enrollment.js";
import {
  createDeviceHttpTransport,
  createE2eeSession,
  createKeyStateTransport,
} from "./e2ee-sync.js";
import { createSessionStatusClient } from "./sync-session.js";
import { createSyncTransport, SYNC_TRANSPORT_MODES } from "./sync-transport.js";

// Optional local runtime configuration, set before this module loads. The
// mode is explicit; there is no token-or-cookie inference and no implicit dev
// fallback.
//   dev_bearer: { mode: "dev_bearer", apiOrigin, token, maxRetry? }
//   session:    { mode: "session", apiOrigin?, expectedAccountHandle?, maxRetry? }
// Session mode never receives a runtime token. #183 owns sign-in UI and local
// account partitioning; this shell only consumes the session status.

const CONFIG = globalThis["__TANIKUN_SYNC_CONFIG__"];
const M = SYNC_TRANSPORT_MODES;
const STATUS_LABELS = Object.freeze({
  starting: "同期準備中",
  syncing: "同期中",
  synced: "同期済み",
  offline: "オフライン",
  error: "同期エラー",
  unconfigured: "同期未設定",
  reauth_required: "再認証が必要",
  account_changed: "アカウントを確認してください",
  signed_out: "サインインしてください",
  pending_upload_consent: "初回アップロード未許可",
  history_mismatch: "履歴が一致しません",
  stale_account: "アカウントが切り替わりました",
  paused: "アカウント切り替え中",
  key_not_initialized: "暗号化キーの初期化が必要です",
  key_not_confirmed: "暗号化キーの確認が必要です",
  device_pending: "端末の承認待ちです",
  device_missing: "端末の登録が必要です",
  device_revoked: "端末が失効しています",
  device_session_invalid: "端末の資格情報が無効です",
  recent_auth_required: "再認証が必要です",
  nonce_reuse: "暗号化キーの更新が必要です",
  nonce_counter_lost: "暗号化状態が失われました",
  epoch_share_exhausted: "暗号化キーの更新が必要です",
  key_state_conflict: "暗号化キーの状態が競合しました",
  cutoff_conflict: "同期履歴が更新されました",
  plaintext_prefix_mismatch: "同期履歴が一致しません",
  decrypt_failed: "暗号化データを復号できません",
  payload_truncated: "暗号化データが破損しています",
  crypto_unavailable: "この環境では暗号化を利用できません",
  epoch_unknown: "暗号化キーの世代が不明です",
  epoch_superseded: "暗号化キーの世代が古いです",
  write_paused: "同期が一時停止中です",
  membership_unverified: "端末の登録情報を確認できません",
  roster_mismatch: "端末の登録情報が一致しません",
  payload_too_large: "大きすぎる変更を保留中です（他は同期済み）",
  aborted: "同期を中止しました",
  unauthorized: "再認証が必要です",
});

let current = {
  state: "starting",
  text: STATUS_LABELS.starting,
  retry: false,
  code: null,
};
const history = [];
let coordinator = null;
let sessionClient = null;
let enrollmentFactory = null;
const enrollmentCoordinators = new Map();
let currentDeviceCredential = "";
let retryQueued = false;
let saveTriggerInstalled = false;
let starting = false;
let retryNotBefore = 0;
let retryTimer;

function callFetch(...args) {
  return globalThis.fetch(...args);
}

function labelFor(state, code) {
  if (state === "error" && code && STATUS_LABELS[code])
    return STATUS_LABELS[code];
  return STATUS_LABELS[state] ?? STATUS_LABELS.error;
}

function render() {
  const status = document.querySelector("#sync-status");
  const text = document.querySelector("#sync-status-text");
  const button = document.querySelector("#sync-retry");
  if (status) status.dataset.state = current.state;
  if (text) text.textContent = current.text;
  if (button) {
    button.classList.toggle("hidden", !current.retry);
    button.disabled =
      current.state === "syncing" || Date.now() < retryNotBefore;
  }
}

const RETRYABLE_CODES = new Set([
  "offline",
  "timeout",
  "temporarily_unavailable",
  "sync_failed",
  "rate_limited",
  "key_not_initialized",
  "key_not_confirmed",
  "recent_auth_required",
  "device_session_invalid",
  "device_missing",
  "payload_too_large",
]);

function retryIsSafe(state, code) {
  return (
    state === "offline" || (state === "error" && RETRYABLE_CODES.has(code))
  );
}

export function statusTextWithCounts(base, detail = {}) {
  const counts = [];
  if (detail.retained > 0) counts.push(`保留 ${detail.retained} 件`);
  if (detail.missing > 0) counts.push(`未検出 ${detail.missing} 件`);
  if (detail.reencoded > 0) counts.push(`再暗号化 ${detail.reencoded} 件`);
  return counts.length > 0 ? `${base}（${counts.join(" / ")}）` : base;
}

function setStatus(state, code = null, retryAfter, detail = {}) {
  clearTimeout(retryTimer);
  retryNotBefore =
    code === "rate_limited" ? Date.now() + (retryAfter ?? 1) * 1000 : 0;
  if (retryNotBefore > Date.now())
    retryTimer = setTimeout(render, retryNotBefore - Date.now());
  const text = statusTextWithCounts(labelFor(state, code), detail);
  current = {
    state,
    text,
    retry: retryIsSafe(state, code),
    code,
    ...(Number.isSafeInteger(detail.retained)
      ? { retained: detail.retained }
      : {}),
    ...(Number.isSafeInteger(detail.missing)
      ? { missing: detail.missing }
      : {}),
    ...(Number.isSafeInteger(detail.reencoded)
      ? { reencoded: detail.reencoded }
      : {}),
  };
  history.push({ ...current });
  if (history.length > 100) history.shift();
  render();
}

function notifyAuth(status) {
  try {
    globalThis.tanikunAuthController?.onSyncStatus?.(status);
  } catch {
    // The account surface is optional; sync still reports its own state.
  }
}

function pauseForAuthChange() {
  coordinator?.abort?.();
  coordinator = null;
  setStatus("paused");
}

async function refreshAfterBootstrap() {
  coordinator?.abort?.();
  coordinator = null;
  try {
    await globalThis.tanikunAuthController?.refresh?.();
  } catch {
    // The next start reports the current auth state without discarding edits.
  }
  await start();
}

function triggerSync() {
  if (Date.now() < retryNotBefore) return;
  if (
    CONFIG?.mode === M.SESSION &&
    !coordinator &&
    (current.code === "auth_bootstrap" ||
      current.code === "temporarily_unavailable" ||
      current.code === "rate_limited")
  ) {
    void refreshAfterBootstrap();
    return;
  }
  if (!coordinator) {
    void start();
    return;
  }
  void coordinator.sync().catch((error) => {
    const code = error?.code;
    if (
      CONFIG?.mode === M.SESSION &&
      (code === "unauthorized" || code === "reauth_required")
    ) {
      sessionClient?.clear();
      coordinator = null;
      notifyAuth({ code: "reauth_required" });
      setStatus("reauth_required");
      return;
    }
    if (CONFIG?.mode === M.SESSION && code === "stale_account") {
      coordinator = null;
      notifyAuth({ code: "stale_account" });
      setStatus("error", "stale_account");
      return;
    }
    setStatus("error", "sync_failed");
  });
}

function queueSync() {
  if (retryQueued) return;
  retryQueued = true;
  setTimeout(() => {
    retryQueued = false;
    if (coordinator) triggerSync();
  }, 0);
}

function installLocalSaveTrigger(storage) {
  if (saveTriggerInstalled || !storage || typeof storage.save !== "function")
    return;
  saveTriggerInstalled = true;
  const save = storage.save.bind(storage);
  storage.save = async (...args) => {
    const result = await save(...args);
    queueSync();
    return result;
  };
}

function sameOrigin(url) {
  const origin = globalThis.location?.origin;
  if (!origin) return true;
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

function readConfig() {
  if (!CONFIG || typeof CONFIG !== "object") return null;
  if (CONFIG.mode === M.DEV_BEARER) {
    if (
      typeof CONFIG.apiOrigin !== "string" ||
      typeof CONFIG.token !== "string" ||
      CONFIG.token.length === 0
    )
      return null;
    return CONFIG;
  }
  if (CONFIG.mode === M.SESSION) {
    if (CONFIG.token !== undefined) return null;
    if (CONFIG.apiOrigin !== undefined) {
      if (!sameOrigin(CONFIG.apiOrigin)) return null;
    }
    if (
      CONFIG.expectedAccountHandle !== undefined &&
      (typeof CONFIG.expectedAccountHandle !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/u.test(CONFIG.expectedAccountHandle))
    )
      return null;
    return CONFIG;
  }
  return null;
}

async function waitForLocalReady() {
  for (let attempt = 0; attempt < 600; attempt += 1) {
    const text = document
      .querySelector("#persistence-status")
      ?.textContent?.trim();
    if (text === "保存済み") return "saved";
    if (text === "保存失敗" || text === "読み込み失敗") return "failed";
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return "timeout";
}

function createCoordinator(config, storage, statusClient, auth) {
  const syncStore = globalThis.tanikunSyncStore.createSyncStore({
    indexedDB: globalThis.indexedDB,
  });
  const metadataStore = globalThis.tanikunSyncMetadata.createSyncMetadataStore({
    indexedDB: globalThis.indexedDB,
  });
  const apiOrigin = config.apiOrigin ?? globalThis.location.origin;
  const transport =
    config.mode === M.DEV_BEARER
      ? createSyncTransport({
          fetch: callFetch,
          mode: M.DEV_BEARER,
          baseUrl: config.apiOrigin,
          token: config.token,
        })
      : createSyncTransport({
          fetch: callFetch,
          mode: M.SESSION,
          baseUrl: apiOrigin,
          getCsrfToken: () => statusClient?.csrfToken ?? "",
        });
  const accountHandle = config.mode === M.SESSION ? auth.accountHandle : null;
  const generation = config.mode === M.SESSION ? auth.generation : null;
  const authState = globalThis.tanikunAuthState;
  const plannerKey =
    config.mode === M.SESSION ? authState.plannerKey(auth) : "planner";
  const fence =
    config.mode === M.SESSION
      ? async () => {
          const scope = await authState.currentScope();
          if (
            scope.generation !== generation ||
            scope.accountHandle !== accountHandle
          )
            throw Object.assign(new Error("stale_account"), {
              code: "stale_account",
            });
          if (scope.sessionState !== "active")
            throw Object.assign(new Error("reauth_required"), {
              code: "reauth_required",
            });
        }
      : null;
  const verifySession =
    config.mode === M.SESSION
      ? async () => {
          const status = await statusClient.read();
          if (status.kind === "active") {
            if (status.session.account.handle !== accountHandle)
              throw Object.assign(new Error("account_changed"), {
                code: "account_changed",
              });
            return;
          }
          if (status.kind === "signed_out" || status.kind === "reauth_required")
            throw Object.assign(new Error("reauth_required"), {
              code: "reauth_required",
            });
          if (status.kind === "rate_limited")
            throw Object.assign(new Error("rate_limited"), {
              code: "rate_limited",
              result:
                status.retry_after === undefined
                  ? undefined
                  : { retry_after: status.retry_after },
            });
          throw Object.assign(
            new Error(
              status.reason === "offline"
                ? "offline"
                : "temporarily_unavailable",
            ),
            {
              code:
                status.reason === "offline"
                  ? "offline"
                  : "temporarily_unavailable",
            },
          );
        }
      : null;
  let deviceStore = null;
  let keyStateTransport = null;
  let e2eeFactory = null;
  enrollmentFactory = null;
  for (const enrollment of enrollmentCoordinators.values()) enrollment.clear();
  enrollmentCoordinators.clear();
  if (config.mode === M.SESSION) {
    deviceStore = createDeviceKeyStore({
      profileId: "default",
      fence,
      authLock: "tanikun-auth-v1",
    });
    keyStateTransport = createKeyStateTransport({
      fetch: callFetch,
      baseUrl: apiOrigin,
      getCsrfToken: () => statusClient?.csrfToken ?? "",
    });
    e2eeFactory = (documentId) => {
      const scope = {
        accountHandle,
        apiOrigin,
        documentId,
        profileId: "default",
      };
      const deviceTransport = createDeviceHttpTransport({
        fetch: callFetch,
        baseUrl: apiOrigin,
        documentId,
        getCsrfToken: () => statusClient?.csrfToken ?? "",
      });
      const setCredential = (credential) => {
        currentDeviceCredential =
          typeof credential === "string" ? credential : "";
        keyStateTransport.setCredential(credential);
        deviceTransport.setCredential(credential);
      };
      const maintainCredential = async ({ expired = false } = {}) => {
        const flow = expired
          ? deviceStore.recoverDeviceFlow(scope, {
              transport: deviceTransport,
              fence,
              sessionToken: statusClient?.csrfToken ?? "",
            })
          : deviceStore.renewDeviceFlow(scope, {
              transport: deviceTransport,
              fence,
              sessionToken: statusClient?.csrfToken ?? "",
            });
        const result = await flow;
        if (result.status !== "installed")
          throw Object.assign(
            new Error(result.reason ?? "device_session_invalid"),
            { code: result.reason ?? "device_session_invalid" },
          );
        const installed = await deviceStore.readCredential(scope);
        if (installed === null)
          throw Object.assign(new Error("device_missing"), {
            code: "device_missing",
          });
        setCredential(installed.credential);
        return installed;
      };
      return createE2eeSession({
        scope,
        deviceStore,
        keyState: keyStateTransport,
        transport,
        verifySession,
        fence,
        locks: globalThis.navigator?.locks,
        authLock: "tanikun-auth-v1",
        refreshDevice: maintainCredential,
        ensureDevice: async ({ documentId: id }) => {
          const deviceScope = { ...scope, documentId: id };
          let existing = await deviceStore.readCredential(deviceScope);
          if (
            existing !== null &&
            existing.expiresAt - Date.now() <=
              CREDENTIAL_RENEWAL_WINDOW_MS - CREDENTIAL_RENEWAL_MARGIN_MS
          )
            existing = await maintainCredential({
              expired: existing.expiresAt <= Date.now(),
            });
          if (existing !== null) {
            setCredential(existing.credential);
            return;
          }
          const result = await deviceStore.registerDeviceFlow(deviceScope, {
            transport: deviceTransport,
            fence,
          });
          if (result.status !== "installed")
            throw Object.assign(new Error(result.reason ?? "device_pending"), {
              code: result.reason ?? "device_pending",
            });
          const installed = await deviceStore.readCredential(deviceScope);
          if (installed === null)
            throw Object.assign(new Error("device_missing"), {
              code: "device_missing",
            });
          setCredential(installed.credential);
        },
        deviceState: ({ deviceId }) =>
          deviceTransport.state(documentId, deviceId),
      });
    };
    // #209 owns the enrollment protocol; #211 owns the user interface. The
    // shell exposes the coordinator for the current document and account, and
    // every mutation rechecks the live session and the account-generation
    // fence inside the coordinator.
    enrollmentFactory = (documentId) => {
      const coordinatorKey = `${accountHandle}\u0000${apiOrigin}\u0000${documentId}`;
      const existing = enrollmentCoordinators.get(coordinatorKey);
      if (existing && !existing.closed) return existing;
      if (existing) enrollmentCoordinators.delete(coordinatorKey);
      const scope = {
        accountHandle,
        apiOrigin,
        documentId,
        profileId: "default",
      };
      const pairingTransport = createPairingHttpTransport({
        fetch: callFetch,
        baseUrl: apiOrigin,
        getCsrfToken: () => statusClient?.csrfToken ?? "",
        getDeviceCredential: () => currentDeviceCredential,
      });
      const enrollmentCoordinator = createEnrollmentCoordinator({
        scope,
        deviceStore,
        transport: pairingTransport,
        keyState: keyStateTransport,
        syncTransport: transport,
        verifySession,
        fence,
        requestRecentAuth: () =>
          globalThis.tanikunAuthController?.ensureRecentAuth?.(),
        locks: globalThis.navigator?.locks,
      });
      enrollmentCoordinators.set(coordinatorKey, enrollmentCoordinator);
      return enrollmentCoordinator;
    };
  }
  return globalThis.tanikunSyncCoordinator.createSyncCoordinator({
    storage,
    transport,
    apiOrigin,
    syncStore,
    metadataStore,
    accountHandle,
    generation,
    plannerKey,
    fence,
    verifySession,
    e2eeFactory,
    authLock: config.mode === M.SESSION ? "tanikun-auth-v1" : null,
    syncLockName:
      config.mode === M.SESSION
        ? (documentId) =>
            authState.syncLockName({
              accountHandle,
              apiOrigin,
              documentId,
            })
        : null,
    maxRetry: Number.isSafeInteger(config.maxRetry)
      ? config.maxRetry
      : undefined,
    onStatus: ({
      state,
      code,
      pending,
      retry_after,
      retained,
      missing,
      reencoded,
    }) => {
      const detail = { retained, missing, reencoded };
      if (
        CONFIG?.mode === M.SESSION &&
        (code === "unauthorized" || code === "reauth_required")
      ) {
        sessionClient?.clear();
        coordinator?.abort?.();
        coordinator = null;
        notifyAuth({ code: "reauth_required" });
        setStatus("reauth_required");
        return;
      }
      if (
        CONFIG?.mode === M.SESSION &&
        (code === "stale_account" || code === "account_changed")
      ) {
        coordinator?.abort?.();
        coordinator = null;
        notifyAuth({ code });
        setStatus("error", code);
        return;
      }
      if (CONFIG?.mode === M.SESSION && code === "history_mismatch") {
        notifyAuth({ code });
        setStatus("error", code);
        return;
      }
      if (
        CONFIG?.mode === M.SESSION &&
        (code === "key_not_initialized" ||
          code === "key_not_confirmed" ||
          code === "device_pending" ||
          code === "device_missing" ||
          code === "device_revoked" ||
          code === "device_session_invalid" ||
          code === "recent_auth_required" ||
          code === "key_state_conflict" ||
          code === "nonce_reuse" ||
          code === "nonce_counter_lost" ||
          code === "decrypt_failed" ||
          code === "plaintext_prefix_mismatch" ||
          code === "plaintext_not_allowed" ||
          code === "payload_truncated" ||
          code === "crypto_unavailable")
      ) {
        if (code === "recent_auth_required") {
          setStatus("error", code, undefined, detail);
          const reauth = globalThis.tanikunAuthController?.ensureRecentAuth;
          if (typeof reauth === "function") {
            const initiating = {
              accountHandle,
              generation,
              sessionState: "active",
            };
            const initiatingCoordinator = coordinator;
            void reauth(initiating, {
              signal: initiatingCoordinator?.signal,
            })
              .then(async () => {
                if (
                  coordinator !== initiatingCoordinator ||
                  initiatingCoordinator?.signal?.aborted
                )
                  return;
                let scope;
                try {
                  scope = await authState.currentScope();
                } catch {
                  return;
                }
                if (
                  coordinator !== initiatingCoordinator ||
                  initiatingCoordinator?.signal?.aborted ||
                  scope.accountHandle !== accountHandle ||
                  scope.generation !== generation ||
                  scope.sessionState !== "active"
                )
                  return;
                triggerSync();
              })
              .catch(async () => {
                if (
                  coordinator !== initiatingCoordinator ||
                  initiatingCoordinator?.signal?.aborted
                )
                  return;
                let scope;
                try {
                  scope = await authState.currentScope();
                } catch {
                  return;
                }
                if (
                  coordinator !== initiatingCoordinator ||
                  initiatingCoordinator?.signal?.aborted ||
                  scope.accountHandle !== accountHandle ||
                  scope.generation !== generation ||
                  scope.sessionState !== "active"
                )
                  return;
                setStatus("reauth_required");
              });
          }
          return;
        }
        setStatus("error", code, undefined, detail);
        return;
      }
      setStatus(state, code, retry_after, detail);
      if (state === "synced" && pending > 0) queueSync();
    },
  });
}

function start() {
  if (starting) return;
  starting = true;
  void startOnce()
    .catch(() => setStatus("error", "sync_setup_failed"))
    .finally(() => {
      starting = false;
    });
}

async function startOnce() {
  const config = readConfig();
  if (!config) {
    setStatus("unconfigured");
    return;
  }
  setStatus("starting");
  const storage = globalThis.tanikunStorage;
  if (!storage) {
    setStatus("error", "storage_unavailable");
    return;
  }
  const local = await waitForLocalReady();
  if (local !== "saved") {
    setStatus("error", "local_storage_unavailable");
    return;
  }
  if (config.mode === M.SESSION) {
    const authState = globalThis.tanikunAuthState;
    if (!authState) {
      setStatus("unconfigured");
      return;
    }
    const authController = globalThis.tanikunAuthController;
    await authController?.ready;
    const controllerState = authController?.state;
    if (controllerState?.kind === "malformed") {
      setStatus("error", "sync_setup_failed");
      return;
    }
    let auth;
    try {
      auth = await authState.read();
    } catch {
      setStatus("error", "auth_state_failed");
      return;
    }
    if (
      auth.sessionState !== "active" &&
      controllerState?.sessionState === "offline"
    ) {
      const retryAfter =
        Number.isSafeInteger(controllerState.retryAfter) &&
        controllerState.retryAfter > 0
          ? controllerState.retryAfter
          : undefined;
      setStatus(
        retryAfter === undefined
          ? controllerState.reason === "server"
            ? "error"
            : "offline"
          : "error",
        retryAfter === undefined
          ? controllerState.reason === "server"
            ? "temporarily_unavailable"
            : "auth_bootstrap"
          : "rate_limited",
        retryAfter,
      );
      return;
    }
    if (auth.sessionState === "signed_out") {
      setStatus("signed_out");
      return;
    }
    if (auth.sessionState === "reauth_required") {
      setStatus("reauth_required");
      return;
    }
    const client =
      authController?.sessionClient ??
      createSessionStatusClient({
        fetch: callFetch,
        baseUrl: config.apiOrigin ?? globalThis.location.origin,
      });
    sessionClient = client;
    const status = await client.read();
    if (status.kind !== "active") {
      if (status.kind === "signed_out" || status.kind === "reauth_required") {
        try {
          auth = await authState.setSessionState("reauth_required", {
            generation: auth.generation,
            accountHandle: auth.accountHandle,
          });
        } catch (error) {
          if (error?.code === "stale_account") {
            try {
              auth = await authState.read();
            } catch {
              // The recovery surface uses the last readable state.
            }
            notifyAuth({ code: "stale_account" });
            setStatus("error", "stale_account");
            return;
          }
          // The local plan remains editable even when the state write fails.
        }
        notifyAuth({ code: "reauth_required" });
        setStatus("reauth_required");
        return;
      }
      setStatus(
        status.reason === "offline" ? "offline" : "error",
        status.retryable
          ? status.kind === "rate_limited"
            ? "rate_limited"
            : status.reason === "server"
              ? "temporarily_unavailable"
              : "offline"
          : "sync_setup_failed",
        status.retry_after,
      );
      return;
    }
    const currentAuth = await authState.read();
    if (
      currentAuth.generation !== auth.generation ||
      currentAuth.accountHandle !== auth.accountHandle
    ) {
      notifyAuth({ code: "stale_account" });
      setStatus("error", "stale_account");
      return;
    }
    auth = currentAuth;
    if (
      status.session.account.handle !== auth.accountHandle ||
      (config.expectedAccountHandle !== undefined &&
        status.session.account.handle !== config.expectedAccountHandle)
    ) {
      notifyAuth({ code: "account_changed" });
      setStatus("error", "account_changed");
      return;
    }
    const localState = await waitForLocalReady();
    if (localState !== "saved") {
      setStatus("error", "local_storage_unavailable");
      return;
    }
    const storageScope = storage.scope?.();
    if (
      !storageScope ||
      storageScope.plannerKey !== authState.plannerKey(auth)
    ) {
      notifyAuth({ code: "stale_account" });
      setStatus("error", "stale_account");
      return;
    }
    if (await authState.isPendingUpload(auth.accountHandle)) {
      setStatus("pending_upload_consent");
      return;
    }
    installLocalSaveTrigger(storage);
    try {
      coordinator = createCoordinator(config, storage, client, auth);
    } catch {
      setStatus("error", "sync_setup_failed");
      return;
    }
    triggerSync();
    return;
  }
  installLocalSaveTrigger(storage);
  try {
    coordinator = createCoordinator(config, storage, sessionClient);
  } catch {
    setStatus("error", "sync_setup_failed");
    return;
  }
  triggerSync();
}

document.addEventListener("click", (event) => {
  if (!(event.target instanceof Element)) return;
  if (!event.target.closest("#sync-retry")) return;
  event.preventDefault();
  // The retry control is hidden as soon as the state becomes syncing. Move
  // focus to the stable status element after the event finishes so browser
  // focus restoration cannot fall through to the next control.
  triggerSync();
  setTimeout(() => {
    document.querySelector("#sync-status")?.focus({ preventScroll: true });
  }, 0);
});

const app = document.querySelector("#app");
if (app) {
  let renderedText = null;
  let renderedButton = null;
  new MutationObserver(() => {
    const text = document.querySelector("#sync-status-text");
    const button = document.querySelector("#sync-retry");
    if (text && (text !== renderedText || button !== renderedButton)) {
      renderedText = text;
      renderedButton = button;
      render();
    }
    const persistence = document
      .querySelector("#persistence-status")
      ?.textContent?.trim();
    if (
      persistence === "保存済み" &&
      !coordinator &&
      !starting &&
      current.code === "local_storage_unavailable"
    )
      void start();
  }).observe(app, { childList: true, subtree: true, characterData: true });
}

globalThis.tanikunSyncShell = Object.freeze({
  get status() {
    return { ...current };
  },
  get history() {
    return history.slice();
  },
  get session() {
    const account = sessionClient?.account;
    return account ? { account } : null;
  },
  // The #211 surface uses this factory. It returns null outside session mode
  // or before the account scope is ready.
  createEnrollment(documentId) {
    if (typeof enrollmentFactory !== "function") return null;
    return enrollmentFactory(documentId);
  },
  sync: triggerSync,
  pauseForAuthChange,
  async refresh() {
    await refreshAfterBootstrap();
  },
});

render();
void start();

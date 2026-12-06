// Client sync coordinator. It owns ordering, retries, the outbox, and the
// two-phase pull commit. The transport stays stateless and the planner storage
// remains the only owner of the stored document and its merge metadata.
const bytesToBase64 = (bytes) => {
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
};

const retryable = (result) =>
  result.kind === "offline" ||
  result.kind === "timeout" ||
  ((result.kind === "server_error" || result.kind === "rate_limited") &&
    result.retryable === true);

{
  const maxRetries = 5;

  class SyncCoordinatorError extends Error {
    constructor(code, result) {
      super(code);
      this.name = "SyncCoordinatorError";
      this.code = code;
      if (result !== undefined) this.result = result;
    }
  }

  // The shared sync contract owns the wire limits. This classic script cannot
  // import ESM synchronously, so the already-async sync lifecycle loads the
  // contract once. The factory stays synchronous, and callers that omit
  // optional limits do not get a duplicated numeric fallback.
  let protocolLimitsPromise;
  const loadProtocolLimits = () => {
    protocolLimitsPromise ??= (async () => {
      let contract;
      try {
        contract = await import("./sync-contract.mjs");
      } catch {
        throw new SyncCoordinatorError("sync_failed");
      }
      const { SYNC_LIMITS } = contract;
      const { maxBatchChanges, maxPageChanges } = SYNC_LIMITS ?? {};
      if (
        !Number.isSafeInteger(maxBatchChanges) ||
        maxBatchChanges < 1 ||
        !Number.isSafeInteger(maxPageChanges) ||
        maxPageChanges < 1
      )
        throw new SyncCoordinatorError("sync_failed");
      return { maxBatchChanges, maxPageChanges };
    })().catch((error) => {
      protocolLimitsPromise = undefined;
      throw error;
    });
    return protocolLimitsPromise;
  };

  const decodeHash = (change) => {
    const automerge = globalThis.Automerge;
    if (!automerge) throw new SyncCoordinatorError("missing_automerge");
    return automerge.decodeChange(change).hash;
  };

  const base64ToBytes = (value) => {
    let binary;
    try {
      binary = atob(value);
    } catch {
      throw new SyncCoordinatorError("malformed_response");
    }
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  };

  const envelopeFor = (change, documentId) => {
    const changeId = decodeHash(change);
    return {
      document_id: documentId,
      change_id: changeId,
      envelope_version: 1,
      payload_encoding: "base64",
      crypto_algorithm: "none",
      key_version: 0,
      nonce: null,
      aad: {
        api_version: 1,
        document_id: documentId,
        change_id: changeId,
        envelope_version: 1,
        key_version: 0,
      },
      payload: bytesToBase64(change),
    };
  };

  const createSyncCoordinator = ({
    storage,
    transport,
    documentId: initialDocumentId,
    apiOrigin,
    syncStore,
    metadataStore,
    accountHandle = null,
    generation = null,
    plannerKey = "planner",
    fence = null,
    verifySession = null,
    e2eeFactory = null,
    syncLockName = null,
    authLock = null,
    onStatus = () => {},
    locks = globalThis.navigator?.locks,
    sleep,
    random = Math.random,
    maxRetry = maxRetries,
  } = {}) => {
    if (!storage || !transport || !apiOrigin || !syncStore || !metadataStore)
      throw new Error("同期の依存関係が不足しています");
    if (accountHandle !== null && !/^[A-Za-z0-9_-]{43}$/u.test(accountHandle))
      throw new Error("accountHandle が不正です");
    if (generation !== null && !/^[A-Za-z0-9_-]{22}$/u.test(generation))
      throw new Error("generation が不正です");
    if (typeof plannerKey !== "string" || plannerKey.length === 0)
      throw new Error("plannerKey が不正です");
    let documentId = initialDocumentId;
    let currentStatus = "starting";
    let running;
    let epoch = 0;
    let discarding = false;
    let aborted = false;
    let e2ee = null;
    const retainedTooLarge = new Set();
    let discardedMissing = 0;
    const controller = new AbortController();
    const pendingEnqueues = new Set();
    let origin;
    try {
      origin = new URL(apiOrigin).origin;
    } catch {
      throw new Error("apiOrigin が不正です");
    }
    const wait =
      sleep ??
      ((milliseconds) =>
        new Promise((resolve) => setTimeout(resolve, milliseconds)));

    const emit = (state, detail = {}) => {
      currentStatus = state;
      try {
        onStatus({ state, documentId, ...detail });
      } catch {
        // A status observer must not break synchronization.
      }
    };

    const metadataKey = () =>
      accountHandle
        ? "sync:" + JSON.stringify([accountHandle, origin, documentId])
        : "sync:" + JSON.stringify([origin, documentId]);
    const syncScope = () =>
      accountHandle
        ? `${accountHandle}|${origin}|${documentId}`
        : `${origin}:${documentId}`;
    const fenceOptions = () =>
      generation === null ? null : { generation, accountHandle };

    const checkFence = async () => {
      if (fence) await fence();
    };

    const verifyBoundSession = async () => {
      if (!verifySession) return;
      try {
        await verifySession();
      } catch (error) {
        // A delayed failure belongs to the scope that initiated the request.
        // Do not mark a newer account expired after a switch while awaiting it.
        await checkFence();
        const result =
          error?.result ??
          (Number.isSafeInteger(error?.retry_after)
            ? { retry_after: error.retry_after }
            : undefined);
        throw new SyncCoordinatorError(
          error?.code ?? "reauth_required",
          result,
        );
      }
    };

    const retry = async (operation) => {
      for (let attempt = 0; ; attempt += 1) {
        if (aborted) throw new SyncCoordinatorError("aborted");
        // A retry is a new network continuation: recheck the bound session and
        // the local account generation before reusing the same request.
        await verifyBoundSession();
        await checkFence();
        const result = await operation();
        if (!retryable(result) || attempt >= maxRetry) {
          if (retryable(result)) {
            // An exhausted retryable response is still a network continuation.
            await verifyBoundSession();
            await checkFence();
            throw new SyncCoordinatorError(result.code ?? result.kind, result);
          }
          return result;
        }
        const minimum =
          result.retry_after !== undefined
            ? result.retry_after * 1000
            : result.kind === "rate_limited"
              ? 1_000
              : 0;
        const ceiling = Math.max(minimum, Math.min(30_000, 500 * 2 ** attempt));
        const delay = Math.max(minimum, Math.floor(random() * ceiling));
        await wait(delay);
      }
    };

    const lockName = () => {
      if (typeof syncLockName === "function") return syncLockName(documentId);
      return syncLockName ?? `tanikun-sync:${origin}:${documentId}`;
    };

    const withLock = (operation) => {
      if (locks?.request) {
        return locks.request(lockName(), { mode: "exclusive" }, operation);
      }
      return operation();
    };

    // Sync state lives in a different IndexedDB database from `auth:state`.
    // Serialize each mutation with auth writes and recheck the expected scope
    // while the auth lock is held. This is not a cross-database transaction;
    // the lock prevents a switch from committing between the check and the
    // outbox/seen write.
    const withAuthMutation = (operation) => {
      const run = async () => {
        await checkFence();
        return operation();
      };
      if (authLock && locks?.request)
        return locks.request(authLock, { mode: "exclusive" }, run);
      return run();
    };

    // One producer at a time per document selects, encrypts, and persists a
    // local change. The Web Lock extends that ordering across tabs; the promise
    // chain covers environments without Web Locks. The outbox store additionally
    // inserts if absent, so an interleaving can never overwrite a committed
    // ciphertext envelope with a second nonce.
    let outboxQueue = Promise.resolve();
    const withOutboxProducer = (operation) => {
      const run = async () => {
        await checkFence();
        return operation();
      };
      const invoke = () =>
        locks?.request
          ? locks.request(`${lockName()}:outbox`, { mode: "exclusive" }, run)
          : run();
      // Chain the invocation itself. Starting work before the chain would let a
      // concurrent save hook run alongside an active scan when Web Locks are
      // unavailable.
      const chained = outboxQueue.then(invoke, invoke);
      outboxQueue = chained.catch(() => {});
      return chained;
    };

    // Trusted local evidence (a durable staging floor or an in-memory E2EE
    // observation) may raise the stored high-water. Network responses are
    // compared strictly instead: a response below the floor is a rollback.
    const importHighWater = async (cursor) => {
      if (!Number.isSafeInteger(cursor))
        return metadataStore.read(metadataKey());
      const current = await metadataStore.read(metadataKey());
      if (cursor <= current.observedHighWater) return current;
      return metadataStore.observe(metadataKey(), cursor, fenceOptions());
    };

    const recordNetworkHighWater = async (cursor) => {
      if (!Number.isSafeInteger(cursor))
        throw new SyncCoordinatorError("inconsistent_cursor");
      const current = await metadataStore.read(metadataKey());
      if (cursor < current.observedHighWater)
        throw new SyncCoordinatorError("rollback");
      if (cursor === current.observedHighWater) return current;
      return metadataStore.observe(metadataKey(), cursor, fenceOptions());
    };

    const requireE2ee = () => {
      if (!e2ee && e2eeFactory && documentId) e2ee = e2eeFactory(documentId);
      return e2ee;
    };

    const makeEnvelope = async (change, changeId) => {
      const session = requireE2ee();
      if (!session) return envelopeFor(change, documentId);
      return session.envelopeFor(change, {
        changeId,
        signal: controller.signal,
      });
    };

    const ensureDocument = async () => {
      await checkFence();
      if (documentId) return;
      await verifyBoundSession();
      await checkFence();
      let result;
      try {
        result = await retry(() =>
          transport.bootstrap({ signal: controller.signal }),
        );
      } catch (error) {
        await checkFence();
        throw error;
      }
      // Failures also belong to the initiating account, never a newer one.
      await checkFence();
      if (result.kind !== "bootstrapped")
        throw new SyncCoordinatorError(result.code ?? result.kind, result);
      await verifyBoundSession();
      await checkFence();
      documentId = result.document_id;
      const session = requireE2ee();
      const storedFloor = await session?.durableObservedHighWater?.();
      const durableFloor = Number.isSafeInteger(storedFloor) ? storedFloor : 0;
      if (durableFloor > result.cursor)
        throw new SyncCoordinatorError("rollback");
      if (durableFloor > 0) await importHighWater(durableFloor);
      // A bootstrap cursor is a network observation: it must not be below any
      // already-known floor, including the planner high-water.
      await recordNetworkHighWater(result.cursor);
    };

    const enqueueChange = async (change, expectedEpoch = epoch) => {
      if (discarding || !documentId || epoch !== expectedEpoch) return false;
      if (e2eeFactory && !e2ee) return false;
      return withOutboxProducer(() =>
        enqueueChangeLocked(change, expectedEpoch),
      );
    };

    const enqueueChangeLocked = async (change, expectedEpoch) => {
      if (discarding || !documentId || epoch !== expectedEpoch) return false;
      if (controller.signal.aborted) throw new SyncCoordinatorError("aborted");
      const changeId = decodeHash(change);
      const seen = await syncStore.seenHashes(syncScope());
      if (seen.has(changeId)) return false;
      const outbox = await syncStore.outboxHashes(syncScope());
      if (outbox.has(changeId)) return false;
      if (discarding || epoch !== expectedEpoch) return false;
      const index = storage
        .changes()
        .findIndex((candidate) => decodeHash(candidate) === changeId);
      if (discarding || epoch !== expectedEpoch) return false;
      let envelope;
      try {
        envelope = await makeEnvelope(change, changeId);
      } catch (error) {
        if (error?.code === "payload_too_large") {
          retainedTooLarge.add(changeId);
          return false;
        }
        throw error;
      }
      await withAuthMutation(() =>
        syncStore.enqueue(syncScope(), [
          {
            change_id: changeId,
            envelope,
            order: index < 0 ? Number.MAX_SAFE_INTEGER : index,
          },
        ]),
      );
      return true;
    };

    storage.onLocalChange?.((change) => {
      if (!documentId) return;
      const expectedEpoch = epoch;
      const pending = enqueueChange(change, expectedEpoch).catch(() => {
        emit("error", { code: "outbox_failure" });
      });
      pendingEnqueues.add(pending);
      void pending.finally(() => pendingEnqueues.delete(pending));
    });

    const scanLocalChanges = () =>
      withOutboxProducer(async () => {
        await checkFence();
        if (controller.signal.aborted)
          throw new SyncCoordinatorError("aborted");
        const changes = storage.changes();
        const seen = await syncStore.seenHashes(syncScope());
        const outbox = await syncStore.outboxHashes(syncScope());
        const entries = [];
        for (const [index, change] of changes.entries()) {
          const changeId = decodeHash(change);
          if (seen.has(changeId) || outbox.has(changeId)) continue;
          let envelope;
          try {
            envelope = await makeEnvelope(change, changeId);
          } catch (error) {
            if (error?.code === "payload_too_large") {
              retainedTooLarge.add(changeId);
              continue;
            }
            throw error;
          }
          retainedTooLarge.delete(changeId);
          entries.push({
            change_id: changeId,
            envelope,
            order: index,
          });
        }
        await withAuthMutation(() => syncStore.enqueue(syncScope(), entries));
      });

    const pushBatch = async (batch) => {
      await verifyBoundSession();
      await checkFence();
      const result = await retry(() =>
        transport.push(
          documentId,
          batch.map((entry) => entry.envelope),
          { signal: controller.signal },
        ),
      );
      if (
        batch.length > 1 &&
        (result.kind === "invalid_request" ||
          result.kind === "request_rejected") &&
        result.code === "request_too_large"
      ) {
        const middle = Math.ceil(batch.length / 2);
        await pushBatch(batch.slice(0, middle));
        await pushBatch(batch.slice(middle));
        return;
      }
      if (result.kind !== "pushed") {
        await verifyBoundSession();
        await checkFence();
        await e2ee?.noteAppendResult(result);
        if (Number.isSafeInteger(result.cursor))
          await recordNetworkHighWater(result.cursor);
        throw new SyncCoordinatorError(result.code ?? result.kind, result);
      }
      // A switch while the append is in flight must leave the outbox intact.
      // The server may have accepted the batch, so retrying the identical
      // envelopes under the new account scope is not this tab's decision.
      await verifyBoundSession();
      await checkFence();
      // Never acknowledge or delete queued ciphertext from a regressed view.
      await recordNetworkHighWater(result.cursor);
      await withAuthMutation(() =>
        syncStore.acknowledge(
          syncScope(),
          batch.map((entry) => entry.change_id),
        ),
      );
    };

    const pushOutbox = async (maxBatch) => {
      while (true) {
        const entries = (await syncStore.listOutbox(syncScope())).filter(
          (entry) => !retainedTooLarge.has(entry.change_id),
        );
        if (entries.length === 0) return;
        if (e2ee) e2ee.assertUploadable(entries);
        await pushBatch(entries.slice(0, maxBatch));
      }
    };

    // Legacy plaintext outbox entries are reconciled only from the verified
    // sealed-prefix map. Entries already inside the merged prefix are dropped
    // after the planner commit; a change that no longer exists locally is
    // dropped with a count; anything else is re-encoded under the active epoch.
    let recoveredChangeIds = new Set();
    const reconcileOutbox = async () => {
      if (!e2ee) return null;
      let entries = await syncStore.listOutbox(syncScope());
      // Recovery durably marks every authenticated replay hash in seenHashes
      // before the separate outbox acknowledgement. Include that evidence so a
      // failed acknowledgement or restart can finish the cleanup.
      const seen = await syncStore.seenHashes(syncScope());
      // A seen marker is written before the planner CAS. Only accept it when
      // the committed local planner contains the same change, proving the
      // recovery commit actually persisted the bytes.
      const localChangeIds = new Set(
        storage
          .changes()
          .map((change) => globalThis.Automerge.decodeChange(change).hash),
      );
      const committed = entries.filter(
        (entry) =>
          entry.envelope?.crypto_algorithm === "none" &&
          localChangeIds.has(entry.change_id) &&
          (recoveredChangeIds.has(entry.change_id) ||
            seen.has(entry.change_id)),
      );
      if (committed.length > 0) {
        await withAuthMutation(() =>
          syncStore.acknowledge(
            syncScope(),
            committed.map((entry) => entry.change_id),
          ),
        );
        entries = entries.filter(
          (entry) =>
            entry.envelope?.crypto_algorithm !== "none" ||
            !localChangeIds.has(entry.change_id) ||
            (!recoveredChangeIds.has(entry.change_id) &&
              !seen.has(entry.change_id)),
        );
      }
      if (entries.length === 0) return null;
      const metadata = await metadataStore.read(metadataKey());
      const outcome = await e2ee.reconcileOutbox({
        entries: entries.map((entry) => ({
          ...entry,
          replace: (envelope) =>
            withAuthMutation(() =>
              syncStore.replace(syncScope(), [
                {
                  change_id: entry.change_id,
                  envelope,
                  order: entry.order,
                  expectedEnvelope: entry.envelope,
                },
              ]),
            ),
        })),
        localChanges: storage.changes(),
        mergedCursor: metadata.mergedCursor,
        signal: controller.signal,
      });
      if (outcome.dropped.length > 0)
        await withAuthMutation(() =>
          syncStore.acknowledge(syncScope(), outcome.dropped),
        );
      for (const changeId of outcome.oversized ?? [])
        retainedTooLarge.add(changeId);
      return outcome;
    };

    const recoverMissingPlanner = async (maxPageSize, initial) => {
      let cursor = 0;
      let observed = initial.observedHighWater;
      const changes = [];
      const hashes = [];
      // The recovered document starts empty, so a seen-hash cache entry is not
      // evidence that the change bytes are available. Only hashes accumulated
      // from the pulled pages satisfy dependencies.
      const known = new Set();
      let terminal = false;
      for (let pages = 0; pages < 10_000; pages += 1) {
        await verifyBoundSession();
        await checkFence();
        const result = await retry(() =>
          transport.pull(documentId, {
            after: cursor,
            limit: maxPageSize,
            signal: controller.signal,
          }),
        );
        if (result.kind !== "pulled") {
          const seenCursor = Number.isSafeInteger(result.observedCursor)
            ? result.observedCursor
            : Number.isSafeInteger(result.cursor)
              ? result.cursor
              : null;
          if (seenCursor !== null) await recordNetworkHighWater(seenCursor);
          await verifyBoundSession();
          await checkFence();
          throw new SyncCoordinatorError(result.code ?? result.kind, result);
        }
        if (
          !Number.isSafeInteger(result.cursor) ||
          !Number.isSafeInteger(result.next_cursor) ||
          !Array.isArray(result.changes)
        )
          throw new SyncCoordinatorError("inconsistent_cursor");
        if (result.cursor < cursor) throw new SyncCoordinatorError("rollback");
        if (result.cursor < initial.mergedCursor)
          throw new SyncCoordinatorError("rollback");
        if (result.next_cursor > result.cursor)
          throw new SyncCoordinatorError("inconsistent_cursor");
        if (result.changes.length > 0 && result.next_cursor <= cursor)
          throw new SyncCoordinatorError("inconsistent_cursor");
        if (result.has_more !== result.next_cursor < result.cursor)
          throw new SyncCoordinatorError("inconsistent_cursor");
        observed = Math.max(observed, result.cursor);
        await checkFence();
        await recordNetworkHighWater(result.cursor);
        await verifyBoundSession();
        await checkFence();
        if (result.changes.length > 0) {
          let decoded;
          try {
            decoded = await e2ee.decodePage({
              changes: result.changes,
              after: cursor,
              cursor: result.cursor,
            });
          } catch (error) {
            throw new SyncCoordinatorError(
              error?.code ?? "decrypt_failed",
              error,
            );
          }
          for (const entry of decoded) {
            const bytes = entry.bytes;
            const change = globalThis.Automerge.decodeChange(bytes);
            if (change.hash !== entry.change_id)
              throw new SyncCoordinatorError("malformed_response");
            if (change.deps.some((dependency) => !known.has(dependency)))
              throw new SyncCoordinatorError("missing_dependency");
            known.add(change.hash);
            hashes.push(change.hash);
            changes.push(bytes);
          }
        }
        cursor = result.next_cursor;
        if (!result.has_more) {
          terminal = true;
          break;
        }
      }
      if (!terminal) throw new SyncCoordinatorError("too_many_pages");
      if (changes.length === 0)
        throw new SyncCoordinatorError("inconsistent_cursor");
      const roots = new Set();
      for (const bytes of changes) {
        const change = globalThis.Automerge.decodeChange(bytes);
        if (change.deps.length === 0) roots.add(change.hash);
      }
      if (roots.size !== 1) throw new SyncCoordinatorError("history_mismatch");
      await withAuthMutation(() => syncStore.markRemote(syncScope(), hashes));
      await checkFence();
      await metadataStore.applyPage({
        key: metadataKey(),
        plannerKey,
        fence: fenceOptions(),
        expectedMergedCursor: initial.mergedCursor,
        expectedPlannerBytes: null,
        changes,
        nextMergedCursor: cursor,
        observedHighWater: Math.max(observed, cursor),
        validate: (text) => storage.validateText?.(text) === true,
      });
      // The persistence instance still holds the pre-recovery null snapshot.
      // Hydrate it before legacy reconciliation and any same-window save.
      await storage.load();
      recoveredChangeIds = new Set(hashes);
      return metadataStore.read(metadataKey());
    };

    const pullPages = async (maxPageSize) => {
      await checkFence();
      await storage.load();
      let snapshot = storage.snapshot();
      if (snapshot?.storageVersion === 1)
        throw new SyncCoordinatorError("planner_not_migrated");
      let metadata = await metadataStore.read(metadataKey());
      if (snapshot === null) {
        // A missing planner means any outbox/seen entries belong to a plan
        // that no longer exists. Clear them before a scan can re-upload a
        // discarded plan. If the metadata still points past the start of the
        // log, reset only the merged cursor and preserve the high-water.
        if (documentId && !e2ee) {
          // The dev-bearer path keeps the Phase 4 recovery behavior. The
          // session E2EE path preserves every legacy entry until the recovery
          // page has been validated and committed to the local planner.
          discardedMissing += (await syncStore.listOutbox(syncScope())).length;
          await withAuthMutation(() => syncStore.clear(syncScope()));
        }
        if (metadata.mergedCursor > 0 && e2ee) {
          // Rebuild the whole log and commit the recovered planner and the
          // new merged cursor in one compare-and-set transaction. A failure
          // leaves the original merged cursor and outbox untouched.
          return await recoverMissingPlanner(maxPageSize, metadata);
        }
        if (metadata.mergedCursor > 0) {
          metadata = await metadataStore.resetMerged(
            metadataKey(),
            fenceOptions(),
          );
        }
      } else if (metadata.mergedCursor > 0) {
        const localRoots = new Set(
          storage
            .changes()
            .map((change) => globalThis.Automerge.decodeChange(change))
            .filter((change) => change.deps.length === 0)
            .map((change) => change.hash),
        );
        const seen = documentId
          ? await syncStore.seenHashes(syncScope())
          : new Set();
        const rootIsKnown =
          localRoots.size > 0 &&
          [...localRoots].every((root) => seen.has(root));
        if (!rootIsKnown) {
          // A re-seeded independent root cannot belong to the merged cursor.
          // Keep every plan, outbox entry, seen hash, and cursor for explicit
          // recovery. Never clear state on a root mismatch.
          throw new SyncCoordinatorError("history_mismatch");
        }
      }
      for (let pages = 0; pages < 10_000; pages += 1) {
        await verifyBoundSession();
        await checkFence();
        const result = await retry(() =>
          transport.pull(documentId, {
            after: metadata.mergedCursor,
            limit: maxPageSize,
            signal: controller.signal,
          }),
        );
        if (result.kind !== "pulled") {
          const observed = Number.isSafeInteger(result.observedCursor)
            ? result.observedCursor
            : Number.isSafeInteger(result.cursor)
              ? result.cursor
              : null;
          if (observed !== null) await recordNetworkHighWater(observed);
          await verifyBoundSession();
          await checkFence();
          throw new SyncCoordinatorError(result.code ?? result.kind, result);
        }
        const after = metadata.mergedCursor;
        if (
          !Number.isSafeInteger(result.cursor) ||
          !Number.isSafeInteger(result.next_cursor)
        )
          throw new SyncCoordinatorError("inconsistent_cursor");
        if (result.cursor < after) throw new SyncCoordinatorError("rollback");
        if (result.next_cursor > result.cursor)
          throw new SyncCoordinatorError("inconsistent_cursor");
        if (result.has_more !== result.next_cursor < result.cursor)
          throw new SyncCoordinatorError("inconsistent_cursor");
        if (result.cursor < metadata.observedHighWater)
          throw new SyncCoordinatorError("rollback");
        // Persist the valid observed cursor before the session recheck, so a
        // failed status request cannot discard rollback evidence.
        await checkFence();
        metadata = await recordNetworkHighWater(result.cursor);
        await verifyBoundSession();
        await checkFence();
        if (result.changes.length === 0) {
          if (
            result.has_more ||
            result.next_cursor !== after ||
            result.cursor !== after
          )
            throw new SyncCoordinatorError("inconsistent_cursor");
          return metadata;
        }
        if (result.next_cursor <= after)
          throw new SyncCoordinatorError("inconsistent_cursor");
        const local = storage.changes().map((change) => ({
          bytes: change,
          decoded: globalThis.Automerge.decodeChange(change),
        }));
        let page;
        if (e2ee) {
          let decoded;
          try {
            decoded = await e2ee.decodePage({
              changes: result.changes,
              after,
              cursor: result.cursor,
            });
          } catch (error) {
            throw new SyncCoordinatorError(
              error?.code ?? "decrypt_failed",
              error,
            );
          }
          page = decoded.map((entry) => ({
            envelope: { change_id: entry.change_id },
            bytes: entry.bytes,
            decoded: globalThis.Automerge.decodeChange(entry.bytes),
          }));
        } else {
          page = result.changes.map((envelope) => {
            const bytes = base64ToBytes(envelope.payload);
            return {
              envelope,
              bytes,
              decoded: globalThis.Automerge.decodeChange(bytes),
            };
          });
        }
        const localRoots = new Set(
          local
            .filter((entry) => entry.decoded.deps.length === 0)
            .map((entry) => entry.decoded.hash),
        );
        const pageRoots = new Set(
          page
            .filter((entry) => entry.decoded.deps.length === 0)
            .map((entry) => entry.decoded.hash),
        );
        if (localRoots.size > 1 || pageRoots.size > 1)
          throw new SyncCoordinatorError("history_mismatch");
        if (
          localRoots.size > 0 &&
          pageRoots.size > 0 &&
          [...pageRoots].some((root) => !localRoots.has(root))
        )
          throw new SyncCoordinatorError("history_mismatch");

        const known = new Set(local.map((entry) => entry.decoded.hash));
        const hashes = [];
        const changes = [];
        for (const entry of page) {
          if (entry.decoded.hash !== entry.envelope.change_id)
            throw new SyncCoordinatorError("malformed_response");
          if (entry.decoded.deps.some((dependency) => !known.has(dependency)))
            throw new SyncCoordinatorError("missing_dependency");
          known.add(entry.decoded.hash);
          hashes.push(entry.decoded.hash);
          changes.push(entry.bytes);
        }

        await withAuthMutation(() => syncStore.markRemote(syncScope(), hashes));
        await checkFence();
        await metadataStore.applyPage({
          key: metadataKey(),
          plannerKey,
          fence: fenceOptions(),
          expectedMergedCursor: metadata.mergedCursor,
          expectedPlannerBytes: snapshot?.bytes ?? null,
          changes,
          nextMergedCursor: result.next_cursor,
          observedHighWater: result.cursor,
          validate: (text) => storage.validateText?.(text) === true,
        });
        await storage.load();
        snapshot = storage.snapshot();
        metadata = await metadataStore.read(metadataKey());
        if (!result.has_more) return metadata;
      }
      throw new SyncCoordinatorError("too_many_pages");
    };

    const runSync = async ({ maxBatchChanges, maxPageChanges }) => {
      await checkFence();
      requireE2ee();
      let reconciled = null;
      if (e2ee) {
        const before = await metadataStore.read(metadataKey());
        try {
          await e2ee.prepare({
            syncTransport: transport,
            signal: controller.signal,
            observedHighWater: before.observedHighWater,
          });
        } catch (error) {
          const observed = e2ee.observedHighWater?.();
          if (Number.isSafeInteger(observed)) await importHighWater(observed);
          throw new SyncCoordinatorError(
            error?.code ?? "e2ee_unavailable",
            error,
          );
        }
        await checkFence();
        const e2eeHighWater = e2ee.observedHighWater?.();
        if (Number.isSafeInteger(e2eeHighWater) && e2eeHighWater > 0)
          await importHighWater(e2eeHighWater);
      }
      // Pull first: a fresh client must obtain the server history before it
      // uploads local history. The first page root check rejects independent
      // Automerge roots instead of silently merging two histories.
      discardedMissing = 0;
      recoveredChangeIds = new Set();
      await pullPages(maxPageChanges);
      reconciled = await reconcileOutbox();
      await scanLocalChanges();
      await pushOutbox(maxBatchChanges);
      const metadata = await metadataStore.read(metadataKey());
      const detail = {
        cursor: metadata.mergedCursor,
        pending: (await syncStore.listOutbox(syncScope())).length,
        retained: retainedTooLarge.size,
        missing: (reconciled?.missing ?? 0) + discardedMissing,
        reencoded: reconciled?.reencoded ?? 0,
      };
      emit(retainedTooLarge.size === 0 ? "synced" : "error", {
        ...detail,
        ...(retainedTooLarge.size === 0 ? {} : { code: "payload_too_large" }),
      });
      return {
        kind: "synced",
        document_id: documentId,
        cursor: metadata.mergedCursor,
        observed_high_water: metadata.observedHighWater,
        retained_too_large: retainedTooLarge.size,
        missing_local: detail.missing,
        reencoded: detail.reencoded,
      };
    };

    const sync = () => {
      if (discarding)
        return Promise.resolve({
          kind: "error",
          code: "discard_in_progress",
        });
      if (running) return running;
      running = (async () => {
        emit("syncing");
        try {
          const limits = await loadProtocolLimits();
          await checkFence();
          await verifyBoundSession();
          await checkFence();
          await ensureDocument();
          return await withLock(() => runSync(limits));
        } catch (error) {
          const code = error?.code ?? "sync_failed";
          const state =
            code === "offline" || code === "timeout" ? "offline" : "error";
          const retryAfter =
            error?.result?.retry_after ??
            error?.result?.retryAfter ??
            error?.retry_after ??
            error?.retryAfter;
          const detail =
            retryAfter !== undefined ? { retry_after: retryAfter } : {};
          emit(state, { code, ...detail });
          return { kind: state, code, ...detail };
        } finally {
          running = null;
        }
      })();
      return running;
    };

    const discard = async () => {
      discarding = true;
      retainedTooLarge.clear();
      discardedMissing = 0;
      e2ee?.clear();
      try {
        if (running) await running;
        epoch += 1;
        await checkFence();
        await withLock(async () => {
          // Remove the planner first so an in-flight save queues behind this
          // operation, then drain any hook that had already started before
          // the discarding flag was set, and only then clear sync state.
          await storage.discard?.();
          await Promise.allSettled(pendingEnqueues);
          if (documentId) {
            await withAuthMutation(() => syncStore.clear(syncScope()));
            await metadataStore.clear(metadataKey(), fenceOptions());
          }
        });
      } finally {
        discarding = false;
      }
    };

    const abort = () => {
      aborted = true;
      epoch += 1;
      e2ee?.clear();
      controller.abort();
    };

    return {
      sync,
      discard,
      abort,
      status: () => currentStatus,
      documentId: () => documentId,
      signal: controller.signal,
    };
  };

  globalThis.tanikunSyncCoordinator = {
    createSyncCoordinator,
    SyncCoordinatorError,
  };
}

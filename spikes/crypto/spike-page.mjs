/*
 * Page API for the Phase 6 crypto spike.
 *
 * Playwright cannot serialize `CryptoKey` handles across `page.evaluate`, so
 * every operation that needs a key runs here and returns plain JSON. Errors are
 * reduced to a name and code: no message, cause, stack, or decrypted bytes.
 */

import { bytesToBase64 } from "../../packages/sync-contract/contract.mjs";
import {
  CRYPTO_SPIKE,
  CryptoSpikeError,
  base64Bytes,
  buildEnvelope,
  changeAad,
  createDocumentKey,
  decryptChange,
  deriveWrapKey,
  encryptChange,
  generateDeviceKeyPair,
  generateEphemeralKeyPair,
  importDocumentKey,
  unwrapDocumentKeyBytes,
  unwrapDocumentKeyHandle,
  validateSpikeEnvelope,
  wrapAad,
  wrapDocumentKey,
  wrapInfo,
} from "./crypto-spike.mjs";
import { loadDeviceKey, saveDeviceKey } from "./device-key-store.mjs";

function redact(error) {
  return {
    name: error?.name ?? "Error",
    code: typeof error?.code === "string" ? error.code : null,
  };
}

// Every negative case goes through this wrapper, so the returned object can
// never carry a decrypted buffer or a Web Crypto exception message.
async function attempt(operation) {
  try {
    return { ok: true, value: await operation() };
  } catch (error) {
    return { ok: false, error: redact(error) };
  }
}

function patternBytes(length) {
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    bytes[index] = index % 251;
  }
  return bytes;
}

function equalBytes(left, right) {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

async function publicJwk(key) {
  return crypto.subtle.exportKey("jwk", key);
}

async function aeadRoundTrip({ documentId, changeId, keyVersion, size }) {
  const key = await createDocumentKey();
  const plaintext = patternBytes(size);
  const result = await encryptChange({
    key,
    documentId,
    changeId,
    keyVersion,
    plaintext,
  });
  const second = await encryptChange({
    key,
    documentId,
    changeId,
    keyVersion,
    plaintext,
  });
  const validated = validateSpikeEnvelope(result.envelope, documentId);
  const nonce = base64Bytes(result.envelope.nonce);
  const secondNonce = base64Bytes(second.envelope.nonce);
  const aad = changeAad(documentId, changeId, keyVersion);
  const decrypted = await decryptChange({
    key,
    nonce: base64Bytes(result.envelope.nonce),
    payload: base64Bytes(result.envelope.payload),
    additionalData: aad,
  });
  return {
    nonceBytes: nonce.length,
    nonceCanonical: bytesToBase64(nonce) === result.envelope.nonce,
    secondNonceDiffers: !equalBytes(nonce, secondNonce),
    secondPayloadDiffers: result.envelope.payload !== second.envelope.payload,
    tagBytes: CRYPTO_SPIKE.tagBytes,
    ciphertextBytes: result.payload.length - CRYPTO_SPIKE.tagBytes,
    payloadBytes: result.payload.length,
    plaintextBytes: plaintext.length,
    aadBase64: bytesToBase64(aad),
    aadText: new TextDecoder().decode(aad),
    canonicalEnvelopeText: new TextDecoder().decode(validated.canonical),
    envelope: result.envelope,
    decryptedMatches: equalBytes(decrypted, plaintext),
    keyExtractable: key.extractable,
    keyAlgorithm: key.algorithm.name,
    keyLength: key.algorithm.length,
    keyUsages: key.usages,
  };
}

async function failures({ documentId, changeId, keyVersion }) {
  const canary = "TANIKUN CRYPTO SPIKE PLAINTEXT CANARY";
  const key = await createDocumentKey();
  const decoy = await createDocumentKey();
  const first = await encryptChange({
    key,
    documentId,
    changeId,
    keyVersion,
    plaintext: new TextEncoder().encode(canary),
  });
  const second = await encryptChange({
    key,
    documentId,
    changeId: changeId.replace(/.$/u, (character) =>
      character === "a" ? "b" : "a",
    ),
    keyVersion,
    plaintext: new TextEncoder().encode(canary),
  });
  const payload = base64Bytes(first.envelope.payload);
  const otherPayload = base64Bytes(second.envelope.payload);
  const nonce = base64Bytes(first.envelope.nonce);
  const aad = changeAad(documentId, changeId, keyVersion);
  const modified = payload.slice();
  modified[0] ^= 0xff;
  const mismatchedTag = new Uint8Array([
    ...payload.slice(0, payload.length - CRYPTO_SPIKE.tagBytes),
    ...otherPayload.slice(otherPayload.length - CRYPTO_SPIKE.tagBytes),
  ]);
  const cases = {
    wrongKey: () =>
      decryptChange({ key: decoy, nonce, payload, additionalData: aad }),
    modifiedCiphertext: () =>
      decryptChange({ key, nonce, payload: modified, additionalData: aad }),
    mismatchedTag: () =>
      decryptChange({
        key,
        nonce,
        payload: mismatchedTag,
        additionalData: aad,
      }),
    truncatedPayload: () =>
      decryptChange({
        key,
        nonce,
        payload: payload.slice(0, payload.length - 1),
        additionalData: aad,
      }),
    truncatedBelowTag: () =>
      decryptChange({
        key,
        nonce,
        payload: payload.slice(0, CRYPTO_SPIKE.tagBytes),
        additionalData: aad,
      }),
    wrongAad: () =>
      decryptChange({
        key,
        nonce,
        payload,
        additionalData: changeAad(documentId, changeId, keyVersion + 1),
      }),
  };
  const results = {};
  for (const [name, operation] of Object.entries(cases)) {
    results[name] = await attempt(operation);
  }
  const serialized = JSON.stringify(results);
  return {
    serializedLength: serialized.length,
    canaryLeaked: serialized.includes(canary),
    plaintextReturned: Object.values(results).some(
      (entry) => entry.value !== undefined,
    ),
    messagesReturned: serialized.includes("message"),
    results,
  };
}

async function payloadCap({ documentId, changeId, keyVersion }) {
  const key = await createDocumentKey();
  const fitsPlaintext = patternBytes(CRYPTO_SPIKE.plaintextBytes);
  const fits = await encryptChange({
    key,
    documentId,
    changeId,
    keyVersion,
    plaintext: fitsPlaintext,
  });
  const fitsAccepted = await attempt(async () => {
    validateSpikeEnvelope(fits.envelope, documentId);
    return true;
  });
  // Bypass the client budget to create a real ciphertext one byte over the
  // decoded payload cap. The validator, not the helper, must reject it.
  const overPlaintext = patternBytes(CRYPTO_SPIKE.plaintextBytes + 1);
  const overNonce = crypto.getRandomValues(new Uint8Array(12));
  const overPayload = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: overNonce,
        additionalData: changeAad(documentId, changeId, keyVersion),
        tagLength: 128,
      },
      key,
      overPlaintext,
    ),
  );
  const overEnvelope = buildEnvelope({
    documentId,
    changeId,
    keyVersion,
    nonce: overNonce,
    payload: overPayload,
  });
  const overAccepted = await attempt(async () => {
    validateSpikeEnvelope(overEnvelope, documentId);
    return true;
  });
  const overEncrypt = await attempt(() =>
    encryptChange({
      key,
      documentId,
      changeId,
      keyVersion,
      plaintext: overPlaintext,
    }),
  );
  return {
    plaintextCap: CRYPTO_SPIKE.plaintextBytes,
    payloadCap: CRYPTO_SPIKE.payloadBytes,
    fits: {
      plaintextBytes: fitsPlaintext.length,
      payloadBytes: fits.payload.length,
      accepted: fitsAccepted.ok,
      error: fitsAccepted.error ?? null,
    },
    exceeded: {
      plaintextBytes: overPlaintext.length,
      payloadBytes: overPayload.length,
      accepted: overAccepted.ok,
      error: overAccepted.error ?? null,
    },
    clientBudget: {
      accepted: overEncrypt.ok,
      error: overEncrypt.error ?? null,
    },
  };
}

function mutatedWrapAad(input, field) {
  const base = {
    documentId: input.documentId,
    keyVersion: input.keyVersion,
    senderPublicJwk: input.senderPublicJwk,
    recipientPublicJwk: input.recipientPublicJwk,
    pairingId: input.pairingId,
    sasTranscriptHash: input.sasTranscriptHash,
  };
  switch (field) {
    case "documentId":
      return wrapAad({
        ...base,
        documentId: `${input.documentId.slice(0, -1)}0`,
      });
    case "keyVersion":
      return wrapAad({ ...base, keyVersion: input.keyVersion + 1 });
    case "sender":
      return wrapAad({
        ...base,
        senderPublicJwk: {
          ...input.senderPublicJwk,
          x: `${input.senderPublicJwk.x}A`,
        },
      });
    case "recipient":
      return wrapAad({
        ...base,
        recipientPublicJwk: {
          ...input.recipientPublicJwk,
          x: `${input.recipientPublicJwk.x}A`,
        },
      });
    case "pairingId":
      return wrapAad({ ...base, pairingId: `${input.pairingId}-other` });
    case "sasTranscriptHash":
      return wrapAad({ ...base, sasTranscriptHash: "0".repeat(64) });
    default:
      throw new CryptoSpikeError("unknown_field");
  }
}

async function wrapOnce({
  recipient,
  recipientPublicJwk,
  documentKeyBytes,
  documentId,
  keyVersion,
  pairingId,
  sasTranscriptHash,
}) {
  const sender = await generateEphemeralKeyPair();
  const senderPublicJwk = await publicJwk(sender.publicKey);
  const salt = crypto.getRandomValues(
    new Uint8Array(CRYPTO_SPIKE.wrapSaltBytes),
  );
  const wrapKey = await deriveWrapKey({
    privateKey: sender.privateKey,
    publicKey: recipient.publicKey,
    salt,
    info: wrapInfo(),
  });
  const additionalData = wrapAad({
    documentId,
    keyVersion,
    senderPublicJwk,
    recipientPublicJwk,
    pairingId,
    sasTranscriptHash,
  });
  const iv = crypto.getRandomValues(new Uint8Array(CRYPTO_SPIKE.wrapIvBytes));
  let cleanup = null;
  const wrapped = await wrapDocumentKey({
    documentKeyBytes,
    wrapKey,
    iv,
    additionalData,
    onHandleCleared: (released, remaining) => {
      cleanup = {
        releasedIsCryptoKey: released instanceof CryptoKey,
        releasedExtractable: released?.extractable === true,
        remainingIsNull: remaining === null,
      };
    },
  });
  return {
    senderPublicKey: sender.publicKey,
    senderPublicJwk,
    salt,
    iv,
    additionalData,
    wrapped,
    wrapKey,
    cleanup,
  };
}

async function wrapShape({
  documentId,
  keyVersion,
  pairingId,
  sasTranscriptHash,
}) {
  const documentKeyBytes = crypto.getRandomValues(new Uint8Array(32));
  const recipient = await generateDeviceKeyPair();
  const recipientPublicJwk = await publicJwk(recipient.publicKey);
  const context = { documentId, keyVersion, pairingId, sasTranscriptHash };
  // Two independent wraps against the same recipient, each with a fresh
  // ephemeral sender keypair, HKDF salt, and AES-GCM nonce.
  const first = await wrapOnce({
    recipient,
    recipientPublicJwk,
    documentKeyBytes,
    ...context,
  });
  const second = await wrapOnce({
    recipient,
    recipientPublicJwk,
    documentKeyBytes,
    ...context,
  });
  const recipientWrapKey = await deriveWrapKey({
    privateKey: recipient.privateKey,
    publicKey: first.senderPublicKey,
    salt: first.salt,
    info: wrapInfo(),
  });
  const additionalData = first.additionalData;
  const wrapIv = first.iv;
  const unwrappedBytes = await attempt(() =>
    unwrapDocumentKeyBytes({
      wrapped: first.wrapped,
      wrapKey: recipientWrapKey,
      iv: wrapIv,
      additionalData,
    }),
  );
  const unwrappedHandle = await attempt(() =>
    unwrapDocumentKeyHandle({
      wrapped: first.wrapped,
      wrapKey: recipientWrapKey,
      iv: wrapIv,
      additionalData,
    }),
  );
  const probePlaintext = new TextEncoder().encode("wrapped key probe");
  const probeNonce = crypto.getRandomValues(new Uint8Array(12));
  let handleDecrypts = false;
  if (unwrappedHandle.ok && unwrappedHandle.value) {
    const probePayload = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: probeNonce, tagLength: 128 },
        unwrappedHandle.value,
        probePlaintext,
      ),
    );
    const probe = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: probeNonce, tagLength: 128 },
      unwrappedHandle.value,
      probePayload,
    );
    handleDecrypts = equalBytes(new Uint8Array(probe), probePlaintext);
  }
  const nonExtractableHandle = await importDocumentKey(documentKeyBytes);
  const nonExtractableWrap = await attempt(() =>
    crypto.subtle.wrapKey("raw", nonExtractableHandle, recipientWrapKey, {
      name: "AES-GCM",
      iv: wrapIv,
      additionalData,
      tagLength: 128,
    }),
  );
  const wrapAadInput = {
    documentId,
    keyVersion,
    senderPublicJwk: first.senderPublicJwk,
    recipientPublicJwk,
    pairingId,
    sasTranscriptHash,
  };
  const aadFields = [
    "documentId",
    "keyVersion",
    "sender",
    "recipient",
    "pairingId",
    "sasTranscriptHash",
  ];
  const aadFieldRejections = {};
  for (const field of aadFields) {
    const rejected = await attempt(() =>
      unwrapDocumentKeyBytes({
        wrapped: first.wrapped,
        wrapKey: recipientWrapKey,
        iv: wrapIv,
        additionalData: mutatedWrapAad(wrapAadInput, field),
      }),
    );
    aadFieldRejections[field] = !rejected.ok;
  }

  // AES-KW rejection evidence. AES-KW accepts no additional authenticated
  // data, so an `additionalData` member changes nothing and an arbitrary
  // `epoch` member is ignored. A 32-byte DEK is a valid AES-KW input.
  const kwHandle = await crypto.subtle.generateKey(
    { name: "AES-KW", length: 256 },
    false,
    ["wrapKey", "unwrapKey"],
  );
  const extractableDocumentKey = await crypto.subtle.importKey(
    "raw",
    documentKeyBytes,
    { name: "AES-GCM" },
    true,
    ["encrypt", "decrypt"],
  );
  const kwPlain = new Uint8Array(
    await crypto.subtle.wrapKey("raw", extractableDocumentKey, kwHandle, {
      name: "AES-KW",
    }),
  );
  const kwAdditionalData = await attempt(async () => {
    const bytes = new Uint8Array(
      await crypto.subtle.wrapKey("raw", extractableDocumentKey, kwHandle, {
        name: "AES-KW",
        additionalData,
      }),
    );
    return equalBytes(bytes, kwPlain);
  });
  const kwEpoch = await attempt(async () => {
    const bytes = new Uint8Array(
      await crypto.subtle.wrapKey("raw", extractableDocumentKey, kwHandle, {
        name: "AES-KW",
        epoch: keyVersion + 1,
      }),
    );
    return equalBytes(bytes, kwPlain);
  });
  const kwNonExtractable = await attempt(() =>
    crypto.subtle.wrapKey("raw", nonExtractableHandle, kwHandle, {
      name: "AES-KW",
    }),
  );

  return {
    aead: CRYPTO_SPIKE.aead,
    wrapIvBytes: first.iv.length,
    wrapSaltBytes: first.salt.length,
    wrappedBytes: first.wrapped.length,
    senderPublicKeysDiffer:
      first.senderPublicJwk.x !== second.senderPublicJwk.x ||
      first.senderPublicJwk.y !== second.senderPublicJwk.y,
    saltsDiffer: !equalBytes(first.salt, second.salt),
    noncesDiffer: !equalBytes(first.iv, second.iv),
    wrappedUnique: !equalBytes(first.wrapped, second.wrapped),
    documentKeyBytes: documentKeyBytes.length,
    wrapHandleCleanup: first.cleanup,
    secondWrapHandleCleanup: second.cleanup,
    senderPublicJwk: first.senderPublicJwk,
    recipientPublicJwk,
    wrapAadBase64: bytesToBase64(additionalData),
    wrapAadText: new TextDecoder().decode(additionalData),
    senderWrapKey: {
      algorithm: first.wrapKey.algorithm.name,
      length: first.wrapKey.algorithm.length,
      extractable: first.wrapKey.extractable,
      usages: first.wrapKey.usages,
    },
    unwrappedMatches:
      unwrappedBytes.ok && equalBytes(unwrappedBytes.value, documentKeyBytes),
    unwrappedError: unwrappedBytes.ok ? null : unwrappedBytes.error,
    unwrappedHandle: unwrappedHandle.ok
      ? {
          extractable: unwrappedHandle.value.extractable,
          algorithm: unwrappedHandle.value.algorithm.name,
          length: unwrappedHandle.value.algorithm.length,
          usages: unwrappedHandle.value.usages,
        }
      : null,
    handleDecrypts,
    nonExtractableWrapRejected: !nonExtractableWrap.ok,
    nonExtractableWrapError: nonExtractableWrap.ok
      ? null
      : nonExtractableWrap.error,
    aadFieldRejections,
    aesKwRejected: {
      wrappedBytes: kwPlain.length,
      additionalDataIgnored:
        kwAdditionalData.ok === true && kwAdditionalData.value === true,
      epochMemberIgnored: kwEpoch.ok === true && kwEpoch.value === true,
      nonExtractableRejected: !kwNonExtractable.ok,
      nonExtractableError: kwNonExtractable.ok ? null : kwNonExtractable.error,
    },
  };
}

async function createDeviceKey({ profileId }) {
  const pair = await generateDeviceKeyPair();
  const jwk = await publicJwk(pair.publicKey);
  await saveDeviceKey(profileId, {
    privateKey: pair.privateKey,
    publicJwk: jwk,
    createdAt: Date.now(),
  });
  // Structured clone round trip inside the same document, before any reload.
  const stored = await loadDeviceKey(profileId);
  return {
    found: stored !== undefined,
    privateKeyExtractable: pair.privateKey.extractable,
    algorithm: pair.privateKey.algorithm.name,
    curve: pair.privateKey.algorithm.namedCurve,
    usages: pair.privateKey.usages,
    publicJwk: jwk,
    storedPrivateKeyExtractable: stored?.privateKey?.extractable ?? null,
    storedPublicJwk: stored?.publicJwk ?? null,
  };
}

async function loadDeviceKeyEvidence({ profileId }) {
  const stored = await loadDeviceKey(profileId);
  if (!stored) return { found: false };
  const ephemeral = await generateEphemeralKeyPair();
  const salt = crypto.getRandomValues(
    new Uint8Array(CRYPTO_SPIKE.wrapSaltBytes),
  );
  const derived = await deriveWrapKey({
    privateKey: stored.privateKey,
    publicKey: ephemeral.publicKey,
    salt,
    info: wrapInfo(),
  });
  return {
    found: true,
    privateKeyExtractable: stored.privateKey.extractable,
    algorithm: stored.privateKey.algorithm.name,
    curve: stored.privateKey.algorithm.namedCurve,
    usages: stored.privateKey.usages,
    publicJwk: stored.publicJwk,
    deriveKeyWorked: derived.algorithm.name === "AES-GCM",
    wrapKeyAlgorithm: derived.algorithm.name,
    wrapKeyLength: derived.algorithm.length,
    wrapKeyExtractable: derived.extractable,
  };
}

async function wrapWithDeviceKey({
  profileId,
  documentKeyBase64,
  documentId,
  keyVersion,
  pairingId,
  sasTranscriptHash,
}) {
  const stored = await loadDeviceKey(profileId);
  if (!stored) throw new CryptoSpikeError("missing_device_key");
  const documentKeyBytes = base64Bytes(documentKeyBase64);
  const sender = await generateEphemeralKeyPair();
  const senderPublicJwk = await publicJwk(sender.publicKey);
  const recipientPublicKey = await crypto.subtle.importKey(
    "jwk",
    stored.publicJwk,
    { name: "ECDH", namedCurve: "P-256" },
    true,
    [],
  );
  const salt = crypto.getRandomValues(
    new Uint8Array(CRYPTO_SPIKE.wrapSaltBytes),
  );
  const wrapKey = await deriveWrapKey({
    privateKey: sender.privateKey,
    publicKey: recipientPublicKey,
    salt,
    info: wrapInfo(),
  });
  const additionalData = wrapAad({
    documentId,
    keyVersion,
    senderPublicJwk,
    recipientPublicJwk: stored.publicJwk,
    pairingId,
    sasTranscriptHash,
  });
  const wrapIv = crypto.getRandomValues(
    new Uint8Array(CRYPTO_SPIKE.wrapIvBytes),
  );
  let cleanup = null;
  const wrapped = await wrapDocumentKey({
    documentKeyBytes,
    wrapKey,
    iv: wrapIv,
    additionalData,
    onHandleCleared: (released, remaining) => {
      cleanup = {
        releasedIsCryptoKey: released instanceof CryptoKey,
        releasedExtractable: released?.extractable === true,
        remainingIsNull: remaining === null,
      };
    },
  });
  return {
    wrappedBase64: bytesToBase64(wrapped),
    senderPublicJwk,
    saltBase64: bytesToBase64(salt),
    wrapIvBase64: bytesToBase64(wrapIv),
    wrapAadBase64: bytesToBase64(additionalData),
    wrapHandleCleanup: cleanup,
    wrapKeyExtractable: wrapKey.extractable,
    recipientPublicJwk: stored.publicJwk,
  };
}

async function unwrapWithDeviceKey({
  profileId,
  wrappedBase64,
  senderPublicJwk,
  saltBase64,
  wrapIvBase64,
  wrapAadBase64,
}) {
  const stored = await loadDeviceKey(profileId);
  if (!stored) throw new CryptoSpikeError("missing_device_key");
  const senderPublicKey = await crypto.subtle.importKey(
    "jwk",
    senderPublicJwk,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const wrapKey = await deriveWrapKey({
    privateKey: stored.privateKey,
    publicKey: senderPublicKey,
    salt: base64Bytes(saltBase64),
    info: wrapInfo(),
  });
  const result = await attempt(() =>
    unwrapDocumentKeyBytes({
      wrapped: base64Bytes(wrappedBase64),
      wrapKey,
      iv: base64Bytes(wrapIvBase64),
      additionalData: base64Bytes(wrapAadBase64),
    }),
  );
  return result.ok
    ? { unwrappedBase64: bytesToBase64(result.value) }
    : { error: result.error };
}

globalThis.cryptoSpike = {
  capability: async () => ({
    secureContext: isSecureContext,
    origin: globalThis.location.origin,
    subtleEncrypt: typeof crypto.subtle?.encrypt,
    subtleWrapKey: typeof crypto.subtle?.wrapKey,
    subtleDeriveKey: typeof crypto.subtle?.deriveKey,
    userAgent: navigator.userAgent,
  }),
  aeadRoundTrip,
  failures,
  payloadCap,
  wrapShape,
  createDeviceKey,
  loadDeviceKeyEvidence,
  wrapWithDeviceKey,
  unwrapWithDeviceKey,
};

globalThis.cryptoSpikeReady = true;

/*
 * IndexedDB persistence for the spike's non-extractable ECDH device key.
 *
 * IndexedDB stores `CryptoKey` objects through structured clone. The private
 * key stays non-extractable: the browser serializes it in its own key store,
 * and script can only use it through `crypto.subtle`. This is spike evidence,
 * not a product key store.
 */

const DATABASE = "tanikun-crypto-spike";
const VERSION = 1;
const STORE = "device-keys";

function open() {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open(DATABASE, VERSION);
    opening.addEventListener("upgradeneeded", () => {
      if (!opening.result.objectStoreNames.contains(STORE)) {
        opening.result.createObjectStore(STORE);
      }
    });
    opening.addEventListener("success", () => resolve(opening.result));
    opening.addEventListener("error", () => reject(opening.error));
  });
}

function resultOf(operation) {
  return new Promise((resolve, reject) => {
    operation.addEventListener("success", () => resolve(operation.result));
    operation.addEventListener("error", () => reject(operation.error));
  });
}

export async function saveDeviceKey(profileId, record) {
  const database = await open();
  try {
    const transaction = database.transaction(STORE, "readwrite");
    transaction.objectStore(STORE).put(record, profileId);
    await new Promise((resolve, reject) => {
      transaction.addEventListener("complete", () => resolve());
      transaction.addEventListener("error", () => reject(transaction.error));
      transaction.addEventListener("abort", () => reject(transaction.error));
    });
  } finally {
    database.close();
  }
}

export async function loadDeviceKey(profileId) {
  const database = await open();
  try {
    const transaction = database.transaction(STORE, "readonly");
    return await resultOf(transaction.objectStore(STORE).get(profileId));
  } finally {
    database.close();
  }
}

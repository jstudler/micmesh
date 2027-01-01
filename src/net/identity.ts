import { KEY_ALGORITHM, keyIdOf, signWith, toBase64Url } from "../../shared/identity";

// This browser's identity. The private key is created non-extractable and
// kept in IndexedDB, so not even this app's own code can read it out.
export type Identity = {
  publicKey: string;
  keyId: string;
  sign: (message: string) => Promise<string>;
};

const DB_NAME = "micmesh";
const STORE = "keys";
const RECORD = "identity";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function run<T>(db: IDBDatabase, mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest): Promise<T> {
  return new Promise((resolve, reject) => {
    const request = action(db.transaction(STORE, mode).objectStore(STORE));
    request.onsuccess = () => resolve(request.result as T);
    request.onerror = () => reject(request.error);
  });
}

async function loadOrCreate(): Promise<CryptoKeyPair> {
  const db = await openDb();
  try {
    const existing = await run<CryptoKeyPair | undefined>(db, "readonly", (store) => store.get(RECORD));
    if (existing?.privateKey && existing.publicKey) return existing;
    const pair = (await crypto.subtle.generateKey(KEY_ALGORITHM, false, ["sign", "verify"])) as CryptoKeyPair;
    // `add` fails if another tab stored a key first; then use that one.
    try {
      await run(db, "readwrite", (store) => store.add(pair, RECORD));
      return pair;
    } catch {
      return (await run<CryptoKeyPair>(db, "readonly", (store) => store.get(RECORD))) ?? pair;
    }
  } finally {
    db.close();
  }
}

let identity: Promise<Identity> | undefined;

export function getIdentity(): Promise<Identity> {
  identity ??= (async () => {
    const pair = await loadOrCreate();
    const publicKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
    return { publicKey, keyId: await keyIdOf(publicKey), sign: (message) => signWith(pair.privateKey, message) };
  })();
  identity.catch(() => (identity = undefined));
  return identity;
}

// Short, human-comparable form of a key id, e.g. "ab12-cd34".
export function shortKeyId(keyId: string): string {
  return `${keyId.slice(0, 4)}-${keyId.slice(4, 8)}`.toLowerCase();
}

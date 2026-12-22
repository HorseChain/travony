/** Signed checks wait here (IndexedDB) until the server has them, so going offline loses nothing. */
export interface Packet { key: string; sessionId: string; seq: number; payload: string; signature: string }

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("travony-verify", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("outbox", { keyPath: "key" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  const db = await open();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction("outbox", mode);
    const req = fn(tx.objectStore("outbox"));
    tx.oncomplete = () => { db.close(); resolve(req.result as T); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}

export const put = (p: Omit<Packet, "key">) =>
  run("readwrite", (s) => s.put({ ...p, key: `${p.sessionId}:${String(p.seq).padStart(6, "0")}` }));
export const remove = (key: string) => run("readwrite", (s) => s.delete(key));
export const all = () => run<Packet[]>("readonly", (s) => s.getAll()); // key order = sending order

// IndexedDB local storage wrapper for buffering chunked WebRTC files

const DB_NAME = "nukechat_db";
const DB_VERSION = 1;

export interface DbFileMetadata {
  fileId: string;
  name: string;
  size: number;
  mimeType: string;
  totalChunks: number;
  hash: string;
  senderId: string;
}

export function initDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };

    request.onupgradeneeded = (event: any) => {
      const db = event.target.result;
      
      // Store file metadata
      if (!db.objectStoreNames.contains("files")) {
        const filesStore = db.createObjectStore("files", { keyPath: "fileId" });
        filesStore.createIndex("senderId", "senderId", { unique: false });
      }

      // Store binary chunks
      if (!db.objectStoreNames.contains("chunks")) {
        const chunksStore = db.createObjectStore("chunks", { keyPath: "chunkKey" });
        chunksStore.createIndex("fileId", "fileId", { unique: false });
      }
    };
  });
}

// Resolve only after commit. Closing the connection leaves its transaction active
// but never blocks a later wipe after a room ends.
async function transact<T>(
  stores: string[], mode: IDBTransactionMode, run: (tx: IDBTransaction, result: (value: T) => void) => void
): Promise<T> {
  const db = await initDb();
  return new Promise<T>((resolve, reject) => {
    try {
      const tx = db.transaction(stores, mode);
      let result: T;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error || new Error("File transaction aborted"));
      try {
        run(tx, value => { result = value; });
      } catch (error) {
        tx.abort();
        reject(error);
      }
    } finally {
      db.close();
    }
  });
}

export function storeFileMetadata(meta: DbFileMetadata): Promise<void> {
  return transact(["files"], "readwrite", tx => { tx.objectStore("files").put(meta); });
}

export function storeChunk(fileId: string, chunkIndex: number, data: ArrayBuffer): Promise<void> {
  return transact(["files", "chunks"], "readwrite", tx => {
    const owner = tx.objectStore("files").getKey(fileId);
    owner.onsuccess = () => {
      // A departure can race a queued write. Never recreate orphaned chunks.
      if (owner.result === undefined) return tx.abort();
      tx.objectStore("chunks").put({ chunkKey: `${fileId}_${chunkIndex}`, fileId, chunkIndex, data });
    };
  });
}

export function getFileChunks(fileId: string, totalChunks: number): Promise<ArrayBuffer[]> {
  return transact(["chunks"], "readonly", (tx, result) => {
    const request = tx.objectStore("chunks").index("fileId").getAll(fileId);
    request.onsuccess = () => {
      const chunks = request.result.sort((a, b) => a.chunkIndex - b.chunkIndex);
      if (chunks.length !== totalChunks || chunks.some((item, i) => item.chunkIndex !== i)) {
        return tx.abort();
      }
      result(chunks.map(chunk => chunk.data));
    };
  });
}

function removeFile(tx: IDBTransaction, fileId: string) {
  tx.objectStore("files").delete(fileId);
  const store = tx.objectStore("chunks");
  const request = store.index("fileId").openKeyCursor(fileId);
  request.onsuccess = () => {
    const cursor = request.result;
    if (cursor) {
      store.delete(cursor.primaryKey);
      cursor.continue();
    }
  };
}

export function deleteFile(fileId: string): Promise<void> {
  return transact(["files", "chunks"], "readwrite", tx => removeFile(tx, fileId));
}

export function deleteSenderFiles(senderId: string): Promise<void> {
  return transact(["files", "chunks"], "readwrite", tx => {
    const request = tx.objectStore("files").index("senderId").getAllKeys(senderId);
    request.onsuccess = () => {
      for (const fileId of request.result) removeFile(tx, String(fileId));
    };
  });
}

// A database deletion can wait indefinitely for another tab's idle connection.
// Clear both stores atomically without requiring a version-change lock.
export function wipeDatabase(): Promise<void> {
  return transact(["files", "chunks"], "readwrite", tx => {
    tx.objectStore("files").clear();
    tx.objectStore("chunks").clear();
  });
}

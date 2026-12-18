// Local text files are separate from the daemon's layout and from shell paths.
// Reuse the connection opened during draft recovery. A fresh open request per
// keystroke can still be waiting for its success event when the page reloads.
const connections = new WeakMap<IDBFactory, Promise<IDBDatabase>>();

function connect(factory: IDBFactory) {
  const existing = connections.get(factory);
  if (existing) return existing;
  const connection = new Promise<IDBDatabase>((resolve, reject) => {
    const open = factory.open("iyagi-project-files", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("files");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      db.onclose = db.onversionchange = () => {
        connections.delete(factory);
        db.close();
      };
      resolve(db);
    };
  });
  connections.set(factory, connection);
  void connection.catch(() => connections.delete(factory));
  return connection;
}

async function files<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore, result: (value: T) => void) => void) {
  const db = await connect(indexedDB);
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction("files", mode);
    let value: T;
    tx.oncomplete = () => resolve(value);
    tx.onabort = () => reject(tx.error);
    run(tx.objectStore("files"), result => { value = result; });
  });
}

// String keys hold one draft per project. Only [id, name] keys appear in listFiles.
export type FileDraft = { name: string; text: string; original?: string };

// The project dialog closes before context review. Keep the active buffer in
// memory, including edits whose IndexedDB write is pending or failed.
type Owner = { id: string };
const buffers = new WeakMap<Owner, { id: string; name: string; text: string }>();
const listeners = new Set<() => void>();

export function subscribeEditor(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function activeEditor(owner?: Owner) {
  const buffer = owner && buffers.get(owner);
  return buffer && buffer.id === owner?.id ? buffer : undefined;
}

export function publishEditor(owner: Owner, id: string, draft?: FileDraft) {
  if (owner.id !== id) return;
  const name = draft?.name.trim();
  if (draft && name) buffers.set(owner, { id, name, text: draft.text });
  else buffers.delete(owner);
  for (const notify of listeners) notify();
}

export function readFileDraft(id: string) {
  return files<FileDraft | undefined>("readonly", (store, done) => {
    const read = store.get(id);
    read.onsuccess = () => done(read.result);
  });
}

export function writeFileDraft(id: string, draft: FileDraft) {
  return files<void>("readwrite", store => {
    store.put(draft, id);
    store.transaction.commit?.();
  });
}

// A different window may already have written a newer draft.
function clearMatchingDraft(store: IDBObjectStore, id: string, expected: FileDraft) {
  const read = store.get(id);
  read.onsuccess = () => {
    const draft: FileDraft | undefined = read.result;
    if (draft && draft.name === expected.name && draft.text === expected.text &&
        draft.original === expected.original) store.delete(id);
  };
}

export function deleteFileDraft(id: string, expected?: FileDraft) {
  return files<void>("readwrite", store => {
    if (expected) clearMatchingDraft(store, id, expected);
    else store.delete(id);
  });
}

export function listFiles(id: string) {
  return files<string[]>("readonly", (store, done) => {
    const keys = store.getAllKeys(IDBKeyRange.bound([id], [id, []]));
    keys.onsuccess = () => done(keys.result.map(key => (key as string[])[1]));
  });
}

export function readFile(id: string, name: string) {
  return files<string>("readonly", (store, done) => {
    const read = store.get([id, name]);
    read.onsuccess = () => {
      if (typeof read.result === "string") done(read.result);
      else store.transaction.abort();
    };
  });
}

export function saveFile(id: string, name: string, text: string, original?: string, draft?: FileDraft) {
  // Compare and write in one transaction, including for an existing empty file.
  return files<boolean>("readwrite", (store, done) => {
    const key = [id, name];
    const read = store.get(key);
    read.onsuccess = () => {
      if (read.result !== original) return done(false);
      if (original === undefined) store.add(text, key);
      else store.put(text, key);
      if (draft) clearMatchingDraft(store, id, draft);
      done(true);
    };
  });
}

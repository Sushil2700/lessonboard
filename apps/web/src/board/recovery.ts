import * as Y from 'yjs';
import type { HocuspocusProvider } from '@hocuspocus/provider';

type Draft = { id: string; owner: string; version: string; state: Uint8Array };
let database: Promise<IDBDatabase> | undefined;
function open() {
  return database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('board-recovery', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('drafts', { keyPath: 'id' }).createIndex('owner', 'owner');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { database = undefined; reject(request.error); };
  });
}
async function transaction<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await open();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction('drafts', mode), request = work(tx.objectStore('drafts'));
    tx.oncomplete = () => resolve(request.result);
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('Browser recovery storage unavailable'));
  });
}

/** Retain each tab's draft until the server confirms a committed database snapshot.
 * Separate keys avoid one browser tab overwriting another tab's offline edits. */
export class BoardRecovery {
  private id = crypto.randomUUID();
  private recovered: Draft[] = [];
  private revision = 0;
  private pending = false;
  private stopped = false;
  private request?: { id: string; revision: number; at: number };
  private tasks: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setInterval>;
  private ready = false;
  error = '';
  get unsaved() { return this.pending || !this.ready; }
  constructor(private doc: Y.Doc, private provider: HocuspocusProvider, private owner: string, private notify: () => void) {
    doc.on('update', this.changed);
    provider.on('stateless', this.acknowledge);
    this.timer = setInterval(this.checkpoint, 1000);
    this.tasks = transaction('readonly', store => store.index('owner').getAll(owner)).then(rows => {
      if (this.stopped) return;
      for (const row of rows as Draft[]) { this.recovered.push(row); Y.applyUpdate(doc, row.state, this); }
      if (rows.length) { this.pending = true; this.revision++; this.store(); }
    }).catch(() => { this.error = 'Browser recovery unavailable. Keep this tab open until changes are saved.'; }).finally(() => { this.ready = true; notify(); });
  }
  private enqueue(work: () => Promise<unknown>) {
    this.tasks = this.tasks.then(work).catch(() => { this.error = 'Browser recovery unavailable. Keep this tab open until changes are saved.'; this.notify(); });
  }
  private store() {
    const state = Y.encodeStateAsUpdate(this.doc);
    this.enqueue(() => transaction('readwrite', store => store.put({ id: this.id, owner: this.owner, version: crypto.randomUUID(), state } satisfies Draft)));
  }
  private changed = (_update: Uint8Array, origin: unknown, _doc: Y.Doc, tx: Y.Transaction) => {
    if (origin === this) return;
    if (tx.local) { this.pending = true; this.revision++; }
    if (this.pending) this.store();
    this.notify();
  };
  checkpoint = () => {
    if (!this.ready || !this.pending || this.stopped || !this.provider.synced || this.provider.hasUnsyncedChanges || this.provider.configuration.websocketProvider.status !== 'connected') return;
    if (this.request && Date.now() - this.request.at < 5000) return;
    this.request = { id: crypto.randomUUID(), revision: this.revision, at: Date.now() };
    this.provider.sendStateless(JSON.stringify({ type: 'persist', id: this.request.id }));
  };
  private acknowledge = ({ payload }: { payload: string }) => {
    const message = JSON.parse(payload), request = this.request;
    if (!request || message.type !== 'persisted' || message.id !== request.id) return;
    this.request = undefined;
    if (request.revision !== this.revision) { this.checkpoint(); return; }
    this.pending = false;
    const recovered = this.recovered; this.recovered = [];
    this.enqueue(() => transaction('readwrite', store => {
      store.delete(this.id);
      // Another live tab may have updated a recovered draft since we loaded it.
      for (const row of recovered) { const request = store.get(row.id); request.onsuccess = () => { if (request.result?.version === row.version) store.delete(row.id); }; }
      return store.count();
    }));
    this.notify();
  };
  destroy() { this.stopped = true; clearInterval(this.timer); this.doc.off('update', this.changed); this.provider.off('stateless', this.acknowledge); }
}

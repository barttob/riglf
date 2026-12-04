import { encodeProject, MAX_PROJECT_BYTES, MAX_PROJECT_CHARACTERS } from './codec.ts';
import type { ProjectFile } from './types.ts';

export interface AutosaveRecord {
  readonly source: string;
  readonly savedAt: number;
}
export interface AutosaveStorage {
  read(): Promise<AutosaveRecord | null>;
  write(record: AutosaveRecord): Promise<void>;
  close(): void;
}
export type AutosaveStatus = {
  state: 'idle' | 'pending' | 'saving' | 'saved' | 'error';
  savedAt?: number;
  message?: string;
};

const DATABASE = 'riglf-local-project';
const STORE = 'checkpoints';
const KEY = 'latest';
const SAVE_ADVICE = 'Use Save project to download a project file.';

function message(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  return detail.includes('Save project') ? detail : `${detail} ${SAVE_ADVICE}`;
}
function failure(context: string, error?: unknown): Error {
  return new Error(message(error === undefined ? context : `${context}: ${error instanceof Error ? error.message : String(error)}`));
}
function checkpoint(value: unknown): AutosaveRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw failure('Local checkpoint envelope is corrupt; the stored data was left intact.');
  }
  const { source, savedAt } = value as Partial<AutosaveRecord>;
  if (typeof source !== 'string' || typeof savedAt !== 'number' || !Number.isFinite(savedAt)) {
    throw failure('Local checkpoint envelope is corrupt; the stored data was left intact.');
  }
  if (source.length > MAX_PROJECT_CHARACTERS) {
    throw failure(`Local checkpoint exceeds the ${MAX_PROJECT_CHARACTERS}-character project limit; the stored data was left intact.`);
  }
  // Match the codec's UTF-8 count without allocating a second copy of the source.
  let bytes = 0;
  for (let i = 0; i < source.length; i++) {
    const code = source.charCodeAt(i);
    if (code < 0x80) bytes++;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < source.length && source.charCodeAt(i + 1) >= 0xdc00 && source.charCodeAt(i + 1) <= 0xdfff) { bytes += 4; i++; }
    else bytes += 3;
    if (bytes > MAX_PROJECT_BYTES) {
      throw failure(`Local checkpoint exceeds the ${MAX_PROJECT_BYTES}-byte project limit; the stored data was left intact.`);
    }
  }
  return { source, savedAt };
}

/** A successful write means browser transaction completion, not guaranteed durable disk storage. */
export function createAutosaveStorage(factory?: IDBFactory): AutosaveStorage {
  let database: IDBDatabase | null = null;
  let opening: Promise<IDBDatabase> | null = null;
  let rejectOpening: ((error: Error) => void) | null = null;
  let unavailable: Error | null = null;
  let closed = false;
  const active = new Map<IDBTransaction, (error: Error) => void>();

  const invalidate = (error: Error): void => {
    unavailable = error;
    rejectOpening?.(error);
    database?.close();
    database = null;
    for (const cancel of active.values()) cancel(error);
  };
  const connect = (): Promise<IDBDatabase> => {
    if (unavailable) return Promise.reject(unavailable);
    if (opening) return opening;
    opening = new Promise<IDBDatabase>((resolve, reject) => {
      let settled = false;
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        unavailable = error;
        rejectOpening = null;
        reject(error);
      };
      rejectOpening = fail;
      // Some blocked origins throw even when reading the indexedDB property.
      let availableFactory = factory;
      try { availableFactory ??= globalThis.indexedDB; }
      catch (error) { fail(failure('IndexedDB access was denied; local checkpoints are disabled', error)); return; }
      if (!availableFactory) {
        fail(failure('IndexedDB is unavailable in this browser; local checkpoints are disabled.'));
        return;
      }
      let request: IDBOpenDBRequest;
      try { request = availableFactory.open(DATABASE, 1); }
      catch (error) { fail(failure('Could not open the local checkpoint database', error)); return; }
      request.onblocked = () => fail(failure('Local checkpoint database opening is blocked. Close other Riglf tabs and reload this tab.'));
      request.onerror = () => fail(failure('Could not open the local checkpoint database', request.error));
      request.onupgradeneeded = () => {
        if (settled || closed) { request.transaction?.abort(); return; }
        try {
          if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
        } catch (error) {
          fail(failure('Could not create the local checkpoint store', error));
          request.transaction?.abort();
        }
      };
      request.onsuccess = () => {
        const connection = request.result;
        if (settled || closed || unavailable) { connection.close(); return; }
        settled = true;
        rejectOpening = null;
        database = connection;
        connection.onversionchange = () => invalidate(failure('Local checkpoint database changed in another tab. Reload this tab before saving locally again.'));
        connection.onclose = () => invalidate(failure('Local checkpoint database connection was lost. Reload this tab before saving locally again.'));
        resolve(connection);
      };
    });
    return opening;
  };
  const transact = async <T, R>(
    mode: IDBTransactionMode,
    create: (store: IDBObjectStore) => IDBRequest<R>,
    result: (value: R) => T,
  ): Promise<T> => {
    const connection = await connect();
    if (unavailable) throw unavailable;
    let transaction: IDBTransaction;
    try { transaction = connection.transaction(STORE, mode); }
    catch (error) { throw failure('Could not start a local checkpoint transaction', error); }
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let value: T;
      let request: IDBRequest<R> | null = null;
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        active.delete(transaction);
        reject(error);
        try { transaction.abort(); } catch { /* Already aborted or completed. */ }
      };
      active.set(transaction, fail);
      transaction.oncomplete = () => {
        if (settled) return;
        settled = true;
        active.delete(transaction);
        resolve(value);
      };
      transaction.onabort = () => fail(failure('Local checkpoint transaction was aborted; the previous checkpoint was retained', transaction.error));
      transaction.onerror = () => fail(failure('Local checkpoint transaction failed; the previous checkpoint was retained', transaction.error ?? request?.error));
      try {
        request = create(transaction.objectStore(STORE));
        request.onerror = () => fail(failure('Local checkpoint request failed; the previous checkpoint was retained', request?.error));
        request.onsuccess = () => {
          try { value = result(request!.result); }
          catch (error) { fail(failure('Could not read the local checkpoint', error)); }
        };
      } catch (error) { fail(failure('Could not access the local checkpoint store', error)); }
    });
  };
  return {
    read: () => transact('readonly', store => store.get(KEY), value => value === undefined ? null : checkpoint(value)),
    write: async record => {
      const copy = checkpoint(record);
      await transact('readwrite', store => store.put(copy, KEY), () => undefined);
    },
    close: () => {
      if (closed) return;
      closed = true;
      invalidate(failure('Local checkpoint storage is closed.'));
    },
  };
}

/** Debounces immutable completed snapshots and serializes recovery and checkpoint writes. */
export class LocalAutosave {
  private readonly storage: AutosaveStorage;
  private readonly onStatus: (status: AutosaveStatus) => void;
  private readonly delayMs: number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pending: ProjectFile | null = null;
  private tail: Promise<void> = Promise.resolve();
  private running: Promise<void> | null = null;
  private disposed = false;
  private error: string | null = null;
  private errorRevision = 0;

  constructor(storage: AutosaveStorage, onStatus: (status: AutosaveStatus) => void, delayMs = 300) {
    this.storage = storage;
    this.onStatus = onStatus;
    this.delayMs = delayMs;
    this.emit({ state: 'idle' });
  }

  schedule(project: ProjectFile): void {
    if (this.disposed) return;
    this.pending = project;
    this.progress({ state: 'pending' });
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush().catch(() => undefined);
    }, this.delayMs);
  }

  flush(): Promise<void> {
    this.clearTimer();
    if (this.disposed) return Promise.resolve();
    if (this.running) return this.running;
    if (!this.pending) return this.tail;
    const operation = this.enqueue(() => this.drain());
    this.running = operation.then(
      () => {
        this.running = null;
        // Include a snapshot scheduled in the completion microtask before this flush settles.
        if (this.pending && !this.disposed) return this.flush();
      },
      error => { this.running = null; throw error; },
    );
    // Timer-triggered and fire-and-forget flushes must not create unhandled rejections.
    void this.running.catch(() => undefined);
    return this.running;
  }

  recover(): Promise<AutosaveRecord | null> {
    return this.enqueue(async () => {
      if (this.disposed) return null;
      try {
        const record = await this.storage.read();
        return this.disposed ? null : record;
      } catch (error) {
        this.reportError(error);
        throw error;
      }
    });
  }

  reportError(error: unknown): void {
    if (this.disposed) return;
    this.error = message(error);
    this.errorRevision++;
    this.emit({ state: 'error', message: this.error });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearTimer();
    this.pending = null;
    this.storage.close();
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.tail.then(operation);
    this.tail = next.then(() => undefined, () => undefined);
    return next;
  }

  private async drain(): Promise<void> {
    while (!this.disposed && this.pending) {
      const project = this.pending;
      this.pending = null;
      this.clearTimer();
      const revision = this.errorRevision;
      this.progress({ state: 'saving' });
      let savedAt: number;
      try {
        const source = encodeProject(project);
        savedAt = Date.now();
        await this.storage.write({ source, savedAt });
      } catch (error) {
        if (!this.disposed) {
          // A newer snapshot, if present, supersedes the failed one.
          this.pending ??= project;
          this.clearTimer();
          this.reportError(error);
        }
        throw error;
      }
      if (this.disposed) return;
      // A late completion cannot erase a capture/decode error reported during this write.
      if (revision === this.errorRevision) this.error = null;
      this.progress(this.pending ? { state: 'pending' } : { state: 'saved', savedAt });
    }
  }

  private progress(status: AutosaveStatus): void {
    if (!this.error) this.emit(status);
  }

  private emit(status: AutosaveStatus): void {
    if (!this.disposed) this.onStatus(status);
  }

  private clearTimer(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}

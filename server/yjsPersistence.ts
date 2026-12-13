import fs from 'fs';
import path from 'path';
import * as Y from 'yjs';
import { dataPath, docFileName, legacyDocFileName, promptDocName } from './storagePaths';

const DOCS_DIR = dataPath('ydocs');
const WRITE_DEBOUNCE_MS = 300;

type PersistEntry = {
  timer?: NodeJS.Timeout;
};

/**
 * Local binary persistence for Yjs documents (System Instructions, composer drafts).
 *
 * y-websocket calls `bindState` when a document is created and `writeState` when the
 * last client disconnects; we also debounce writes on every update so text survives a
 * crash or a restart with clients still connected.
 */
type RecoveryNotifier = (docName: string, notice: string) => void;

class YjsPersistence {
  private entries: Map<string, PersistEntry> = new Map();
  private docs: Map<string, Y.Doc> = new Map();
  /** Corrupt documents we could not move aside; never overwrite the only copy. */
  private protectedDocs = new Set<string>();
  /** Documents removed with their room; a late write must not recreate the file. */
  private suppressedDocs = new Set<string>();
  private recoveryNotices = new Map<string, string>();
  private saveFailures = new Map<string, string>();
  private recoveryNotifier: RecoveryNotifier | null = null;
  private saveFailureNotifier: RecoveryNotifier | null = null;

  public getRecoveryNotice(docName: string): string | undefined {
    return this.recoveryNotices.get(docName);
  }

  /** Lets the room server push a notice when corruption is found after a join. */
  public setRecoveryNotifier(notifier: RecoveryNotifier | null): void {
    this.recoveryNotifier = notifier;
  }

  public setSaveFailureNotifier(notifier: RecoveryNotifier | null): void {
    this.saveFailureNotifier = notifier;
  }

  public getSaveFailureNotice(docName: string): string | undefined {
    return this.saveFailures.get(docName);
  }

  private recordSaveFailure(docName: string, notice: string): void {
    const wasNew = !this.saveFailures.has(docName);
    this.saveFailures.set(docName, notice);
    if (wasNew) {
      try {
        this.saveFailureNotifier?.(docName, notice);
      } catch (err) {
        // A delivery failure must never abort the write path or a bind.
        console.error('[YjsPersistence] Save-failure notifier failed:', err);
      }
    }
  }

  private recordRecovery(docName: string, notice: string): void {
    this.recoveryNotices.set(docName, notice);
    try {
      this.recoveryNotifier?.(docName, notice);
    } catch (err) {
      console.error('[YjsPersistence] Recovery notifier failed:', err);
    }
  }

  constructor() {
    try {
      fs.mkdirSync(DOCS_DIR, { recursive: true });
    } catch (err) {
      console.error('[YjsPersistence] Failed to create docs directory:', err);
    }
  }

  private getFilePath(docName: string): string {
    return path.join(DOCS_DIR, docFileName(docName));
  }

  public bindState(docName: string, ydoc: Y.Doc): void {
    this.docs.set(docName, ydoc);
    // A fresh connection after a room delete starts a new saved document.
    this.suppressedDocs.delete(docName);
    const sourcePath = this.getFilePath(docName);
    const legacyPath = path.join(DOCS_DIR, legacyDocFileName(docName));
    // An older sanitized name cannot prove which colliding room it belongs to, so it
    // is never read. Say so instead of silently presenting an empty document. A 2-byte
    // current doc is an empty Yjs update, so the first join's empty save must not hide
    // the fact that the legacy document still has not been restored.
    const sourceExists = fs.existsSync(sourcePath);
    let sourceIsEmpty = false;
    if (sourceExists) {
      try {
        sourceIsEmpty = fs.statSync(sourcePath).size <= 2;
      } catch {
        sourceIsEmpty = false;
      }
    }
    if (
      legacyPath !== sourcePath &&
      fs.existsSync(legacyPath) &&
      !this.recoveryNotices.has(docName) &&
      (!sourceExists || sourceIsEmpty)
    ) {
      this.recordRecovery(
        docName,
        'An older shared prompt document has an ambiguous legacy name, so it was not loaded. If it belongs to this room, run "npm run recover:yjs -- --list" to inspect and restore it.'
      );
    }

    try {
      if (fs.existsSync(sourcePath)) {
        Y.applyUpdate(ydoc, new Uint8Array(fs.readFileSync(sourcePath)));
      }
    } catch (err) {
      console.error(`[YjsPersistence] Failed to restore doc "${docName}":`, err);
      // Do not let the next debounced write replace the only copy of a document we
      // could not read. Preserve it before starting the fresh doc that is now bound.
      // If it is already protected, do not retry the failed rename on every connection.
      if (!this.protectedDocs.has(sourcePath)) {
        try {
          const backupPath = `${sourcePath}.corrupt-${Date.now()}`;
          fs.renameSync(sourcePath, backupPath);
          this.recordRecovery(
            docName,
            `The shared prompt document could not be read. A backup was preserved as ${path.basename(backupPath)}; it started fresh.`
          );
          console.error(`[YjsPersistence] Preserved the unreadable doc at ${backupPath}`);
        } catch (backupErr) {
          this.protectedDocs.add(sourcePath);
          this.recordRecovery(
            docName,
            'The shared prompt document is unreadable and could not be backed up. Saving is paused to protect it; stop the server and recover the file in data/ydocs.'
          );
          console.error(
            `[YjsPersistence] Could not preserve the unreadable doc at ${sourcePath}:`,
            backupErr
          );
        }
      }
    }

    ydoc.on('update', () => this.scheduleWrite(docName));
    ydoc.on('destroy', () => {
      // A doc can be destroyed after a newer one was bound under the same name (for
      // example across a reconnect); it must not unregister its replacement.
      if (this.docs.get(docName) !== ydoc) return;
      const entry = this.entries.get(docName);
      if (entry?.timer) clearTimeout(entry.timer);
      this.entries.delete(docName);
      this.docs.delete(docName);
    });
  }

  private scheduleWrite(docName: string): void {
    if (this.suppressedDocs.has(docName)) return;
    const entry = this.entries.get(docName) || {};
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      void this.writeState(docName);
    }, WRITE_DEBOUNCE_MS);
    this.entries.set(docName, entry);
  }

  /**
   * y-websocket awaits this when the last client disconnects before destroying the doc,
   * so it must return a promise even though the write itself is synchronous.
   */
  public async writeState(docName: string, ydoc?: Y.Doc): Promise<void> {
    // y-websocket writes on the last disconnect. If that close lands after the room was
    // deleted, writing would put the document back on disk and bring the room back.
    if (this.suppressedDocs.has(docName)) return;
    const doc = ydoc || this.docs.get(docName);
    if (!doc) return;

    const entry = this.entries.get(docName);
    if (entry?.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }

    const filePath = this.getFilePath(docName);
    if (this.protectedDocs.has(filePath)) {
      console.error(
        `[YjsPersistence] Refusing to save doc "${docName}": its previous file is still the only copy.`
      );
      this.recordSaveFailure(
        docName,
        'The shared prompt document cannot be saved. Its previous file is the only copy; stop the server and recover it in data/ydocs.'
      );
      return;
    }
    const tmpPath = `${filePath}.tmp`;

    try {
      // Match room JSON: a crash must not leave a truncated shared prompt.
      const fd = fs.openSync(tmpPath, 'w');
      try {
        fs.writeFileSync(fd, Buffer.from(Y.encodeStateAsUpdate(doc)));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmpPath, filePath);
      try {
        const dirFd = fs.openSync(DOCS_DIR, 'r');
        try {
          fs.fsyncSync(dirFd);
        } finally {
          fs.closeSync(dirFd);
        }
      } catch {
        // Directory fsync is unsupported on some platforms.
      }
      this.saveFailures.delete(docName);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // best-effort cleanup; the previous document is still intact
      }
      console.error(`[YjsPersistence] Failed to save doc "${docName}":`, err);
      this.recordSaveFailure(
        docName,
        'The shared prompt document could not be saved. Changes to it are at risk; free up disk space or check permissions in data/ydocs.'
      );
    }
  }

  /**
   * Removes one room's shared-prompt document and its own temp/replaced artifacts.
   * A legacy sanitized document stays because its ownership cannot be proven, and an
   * unreadable `.corrupt-*` backup stays for recovery; both are reported in `kept`.
   * Pending debounced writes are cancelled and the bound doc is destroyed first, so a
   * write that was already in flight can not recreate the file after this returns.
   */
  public removeRoomDocs(roomId: string): { removed: string[]; kept: string[] } {
    const docName = promptDocName(roomId);
    this.suppressedDocs.add(docName);

    const entry = this.entries.get(docName);
    if (entry?.timer) clearTimeout(entry.timer);
    this.entries.delete(docName);
    const doc = this.docs.get(docName);
    this.docs.delete(docName);
    if (doc) {
      try {
        doc.destroy();
      } catch (err) {
        console.error(`[YjsPersistence] Failed to destroy doc "${docName}":`, err);
      }
    }
    this.recoveryNotices.delete(docName);
    this.saveFailures.delete(docName);

    const base = docFileName(docName);
    const removed: string[] = [];
    const kept: string[] = [];
    let files: string[] = [];
    try {
      files = fs.readdirSync(DOCS_DIR);
    } catch {
      return { removed, kept };
    }

    // A legacy sanitized document cannot be proven to belong to this room, so it is
    // never removed. Report it so a caller can say a recovery copy remains.
    const legacy = legacyDocFileName(docName);
    if (legacy !== base && fs.existsSync(path.join(DOCS_DIR, legacy))) {
      kept.push(legacy);
    }

    for (const file of files) {
      if (file !== base && !file.startsWith(`${base}.`)) continue;
      // Only artifacts that belong to this exact document are deleted. A corrupt
      // backup is unreadable, so it is left for `npm run clean:all` or manual recovery.
      const isMine =
        file === base || file === `${base}.tmp` || file.startsWith(`${base}.replaced-`);
      if (!isMine) {
        kept.push(file);
        continue;
      }

      const filePath = path.join(DOCS_DIR, file);
      try {
        fs.unlinkSync(filePath);
        removed.push(file);
        this.protectedDocs.delete(filePath);
      } catch (err) {
        console.error(`[YjsPersistence] Failed to delete doc file ${filePath}:`, err);
        kept.push(file);
      }
    }

    return { removed, kept };
  }

  /** Writes every loaded document immediately (used on shutdown). */
  public flushAll(): void {
    for (const [docName, entry] of this.entries) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = undefined;
      // The write body is synchronous, so the file lands before this returns.
      void this.writeState(docName);
    }
  }
}

export const yjsPersistence = new YjsPersistence();

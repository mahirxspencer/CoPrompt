import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import * as Y from 'yjs';

const DOCS_DIR = path.resolve(process.cwd(), 'data', 'ydocs');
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
class YjsPersistence {
  private entries: Map<string, PersistEntry> = new Map();
  private docs: Map<string, Y.Doc> = new Map();

  constructor() {
    try {
      fs.mkdirSync(DOCS_DIR, { recursive: true });
    } catch (err) {
      console.error('[YjsPersistence] Failed to create docs directory:', err);
    }
  }

  private getFilePath(docName: string): string {
    // Same rule as room JSON: readable canonical names, hashed everything else, so
    // two distinct room IDs cannot share one document. Legacy sanitized names are
    // still readable but never newly written.
    if (/^[a-z0-9_-]{1,128}$/.test(docName)) {
      return path.join(DOCS_DIR, `${docName}.bin`);
    }
    const digest = crypto.createHash('sha256').update(docName).digest('hex');
    return path.join(DOCS_DIR, `x_${digest}.bin`);
  }

  private getLegacyFilePath(docName: string): string {
    const safe = docName.replace(/[^a-zA-Z0-9_-]/g, '_') || 'doc';
    return path.join(DOCS_DIR, `${safe}.bin`);
  }

  public bindState(docName: string, ydoc: Y.Doc): void {
    this.docs.set(docName, ydoc);
    const filePath = this.getFilePath(docName);
    const legacyPath = this.getLegacyFilePath(docName);
    const sourcePath = fs.existsSync(filePath)
      ? filePath
      : legacyPath !== filePath && fs.existsSync(legacyPath)
        ? legacyPath
        : null;

    try {
      if (sourcePath) {
        Y.applyUpdate(ydoc, new Uint8Array(fs.readFileSync(sourcePath)));
      }
    } catch (err) {
      console.error(`[YjsPersistence] Failed to restore doc "${docName}":`, err);
    }

    ydoc.on('update', () => this.scheduleWrite(docName));
    ydoc.on('destroy', () => {
      const entry = this.entries.get(docName);
      if (entry?.timer) clearTimeout(entry.timer);
      this.entries.delete(docName);
      this.docs.delete(docName);
    });
  }

  private scheduleWrite(docName: string): void {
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
    const doc = ydoc || this.docs.get(docName);
    if (!doc) return;

    const entry = this.entries.get(docName);
    if (entry?.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }

    const filePath = this.getFilePath(docName);
    const tmpPath = `${filePath}.tmp`;

    try {
      fs.writeFileSync(tmpPath, Buffer.from(Y.encodeStateAsUpdate(doc)));
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      console.error(`[YjsPersistence] Failed to save doc "${docName}":`, err);
    }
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

import fs from 'fs';
import path from 'path';
import {
  RoomConfig,
  MessageNode,
  MarginComment,
  RoomData,
  StoredRoomSummary,
} from '../src/types/room';
import { DEFAULT_CONFIG, resolveModelId } from '../src/lib/constants';
import { dataPath, legacyRoomFileName, roomFileName, ROOM_FILE_PATTERN } from './storagePaths';

function messageHasText(message: MessageNode): boolean {
  return Boolean(message && typeof message.content === 'string' && message.content.trim());
}

const DATA_DIR = dataPath('rooms');

// Ensure storage directory exists
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

export class Persistence {
  /** Unreadable files we could not move aside; never overwrite the only copy. */
  private protectedRooms = new Set<string>();
  /** One recovery message per room, shown when a client joins. */
  private recoveryNotices = new Map<string, string>();

  public getRecoveryNotice(roomId: string): string | undefined {
    return this.recoveryNotices.get(roomId);
  }

  private getFilePath(roomId: string): string {
    return path.join(DATA_DIR, roomFileName(roomId));
  }

  /** Read-only path used by rooms saved before the hashed scheme. */
  private getLegacyFilePath(roomId: string): string {
    return path.join(DATA_DIR, legacyRoomFileName(roomId));
  }

  public loadRoom(roomId: string): RoomData {
    const filePath = this.getFilePath(roomId);
    const legacyPath = this.getLegacyFilePath(roomId);
    let sourcePath: string | null = null;
    if (fs.existsSync(filePath)) {
      sourcePath = filePath;
    } else if (legacyPath !== filePath && fs.existsSync(legacyPath)) {
      // A legacy sanitized filename is ambiguous: a/b and a b both became a_b.
      // Only accept it when the file itself names this room; malformed ambiguity is
      // left untouched rather than being read or backed up as another room.
      try {
        const legacyData = JSON.parse(fs.readFileSync(legacyPath, 'utf-8'));
        if (legacyData.id === roomId) sourcePath = legacyPath;
      } catch {
        // Unknown ownership; ignore the legacy file.
      }
    }
    if (sourcePath) {
      try {
        const raw = fs.readFileSync(sourcePath, 'utf-8');
        const data = JSON.parse(raw);
        if (data.id !== roomId) {
          // A case-insensitive filesystem can make rooma resolve to RoomA.json. The
          // file itself says it belongs to another room, so preserve it before a new
          // save can replace it; never expose the other room's content.
          try {
            const foreignPath = `${sourcePath}.foreign-${Date.now()}`;
            fs.renameSync(sourcePath, foreignPath);
            this.recoveryNotices.set(
              roomId,
              `Another room's saved file occupied this room's name. It was preserved as ${path.basename(foreignPath)}; this room started fresh.`
            );
            console.error(`[Persistence] Preserved a file for another room at ${foreignPath}`);
          } catch (foreignErr) {
            this.protectedRooms.add(filePath);
            this.recoveryNotices.set(
              roomId,
              'A saved file belongs to another room and could not be moved aside. Saving is paused to protect it; stop the server and recover the file in data/rooms.'
            );
            console.error(
              `[Persistence] Could not preserve a foreign room file at ${sourcePath}:`,
              foreignErr
            );
          }
          return {
            id: roomId,
            config: { ...DEFAULT_CONFIG },
            messages: [],
            marginComments: [],
            systemPrompt: '',
          };
        }
        const config = { ...DEFAULT_CONFIG, ...(data.config || {}) };
        return {
          id: roomId,
          config: {
            ...config,
            modelA: resolveModelId(config.modelA),
            modelB: resolveModelId(config.modelB),
          },
          messages: Array.isArray(data.messages)
            ? data.messages.map((message: MessageNode) => {
                // No stream can survive a restart, so never restore a message in a streaming state.
                if (!message.isStreaming) return message;
                return {
                  ...message,
                  isStreaming: false,
                  content:
                    message.content && message.content.trim().length > 0
                      ? message.content
                      : '⚠️ Response was interrupted before any content arrived. Use Retry to regenerate it.',
                };
              })
            : [],
          marginComments: Array.isArray(data.marginComments) ? data.marginComments : [],
          systemPrompt: data.systemPrompt || '',
        };
      } catch (err) {
        console.error(`[Persistence] Failed to parse room ${roomId}, initializing fresh:`, err);
        // Never silently discard a damaged room: keep the bytes for recovery and let
        // the next save start a clean file.
        try {
          const backupPath = `${sourcePath}.corrupt-${Date.now()}`;
          fs.renameSync(sourcePath, backupPath);
          console.error(`[Persistence] Preserved the unreadable room at ${backupPath}`);
          this.recoveryNotices.set(
            roomId,
            `This room's saved file could not be read. A backup was preserved as ${path.basename(backupPath)}; the room started fresh.`
          );
        } catch (backupErr) {
          // Do not hand back a writable room that would replace the only copy. Saves
          // for this room are refused until the file is recovered or the process restarts.
          this.protectedRooms.add(filePath);
          this.recoveryNotices.set(
            roomId,
            'This room\'s saved file is unreadable and could not be backed up. Saving is paused to protect the only copy; stop the server and recover the file in data/rooms.'
          );
          console.error(
            `[Persistence] Could not preserve the unreadable room; refusing to overwrite ${filePath}:`,
            backupErr
          );
        }
      }
    }

    return {
      id: roomId,
      config: { ...DEFAULT_CONFIG },
      messages: [],
      marginComments: [],
      systemPrompt: '',
    };
  }

  /**
   * Read-only list of saved rooms for the landing page. A file is listed only when its
   * name is the one `loadRoom` would read for the id stored inside it, so a file that
   * was preserved for another room (`*.corrupt-*`, `*.foreign-*`) can never appear as
   * a room that would actually load something else. Unreadable files are skipped, not
   * moved: listing must never change storage.
   */
  public listRooms(): StoredRoomSummary[] {
    let files: string[];
    try {
      files = fs.readdirSync(DATA_DIR);
    } catch {
      return [];
    }

    const found = new Map<string, { summary: StoredRoomSummary; canonical: boolean }>();
    for (const file of files) {
      if (!ROOM_FILE_PATTERN.test(file)) continue;
      if (file.endsWith('.tmp') || /\.corrupt-\d+$/.test(file) || /\.foreign-\d+$/.test(file)) {
        continue;
      }

      let data: any;
      try {
        data = JSON.parse(fs.readFileSync(path.join(DATA_DIR, file), 'utf-8'));
      } catch {
        continue;
      }
      if (!data || typeof data.id !== 'string' || data.id.length === 0) continue;

      const canonical = file === roomFileName(data.id);
      const legacy = file === legacyRoomFileName(data.id);
      if (!canonical && !legacy) continue;

      const previous = found.get(data.id);
      // Both names can exist while a genuine legacy room has not been saved again.
      // loadRoom prefers the current name, so the list must too.
      if (previous?.canonical && !canonical) continue;

      let updatedAt = 0;
      try {
        updatedAt = fs.statSync(path.join(DATA_DIR, file)).mtimeMs;
      } catch {
        updatedAt = 0;
      }

      const messages: MessageNode[] = Array.isArray(data.messages) ? data.messages : [];
      // Prefer the first prompt, but a room can hold only a reply (an interrupted first
      // run, a whisper, an import). Showing "No messages yet" beside a positive count
      // would be wrong, so fall back to the first message with text. Slice before the
      // whitespace pass so a giant message is never rewritten just for a preview.
      const previewMessage =
        messages.find((message) => messageHasText(message) && message.role === 'user') ||
        messages.find(messageHasText);
      const preview = (previewMessage?.content || '')
        .slice(0, 400)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 100);

      found.set(data.id, {
        canonical,
        summary: { id: data.id, updatedAt, messageCount: messages.length, preview },
      });
    }

    return Array.from(found.values())
      .map((entry) => entry.summary)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /**
   * Deletes the saved JSON for one room. Only a file whose stored id proves ownership
   * is removed; preserved backups of unreadable or foreign files stay for recovery and
   * are reported in `kept`. The room's `.tmp` is removed only after a verified file was
   * deleted, because a failed save can leave one behind.
   */
  public deleteRoom(roomId: string): { removed: string[]; kept: string[] } {
    const removed: string[] = [];
    const kept: string[] = [];

    for (const filePath of new Set([this.getFilePath(roomId), this.getLegacyFilePath(roomId)])) {
      if (!fs.existsSync(filePath)) continue;

      let data: any;
      try {
        data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      } catch {
        kept.push(path.basename(filePath));
        continue;
      }
      if (!data || data.id !== roomId) {
        kept.push(path.basename(filePath));
        continue;
      }

      try {
        fs.unlinkSync(filePath);
        removed.push(path.basename(filePath));
        this.protectedRooms.delete(filePath);
      } catch (err) {
        console.error(`[Persistence] Failed to delete room file ${filePath}:`, err);
        kept.push(path.basename(filePath));
      }
    }

    if (removed.length > 0) {
      this.recoveryNotices.delete(roomId);
      // saveRoom only writes the current name's temp file. A legacy name can belong to
      // a different canonical room (a/b and a_b share it), so it is never touched.
      const currentBase = roomFileName(roomId);
      const tmpPath = path.join(DATA_DIR, `${currentBase}.tmp`);
      if (fs.existsSync(tmpPath)) {
        try {
          fs.unlinkSync(tmpPath);
          removed.push(`${currentBase}.tmp`);
        } catch {
          kept.push(`${currentBase}.tmp`);
        }
      }

      // Preserved backups are recovery copies, not the live room. They stay on disk and
      // are reported so the caller knows the delete left something behind.
      let artifacts: string[] = [];
      try {
        artifacts = fs.readdirSync(DATA_DIR);
      } catch {
        artifacts = [];
      }
      for (const base of new Set([roomFileName(roomId), legacyRoomFileName(roomId)])) {
        for (const file of artifacts) {
          if (
            (file.startsWith(`${base}.corrupt-`) || file.startsWith(`${base}.foreign-`)) &&
            !kept.includes(file)
          ) {
            kept.push(file);
          }
        }
      }
    }

    return { removed, kept };
  }

  public saveRoom(
    roomId: string,
    config: RoomConfig,
    messages: MessageNode[],
    marginComments: MarginComment[],
    systemPrompt?: string
  ): boolean {
    const filePath = this.getFilePath(roomId);
    if (this.protectedRooms.has(filePath)) {
      console.error(
        `[Persistence] Refusing to save room ${roomId}: its previous file is still the only copy.`
      );
      return false;
    }
    const data: RoomData = {
      id: roomId,
      config,
      messages,
      marginComments,
      systemPrompt,
    };
    const tmpPath = `${filePath}.tmp`;
    try {
      // A crash must never leave a half-written room: write and fsync the whole file
      // beside the real one, then swap it in. A failed write leaves the old room intact.
      const fd = fs.openSync(tmpPath, 'w');
      try {
        fs.writeFileSync(fd, JSON.stringify(data, null, 2), 'utf-8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmpPath, filePath);
      // Persist the directory entry too where the platform supports it (not Windows).
      try {
        const dirFd = fs.openSync(DATA_DIR, 'r');
        try {
          fs.fsyncSync(dirFd);
        } finally {
          fs.closeSync(dirFd);
        }
      } catch {
        // Directory fsync is unsupported on some platforms; the file itself is synced.
      }
      return true;
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // best-effort cleanup; the old room is still intact
      }
      console.error(`[Persistence] Failed to save room ${roomId}:`, err);
      return false;
    }
  }
}

export const persistence = new Persistence();

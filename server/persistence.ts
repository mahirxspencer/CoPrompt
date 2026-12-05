import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { RoomConfig, MessageNode, MarginComment, RoomData } from '../src/types/room';
import { DEFAULT_CONFIG, resolveModelId } from '../src/lib/constants';

const DATA_DIR = path.resolve(process.cwd(), 'data', 'rooms');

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
    // Canonical room IDs keep their readable filename. Everything else is hashed:
    // replacing unsafe characters used to map distinct rooms onto one file (a/b and
    // a b both became a_b), so one room could overwrite another.
    if (/^[a-z0-9_-]{1,64}$/.test(roomId)) {
      return path.join(DATA_DIR, `${roomId}.json`);
    }
    const digest = crypto.createHash('sha256').update(roomId).digest('hex');
    return path.join(DATA_DIR, `x_${digest}.json`);
  }

  /** Read-only path used by rooms saved before the hashed scheme. */
  private getLegacyFilePath(roomId: string): string {
    const safeId = roomId.replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(DATA_DIR, `${safeId}.json`);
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

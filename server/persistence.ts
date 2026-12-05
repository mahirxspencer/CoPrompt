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
  private getFilePath(roomId: string): string {
    // Sanitize roomId
    const safeId = roomId.replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(DATA_DIR, `${safeId}.json`);
  }

  public loadRoom(roomId: string): RoomData {
    const filePath = this.getFilePath(roomId);
    if (fs.existsSync(filePath)) {
      try {
        const raw = fs.readFileSync(filePath, 'utf-8');
        const data = JSON.parse(raw);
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
          const backupPath = `${filePath}.corrupt-${Date.now()}`;
          fs.renameSync(filePath, backupPath);
          console.error(`[Persistence] Preserved the unreadable room at ${backupPath}`);
        } catch (backupErr) {
          console.error(`[Persistence] Could not preserve the unreadable room:`, backupErr);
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
  ): void {
    const filePath = this.getFilePath(roomId);
    const data: RoomData = {
      id: roomId,
      config,
      messages,
      marginComments,
      systemPrompt,
    };
    const tmpPath = `${filePath}.tmp`;
    try {
      // A crash must never leave a half-written room: write the whole file beside the
      // real one, then swap it in. A failed write leaves the previous room intact.
      fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // best-effort cleanup; the old room is still intact
      }
      console.error(`[Persistence] Failed to save room ${roomId}:`, err);
    }
  }
}

export const persistence = new Persistence();

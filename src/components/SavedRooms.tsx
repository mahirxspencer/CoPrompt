'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { RotateCw, Trash2 } from 'lucide-react';
import { serverHttpBase } from '@/lib/serverUrl';
import { roomPath } from '@/lib/roomPath';
import type { SavedRoom } from '@/types/room';

function formatWhen(timestamp: number): string {
  if (!timestamp) return '';
  const diff = Date.now() - timestamp;
  if (diff < 60_000) return 'just now';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)}d ago`;
  return new Date(timestamp).toLocaleDateString();
}

/**
 * The saved rooms on this machine: reopen any of them, or delete one after an inline
 * confirmation. The server refuses to delete a room someone is still inside, so the
 * trash button is disabled while the room reports live participants.
 */
export function SavedRooms() {
  const router = useRouter();
  const [savedRooms, setSavedRooms] = useState<SavedRoom[]>([]);
  const [roomsLoading, setRoomsLoading] = useState(true);
  const [roomsError, setRoomsError] = useState<string | null>(null);
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteInfo, setDeleteInfo] = useState<string | null>(null);

  const loadRooms = useCallback(async () => {
    setRoomsLoading(true);
    setRoomsError(null);
    try {
      const res = await fetch(`${serverHttpBase()}/rooms`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`Room list request failed (${res.status})`);
      const data = await res.json();
      if (!Array.isArray(data?.rooms)) throw new Error('Room list response was malformed');
      setSavedRooms(data.rooms);
    } catch {
      setRoomsError('Could not load saved rooms. Is the room server running on port 3001?');
    } finally {
      setRoomsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadRooms();
  }, [loadRooms]);

  const handleDeleteRoom = async (roomId: string) => {
    setDeletingId(roomId);
    setDeleteError(null);
    setDeleteInfo(null);
    try {
      const res = await fetch(`${serverHttpBase()}/rooms/${encodeURIComponent(roomId)}`, {
        method: 'DELETE',
      });
      const data = await res.json().catch(() => null);
      if (res.status === 404) {
        // Another tab or `npm run clean` already removed it. Drop the stale row.
        setSavedRooms((rooms) => rooms.filter((room) => room.id !== roomId));
        setConfirmingDeleteId(null);
        setDeleteInfo('That room was already gone. The list is up to date.');
        return;
      }
      if (!res.ok) {
        throw new Error(data?.error || `Delete failed (${res.status})`);
      }
      setSavedRooms((rooms) => rooms.filter((room) => room.id !== roomId));
      setConfirmingDeleteId(null);
      if (Array.isArray(data?.kept) && data.kept.length > 0) {
        setDeleteInfo('A preserved recovery backup was kept in the data folder.');
      }
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : 'Could not delete that room.');
    } finally {
      setDeletingId(null);
    }
  };

  const roomPendingDelete = savedRooms.find((room) => room.id === confirmingDeleteId) ?? null;

  return (
    <div className="space-y-2 border-t border-dark-700/80 pt-3">
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-semibold text-gray-400 uppercase tracking-wider">
          Saved Rooms
        </span>
        <button
          type="button"
          onClick={() => void loadRooms()}
          disabled={roomsLoading}
          title="Refresh saved rooms"
          aria-label="Refresh saved rooms"
          className="rounded-md p-1 text-gray-500 transition hover:bg-dark-750 hover:text-gray-300 disabled:opacity-40"
        >
          <RotateCw className={`h-3 w-3 ${roomsLoading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {roomsError && (
        <div className="flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2">
          <p className="flex-1 text-[11px] leading-relaxed text-amber-200">{roomsError}</p>
          <button
            type="button"
            onClick={() => void loadRooms()}
            className="shrink-0 rounded-md border border-amber-500/30 px-2 py-0.5 text-[10px] font-medium text-amber-200 hover:bg-amber-500/10"
          >
            Retry
          </button>
        </div>
      )}

      {!roomsError && roomsLoading && savedRooms.length === 0 && (
        <p className="py-1 text-xs text-gray-500">Loading saved rooms…</p>
      )}

      {!roomsError && !roomsLoading && savedRooms.length === 0 && (
        <p className="py-1 text-xs text-gray-500">
          No saved rooms yet. Create a room and it will appear here.
        </p>
      )}

      {savedRooms.length > 0 && (
        <div className="max-h-56 space-y-1.5 overflow-y-auto pr-1">
          {savedRooms.map((room) => (
            <div
              key={room.id}
              className="flex items-center gap-1 rounded-xl border border-dark-700/70 bg-dark-800/60 transition hover:border-indigo-500/40"
            >
              <button
                type="button"
                onClick={() => router.push(roomPath(room.id))}
                title={`Open room ${room.id}`}
                className="min-w-0 flex-1 px-3 py-2 text-left"
              >
                <div className="flex items-baseline gap-2">
                  <span className="truncate font-mono text-xs font-medium text-indigo-300">
                    #{room.id}
                  </span>
                  {room.activeParticipants > 0 && (
                    <span className="flex shrink-0 items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-emerald-300">
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                      {room.activeParticipants} here
                    </span>
                  )}
                  <span className="ml-auto shrink-0 text-[10px] text-gray-500">
                    {formatWhen(room.updatedAt)}
                  </span>
                </div>
                <div className="mt-0.5 flex items-baseline gap-2">
                  <span className="truncate text-[11px] text-gray-400">
                    {room.preview || 'Empty room'}
                  </span>
                  <span className="ml-auto shrink-0 text-[10px] text-gray-500">
                    {room.messageCount} {room.messageCount === 1 ? 'message' : 'messages'}
                  </span>
                </div>
              </button>
              <button
                type="button"
                onClick={() => {
                  setConfirmingDeleteId(room.id);
                  setDeleteError(null);
                  setDeleteInfo(null);
                }}
                disabled={room.activeParticipants > 0 || deletingId !== null}
                title={
                  room.activeParticipants > 0
                    ? 'Someone is in this room; deletion is blocked until they leave.'
                    : `Delete room ${room.id}`
                }
                aria-label={`Delete room ${room.id}`}
                className="mr-1 shrink-0 rounded-lg p-1.5 text-gray-500 transition hover:bg-red-500/10 hover:text-red-400 disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-gray-500"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}

      {roomPendingDelete && (
        <div
          role="group"
          aria-label={`Confirm deleting room ${roomPendingDelete.id}`}
          className="space-y-2 rounded-xl border border-red-500/30 bg-red-500/5 p-3"
        >
          <p className="text-[11px] leading-relaxed text-red-200">
            Delete <span className="font-mono">#{roomPendingDelete.id}</span>? Its messages and
            shared prompt are removed from this machine. This cannot be undone.
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => void handleDeleteRoom(roomPendingDelete.id)}
              disabled={deletingId === roomPendingDelete.id}
              className="rounded-lg bg-red-600 px-3 py-1.5 text-[11px] font-semibold text-white transition hover:bg-red-500 disabled:opacity-50"
            >
              {deletingId === roomPendingDelete.id ? 'Deleting…' : 'Delete room'}
            </button>
            <button
              type="button"
              onClick={() => setConfirmingDeleteId(null)}
              disabled={deletingId !== null}
              className="rounded-lg border border-dark-600 bg-dark-800 px-3 py-1.5 text-[11px] font-medium text-gray-300 transition hover:bg-dark-750 disabled:opacity-50"
            >
              Cancel
            </button>
          </div>
          {deleteError && (
            <p role="alert" className="text-[11px] leading-relaxed text-red-300">
              {deleteError}
            </p>
          )}
        </div>
      )}

      {deleteInfo && !roomPendingDelete && (
        <p role="status" className="text-[11px] leading-relaxed text-amber-300">
          {deleteInfo}
        </p>
      )}
    </div>
  );
}

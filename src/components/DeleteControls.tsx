'use client';

import React from 'react';
import { Scissors, Trash2 } from 'lucide-react';
import { DeleteMode } from '@/types/room';
import { buildDeleteCopy, DeleteTargetKind } from '@/lib/deleteCopy';

interface DeleteControlsProps {
  kind: DeleteTargetKind;
  /** The node plus every descendant the delete would remove. */
  subtreeSize: number;
  /** Parent of the node; null means the node is a conversation root. */
  parentId: string | null;
  onDelete: (mode?: DeleteMode) => void;
  /** Icons only, for the narrower compare cards. */
  compact?: boolean;
  /** Extra sentence in the delete confirm, e.g. about a compare sibling. */
  note?: string;
  /** What children attach to for "Only": "message" (default) or "prompt". */
  parentNoun?: string;
}

/**
 * The only place a message is deleted from the UI. Confirmation wording comes from the
 * same builder the tests exercise, so the message and compare surfaces cannot drift.
 */
export function DeleteControls({
  kind,
  subtreeSize,
  parentId,
  onDelete,
  compact = false,
  note,
  parentNoun,
}: DeleteControlsProps) {
  const copy = buildDeleteCopy({ kind, subtreeSize, parentId, note, parentNoun });
  const buttonBase =
    'flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-gray-400 transition';

  return (
    <>
      {copy.removedAfter > 0 && (
        <button
          type="button"
          onClick={() => {
            if (confirm(copy.removeOnlyConfirm)) onDelete('node');
          }}
          className={`${buttonBase} hover:bg-dark-750 hover:text-amber-300`}
          title={copy.onlyTitle}
          aria-label={compact ? `Remove only this ${kind}` : undefined}
        >
          <Scissors className="h-3 w-3" />
          {!compact && <span className="hidden sm:inline">Only</span>}
        </button>
      )}

      <button
        type="button"
        onClick={() => {
          if (confirm(copy.deleteConfirm)) onDelete();
        }}
        className={`${buttonBase} hover:bg-dark-750 hover:text-red-300`}
        title={copy.deleteTitle}
        aria-label={compact ? `Delete this ${kind}` : undefined}
      >
        <Trash2 className="h-3 w-3" />
        {!compact && <span className="hidden sm:inline">Delete</span>}
      </button>
    </>
  );
}

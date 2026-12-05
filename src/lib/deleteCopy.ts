export type DeleteTargetKind = 'turn' | 'reply' | 'whisper' | 'response';

export interface DeleteCopyInput {
  kind: DeleteTargetKind;
  /** The node plus every descendant the delete would remove. */
  subtreeSize: number;
  /** Parent of the node; null means the node is a conversation root. */
  parentId: string | null;
  /** Extra sentence in the delete confirm, e.g. what happens to a compare sibling. */
  note?: string;
  /** What children re-attach to for "Only" (default "message"). */
  parentNoun?: string;
}

export interface DeleteCopy {
  removedAfter: number;
  deleteConfirm: string;
  removeOnlyConfirm: string;
  deleteTitle: string;
  onlyTitle: string;
}

/**
 * One owner for delete/Only wording, used by both message surfaces. The two copies had
 * already drifted, which is exactly the kind of thing a shared builder prevents.
 */
export function buildDeleteCopy({
  kind,
  subtreeSize,
  parentId,
  note,
  parentNoun = 'message',
}: DeleteCopyInput): DeleteCopy {
  const removedAfter = Math.max(0, subtreeSize - 1);
  const below = `${removedAfter} message${removedAfter === 1 ? '' : 's'}`;
  const noteSentence = note ? `${note} ` : '';

  const deleteConfirm =
    removedAfter > 0
      ? `Delete this ${kind} and the ${below} after it? ${noteSentence}This cannot be undone.`
      : `Delete this ${kind}? ${noteSentence}This cannot be undone.`;

  // Spliced children land on the parent; a root has none, so they become the new start.
  const spliceTarget = parentId
    ? `${removedAfter === 1 ? 'attaches' : 'attach'} to the ${parentNoun} above it`
    : `${removedAfter === 1 ? 'becomes' : 'become'} the start of this conversation`;
  const removeOnlyConfirm = `Remove only this ${kind}? The ${below} ${
    removedAfter === 1 ? 'stays' : 'stay'
  } and ${spliceTarget}. Comments on this ${kind} are deleted.`;

  const deleteTitle =
    kind === 'whisper'
      ? 'Delete this whisper'
      : `Delete this ${kind} and everything after it in this branch`;
  const onlyTitle = `Remove only this ${kind} and keep the ${below} below it`;

  return { removedAfter, deleteConfirm, removeOnlyConfirm, deleteTitle, onlyTitle };
}

import crypto from 'crypto';
import path from 'path';
import { PROMPT_DOC_PREFIX } from '../src/lib/constants';

/** Prefix shared by every room's Yjs document name. */
export { PROMPT_DOC_PREFIX };

/** Prefix of a filename whose underlying name was hashed. */
export const HASHED_PREFIX = 'x_';

const CANONICAL_ROOM_ID = /^[a-z0-9_-]{1,64}$/;
const CANONICAL_DOC_NAME = /^[a-z0-9_-]{1,128}$/;
const DOC_ARTIFACT_SUFFIX = '(?:\\.tmp|\\.corrupt-\\d+|\\.replaced-\\d+)?';
const DOC_FILE_PARTS = new RegExp(`^(.*\\.bin)${DOC_ARTIFACT_SUFFIX}$`);

/** Room files, including the temp and preserved backups that sit beside them. */
export const ROOM_FILE_PATTERN = /\.json(?:\.tmp|\.corrupt-\d+|\.foreign-\d+)?$/;

/** Yjs files, including the temp and preserved backups that sit beside them. */
export const DOC_FILE_PATTERN = new RegExp(`\\.bin${DOC_ARTIFACT_SUFFIX}$`);

/** `data/` beside the process, which is also what the test fixtures change. */
export function dataPath(...segments: string[]): string {
  return path.resolve(process.cwd(), 'data', ...segments);
}

function hashedName(name: string, extension: 'json' | 'bin'): string {
  return `x_${crypto.createHash('sha256').update(name).digest('hex')}.${extension}`;
}

/**
 * Canonical room IDs keep a readable filename. Every other ID is hashed: replacing
 * unsafe characters used to map distinct rooms onto one file (a/b and a b both became
 * a_b), so one room could overwrite another.
 */
export function roomFileName(roomId: string): string {
  return CANONICAL_ROOM_ID.test(roomId) ? `${roomId}.json` : hashedName(roomId, 'json');
}

/** Read-only name used by rooms saved before the hashed scheme. */
export function legacyRoomFileName(roomId: string): string {
  return `${roomId.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`;
}

/**
 * True when a file is this room's saved JSON under its current or legacy name,
 * including the temp and preserved backups that sit beside either one.
 */
export function isRoomFileFor(fileName: string, roomId: string): boolean {
  return [roomFileName(roomId), legacyRoomFileName(roomId)].some(
    (base) =>
      fileName === base || (fileName.startsWith(`${base}.`) && ROOM_FILE_PATTERN.test(fileName))
  );
}

/** Yjs document name for a room's shared prompt. */
export function promptDocName(roomId: string): string {
  return `${PROMPT_DOC_PREFIX}${roomId}`;
}

/** The room a document name belongs to, when it is a shared prompt document. */
export function promptRoomId(docName: string): string | null {
  return docName.startsWith(PROMPT_DOC_PREFIX)
    ? docName.slice(PROMPT_DOC_PREFIX.length)
    : null;
}

/**
 * Canonical document names keep a readable filename. Everything else is hashed, so two
 * distinct room IDs cannot share one shared-prompt document.
 */
export function docFileName(docName: string): string {
  return CANONICAL_DOC_NAME.test(docName) ? `${docName}.bin` : hashedName(docName, 'bin');
}

/** Read-only name used by documents saved before the hashed scheme. */
export function legacyDocFileName(docName: string): string {
  return `${docName.replace(/[^a-zA-Z0-9_-]/g, '_')}.bin`;
}

/** The `.bin` filename without its temp or preserved suffix. */
export function docFileBase(fileName: string): string | null {
  const match = DOC_FILE_PARTS.exec(fileName);
  return match ? match[1] : null;
}

/**
 * The room named by a Yjs file on disk, when that file is a shared-prompt document
 * (including a temp or preserved backup of one).
 */
export function roomIdFromDocFile(fileName: string): string | null {
  if (!fileName.startsWith(PROMPT_DOC_PREFIX)) return null;
  const base = docFileBase(fileName);
  return base ? base.slice(PROMPT_DOC_PREFIX.length, -'.bin'.length) : null;
}

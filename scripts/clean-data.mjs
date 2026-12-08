#!/usr/bin/env node
/**
 * Removes CoPrompt room artifacts from `data/`.
 *
 *   npm run clean        # only test/tmp rooms (test-*, tmp-*)
 *   npm run clean:all    # every room and yjs doc (requires --force)
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const args = process.argv.slice(2);
const removeAll = args.includes('--all');
const force = args.includes('--force');

const ROOMS_DIR = path.join(process.cwd(), 'data', 'rooms');
const YDOCS_DIR = path.join(process.cwd(), 'data', 'ydocs');
const TEST_PREFIX = /^(test-|tmp-)/;
const CANONICAL_DOC_NAME = /^[a-z0-9_-]{1,128}$/;
const ROOM_ARTIFACT = /\.json(?:\.tmp|\.corrupt-\d+|\.foreign-\d+)?$/;
const HASHED_ROOM = /^x_[0-9a-f]{64}\.json/;

if (removeAll && !force) {
  console.error('Refusing to delete every room without --force.');
  console.error('Run: npm run clean:all');
  process.exit(1);
}

function listFiles(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * The room id a saved file says it belongs to, or null when the file cannot be read.
 * A hashed filename (`x_<sha256>.json`) does not name its room, so the stored id is
 * the only way to tell a test room from a real one.
 */
function storedRoomId(file) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(ROOMS_DIR, file), 'utf-8'));
    return typeof data.id === 'string' ? data.id : null;
  } catch {
    return null;
  }
}

const removedRooms = [];
const removedRoomIds = new Set();
const unreadableHashedRooms = [];

for (const file of listFiles(ROOMS_DIR)) {
  if (!ROOM_ARTIFACT.test(file)) continue;
  const id = storedRoomId(file);
  const hashed = HASHED_ROOM.test(file);
  // Prefer the id inside the file: a preserved copy can sit under any name, and a
  // filename-only match would delete another room's only copy.
  const isTest = removeAll
    ? true
    : id !== null
      ? TEST_PREFIX.test(id)
      : !hashed && TEST_PREFIX.test(file);
  if (!isTest) {
    if (hashed && id === null) unreadableHashedRooms.push(file);
    continue;
  }
  fs.unlinkSync(path.join(ROOMS_DIR, file));
  removedRooms.push(file);
  // A corrupt canonical file still has a usable name; a hashed one needs its stored id.
  removedRoomIds.add(id ?? file.replace(ROOM_ARTIFACT, ''));
}

const removedDocs = new Set();

/** YjsPersistence's file for a room, plus any temp or corrupt backup beside it. */
function yjsArtifactsFor(roomId) {
  const docName = `coprompt-room-${roomId}`;
  const base = CANONICAL_DOC_NAME.test(docName)
    ? `${docName}.bin`
    : `x_${crypto.createHash('sha256').update(docName).digest('hex')}.bin`;
  return listFiles(YDOCS_DIR).filter(
    (file) => file === base || file === `${base}.tmp` || file.startsWith(`${base}.corrupt-`)
  );
}

for (const roomId of removedRoomIds) {
  for (const file of yjsArtifactsFor(roomId)) {
    if (removedDocs.has(file)) continue;
    fs.unlinkSync(path.join(YDOCS_DIR, file));
    removedDocs.add(file);
  }
}

const isYjsArtifact = (file) =>
  file.endsWith('.bin') || file.endsWith('.bin.tmp') || file.includes('.bin.corrupt-');

for (const file of listFiles(YDOCS_DIR)) {
  if (!isYjsArtifact(file) || removedDocs.has(file)) continue;
  if (removeAll) {
    fs.unlinkSync(path.join(YDOCS_DIR, file));
    removedDocs.add(file);
    continue;
  }
  // A hashed doc name says nothing about which room it belongs to; only docs whose
  // room JSON was removed above (or whose canonical name is a test room) are safe.
  if (file.startsWith('x_')) continue;
  const roomName = file
    .replace(/^coprompt-room-/, '')
    .replace(/\.bin(?:\.tmp|\.corrupt-\d+)?$/, '');
  if (!TEST_PREFIX.test(roomName)) continue;
  fs.unlinkSync(path.join(YDOCS_DIR, file));
  removedDocs.add(file);
}

const remaining = listFiles(ROOMS_DIR).filter((f) => f.endsWith('.json')).length;

console.log(
  `Removed ${removedRooms.length} room file(s) and ${removedDocs.size} yjs doc(s). ` +
    `${remaining} room file(s) remain in data/rooms.`
);
if (unreadableHashedRooms.length > 0) {
  console.log(
    `Kept ${unreadableHashedRooms.length} hashed room file(s) whose stored id could not be read; ` +
      'run "npm run clean:all" to delete them.'
  );
}
if (removedRooms.length > 0 && !removeAll) {
  console.log('Kept non-test rooms. Use "npm run clean:all" to delete everything.');
}

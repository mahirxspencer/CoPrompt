#!/usr/bin/env node
/**
 * Removes CoPrompt room artifacts from `data/`.
 *
 *   npm run clean        # only test/tmp rooms (test-*, tmp-*)
 *   npm run clean:all    # every room and yjs doc (requires --force)
 */
import fs from 'fs';
import path from 'path';

const args = process.argv.slice(2);
const removeAll = args.includes('--all');
const force = args.includes('--force');

const ROOMS_DIR = path.join(process.cwd(), 'data', 'rooms');
const YDOCS_DIR = path.join(process.cwd(), 'data', 'ydocs');
const TEST_PREFIX = /^(test-|tmp-)/;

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

const removedRooms = [];
const removedDocs = [];

// Room artifacts include the room JSON, an in-flight temp file, and corruption backups.
const isRoomArtifact = (file) =>
  file.endsWith('.json') ||
  file.endsWith('.json.tmp') ||
  file.includes('.json.corrupt-') ||
  file.includes('.json.foreign-');

for (const file of listFiles(ROOMS_DIR)) {
  if (!isRoomArtifact(file)) continue;
  if (!removeAll && !TEST_PREFIX.test(file)) continue;
  fs.unlinkSync(path.join(ROOMS_DIR, file));
  removedRooms.push(file);
}

const isYjsArtifact = (file) =>
  file.endsWith('.bin') || file.endsWith('.bin.tmp') || file.includes('.bin.corrupt-');

for (const file of listFiles(YDOCS_DIR)) {
  if (!isYjsArtifact(file)) continue;
  const roomName = file
    .replace(/^coprompt-room-/, '')
    .replace(/\.bin(?:\.tmp|\.corrupt-\d+)?$/, '');
  if (!removeAll && !TEST_PREFIX.test(roomName)) continue;
  fs.unlinkSync(path.join(YDOCS_DIR, file));
  removedDocs.push(file);
}

const remaining = listFiles(ROOMS_DIR).filter((f) => f.endsWith('.json')).length;

console.log(
  `Removed ${removedRooms.length} room file(s) and ${removedDocs.length} yjs doc(s). ` +
    `${remaining} room file(s) remain in data/rooms.`
);
if (removedRooms.length > 0 && !removeAll) {
  console.log('Kept non-test rooms. Use "npm run clean:all" to delete everything.');
}

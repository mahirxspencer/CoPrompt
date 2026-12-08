/**
 * Removes CoPrompt room artifacts from `data/`.
 *
 *   npm run clean        # only test/tmp rooms (test-*, tmp-*)
 *   npm run clean:all    # every room and yjs doc (requires --force)
 *
 * A room is only deleted when the id stored inside its JSON proves it is a test room.
 * Damaged backups whose owner cannot be read are kept and reported for `clean:all`.
 */
import fs from 'fs';
import path from 'path';
import {
  DOC_FILE_PATTERN,
  HASHED_PREFIX,
  ROOM_FILE_PATTERN,
  dataPath,
  docFileName,
  isRoomFileFor,
  promptDocName,
  roomIdFromDocFile,
} from '../server/storagePaths';

const args = process.argv.slice(2);
const removeAll = args.includes('--all');
const force = args.includes('--force');

const ROOMS_DIR = dataPath('rooms');
const YDOCS_DIR = dataPath('ydocs');
const TEST_PREFIX = /^(test-|tmp-)/;

if (removeAll && !force) {
  console.error('Refusing to delete every room without --force.');
  console.error('Run: npm run clean:all');
  process.exit(1);
}

function listFiles(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/** The room id a saved file says it belongs to, or null when the file cannot be read. */
function storedRoomId(file: string): string | null {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(ROOMS_DIR, file), 'utf-8'));
    return typeof data.id === 'string' ? data.id : null;
  } catch {
    return null;
  }
}

const removedRooms: string[] = [];
const removedRoomIds = new Set<string>();
const unreadableRooms: string[] = [];

for (const file of listFiles(ROOMS_DIR)) {
  if (!ROOM_FILE_PATTERN.test(file)) continue;
  const id = storedRoomId(file);
  // Never decide from the filename alone: a preserved copy of another room's file can
  // sit under a test-looking name, and an unreadable file proves nothing at all.
  if (!removeAll && (id === null || !TEST_PREFIX.test(id))) {
    if (id === null) unreadableRooms.push(file);
    continue;
  }
  fs.unlinkSync(path.join(ROOMS_DIR, file));
  removedRooms.push(file);
  if (id !== null) removedRoomIds.add(id);
}

const removedDocs = new Set<string>();

/** Every YjsPersistence file for a room, plus its temp and preserved backups. */
function yjsArtifactsFor(roomId: string): string[] {
  const base = docFileName(promptDocName(roomId));
  return listFiles(YDOCS_DIR).filter(
    (file) => file === base || (file.startsWith(`${base}.`) && DOC_FILE_PATTERN.test(file))
  );
}

for (const roomId of removedRoomIds) {
  for (const file of yjsArtifactsFor(roomId)) {
    if (removedDocs.has(file)) continue;
    fs.unlinkSync(path.join(YDOCS_DIR, file));
    removedDocs.add(file);
  }
}

/** True when the room still has a room file, even one whose id could not be read. */
const roomFileExists = (roomId: string) =>
  listFiles(ROOMS_DIR).some((file) => isRoomFileFor(file, roomId));

/**
 * Unreadable hashed room files whose owner no readable sibling names. A canonical
 * legacy Yjs doc could be the sanitized document of such an unsafe room.
 */
const unknownHashedRooms = unreadableRooms.filter((file) => {
  if (!file.startsWith(HASHED_PREFIX)) return false;
  const base = `${file.split('.json')[0]}.json`;
  const known = listFiles(ROOMS_DIR).some((other) => {
    if (other === file) return false;
    if (other !== base && !(other.startsWith(`${base}.`) && ROOM_FILE_PATTERN.test(other))) {
      return false;
    }
    const id = storedRoomId(other);
    return id !== null && !TEST_PREFIX.test(id);
  });
  return !known;
});

const keptLegacyDocs: string[] = [];

for (const file of listFiles(YDOCS_DIR)) {
  if (!DOC_FILE_PATTERN.test(file) || removedDocs.has(file)) continue;
  if (removeAll) {
    fs.unlinkSync(path.join(YDOCS_DIR, file));
    removedDocs.add(file);
    continue;
  }
  // A hashed doc name says nothing about which room it belongs to; only docs whose
  // room JSON was removed above are safe to attribute.
  const roomName = roomIdFromDocFile(file);
  if (roomName === null || !TEST_PREFIX.test(roomName)) continue;
  // Its room file was kept (for example because it is unreadable), so keep the
  // document that may be the only readable copy of that room's prompt.
  if (roomFileExists(roomName)) continue;
  // A canonical test doc can be the legacy sanitized name of an unsafe room whose
  // hashed room JSON cannot be read. Only an underscore can hide an unsafe original:
  // a name without one is already canonical, and its possible files were checked above.
  if (unknownHashedRooms.length > 0 && roomName.includes('_')) {
    keptLegacyDocs.push(file);
    continue;
  }
  fs.unlinkSync(path.join(YDOCS_DIR, file));
  removedDocs.add(file);
}

const remaining = listFiles(ROOMS_DIR).filter((file) => ROOM_FILE_PATTERN.test(file)).length;
const unattributedDocs = listFiles(YDOCS_DIR).filter(
  (file) =>
    file.startsWith(HASHED_PREFIX) && DOC_FILE_PATTERN.test(file) && !removedDocs.has(file)
).length;

console.log(
  `Removed ${removedRooms.length} room file(s) and ${removedDocs.size} yjs doc(s). ` +
    `${remaining} room file(s) remain in data/rooms.`
);
if (unreadableRooms.length > 0) {
  console.log(
    `Kept ${unreadableRooms.length} room file(s) whose stored id could not be read; ` +
      'run "npm run clean:all" to delete them.'
  );
}
if (unattributedDocs > 0) {
  console.log(
    `Kept ${unattributedDocs} hashed yjs doc(s) that cannot be attributed to a test room; ` +
      'run "npm run clean:all" to delete them.'
  );
}
if (keptLegacyDocs.length > 0) {
  console.log(
    `Kept ${keptLegacyDocs.length} yjs doc(s) whose room file could not be read; ` +
      'run "npm run clean:all" to delete them.'
  );
}
if (removedRooms.length > 0 && !removeAll) {
  console.log('Kept non-test rooms. Use "npm run clean:all" to delete everything.');
}

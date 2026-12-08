/**
 * Inspects and restores CoPrompt Yjs documents in `data/ydocs`.
 *
 * The server never reads a legacy sanitized filename because it cannot prove which
 * room the file belongs to. This tool is the deliberate, human-driven exception:
 *
 *   npm run recover:yjs -- --list
 *   npm run recover:yjs -- --inspect <file>
 *   npm run recover:yjs -- --room <roomId> --doc <file> [--replace]
 */
import fs from 'fs';
import path from 'path';
import * as Y from 'yjs';
import {
  HASHED_PREFIX,
  dataPath,
  docFileName,
  promptDocName,
  roomFileName,
  roomIdFromDocFile,
} from '../server/storagePaths';

const YDOCS_DIR = dataPath('ydocs');
const ROOMS_DIR = dataPath('rooms');

class CliError extends Error {}
class UsageError extends CliError {}

const USAGE = [
  'Usage:',
  '  npm run recover:yjs -- --list',
  '    Show every file in data/ydocs and the room its filename names, if any.',
  '',
  '  npm run recover:yjs -- --inspect <file>',
  '    Decode one document and preview its system prompt and composer text.',
  '',
  '  npm run recover:yjs -- --room <roomId> --doc <file> [--replace]',
  '    Copy a document to the file this room loads. Refuses an existing document',
  '    unless --replace is given, which keeps the old one as a .replaced-<time> backup.',
  '    Stop the server first: a live room can save its in-memory copy over the file.',
].join('\n');

function listFiles(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function preview(text: string): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (!singleLine) return '(empty)';
  return singleLine.length > 160 ? `${singleLine.slice(0, 157)}...` : singleLine;
}

function describeFile(fileName: string): string {
  const roomId = roomIdFromDocFile(fileName);
  if (roomId === null) {
    return fileOrArtifact(fileName).startsWith(HASHED_PREFIX)
      ? 'hashed name (owner unknown)'
      : 'not a room prompt document';
  }
  const hasRoomFile = fs.existsSync(path.join(ROOMS_DIR, roomFileName(roomId)));
  return `room "${roomId}" (${hasRoomFile ? 'room file present' : 'no saved room file'})`;
}

/** The document's base filename without its temp/preserved suffix. */
function fileOrArtifact(fileName: string): string {
  const match = /^(.*?\.bin)(?:\.tmp|\.corrupt-\d+|\.replaced-\d+)?$/.exec(fileName);
  return match ? match[1] : fileName;
}

function artifactLabel(fileName: string): string | null {
  if (/\.corrupt-\d+$/.test(fileName)) return 'preserved backup';
  if (/\.replaced-\d+$/.test(fileName)) return 'replaced by recovery';
  if (/\.tmp$/.test(fileName)) return 'temp write';
  return null;
}

function resolveDocFile(name: string): string {
  if (!name) throw new UsageError('Pass a document filename.');
  if (path.basename(name) !== name) {
    throw new UsageError('Pass a filename inside data/ydocs, not a path.');
  }
  const full = path.join(YDOCS_DIR, name);
  if (!fs.existsSync(full)) throw new CliError(`No such file in data/ydocs: ${name}`);
  return full;
}

/** Applies bytes only after Yjs proves they are a complete update. */
function decodeDoc(bytes: Uint8Array, name: string): Y.Doc {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, bytes);
  } catch (err) {
    doc.destroy();
    const detail = err instanceof Error ? err.message : String(err);
    throw new CliError(`"${name}" is not a readable Yjs document (${detail}).`);
  }
  return doc;
}

function readDoc(file: string, name: string): Y.Doc {
  return decodeDoc(new Uint8Array(fs.readFileSync(file)), name);
}

function syncDir(dir: string): void {
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Directory fsync is unsupported on some platforms.
  }
}

function listDocs(): void {
  const files = listFiles(YDOCS_DIR).sort();
  if (files.length === 0) {
    console.log('data/ydocs is empty.');
    return;
  }
  console.log('data/ydocs:');
  for (const file of files) {
    const stat = fs.statSync(path.join(YDOCS_DIR, file));
    const label = artifactLabel(file);
    console.log(
      `  ${file}  ${stat.size} B  ${stat.mtime.toISOString()}  ${describeFile(file)}` +
        (label ? `  [${label}]` : '')
    );
  }
  console.log('\nPreview one with: npm run recover:yjs -- --inspect <file>');
  console.log('Restore one with: npm run recover:yjs -- --room <roomId> --doc <file>');
}

function inspectDocs(name: string): void {
  const doc = readDoc(resolveDocFile(name), name);
  const systemPrompt = doc.getText('systemPrompt').toString();
  const composer = doc.getText('composer').toString();
  console.log(`File: ${name}`);
  console.log(`Kind: ${describeFile(name)}`);
  console.log(`systemPrompt (${systemPrompt.length} chars): ${preview(systemPrompt)}`);
  console.log(`composer (${composer.length} chars): ${preview(composer)}`);
  doc.destroy();
}

function restoreDoc(roomId: string, name: string, replace: boolean): void {
  const source = resolveDocFile(name);
  const sourceBytes = fs.readFileSync(source);
  const doc = decodeDoc(new Uint8Array(sourceBytes), name);
  const systemPrompt = doc.getText('systemPrompt').toString();
  const composer = doc.getText('composer').toString();
  doc.destroy();

  const targetName = docFileName(promptDocName(roomId));
  const target = path.join(YDOCS_DIR, targetName);
  if (path.resolve(source) === path.resolve(target)) {
    console.log(`${name} is already room "${roomId}"'s document; nothing to restore.`);
    return;
  }
  if (fs.existsSync(target) && !replace) {
    throw new CliError(
      `Room "${roomId}" already has a document (${targetName}). ` +
        'Re-run with --replace to keep it as a backup and restore this one.'
    );
  }

  // Write the replacement completely before moving the current document aside, so a
  // failed copy leaves the room's file untouched.
  const tmp = path.join(YDOCS_DIR, `${targetName}.tmp`);
  let backupName: string | null = null;
  let previousAtBackup = false;
  try {
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeFileSync(fd, sourceBytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (fs.existsSync(target)) {
      backupName = `${targetName}.replaced-${Date.now()}`;
      fs.renameSync(target, path.join(YDOCS_DIR, backupName));
    }
    try {
      fs.renameSync(tmp, target);
    } catch (err) {
      if (backupName) {
        try {
          fs.renameSync(path.join(YDOCS_DIR, backupName), target);
          backupName = null;
        } catch {
          previousAtBackup = true;
        }
      }
      throw err;
    }
    syncDir(YDOCS_DIR);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // best-effort cleanup; the room's previous document is still intact
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new CliError(
      `Could not write ${targetName}: ${detail}.` +
        (previousAtBackup && backupName
          ? ` The previous document was kept as ${backupName}.`
          : '')
    );
  }

  console.log(`Restored ${name} as ${targetName} for room "${roomId}".`);
  if (backupName) console.log(`The previous document was kept as ${backupName}.`);
  console.log(
    `Content: systemPrompt ${systemPrompt.length} chars, composer ${composer.length} chars.`
  );
  if (!systemPrompt && !composer) {
    console.log('Note: this document is empty, so the room will still look blank.');
  }
  console.log('Restart the server and reload the room to load the restored document.');
}

function main(): void {
  const args = process.argv.slice(2);
  let mode: 'list' | 'inspect' | null = null;
  let inspectName: string | undefined;
  let roomId: string | undefined;
  let docName: string | undefined;
  let replace = false;

  const takeValue = (flag: string, index: number): string => {
    const value = args[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new UsageError(`${flag} needs a value.`);
    }
    return value;
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    switch (arg) {
      case '--list':
        if (mode) throw new UsageError('Choose one action.');
        mode = 'list';
        break;
      case '--inspect':
        if (mode) throw new UsageError('Choose one action.');
        mode = 'inspect';
        inspectName = takeValue('--inspect', i);
        i++;
        break;
      case '--room':
        roomId = takeValue('--room', i);
        i++;
        break;
      case '--doc':
        docName = takeValue('--doc', i);
        i++;
        break;
      case '--replace':
        replace = true;
        break;
      case '--help':
      case '-h':
        console.log(USAGE);
        return;
      default:
        throw new UsageError(`Unknown option: ${arg}`);
    }
  }

  if (mode === 'inspect') {
    if (roomId !== undefined || docName !== undefined || replace) {
      throw new UsageError('Choose one action.');
    }
    if (!inspectName) throw new UsageError('Pass a file after --inspect.');
    inspectDocs(inspectName);
    return;
  }

  if (mode === 'list' && (roomId !== undefined || docName !== undefined || replace)) {
    throw new UsageError('Choose one action.');
  }

  if (roomId !== undefined || docName !== undefined) {
    if (!roomId) throw new UsageError('Pass a non-empty room id after --room.');
    if (!docName) throw new UsageError('Pass a file after --doc.');
    restoreDoc(roomId, docName, replace);
    return;
  }

  if (replace) throw new UsageError('--replace only applies with --room and --doc.');
  listDocs();
}

try {
  main();
} catch (err) {
  if (err instanceof UsageError) {
    console.error(`❌ ${err.message}`);
    console.error('');
    console.error(USAGE);
  } else if (err instanceof CliError) {
    console.error(`❌ ${err.message}`);
  } else {
    console.error(`❌ ${err instanceof Error ? err.message : String(err)}`);
  }
  process.exit(1);
}

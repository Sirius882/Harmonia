import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { loadConfig } from '../lib/config.mjs';
import { livingMemoryActive, livingMemoryDirectory } from '../lib/livingmemory.mjs';

const config = loadConfig();
const { root } = config;
const destination = livingMemoryDirectory(root);
const legacy = path.join(root, 'memory/memories.json');
const source = process.argv[2] ? path.resolve(process.argv[2]) : legacy;
const archiveDir = path.join(root, 'memory/legacy');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function bridgeListening() {
  return new Promise((resolve, reject) => {
    const connection = net.createConnection(config.port, '127.0.0.1');
    connection.once('connect', () => { connection.destroy(); resolve(true); });
    connection.once('error', error => error.code === 'ECONNREFUSED' ? resolve(false) : reject(error));
    connection.setTimeout(3000, () => connection.destroy(new Error('Bridge availability could not be checked')));
  });
}

if (livingMemoryActive(root) || existsSync(destination)) throw new Error('Existing LivingMemory state must be preserved');
if (await bridgeListening()) throw new Error('Stop Harmonia before activating a new memory backend');
const original = await readFile(source);
const sha256 = digest(original);
await mkdir(config.cache, { recursive: true });
const staging = await mkdtemp(path.join(config.cache, 'livingmemory-migration-'));
const snapshot = path.join(staging, 'source.json');
const database = path.join(staging, 'database');
await writeFile(snapshot, original);
const summary = JSON.parse(execFileSync(path.join(root, 'vendor/livingmemory-python/Scripts/python.exe'),
  ['-B', path.join(root, 'scripts/livingmemory.py'), 'migrate', database, snapshot], {
    timeout: 180000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }));
if (await bridgeListening() || digest(await readFile(source)) !== sha256) throw new Error('Memory source or bridge changed during import');
await mkdir(archiveDir, { recursive: true });
const archived = path.join(archiveDir, `pre-livingmemory-${sha256.slice(0, 16)}.json`);
await copyFile(snapshot, archived);
if (digest(await readFile(archived)) !== sha256) throw new Error('Migration backup verification failed');
await writeFile(path.join(database, 'active.json'), JSON.stringify({ version: 1, engine: '2.10.0', sha256, ...summary,
  archive: path.relative(root, archived), migratedAt: new Date().toISOString() }, null, 2) + '\n');
await mkdir(path.dirname(destination), { recursive: true });
await rename(database, destination);
// Archive is already safe. Mark the obsolete active file retired if it exists.
if (source === legacy) await rename(legacy, path.join(staging, 'retired-memories.json'));
console.log(JSON.stringify({ ...summary, sha256, archived, backend: destination }));

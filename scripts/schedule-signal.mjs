// Windows only emits a bounded notification. It never reads a task prompt or invokes a model/shell.
import { mkdir, readdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { ROOT } from '../lib/config.mjs';
import { UUID } from '../lib/schedule-rules.mjs';
import { writeJson } from '../lib/store.mjs';

const [id, revision] = process.argv.slice(2);
if (!UUID.test(id) || !UUID.test(revision)) throw new Error('Invalid schedule identity');
const directory = path.join(ROOT, 'runtime/schedule-signals');
await mkdir(directory, { recursive: true });
if ((await readdir(directory)).length < 256) await writeJson(path.join(directory, `${randomUUID()}.json`), { id, revision, at: Date.now() });

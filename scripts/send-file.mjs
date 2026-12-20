import path from 'node:path';
import { loadConfig } from '../lib/config.mjs';
import { normalizeHostPath } from '../lib/local-files.mjs';

const args = process.argv.slice(2);
if (!args.length) {
  console.error('Usage: node scripts/send-file.mjs <file> [file2 ...]');
  process.exit(2);
}

const config = loadConfig();
const files = args.map(arg => normalizeHostPath(arg, config) || path.resolve(arg));
const response = await fetch(`http://127.0.0.1:${config.port}/harmonia/work-file`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${config.token}`,
  },
  body: JSON.stringify({ files }),
  signal: AbortSignal.timeout(15000),
});
const result = await response.json().catch(() => null);
if (!response.ok || !result?.ok) {
  console.error(JSON.stringify(result || { ok: false, status: response.status }));
  process.exit(1);
}
console.log(JSON.stringify(result));

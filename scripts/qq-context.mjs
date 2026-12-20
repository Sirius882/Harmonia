import { loadConfig } from '../lib/config.mjs';

const args = process.argv.slice(2);
const command = args.shift();

function parseFlags(tokens) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.startsWith('--') && i + 1 < tokens.length) {
      flags[token.slice(2)] = tokens[++i];
      continue;
    }
    positional.push(token);
  }
  return { positional, flags };
}

function usage() {
  console.error([
    'Usage:',
    '  node scripts/qq-context.mjs history [--group <id> | --user <id>] [--count 20] [--anchor <messageId>]',
    '  node scripts/qq-context.mjs msg <messageId>',
    '  node scripts/qq-context.mjs forward <forwardId>',
    '  node scripts/qq-context.mjs download (--message <messageId> | --forward <forwardId>)',
    '  node scripts/qq-context.mjs groups',
    '  node scripts/qq-context.mjs friends',
  ].join('\n'));
  process.exit(2);
}

if (!command || !['history', 'msg', 'forward', 'download', 'groups', 'friends'].includes(command)) usage();

const { positional, flags } = parseFlags(args);
let payload;
if (command === 'history') {
  payload = {
    action: 'history',
    ...(flags.group !== undefined ? { groupId: flags.group } : {}),
    ...(flags.user !== undefined ? { userId: flags.user } : {}),
    ...(flags.count !== undefined ? { count: Number(flags.count) } : {}),
    ...(flags.anchor !== undefined ? { messageId: flags.anchor } : {}),
  };
} else if (command === 'msg') {
  const messageId = positional[0] ?? flags.message;
  if (!messageId) usage();
  payload = { action: 'msg', messageId };
} else if (command === 'forward') {
  const id = positional[0] ?? flags.forward;
  if (!id) usage();
  payload = { action: 'forward', id };
} else if (command === 'download') {
  if (flags.message) payload = { action: 'download', messageId: flags.message };
  else if (flags.forward) payload = { action: 'download', forwardId: flags.forward };
  else if (positional[0]) payload = { action: 'download', messageId: positional[0] };
  else usage();
} else {
  payload = { action: command };
}

const config = loadConfig();
const response = await fetch(`http://127.0.0.1:${config.port}/harmonia/work-qq`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${config.token}`,
  },
  body: JSON.stringify(payload),
  signal: AbortSignal.timeout(30000),
});
const result = await response.json().catch(() => null);
if (!response.ok || !result?.ok) {
  console.error(JSON.stringify(result || { ok: false, status: response.status }));
  process.exit(1);
}
console.log(JSON.stringify(result, null, 2));

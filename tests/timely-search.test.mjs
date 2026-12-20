import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('timely-search source filters, IGN decisions and durable release cursors', () => {
  const result = spawnSync('python', ['-B', fileURLToPath(new URL('./test_timely_search.py', import.meta.url))], {
    encoding: 'utf8', windowsHide: true, timeout: 30000, env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

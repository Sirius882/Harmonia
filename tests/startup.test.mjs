import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { loadConfig } from '../lib/config.mjs';
import { patchSource, patchWechatLogin } from '../scripts/patch-wechat-login.mjs';

test('upstream missing helper patch is repeatable and preserves a future real implementation', () => {
  const original = 'workspaceDir, workspacePermission, withLock ${workspacePermission(cfg, chat.key) ?? "默认（跟随 DSH 全局设置）"}';
  const result = patchSource(original, '');
  assert.ok(!result.includes('workspacePermission'));
  assert.equal(patchSource(result, ''), result);
  assert.equal(patchSource(original, 'export function workspacePermission() {}'), original);
});
test('real upstream login CLI imports successfully before network access', async () => {
  const config = loadConfig();
  await patchWechatLogin(config.root);
  const result = spawnSync(process.execPath, [path.join(config.root, 'vendor/wechat-bridge/weixin-bot.mjs'), '--help'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /login/);
});

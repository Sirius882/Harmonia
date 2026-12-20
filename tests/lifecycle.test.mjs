import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CACHE, ROOT } from '../lib/config.mjs';

test('lifecycle selects only the managed service processes', () => {
  const check = `
    . '${path.join(ROOT, 'scripts/manage-services.ps1')}'
    function Check($p,$expected) { if ((Get-ManagedServiceKind $p) -ne $expected) { throw 'Wrong process selected' } }
    Check ([pscustomobject]@{Name='QQ.exe';ExecutablePath='C:\\QQ.exe';CommandLine='QQ.exe'}) $null
    Check ([pscustomobject]@{Name='node.exe';ExecutablePath='C:\\node.exe';CommandLine='node other-project/server.mjs'}) $null
    Check ([pscustomobject]@{Name='node.exe';ExecutablePath=$snowNode;CommandLine='node.exe index.mjs'}) 'SnowLuma'
    Check ([pscustomobject]@{Name='node.exe';ExecutablePath='C:\\node.exe';CommandLine=('node "'+$bridgeEntry+'"')}) 'Bridge'
    Check ([pscustomobject]@{Name='node.exe';ExecutablePath='C:\\node.exe';CommandLine=('node "'+$dshEntry+'" web --no-open')}) 'DSH'
    Check ([pscustomobject]@{Name='node.exe';ExecutablePath='C:\\node.exe';CommandLine=('node "'+$dshEntry+'" headless')}) $null
  `;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-Command', check], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
});

test('Should-ManageDsh skips DSH-Web unless brain, aux, or guest routing uses dsh', async t => {
  await mkdir(CACHE, { recursive: true });
  const dir = await mkdtemp(path.join(CACHE, 'lifecycle-env-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const envAgy = path.join(dir, 'agy.env');
  const envAuxDsh = path.join(dir, 'aux-dsh.env');
  const envGuestDsh = path.join(dir, 'guest-dsh.env');
  const envDsh = path.join(dir, 'dsh.env');
  await writeFile(envAgy, 'BRAIN_TYPE=agy\nAUX_BACKEND=auto\nGUEST_BRAIN=inherit\n');
  await writeFile(envAuxDsh, 'BRAIN_TYPE=agy\nAUX_BACKEND=dsh\n');
  await writeFile(envGuestDsh, 'BRAIN_TYPE=agy\nGUEST_BRAIN=dsh\n');
  await writeFile(envDsh, 'BRAIN_TYPE=dsh\n');

  const check = `
    . '${path.join(ROOT, 'scripts/manage-services.ps1')}'
    if (Should-ManageDsh '${envAgy}') { throw 'agy should skip DSH' }
    if (-not (Should-ManageDsh '${envAuxDsh}')) { throw 'aux=dsh should manage DSH' }
    if (-not (Should-ManageDsh '${envGuestDsh}')) { throw 'guest=dsh should manage DSH' }
    if (-not (Should-ManageDsh '${envDsh}')) { throw 'brain=dsh should manage DSH' }
  `;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-Command', check], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
});

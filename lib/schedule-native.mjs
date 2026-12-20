import { execFile } from 'node:child_process';
import path from 'node:path';

export function nativeSchedule(config, action, task) {
  return new Promise((resolve, reject) => {
    const child = execFile(path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(config.root, 'scripts/schedule-native.ps1'), '-Action', action],
      { windowsHide: true, timeout: 30000, maxBuffer: 65536, encoding: 'utf8' }, (error, stdout) => {
        if (error) return reject(new Error('Windows计划注册失败（可能不支持该触发器或当前用户无权限）；未提高权限'));
        try { resolve(JSON.parse(stdout.trim())); } catch { reject(new Error('Windows计划返回无效')); }
      });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ id: task.id, revision: task.revision, trigger: task.trigger, expiresAt: task.expiresAt, node: process.execPath }));
  });
}

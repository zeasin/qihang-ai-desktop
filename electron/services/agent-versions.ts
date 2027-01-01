/**
 * AI 引擎版本检测
 *
 * - sdk：应用内实际安装的 SDK 版本（开发与打包均从 app 根目录 node_modules 读取）
 * - installed：本机全局安装的 pi CLI 版本，未安装为 null
 */
import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { app } from 'electron';

function readPkgVersion(dir: string): string | null {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : null;
  } catch {
    return null;
  }
}

/** npm 全局根目录的检测结果（成功后一直复用；失败不缓存，下次进设置页再试） */
let globalRootPromise: Promise<string | null> | null = null;

/** 异步探测 `npm root -g`：Windows 上要起 cmd → node → npm，实测 0.5~3 秒。
 *  以前用 execSync 同步等，这段时间整个主进程卡住、所有页面的 IPC 排队（首次进设置页时体感明显） */
function globalNpmRoot(): Promise<string | null> {
  if (!globalRootPromise) {
    // npm 在 Windows 上是 npm.cmd，不带 shell 起不来；参数是固定常量，不拼接任何外部输入
    globalRootPromise = new Promise<string | null>((resolve) => {
      execFile('npm', ['root', '-g'], { encoding: 'utf8', timeout: 8000, windowsHide: true, shell: true }, (err, stdout) => {
        const root = err ? '' : String(stdout || '').trim();
        if (!root) globalRootPromise = null;
        resolve(root || null);
      });
    });
  }
  return globalRootPromise;
}

export async function agentVersions() {
  const appRoot = app.getAppPath();
  const root = await globalNpmRoot();
  return {
    pi: {
      sdk: readPkgVersion(path.join(appRoot, 'node_modules', '@earendil-works', 'pi-coding-agent')),
      installed: root ? readPkgVersion(path.join(root, '@earendil-works', 'pi-coding-agent')) : null,
    },
  };
}

/**
 * 页面数据 worker：把 Markdown 实时扫盘/提炼从 Electron 主进程移出。
 * 主进程只传项目配置，worker 不再打开应用 SQLite，避免跨线程写库和主进程阻塞。
 */
import { parentPort } from 'node:worker_threads';
import * as projectScan from './project-scan';
import { extractDigest } from './note-digest';

type WorkerRequest = {
  id: number;
  type: 'stats' | 'recent-files' | 'per-project' | 'sub-projects' | 'tags' | 'heatmap' | 'digest';
  projects: any[];
  limit?: number | null;
  range?: { start: number; end: number };
  analyses?: any[];
};

const SCAN_CACHE_TTL_MS = 30_000;

let cachedFiles: projectScan.ScanFile[] = [];
let cachedProjectsKey = '';
let cachedAt = 0;

function projectsKey(projects: any[]): string {
  return JSON.stringify(projects.map((p) => [
    Number(p.id), p.name || '', p.type || '', p.dir || '', p.ignore_dirs || '', p.ignore_files || '',
  ]));
}

function scanFiles(projects: any[]): projectScan.ScanFile[] {
  const key = projectsKey(projects);
  if (Date.now() - cachedAt < SCAN_CACHE_TTL_MS && key === cachedProjectsKey) return cachedFiles;
  cachedFiles = projectScan.scanAllProjects(projects);
  cachedProjectsKey = key;
  cachedAt = Date.now();
  return cachedFiles;
}

function run(req: WorkerRequest): unknown {
  const files = scanFiles(req.projects);
  switch (req.type) {
    case 'stats':
      return projectScan.collectStats(req.projects, files);
    case 'recent-files':
      return projectScan.collectRecentFiles(req.limit ?? 6, req.range, req.projects, files);
    case 'per-project':
      return projectScan.collectPerProject(req.projects, files);
    case 'sub-projects':
      return projectScan.collectSubProjects(req.projects, files, req.analyses || []);
    case 'tags':
      return projectScan.collectTags(req.projects, files);
    case 'heatmap':
      return projectScan.collectHeatmap(req.projects, files);
    case 'digest':
      return extractDigest(req.projects);
  }
}

parentPort?.on('message', (req: WorkerRequest) => {
  try {
    parentPort?.postMessage({ type: 'done', id: req.id, result: run(req) });
  } catch (e: any) {
    parentPort?.postMessage({ type: 'error', id: req.id, error: e?.message || String(e) });
  }
});

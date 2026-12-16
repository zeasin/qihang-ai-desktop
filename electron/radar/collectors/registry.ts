import { ZcodeCollector } from './zcode';
import { QoderCollector } from './qoder';
import { OpenCodeCollector } from './opencode';
import { ClaudeCodeCollector } from './claude-code';
import { CodexCollector } from './codex';
import { PiCollector } from './pi';
import { TraeCollector } from './trae';
import { DshCollector } from './dsh';
import { McodeCollector } from './mcode';
import { AutoclawCollector } from './autoclaw';
import { StepcodeCollector } from './stepcode';
import { ALL_TOOLS, type RadarConfig } from '../radar-config';
import type { HubCollector } from '../types';

/** 按配置实例化启用的采集器（单个构造失败不影响其余工具）；toolPaths 为手动指定的源路径（最优先候选） */
export function defaultCollectors(cfg: RadarConfig): HubCollector[] {
  const enabled = new Set(cfg.tools.length ? cfg.tools : [...ALL_TOOLS]);
  const paths = cfg.toolPaths || {};
  const factories: [string, () => HubCollector][] = [
    ['zcode', () => new ZcodeCollector(paths['zcode'])],
    ['qoder', () => new QoderCollector(paths['qoder'])],
    ['opencode', () => new OpenCodeCollector(paths['opencode'])],
    ['claude-code', () => new ClaudeCodeCollector(paths['claude-code'])],
    ['codex', () => new CodexCollector(paths['codex'])],
    ['pi', () => new PiCollector(paths['pi'])],
    ['trae', () => new TraeCollector(paths['trae'])],
    ['dsh', () => new DshCollector(paths['dsh'])],
    ['mcode', () => new McodeCollector(paths['mcode'])],
    ['autoclaw', () => new AutoclawCollector(paths['autoclaw'])],
    ['stepcode', () => new StepcodeCollector(paths['stepcode'])],
  ];
  const out: HubCollector[] = [];
  for (const [tool, factory] of factories) {
    if (!enabled.has(tool)) continue;
    try {
      out.push(factory());
    } catch (e: any) {
      console.log(`[RADAR-REGISTRY] ${tool} collector init failed: ${String(e?.message || e)}`);
    }
  }
  return out;
}

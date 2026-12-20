/**
 * 统一用户服务：一个用户 = 飞书身份（open_id）+ 工单处理人（webhook 通知）+ 角色。
 *
 * - 飞书 Bot 只认 app_users 里启用的用户：消息发送者的 open_id 匹配到谁，就以谁的身份对话；
 *   匹配不到一律拒绝，避免泄露知识库 / 项目信息。
 * - 工单「处理人」列表 / 指派通知也读这张表（取代原 ticket_handlers），
 *   旧处理人节点与旧版单主人配置在首次启动时由 migrateUsers 幂等迁入。
 */
import * as db from './database';
import * as appConfig from './app-config';
import logger from './logger';

export type UserRole = 'admin' | 'member';

export interface AppUser {
  id: number;
  name: string;
  feishu_open_id: string;
  webhook_url: string;
  role: UserRole;
  enabled: number;
  remark: string;
  created_at?: string;
  updated_at?: string;
}

const ROLES: UserRole[] = ['admin', 'member'];

function normRole(v: any): UserRole {
  return String(v || '').trim() === 'admin' ? 'admin' : 'member';
}

function normId(v: any): string {
  return String(v == null ? '' : v).trim();
}

export function listUsers(): AppUser[] {
  try {
    return db.q<AppUser>('SELECT * FROM app_users ORDER BY CASE WHEN role = \'admin\' THEN 0 ELSE 1 END, id ASC');
  } catch (e: any) {
    logger.warn('[Users] 读取用户列表失败: %s', e?.message);
    return [];
  }
}

export function getUser(id: number): AppUser | null {
  return db.qOne<AppUser>('SELECT * FROM app_users WHERE id = ?', id) || null;
}

/** 按飞书 open_id 找启用中的用户（飞书消息入口用） */
export function findEnabledByOpenId(openId: string): AppUser | null {
  const id = normId(openId);
  if (!id) return null;
  return db.qOne<AppUser>('SELECT * FROM app_users WHERE feishu_open_id = ? AND enabled = 1 LIMIT 1', id) || null;
}

export function listEnabledUsers(): AppUser[] {
  try {
    return db.q<AppUser>('SELECT * FROM app_users WHERE enabled = 1 ORDER BY id ASC');
  } catch { return []; }
}

function countEnabledAdmins(exceptId?: number): number {
  const rows = exceptId
    ? db.q<{ c: number }>('SELECT COUNT(*) AS c FROM app_users WHERE role = \'admin\' AND enabled = 1 AND id <> ?', exceptId)
    : db.q<{ c: number }>('SELECT COUNT(*) AS c FROM app_users WHERE role = \'admin\' AND enabled = 1');
  return Number(rows[0]?.c || 0);
}

export function addUser(data: Partial<AppUser>): { ok: boolean; id?: number; error?: string } {
  const name = normId(data.name);
  if (!name) return { ok: false, error: '用户姓名不能为空' };
  if (db.qOne('SELECT id FROM app_users WHERE name = ?', name)) return { ok: false, error: '同名用户已存在' };
  const openId = normId(data.feishu_open_id);
  if (openId && db.qOne('SELECT id FROM app_users WHERE feishu_open_id = ?', openId)) {
    return { ok: false, error: '该飞书 open_id 已绑定到其他用户' };
  }
  const role = normRole(data.role);
  if (role === 'admin' && !data.enabled) {
    // 允许先建停用的成员；管理员默认启用
  }
  const enabled = data.enabled === undefined ? 1 : (data.enabled ? 1 : 0);
  const id = db.runInsertId(
    `INSERT INTO app_users (name, feishu_open_id, webhook_url, role, enabled, remark)
     VALUES (?, ?, ?, ?, ?, ?)`,
    name, openId, normId(data.webhook_url), role, enabled, String(data.remark || '')
  );
  logger.info('[Users] 新增用户：%s（%s，%s）', name, role, enabled ? '启用' : '停用');
  return { ok: true, id };
}

export function updateUser(id: number, data: Partial<AppUser>): { ok: boolean; error?: string } {
  const cur = getUser(id);
  if (!cur) return { ok: false, error: '用户不存在' };
  const next: AppUser = { ...cur };
  if (data.name !== undefined) next.name = normId(data.name);
  if (data.feishu_open_id !== undefined) next.feishu_open_id = normId(data.feishu_open_id);
  if (data.webhook_url !== undefined) next.webhook_url = normId(data.webhook_url);
  if (data.role !== undefined) next.role = normRole(data.role);
  if (data.enabled !== undefined) next.enabled = data.enabled ? 1 : 0;
  if (data.remark !== undefined) next.remark = String(data.remark || '');
  if (!next.name) return { ok: false, error: '用户姓名不能为空' };
  if (next.name !== cur.name && db.qOne('SELECT id FROM app_users WHERE name = ? AND id <> ?', next.name, id)) {
    return { ok: false, error: '同名用户已存在' };
  }
  if (next.feishu_open_id && db.qOne('SELECT id FROM app_users WHERE feishu_open_id = ? AND id <> ?', next.feishu_open_id, id)) {
    return { ok: false, error: '该飞书 open_id 已绑定到其他用户' };
  }
  // 不允许把最后一个启用中的管理员降级或停用，否则没人能管用户
  const losesAdmin = cur.role === 'admin' && cur.enabled === 1 && (next.role !== 'admin' || next.enabled !== 1);
  if (losesAdmin && countEnabledAdmins(id) === 0) {
    return { ok: false, error: '至少要保留一个启用中的管理员' };
  }
  db.run(
    `UPDATE app_users SET name = ?, feishu_open_id = ?, webhook_url = ?, role = ?, enabled = ?, remark = ?,
       updated_at = datetime('now', '+8 hours') WHERE id = ?`,
    next.name, next.feishu_open_id, next.webhook_url, next.role, next.enabled, next.remark, id
  );
  return { ok: true };
}

export function removeUser(id: number): { ok: boolean; error?: string } {
  const cur = getUser(id);
  if (!cur) return { ok: false, error: '用户不存在' };
  if (cur.role === 'admin' && cur.enabled === 1 && countEnabledAdmins(id) === 0) {
    return { ok: false, error: '至少要保留一个启用中的管理员' };
  }
  db.run('DELETE FROM app_users WHERE id = ?', id);
  logger.info('[Users] 删除用户：%s（#%d）', cur.name, id);
  return { ok: true };
}

/**
 * 一次性幂等迁移：
 *   1) 旧「处理人节点」（ticket_handlers）→ app_users（角色 member，保留 webhook / 启用 / 备注）
 *   2) 旧版单主人配置 feishuOwnerOpenId / feishuOwnerName → 对应 app_users 用户并设为管理员
 * 每次启动都跑；已存在的同名用户不覆盖，只补空白字段。
 */
export function migrateUsers(): { migratedHandlers: number; migratedOwner: boolean } {
  let migratedHandlers = 0;
  let migratedOwner = false;

  // 1) ticket_handlers → app_users
  try {
    const handlers = db.q<any>('SELECT * FROM ticket_handlers ORDER BY id ASC');
    for (const h of handlers) {
      const name = normId(h.name);
      if (!name) continue;
      const exists = db.qOne<any>('SELECT * FROM app_users WHERE name = ?', name);
      if (exists) {
        // 同名用户已存在：webhook 为空时补上旧节点的 webhook
        if (!normId(exists.webhook_url) && normId(h.webhook_url)) {
          db.run(`UPDATE app_users SET webhook_url = ?, updated_at = datetime('now', '+8 hours') WHERE id = ?`, normId(h.webhook_url), exists.id);
        }
        continue;
      }
      db.run(
        `INSERT INTO app_users (name, feishu_open_id, webhook_url, role, enabled, remark)
         VALUES (?, '', ?, 'member', ?, ?)`,
        name, normId(h.webhook_url), Number(h.enabled) === 0 ? 0 : 1, String(h.remark || '')
      );
      migratedHandlers++;
    }
  } catch (e: any) {
    logger.warn('[Users] 迁移处理人节点失败: %s', e?.message);
  }

  // 2) 旧版单主人配置 → 管理员用户
  try {
    const ownerOpenId = normId(appConfig.getConfig('feishuOwnerOpenId'));
    const ownerName = normId(appConfig.getConfig('feishuOwnerName'));
    if (ownerOpenId) {
      const byOpen = db.qOne<AppUser>('SELECT * FROM app_users WHERE feishu_open_id = ? LIMIT 1', ownerOpenId);
      if (byOpen) {
        if (byOpen.role !== 'admin' || byOpen.enabled !== 1) {
          db.run(`UPDATE app_users SET role = 'admin', enabled = 1, updated_at = datetime('now', '+8 hours') WHERE id = ?`, byOpen.id);
        }
        if (ownerName && byOpen.name !== ownerName && !db.qOne('SELECT id FROM app_users WHERE name = ? AND id <> ?', ownerName, byOpen.id)) {
          db.run(`UPDATE app_users SET name = ?, updated_at = datetime('now', '+8 hours') WHERE id = ?`, ownerName, byOpen.id);
        }
        migratedOwner = true;
      } else {
        const candidateName = ownerName || '管理员';
        const byName = db.qOne<AppUser>('SELECT * FROM app_users WHERE name = ?', candidateName);
        if (byName) {
          db.run(
            `UPDATE app_users SET feishu_open_id = ?, role = 'admin', enabled = 1, updated_at = datetime('now', '+8 hours') WHERE id = ?`,
            ownerOpenId, byName.id
          );
        } else {
          db.run(
            `INSERT INTO app_users (name, feishu_open_id, webhook_url, role, enabled, remark)
             VALUES (?, ?, '', 'admin', 1, '由旧版用户身份配置自动迁入')`,
            candidateName, ownerOpenId
          );
        }
        migratedOwner = true;
      }
    }
  } catch (e: any) {
    logger.warn('[Users] 迁移旧版主人身份失败: %s', e?.message);
  }

  if (migratedHandlers || migratedOwner) {
    logger.info('[Users] 用户迁移完成：处理人节点迁入 %d 个，旧主人身份迁入=%s', migratedHandlers, migratedOwner);
  }
  return { migratedHandlers, migratedOwner };
}

// ==================== 工单处理人兼容接口（读写同一张 app_users 表） ====================

/** 与旧 ticket_handlers 行同形（id/name/webhook_url/enabled/remark），供工单设置与流转通知复用 */
export function listHandlers(): any[] {
  try { return db.q('SELECT id, name, webhook_url, enabled, remark FROM app_users ORDER BY id DESC'); }
  catch { return []; }
}

export function addHandler(data: { name: string; webhook_url?: string; remark?: string }): any {
  return addUser({ name: data.name, webhook_url: data.webhook_url || '', remark: data.remark || '', role: 'member' });
}

export function updateHandler(id: number, data: { name?: string; webhook_url?: string; remark?: string; enabled?: boolean }): boolean {
  const r = updateUser(id, data as Partial<AppUser>);
  return r.ok;
}

export function removeHandler(id: number): boolean {
  // 旧接口无条件返回 true；保留该语义（历史节点账靠名字冗余）
  removeUser(id);
  return true;
}

export function findHandlerByName(name: string): AppUser | null {
  const n = normId(name);
  if (!n) return null;
  return db.qOne<AppUser>('SELECT * FROM app_users WHERE name = ? AND enabled = 1 LIMIT 1', n) || null;
}

export { ROLES };

/**
 * 统一用户服务测试（app_users + 旧数据迁移 + 工单处理人兼容接口）。
 * 用内存假 DB 替换 database / app-config，不依赖原生 sqlite 模块。
 * 运行：npm run compile:electron && npm run test:users
 */
const path = require('path');
const Module = require('module');

const logger = { info() {}, warn() {}, error() {} };
let users = [];
let handlers = [];
let nextId = 1;
let config = {};

function pickUser(u, where) {
  // 极简 where 解析：仅覆盖 users.ts 用到的条件
  if (!u) return false;
  const sql = where._sql || '';
  if (/id <> \?/.test(sql) && u.id === where._neqId) return false;
  if (/id = \?/.test(sql) && where.id !== undefined && u.id !== where.id) return false;
  if (/feishu_open_id = \?/.test(sql) && u.feishu_open_id !== where.openId) return false;
  if (/name = \?/.test(sql) && u.name !== where.name) return false;
  if (/WHERE[^]*role = 'admin'/.test(sql) && u.role !== 'admin') return false;
  if (/WHERE[^]*enabled = 1/.test(sql) && Number(u.enabled) !== 1) return false;
  return true;
}

function parseWhere(sql, params) {
  const p = [...params];
  const where = { _sql: sql };
  if (/WHERE id = \?/.test(sql)) where.id = p.shift();
  if (/WHERE name = \?/.test(sql)) where.name = p.shift();
  if (/WHERE feishu_open_id = \?/.test(sql)) where.openId = p.shift();
  if (/AND id <> \?/.test(sql)) where._neqId = p.pop();
  return { where, rest: p };
}

const dbStub = {
  q: (sql, ...params) => {
    if (/FROM ticket_handlers/i.test(sql)) return handlers.map(h => ({ ...h }));
    if (/COUNT\(\*\) AS c FROM app_users/i.test(sql)) {
      const { where } = parseWhere(sql, params);
      return [{ c: users.filter(u => pickUser(u, where)).length }];
    }
    if (/SELECT id, name, webhook_url, enabled, remark FROM app_users/i.test(sql)) {
      return users.slice().sort((a, b) => b.id - a.id).map(u => ({ ...u }));
    }
    if (/FROM app_users/i.test(sql)) {
      const { where } = parseWhere(sql, params);
      let rows = users.filter(u => pickUser(u, where));
      if (/ORDER BY CASE WHEN role = 'admin'/i.test(sql)) {
        rows = rows.slice().sort((a, b) => (a.role === 'admin' ? 0 : 1) - (b.role === 'admin' ? 0 : 1) || a.id - b.id);
      }
      if (/ORDER BY id ASC/i.test(sql)) rows = rows.slice().sort((a, b) => a.id - b.id);
      if (/LIMIT 1/i.test(sql)) rows = rows.slice(0, 1);
      return rows.map(u => ({ ...u }));
    }
    return [];
  },
  qOne: (sql, ...params) => dbStub.q(sql, ...params)[0] || null,
  run: (sql, ...params) => {
    if (/^DELETE FROM app_users WHERE id = \?/i.test(sql)) {
      users = users.filter(u => u.id !== params[0]);
      return;
    }
    if (/^UPDATE app_users SET name = \?, feishu_open_id = \?, webhook_url = \?, role = \?, enabled = \?, remark = \?/i.test(sql)) {
      const u = users.find(x => x.id === params[6]);
      if (u) Object.assign(u, {
        name: params[0], feishu_open_id: params[1], webhook_url: params[2],
        role: params[3], enabled: params[4], remark: params[5],
      });
      return;
    }
    if (/^UPDATE app_users SET webhook_url = \?/i.test(sql)) {
      const u = users.find(x => x.id === params[1]);
      if (u) u.webhook_url = params[0];
      return;
    }
    if (/^UPDATE app_users SET role = 'admin', enabled = 1/i.test(sql)) {
      const u = users.find(x => x.id === params[0]);
      if (u) { u.role = 'admin'; u.enabled = 1; }
      return;
    }
    if (/^INSERT INTO app_users/i.test(sql)) {
      if (/VALUES \(\?, '', \?, 'member'/i.test(sql)) {
        users.push({ id: nextId++, name: params[0], feishu_open_id: '', webhook_url: params[1], role: 'member', enabled: params[2], remark: params[3] });
      } else {
        users.push({ id: nextId++, name: params[0], feishu_open_id: params[1], webhook_url: '', role: 'admin', enabled: 1, remark: '由旧版用户身份配置自动迁入' });
      }
      return;
    }
    if (/^UPDATE app_users SET name = \?/i.test(sql)) {
      const u = users.find(x => x.id === params[1]);
      if (u) u.name = params[0];
      return;
    }
    if (/^UPDATE app_users SET feishu_open_id = \?, role = 'admin', enabled = 1/i.test(sql)) {
      const u = users.find(x => x.id === params[1]);
      if (u) { u.feishu_open_id = params[0]; u.role = 'admin'; u.enabled = 1; }
      return;
    }
  },
  runInsertId: (sql, ...params) => {
    if (/INSERT INTO app_users/i.test(sql)) {
      const u = {
        id: nextId++, name: params[0], feishu_open_id: params[1], webhook_url: params[2],
        role: params[3], enabled: params[4], remark: params[5],
      };
      users.push(u);
      return u.id;
    }
    return 0;
  },
};

const appConfigStub = {
  getConfig: (k) => (config[k] === undefined ? '' : String(config[k])),
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  const tail = String(request).replace(/\\/g, '/');
  if (tail.endsWith('/services/database') || tail === './database') return dbStub;
  if (tail.endsWith('/services/app-config') || tail === './app-config') return appConfigStub;
  if (tail.endsWith('/services/logger') || tail === './logger') return { __esModule: true, default: logger };
  return origLoad.apply(this, arguments);
};

const usersSvc = require('../dist-electron/electron/services/users.js');

let pass = 0, fail = 0;
function check(name, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + '\n      实际: ' + a + '\n      期望: ' + e); }
}

console.log('\n[1] 旧数据迁移：处理人节点 + 旧单主人配置 → app_users');
users = []; handlers = [
  { id: 3, name: '老齐', webhook_url: 'https://hook/laoqi', enabled: 1, remark: '老板' },
  { id: 4, name: '售前组', webhook_url: '', enabled: 0, remark: '' },
];
config = { feishuOwnerOpenId: 'ou_qi', feishuOwnerName: '老齐' };
{
  const r = usersSvc.migrateUsers();
  check('迁移 2 个处理人、1 个旧主人', [r.migratedHandlers, r.migratedOwner], [2, true]);
  const list = usersSvc.listUsers();
  check('老齐合并为管理员并绑定 open_id', [list[0].name, list[0].role, list[0].feishu_open_id, list[0].webhook_url], ['老齐', 'admin', 'ou_qi', 'https://hook/laoqi']);
  check('售前组为停用成员', [list[1].name, list[1].role, list[1].enabled], ['售前组', 'member', 0]);
  check('按 open_id 只查到启用用户', [usersSvc.findEnabledByOpenId('ou_qi')?.name, usersSvc.findEnabledByOpenId('ou_none')], ['老齐', null]);
  const r2 = usersSvc.migrateUsers();
  check('重复迁移幂等', [r2.migratedHandlers, users.length], [0, 2]);
}

console.log('\n[2] 用户 CRUD 与校验');
{
  const a = usersSvc.addUser({ name: '张三', feishu_open_id: 'ou_zhang', role: 'member' });
  check('新增成员成功', [a.ok, a.id > 0], [true, true]);
  check('同名拒绝', usersSvc.addUser({ name: '张三' }).error, '同名用户已存在');
  check('open_id 重复拒绝', usersSvc.addUser({ name: '李四', feishu_open_id: 'ou_zhang' }).error, '该飞书 open_id 已绑定到其他用户');
  check('按 open_id 找到张三', usersSvc.findEnabledByOpenId('ou_zhang')?.name, '张三');
  const z = usersSvc.findEnabledByOpenId('ou_zhang');
  check('停用后按 open_id 查不到', (() => { usersSvc.updateUser(z.id, { enabled: 0 }); return usersSvc.findEnabledByOpenId('ou_zhang'); })(), null);
  check('升为唯一管理员后不能降级', usersSvc.updateUser(z.id, { enabled: 1, role: 'admin' }).ok, true);
  check('还有别的管理员时可以删除', usersSvc.removeUser(z.id).ok, true);
  check('不能删除最后一个管理员', usersSvc.removeUser(1).error, '至少要保留一个启用中的管理员');
  check('不能把最后一个管理员降级', usersSvc.updateUser(1, { role: 'member' }).error, '至少要保留一个启用中的管理员');
  check('不能停用最后一个管理员', usersSvc.updateUser(1, { enabled: 0 }).error, '至少要保留一个启用中的管理员');
  check('工单处理人兼容列表含用户', usersSvc.listHandlers().some(u => u.name === '老齐'), true);
}

Module._load = origLoad;
console.log(`\n————————————————\n通过 ${pass} / 失败 ${fail}`);
process.exit(fail ? 1 : 0);

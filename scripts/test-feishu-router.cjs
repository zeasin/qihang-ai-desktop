/**
 * feishu 链路回归测试。
 * 覆盖：显式指令 / 行内标记 / 开头项目名 / 会话绑定 / 数字 id 防误判 / 单项目 / 多项目歧义 /
 *       待指派暂存 / 卡片按钮与「接着问」续聊模式 / 交互卡片 JSON 结构。
 *
 * 运行：npm run compile:electron && npm run test:router
 */
const router = require('../dist-electron/electron/services/feishu-router.js');
const feishu = require('../dist-electron/electron/services/feishu.js');

const PROJECTS = [
  { id: 1, name: '金箔雲项目', dir: '/d/jfy' },
  { id: 2, name: '门店运营', dir: '/d/store' },
  { id: 3, name: '618大促', dir: '/d/618' },
];

const bindings = new Map();
const db = {
  project: {
    list: () => PROJECTS.slice(),
    get: (id) => PROJECTS.find(p => p.id === id) || null,
  },
  feishuContext: {
    get: (chatId) => bindings.get(chatId) || null,
    set: (chatId, chatType, projectId) => bindings.set(chatId, { chat_id: chatId, chat_type: chatType, project_id: projectId }),
    remove: (chatId) => bindings.delete(chatId),
    list: () => [...bindings.values()],
  },
};

let pass = 0, fail = 0;
function check(name, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + '\n      实际: ' + a + '\n      期望: ' + e); }
}

function resolve(text, chatId, chatType = 'group') {
  return router.resolveFeishuTarget({ text, chatId, chatType, db });
}

console.log('\n[1] 显式指令');
check('/项目 金箔雲项目', resolve('/项目 金箔雲项目', 'c1').projectId, 1);
check('/项目 2', resolve('/项目 2', 'c1').projectId, 2);
check('/项目 618大促 的库存', resolve('/项目 618大促 的库存', 'c1').projectId, 3);
check('/p 金箔雲', resolve('/p 金箔雲', 'c1').projectId, 1);
check('/p:3', resolve('/p:3', 'c1').projectId, 3);
check('#项目 门店运营', resolve('#项目 门店运营', 'c1').projectId, 2);
check('指令正文被剥离', resolve('/项目 2 帮我查库存', 'c1').cleanText, '帮我查库存');
check('指令+正文 项目正确', resolve('/项目 2 帮我查库存', 'c1').projectId, 2);
check('不误吃 /post', resolve('/post 内容', 'c1').projectId, null);
check('不误吃 /post → 走歧义', resolve('/post 内容', 'c1').needChoice, true);
check('不误吃 /项目表', resolve('/项目表 内容', 'c1').projectId, null);
check('未知项目名 → 走歧义', resolve('/项目 不存在的名字', 'c1').needChoice, true);
check('未知项目名 → 正文保留', resolve('/项目 不存在的名字 帮我查', 'c1').cleanText, '不存在的名字 帮我查');

console.log('\n[2] 行内标记');
check('[笔记库：金箔雲项目]', resolve('[笔记库：金箔雲项目] 帮我看下库存', 'c2').projectId, 1);
check('标记被剥离', resolve('[笔记库：金箔雲项目] 帮我看下库存', 'c2').cleanText, '帮我看下库存');
check('项目：门店运营', resolve('项目：门店运营 补货', 'c2').projectId, 2);
check('标记是单条生效（不写绑定）', bindings.has('c2'), false);

console.log('\n[3] 开头项目名');
check('金箔雲项目 帮我看下', resolve('金箔雲项目 帮我看下', 'c3').projectId, 1);
check('开头项目名被剥离', resolve('金箔雲项目 帮我看下', 'c3').cleanText, '帮我看下');

console.log('\n[4] 会话绑定（粘性上下文）');
router.bindChatToProject(db, 'c4', 'group', 3);
check('绑定后自动落项目 3', resolve('随便问点什么', 'c4').projectId, 3);
check('来源标记为绑定', resolve('随便问点什么', 'c4').viaBinding, true);
check('绑定时正文原样保留', resolve('随便问点什么', 'c4').cleanText, '随便问点什么');
router.bindChatToProject(db, 'c4', 'group', 1);
check('绑定可被覆盖', resolve('随便问点什么', 'c4').projectId, 1);
check('显式指令优先于绑定', resolve('/项目 2 查库存', 'c4').projectId, 2);
check('行内标记优先于绑定', resolve('[笔记库：618大促] 查库存', 'c4').projectId, 3);

console.log('\n[5] 数字 id 只走显式指令');
check('"3个商品要补货" 不误判', resolve('3个商品要补货', 'c5').projectId, null);
check('"3 个商品要补货" 不误判', resolve('3 个商品要补货', 'c5').projectId, null);
check('"3 个商品要补货" → 走歧义', resolve('3 个商品要补货', 'c5').needChoice, true);
check('数字 id 显式指定可用', resolve('/项目 2 帮我查库存', 'c5').projectId, 2);

console.log('\n[6] 歧义与单项目');
check('多项目无线索 → needChoice', resolve('帮我看下库存', 'c6').needChoice, true);
check('多项目无线索 → 不给默认项目', resolve('帮我看下库存', 'c6').projectId, null);
check('纯指令无参数 → needChoice', resolve('/项目', 'c6').needChoice, true);
check('纯指令无参数 → 正文为空', resolve('/项目', 'c6').cleanText, '');

const single = {
  project: { list: () => [{ id: 9, name: '唯一项目', dir: '/d/only' }], get: (id) => ({ id: 9, name: '唯一项目', dir: '/d/only' }) },
  feishuContext: db.feishuContext,
};
const singleResolve = router.resolveFeishuTarget({ text: '随便说点什么', chatId: 'c7', chatType: 'p2p', db: single });
check('只有一个项目 → 直接落它', singleResolve.projectId, 9);
check('只有一个项目 → 不需要问', singleResolve.needChoice, false);
const singleCmd = router.resolveFeishuTarget({ text: '/项目', chatId: 'c7', chatType: 'p2p', db: single });
check('单项目时 /项目 → 切到它', singleCmd.projectId, 9);
check('单项目时 /项目 → 无正文', singleCmd.cleanText, '');

console.log('\n[7] 待指派正文暂存');
// takePendingBody 返回 { text, images? }：待指派的正文连同随行图片一起取走
router.stashPendingBody('c8', '帮我看下库存');
check('暂存后可取回（正文对象）', router.takePendingBody('c8'), { text: '帮我看下库存' });
check('取一次后即清空', router.takePendingBody('c8'), null);
router.stashPendingBody('c8i', '看下这张图', [{ image_key: 'img_1' }]);
check('随行图片一起取回', router.takePendingBody('c8i'), { text: '看下这张图', images: [{ image_key: 'img_1' }] });
router.stashPendingBody('c8o', '', [{ image_key: 'img_2' }]);
check('只有图片没有正文也能暂存', router.takePendingBody('c8o'), { text: '', images: [{ image_key: 'img_2' }] });
router.stashPendingBody('c8z', '');
check('空正文且无图片不暂存', router.takePendingBody('c8z'), null);
router.stashPendingBody('c8b', '帮我看下库存');
check('hasPendingBody 能看到', router.hasPendingBody('c8b'), true);
router.takePendingBody('c8b');
check('取走后 hasPendingBody 为 false', router.hasPendingBody('c8b'), false);
check('无待指派时 hasPendingBody 为 false', router.hasPendingBody('c8c'), false);
router.markAskedChoice('c8d');
check('markAskedChoice → isAwaitingChoice', router.isAwaitingChoice('c8d'), true);
check('未询问过的会话不是等待状态', router.isAwaitingChoice('c8e'), false);
router.clearAskedChoice('c8d');
check('clearAskedChoice 后不再等待', router.isAwaitingChoice('c8d'), false);

console.log('\n[8] 选择文案');
const txt = router.buildProjectChoiceText(PROJECTS, '需要指定一下：');
check('文案含项目序号', txt.includes('1. 金箔雲项目') && txt.includes('3. 618大促'), true);
check('文案含指派指令提示', txt.includes('/项目 2') && txt.includes('直接回复序号'), true);
check('文案含按名称指派提示', txt.includes('/项目 笔记库'), true);

console.log('\n[9] 空项目');
const empty = { project: { list: () => [], get: () => null }, feishuContext: db.feishuContext };
const r9 = router.resolveFeishuTarget({ text: '你好', chatId: 'c9', chatType: 'p2p', db: empty });
check('无项目 → needChoice', r9.needChoice, true);
check('无项目 → projectId 为 null', r9.projectId, null);

console.log('\n[10] 序号 ≠ 项目 id（真实场景：id 8/9，卡片显示 1/2）');
const REAL = [
  { id: 9, name: 'qihang-ai-desktop', dir: '/d/app' },
  { id: 8, name: '笔记库', dir: '/d/notes' },
];
const realDb = {
  project: { list: () => REAL.slice(), get: (id) => REAL.find(p => p.id === id) || null },
  feishuContext: db.feishuContext,
};
const rr = (text, awaitingChoice) => router.resolveFeishuTarget({ text, chatId: 'rz', chatType: 'group', db: realDb, awaitingChoice });
check('卡片序号 1 → 列表第1个', rr('/项目 1').projectId, 9);
check('卡片序号 2 → 列表第2个', rr('/项目 2').projectId, 8);
check('序号越界 → 回退按 id 解析', rr('/项目 9').projectId, 9);
check('按名称指派', rr('/项目 笔记库').projectId, 8);
check('名称模糊指派', rr('/项目 笔记').projectId, 8);
check('等选择时裸数字可用', rr('2', true).projectId, 8);
check('等选择时裸数字 → 无正文', rr('2', true).cleanText, '');
check('不等选择时裸数字不认', rr('2', false).projectId, null);
check('不等选择时裸数字 → 走歧义', rr('2', false).needChoice, true);
check('@机器人提及 + 指令', rr('@启航编程AI /项目 2').projectId, 8);
check('@机器人提及 + 指令 + 正文', rr('@启航编程AI /项目 2 帮我查库存').cleanText, '帮我查库存');
check('@机器人提及不影响普通消息', rr('@启航编程AI 帮我查库存').needChoice, true);

console.log('\n[9] 卡片按钮与「接着问」续聊模式');
// 按钮组：序号与卡片文字里的列表序号一致
const btns = router.buildProjectButtons(PROJECTS);
check('按钮数量 = 项目数', btns.length, 3);
check('按钮文本带序号', btns[0].text, '1. 金箔雲项目');
check('按钮 value 带项目 id', btns[1].value, { act: 'pick_project', pid: 2, seq: 2 });
check('有绑定时首个按钮是就用当前项目', router.buildProjectButtons(PROJECTS, { keepLabel: '就用当前项目「金箔雲项目」', keepId: 1 })[0].text, '就用当前项目「金箔雲项目」');
check('就用当前项目按钮带绑定项目 id', router.buildProjectButtons(PROJECTS, { keepLabel: 'x', keepId: 1 })[0].value.pid, 1);
check('无绑定时不加就用当前项目按钮', router.buildProjectButtons(PROJECTS)[0].text, '1. 金箔雲项目');

// 「接着问」续聊模式：stash 记录 sessionId，peek 只看不消费，clear 退出
check('初始没有接着问目标', router.peekPendingFollowup('fm1'), null);
router.stashPendingFollowup('fm1', 'feishu_aaaa');
check('进入续聊模式后可查到 sessionId', router.peekPendingFollowup('fm1'), 'feishu_aaaa');
check('peek 不消费', router.peekPendingFollowup('fm1'), 'feishu_aaaa');
router.stashPendingFollowup('fm1', 'feishu_bbbb');
check('重复进入会覆盖为新 sessionId', router.peekPendingFollowup('fm1'), 'feishu_bbbb');
router.stashPendingFollowup('fm2', 'feishu_cccc');
check('不同会话互不干扰', router.peekPendingFollowup('fm1'), 'feishu_bbbb');
router.stashPendingFollowup('fm3', '');
check('空 sessionId 不进入续聊模式', router.peekPendingFollowup('fm3'), null);
router.clearPendingFollowup('fm1');
check('clear 后退出续聊模式', router.peekPendingFollowup('fm1'), null);

// 会话绑定查询（选择卡片的「就用当前项目」按钮用）
check('会话绑定查询', router.boundProjectId(db, 'cb1'), null);
db.feishuContext.set('cb1', 'group', 2);
check('已绑定会话能查到项目 id', router.boundProjectId(db, 'cb1'), 2);

console.log('\n[10] 交互卡片 JSON 结构');
const els = feishu.buildCardElements('正文内容', {
  note: '本条已发到「笔记库」',
  buttons: [{ text: '💬 接着问', type: 'primary', value: { act: 'continue_task', sid: 'feishu_aaaa' } }],
});
check('元素数量 = 正文+note+action', els.length, 3);
check('首个是 markdown', els[0].tag, 'markdown');
check('正文内容正确', els[0].content, '正文内容');
check('note 元素结构', els[1].elements[0].content, '本条已发到「笔记库」');
check('action 元素', els[2].tag, 'action');
check('按钮数量', els[2].actions.length, 1);
check('按钮文案', els[2].actions[0].text.content, '💬 接着问');
check('按钮类型', els[2].actions[0].type, 'primary');
check('按钮 value 带动作与会话', els[2].actions[0].value, { act: 'continue_task', sid: 'feishu_aaaa' });
check('无按钮时不产生 action 元素', feishu.buildCardElements('x').length, 1);
check('无 note 时不产生 note 元素', feishu.buildCardElements('x', { buttons: [{ text: 'b', value: {} }] })[1].tag, 'action');

console.log('\n[11] 内部 id 指令（卡片按钮派活用）');
// 9 个项目、id 与序号完全错位：普通「/项目 2」按序号解析到第 2 个（id 8），
// 内部「/项目#2」必须严格按 id 解析到 id 2（第 9 个）。
const MANY = Array.from({ length: 9 }, (_, i) => ({ id: 9 - i, name: 'P' + (9 - i), dir: '/d/p' + (9 - i) }));
const manyDb = {
  project: { list: () => MANY.slice(), get: (id) => MANY.find(p => p.id === id) || null },
  feishuContext: db.feishuContext,
};
const rm = (text) => router.resolveFeishuTarget({ text, chatId: 'rm', chatType: 'group', db: manyDb });
check('普通 /项目 2 → 列表序号第2个', rm('/项目 2').projectId, 8);
check('内部 /项目#2 → 严格按 id', rm('/项目#2').projectId, 2);
check('内部 /项目#9 → id 9', rm('/项目#9').projectId, 9);
check('内部 /项目#1 → id 1', rm('/项目#1').projectId, 1);
check('内部指令无正文', rm('/项目#2').cleanText, '');
check('内部指令是显式指定', rm('/项目#2').explicit, true);
check('内部指令不触发歧义', rm('/项目#2').needChoice, false);
check('内部指令 id 不存在 → 走歧义', rm('/项目#99').needChoice, true);

console.log('\n[12] 每条消息都先问项目（needsProjectChoice）');
const npc = (text, chatId, projectCount) => router.needsProjectChoice(
  router.resolveFeishuTarget({ text, chatId, chatType: 'group', db }), projectCount
);
// 绑定只是默认上下文：无 clue 时直接沿用绑定项目，不再弹确认卡片
db.feishuContext.set('cbind', 'group', 1);
check('无线索 + 有绑定 → 直接沿用绑定项目，不弹卡片', npc('帮我查库存', 'cbind', 3), false);
check('无线索 + 无绑定 → 无默认目标时仍需确认', npc('帮我查库存', 'cnone', 3), true);
// 消息本身已明确指定项目 → 不问
check('/项目 指定 → 不问', npc('/项目 门店运营 帮我查库存', 'cnone', 3), false);
check('行内标记 → 不问', npc('[笔记库：门店运营] 帮我查库存', 'cnone', 3), false);
check('开头项目名 → 不问', npc('门店运营 帮我查库存', 'cnone', 3), false);
// 只有一个项目 → 没得选，不问（用只有 1 个项目的库来测）
const ONE = [{ id: 1, name: '唯一项目', dir: '/d/only' }];
const oneDb = {
  project: { list: () => ONE.slice(), get: (id) => ONE.find(p => p.id === id) || null },
  feishuContext: db.feishuContext,
};
check('单项目 + 无线索 → 不问', router.needsProjectChoice(
  router.resolveFeishuTarget({ text: '帮我查库存', chatId: 'cone', chatType: 'group', db: oneDb }), 1), false);
// 认不出项目 → 必须问
check('认不出项目 → 需确认', npc('/项目 999', 'cnone', 3), true);

console.log('\n[13] 提问人识别（设置页配置的 open_id = 工作台主人本人）');
const OWNER = 'ou_owner00000000000000000000000';
const asker = (openId, chatType, ownerOpenId, name) =>
  router.resolveFeishuAsker(openId, { chatType, ownerOpenId, name });
check('命中配置的 open_id → 本人', asker(OWNER, 'p2p', OWNER).isOwner, true);
check('open_id 两端空白不影响命中', asker(' ' + OWNER + ' ', 'p2p', ' ' + OWNER).isOwner, true);
check('本人从群里 @ 也认得出', asker(OWNER, 'group', OWNER).channel, 'group');
check('别人发来的 → 不是本人', asker('ou_other', 'p2p', OWNER).isOwner, false);
check('没配 open_id → 谁都不是本人', asker(OWNER, 'p2p', '').isOwner, false);
check('没配 open_id → ownerConfigured=false', asker(OWNER, 'p2p', '').ownerConfigured, false);
check('私聊 → p2p', asker('ou_other', 'p2p', OWNER).channel, 'p2p');
check('未知 chatType 当私聊', asker('ou_other', '', OWNER).channel, 'p2p');
check('姓名透传并去空白', asker('ou_other', 'group', OWNER, ' 张三 ').name, '张三');

const noteOwner = router.buildAskerNote(asker(OWNER, 'p2p', OWNER, '老齐'));
check('本人提示词：声明是主人本人', noteOwner.includes('工作台主人本人'), true);
check('本人提示词：「我」指主人自己', noteOwner.includes('指主人自己'), true);
check('本人提示词：标明来自私聊', noteOwner.includes('飞书私聊'), true);
const noteOther = router.buildAskerNote(asker('ou_other', 'group', OWNER, '张三'));
check('他人提示词：带姓名', noteOther.includes('「张三」'), true);
check('他人提示词：不是主人本人', noteOther.includes('不是工作台主人本人'), true);
check('他人提示词：不把主人记录当成对方的', noteOther.includes('不要把主人的个人记录当成对方的'), true);
check('他人提示词：标明来自群聊', noteOther.includes('群聊里 @ 机器人'), true);
const noteUnknown = router.buildAskerNote(asker('ou_other', 'p2p', ''));
check('未配置提示词：不冒认本人', noteUnknown.includes('无法判断提问人是否为工作台主人本人'), true);
check('日志描述：本人', router.describeFeishuAsker(asker(OWNER, 'p2p', OWNER, '老齐')), '老齐｜私聊｜工作台主人本人');
check('日志描述：他人无姓名时回退 open_id', router.describeFeishuAsker(asker('ou_other', 'group', OWNER)), 'ou_other｜群聊｜其他飞书用户');
check('未配置主人 open_id → 拒绝访问（防止泄露知识库 / 项目）', router.isFeishuAccessAllowed(asker(OWNER, 'p2p', '')), false);
check('已配置主人 open_id → 允许访问', router.isFeishuAccessAllowed(asker(OWNER, 'p2p', OWNER)), true);

// 统一用户表：open_id 匹配到已登记启用用户 → 允许；未登记/停用（member:null）→ 拒绝
const memberAsker = (openId, member, chatType = 'p2p') => router.resolveFeishuAsker(openId, { chatType, member });
const adminA = memberAsker(OWNER, { id: 1, name: '老齐', role: 'admin' });
const memberA = memberAsker('ou_member', { id: 2, name: '张三', role: 'member' }, 'group');
const unknownA = memberAsker('ou_stranger', null);
check('登记管理员允许访问且 isOwner=true', [router.isFeishuAccessAllowed(adminA), adminA.isOwner, adminA.name, adminA.role], [true, true, '老齐', 'admin']);
check('登记成员允许访问、不是管理员', [router.isFeishuAccessAllowed(memberA), memberA.isOwner, memberA.name, memberA.role], [true, false, '张三', 'member']);
check('未登记用户拒绝访问', [router.isFeishuAccessAllowed(unknownA), unknownA.registered], [false, false]);
check('成员提示词带姓名与角色', [router.buildAskerNote(memberA).includes('张三'), router.buildAskerNote(memberA).includes('成员')], [true, true]);
check('管理员提示词带姓名与管理员角色', router.buildAskerNote(adminA).includes('管理员'), true);
check('未登记日志标记已拒绝', router.describeFeishuAsker(unknownA).includes('未登记'), true);

console.log('\n[14] 接收权限自检（飞书按具体权限决定推不推消息，老的 im:message 不算数）');
const GRANTED_TODAY = [
  'im:message:readonly', 'im:chat:readonly', 'im:message:send_as_bot', 'im:resource',
  'im:message.group_at_msg.include_bot:readonly', 'im:chat', 'im:message', 'im:chat:read', 'im:chat.members:read',
];
check('当前线上权限 → 只缺私聊接收', feishu.missingReceiveAbilities(GRANTED_TODAY).map(m => m.scope), ['im:message.p2p_msg:readonly']);
check('缺失项带现象说明', feishu.missingReceiveAbilities(GRANTED_TODAY)[0].label, '收不到私聊消息');
check('补上 p2p_msg:readonly → 不缺', feishu.missingReceiveAbilities([...GRANTED_TODAY, 'im:message.p2p_msg:readonly']), []);
check('历史版 im:message.p2p_msg 也算开通', feishu.missingReceiveAbilities(['im:message.p2p_msg', 'im:message.group_at_msg:readonly']), []);
check('什么权限都没开 → 两类都缺', feishu.missingReceiveAbilities([]).map(m => m.scope), ['im:message.p2p_msg:readonly', 'im:message.group_at_msg:readonly']);

console.log('\n[15] 飞书路由到工作区（type=code）');
const WORKSPACES = [
  { id: 101, name: 'qihang-erp-pro', type: 'code', dir: '/d/erp', aliases: '["ERP","启航ERP"]', dirs: '["/d/erp"]' },
];
const mixedDb = {
  project: {
    list: (type) => (type === 'code' ? WORKSPACES.slice() : PROJECTS.slice()),
    get: (id) => [...PROJECTS, ...WORKSPACES].find(p => p.id === id) || null,
  },
  feishuContext: db.feishuContext,
};
const rmix = (text, chatId, extra = {}) => router.resolveFeishuTarget({ text, chatId, chatType: 'group', db: mixedDb, ...extra });
check('候选列表含笔记库与工作区（按 id 去重）', router.listRoutingProjects(mixedDb).map(p => p.id), [1, 2, 3, 101]);
check('stub 忽略 type 时也不会重复', router.listRoutingProjects(db).map(p => p.id), [1, 2, 3]);
check('按名称路由到工作区', [rmix('/项目 qihang-erp-pro 修登录', 'w1').projectId, rmix('/项目 qihang-erp-pro 修登录', 'w1').cleanText], [101, '修登录']);
check('按别名路由到工作区', rmix('/项目 ERP 修登录', 'w1').projectId, 101);
check('开头项目名路由到工作区', rmix('qihang-erp-pro 修登录', 'w1').projectId, 101);
check('返回完整工作区行（含 type）', rmix('/项目 启航ERP 修登录', 'w1').project.type, 'code');
check('内部 id 指令可派到工作区', rmix('/项目#101', 'w1').projectId, 101);
check('卡片文案标注工作区', router.buildProjectChoiceText([...PROJECTS, WORKSPACES[0]]).includes('4. qihang-erp-pro（项目）'), true);
check('按钮文案标注工作区', router.buildProjectButtons([WORKSPACES[0]])[0].text, '1. qihang-erp-pro（项目）');
check('笔记库按钮文案不带标注', router.buildProjectButtons([PROJECTS[0]])[0].text, '1. 金箔雲项目');
router.bindChatToProject(mixedDb, 'w2', 'group', 101);
check('绑定工作区后默认落它', rmix('帮我看下登录报错', 'w2').projectId, 101);
check('绑定工作区后无 clue 不再弹确认卡片', router.needsProjectChoice(rmix('帮我看下登录报错', 'w2'), 4), false);
check('工作区序号可直接选择', rmix('4', 'w3', { awaitingChoice: true }).projectId, 101);

console.log('\n[16] 未指定项目 → 默认笔记库 / 知识库问答');
const NOTES = { id: 8, name: '笔记库', dir: '/d/notes', type: 'note', is_default: 1 };
const rdef = (text, chatId, extra = {}) => router.resolveFeishuTarget({ text, chatId, chatType: 'group', db: mixedDb, defaultProject: NOTES, ...extra });
{
  const t = rdef('今天需要处理什么事务', 'd1');
  check('普通提问默认落笔记库', [t.projectId, t.project.name], [8, '笔记库']);
  check('默认目标标记 viaDefault、不询问、正文保留', [t.viaDefault, t.needChoice, t.cleanText], [true, false, '今天需要处理什么事务']);
  check('默认目标不弹项目选择卡片', router.needsProjectChoice(t, 4), false);
  check('「继续」以外的普通提问都一样', rdef('昨天做了什么', 'd1').projectId, 8);
  check('显式指令指定工作区仍优先', rdef('/项目 ERP 修登录', 'd1').projectId, 101);
  check('开头工作区名仍路由到工作区', rdef('qihang-erp-pro 修登录', 'd1').projectId, 101);
  check('行内标记指定工作区仍优先', rdef('[项目：ERP] 修登录', 'd1').projectId, 101);
  check('显式指定笔记库', rdef('/项目 笔记库 今天做了什么', 'd1').projectId, 8);
  check('只写 /项目 不给名字 → 仍走选择卡片', rdef('/项目', 'd1').needChoice, true);
  check('「/项目 不存在」认不出来 → 仍走选择卡片', rdef('/项目 不存在 帮我查', 'd1').needChoice, true);
  // 绑定优先于默认（绑定来自之前明确选过的项目）
  const wb = { project: mixedDb.project, feishuContext: db.feishuContext };
  router.bindChatToProject(wb, 'd2', 'group', 101);
  const tb = rdef('帮我看下登录报错', 'd2');
  check('绑定了工作区的会话仍落到工作区', [tb.projectId, tb.viaBinding], [101, true]);
  check('绑定工作区的会话不弹卡片', router.needsProjectChoice(tb, 4), false);
  router.unbindChat(wb, 'd2');
  check('解绑后回到默认笔记库', rdef('帮我看下登录报错', 'd2').projectId, 8);
  // 没有配置笔记库（无 defaultProject）→ 退回旧行为：多项目先问
  const noDef = router.resolveFeishuTarget({ text: '今天需要处理什么事务', chatId: 'd3', chatType: 'group', db: mixedDb });
  check('没有笔记库默认目标时仍走选择卡片', router.needsProjectChoice(noDef, 4), true);
}

console.log('\n[17] 接单致意（称呼 + 时段问候 + 日期星期）');
{
  const at = (h) => new Date(2026, 11, 20, h, 0, 0);
  const wd = ['日', '一', '二', '三', '四', '五', '六'][new Date(2026, 11, 20).getDay()];
  check('早上带上称呼与日期星期', router.buildFeishuAckText({ name: '张三', now: at(8) }),
    `张三，早上好，今天是2026年12月20日（星期${wd}），MengTide 正在为您执行，请稍后…`);
  check('中午好', router.buildFeishuAckText({ name: '张三', now: at(12) }).includes('中午好'), true);
  check('下午好', router.buildFeishuAckText({ name: '张三', now: at(15) }).includes('下午好'), true);
  check('晚上好', router.buildFeishuAckText({ name: '张三', now: at(21) }).includes('晚上好'), true);
  check('没配置称呼回落为「用户」', router.buildFeishuAckText({ now: at(8) }).startsWith('用户，早上好，'), true);
}

console.log('\n————————————————');
console.log('通过 ' + pass + ' / 失败 ' + fail);
process.exit(fail ? 1 : 0);

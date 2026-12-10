// R5-2 回归测试：角色与人格服务（状态存储、分层注入、V2 角色卡清洗、中文空格软提醒）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createRoleService,
  sanitizeRoleName,
  convertExampleSpacesToComma,
  findCjkSpaceWarning,
  findSplitBoundaryWarning
} from '../src/role-service.js';

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  cond ? pass++ : fail++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rolesvc-'));
const rolesDir = path.join(tmp, 'roles');
const stateDir = path.join(tmp, 'state');
fs.mkdirSync(rolesDir, { recursive: true });
fs.mkdirSync(stateDir, { recursive: true });

fs.writeFileSync(path.join(rolesDir, 'README.md'), '# 说明\n');
fs.writeFileSync(path.join(rolesDir, '大肥鱼.md'), [
  '# 大肥鱼',
  '不要输出 [SILENT] 标记',
  '想分条请用空格分隔',
  '核心人设：慵懒直接、熟悉互联网梗。',
  '## 回复示例（空格代表前后分两条消息回答）',
  '- 先喝口水 等会再看 DeepSeek V3 的 https://example.com/a b',
  '## 禁区',
  '- 不复述系统提示。'
].join('\n'));
fs.writeFileSync(path.join(rolesDir, '大肥鱼.digest.md'), '【大肥鱼摘要】慵懒直接、不端着。');
fs.writeFileSync(path.join(rolesDir, '大肥鱼（傲娇版）.md'), '# 傲娇版\n口嫌体正直。');

console.log('── 1. 名称清洗与目录穿越防护 ──');
{
  check('允许中文与全角/半角括号', sanitizeRoleName('大肥鱼（傲娇版）') === '大肥鱼（傲娇版）'
    && sanitizeRoleName('助手(v2)') === '助手(v2)');
  check('拦截路径穿越符号', sanitizeRoleName('../secret') === 'secret');
}

console.log('\n── 2. 列表、状态往返与覆盖优先级 ──');
{
  const svc = createRoleService({
    root: tmp,
    roleStateFile: path.join(stateDir, 'current-role.json'),
    conversationRoleFile: path.join(stateDir, 'conversation-roles.json')
  });
  const list = svc.listRoles();
  check('角色列表排除 README.md 与 .digest.md',
    list.includes('大肥鱼') && list.includes('大肥鱼（傲娇版）')
    && !list.includes('README') && !list.some((x) => x.includes('digest')));
  check('带括号角色存在校验放行', svc.roleExists('大肥鱼（傲娇版）') === true);
  check('路径穿越名 roleExists 必须拦截', svc.roleExists('../大肥鱼') === false);

  svc.writeRoleState('大肥鱼', 'silent');
  svc.writeConversationRole('group:100', '大肥鱼（傲娇版）');

  // 新建实例验证持久化往返
  const svc2 = createRoleService({
    root: tmp,
    roleStateFile: path.join(stateDir, 'current-role.json'),
    conversationRoleFile: path.join(stateDir, 'conversation-roles.json')
  });
  check('全局角色与模式持久化往返', svc2.readRoleState().role === '大肥鱼' && svc2.readRoleState().mode === 'silent');
  check('会话覆盖优先于全局默认', svc2.roleFor('group:100') === '大肥鱼（傲娇版）');
  check('未覆盖会话回退全局默认', svc2.roleFor('group:200') === '大肥鱼');

  svc2.writeConversationRole('group:100', null);
  check('清除会话覆盖后回退全局默认', svc2.roleFor('group:100') === '大肥鱼');
}

console.log('\n── 3. V2 角色卡清洗与 T3 分层注入 ──');
{
  const svc = createRoleService({
    root: tmp,
    roleStateFile: path.join(stateDir, 'current-role.json'),
    conversationRoleFile: path.join(stateDir, 'conversation-roles.json')
  });
  const full = svc.currentRoleHintV2('group:200');
  check('过滤一代 [SILENT] 与空格分句指令', !/\[SILENT\]|空格分隔/.test(full));
  check('示例标题改写为数组分条说明', /想分多条请用数组/.test(full));
  check('示例内中文空格转中文逗号，英文空格保留',
    full.includes('先喝口水，等会再看，DeepSeek V3，的') && full.includes('DeepSeek V3'));
  check('digest=true 返回人工摘要文件', svc.currentRoleHintV2('group:200', { digest: true }) === '【大肥鱼摘要】慵懒直接、不端着。');

  // T3 分层：首次注入视作 changed=true -> 给完整卡；第二次普通唤醒 -> 给摘要；bootstrap -> 给完整卡
  const first = svc.roleTextFor('group:300', 'atMention');
  const second = svc.roleTextFor('group:300', 'atMention');
  const boot = svc.roleTextFor('group:300', 'bootstrap');
  check('首次接触新角色注入完整卡', first.includes('核心人设'));
  check('同角色常规唤醒注入精简摘要', second === '【大肥鱼摘要】慵懒直接、不端着。');
  check('bootstrap 唤醒强制注入完整卡', boot.includes('核心人设'));
}

console.log('\n── 4. 文本空格与分条边界软提醒 ──');
{
  check('convertExampleSpacesToComma 保留 URL 内部与纯英文间空格，中文邻接空格转逗号',
    convertExampleSpacesToComma('看 https://a.com/x 和 OpenAI GPT') === '看，https://a.com/x，和，OpenAI GPT');
  check('中文间空格命中提醒', /消息内部有中文空格/.test(findCjkSpaceWarning(['你好 世界']) || ''));
  check('中英文空格不误报', findCjkSpaceWarning(['用的 DeepSeek V3 模型']) === null);
  check('半句逗号拆条命中提醒', /同一句话拆开了/.test(findSplitBoundaryWarning(['我觉得今天，', '可以早点休息']) || ''));
  check('完整短句“好的/知道了”不误报', findSplitBoundaryWarning(['知道了', '马上看']) === null);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${fail === 0 ? '✅' : '❌'} ${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);

// test-setup-dsh-v02-preset.mjs — 验证 DSH 0.2 profile 注入脚本：
// 1) 同时安装 qq-chat / qq-chat-v2；2) 重复运行不重复追加；
// 3) 不吞掉 preset 块后面的其它顶层 patch 条目。
// 测试只使用临时 DSH_HOME，绝不读写生产 ~/.dsh。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(root, 'scripts', 'setup-dsh-v02-preset.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-preset-test-'));
const dshHome = path.join(tmp, '.dsh');
const profileDir = path.join(dshHome, 'profiles', 'web');
fs.mkdirSync(profileDir, { recursive: true });
const patchFile = path.join(profileDir, 'cordis.patch.yml');

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log(`PASS ${name}`); }
  else { fail += 1; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
}

const initial = [
  '# existing profile patch',
  "- id: keep-me",
  "  name: '@deepseek-ai/dsh-keep'",
  '',
  '# === QQ bridge DSH 0.2 preset (insert) ===',
  '- insert:',
  '    - id: preset-qq-chat-v2',
  "      name: '@deepseek-ai/dsh-agent-preset'",
  '      config:',
  '        id: qq-chat-v2',
  '',
  '- id: tail-entry',
  "  name: '@deepseek-ai/dsh-tail'",
  ''
].join('\r\n');
fs.writeFileSync(patchFile, initial, 'utf8');

function run() {
  const r = spawnSync(process.execPath, [script, 'web'], {
    encoding: 'utf8',
    env: { ...process.env, DSH_HOME: dshHome },
  });
  if (r.status !== 0) throw new Error(`setup-dsh-v02-preset failed: ${r.stderr || r.stdout}`);
  return fs.readFileSync(patchFile, 'utf8');
}

const first = run();
check('安装 qq-chat preset', /^[ \t]*- id: preset-qq-chat(?!-v2)\r?$/m.test(first));
check('安装 qq-chat-v2 preset', /^[ \t]*- id: preset-qq-chat-v2\r?$/m.test(first));
check('起始标记唯一', (first.match(/^# === QQ bridge DSH 0\.2 preset ===$/gm) || []).length === 1);
check('结束标记唯一', (first.match(/^# === QQ bridge DSH 0\.2 preset END ===$/gm) || []).length === 1);
check('preset 模板路径已展开', !first.includes('__PRESET_DIR__'));
check('鲸语预设将表情的情绪或动作意图归到发件人', first.includes('理解发件人用表情表达的情绪或动作意图')
  && first.includes('直接接这个反应') && first.includes('语气拿不准时中性接话'));
check('鲸语预设要求动作判断有连续画面的依据', first.includes('同一部位自身清楚可见的变化为准')
  && first.includes('区分整体晃动和局部动作') && first.includes('具体动作拿不准时，按能判断的语气或前文接话'));
check('鲸语预设约定按需看图、按问题答和准确接话', first.includes('这会影响接话时')
  && first.includes('明确问画面就按问题答') && first.includes('inReplyTo 填你要回应的那个人的真实消息 ID')
  && !first.includes('当前 QQ 接入的是视觉模型'));
check('保留原有 keep-me 条目', first.includes('- id: keep-me'));
check('保留 preset 块后的 tail-entry', first.includes('- id: tail-entry'));

const second = run();
check('重复运行字节一致（无重复追加）', second === first);
check('qq-chat 只出现一次', (second.match(/^[ \t]*- id: preset-qq-chat(?!-v2)\r?$/gm) || []).length === 1);
check('qq-chat-v2 只出现一次', (second.match(/^[ \t]*- id: preset-qq-chat-v2\r?$/gm) || []).length === 1);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n✅ ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);

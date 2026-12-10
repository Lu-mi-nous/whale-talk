// 把 dsh/agent-presets/* 的旧版 agent.cordis.yml 预设注入 DSH 0.2 profile。
//
// DSH 0.2 不再扫描 ~/.dsh/.agent-presets；自定义 preset 必须作为
// @deepseek-ai/dsh-agent-preset 的 insert 行进入 profile patch。
// qq-chat（一代，最低工具面）与 qq-chat-v2（鲸语模式）都要安装：
// 黑话学习会话使用 qq-chat，普通 QQ 会话使用 qq-chat-v2。
// 用法：node scripts/setup-dsh-v02-preset.mjs [profile=web]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const profileName = process.argv[2] || 'web';
const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const profileDir = path.join(dshHome, 'profiles', profileName);
const patchFile = path.join(profileDir, 'cordis.patch.yml');
if (!fs.existsSync(profileDir)) throw new Error(`DSH profile 不存在：${profileDir}`);

const PRESETS = [
  { id: 'preset-qq-chat', dir: 'qq-chat' },
  { id: 'preset-qq-chat-v2', dir: 'qq-chat-v2' },
];
const START_MARKER = '# === QQ bridge DSH 0.2 preset ===';
const END_MARKER = '# === QQ bridge DSH 0.2 preset END ===';
const START_RE = /^# === QQ bridge DSH 0\.2 preset(?: \(insert\))? ===$/m;

const sections = PRESETS.map(({ dir }) => {
  const templateFile = path.join(root, 'dsh', 'agent-presets', dir, 'dsh-v02.preset.yml');
  if (!fs.existsSync(templateFile)) throw new Error(`preset 模板不存在：${templateFile}`);
  const presetDir = path.join(root, 'dsh', 'agent-presets', dir).split(path.sep).join('/');
  const template = fs.readFileSync(templateFile, 'utf8')
    .replaceAll('__PRESET_DIR__', presetDir)
    .trimEnd();
  return `- insert:\n${template.split('\n').map((line) => (line ? `    ${line}` : line)).join('\n')}`;
});
const block = `${START_MARKER}\n${sections.join('\n')}\n${END_MARKER}`;
const current = fs.existsSync(patchFile) ? fs.readFileSync(patchFile, 'utf8') : '';

const startMatch = START_RE.exec(current);
const startAt = startMatch ? startMatch.index : -1;
if (startAt < 0 && PRESETS.some(({ id }) => new RegExp(`^\\s*- id: ${id}(?=\\s|$)`, 'm').test(current))) {
  // 旧脚本/手工注入没有标记，无法安全定位边界：保持原样，提示人工处理。
  console.log(`[dsh-v02-preset] 已存在（无标记，跳过）：${patchFile}`);
  process.exit(0);
}

let next;
if (startAt >= 0) {
  // 优先用结束标记定位整段；没有结束标记时退回到“下一个顶层 - 条目”。
  const endMarkerAt = current.indexOf(END_MARKER, startAt);
  let end;
  if (endMarkerAt >= 0) {
    end = endMarkerAt + END_MARKER.length;
  } else {
    const startText = startMatch[0];
    const rest = current.slice(startAt + startText.length);
    // rest 从换行开始，第一行就是本块的 "- insert:"；剥掉这个换行后，
    // 从下一行开始找下一个顶层条目，否则会匹配到自身开头、导致旧块重复追加。
    const leading = /^\r?\n/.exec(rest)?.[0].length ?? 0;
    const restAfterHead = rest.slice(leading);
    const nextEntry = restAfterHead.match(/\r?\n(?=- )/);
    end = nextEntry
      ? startAt + startText.length + leading + nextEntry.index + nextEntry[0].length
      : current.length;
  }
  const head = current.slice(0, startAt).replace(/\s+$/, '');
  const tail = current.slice(end).replace(/^\s+/, '').replace(/\s+$/, '');
  next = `${head}${head ? '\n\n' : ''}${block}${tail ? `\n\n${tail}` : ''}\n`;
  fs.writeFileSync(patchFile, next, 'utf8');
  console.log(`[dsh-v02-preset] 已更新 ${patchFile}`);
} else {
  const head = current.replace(/\s+$/, '');
  next = `${head}${head ? '\n\n' : ''}${block}\n`;
  fs.writeFileSync(patchFile, next, 'utf8');
  console.log(`[dsh-v02-preset] 已写入 ${patchFile}`);
}

// 角色与人格卡服务（R5-2：状态所有权收拢）。
//
// 统一持有：
//   - state/current-role.json（全局默认角色与 active/silent 模式）
//   - state/conversation-roles.json（按会话覆盖，reloadOnMtime 支持外部即时修改）
//   - roles/*.md 热读缓存、鲸语模式角色卡清洗（过滤一代指令、示例空格转逗号）
//   - T3 分层注入策略（常驻 600–1200 字摘要，bootstrap / 角色切换 / detail=full 给完整卡）
import fs from 'node:fs';
import path from 'node:path';
import { createJsonStore } from './state/store.js';
import { createRoleHintReader } from './pipeline/role-hint.js';
import { buildRoleDigest, createRoleDigestReader, shouldInjectFullRole } from './pipeline/role-digest.js';

export function sanitizeRoleName(name) {
  // 允许中文、字母、数字、下划线、横线以及中英文成对括号（如「大肥鱼（傲娇版）」）；
  // 不允许任何路径分隔符或点号，杜绝 `../` 目录穿越。
  return String(name ?? '').replace(/[^\w\u4e00-\u9fff\-（）()]/g, '');
}

export function isCjkLikeChar(ch) {
  if (!ch) return false;
  const code = ch.codePointAt(0);
  return (
    (code >= 0x4E00 && code <= 0x9FFF) ||
    (code >= 0x3400 && code <= 0x4DBF) ||
    (code >= 0xF900 && code <= 0xFAFF) ||
    (code >= 0x3000 && code <= 0x303F)
  );
}

const NO_SPACE_REPLACE = new Set([
  '/', '\\', '(', ')', '[', ']', '{', '}', '"', "'", '<', '>', '|',
  '&', '=', ':', ';', ',', '.', '。', '，', '、'
]);

/** 仅用于角色卡“回复示例”节：把示例里分条用的中文空格改写成中文逗号，保留英文/URL 空格。 */
export function convertExampleSpacesToComma(line) {
  const chars = Array.from(String(line ?? ''));
  let out = '';
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === ' ' || ch === '\t') {
      const prev = chars[i - 1];
      const next = chars[i + 1];
      const prevCjk = !!prev && isCjkLikeChar(prev);
      const nextCjk = !!next && isCjkLikeChar(next);
      const prevBlocked = !!prev && NO_SPACE_REPLACE.has(prev);
      const nextBlocked = !!next && NO_SPACE_REPLACE.has(next);
      if ((prevCjk || nextCjk) && !prevBlocked && !nextBlocked) {
        out += '，';
        continue;
      }
    }
    out += ch;
  }
  return out;
}

/** 检测鲸语发送内容里“中文之间用空格”的不自然写法（软提醒，不拦截）。 */
export function findCjkSpaceWarning(messages) {
  const bad = [];
  for (let i = 0; i < (messages || []).length; i++) {
    const chars = Array.from(String(messages[i] ?? ''));
    for (let j = 0; j < chars.length; j++) {
      const ch = chars[j];
      if (ch !== ' ' && ch !== '\t') continue;
      const prev = chars[j - 1];
      const next = chars[j + 1];
      if (prev && next && isCjkLikeChar(prev) && isCjkLikeChar(next)) {
        bad.push(i + 1);
        break;
      }
    }
  }
  if (!bad.length) return null;
  const list = [...new Set(bad)];
  const label = list.length === 1 ? `第 ${list[0]} 条` : `第 ${list.join('、')} 条`;
  return `${label}消息内部有中文空格，真人一般不这么打；可删掉空格用标点，或拆成数组多条。`;
}

const INCOMPLETE_TAIL_RE = /(?:的|了|吗|呢|吧|啊|呀|嘛|是|在|把|被|让|给|从|对|向|和|与|或|而|但|然|就|都|还|又|也|很|太|最|更|不|没|有|这|那|哪|啥|什么|怎么|为什么|因为|所以|但是|然后|我|你|他|她|它)$/;
const COMPLETE_SHORT = new Set([
  '好的', '行了', '算了', '知道了', '可以了', '没事了', '走了', '睡了', '来了',
  '懂了', '明白了', '抱歉', '没事', '好吧', '行吧', '算了吧', '好', '行', '嗯', '哦'
]);

/** 检测鲸语发送内容里“分条断点把同一句话拆成两条”的情况（软提醒，不拦截）。 */
export function findSplitBoundaryWarning(messages) {
  if (!Array.isArray(messages) || messages.length <= 1) return null;
  const bad = [];
  for (let i = 0; i < messages.length - 1; i++) {
    const prev = String(messages[i] ?? '').trim();
    const next = String(messages[i + 1] ?? '').trim();
    if (!prev || !next || COMPLETE_SHORT.has(prev)) continue;
    const nextStartsCjk = isCjkLikeChar(Array.from(next)[0]);
    const nonTerminalPunct = /[,，、；;:：]$/.test(prev);
    const incompleteTail = nextStartsCjk && prev.length >= 3 && INCOMPLETE_TAIL_RE.test(prev);
    if (nonTerminalPunct || incompleteTail) {
      bad.push(`${i + 1}、${i + 2}`);
    }
  }
  if (!bad.length) return null;
  return `第 ${bad.join('，')} 条之间像是把同一句话拆开了；如果两条拼起来才完整，请合并成一条，或把断点移到完整句子的边界。`;
}

const GEN1_ROLE_LINE_RE = /\[SILENT\]|空格分隔|按空格|用空格|空格分句|空格代表|自动转发|回复会自动|输出\s*\[SILENT\]/i;

export function createRoleService({
  root,
  roleStateFile,
  conversationRoleFile,
  log = () => {}
} = {}) {
  const ROOT = path.resolve(String(root || process.cwd()));
  const roleStateStore = createJsonStore({
    file: roleStateFile || path.join(ROOT, 'state', 'current-role.json'),
    version: 1,
    defaults: () => ({ role: null, mode: 'active' }),
    log
  });
  const conversationRoleStore = createJsonStore({
    file: conversationRoleFile || path.join(ROOT, 'state', 'conversation-roles.json'),
    version: 1,
    reloadOnMtime: true,
    defaults: () => ({ version: 1, overrides: {} }),
    log
  });

  function readRoleState() {
    return { ...roleStateStore.read() };
  }

  function writeRoleState(role, mode) {
    roleStateStore.write({ role: role ?? null, mode: mode ?? 'active' });
  }

  function readConversationRoles() {
    const raw = conversationRoleStore.read();
    const overrides = raw && typeof raw.overrides === 'object' && raw.overrides ? raw.overrides : {};
    return { ...overrides };
  }

  function writeConversationRole(key, role) {
    const overrides = { ...readConversationRoles() };
    if (role) overrides[key] = role;
    else delete overrides[key];
    conversationRoleStore.write({ version: 1, overrides });
  }

  function listRoles() {
    try {
      return fs.readdirSync(path.join(ROOT, 'roles'))
        // T3：<角色>.digest.md 是摘要，不是可选角色；不要出现在角色列表里。
        .filter((f) => f.endsWith('.md') && !f.endsWith('.digest.md') && f !== 'README.md')
        .map((f) => f.slice(0, -3))
        .sort((a, b) => a.localeCompare(b, 'zh-CN'));
    } catch {
      return [];
    }
  }

  function roleExists(name) {
    const safe = sanitizeRoleName(name);
    if (!safe || safe !== String(name ?? '').trim()) return false;
    return fs.existsSync(path.join(ROOT, 'roles', safe + '.md'));
  }

  function roleFor(key) {
    const overrides = key ? readConversationRoles() : {};
    const override = key ? overrides[key] : null;
    if (override && roleExists(override)) return override;
    const fallback = readRoleState().role;
    return fallback && roleExists(fallback) ? fallback : null;
  }

  const roleHintCache = new Map();
  const currentRoleHint = createRoleHintReader({ ROOT, roleFor, roleHintCache, log });
  const readRoleDigestFile = createRoleDigestReader({ ROOT, log });
  const rolePromptInjected = new Map();

  function roleDigestFor(key) {
    const name = roleFor(key);
    if (!name) return '';
    const curated = readRoleDigestFile(name);
    if (curated) return curated;
    return buildRoleDigest(currentRoleHintV2(key));
  }

  function currentRoleHintV2(key, opts = {}) {
    if (opts && opts.digest === true) return roleDigestFor(key);
    const raw = currentRoleHint(key);
    if (!raw) return '';
    const lines = raw.split('\n');
    const kept = [];
    let inExampleSection = false;
    for (const line of lines) {
      if (/^##\s*.*回复示例/.test(line)) {
        inExampleSection = true;
        kept.push(line.replace(/（空格代表前后分两条消息回答）/, '（示例中已用逗号表示停顿；想分多条请用数组）'));
        continue;
      }
      if (inExampleSection && /^##\s/.test(line)) {
        inExampleSection = false;
      }
      if (inExampleSection) {
        kept.push(convertExampleSpacesToComma(line));
      } else if (!GEN1_ROLE_LINE_RE.test(line)) {
        kept.push(line);
      }
    }
    return kept.join('\n');
  }

  function roleTextFor(key, reason = '', opts = {}) {
    const name = roleFor(key);
    if (!name) return '';
    const changed = rolePromptInjected.get(key) !== name;
    rolePromptInjected.set(key, name);
    const full = shouldInjectFullRole({ reason, changed, full: opts.full === true });
    return full ? currentRoleHintV2(key) : roleDigestFor(key);
  }

  return {
    readRoleState,
    writeRoleState,
    readConversationRoles,
    writeConversationRole,
    listRoles,
    roleExists,
    roleFor,
    sanitizeRoleName,
    currentRoleHint,
    currentRoleHintV2,
    roleDigestFor,
    roleTextFor
  };
}

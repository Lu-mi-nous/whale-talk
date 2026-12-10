// 审计脱敏、原子写盘与有界运行日志（R5-3）。
//
// 集中管理：
//   - 敏感正则 + 会话 agentToken 双重脱敏（防令牌或本机路径泄露到日志/反馈/QQ）
//   - 多层转义工具参数脱敏（无原型对象防 __proto__ 原型链污染）
//   - bridge.log / qq-activity.log / tool-calls.jsonl / feedback.json 有界读写
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { SENSITIVE_RE } from '../sensitive.js';

export const SENSITIVE_ARG_KEYS = new Set([
  'token', 'authorization', 'password', 'passwd', 'secret',
  'apikey', 'api_key', 'accesskey', 'access_key', 'accesstoken', 'access_token',
  'cookie', 'session', 'privatekey', 'private_key', 'clientsecret', 'client_secret',
  'refreshtoken', 'refresh_token', 'x-agent-token', 'x_agent_token'
]);

export function readJsonSafe(file, fallback, required = false) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch (error) {
    if (required) throw new Error(`配置文件读取/解析失败：${file}（${error?.message ?? error}）`);
    return fallback;
  }
}

export function atomicWriteJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function atomicWriteText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function createAuditLogger({
  stateDir,
  bridgeLog,
  activityLog,
  toolLogFile,
  feedbackFile,
  knownAgentTokens = new Set(),
  sensitiveRe = SENSITIVE_RE,
  print = console.log
} = {}) {
  const STATE_DIR = path.resolve(String(stateDir || path.join(process.cwd(), 'state')));
  const BRIDGE_LOG = bridgeLog || path.join(STATE_DIR, 'bridge.log');
  const ACTIVITY_LOG = activityLog || path.join(STATE_DIR, 'qq-activity.log');
  const TOOL_LOG_FILE = toolLogFile || path.join(STATE_DIR, 'tool-calls.jsonl');
  const FEEDBACK_FILE = feedbackFile || path.join(STATE_DIR, 'feedback.json');

  function redactKnownTokensOnly(text) {
    let s = String(text ?? '');
    for (const token of knownAgentTokens) {
      if (token && s.includes(token)) s = s.split(token).join('***');
    }
    return s;
  }

  function redactSensitiveText(text) {
    let raw = String(text ?? '');
    try {
      const flags = sensitiveRe.flags.includes('g') ? sensitiveRe.flags : sensitiveRe.flags + 'g';
      raw = raw.replace(new RegExp(sensitiveRe.source, flags), '***');
    } catch {}
    return redactKnownTokensOnly(raw);
  }

  function redactSensitive(obj) {
    if (Array.isArray(obj)) return obj.map(redactSensitive);
    if (obj && typeof obj === 'object') {
      const out = Object.create(null);
      for (const [k, v] of Object.entries(obj)) {
        const key = String(k).toLowerCase();
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        out[k] = SENSITIVE_ARG_KEYS.has(key) ? '***' : redactSensitive(v);
      }
      return out;
    }
    if (typeof obj === 'string') return redactSensitiveText(obj);
    return obj;
  }

  function sanitizeToolArgs(args) {
    if (args === undefined || args === null) return null;
    let parsed = args;
    for (let i = 0; i < 4; i++) {
      if (typeof parsed !== 'string') break;
      try {
        const next = JSON.parse(parsed);
        parsed = next;
        if (typeof next !== 'string') break;
      } catch {
        break;
      }
    }
    const safe = redactSensitive(parsed);
    let text;
    try { text = JSON.stringify(safe); } catch { text = String(safe); }
    if (text.length > 2000) text = text.slice(0, 2000) + '…(truncated)';
    return text;
  }

  function log(...args) {
    const line = `${new Date().toISOString().slice(11, 19)} [bridge] ${args.map((a) => redactSensitiveText(typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`.replace(/[\r\n]+/g, ' ');
    print(line);
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      fs.appendFileSync(BRIDGE_LOG, line + '\n');
      const raw = fs.readFileSync(BRIDGE_LOG, 'utf8');
      const lines = raw.split('\n');
      if (lines.length > 2000) fs.writeFileSync(BRIDGE_LOG, lines.slice(-2000).join('\n'));
    } catch {}
  }

  function appendActivity(line) {
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      const ts = new Date().toISOString().slice(11, 19);
      fs.appendFileSync(ACTIVITY_LOG, `[${ts}] ${redactSensitiveText(String(line).replace(/[\r\n]+/g, ' '))}\n`);
      const raw = fs.readFileSync(ACTIVITY_LOG, 'utf8');
      const lines = raw.split('\n');
      if (lines.length > 500) fs.writeFileSync(ACTIVITY_LOG, lines.slice(-500).join('\n'));
    } catch {}
  }

  function readActivityTail(n) {
    try {
      const raw = fs.readFileSync(ACTIVITY_LOG, 'utf8');
      const lines = raw.split('\n').filter(Boolean);
      return lines.slice(-n).join('\n');
    } catch {
      return '';
    }
  }

  function readFeedbackEntries() {
    const data = readJsonSafe(FEEDBACK_FILE, []);
    return Array.isArray(data) ? data : [];
  }

  function appendFeedbackEntry(entry) {
    const safeEntry = {
      ...entry,
      ...(typeof entry?.message === 'string' ? { message: redactSensitiveText(entry.message) } : {})
    };
    const list = readFeedbackEntries();
    list.push(safeEntry);
    if (list.length > 500) list.splice(0, list.length - 500);
    atomicWriteJson(FEEDBACK_FILE, list);
  }

  function readToolLog(limit = 200) {
    try {
      const raw = fs.readFileSync(TOOL_LOG_FILE, 'utf8');
      const lines = raw.split('\n').filter(Boolean);
      const parsed = [];
      for (const line of lines.slice(-Math.max(1, Math.min(1000, Number(limit) || 200)))) {
        try { parsed.push(JSON.parse(line)); } catch {}
      }
      return parsed;
    } catch {
      return [];
    }
  }

  function appendToolLog(entry) {
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      const safeEntry = { ...entry };
      if (typeof safeEntry.error === 'string') safeEntry.error = redactSensitiveText(safeEntry.error);
      if (typeof safeEntry.args === 'string') {
        let parsed = safeEntry.args;
        let parsedOk = false;
        for (let i = 0; i < 4; i++) {
          try {
            const next = JSON.parse(parsed);
            parsed = next;
            parsedOk = true;
            if (typeof next !== 'string') break;
          } catch {
            break;
          }
        }
        safeEntry.args = parsedOk
          ? JSON.stringify(redactSensitive(parsed))
          : redactSensitiveText(safeEntry.args);
      }
      fs.appendFileSync(TOOL_LOG_FILE, JSON.stringify(safeEntry) + '\n', 'utf8');
      const raw = fs.readFileSync(TOOL_LOG_FILE, 'utf8');
      const lines = raw.split('\n');
      if (lines.length > 2000) {
        fs.writeFileSync(TOOL_LOG_FILE, lines.slice(-2000).join('\n') + '\n', 'utf8');
      }
    } catch (error) {
      log('写入工具调用日志失败:', error?.message ?? error);
    }
  }

  return {
    knownAgentTokens,
    redactKnownTokensOnly,
    redactSensitiveText,
    redactSensitive,
    sanitizeToolArgs,
    log,
    appendActivity,
    readActivityTail,
    readFeedbackEntries,
    appendFeedbackEntry,
    readToolLog,
    appendToolLog
  };
}

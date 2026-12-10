// 桥接配置加载与持久化更新（R5-1：单一事实源收口）。
//
// 消除了 bridge.js 内 560+ 行手工重复的默认配置字面量：
//   - 默认值唯一来自 src/config-defaults.js（CONFIG_DEFAULTS）；
//   - 启动前经 validateConfig 做类型强校验（类型错误 fail-fast，未知键只告警）；
//   - 保留历史别名迁移（privates/group、imageReverseSearch.apiKey）、fail-closed 归一化
//     以及「先写盘成功再改内存」的配置更新契约。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { CONFIG_DEFAULTS } from '../config-defaults.js';
import { validateConfig, deepMerge, configSummary } from '../config-schema.js';
import { normalizePrivateMode } from '../pipeline/admission.js';
import { REACTION_EMOJIS } from '../emoji-react.js';
import { DEFAULT_MESSAGES as DEFAULT_ERROR_MESSAGES } from '../error-notifier.js';
import { DEFAULT_TTL_MS as JOIN_TTL_MS } from '../join-request.js';

export function readConfigJsonSafe(file, fallback, required = false) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch (error) {
    if (required) throw new Error(`配置文件读取/解析失败：${file}（${error?.message ?? error}）`);
    return fallback;
  }
}

function defaultAtomicWriteJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** 管理员 QQ（ownerQQ）规范化：空值=未设置；必须是安全正整数 QQ 号。 */
export function normalizeOwnerQQ(value) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  if (!s) return null;
  if (!/^\d+$/.test(s)) throw new Error('ownerQQ 必须是 QQ 号（正整数）');
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error('ownerQQ 必须是 QQ 号（正整数）');
  return n;
}

/** 白名单/黑名单值规范化：只接受纯数字 ID，非数组按空列表处理（fail-closed 由上层决定）。 */
export function normalizeIdList(value) {
  if (!Array.isArray(value)) return [];
  return value.map((v) => String(v).trim()).filter((v) => /^\d+$/.test(v));
}

/**
 * 加载并校验 config.json。
 * @param {{ root: string, configFile?: string, readJson?: Function }} opts
 * @returns {{ cfg: object, report: { warnings: string[], missing: number }, summary: object }}
 */
export function loadBridgeConfig({ root, configFile, readJson = readConfigJsonSafe } = {}) {
  const resolvedRoot = path.resolve(String(root || process.cwd()));
  const filePath = configFile || path.join(resolvedRoot, 'config.json');
  const file = readJson(filePath, null, true);
  if (!file || typeof file !== 'object' || Array.isArray(file)) {
    throw new Error(`配置格式错误：${filePath}`);
  }

  // 先做 schema 类型校验：类型错误直接拒绝启动并给出路径，未知键只告警。
  const validation = validateConfig(file);
  if (validation.errors.length) {
    const lines = validation.errors.slice(0, 10)
      .map((e) => `  - ${e.path}: 期望 ${e.expected}，实际 ${e.got}`);
    throw new Error(`配置校验失败（${validation.errors.length} 处）：\n${lines.join('\n')}`);
  }

  // 以 CONFIG_DEFAULTS 为唯一默认底座，替换掉仅用于生成模板的示例占位路径。
  const base = structuredClone(CONFIG_DEFAULTS);
  delete base.snowluma.launcherPath;
  delete base.snowluma.homeDir;
  base.socialV2.images.archiveDir = path.join(resolvedRoot, 'collected');
  base.socialV2.emojiReact.emojis = structuredClone(REACTION_EMOJIS);
  base.socialV2.errorNotice.messages = structuredClone(DEFAULT_ERROR_MESSAGES);
  base.socialV2.joinRequest.ttlMs = JOIN_TTL_MS;

  const cfg = deepMerge(base, structuredClone(file));
  const oldTts = file.socialV2?.tts;
  if (oldTts?.enabled === true && !Object.hasOwn(oldTts, 'provider')) cfg.socialV2.tts.provider = 'sovits';

  // 关键安全与历史兼容字段归一化（保持与旧 loadConfig 逐项一致）
  cfg.ownerQQ = normalizeOwnerQQ(file.ownerQQ);
  cfg.allow = {
    private: normalizeIdList(file.allow?.private ?? file.allow?.privates ?? []),
    groups: normalizeIdList(file.allow?.groups ?? file.allow?.group ?? []),
    privateMode: normalizePrivateMode(file.allow?.privateMode)
  };
  cfg.deny = {
    private: normalizeIdList(file.deny?.private ?? file.deny?.privates ?? []),
    groups: normalizeIdList(file.deny?.groups ?? file.deny?.group ?? [])
  };
  cfg.allowAllWhenEmpty = file.allowAllWhenEmpty === true;
  cfg.consoleAuth = file.consoleAuth !== false;
  cfg.plugins = {
    disabled: Array.isArray(file.plugins?.disabled)
      ? [...new Set(file.plugins.disabled.map((id) => String(id).trim()).filter(Boolean))]
      : []
  };

  if (!cfg.socialV2.images || typeof cfg.socialV2.images !== 'object') cfg.socialV2.images = {};
  if (cfg.socialV2.images.reverseSearchApiKey == null) cfg.socialV2.images.reverseSearchApiKey = '';
  // 旧配置迁移：SauceNAO key 现由 images 插件在 socialV2.images 命名空间保存。
  if (!cfg.socialV2.images.reverseSearchApiKey && cfg.imageReverseSearch?.apiKey) {
    cfg.socialV2.images.reverseSearchApiKey = cfg.imageReverseSearch.apiKey;
  }

  const report = {
    warnings: validation.warnings,
    missing: validation.missing.length
  };
  return {
    cfg,
    report,
    summary: configSummary(cfg)
  };
}

const FORBIDDEN_CONFIG_SEGMENTS = new Set(['.', '..', '__proto__', 'constructor', 'prototype']);

/**
 * 按点路径原子更新 config.json 并同步内存配置。
 * 写盘失败时绝不修改内存对象（防止“看似生效、重启丢失”）。
 */
export function writeConfigPath({
  configFile,
  cfg,
  dotted,
  value,
  readJson = readConfigJsonSafe,
  writeJson = defaultAtomicWriteJson
}) {
  const raw = String(dotted || '');
  if (!raw || raw.startsWith('.') || raw.endsWith('.') || raw.includes('..')) {
    throw new Error(`配置路径不合法：${dotted}`);
  }
  const segs = raw.split('.').filter(Boolean);
  if (!segs.length || segs.some((s) => FORBIDDEN_CONFIG_SEGMENTS.has(s) || /[\\/\s]/.test(s))) {
    throw new Error(`配置路径不合法：${dotted}`);
  }
  const disk = readJson(configFile, null, true);
  if (!disk || typeof disk !== 'object' || Array.isArray(disk)) {
    throw new Error(`配置文件结构损坏：${configFile}`);
  }
  let cur = disk;
  for (let i = 0; i < segs.length - 1; i++) {
    if (!cur[segs[i]] || typeof cur[segs[i]] !== 'object' || Array.isArray(cur[segs[i]])) {
      cur[segs[i]] = {};
    }
    cur = cur[segs[i]];
  }
  cur[segs[segs.length - 1]] = value;
  writeJson(configFile, disk);

  let mem = cfg;
  for (let i = 0; i < segs.length - 1; i++) {
    if (!mem[segs[i]] || typeof mem[segs[i]] !== 'object' || Array.isArray(mem[segs[i]])) {
      mem[segs[i]] = {};
    }
    mem = mem[segs[i]];
  }
  mem[segs[segs.length - 1]] = value;
  return true;
}

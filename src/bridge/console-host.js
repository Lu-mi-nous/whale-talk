// 控制台宿主装配（R4.7-final-4，从 bridge.js main() 抽出）。
//
// 职责边界：
// - 控制台自有静态配置（工具开关清单、凭据说明、缓存分组、TTS 默认值、表情清单、
//   敏感规则、错误文案）由本模块 import，bridge 不再为了控制台持有这些模块引用；
// - 控制台鉴权 token 的读取/生成（state/console-token）由本模块负责；
// - `createConsoleServer(createConsoleServices(...))` 只在这里调用。
//
// bridge 仍是运行态所有者：8 个领域对象里的 cfg、Maps/Sets、live getter/setter
// 都由 bridge 原样传入，本模块不复制、不缓存任何状态。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createConsoleServer } from '../console-server.js';
import { createConsoleServices } from '../console/composition.js';
import { TOOL_FLAGS, toolNamesOf, groupedToolFlags } from '../tool-flags.js';
import { CREDENTIAL_ITEMS, maskValue } from '../credentials-doc.js';
import { CACHE_GROUPS, humanBytes } from '../cache-manager.js';
import { DEFAULT_SOVITS_DIR, TTS_DEFAULT_PROBABILITY } from '../tts.js';
import { REACTION_EMOJIS } from '../emoji-react.js';
import { DEFAULT_MESSAGES as DEFAULT_ERROR_MESSAGES } from '../error-notifier.js';
import { SENSITIVE_RE } from '../sensitive.js';
import { humanSize } from '../group-files.js';

/** 控制台静态配置：不随运行态变化，由本模块持有。 */
const CONSOLE_STATIC_CONFIG = Object.freeze({
  CACHE_GROUPS,
  CREDENTIAL_ITEMS,
  DEFAULT_ERROR_MESSAGES,
  DEFAULT_SOVITS_DIR,
  REACTION_EMOJIS,
  SENSITIVE_RE,
  TOOL_FLAGS,
  TTS_DEFAULT_PROBABILITY,
  humanBytes,
  humanSize,
  maskValue
});

/** 控制台插件领域里由本模块补齐的只读工具清单函数。 */
const CONSOLE_PLUGIN_HELPERS = Object.freeze({ toolNamesOf, groupedToolFlags });

/**
 * 把 bridge 传入的 8 个领域源合并为控制台契约要求的 8 个领域对象。
 * 静态键只能由本模块提供，调用方不得重复声明（重复会覆盖静态实现，属于接线错误）。
 */
export function createBridgeConsoleDomains({
  config = {},
  sessions = {},
  messaging = {},
  social = {},
  media = {},
  context = {},
  plugins = {},
  operations = {}
} = {}) {
  for (const key of Object.keys(CONSOLE_STATIC_CONFIG)) {
    if (Object.prototype.hasOwnProperty.call(config, key)) {
      throw new Error(`控制台静态配置不得由 bridge 重复传入：${key}`);
    }
  }
  for (const key of Object.keys(CONSOLE_PLUGIN_HELPERS)) {
    if (Object.prototype.hasOwnProperty.call(plugins, key)) {
      throw new Error(`控制台插件辅助函数不得由 bridge 重复传入：${key}`);
    }
  }
  return {
    config: { ...CONSOLE_STATIC_CONFIG, ...config },
    sessions,
    messaging,
    social,
    media,
    context,
    plugins: { ...plugins, ...CONSOLE_PLUGIN_HELPERS },
    operations
  };
}

/** 控制台鉴权 token：未配置时自动生成并持久化到 state/console-token，避免默认无鉴权。 */
export function loadOrCreateConsoleToken(stateDir, { fileSystem = fs, randomBytes = crypto.randomBytes } = {}) {
  const tokenFile = path.join(stateDir, 'console-token');
  try {
    const existing = fileSystem.readFileSync(tokenFile, 'utf8').trim();
    if (existing) return existing;
  } catch {}
  const token = randomBytes(24).toString('hex');
  fileSystem.mkdirSync(path.dirname(tokenFile), { recursive: true });
  const tmp = `${tokenFile}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  fileSystem.writeFileSync(tmp, token, { encoding: 'utf8', mode: 0o600 });
  fileSystem.renameSync(tmp, tokenFile);
  return token;
}

/** 创建并启动本地控制台 HTTP 服务；返回 server 实例（与控制台原有语义一致）。 */
export function startBridgeConsole(domainSources = {}) {
  return createConsoleServer(createConsoleServices(createBridgeConsoleDomains(domainSources)));
}

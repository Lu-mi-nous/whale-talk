// 控制台宿主装配（src/bridge/console-host.js）行为测试。
//
// 覆盖：
// - 8 领域合并后仍满足 CONSOLE_DOMAIN_KEYS 闭包（静态配置与插件辅助函数由模块补齐）
// - bridge 传值按引用保留（cfg / Maps / live 不复制）
// - 静态键重复声明直接报错（防止两处真相源）
// - 控制台 token 的生成、复用、落盘位置
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createBridgeConsoleDomains,
  loadOrCreateConsoleToken,
  startBridgeConsole
} from '../src/bridge/console-host.js';
import {
  CONSOLE_DOMAINS,
  CONSOLE_DOMAIN_KEYS,
  assertConsoleDomainKeys
} from '../src/console/composition.js';

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  ok ? pass++ : fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};

// 用闭包里的虚拟值构造 8 个领域；静态配置和插件辅助函数留给模块补齐。
const placeholders = {};
for (const domain of CONSOLE_DOMAINS) {
  placeholders[domain] = {};
  for (const key of CONSOLE_DOMAIN_KEYS[domain]) {
    placeholders[domain][key] = `placeholder:${domain}:${key}`;
  }
}
const staticConfigKeys = ['CACHE_GROUPS', 'CREDENTIAL_ITEMS', 'DEFAULT_ERROR_MESSAGES', 'DEFAULT_SOVITS_DIR', 'REACTION_EMOJIS', 'SENSITIVE_RE', 'TOOL_FLAGS', 'TTS_DEFAULT_PROBABILITY', 'humanBytes', 'humanSize', 'maskValue'];
const staticPluginKeys = ['toolNamesOf', 'groupedToolFlags'];
for (const key of staticConfigKeys) delete placeholders.config[key];
for (const key of staticPluginKeys) delete placeholders.plugins[key];

const domains = createBridgeConsoleDomains(placeholders);
check('返回 8 个领域', CONSOLE_DOMAINS.every((d) => domains[d] && typeof domains[d] === 'object'));
check('静态配置由模块补齐', staticConfigKeys.every((k) => domains.config[k] !== undefined));
check('插件辅助函数由模块补齐', staticPluginKeys.every((k) => typeof domains.plugins[k] === 'function'));
check('TOOL_FLAGS 来自真实清单', Array.isArray(domains.config.TOOL_FLAGS) && domains.config.TOOL_FLAGS.length > 0
  && domains.config.TOOL_FLAGS.every((x) => x && typeof x.flag === 'string'));
check('CREDENTIAL_ITEMS 来自真实凭据说明', Array.isArray(domains.config.CREDENTIAL_ITEMS) && domains.config.CREDENTIAL_ITEMS.length > 0);
check('CACHE_GROUPS 来自真实缓存清单', Array.isArray(domains.config.CACHE_GROUPS) && domains.config.CACHE_GROUPS.length > 0);
check('运行时配置按引用保留', domains.config.cfg === placeholders.config.cfg
  && domains.config.log === placeholders.config.log);
check('sessions/messaging/social 等领域按引用直传', domains.sessions === placeholders.sessions
  && domains.messaging === placeholders.messaging && domains.social === placeholders.social
  && domains.media === placeholders.media && domains.context === placeholders.context
  && domains.operations === placeholders.operations);
check('插件运行时字段保留', domains.plugins.pluginHost === placeholders.plugins.pluginHost
  && domains.plugins.taskService === placeholders.plugins.taskService);

let compositionOk = false;
try {
  const result = assertConsoleDomainKeys(domains);
  compositionOk = result.domains === 8 && result.keys === Object.values(CONSOLE_DOMAIN_KEYS).reduce((n, keys) => n + keys.length, 0);
} catch (error) {
  console.log('  composition error:', error.message);
}
check('合并结果满足控制台领域键闭包', compositionOk);

let duplicateConfig = false;
try {
  createBridgeConsoleDomains({ ...placeholders, config: { ...placeholders.config, TOOL_FLAGS: [] } });
} catch (error) {
  duplicateConfig = /静态配置不得由 bridge 重复传入/.test(error.message);
}
check('静态配置重复声明报错', duplicateConfig);

let duplicatePlugin = false;
try {
  createBridgeConsoleDomains({ ...placeholders, plugins: { ...placeholders.plugins, toolNamesOf: () => [] } });
} catch (error) {
  duplicatePlugin = /插件辅助函数不得由 bridge 重复传入/.test(error.message);
}
check('插件辅助函数重复声明报错', duplicatePlugin);

check('startBridgeConsole 导出为函数', typeof startBridgeConsole === 'function');

// token：首次生成 48 位 hex、写 state/console-token、第二次复用、不覆盖已有文件。
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-console-host-'));
try {
  const tokenFile = path.join(tmp, 'console-token');
  const first = loadOrCreateConsoleToken(tmp);
  check('首次生成 48 位 hex token', /^[0-9a-f]{48}$/.test(first));
  check('token 落盘到 state/console-token', fs.readFileSync(tokenFile, 'utf8') === first);
  const second = loadOrCreateConsoleToken(tmp);
  check('第二次读取同一 token', second === first);
  fs.writeFileSync(tokenFile, '  existing-token  ');
  check('已有 token 直接复用并 trim', loadOrCreateConsoleToken(tmp) === 'existing-token');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n✅ ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);

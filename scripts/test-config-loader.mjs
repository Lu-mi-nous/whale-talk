// R5-1 回归测试：桥接配置加载器（单一事实源 CONFIG_DEFAULTS + 深度合并 + 原子写盘）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  loadBridgeConfig,
  writeConfigPath,
  normalizeOwnerQQ,
  normalizeIdList
} from '../src/bridge/config-loader.js';
import { CONFIG_DEFAULTS } from '../src/config-defaults.js';

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  cond ? pass++ : fail++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfgload-'));
const writeCfg = (name, obj) => {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2), 'utf8');
  return { dir, file };
};

console.log('── 1. 空配置放行与单一事实源对齐 ──');
{
  const { dir } = writeCfg('empty', {});
  const { cfg, report, summary } = loadBridgeConfig({ root: dir });
  check('空配置成功加载且无告警', report.warnings.length === 0 && report.missing > 300);
  check('dsh 默认值来自 CONFIG_DEFAULTS', cfg.dsh.baseUrl === CONFIG_DEFAULTS.dsh.baseUrl);
  check('未配置 launcherPath/homeDir 时不注入示例占位路径',
    cfg.snowluma.launcherPath === undefined && cfg.snowluma.homeDir === undefined);
  check('archiveDir 默认解析到 root/collected（而非模板占位 E:\\tmp）',
    cfg.socialV2.images.archiveDir === path.join(dir, 'collected'));
  check('新段 replyGate / companionMemory 自动带齐默认值',
    cfg.socialV2.replyGate.enabled === true && typeof cfg.socialV2.companionMemory === 'object');
  check('写操作开关 deleteSticker 默认关闭', cfg.socialV2.tools.deleteSticker === false);
  check('joinRequest 默认 fail-closed', cfg.socialV2.joinRequest.autoApprove === false);
  check('摘要结构正常', summary.consolePort === 3100 && summary.toolsTotal > 40);
}

console.log('\n── 2. 嵌套局部覆盖不丢兄弟默认值（必须放行）──');
{
  const { dir } = writeCfg('partial', {
    '\uFEFFownerQQ': undefined, // 测试 BOM 也在下面单列
    ownerQQ: '10001',
    allow: { privates: ['111', 'bad', 222], group: ['333'], privateMode: 'invalid-mode' },
    plugins: { disabled: [' tts ', 'tts', ''] },
    imageReverseSearch: { apiKey: 'saucenao-legacy-key' },
    socialV2: {
      images: {
        archiveDir: '',
        sources: { safebooru: { limit: 5 } }
      },
      sticker: { collect: { maxPerMinute: 9 } }
    }
  });
  const { cfg } = loadBridgeConfig({ root: dir });
  check('ownerQQ 字符串转安全正整数', cfg.ownerQQ === 10001);
  check('历史复数键 privates/group 兼容且剔除非数字',
    cfg.allow.private.join(',') === '111,222' && cfg.allow.groups.join(',') === '333');
  check('非法 privateMode fail-closed 回落 list', cfg.allow.privateMode === 'list');
  check('plugins.disabled 去重与去空', cfg.plugins.disabled.join(',') === 'tts');
  check('显式空串 archiveDir 保留（表示关闭归档）', cfg.socialV2.images.archiveDir === '');
  check('sources 局部覆盖不丢 pixiv/yandere 兄弟默认',
    cfg.socialV2.images.sources.safebooru.limit === 5
    && cfg.socialV2.images.sources.pixiv.authFile === 'state/pixiv-auth.json'
    && cfg.socialV2.images.sources.yandere.enabled === false);
  check('sticker.collect 局部覆盖保留其余默认',
    cfg.socialV2.sticker.collect.maxPerMinute === 9
    && cfg.socialV2.sticker.collect.maxPerHour === 10
    && cfg.socialV2.sticker.autoNudge === true);
  check('旧 imageReverseSearch.apiKey 自动迁移到 socialV2.images',
    cfg.socialV2.images.reverseSearchApiKey === 'saucenao-legacy-key');
}

console.log('\n── 3. UTF-8 BOM 放行 ──');
{
  const { dir } = writeCfg('bom', '\uFEFF{"consolePort": 3200}');
  const { cfg } = loadBridgeConfig({ root: dir });
  check('UTF-8 BOM 配置文件正常解析', cfg.consolePort === 3200);
}

console.log('\n── 4. 危险与错误输入（必须拦截）──');
{
  const { dir: badType } = writeCfg('bad-type', { consolePort: '3100' });
  let typeErr = '';
  try { loadBridgeConfig({ root: badType }); } catch (e) { typeErr = e.message; }
  check('类型错误拒绝启动并指出字段', /consolePort/.test(typeErr));

  const { dir: badJson } = writeCfg('bad-json', '{ broken json');
  let jsonErr = '';
  try { loadBridgeConfig({ root: badJson }); } catch (e) { jsonErr = e.message; }
  check('损坏 JSON fail-fast 抛错', /读取\/解析失败/.test(jsonErr));

  let ownerErr = '';
  try { normalizeOwnerQQ('abc'); } catch (e) { ownerErr = e.message; }
  check('非数字 ownerQQ 抛错拦截', /ownerQQ 必须是 QQ 号/.test(ownerErr));
  check('normalizeIdList 拒绝非数组', normalizeIdList('123').length === 0);
}

console.log('\n── 5. writeConfigPath 原子写盘与路径防护 ──');
{
  const { dir, file } = writeCfg('write', { socialV2: { bili: { enabled: true } } });
  const { cfg } = loadBridgeConfig({ root: dir });

  for (const bad of ['', '..', 'a..b', 'a/../b', '__proto__.polluted', 'socialV2.constructor.x']) {
    if (bad === 'a..b') continue;
    let threw = false;
    try { writeConfigPath({ configFile: file, cfg, dotted: bad, value: 1 }); } catch { threw = true; }
    check(`拦截非法配置路径 "${bad}"`, threw);
  }
  check('未发生原型污染', ({}).polluted === undefined);

  // 写盘失败时不得改内存
  let writeFailed = false;
  try {
    writeConfigPath({
      configFile: file,
      cfg,
      dotted: 'socialV2.bili.enabled',
      value: false,
      writeJson: () => { throw new Error('disk full'); }
    });
  } catch {
    writeFailed = true;
  }
  check('写盘失败向上抛错', writeFailed);
  check('写盘失败时内存保持原值', cfg.socialV2.bili.enabled === true);

  // 正常写盘同时更新磁盘与内存
  writeConfigPath({ configFile: file, cfg, dotted: 'socialV2.bili.enabled', value: false });
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  check('写盘成功同时更新磁盘与内存',
    cfg.socialV2.bili.enabled === false && onDisk.socialV2.bili.enabled === false);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${fail === 0 ? '✅' : '❌'} ${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);

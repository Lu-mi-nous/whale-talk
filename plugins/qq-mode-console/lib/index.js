// QQ 桥接模式控制台（host 插件，仅注册 settings 命名空间）。
//
// DSH 0.1 通过 ctx.settings.register 暴露 `qq-mode`；DSH 0.2 改用插件 Config
// 自动生成设置表单（入口 id 为 qq-mode-console）。当前唯一模式是鲸语模式。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import z from '@deepseek-ai/schemastery';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIAG = path.join(__dirname, '..', '..', '..', 'state', 'qq-mode-plugin.log');

function diag(msg) {
  try {
    fs.mkdirSync(path.dirname(DIAG), { recursive: true });
    fs.appendFileSync(DIAG, `[${new Date().toISOString()}] ${msg}\n`);
  } catch {}
}

export const name = 'qq-mode-console';
export const inject = ['settings'];

export const QQMODE_NAMESPACE = 'qq-mode';

export const QqModeSchema = z.object({
  mode: z.string().default('whale').description('当前唯一模式：whale（鲸语模式）').volatile(),
  ownerQQ: z.string().default('').description('管理员 QQ（ownerQQ）；留空表示不通过 DSH 设置覆盖 config.json').volatile(),
});

// DSH 0.2 Loader 读取 Config 生成设置表单；旧的 settings.register 路径继续兼容。
export const Config = QqModeSchema;

export function apply(ctx, config = {}) {
  diag(`apply called, settings=${typeof ctx.settings} inject=${JSON.stringify(ctx._inject)}`);
  try {
    const settings = ctx.settings;
    if (!settings || typeof settings.register !== 'function') {
      diag('DSH 0.2 mode: Config form is managed by loader; no settings.register');
      return;
    }
    const scope = settings.register(QQMODE_NAMESPACE, QqModeSchema, {
      base: { mode: 'whale' },
      applies: 'live'
    });
    diag(`registered ${QQMODE_NAMESPACE} scope=${typeof scope}`);
    console.log(`[qq-mode-console] active (namespace=${QQMODE_NAMESPACE})`);
  } catch (error) {
    if (/already registered/i.test(String(error?.message ?? error))) {
      diag(`qq-mode namespace already registered, skip`);
      return;
    }
    diag(`register threw: ${error?.stack ?? error}`);
    throw error;
  }
}

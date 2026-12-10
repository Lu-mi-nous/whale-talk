import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { createJsonStore } from '../../../src/plugin-api/storage.js';

const coord = z.object({
  x: z.number().int().min(4).max(1916),
  y: z.number().int().min(4).max(1076)
});

const benchSlotSchema = coord.extend({
  slot: z.number().int().min(1).max(12),
  label: z.string().max(32).optional()
});

const boardTileSchema = coord.extend({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/),
  lane: z.enum(['front', 'back']),
  facing: z.enum(['up', 'down', 'left', 'right']).default('right'),
  priority: z.number().int().min(0).max(100).default(50),
  blocksGround: z.boolean().optional(),
  deployable: z.boolean().optional(),
  meleeOnly: z.boolean().optional(),
  note: z.string().max(40).optional()
});

const buttonsSchema = z.object({
  upgrade: coord.optional(),
  refresh: coord.optional(),
  toggleShop: coord.optional(),
  ready: coord.optional()
}).default({});

const layoutFields = {
  benchSlots: z.array(benchSlotSchema).max(12).default([]),
  boardTiles: z.array(boardTileSchema).max(80).default([])
};

const profileSchema = z.object({
  mode: z.enum(['express', 'alliance']).default('express'),
  resolution: z.object({
    width: z.literal(1920),
    height: z.literal(1080)
  }).default({ width: 1920, height: 1080 }),
  collapseShopBeforeDeploy: z.boolean().default(true),
  ...layoutFields,
  openShop: z.object(layoutFields).superRefine(validateLayout).optional(),
  buttons: buttonsSchema
}).superRefine(validateLayout);

function validateLayout(value, ctx) {
  if (new Set(value.benchSlots.map(s => s.slot)).size !== value.benchSlots.length) {
    ctx.addIssue({ code: 'custom', path: ['benchSlots'], message: '整备区槽位编号不唯一' });
  }
  if (new Set(value.boardTiles.map(t => t.id)).size !== value.boardTiles.length) {
    ctx.addIssue({ code: 'custom', path: ['boardTiles'], message: '棋盘地块编号不唯一' });
  }
}

export function getDeploymentLayout(calibration, shopOpen) {
  return shopOpen && calibration?.openShop ? calibration.openShop : calibration;
}

const storeSchema = z.object({
  activeProfile: z.string().min(1).max(64).default('express-default'),
  profiles: z.record(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), profileSchema).default({})
});

export function defaultCalibrationStore() {
  return {
    activeProfile: 'express-default',
    profiles: {
      'express-default': {
        mode: 'express',
        resolution: { width: 1920, height: 1080 },
        collapseShopBeforeDeploy: true,
        benchSlots: [],
        boardTiles: [],
        buttons: {}
      }
    }
  };
}

export function parseCalibrationProfile(raw) {
  return profileSchema.parse(raw);
}

export function parseCalibrationData(raw) {
  return storeSchema.parse(raw);
}

export function createCalibrationStore({ file, log = () => {} }) {
  const store = createJsonStore({
    file,
    version: 1,
    defaults: defaultCalibrationStore,
    reloadOnMtime: true,
    log
  });

  function readAll() {
    const raw = store.read();
    const parsed = storeSchema.safeParse(raw);
    return parsed.success ? parsed.data : defaultCalibrationStore();
  }

  function getProfile(name) {
    const data = readAll();
    const key = name || data.activeProfile;
    return data.profiles[key] ?? null;
  }

  function saveProfile(name, profile, { activate = false } = {}) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(name ?? ''))) {
      throw new TypeError('校准配置名只能包含字母、数字、下划线和连字符');
    }
    const valid = parseCalibrationProfile(profile);
    store.update(draft => {
      const current = storeSchema.safeParse(draft).success ? draft : defaultCalibrationStore();
      current.profiles[name] = valid;
      if (activate) current.activeProfile = name;
      return current;
    });
    return valid;
  }

  return { file, readAll, getProfile, saveProfile };
}

/**
 * 汇总实机截屏与 OCR 的诊断视图，便于快速核对坐标、裁剪框与未匹配商店槽位。
 */
export function inspectFrame(frame, ocr, view) {
  const lines = Array.isArray(ocr?.lines) ? ocr.lines : [];
  const keywordPattern = /(?:极速|同盟|联合|准备|就绪|刷新|冻结|升级|收起|展开|购买|放置|休息|策略|机变|胜利|失败|结算|返回|确认)/;
  const keywords = [];
  for (const line of lines) {
    const words = Array.isArray(line?.words) ? line.words : [];
    const joined = words.map(w => String(w.text ?? '')).join('').replace(/\s+/g, '');
    if (!joined || !keywordPattern.test(joined)) continue;
    const minX = Math.min(...words.map(w => w.x));
    const minY = Math.min(...words.map(w => w.y));
    const maxX = Math.max(...words.map(w => w.x + w.width));
    const maxY = Math.max(...words.map(w => w.y + w.height));
    keywords.push({
      text: joined,
      x: Math.round(minX),
      y: Math.round(minY),
      width: Math.round(maxX - minX),
      height: Math.round(maxY - minY),
      cx: Math.round((minX + maxX) / 2),
      cy: Math.round((minY + maxY) / 2)
    });
  }
  return {
    capturedAt: frame?.capturedAt ?? Date.now(),
    resolution: { width: frame?.width ?? 0, height: frame?.height ?? 0 },
    angle: Number(ocr?.angle ?? 0),
    crops: ocr?.crops ?? {},
    view,
    keywords,
    lineCount: lines.length,
    sampleLines: lines.slice(0, 40).map(line => line.text)
  };
}

/**
 * 仅在显式请求时保存诊断样本（用于离线标定和回归测试，不作为默认行为）。
 */
export function saveDiagnosticSample({ baseDir, tag = 'sample', frame, ocr, summary }) {
  const safeTag = String(tag || 'sample').replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 32) || 'sample';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(baseDir, `${stamp}-${safeTag}`);
  fs.mkdirSync(dir, { recursive: true });
  if (frame?.jpeg) {
    fs.writeFileSync(path.join(dir, 'frame.jpg'), Buffer.from(frame.jpeg, 'base64'));
  }
  fs.writeFileSync(path.join(dir, 'ocr.json'), JSON.stringify(ocr ?? {}, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify(summary ?? {}, null, 2) + '\n', 'utf8');
  return dir;
}

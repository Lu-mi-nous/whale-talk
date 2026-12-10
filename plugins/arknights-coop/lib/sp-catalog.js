import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createJsonStore } from '../../../src/plugin-api/storage.js';
import { parsePrtsCovenantWikitext } from './prts-lookup.js';

const PRTS_API = 'https://prts.wiki/api.php';
const PRTS_RULES_PAGE = '卫戍协议·规程/PRTS盟约记录';

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function professionToRole(profession, position) {
  if (position === 'MELEE' || ['WARRIOR', 'TANK', 'PIONEER'].includes(profession)) return 'front';
  if (['MEDIC', 'SUPPORT'].includes(profession)) return 'support';
  return 'damage';
}

function stripPrtsMarkup(raw) {
  return String(raw ?? '')
    .replace(/\{\{修正lite\|([^|}]*)[^}]*\}\}/gi, '$1')
    .replace(/\{\{color\|[^|}]+\|([^}]+)\}\}/gi, '$1')
    .replace(/\{\{术语\|[^|}]+\|([^}]+)\}\}/gi, '$1')
    .replace(/\{\{[^}]+\}\}/g, '')
    .replace(/\[\[(?:[^|\]]+\|)?([^\]]+)\]\]/g, '$1')
    .replace(/<br\s*\/?>/gi, '；')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 从 PRTS 盟约效果文本中提取常见数值成长公式（如 +(23+0.9×层数)% 或 (40+0.3×层数)%）。
 */
export function extractBondFormula(effectText) {
  const text = String(effectText ?? '');
  const match = text.match(/([+-]?\s*)\(\s*(\d+(?:\.\d+)?)\s*\+\s*(\d+(?:\.\d+)?)\s*[×xX*]\s*层数\s*\)\s*(%?)/);
  if (!match) return null;
  return {
    sign: match[1].trim() || '+',
    base: Number(match[2]),
    perStack: Number(match[3]),
    unit: match[4] || '',
    raw: match[0]
  };
}

/**
 * 解析 PRTS 干员数据库 wikitext 中的 {{卫戍协议/参战干员|...}}，用于无本地仓库时的兜底补充。
 */
export function parsePrtsOperatorsWikitext(wikitext) {
  const operators = {};
  if (!wikitext) return operators;
  const pattern = /\{\{卫戍协议\/参战干员\|([^\n}]+(?:\{\{[^}]+\}\}[^\n}]*)*)\}\}/g;
  for (const match of wikitext.matchAll(pattern)) {
    const body = match[1];
    const readField = key => {
      const re = new RegExp(`(?:^|\\|)${key}=([^|]*(?:\\{\\{[^}]+\\}\\}[^|]*)*)`);
      const m = body.match(re);
      return m ? stripPrtsMarkup(m[1]) : '';
    };
    const name = readField('干员');
    if (!name) continue;
    const bonds = [readField('盟约1'), readField('盟约2'), readField('盟约3')].filter(Boolean);
    const traitType = readField('特质类型');
    const trait1 = readField('特质1');
    const trait2 = readField('特质2');
    operators[name] = { name, bonds, traitType, trait1, trait2 };
  }
  return operators;
}

/**
 * 自动定位 Stronghold-Protocol 仓库中的最新版本数据目录（优先 act3autochess-v3_1 等最高版本号）。
 */
export function findStrongholdDataDir(preferredDir = '') {
  const candidates = [];
  if (preferredDir) candidates.push(preferredDir);
  if (process.env.STRONGHOLD_PROTOCOL_DATA) candidates.push(process.env.STRONGHOLD_PROTOCOL_DATA);
  const home = os.homedir();
  candidates.push(
    path.join(home, 'Desktop', 'Stronghold-Protocol', 'data'),
    path.join(home, 'Documents', 'Stronghold-Protocol', 'data'),
    'C:/Users/you/Desktop/Stronghold-Protocol/data'
  );

  for (const base of candidates) {
    if (!base || !fs.existsSync(base)) continue;
    // 如果传入的本身就是某个版本目录（直接含 chess.json 且非多版本根）
    const versionsDir = path.join(base, 'versions');
    if (fs.existsSync(versionsDir) && fs.statSync(versionsDir).isDirectory()) {
      const dirs = fs.readdirSync(versionsDir)
        .filter(name => fs.statSync(path.join(versionsDir, name)).isDirectory())
        .filter(name => fs.existsSync(path.join(versionsDir, name, 'chess.json')))
        .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
      if (dirs.length) {
        return { dir: path.join(versionsDir, dirs[0]), version: dirs[0], source: 'stronghold-repo' };
      }
    }
    if (fs.existsSync(path.join(base, 'chess.json')) && fs.existsSync(path.join(base, 'bonds.json'))) {
      return { dir: base, version: path.basename(base), source: 'stronghold-repo' };
    }
  }
  return null;
}

const STAGE_TILE_ID_MAP = Object.freeze({
  'act3autochess_m01': {
    '0,1': 'b_left_top',
    '1,1': 'b_left_mid',
    '2,1': 'b_left_bot',
    '0,2': 'g_top_1',
    '1,2': 'g_mid_2',
    '2,2': 'g_mid_1',
    '3,2': 'g_choke_1',
    '3,1': 'g_choke_2',
    '1,4': 'wall_mid',
    '1,5': 'g_wall_right',
    '2,5': 'g_open_right',
    '0,6': 'g_right_top',
    '2,6': 'g_right_mid',
    '3,6': 'g_right_bot'
  }
});

function cellMetaFromStage(ch, tileDef, device) {
  if (device?.role === 'crate') return { kind: 'wall', label: '箱', deployable: false, groundPassable: false, device: device.name || '阻隔工事' };
  if (device?.role === 'platform') return { kind: 'back', label: '台', deployable: true, groundPassable: false, device: device.name || '射击台' };
  if (device?.role === 'blower') return { kind: 'wall', label: '风', deployable: false, groundPassable: false, device: device.name || '源石流' };
  if (ch === 'E') return { kind: 'blue', label: '蓝门', deployable: false, groundPassable: true };
  if (ch === 'S') return { kind: 'red', label: '红门', deployable: false, groundPassable: true };
  if (ch === 'h') return { kind: 'back', label: '高', deployable: true, groundPassable: false };
  if (ch === 'b') return { kind: 'fence', label: '围', deployable: true, groundPassable: false };
  if (ch === 'f' || ch === 'p') return { kind: 'floor', label: '禁', deployable: false, groundPassable: true };
  if (ch === 'r') return { kind: 'front', label: '地', deployable: true, groundPassable: true };
  if (ch === 'i') return { kind: 'front', label: '源', deployable: true, groundPassable: true };
  if (ch === 'm') return { kind: 'front', label: '沼', deployable: true, groundPassable: true };
  if (ch === 'w') return { kind: 'front', label: '草', deployable: true, groundPassable: true };
  if (ch === 'z') return { kind: 'front', label: '速', deployable: true, groundPassable: true };
  const buildable = tileDef?.buildable && tileDef.buildable !== 'NONE';
  return {
    kind: buildable ? (tileDef.height === 'HIGH' ? 'back' : 'front') : 'wall',
    label: buildable ? (tileDef.height === 'HIGH' ? '高' : '地') : '石',
    deployable: Boolean(buildable),
    groundPassable: Boolean(tileDef?.groundPassable)
  };
}

function summarizeStage(stage) {
  const rows = Array.isArray(stage.rows) ? stage.rows : [];
  const tiles = stage.tiles ?? {};
  const devicesByPos = new Map();
  for (const d of (stage.devices ?? [])) {
    if (Array.isArray(d?.pos) && d.pos.length >= 2) {
      devicesByPos.set(`${d.pos[0]},${d.pos[1]}`, { key: d.key, name: d.name, role: d.role });
    }
  }
  const knownIds = STAGE_TILE_ID_MAP[stage.id] ?? {};
  // 卫戍协议玩家半区固定为官方棋盘 rows[12..9] × cols[2..10]（4 行 × 9 列），row 8 为 5 格装备区
  const playerBoard = [];
  if (rows.length >= 13 && String(rows[9] ?? '').length >= 11) {
    for (let gridRow = 0; gridRow < 4; gridRow++) {
      const rawRow = 12 - gridRow;
      const line = String(rows[rawRow] ?? '');
      const rowCells = [];
      for (let gridCol = 0; gridCol < 9; gridCol++) {
        const rawCol = 2 + gridCol;
        const ch = line[rawCol] ?? '#';
        const dev = devicesByPos.get(`${rawRow},${rawCol}`) ?? null;
        const meta = cellMetaFromStage(ch, tiles[ch], dev);
        rowCells.push({
          ...meta,
          char: ch,
          rawPos: [rawRow, rawCol],
          id: knownIds[`${gridRow},${gridCol}`] ?? `r${rawRow}_c${rawCol}`
        });
      }
      playerBoard.push(rowCells);
    }
  }
  const equipRow = String(rows[8] ?? '').slice(2, 11);
  const equipSlots = [...equipRow].filter(ch => ch === 'A').length || 5;

  let ground = 0;
  let high = 0;
  const redGates = [];
  const blueGates = [];
  for (let r = 0; r < playerBoard.length; r++) {
    for (let c = 0; c < playerBoard[r].length; c++) {
      const cell = playerBoard[r][c];
      if (cell.kind === 'front') ground++;
      else if (cell.kind === 'back' || cell.kind === 'fence') high++;
      else if (cell.kind === 'red') redGates.push([c, r]);
      else if (cell.kind === 'blue') blueGates.push([c, r]);
    }
  }
  return {
    id: stage.id,
    name: stage.name,
    size: [playerBoard.length || 4, playerBoard[0]?.length || 9],
    modes: stage.modes ?? [],
    groundCount: ground,
    highCount: high,
    redGates,
    blueGates,
    equipSlots,
    playerBoard,
    deployTiles: stage.deployTiles?.normal ?? null
  };
}

/**
 * 依据当前模式与线索自动识别所属卫戍协议官方地图（优先返回 Stronghold-Protocol 仓库中的精准网格）。
 */
export function resolveStageForMatch({ catalog = null, mode = 'express', stageId = null, terrainHints = [] } = {}) {
  const stages = catalog?.stages ?? {};
  if (stageId && stages[stageId]?.playerBoard?.length) return stages[stageId];
  const all = Object.values(stages).filter(s => Array.isArray(s?.playerBoard) && s.playerBoard.length > 0);
  if (!all.length) return null;
  if (mode === 'express') {
    const expressStage = all.find(s => Array.isArray(s.modes) && s.modes.includes('mode_training_2'));
    if (expressStage) return expressStage;
  }
  const joinedHints = (Array.isArray(terrainHints) ? terrainHints : [terrainHints]).filter(Boolean).join(' ');
  if (joinedHints) {
    const byName = all.find(s => joinedHints.includes(s.id) || (s.name && joinedHints.includes(s.name.replace(/\(.*\)$/, ''))));
    if (byName) return byName;
  }
  return stages.act3autochess_m01 ?? all[0];
}

function compactGarrison(garrison, bondIdToName) {
  if (!garrison) return null;
  const bbStr = garrison.bbStr ?? {};
  const targetBondIds = String(bbStr.bond || bbStr.bond_id || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  const targetBonds = targetBondIds.map(id => bondIdToName.get(id) || id);
  return {
    id: garrison.garrisonId,
    eventType: garrison.eventType || '',
    effectType: garrison.effectType || '',
    conditionKey: bbStr.conditionkey || '',
    dir: bbStr.dir || '',
    addMethod: bbStr.add_method || '',
    targetBonds,
    bb: garrison.bb ?? {},
    desc: garrison.desc || ''
  };
}

/**
 * 从 Stronghold-Protocol 仓库数据目录构建紧凑的结构化本地数据库。
 */
export function buildCatalogFromRepo(dataDir, version = 'unknown') {
  const bondsRaw = readJson(path.join(dataDir, 'bonds.json'));
  const chessRaw = readJson(path.join(dataDir, 'chess.json'));
  const garrisonsRaw = readJson(path.join(dataDir, 'garrisons.json'));
  const stagesRaw = fs.existsSync(path.join(dataDir, 'stages.json')) ? readJson(path.join(dataDir, 'stages.json')) : {};
  const bandsRaw = fs.existsSync(path.join(dataDir, 'bands.json')) ? readJson(path.join(dataDir, 'bands.json')) : {};
  const itemsRaw = fs.existsSync(path.join(dataDir, 'items.json')) ? readJson(path.join(dataDir, 'items.json')) : {};
  const configRaw = fs.existsSync(path.join(dataDir, 'config.json')) ? readJson(path.join(dataDir, 'config.json')) : {};

  const bondIdToName = new Map();
  const bonds = {};
  for (const b of Object.values(bondsRaw)) {
    bondIdToName.set(b.bondId, b.name);
    bonds[b.name] = {
      id: b.bondId,
      name: b.name,
      isCore: Boolean(b.isCore),
      activeCount: Number(b.activeCount) || (b.isCore ? 3 : 2),
      thresholds: Array.isArray(b.thresholds) && b.thresholds.length ? b.thresholds : [Number(b.activeCount) || 2],
      countsHand: Boolean(b.countsHand),
      noStack: Boolean(b.noStack),
      layerMilestones: Array.isArray(b.layerMilestones) ? b.layerMilestones : [],
      desc: String(b.desc ?? '').replace(/\s+/g, ' ').trim(),
      formula: null,
      prtsEffect: ''
    };
  }

  // 合并同干员的普通(_a)与精锐化(_b)棋子记录
  const byName = new Map();
  for (const c of Object.values(chessRaw)) {
    if (!c?.name || c.visible === false || c.isHidden === true) continue;
    const prev = byName.get(c.name) ?? {
      name: c.name,
      baseId: c.baseId || c.chessId,
      tier: Number(c.tier) || 1,
      price: Number(c.price) || Number(c.tier) || 2,
      sellPrice: Math.max(1, Math.floor((Number(c.price) || 2) / 2)),
      position: c.position || 'RANGED',
      role: professionToRole(c.profession, c.position),
      profession: c.profession || '',
      subProfession: c.subProfessionName || '',
      rarity: Number(c.rarity) || 4,
      bonds: (c.bonds ?? []).map(id => bondIdToName.get(id) || id),
      garrisonsNormal: [],
      garrisonsGolden: []
    };
    const compacted = (c.garrisonIds ?? [])
      .map(id => compactGarrison(garrisonsRaw[id], bondIdToName))
      .filter(Boolean);
    if (c.isGolden) {
      prev.garrisonsGolden = compacted;
      if (Number.isFinite(Number(c.sellPrice))) prev.goldenSellPrice = Number(c.sellPrice);
    } else {
      prev.baseId = c.chessId || prev.baseId;
      prev.tier = Number(c.tier) || prev.tier;
      prev.price = Number(c.price) || prev.price;
      prev.sellPrice = Number.isFinite(Number(c.sellPrice)) ? Number(c.sellPrice) : Math.max(1, prev.price - 1);
      prev.position = c.position || prev.position;
      prev.role = professionToRole(c.profession, c.position);
      prev.bonds = (c.bonds ?? []).map(id => bondIdToName.get(id) || id);
      prev.garrisonsNormal = compacted;
    }
    byName.set(c.name, prev);
  }
  const operators = Object.fromEntries(byName.entries());

  const items = {};
  for (const it of Object.values(itemsRaw)) {
    if (!it?.name || it.isGolden) continue;
    items[it.name] = {
      id: it.id,
      name: it.name,
      tier: Number(it.tier) || 1,
      price: Number(it.price) || 1,
      itemType: it.itemType || 'EQUIP',
      giveBond: it.giveBondId ? (bondIdToName.get(it.giveBondId) || it.giveBondId) : null,
      requiresBond: it.requiresBondId ? (bondIdToName.get(it.requiresBondId) || it.requiresBondId) : null,
      desc: String(it.desc ?? '').replace(/\s+/g, ' ').trim()
    };
  }

  const bands = {};
  for (const band of Object.values(bandsRaw)) {
    if (!band?.name) continue;
    bands[band.name] = {
      id: band.bandId,
      name: band.name,
      effectName: band.effectName || '',
      totalHp: Number(band.totalHp) || 20,
      desc: String(band.desc ?? '').replace(/\s+/g, ' ').trim(),
      buffs: Array.isArray(band.buffs) ? band.buffs : [],
      params: band.params ?? {}
    };
  }

  const stages = {};
  for (const st of Object.values(stagesRaw)) {
    if (!st?.id) continue;
    stages[st.id] = summarizeStage(st);
  }

  return {
    version,
    seasonName: configRaw.seasonName || version,
    updatedAt: Date.now(),
    source: 'stronghold-repo',
    bonds,
    operators,
    items,
    bands,
    stages
  };
}

/**
 * 将 PRTS 盟约数值公式（如 +(23+0.9×层数)%）和干员特质文本叠加到 catalog 上。
 */
export function mergePrtsIntoCatalog(catalog, prtsWikitext) {
  if (!prtsWikitext) return catalog;
  const { covenants } = parsePrtsCovenantWikitext(prtsWikitext);
  const prtsOps = parsePrtsOperatorsWikitext(prtsWikitext);
  const nextBonds = { ...(catalog.bonds ?? {}) };
  for (const [name, cov] of Object.entries(covenants)) {
    const existing = nextBonds[name] ?? {
      id: name,
      name,
      isCore: cov.required >= 3,
      activeCount: cov.required,
      thresholds: cov.required >= 3 ? [3, 6] : [2, 3],
      countsHand: ['远见', '奇迹', '投资人'].includes(name),
      noStack: ['调和', '协防干员', '独行', '绝技'].includes(name),
      layerMilestones: [],
      desc: cov.effect
    };
    nextBonds[name] = {
      ...existing,
      prtsEffect: cov.effect,
      formula: extractBondFormula(cov.effect) ?? existing.formula ?? null
    };
  }
  const nextOps = { ...(catalog.operators ?? {}) };
  for (const [name, pOp] of Object.entries(prtsOps)) {
    if (nextOps[name]) {
      nextOps[name] = {
        ...nextOps[name],
        prtsTrait1: pOp.trait1 || nextOps[name].prtsTrait1 || '',
        prtsTrait2: pOp.trait2 || nextOps[name].prtsTrait2 || ''
      };
    } else {
      nextOps[name] = {
        name,
        baseId: `prts_${name}`,
        tier: 1,
        price: 2,
        sellPrice: 1,
        position: 'RANGED',
        role: 'damage',
        profession: '',
        subProfession: '',
        rarity: 4,
        bonds: pOp.bonds,
        garrisonsNormal: pOp.trait1 ? [{ id: 'prts_a', eventType: '', effectType: '', desc: pOp.trait1, targetBonds: pOp.bonds, bb: {} }] : [],
        garrisonsGolden: pOp.trait2 ? [{ id: 'prts_b', eventType: '', effectType: '', desc: pOp.trait2, targetBonds: pOp.bonds, bb: {} }] : [],
        prtsTrait1: pOp.trait1,
        prtsTrait2: pOp.trait2
      };
    }
  }
  return { ...catalog, bonds: nextBonds, operators: nextOps };
}

export function createStrongholdCatalog({ file, repoDir = '', log = () => {} }) {
  const store = createJsonStore({
    file,
    version: 1,
    defaults: () => ({
      version: '',
      seasonName: '',
      updatedAt: 0,
      source: '',
      bonds: {},
      operators: {},
      items: {},
      bands: {},
      stages: {}
    }),
    reloadOnMtime: true,
    log
  });

  async function sync({ force = false, includePrts = true, fetchImpl = fetch, signal } = {}) {
    const current = store.read();
    const found = findStrongholdDataDir(repoDir);
    const needRebuild = force
      || !Object.keys(current?.operators ?? {}).length
      || (found && current?.version !== found.version);

    let catalog = current;
    if (needRebuild && found) {
      catalog = buildCatalogFromRepo(found.dir, found.version);
    }

    const needPrts = includePrts && (
      force
      || needRebuild
      || !Object.values(catalog?.bonds ?? {}).some(b => b?.formula)
    );
    if (needPrts) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 6000);
      const combined = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
      try {
        const url = `${PRTS_API}?action=query&titles=${encodeURIComponent(PRTS_RULES_PAGE)}&prop=revisions&rvprop=content&rvslots=main&redirects=1&format=json&formatversion=2`;
        const res = await fetchImpl(url, { signal: combined, headers: { 'user-agent': 'qq-bridge-arknights-coop/0.1' } });
        if (res.ok) {
          const data = await res.json();
          const text = data?.query?.pages?.[0]?.revisions?.[0]?.slots?.main?.content ?? '';
          if (text) {
            catalog = mergePrtsIntoCatalog(catalog, text);
            catalog.updatedAt = Date.now();
          }
        }
      } catch {
        // 网络不可用时保留本地仓库构建的 catalog
      } finally {
        clearTimeout(timer);
      }
    }

    if (Object.keys(catalog?.operators ?? {}).length > 0 || Object.keys(catalog?.bonds ?? {}).length > 0) {
      store.write(catalog);
    }
    return catalog;
  }

  function read() {
    return store.read();
  }

  function getOperator(name) {
    if (!name) return null;
    const ops = store.read()?.operators ?? {};
    return ops[name] ?? null;
  }

  function getBond(name) {
    if (!name) return null;
    return store.read()?.bonds?.[name] ?? null;
  }

  function getItem(name) {
    if (!name) return null;
    return store.read()?.items?.[name] ?? null;
  }

  function getBand(name) {
    if (!name) return null;
    return store.read()?.bands?.[name] ?? null;
  }

  function summary() {
    const d = store.read() ?? {};
    return {
      version: d.version || 'uninitialized',
      seasonName: d.seasonName || '',
      bonds: Object.keys(d.bonds ?? {}).length,
      operators: Object.keys(d.operators ?? {}).length,
      items: Object.keys(d.items ?? {}).length,
      bands: Object.keys(d.bands ?? {}).length,
      stages: Object.keys(d.stages ?? {}).length,
      bondsWithFormula: Object.values(d.bonds ?? {}).filter(b => Boolean(b?.formula)).length
    };
  }

  return { file, read, sync, getOperator, getBond, getItem, getBand, summary };
}

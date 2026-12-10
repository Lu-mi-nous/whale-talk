import fs from 'node:fs';
import path from 'node:path';
import { createJsonStore } from '../../../src/plugin-api/storage.js';
import { inferRoleFromText, normalizeName } from './operators.js';
import { extractFactionsFromText } from './stronghold-knowledge.js';

const MAX_LESSONS = 20;
const MAX_MATCHES = 40;
const MAX_OPERATORS = 300;

export function defaultGameMemory() {
  return {
    operators: {},
    compositions: {},
    lessons: [],
    matches: []
  };
}

function keyOf(nameOrId) {
  return normalizeName(nameOrId);
}

export function createGameMemoryStore({ file, log = () => {} }) {
  const store = createJsonStore({
    file,
    version: 1,
    defaults: defaultGameMemory,
    reloadOnMtime: true,
    log
  });

  function readAll() {
    const raw = store.read();
    return {
      operators: raw?.operators && typeof raw.operators === 'object' ? raw.operators : {},
      compositions: raw?.compositions && typeof raw.compositions === 'object' ? raw.compositions : {},
      lessons: Array.isArray(raw?.lessons) ? raw.lessons : [],
      matches: Array.isArray(raw?.matches) ? raw.matches : []
    };
  }

  function lookupOperator(nameOrId) {
    const data = readAll();
    if (!nameOrId) return null;
    if (data.operators[nameOrId]) return data.operators[nameOrId];
    const norm = keyOf(nameOrId);
    if (!norm) return null;
    return Object.values(data.operators).find(entry => keyOf(entry.name) === norm) ?? null;
  }

  function learnOperator(card, { bought = false, detailText = '' } = {}) {
    if (!card?.id || !card?.name || card.maybeItem) return null;
    const cleanDetail = String(detailText ?? '').replace(/\s+/g, ' ').trim().slice(0, 260);
    const detailFactions = extractFactionsFromText(cleanDetail);
    const detailRole = inferRoleFromText(cleanDetail);
    let saved = null;

    store.update(draft => {
      const state = {
        operators: draft?.operators && typeof draft.operators === 'object' ? draft.operators : {},
        compositions: draft?.compositions && typeof draft.compositions === 'object' ? draft.compositions : {},
        lessons: Array.isArray(draft?.lessons) ? draft.lessons : [],
        matches: Array.isArray(draft?.matches) ? draft.matches : []
      };
      const existing = state.operators[card.id]
        ?? Object.values(state.operators).find(entry => keyOf(entry.name) === keyOf(card.name))
        ?? null;
      const targetId = existing?.id ?? card.id;
      const mergedFactions = [...new Set([
        ...(existing?.factions ?? []),
        ...(card.factions ?? []),
        ...detailFactions
      ])];
      const next = {
        id: targetId,
        name: existing?.name && !existing.unknown ? existing.name : card.name,
        role: detailRole ?? (existing?.role && !existing.unknown ? existing.role : (card.role ?? 'damage')),
        tier: Number.isInteger(card.tier) ? card.tier : (existing?.tier ?? card.cost ?? 1),
        factions: mergedFactions,
        traitText: cleanDetail.length >= (existing?.traitText?.length ?? 0) && cleanDetail
          ? cleanDetail
          : (existing?.traitText ?? ''),
        seen: (existing?.seen ?? 0) + 1,
        bought: (existing?.bought ?? 0) + (bought ? 1 : 0),
        wins: existing?.wins ?? 0,
        losses: existing?.losses ?? 0,
        unknown: Boolean(card.unknown && !cleanDetail && (existing?.unknown ?? true)),
        updatedAt: new Date().toISOString()
      };
      state.operators[targetId] = next;

      // 超出上限时按最少使用淘汰最老条目
      const keys = Object.keys(state.operators);
      if (keys.length > MAX_OPERATORS) {
        keys.sort((a, b) => (state.operators[a].bought - state.operators[b].bought)
          || String(state.operators[a].updatedAt).localeCompare(String(state.operators[b].updatedAt)));
        for (const oldKey of keys.slice(0, keys.length - MAX_OPERATORS)) {
          delete state.operators[oldKey];
        }
      }
      saved = next;
      return state;
    });
    return saved;
  }

  function recordMatch({
    mode = 'express',
    outcome = 'stopped',
    rounds = 1,
    hp = null,
    trackerSnapshot = null,
    plan = '',
    lesson = '',
    leaks = []
  } = {}) {
    const cleanLesson = String(lesson ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const isWin = outcome === 'win';
    const isLoss = outcome === 'loss';
    const owned = Array.isArray(trackerSnapshot?.owned) ? trackerSnapshot.owned : [];
    const factionsObj = trackerSnapshot?.factions && typeof trackerSnapshot.factions === 'object'
      ? trackerSnapshot.factions
      : {};
    const topFactions = Object.entries(factionsObj)
      .filter(([, count]) => count >= 2)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([name]) => name);

    store.update(draft => {
      const state = {
        operators: draft?.operators && typeof draft.operators === 'object' ? draft.operators : {},
        compositions: draft?.compositions && typeof draft.compositions === 'object' ? draft.compositions : {},
        lessons: Array.isArray(draft?.lessons) ? draft.lessons : [],
        matches: Array.isArray(draft?.matches) ? draft.matches : []
      };

      if (isWin || isLoss) {
        for (const item of owned) {
          const op = state.operators[item.id];
          if (!op) continue;
          if (isWin) op.wins = (op.wins ?? 0) + 1;
          if (isLoss) op.losses = (op.losses ?? 0) + 1;
        }
        for (const faction of topFactions) {
          const prev = state.compositions[faction] ?? { matches: 0, wins: 0, totalRounds: 0 };
          prev.matches += 1;
          if (isWin) prev.wins += 1;
          prev.totalRounds += Number(rounds) || 1;
          prev.avgRounds = Number((prev.totalRounds / prev.matches).toFixed(1));
          state.compositions[faction] = prev;
        }
      }

      if (cleanLesson) {
        const dupIdx = state.lessons.findIndex(item => normalizeName(item.text) === normalizeName(cleanLesson));
        const entry = {
          text: cleanLesson,
          outcome,
          rounds: Number(rounds) || 1,
          ts: new Date().toISOString()
        };
        if (dupIdx >= 0) state.lessons.splice(dupIdx, 1);
        state.lessons.push(entry);
        if (state.lessons.length > MAX_LESSONS) {
          state.lessons = state.lessons.slice(-MAX_LESSONS);
        }
      }

      state.matches.push({
        ts: new Date().toISOString(),
        mode,
        outcome,
        rounds: Number(rounds) || 1,
        hp,
        factions: topFactions,
        upgrades: Number(trackerSnapshot?.totalUpgrades) || 0,
        leaks: leaks.slice(0, 6),
        plan: String(plan ?? '').slice(0, 60),
        lesson: cleanLesson
      });
      if (state.matches.length > MAX_MATCHES) {
        state.matches = state.matches.slice(-MAX_MATCHES);
      }
      return state;
    });
  }

  function promptContextFor(shopCards = []) {
    const data = readAll();
    const lines = [];

    const shopNotes = [];
    for (const card of shopCards) {
      const mem = lookupOperator(card.id) ?? lookupOperator(card.name);
      if (!mem) continue;
      if (mem.traitText) {
        shopNotes.push(`${mem.name}(${mem.role}/${(mem.factions ?? []).join('/') || '无盟约'}): ${mem.traitText.slice(0, 65)}`);
      }
    }
    if (shopNotes.length) {
      lines.push(`本地图鉴已记住的当前商店干员特质：${shopNotes.slice(0, 4).join('；')}`);
    }

    const comps = Object.entries(data.compositions)
      .filter(([, stat]) => stat.matches >= 1)
      .sort((a, b) => (b[1].wins / b[1].matches) - (a[1].wins / a[1].matches) || b[1].matches - a[1].matches)
      .slice(0, 4);
    if (comps.length) {
      lines.push(`历史盟约战绩：${comps.map(([name, s]) => `${name} ${s.wins}/${s.matches}胜(均${s.avgRounds ?? s.totalRounds}回合)`).join('、')}`);
    }

    if (data.lessons.length) {
      const recent = data.lessons.slice(-4).map(l => `- ${l.text}`);
      lines.push('历史实战经验记忆：\n' + recent.join('\n'));
    }

    return lines.join('\n');
  }

  function summary() {
    const data = readAll();
    const learnedWithTraits = Object.values(data.operators).filter(o => Boolean(o.traitText)).length;
    return {
      knownOperators: Object.keys(data.operators).length,
      operatorsWithTraits: learnedWithTraits,
      lessonsCount: data.lessons.length,
      matchesRecorded: data.matches.length,
      recentLessons: data.lessons.slice(-5).map(l => l.text)
    };
  }

  return {
    file,
    readAll,
    lookupOperator,
    learnOperator,
    recordMatch,
    promptContextFor,
    summary
  };
}

/**
 * 以 JSONL 记录每一步「状态 → 候选 → 模型选择」轨迹，供后续按需蒸馏小模型。
 */
export function appendTrajectory(file, entry) {
  if (!file || !entry) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n', 'utf8');
  } catch { /* ignore trajectory log failures */ }
}

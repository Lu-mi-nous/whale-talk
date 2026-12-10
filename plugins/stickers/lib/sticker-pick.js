// 按回复语境筛选，再在同样适合的表情里轮换。
import { normalizeStickerEntry } from './sticker-lib.js';

export const MOOD_RULES = [
  { mood: 'speechless', label: '无语', words: ['无语', '翻白眼', '白眼', '沉默', '尴尬', '敷衍', '哦鲸鲸', '撇嘴', '没话说', '认输', '已老实', '嫌人话多'] },
  { mood: 'laugh', label: '接梗', words: ['搞笑', '哈哈', '大笑', '发笑', '笑场', '笑出声', '爆笑', '滑稽', '整活', '接梗', '绷不住', '坏笑'] },
  { mood: 'banter', label: '熟人打闹', words: ['打闹', '互怼', '装凶', '调侃', '怼人', '挑衅'] },
  { mood: 'deadpan', label: '装正经接梗', words: ['装正经', '假装正经', '装作正经'] },
  { mood: 'shy', label: '害羞', words: ['害羞', '脸红', '捂脸', '不好意思', '被夸', '谦虚'] },
  { mood: 'angry', label: '不满', words: ['生气', '怒气', '臭脸', '不爽', '恼火', '凶巴巴', '嫌弃', '鄙视', '凶人', '别墨迹'] },
  { mood: 'sad', label: '委屈', words: ['难过', '哭哭', '哭脸', '委屈', '瘪嘴', '伤心', '眼泪', '泪汪汪', '失落', '哭泣'] },
  { mood: 'comfort', label: '安慰', words: ['安慰', '抱抱', '拥抱', '拍拍背', '轻拍背', '摸摸头', '顺毛', '给你递纸', '哄人'] },
  { mood: 'cute', label: '撒娇', words: ['撒娇', '卖萌', '可爱', '呆萌', '乖巧', '亲亲', '贴贴', '猫猫蹭', '微笑', '喵~', '喵～'] },
  { mood: 'agree', label: '认同或确认', words: ['赞同', '同意', '点头', '确认', '说得对', '没错', '收到', '握手', 'ok手势'] },
  { mood: 'confused', label: '疑惑', words: ['疑惑', '疑问', '问号', '不懂', '沉思', '歪头想', '迷惑', '挠头', '不解', '真的吗', '懵圈'] },
  { mood: 'curious', label: '好奇想看', words: ['好奇', '凑近看', '仔细瞧', '探头看'] },
  { mood: 'greet', label: '打招呼', words: ['你好', '挥手', '嗨嗨', '招手', '早安', '打招呼'] },
  { mood: 'farewell', label: '道别或晚安', words: ['拜拜', '晚安', '再见', '睡吧', '早点休息', '催人睡觉', '挥手道别', 'zz'] },
  { mood: 'proud', label: '得意或庆祝', words: ['得意', '自信', '自豪', '炫耀', '胜利', '比耶', '欢呼', '鼓掌', '庆祝'] }
];

function matchingMoods(entry) {
  const tags = new Set(entry.tags.map((tag) => tag.toLowerCase()));
  const note = [entry.desc, entry.localNote].filter((text) => text.length <= 65).join(' ');
  const purpose = [note, entry.usage, ...tags].join(' ').toLowerCase();
  if (/威胁|嘲讽|嘲笑|弄死你|挑衅|骂人|怼人/u.test(purpose)) return ['banter'];
  return MOOD_RULES.filter(({ mood, words }) => tags.has(mood) || words.some((word) => purpose.includes(word)))
    .map(({ mood }) => mood);
}

export function moodOfSticker(entry) {
  const normalized = normalizeStickerEntry(entry);
  return normalized ? matchingMoods(normalized)[0] ?? '' : '';
}

// 语音等其它调用沿用原有的单条文本语气规则。
export function moodOfText(text) {
  const s = String(text ?? '');
  // 顺序很重要：**具体的语气要排在泛匹配前面**。
  // 实测踩到：「哇你好厉害啊」先命中了"你好"（greet）被分到打招呼，
  // 而它显然是"夸人/得意"。所以把 proud/agree 这类明确词放前面，
  // greet 的"你好/嗨"这种弱词放最后。
  const rules = [
    ['laugh', /哈哈|嘿嘿|笑死|绷不住|乐死|😂|🤣|草/],
    ['speechless', /无语|算了|行吧|就这|随你|……|\.\.\.|服了|醉了|醉了/],
    ['proud', /厉害|牛|强|棒|优秀|佩服|高手|居然|竟然/],
    ['shy', /害羞|脸红|不好意思|别夸|哪有|捂脸|谦虚/],
    ['angry', /生气|气死|烦死|滚|别闹|过分|讨厌/],
    ['sad', /难过|想哭|委屈|唉|伤心|失落/],
    ['confused', /[?？]{1,}|不懂|啥意思|啊这|迷惑|什么鬼/],
    ['cute', /贴贴|抱抱|亲亲|喵|人家嘛|啾/],
    ['agree', /好的|可以|没问题|确实|同意|嗯嗯|^ok$/i],
    ['greet', /晚安|拜拜|再见|早安|^(你好|嗨)/]
  ];
  for (const [mood, re] of rules) if (re.test(s)) return mood;
  return '';
}

const SERIOUS = /急诊|病危|抢救|去世|葬礼|自杀|自残|重大事故/u;
const SUPPORT = /难过|委屈|伤心|想哭|崩溃|压力好大|好累|撑不住|很焦虑|被骂哭/u;
const CONFIRMATION = /真的假的|真的?吗|是这样吗|确定吗|对不对|是不是这样/u;
const CLEAR_CONFUSION = /[?？]{2,}|不懂|不明白|不理解|啥意思|什么鬼|怎么回事|怎么会这样|咋回事|迷惑|何意味|奇怪/u;

function contextualMoods(text) {
  if (!text || SERIOUS.test(text)) return [];
  if (/(?:晚安|拜拜|再见|先睡了|睡觉去了|我下了)/u.test(text)) return ['farewell'];
  if (SUPPORT.test(text) && !/笑死|哈哈|开玩笑/u.test(text)) return ['comfort'];
  if (CONFIRMATION.test(text)) return ['agree', 'confused'];
  if (/摸摸头|拍拍背|给你抱抱|别难过|慢慢来|我陪你/u.test(text)) return ['comfort'];
  if (/装正经|假装正经|装作正经/u.test(text)) return ['deadpan'];
  if (/互怼|回怼|怼我|继续打闹/u.test(text)) return ['banter'];
  if (/我好奇|好奇.{0,6}(?:看|啥|什么)|凑近看|瞅瞅|我来看看|给你看个东西/u.test(text)) return ['curious'];
  if (/接梗|整活|这梗|好家伙|玩梗|逗我|好好笑|笑出了声/u.test(text)) return ['laugh'];
  const mood = moodOfText(text.replace(/草(?=[\p{L}\p{N}])/gu, ''));
  return !mood || (mood === 'confused' && !CLEAR_CONFUSION.test(text)) ? [] : [mood];
}

const GENERAL_EXCLUDED_MOODS = new Set(['banter', 'sad', 'angry', 'farewell', 'comfort']);
const GENERAL_PRIORITY_MOODS = ['speechless', 'laugh', 'cute', 'proud', 'curious', 'shy', 'agree', 'deadpan'];
const GENERIC_STICKER_LABEL = /^(?:DeepSeek(?:鲸)?娘)?(?:Q版)?(?:表情包?|三视图|头像)$/iu;
const NON_CHAT_STICKER_LABEL = /三视图|画风参考|微信图片_/u;

function stickerLabelOf(entry) {
  return (entry.localNote || entry.usage || entry.desc || entry.tags.join('、')).replace(/\s+/gu, ' ').trim();
}

function isGeneralCandidate(entry, entryMoods) {
  const tags = (entry.tags || []).map((t) => String(t).toLowerCase());
  if (tags.includes('reference')) return false;
  const label = stickerLabelOf(entry);
  if (!label || GENERIC_STICKER_LABEL.test(label) || NON_CHAT_STICKER_LABEL.test(label)) return false;
  if (entryMoods.includes('banter')) return false;
  if (entryMoods.length && entryMoods.every((m) => GENERAL_EXCLUDED_MOODS.has(m))) return false;
  return true;
}

const STALE_WINDOW_MS = 3 * 24 * 3600 * 1000;

function pickDiverseGeneral(ranked, max, byAge, now) {
  const recencyRank = (ts) => {
    const n = Number(ts) || 0;
    return n > 0 && now - n < STALE_WINDOW_MS ? Math.floor(n / 3600_000) : 0;
  };
  const byStaleness = (a, b) => recencyRank(a.entry.lastUsedAt) - recencyRank(b.entry.lastUsedAt) || a.order - b.order;
  const freshPool = [...ranked].sort(byStaleness);
  const chosen = [];
  const usedBuckets = new Set();
  const ordered = [
    ...freshPool.filter(({ entry }) => entry.useCount > 0),
    ...freshPool.filter(({ entry }) => entry.useCount === 0)
  ];
  // 优先覆盖日常高频反应语气（无语/接梗/可爱/得意/好奇等），让模型总能找到贴合回复的一张。
  for (const mood of GENERAL_PRIORITY_MOODS) {
    if (chosen.length >= max - 1) break;
    const hit = ordered.find((item) => !chosen.includes(item) && item.match.includes(mood));
    if (!hit) continue;
    usedBuckets.add(mood);
    chosen.push(hit);
  }
  for (const item of ordered) {
    if (chosen.length >= max - 1) break;
    if (chosen.includes(item)) continue;
    const bucket = item.match[0] || 'general';
    if (usedBuckets.has(bucket)) continue;
    usedBuckets.add(bucket);
    chosen.push(item);
  }
  for (const item of ordered) {
    if (chosen.length >= max - 1) break;
    if (chosen.includes(item)) continue;
    chosen.push(item);
  }
  const remaining = freshPool.filter((item) => !chosen.includes(item));
  const lowUseDistinct = remaining
    .filter((item) => !usedBuckets.has(item.match[0] || 'general'))
    .sort((a, b) => a.entry.useCount - b.entry.useCount || byStaleness(a, b))[0];
  const lowUse = lowUseDistinct
    ?? remaining.sort((a, b) => a.entry.useCount - b.entry.useCount || byAge(a, b))[0];
  if (lowUse) chosen.push(lowUse);
  return chosen;
}

export function pickStickerCandidates(entries, opts = {}) {
  const target = String(opts.replyText ?? opts.targetText ?? '');
  const contextTexts = opts.contextTexts ?? [];
  const serious = SERIOUS.test(target) || contextTexts.some((t) => SERIOUS.test(String(t ?? '')));
  const directMoods = contextualMoods(target);
  const nearbyMoods = [...new Set(contextTexts.flatMap(contextualMoods))];
  const moods = serious ? [] : directMoods.length ? directMoods : nearbyMoods.length === 1 ? nearbyMoods : [];
  const moodLabel = moods.map((mood) => MOOD_RULES.find((rule) => rule.mood === mood)?.label).join('或');
  const max = Math.max(1, Math.min(3, Math.trunc(Number(opts.max) || 3)));
  const excluded = new Set([...(opts.recentIds ?? []), ...(opts.excludeIds ?? [])].map((id) => String(id).toUpperCase()));
  const random = opts.random ?? Math.random;
  const byAge = (a, b) => a.entry.lastUsedAt - b.entry.lastUsedAt || a.order - b.order;

  if (!moods.length) {
    if (!opts.allowGeneral || serious) return { mood: '', moodLabel: '', picks: [] };
    const generalMax = Math.max(max, Math.min(5, Math.trunc(Number(opts.generalMax) || 5)));
    const pool = new Map();
    for (const raw of entries ?? []) {
      const entry = normalizeStickerEntry(raw);
      if (!entry) continue;
      const id = entry.md5 || entry.id;
      const refs = [entry.id, entry.resId, entry.md5].filter(Boolean);
      const entryMoods = matchingMoods(entry);
      if (!id || refs.some((ref) => excluded.has(ref.toUpperCase())) || pool.has(id)) continue;
      if (!isGeneralCandidate(entry, entryMoods)) continue;
      pool.set(id, { id, entry, match: entryMoods, order: random() });
    }
    const ranked = [...pool.values()].sort(byAge);
    const chosen = pickDiverseGeneral(ranked, generalMax, byAge, Number(opts.now) || Date.now());
    const picks = chosen.sort((a, b) => a.order - b.order).map(({ id, entry, match }) => {
      const label = stickerLabelOf(entry).slice(0, 45);
      const uses = match.map((mood) => MOOD_RULES.find((rule) => rule.mood === mood)?.label).filter(Boolean).join('、');
      const usage = String(entry.usage || '').replace(/\s+/gu, ' ').trim().slice(0, 45);
      return { id, label, uses, usage, mood: match[0] ?? 'general', useCount: entry.useCount };
    });
    return { mood: picks.length ? 'general' : '', moodLabel: picks.length ? '日常闲聊' : '', picks };
  }

  const result = { mood: moods[0] ?? '', moodLabel, picks: [] };
  const pool = new Map();
  for (const raw of entries ?? []) {
    const entry = normalizeStickerEntry(raw);
    if (!entry) continue;
    const id = entry.md5 || entry.id;
    const refs = [entry.id, entry.resId, entry.md5].filter(Boolean);
    const entryMoods = matchingMoods(entry);
    const match = moods.filter((mood) => entryMoods.includes(mood));
    if (!id || !match.length || refs.some((ref) => excluded.has(ref.toUpperCase())) || pool.has(id)) continue;
    pool.set(id, { id, entry, match, order: random() });
  }

  // 常规候选按多久没用过轮换，另留一席给符合当前语境而使用量少的图。
  const ranked = [...pool.values()].sort(byAge);
  const chosen = [
    ...ranked.filter(({ entry }) => entry.useCount > 0),
    ...ranked.filter(({ entry }) => entry.useCount === 0)
  ].slice(0, max - 1);
  const lowUse = ranked.filter((item) => !chosen.includes(item))
    .sort((a, b) => a.entry.useCount - b.entry.useCount || byAge(a, b))[0];
  if (lowUse) chosen.push(lowUse);
  result.picks = chosen.sort((a, b) => a.order - b.order).map(({ id, entry, match }) => {
    const label = stickerLabelOf(entry).slice(0, 45);
    const uses = match.map((mood) => MOOD_RULES.find((rule) => rule.mood === mood).label).join('、');
    const usage = String(entry.usage || '').replace(/\s+/gu, ' ').trim().slice(0, 45);
    return { id, label, uses, usage, mood: match[0], useCount: entry.useCount };
  });
  return result;
}

export function buildStickerNudge({ picks } = {}) {
  if (!picks?.length) return '';
  const lines = picks.map((p) => {
    const hint = p.usage || p.uses;
    return '- ' + p.label + (hint ? '（' + hint + '）' : '') + '  md5=' + p.id;
  });
  return [
    '【本轮表情候选】本轮适合顺手配一张表情活跃气氛——从下面挑一张最贴近你回复情绪的，发完文字后紧接着调 qq_send_sticker 单独发出（优先近期少用的）；仅在话题严肃或所有候选都明显违和时才只回文字。',
    ...lines,
    '文字与表情分气泡发送：先 qq_send_message，再 qq_send_sticker（直接传上面的 md5）。'
  ].join('\n');
}

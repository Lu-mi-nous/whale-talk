// 点单判定及提示构建。保留现有文案与概率/冷却语义。
import { isCalledByName, mentionedIdsOf } from './message-format.js';

const TOKEN_ASK_SUBJECT_RE = /(token|token\s*数|用量|算力|白饭)/i;
const TOKEN_ASK_QUANTITY_RE = /(多少|几[个亿万千]|用了|耗了|花了|吃了|吃掉|看看|查查|统计|账单|消耗|烧了|跑多少|这么能吃|能吃|趋势|走势|构成|结构|占比|分布|拆分|按模型|各模型|分模型|模型排行|模型占比|模型明细|模型视图|效率|口径|报表|总览|柱状图|环形图|饼图|未缓存|未命中|缓存读|缓存命中|总输入|输出\s*(?:token|量|趋势|占比|图)?|调用次数|请求次数|(?:近|最近)?\s*(?:7|14|30)\s*天|两周|半个月|近一?月|最近一?月|(?:发|来|给|调|出)[一张个份]?.*(?:token|用量|算力|图|表)|(?:token|用量|算力)\s*(?:图|表|卡))/i;
const TOKEN_REPORT_DIRECT_RE = /(回合效率|无发言唤醒|空转回合|(?:看看|查查|发[一张个]?|来[一张个]?).{0,8}(?:缓存命中|未缓存输入|调用次数)|(?:缓存命中|未缓存输入).{0,6}(?:图|报表|趋势|统计|多少))/i;
const TOKEN_ASK_NOT_RE = /(是什么|啥意思|什么意思|怎么读|单词|英文|你吃不吃|好吃吗)/;

const MUSIC_WRITE_TEXT_RE = /(?:写|改写|润色|翻译|总结|概括|评价).{0,10}(?:歌词|文案|标题|介绍|评价|影评|乐评)/;
const MUSIC_COVER_REQUEST_RE = /(?:原调)?翻唱|(?<![写编作])(?:点|放|播|听|取|搜|找|下载|唱)(?:一下|一?首|个)?(?:歌|曲|歌曲|音乐|原唱|音轨|BGM)|(?:^|[，,、\s]|帮我|帮忙|给我|替我|请你|求你|麻烦|拜托|能不能|可不可以|能否|可以)(?:(?:点|放|播|唱)(?:一?首|个|一下)|来一?首(?!.{0,12}[诗词赋联文赞])|播放|点歌|取歌|搜索歌曲|下载歌曲|用你的(?:声音|音色)唱)|(?:搜|找|放|播|听)(?:一下)?[^，,。！？!?\n]{0,20}(?:这首歌|的歌|歌曲|原唱|音轨)/i;

/** 判断消息是否是点歌 / 放歌 / 翻唱请求（走专用取歌/翻唱工具，豁免点单拒绝掷骰）。 */
export function isMusicOrCoverRequest(rawText) {
  const s = withoutQuotedSpeech(rawText).replace(/^(?:@[^\s，,:：]+[\s，,:：]+)+/, '').trim();
  if (!s) return false;
  if (MUSIC_WRITE_TEXT_RE.test(s)) return false;
  return MUSIC_COVER_REQUEST_RE.test(s);
}

function withoutQuotedSpeech(text) {
  const source = String(text ?? '');
  const quotes = /「[^「」]*」|『[^『』]*』|“[^“”]*”|‘[^‘’]*’|"[^"\r\n]*"/g;
  return source.replace(quotes, (quoted, offset) => {
    const lead = source.slice(0, offset).trimEnd();
    if (!lead || /^(?:@[^@\s]+\s*)+$/.test(lead.trimStart())) return ' ';
    if (/(?:说|问|转述|提到|回道|回复)(?:了|过)?[：:\s]*$/.test(lead)) return ' ';
    return quoted;
  }).trim();
}

/**
 * 解析群友/私聊消息里的 Token 报表请求及多口径参数（视图 / 口径 / 天数 / 实时重算）。
 * 不匹配时返回 null；匹配时返回 `{ view?, metric?, range?, fresh? }`。
 */
export function parseTokenReportRequest(rawText) {
  const raw = withoutQuotedSpeech(rawText);
  if (!raw) return null;
  if (TOKEN_ASK_NOT_RE.test(raw)) return null;
  const clean = raw.replace(/https?:\/\/\S+/gi, '').trim();
  if (!clean) return null;

  const isDirectReport = TOKEN_REPORT_DIRECT_RE.test(clean);
  const isSubjectAsk = TOKEN_ASK_SUBJECT_RE.test(clean) && TOKEN_ASK_QUANTITY_RE.test(clean);
  const isBareTokenPing = /^(?:@\S+\s*)*token[?？!！。.~～]*$/i.test(clean);
  if (!isDirectReport && !isSubjectAsk && !isBareTokenPing) return null;

  const out = {};
  if (/(回合效率|效率视图|效率图|效率表|空转回合|无发言唤醒|有效成本|tokens?\s*\/\s*(?:回合|消息)|\befficiency\b)/i.test(clean)) {
    out.view = 'efficiency';
  } else if (/(构成|结构|拆分|环形图|饼图|缓存占比|未缓存占比|\bcomposition\b)/i.test(clean)) {
    out.view = 'composition';
  } else if (/(按模型|各模型|分模型|模型排行|模型占比|模型明细|模型视图|哪个模型|\bmodels\b)/i.test(clean)) {
    out.view = 'models';
  } else if (/(趋势|走势|柱状图|按天|每日|每天|\btrend\b)/i.test(clean)) {
    out.view = 'trend';
  } else if (/(总览|\boverview\b)/i.test(clean)) {
    out.view = 'overview';
  }

  if (/(未缓存|未命中缓存|未命中输入|\buncached\b)/i.test(clean)) {
    out.metric = 'uncached';
  } else if (/(缓存读|命中缓存|缓存命中|\bcache[_\s-]?read\b)/i.test(clean)) {
    out.metric = 'cacheRead';
  } else if (/(输出|completion|\boutput\b)/i.test(clean)) {
    out.metric = 'output';
  } else if (/(调用次数|请求次数|调(?:用)?了?(?:多少|几)次|请求了?(?:多少|几)次|请求数|多少次(?:调用|请求)|\bcalls\b)/i.test(clean)) {
    out.metric = 'calls';
  } else if (/(总输入|输入\s*token|输入量|\binput\b)/i.test(clean)) {
    out.metric = 'input';
  } else if (/(总\s*tokens?|总用量|总消耗)/i.test(clean)) {
    out.metric = 'tokens';
  }

  if (/(30\s*天|三十天|一个月|近一?月|最近一?月|这个月)/.test(clean)) {
    out.range = 30;
  } else if (/(14\s*天|十四天|两周|二周|两个星期|半个月)/.test(clean)) {
    out.range = 14;
  } else if (/(7\s*天|七天|一周|一星期)/.test(clean)) {
    out.range = 7;
  }

  // 只点名单一口径而未点名视图时，自动切到 trend（overview 不按单一口径重画）
  if (!out.view && out.metric && out.metric !== 'tokens') {
    out.view = 'trend';
  }

  if (/(实时|今天到现在|此刻|截至现在|刚刷新|先重算|刷新一下)/.test(clean)) {
    out.fresh = true;
  }
  return out;
}

export function createContentRequestPolicy(deps) {
  const { cfg, getSocialV2State, saveSocialV2State, log, getBotNames = () => [] } = deps;
  // ── 群友点单（要求生成内容）的「照做」判定 ─────────────────────────────────
  // 背景：preset 主体性规则明确写了「别人要推荐/要答案/要帮忙时不一定马上给」，
  // 群友点单因此常被挡回。这里由桥接给出**权威的**照做/自由发挥判定，注入唤醒提示，
  // 让模型有依据地服从——概率不能交给模型自报（不可复现，且与主体性规则互相打架）。

  // 点单动词/句式：要求产出内容或执行具体任务，而不是普通闲聊。
  const COMPLY_REQUEST_RE = /(帮我|帮忙|给我|替我|请你|求你|能不能|可不可以|能否|麻烦|拜托|来一[个张段篇首份]|写一?[个张段篇首份下]|生成|画一?[个张幅]|做一?[个张份]|整个|搞个|出个|编个|编一?段|翻译|总结一下|概括|续写|改写|润色|扩写|取个名|起个名|想个|列[个一]|列一下|整理一下|排版|做成|转换成|计算一下|算一下|解释一下|讲讲|介绍一下|推荐一?[个下些]|安利|出个主意|想个办法|写代码|写个函数|写段代码)/;
  // 产出物名词：与上面的动词独立，用于扩大命中（需配合「冲着我来」才判定）。
  const COMPLY_ARTIFACT_RE = /(文案|标题|提纲|大纲|脚本|方案|计划|攻略|清单|列表|表格|代码|函数|正则|周报|日报|总结|摘要|作文|故事|小说|诗|对联|歌词|顺口溜|段子|笑话|谜语|签名|昵称|翻译|字幕|配文|旁白|剧本|台词|人设|设定|封面|海报|logo|图标|邮件|通知|公告|策划|复盘|问卷|试卷|作业|答案)/i;
  // 否定/防御语气：这是在拒绝或吐槽，不是在点单。
  // 刻意不用裸「别/不要/不用」——中文没有词边界，「个别/特别/别的/不用心」会误伤；
  // 只认多字、明确的收回说法。
  const COMPLY_NEGATIVE_RE = /(不用了|不必了|不要了|算了|懒得|凭什么|你又不|又不会|做不到|开玩笑|骗你的|别闹|别搞|别写|别问|别说|别管|别来|你想多了)/;
  // 已确认对象后，用祈使句判断是否提出了请求。
  const COMPLY_IMPERATIVE_RE = /^(帮我|帮忙|给我|替我|来一?[个张段篇首份下]|写|生成|画|做|整|搞|出|编|翻|列|总结|概括|续写|改写|润色|扩写|取|起|想|整理|排版|转|计算|算|解释|讲|介绍|推荐|安利)/;
  // 第一人称自述（「我想写代码」「我要做个表」）：在说自己要干嘛，不是点单。
  // 只有同时带了明确的请求标记（帮我/请你/能不能…）才翻回点单。
  const COMPLY_SELF_DESC_RE = /^[我咱](想|要|打算|准备|正在|正|在|去|得|需要|应该|该|准备)/;
  const COMPLY_EXPLICIT_RE = /(帮我|帮忙|给我|替我|请你|求你|麻烦|拜托|能不能|可不可以|能否|可以)/;

  // 自动点单与用量图只依赖这条消息自己的可核实对象。
  function isAimedAtSelfV2(key, message, st) {
    if (!message || message.isSelf || message.poke) return false;
    if (key.startsWith('private:')) return true;
    if (message.addressedElsewhere) return false;
    const mentions = mentionedIdsOf(message);
    if (message.atSelf) return mentions.length <= 1;
    if (mentions.length) return false;
    if (message.quoteTargetIsSelf) return true;
    if (message.replyToUserId != null) return false;
    return isCalledByName(message.plain ?? message.text, getBotNames(key, st));
  }

  // 是否属于「点单」：既要有请求/产出物，还要是冲着机器人来的。
  function isContentRequestV2(plainContent, aimedAtSelf) {
    const s = withoutQuotedSpeech(plainContent).replace(/^(?:@[^\s，,:：]+[\s，,:：]+)+/, '');
    if (!s || !aimedAtSelf) return false;
    if (s.length > 300) return false;                            // 长文更像群友自己的输出
    if (parseTokenReportRequest(s)) return false;                // 问 Token 报表走必调通道，不掷点单拒绝骰子
    if (isMusicOrCoverRequest(s)) return false;                  // 点歌/翻唱走专用工具，豁免点单拒绝掷骰
    if (COMPLY_NEGATIVE_RE.test(s)) return false;                // 拒绝/吐槽语境
    // 第一人称自述且没有明确请求标记 → 在说自己要干嘛，不算点单。
    if (COMPLY_SELF_DESC_RE.test(s) && !COMPLY_EXPLICIT_RE.test(s)) return false;
    // 祈使句起手且带产出物/动作 → 稳定的点单信号（不必再要求产出物名词）。
    if (COMPLY_IMPERATIVE_RE.test(s)) return true;
    return COMPLY_REQUEST_RE.test(s) || COMPLY_ARTIFACT_RE.test(s);
  }

  // 掷骰：同一请求只判一次（结果存 pendingComply，后续唤醒沿用），
  // 带冷却与每小时上限，避免被刷成「有求必应」。
  function rollComplyV2(key, requestText) {
    const st = getSocialV2State(key);
    const cc = cfg.socialV2?.comply ?? {};
    if (cc.enabled === false) return null;
    const now = Date.now();
    const pending = st.pendingComply;
    if (pending && pending.text === requestText && now < (pending.expireAt || 0)) {
      return pending;                                            // 同一请求复用上次判定，别反复掷骰子
    }
    if (st.lastComplyRollAt && now - st.lastComplyRollAt < (Number(cc.cooldownMs) || 0)) {
      return null;                                               // 冷却中：本轮不判定，模型按自主性处理
    }
    const hour = 60 * 60 * 1000;
    const recent = (st.complyTimes || []).filter((t) => now - Number(t) < hour);
    const overCap = Number(cc.maxPerHour) > 0 && recent.filter(Boolean).length >= Number(cc.maxPerHour);
    const base = Math.min(1, Math.max(0, Number(cc.probability) || 0));
    const comply = !overCap && Math.random() < base;
    st.lastComplyRollAt = now;
    st.pendingComply = {
      text: requestText,
      comply,
      roll: Number(base.toFixed(3)),
      at: now,
      expireAt: now + (Number(cc.ttlMs) || 3 * 60 * 1000),
      capped: overCap
    };
    st.complyTimes = [...(st.complyTimes || []).slice(-49), comply ? now : 0];
    saveSocialV2State();
    log(`[whale] 点单判定 ${key}：${comply ? '照做' : '自由发挥'}（概率 ${base}${overCap ? '，已触每小时上限' : ''}）：${requestText.slice(0, 40)}`);
    return st.pendingComply;
  }

  // 取最近一条「点单」消息，用于掷骰对象。
  // 从后往前扫：遇到自己发过言就停（说明这单已经处理过了，别再翻旧账）；
  // 中间的非点单闲聊跳过（群友常在点单后插一句话，不该把点单顶掉）。
  function latestOrderV2(key, st) {
    const list = Array.isArray(st?.recentMessages) ? st.recentMessages : [];
    const now = Date.now();
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (!m) continue;
      if (m.isSelf) return null;                                     // 已经被回应过
      if (now - (Number(m.time) || 0) > 5 * 60 * 1000) return null;  // 超过 5 分钟的点单不再作数
      if (m.orderText && isAimedAtSelfV2(key, m, st) && isContentRequestV2(m.plain ?? m.text ?? m.orderText, true)) return m;
    }
    return null;
  }

  // 把判定渲染成注入文本。
  /**
   * 判定「未读里有人在问机器人的 token 用量」，并给出**权威**指令。
   *
   * 为什么由桥接判定，而不是只靠工具描述里的触发词：
   * 实测（2026-10-21 group:100002013）问「你用了多少token」会调工具（6 次成功），
   * 但换种说法——「看看你吃了多少token」「你怎么这么能吃白饭」——**就不调了**，
   * 反而编出「35.27B里prompt占35.25B」，下一条又改口「我这边没有查自己用量的口子」。
   * 模型对没见过的措辞不会自动联想，而群友的说法是开放的，列举永远追不上。
   * 所以：桥接自己认（语义范围写得宽一点），认出来就在提示里点名要求调工具。
   *
   * 判据两段式，必须**同时**满足，避免误判（"token"在别的话题里也常出现）：
   *   ① 有"用量"语义词：token / 用量 / 算力 / 消耗（或"白饭"这类群里常用的代称）
   *   ② 有"数量/询问"语义：多少 / 几 / 用了 / 耗了 / 花了 / 吃了 / 看看 / 统计 / 账单 / 烧
   * 再排除明显不是问它用量的（如"token 是什么""你吃不吃 token"这种玩笑）。
   */
  function buildTokenAskLineV2(key, st) {
    if (cfg.socialV2?.tools?.tokenReport === false) return '';
    const unread = Array.isArray(st?.unread) ? st.unread : [];
    // 只看最近几条：更早的「问用量」如果已回，会留在未读里造成"每轮都催它发图"。
    let parsed = null;
    const hit = [...unread].reverse().slice(0, 8).find((m) => {
      if (!isAimedAtSelfV2(key, m, st)) return false;
      const t = String(m.plain ?? m.text ?? '').trim();
      const res = parseTokenReportRequest(t);
      if (!res) return false;
      parsed = res;
      return true;
    });
    if (!hit) return '';
    const extraArgs = [];
    if (parsed?.view) extraArgs.push(`view="${parsed.view}"`);
    if (parsed?.metric) extraArgs.push(`metric="${parsed.metric}"`);
    if (parsed?.range) extraArgs.push(`range=${parsed.range}`);
    if (parsed?.fresh) extraArgs.push('fresh=true');
    const callSig = extraArgs.length
      ? `qq_token_report(key, token, ${extraArgs.join(', ')})`
      : 'qq_token_report(key, token)';
    const caliberHint = extraArgs.length
      ? `群友指定了报表口径，**必须按上述参数传 ${extraArgs.join('、')}**，不要漏传参数退回默认总览图。`
      : '若群友按特定视图/口径提问，可按需传 view=overview|trend|models|composition|efficiency、metric=tokens|input|uncached|cacheRead|output|calls、range=7|14|30。';
    return `【本轮必须调 qq_token_report】未读里有人在问你的 token 用量（「${String(hit.text || hit.plain || '').slice(0, 40)}」）。
这一轮**先调 ${callSig}** 把统计图发出去，再配一句很短的话（「喏，图来了」这类）。${caliberHint}
**不许自己估算数字、不许说"我没有查用量的口子"**——你有这个工具，编数字会被图当场打脸。
如果工具返回失败，如实说统计图暂时生成不了并带上原因。\n\n`;
  }

  function buildComplyLineV2(key, st) {
    if (cfg.socialV2?.comply?.enabled === false) return '';
    const order = latestOrderV2(key, st);
    if (!order) return '';
    const p = rollComplyV2(key, String(order.orderText));
    if (!p) return '';
    if (Date.now() >= (p.expireAt || 0)) return '';
    return p.comply
      ? `【本轮点单判定：照做】群里有人在点单（"${String(p.text).slice(0, 60)}"）。桥接已为你掷出「照做」：这一轮请**直接按要求产出内容**，别再装傻、反问或拒绝。产出要自然、贴群友语感、长度适中；如果对方要的东西你确实给不了（真实图片/文件/联网下载等），就说明给不了，并在能力范围内给一个替代方案。\n\n`
      : `【本轮点单判定：自由发挥】有人在点单（"${String(p.text).slice(0, 60)}"）。桥接掷出的是「不照做」：这轮按你自己的性子来——可以装傻、咸鱼、反问、拒绝，也可以给个离谱答案或只吐槽一句；但**别每次都这样**，同一个人反复求你就别一直晾着。\n\n`;
  }


  return { isAimedAtSelfV2, isContentRequestV2, rollComplyV2, latestOrderV2, buildTokenAskLineV2, buildComplyLineV2 };
}

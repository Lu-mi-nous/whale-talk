// 拍一拍自定义文案解析、格式化与自拍回显协调（纯逻辑，无 IO）。
//
// 背景（2026-11-26 真实事故）：
//   机器人调用 qq_send_poke 拍群友后，QQ 会立即回推一条 sender_id === self_id 的
//   notify/poke 事件，携带对方设置的自定义 action/suffix（例如「的背，并叫了声爸爸」）。
//   原先 handlePokeNotice 对 sender_id === self_id 直接 return 丢弃，导致机器人只看到
//   自己写的占位文案「[拍一拍] 你拍了拍 某人」，完全不知道群里实际显示了自定义后缀。
//
// 本模块提供：
//   1. extractPokeDetails：兼容 action/suffix 字段及 OneBot raw_info 数组回退；
//   2. formatPokeText / formatCustomPokeClause：统一拍一拍可读文案与唤醒状态展示；
//   3. waitForSelfPokeEcho / notifySelfPokeEcho：让 qq_send_poke 短暂等待 QQ 回推的
//      自定义拍一拍文案（正常 <200ms），在工具返回里立即告知模型群内真实显示内容。

const DEFAULT_ACTIONS = new Set(['拍了拍', '戳了戳']);
const echoWaiters = new Map();
let echoSourceActive = false;

function cleanPart(v) {
  return String(v ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * 从 OneBot notify/poke 事件提取自定义 action 与 suffix。
 * 优先读 event.action / event.suffix；缺失时回退解析 OneBot raw_info 数组（[{type:'qq'|'nor', txt}]）。
 */
export function extractPokeDetails(event) {
  let action = cleanPart(event?.action ?? event?.action_str ?? '');
  let suffix = cleanPart(event?.suffix ?? event?.suffix_str ?? '');

  if ((!action || !suffix) && Array.isArray(event?.raw_info)) {
    // 典型 raw_info 形态：[ {type:'qq', uid:...}, {type:'nor', txt:'拍了拍'}, {type:'qq', uid:...}, {type:'nor', txt:'的背，并叫了声爸爸'} ]
    let seenTargets = 0;
    const actionParts = [];
    const suffixParts = [];
    for (const item of event.raw_info) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'qq' || item.uid != null || item.uin != null) {
        seenTargets++;
        continue;
      }
      const txt = cleanPart(item.txt ?? item.text ?? '');
      if (!txt) continue;
      if (seenTargets <= 1) actionParts.push(txt);
      else suffixParts.push(txt);
    }
    if (!action && actionParts.length) action = actionParts.join(' ');
    if (!suffix && suffixParts.length) suffix = suffixParts.join(' ');
  }

  return { action, suffix };
}

/**
 * 格式化拍一拍消息文本（保留 `[拍一拍] ` 前缀以兼容 isPokeMessage 等既有判据）。
 */
export function formatPokeText({ actor = '未知', target = '未知', action = '', suffix = '', isSelf = false } = {}) {
  const actionText = cleanPart(action) || '拍了拍';
  const suffixText = cleanPart(suffix);
  const targetText = cleanPart(target) || '未知';
  if (isSelf && !suffixText && actionText === '拍了拍') {
    return `[拍一拍] 你拍了拍 ${targetText}`.slice(0, 200);
  }
  const actorText = isSelf ? '你' : (cleanPart(actor) || '未知');
  const tail = suffixText ? ` ${suffixText}` : '';
  return `[拍一拍] ${actorText} ${actionText} ${targetText}${tail}`.slice(0, 200);
}

/**
 * 当别人戳机器人时，若带有自定义 action 或 suffix，返回可拼进唤醒状态行的短语；
 * 默认「拍了拍/戳了戳」且无后缀时返回空串，避免重复冗余。
 */
export function formatCustomPokeClause({ action = '', suffix = '' } = {}) {
  const act = cleanPart(action);
  const suf = cleanPart(suffix);
  if (!suf && (!act || DEFAULT_ACTIONS.has(act))) return '';
  const verb = act || '拍了拍';
  return `${verb} 你${suf ? ` ${suf}` : ''}`.slice(0, 80);
}

/** 标记桥接已接入真实 OneBot notify/poke 事件源（离线单测未注册时不空等超时）。 */
export function registerPokeEchoSource(active = true) {
  echoSourceActive = active === true;
}

export function isPokeEchoSourceActive() {
  return echoSourceActive;
}

function waiterKey(key, targetId) {
  return `${String(key ?? '')}::${String(targetId ?? '')}`;
}

/**
 * 等待 QQ 回推的自拍 notify/poke 事件（含对方自定义 action/suffix）。
 * 若未注册实时事件源（如单元测试），立刻返回 null 不拖慢测试。
 */
export function waitForSelfPokeEcho(key, targetId, timeoutMs = 800, { forceWait = false } = {}) {
  if (!forceWait && !echoSourceActive) return Promise.resolve(null);
  const wk = waiterKey(key, targetId);
  const wait = Math.max(50, Math.min(3000, Number(timeoutMs) || 800));
  return new Promise((resolve) => {
    let settled = false;
    const entry = {
      resolve: (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      }
    };
    const timer = setTimeout(() => {
      const list = echoWaiters.get(wk);
      if (list) {
        const idx = list.indexOf(entry);
        if (idx >= 0) list.splice(idx, 1);
        if (!list.length) echoWaiters.delete(wk);
      }
      entry.resolve(null);
    }, wait);
    timer.unref?.();
    const list = echoWaiters.get(wk) || [];
    list.push(entry);
    echoWaiters.set(wk, list);
  });
}

/** 收到自己发出的 notify/poke 回显时，通知正在等待的 qq_send_poke 调用。 */
export function notifySelfPokeEcho(key, targetId, msg) {
  const wk = waiterKey(key, targetId);
  const list = echoWaiters.get(wk);
  if (!list || !list.length) return false;
  echoWaiters.delete(wk);
  for (const entry of list) {
    try { entry.resolve(msg); } catch {}
  }
  return true;
}

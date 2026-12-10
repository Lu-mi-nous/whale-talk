// 04 活动日志（合并实时消息状态 + 调度/门限日志，C2 模块卡）。
//
// 1 秒轮询；默认「全部」将消息流与调度日志按时间倒序合并显示。
import { api as defaultApi } from '../core/api.js';

const STATUS_CLASSES = new Set(['pending', 'processing', 'replied', 'unread', 'read', 'sent', 'voice-sent']);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));

function fmtTime(ms) {
  const t = Number(ms) || 0;
  if (!t) return '—';
  const d = new Date(t);
  const now = new Date();
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (d.toDateString() === now.toDateString()) return hm;
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hm}`;
}

function parseUtcHmsToMs(hh, mm, ss, nowMs = Date.now()) {
  const now = new Date(nowMs);
  let ts = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hh, mm, ss);
  if (ts > nowMs + 120000) ts -= 86400000;
  return ts;
}

function parseActivityLines(rawText, nowMs = Date.now()) {
  const raw = String(rawText || '').trim();
  if (!raw) return [];
  const lines = raw.split(/\r?\n/).filter(Boolean);
  const items = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(/^\[(\d{2}):(\d{2}):(\d{2})\]\s*(.*)$/);
    const time = m ? parseUtcHmsToMs(Number(m[1]), Number(m[2]), Number(m[3]), nowMs) : nowMs;
    const rest = m ? m[4] : line;
    const keyMatch = rest.match(/^((?:group|private):\S+)\s+(.*)$/);
    const sessionKey = keyMatch ? keyMatch[1] : '调度';
    const body = keyMatch ? keyMatch[2] : rest;

    let label = '调度';
    let pillCls = 'log-info';
    if (body.includes('[decisionGate] 跳过唤醒')) {
      label = '门限拦截';
      pillCls = 'log-block';
    } else if (body.includes('[decisionGate]')) {
      label = '门限放行';
      pillCls = 'log-decision';
    } else if (body.includes('[replyGate]')) {
      label = '频率闸门';
      pillCls = body.includes('跳过') ? 'log-block' : 'log-info';
    } else if (body.includes('[使用开关]')) {
      label = '已停用';
      pillCls = 'log-block';
    } else if (body.includes('[Token]') || body.includes('熔断')) {
      label = 'Token';
      pillCls = 'log-block';
    } else if (body.includes('[上下文]')) {
      label = '上下文';
    } else if (body.includes('[sticker]')) {
      label = '表情';
    }

    items.push({
      kind: 'log',
      time,
      order: i,
      sessionKey,
      body,
      label,
      pillCls,
      raw: line
    });
  }
  return items;
}

function renderMessageRow(r) {
  const voice = !!r.isVoice;
  const rawText = String(r.text || '');
  const body = voice
    ? `<span class="msg-voice">语音</span>${esc(rawText.replace(/^\[语音\]\s*/, '') || '（语音转文字中）')}`
    : esc(rawText || '（无文本）');
  const cls = STATUS_CLASSES.has(String(r.status)) ? String(r.status) : 'read';
  return `<div class="msg-row" title="${esc(rawText)}">
    <span class="msg-time">${fmtTime(r.time)}</span>
    <div class="msg-main">
      <div class="msg-top"><span class="msg-session">${esc(r.session || r.sessionKey || '')}</span><span class="msg-sender">${esc(r.sender || '')}</span></div>
      <div class="msg-text">${body}</div>
    </div>
    <span class="msg-pill ${cls}">${esc(r.label || '')}</span>
  </div>`;
}

function renderLogRow(item, sessionNames) {
  const displayName = sessionNames.get(item.sessionKey) || item.sessionKey;
  return `<div class="msg-row" title="${esc(item.raw)}">
    <span class="msg-time">${fmtTime(item.time)}</span>
    <div class="msg-main">
      <div class="msg-top"><span class="msg-session">${esc(displayName)}</span><span class="msg-sender">系统调度</span></div>
      <div class="msg-text">${esc(item.body)}</div>
    </div>
    <span class="msg-pill ${item.pillCls}">${esc(item.label)}</span>
  </div>`;
}

export async function mount(container, ctx = {}) {
  const api = ctx.api || defaultApi;
  container.textContent = '';

  const head = document.createElement('div');
  head.className = 'activity-head';

  const line = document.createElement('div');
  line.className = 'meta';
  line.textContent = '实时状态加载中…';

  const tabs = document.createElement('div');
  tabs.className = 'activity-tabs';
  const modes = [
    ['all', '全部'],
    ['messages', '消息'],
    ['log', '调度']
  ];
  const buttons = new Map();
  let viewMode = 'all';
  let busy = false;

  for (const [key, label] of modes) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `activity-tab${key === viewMode ? ' active' : ''}`;
    btn.textContent = label;
    btn.addEventListener('click', () => {
      if (viewMode === key) return;
      viewMode = key;
      for (const [k, b] of buttons) b.classList.toggle('active', k === key);
      void refresh();
    });
    buttons.set(key, btn);
    tabs.append(btn);
  }
  head.append(line, tabs);

  const feed = document.createElement('div');
  feed.className = 'msg-feed';
  feed.textContent = '（空）';
  container.append(head, feed);

  const sessionNames = new Map();
  let lastSessionsFetch = 0;

  async function syncSessionNames(force = false) {
    const now = Date.now();
    if (!force && now - lastSessionsFetch < 30000) return;
    lastSessionsFetch = now;
    try {
      const r = await api(`/api/sessions?t=${now}`);
      for (const s of (Array.isArray(r?.sessions) ? r.sessions : [])) {
        if (s?.key && s?.name) sessionNames.set(String(s.key), String(s.name));
      }
    } catch { /* 名称映射失败不影响主流程 */ }
  }

  function renderAll(feedData, statusData) {
    const msgRows = Array.isArray(feedData?.rows) ? feedData.rows : [];
    for (const r of msgRows) {
      if (r?.key && r?.session) sessionNames.set(String(r.key), String(r.session));
    }
    const logItems = parseActivityLines(statusData?.activity);
    const c = feedData?.counts || {};
    const pending = (Number(c.pending) || 0) + (Number(c.processing) || 0);
    const sent = (Number(c.sent) || 0) + (Number(c['voice-sent']) || 0);
    const dgCount = logItems.filter((x) => x.body.includes('[decisionGate]')).length;

    line.textContent = `待回复 ${pending} · 未读 ${Number(c.unread) || 0} · 已发送 ${sent}`
      + ` · 调度 ${logItems.length} 条${dgCount ? `（decisionGate ${dgCount}）` : ''}`;
    window.__CONSOLE_CARD_STATE__ = window.__CONSOLE_CARD_STATE__ || {};
    window.__CONSOLE_CARD_STATE__['03'] = {
      statusText: pending ? `待回复 ${pending} · 已发送 ${sent}` : (sent ? `已发送 ${sent}` : '暂无活动')
    };

    const prevTop = feed.scrollTop;
    let html = '';
    if (viewMode === 'messages') {
      html = msgRows.length ? msgRows.map(renderMessageRow).join('') : '<div class="msg-empty">暂无消息活动</div>';
    } else if (viewMode === 'log') {
      const desc = [...logItems].reverse();
      html = desc.length ? desc.map((l) => renderLogRow(l, sessionNames)).join('') : '<div class="msg-empty">暂无调度日志</div>';
    } else {
      const merged = [
        ...msgRows.map((r, i) => ({ kind: 'msg', time: Number(r.time) || 0, order: i, data: r })),
        ...logItems.map((l) => ({ kind: 'log', time: l.time, order: l.order, data: l }))
      ];
      merged.sort((a, b) => (b.time - a.time) || (b.order - a.order));
      html = merged.length
        ? merged.slice(0, 200).map((item) => (item.kind === 'msg' ? renderMessageRow(item.data) : renderLogRow(item.data, sessionNames))).join('')
        : '<div class="msg-empty">暂无活动</div>';
    }

    feed.innerHTML = html;
    feed.scrollTop = prevTop;
  }

  async function refresh() {
    if (busy) return;
    busy = true;
    try {
      const ts = Date.now();
      const [feedRes, statusRes] = await Promise.all([
        viewMode === 'log' ? Promise.resolve({ ok: true, rows: [], counts: {} }) : api(`/api/socialV2/activity-feed?limit=120&t=${ts}`),
        viewMode === 'messages' ? Promise.resolve({ activity: '' }) : api(`/api/status?t=${ts}`),
        syncSessionNames()
      ]);
      if (!feedRes?.ok) throw new Error(feedRes?.error || '读取失败');
      renderAll(feedRes, statusRes);
    } catch (error) {
      line.textContent = `实时状态读取失败：${error?.message ?? error}`;
    } finally {
      busy = false;
    }
  }

  await refresh();
  setInterval(() => { if (!document.hidden) void refresh(); }, 1000);
}

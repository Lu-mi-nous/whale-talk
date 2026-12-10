// 控制台顶部遥测状态刷新（C6 runtime 拆分）。
async function refresh() {
  const st = document.getElementById('statusText');
  const liveDot = document.querySelector('.topbar-live-dot');
  try {
    const s = await api('/api/status');
    document.querySelectorAll('#modeRow button').forEach(b => b.classList.toggle('active', b.dataset.mode === s.mode));
    const roleTextEl = document.getElementById('roleText');
    if (roleTextEl) roleTextEl.textContent = s.role || '无';
    const roleModeEl = document.getElementById('roleModeText');
    if (roleModeEl) roleModeEl.textContent = s.roleMode === 'silent' ? '静默' : '正常';
    const modeLabel = '鲸语模式';
    const pm = s.privateMode || 'list';
    const privList = Array.isArray(s.allowPrivate) ? s.allowPrivate : [];
    const groupList = Array.isArray(s.allowGroups) ? s.allowGroups : [];
    const privFull = privList.join(', ') || '无';
    const groupsFull = groupList.join(', ') || '无';
    const groupsCompact = groupList.length > 2 ? `${groupList.length} 个群` : groupsFull;
    const privLabel = pm === 'friends' ? '好友自动放行'
      : pm === 'all' ? '纯黑名单（全放开）'
      : ('私聊白名单: ' + (privList.length > 2 ? `${privList.length} 人` : privFull));
    const dshOnline = !!s.dshReady;
    if (liveDot) {
      liveDot.style.background = dshOnline ? 'var(--ok)' : 'var(--danger)';
      liveDot.style.boxShadow = dshOnline ? '0 0 0 3px var(--ok-soft)' : '0 0 0 3px var(--danger-soft)';
    }
    if (st) {
      const sep = '<span class="st-sep"> ｜ </span>';
      st.innerHTML = `<span class="st-chip ${dshOnline ? 'ok' : 'err'}"><span class="st-dot" aria-hidden="true"></span><span class="st-k">DSH:</span><b>${dshOnline ? '在线' : '离线'}</b></span>`
        + sep
        + `<span class="st-chip"><span class="st-k">模式:</span><b>${esc(modeLabel)}</b></span>`
        + sep
        + `<span class="st-chip"><span class="st-k">管理员:</span><b>${esc(s.ownerQQ || '未设置')}</b></span>`
        + sep
        + `<span class="st-chip" title="群白名单: ${esc(groupsFull)}"><span class="st-k">群白名单:</span><b>${esc(groupsCompact)}</b></span>`
        + sep
        + `<span class="st-chip" title="${pm === 'list' ? '私聊白名单: ' + esc(privFull) : esc(privLabel)}">${esc(privLabel)}</span>`;
    }
  } catch (e) {
    if (liveDot) {
      liveDot.style.background = 'var(--danger)';
      liveDot.style.boxShadow = '0 0 0 3px var(--danger-soft)';
    }
    if (st) st.innerHTML = `<span class="st-chip err"><span class="st-dot" aria-hidden="true"></span>连接失败: ${esc(String(e))}</span>`;
  }
}

// 控制台布局、侧栏导航、主题切换与卡片快速筛选（C6 P1）。
import { api as defaultApi } from '../core/api.js';
import { mountAboutView } from './about-view.js';

const META = {
  core: { title: '基础功能', desc: '桥接自带功能，按编号平铺；点击卡片进入整页设置。' },
  plugins: { title: '插件功能', desc: '每个插件一张摘要卡；点击打开插件设置。已卸载的插件不会出现在这里。' },
  'plugin-manage': { title: '插件管理', desc: '加载 / 卸载会修改 config.plugins.disabled；状态变更后需要重启桥接生效。' },
  about: { title: '关于', desc: '版本、运行环境与项目信息。' }
};

export function mountLayout(registry, { api = defaultApi } = {}) {
  mountAboutView();
  const sidebar = document.getElementById('consoleSidebar');
  const resourceMonitor = document.getElementById('resourceMonitor');
  const summary = document.getElementById('summaryGrid');
  const pluginView = document.getElementById('pluginCategoryView');
  const pluginSummary = document.getElementById('pluginSummaryGrid');
  const pluginManageView = document.getElementById('pluginManageView');
  const aboutView = document.getElementById('aboutView');
  const viewHead = document.getElementById('viewHead');
  const viewTitle = document.getElementById('viewTitle');
  const viewDesc = document.getElementById('viewDesc');
  const filterWrap = document.getElementById('viewFilterWrap');
  const filterInput = document.getElementById('cardQuickFilter');
  const filterEmpty = document.getElementById('cardFilterEmpty');
  const themeBtn = document.getElementById('themeToggle');
  const sidebarToggle = document.getElementById('sidebarToggle');
  let aboutLoaded = false;
  let currentGroup = '';

  function setSidebarCollapsed(collapsed) {
    if (!sidebar) return;
    sidebar.classList.toggle('collapsed', collapsed);
    document.documentElement.classList.toggle('sidebar-collapsed', collapsed);
    if (sidebarToggle) {
      sidebarToggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      sidebarToggle.title = collapsed ? '展开左侧栏' : '收起左侧栏';
    }
    try { localStorage.setItem('qq-bridge-sidebar-collapsed', collapsed ? '1' : '0'); } catch {}
  }
  sidebar?.querySelectorAll('.side-item').forEach((item) => {
    const label = item.querySelector('.side-text')?.textContent?.trim();
    if (label && !item.title) item.title = label;
  });
  try {
    if (localStorage.getItem('qq-bridge-sidebar-collapsed') === '1') setSidebarCollapsed(true);
  } catch {}
  sidebarToggle?.addEventListener('click', () => {
    setSidebarCollapsed(!sidebar?.classList.contains('collapsed'));
  });

  const setCount = (id, n) => { const el = document.getElementById(id); if (el) el.textContent = String(n); };
  setCount('sideCountCore', registry.coreCards.length);
  setCount('sideCountPlugins', registry.pluginCards.length);

  function applyCardFilter() {
    const q = String(filterInput?.value || '').trim().toLowerCase();
    const isPlugins = currentGroup === 'plugins' || String(currentGroup).startsWith('plugin:');
    const isCore = !currentGroup || currentGroup === 'core';
    if (!isCore && !isPlugins) {
      if (filterEmpty) filterEmpty.hidden = true;
      return;
    }
    const activeGrid = isPlugins ? pluginSummary : summary;
    if (!activeGrid) return;
    const cards = [...activeGrid.querySelectorAll('.summary-card')];
    let shown = 0;
    for (const card of cards) {
      if (!q) {
        card.hidden = false;
        shown += 1;
        continue;
      }
      const hay = `${card.textContent || ''} ${card.dataset.card || ''} ${card.dataset.pluginId || ''}`.toLowerCase();
      const match = hay.includes(q);
      card.hidden = !match;
      if (match) shown += 1;
    }
    if (filterEmpty) filterEmpty.hidden = !cards.length || shown > 0;
  }
  window.applyCardFilter = applyCardFilter;

  filterInput?.addEventListener('input', applyCardFilter);
  filterInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && filterInput.value) {
      e.stopPropagation();
      filterInput.value = '';
      applyCardFilter();
      filterInput.blur();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
    const tag = String(document.activeElement?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || document.activeElement?.isContentEditable) return;
    const detailPage = document.getElementById('detailPage');
    if (detailPage && !detailPage.hidden) return;
    if (!filterWrap || filterWrap.hidden || !filterInput) return;
    e.preventDefault();
    filterInput.focus();
    filterInput.select();
  });

  themeBtn?.addEventListener('click', () => {
    const cur = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
    const next = cur === 'dark' ? 'light' : 'dark';
    try { localStorage.setItem('qq-bridge-theme', next); } catch {}
    window.applyConsoleTheme?.(next);
  });

  function applyGroup(group) {
    window.__closeDetail?.();
    const isPluginGroup = String(group).startsWith('plugin:');
    const g = (group === 'core' || group === 'plugins' || group === 'plugin-manage' || group === 'about' || isPluginGroup) ? group : 'core';
    const isAbout = g === 'about';
    const isPluginManage = g === 'plugin-manage';
    const isPlugins = g === 'plugins' || isPluginGroup;
    sidebar?.querySelectorAll('[data-group]').forEach((item) => {
      const on = item.dataset.group === g;
      item.classList.toggle('active', on);
      if (on) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    });
    if (aboutView) aboutView.hidden = !isAbout;
    if (pluginView) pluginView.hidden = !isPlugins;
    if (pluginManageView) pluginManageView.hidden = !isPluginManage;
    if (summary) summary.hidden = isAbout || isPlugins || isPluginManage;
    if (resourceMonitor) resourceMonitor.hidden = isAbout || isPlugins || isPluginManage;
    if (!isAbout && !isPlugins && !isPluginManage) window.__CONSOLE_RESOURCE_MONITOR__?.refreshNow?.();
    if (viewHead) viewHead.hidden = isAbout;
    if (filterWrap) filterWrap.hidden = isAbout || isPluginManage;
    if (currentGroup !== g && filterInput && filterInput.value) {
      filterInput.value = '';
    }
    if (isAbout) {
      if (viewTitle) viewTitle.textContent = META.about.title;
      if (viewDesc) viewDesc.textContent = META.about.desc;
      if (!aboutLoaded) { aboutLoaded = true; void loadAbout(); }
    } else if (isPluginManage) {
      if (viewTitle) viewTitle.textContent = META['plugin-manage'].title;
      if (viewDesc) viewDesc.textContent = META['plugin-manage'].desc;
      if (currentGroup !== g) window.__CONSOLE_PLUGIN_MANAGE_VIEW__?.(pluginManageView);
    } else if (isPlugins) {
      if (viewTitle) viewTitle.textContent = isPluginGroup ? (window.__CONSOLE_PLUGIN_TITLE__?.(g) || META.plugins.title) : META.plugins.title;
      if (viewDesc) viewDesc.textContent = META.plugins.desc;
      if (currentGroup !== g) window.__CONSOLE_PLUGIN_VIEW__?.(g);
    } else {
      if (viewTitle) viewTitle.textContent = META.core.title;
      if (viewDesc) viewDesc.textContent = META.core.desc;
      summary?.querySelectorAll('.summary-card').forEach((card) => { card.hidden = false; });
    }
    currentGroup = g;
    applyCardFilter();
    document.title = isAbout
      ? 'QQ 桥接控制台 · 关于'
      : isPluginManage
        ? 'QQ 桥接控制台 · 插件管理'
        : isPlugins
          ? 'QQ 桥接控制台 · 插件功能'
          : 'QQ 桥接控制台 · 基础功能';
  }

  async function loadAbout() {
    const set = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
    try {
      const r = await api('/api/about');
      if (!r?.ok) return;
      const version = r.version ? ('v' + r.version) : 'v0.8.0';
      set('aboutVersion', version);
      set('aboutVersion2', version);
      set('aboutNode', r.node || '—');
      set('aboutNode2', r.node || '—');
      set('aboutSnowluma', r.snowlumaVersion ? ('v' + r.snowlumaVersion) : '—');
      set('aboutSnowluma2', r.snowlumaVersion ? ('v' + r.snowlumaVersion) : '—');
      set('aboutPlatform', [r.platform, r.arch].filter(Boolean).join(' / ') || '—');
      const sv = document.getElementById('sidebarVersion');
      if (sv) sv.textContent = version;
      const repo = document.getElementById('aboutRepo');
      if (repo && r.repo) repo.href = r.repo;
      const p = await api('/api/plugins');
      if (p?.ok) set('aboutPlugins', (p.plugins || []).map((x) => `${x.id}${x.status === 'started' ? '' : '（' + x.status + '）'}`).join(' / ') || '无');
    } catch { /* 关于页失败不影响控制台 */ }
  }

  sidebar?.querySelectorAll('[data-group]').forEach((item) => {
    item.addEventListener('click', () => applyGroup(item.dataset.group));
  });
  window.applyConsoleGroup = applyGroup;
  applyGroup('core');
  return { applyGroup };
}

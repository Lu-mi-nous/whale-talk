// 控制台主页实时系统资源监控面板。
// 监控本项目所有关联进程（桥接主进程 / DSH / MCP 服务 / SnowLuma / Qoder 网关 / 本地语音 / 子任务）的
// 实时内存、CPU、Node 事件循环延迟与进程明细；页面隐藏、切出主页或打开详情卡时自动暂停轮询。
import { api as defaultApi } from '../core/api.js';

const STORAGE_COLLAPSED = 'qq-bridge-res-monitor-collapsed';
const STORAGE_PROCS_OPEN = 'qq-bridge-res-monitor-procs';
const STORAGE_INTERVAL = 'qq-bridge-res-monitor-interval';
const INTERVAL_OPTIONS = [1000, 2000, 3000, 5000, 10000];
const DEFAULT_POLL_MS = 3000;

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function fmtBytes(bytes) {
  const v = Math.max(0, Number(bytes) || 0);
  if (v >= 1024 ** 3) return (v / (1024 ** 3)).toFixed(2) + ' GB';
  if (v >= 1024 ** 2) return (v / (1024 ** 2)).toFixed(1) + ' MB';
  if (v >= 1024) return (v / 1024).toFixed(0) + ' KB';
  return `${Math.round(v)} B`;
}

function fmtUptime(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  if (h < 24) return `${h}h ${rm}m`;
  const d = Math.floor(h / 24);
  const rh = h % 24;
  return `${d}d ${rh}h`;
}

function fmtPct(n) {
  const v = Number(n);
  return Number.isFinite(v) ? `${v.toFixed(1)}%` : '—';
}

function fmtTime(ms) {
  try {
    const d = new Date(ms || Date.now());
    const pad = (x) => String(x).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch {
    return '';
  }
}

/** 轻量迷你折线面积图 SVG（零外部依赖，自适应宽度）。 */
function buildSparklineSvg(values, {
  stroke = '#0ea5e9',
  gradId = 'rmGrad',
  minMax = null,
  secondaryValues = null,
  secondaryStroke = '#94a3b8'
} = {}) {
  const W = 220;
  const H = 42;
  const padY = 4;
  const arr = Array.isArray(values) && values.length ? values : [0];
  const sec = Array.isArray(secondaryValues) && secondaryValues.length === arr.length ? secondaryValues : null;
  const allVals = sec ? [...arr, ...sec] : arr;
  let minV = minMax ? minMax[0] : Math.min(...allVals);
  let maxV = minMax ? minMax[1] : Math.max(...allVals);
  if (!Number.isFinite(minV)) minV = 0;
  if (!Number.isFinite(maxV) || maxV <= minV) maxV = minV + 1;
  // 给顶部留一点呼吸空间，避免贴顶裁切
  if (!minMax) {
    minV = Math.max(0, minV * 0.85);
    maxV = maxV * 1.15;
  }
  const span = Math.max(1e-6, maxV - minV);
  const toPts = (list) => {
    if (list.length === 1) {
      const y = H - padY - ((list[0] - minV) / span) * (H - padY * 2);
      return [{ x: 0, y }, { x: W, y }];
    }
    return list.map((v, i) => ({
      x: (i / (list.length - 1)) * W,
      y: H - padY - ((Math.max(minV, Math.min(maxV, v)) - minV) / span) * (H - padY * 2)
    }));
  };
  const lineOf = (pts) => pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  const pts = toPts(arr);
  const lineD = lineOf(pts);
  const areaD = `${lineD} L${W},${H} L0,${H} Z`;
  const last = pts[pts.length - 1];
  const secLine = sec
    ? `<path d="${lineOf(toPts(sec))}" fill="none" stroke="${secondaryStroke}" stroke-width="1.25" stroke-dasharray="3 2.5" opacity="0.65" />`
    : '';
  return `
    <svg class="rm-spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="${stroke}" stop-opacity="0.34" />
          <stop offset="100%" stop-color="${stroke}" stop-opacity="0.02" />
        </linearGradient>
      </defs>
      ${secLine}
      <path d="${areaD}" fill="url(#${gradId})" />
      <path d="${lineD}" fill="none" stroke="${stroke}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" />
      <circle cx="${last.x.toFixed(1)}" cy="${last.y.toFixed(1)}" r="2.6" fill="${stroke}" />
    </svg>
  `;
}

export function mountResourceMonitor({ api = defaultApi } = {}) {
  const host = document.getElementById('resourceMonitor');
  if (!host) return null;
  if (host.dataset.mounted === '1') return null;
  host.dataset.mounted = '1';

  let collapsed = false;
  let procsOpen = false;
  let pollMs = DEFAULT_POLL_MS;
  try {
    collapsed = localStorage.getItem(STORAGE_COLLAPSED) === '1';
    procsOpen = localStorage.getItem(STORAGE_PROCS_OPEN) === '1';
    const savedMs = Number(localStorage.getItem(STORAGE_INTERVAL));
    if (INTERVAL_OPTIONS.includes(savedMs)) pollMs = savedMs;
  } catch {}
  let paused = false;
  let inFlight = false;
  let lastData = null;
  let timer = null;

  const rateButtonsHtml = INTERVAL_OPTIONS.map((ms) => {
    const label = `${Math.round(ms / 1000)}s`;
    return `<button type="button" class="rm-rate-btn${ms === pollMs ? ' active' : ''}" data-rm-rate="${ms}" aria-pressed="${ms === pollMs ? 'true' : 'false'}">${label}</button>`;
  }).join('');

  host.innerHTML = `
    <div class="rm-head">
      <div class="rm-head-left">
        <span class="rm-live-dot" id="rmLiveDot" aria-hidden="true"></span>
        <span class="rm-title">项目系统资源监控</span>
        <span class="rm-pill" id="rmProcCount">采集中…</span>
        <span class="rm-compact-summary" id="rmCompactSummary"></span>
      </div>
      <div class="rm-head-actions">
        <span class="rm-updated meta" id="rmUpdatedAt"></span>
        <div class="rm-rate-group" id="rmRateGroup" role="group" aria-label="采样间隔切换" title="采样刷新间隔">${rateButtonsHtml}</div>
        <button type="button" class="rm-btn" id="rmProcsToggle" aria-expanded="${procsOpen ? 'true' : 'false'}">进程明细</button>
        <button type="button" class="rm-btn" id="rmPauseToggle">暂停</button>
        <button type="button" class="rm-btn" id="rmCollapseToggle" aria-expanded="${collapsed ? 'false' : 'true'}">${collapsed ? '展开' : '收起'}</button>
      </div>
    </div>
    <div class="rm-body-collapse${collapsed ? ' is-collapsed' : ''}" id="rmBodyCollapse">
      <div class="rm-body-inner">
        <div class="rm-grid" id="rmGrid">
          <div class="rm-tile">
            <div class="rm-tile-hd"><span>项目总内存</span><span class="rm-badge" id="rmMemShare">—</span></div>
            <div class="rm-tile-val" id="rmMemVal">—</div>
            <div class="rm-spark-wrap" id="rmMemSpark"></div>
            <div class="rm-bar-track"><div class="rm-bar-fill rm-bar-host" id="rmHostMemBar" style="width:0%"></div><div class="rm-bar-fill rm-bar-proj" id="rmProjMemBar" style="width:0%"></div></div>
            <div class="rm-tile-sub" id="rmMemSub">正在采集宿主机与项目内存…</div>
          </div>
          <div class="rm-tile">
            <div class="rm-tile-hd"><span>项目总 CPU</span><span class="rm-badge" id="rmHostCpuBadge">系统 —</span></div>
            <div class="rm-tile-val" id="rmCpuVal">—</div>
            <div class="rm-spark-wrap" id="rmCpuSpark"></div>
            <div class="rm-bar-track"><div class="rm-bar-fill rm-bar-host" id="rmHostCpuBar" style="width:0%"></div><div class="rm-bar-fill rm-bar-cpu" id="rmProjCpuBar" style="width:0%"></div></div>
            <div class="rm-tile-sub" id="rmCpuSub">正在采集处理器占用…</div>
          </div>
          <div class="rm-tile">
            <div class="rm-tile-hd"><span>GPU 占用</span><span class="rm-badge" id="rmGpuMetaBadge">—</span></div>
            <div class="rm-tile-val" id="rmGpuVal">—</div>
            <div class="rm-spark-wrap" id="rmGpuSpark"></div>
            <div class="rm-bar-track"><div class="rm-bar-fill rm-bar-gpu" id="rmGpuBar" style="width:0%"></div></div>
            <div class="rm-tile-sub" id="rmGpuSub">正在检测 GPU 状态…</div>
          </div>
          <div class="rm-tile">
            <div class="rm-tile-hd"><span>显存占用（VRAM）</span><span class="rm-badge" id="rmVramPctBadge">—</span></div>
            <div class="rm-tile-val" id="rmVramVal">—</div>
            <div class="rm-spark-wrap" id="rmVramSpark"></div>
            <div class="rm-bar-track"><div class="rm-bar-fill rm-bar-vram" id="rmVramBar" style="width:0%"></div></div>
            <div class="rm-tile-sub" id="rmVramSub">正在采集显存占用…</div>
          </div>
          <div class="rm-tile">
            <div class="rm-tile-hd"><span>桥接 Node 运行态</span><span class="rm-badge" id="rmLagBadge">延迟 —</span></div>
            <div class="rm-tile-val" id="rmBridgeVal">—</div>
            <div class="rm-node-stats" id="rmNodeStats">
              <div class="rm-kv"><span>V8 堆内存</span><b id="rmHeapText">—</b></div>
              <div class="rm-bar-track"><div class="rm-bar-fill rm-bar-heap" id="rmHeapBar" style="width:0%"></div></div>
              <div class="rm-kv"><span>事件循环 p95</span><b id="rmLagText">—</b></div>
            </div>
            <div class="rm-tile-sub" id="rmBridgeSub">PID — · 运行时长 —</div>
          </div>
          <div class="rm-tile">
            <div class="rm-tile-hd"><span>组件内存占比</span><span class="rm-badge" id="rmStackCount">—</span></div>
            <div class="rm-seg-bar" id="rmSegBar" aria-label="各组件内存占比"></div>
            <div class="rm-legend" id="rmLegend"></div>
            <div class="rm-tile-sub" id="rmStackSub">仅统计本项目关联进程，不含无关应用</div>
          </div>
        </div>
        <div class="rm-procs-collapse${procsOpen ? ' is-open' : ''}" id="rmProcsCollapse">
          <div class="rm-procs-inner">
            <div class="rm-procs-wrap" id="rmProcsWrap"></div>
          </div>
        </div>
      </div>
    </div>
  `;

  const elLiveDot = host.querySelector('#rmLiveDot');
  const elProcCount = host.querySelector('#rmProcCount');
  const elCompactSummary = host.querySelector('#rmCompactSummary');
  const elUpdatedAt = host.querySelector('#rmUpdatedAt');
  const elRateGroup = host.querySelector('#rmRateGroup');
  const elProcsToggle = host.querySelector('#rmProcsToggle');
  const elPauseToggle = host.querySelector('#rmPauseToggle');
  const elCollapseToggle = host.querySelector('#rmCollapseToggle');
  const elBodyCollapse = host.querySelector('#rmBodyCollapse');
  const elProcsCollapse = host.querySelector('#rmProcsCollapse');

  const elMemVal = host.querySelector('#rmMemVal');
  const elMemShare = host.querySelector('#rmMemShare');
  const elMemSpark = host.querySelector('#rmMemSpark');
  const elHostMemBar = host.querySelector('#rmHostMemBar');
  const elProjMemBar = host.querySelector('#rmProjMemBar');
  const elMemSub = host.querySelector('#rmMemSub');

  const elCpuVal = host.querySelector('#rmCpuVal');
  const elHostCpuBadge = host.querySelector('#rmHostCpuBadge');
  const elCpuSpark = host.querySelector('#rmCpuSpark');
  const elHostCpuBar = host.querySelector('#rmHostCpuBar');
  const elProjCpuBar = host.querySelector('#rmProjCpuBar');
  const elCpuSub = host.querySelector('#rmCpuSub');

  const elGpuVal = host.querySelector('#rmGpuVal');
  const elGpuMetaBadge = host.querySelector('#rmGpuMetaBadge');
  const elGpuSpark = host.querySelector('#rmGpuSpark');
  const elGpuBar = host.querySelector('#rmGpuBar');
  const elGpuSub = host.querySelector('#rmGpuSub');

  const elVramVal = host.querySelector('#rmVramVal');
  const elVramPctBadge = host.querySelector('#rmVramPctBadge');
  const elVramSpark = host.querySelector('#rmVramSpark');
  const elVramBar = host.querySelector('#rmVramBar');
  const elVramSub = host.querySelector('#rmVramSub');

  const elBridgeVal = host.querySelector('#rmBridgeVal');
  const elLagBadge = host.querySelector('#rmLagBadge');
  const elHeapText = host.querySelector('#rmHeapText');
  const elHeapBar = host.querySelector('#rmHeapBar');
  const elLagText = host.querySelector('#rmLagText');
  const elBridgeSub = host.querySelector('#rmBridgeSub');

  const elStackCount = host.querySelector('#rmStackCount');
  const elSegBar = host.querySelector('#rmSegBar');
  const elLegend = host.querySelector('#rmLegend');
  const elStackSub = host.querySelector('#rmStackSub');
  const elProcsWrap = host.querySelector('#rmProcsWrap');

  function syncUiFlags() {
    host.classList.toggle('is-collapsed', collapsed);
    host.classList.toggle('is-paused', paused);
    elBodyCollapse.classList.toggle('is-collapsed', collapsed);
    elProcsCollapse.classList.toggle('is-open', procsOpen && !collapsed);
    elCollapseToggle.textContent = collapsed ? '展开' : '收起';
    elCollapseToggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    elProcsToggle.classList.toggle('active', procsOpen && !collapsed);
    elProcsToggle.setAttribute('aria-expanded', (procsOpen && !collapsed) ? 'true' : 'false');
    elProcsToggle.hidden = collapsed;
    elPauseToggle.textContent = paused ? '继续' : '暂停';
    elPauseToggle.classList.toggle('active', paused);
    elLiveDot.classList.toggle('paused', paused);
  }

  function renderData(data) {
    lastData = data;
    const hostInfo = data.host || {};
    const gpu = data.gpu || {};
    const bridge = data.bridge || {};
    const project = data.project || {};
    const history = Array.isArray(data.history) ? data.history : [];

    const procCount = Number(project.processCount) || 0;
    const totalMem = Number(project.totalMemoryBytes) || 0;
    const totalCpu = Number(project.totalCpuPct) || 0;
    const memShare = Number(project.memorySharePct) || 0;
    const lagP95 = Number(bridge.eventLoopLagP95Ms) || 0;

    elProcCount.textContent = `${procCount} 个项目进程`;
    elUpdatedAt.textContent = `更新于 ${fmtTime(data.at)}`;
    const gpuCompact = gpu.available
      ? ` · GPU ${Number(gpu.utilPct || 0).toFixed(0)}% · 显存 ${fmtBytes(gpu.vramUsedBytes)}/${fmtBytes(gpu.vramTotalBytes)}`
      : '';
    elCompactSummary.textContent = `内存 ${fmtBytes(totalMem)} (${memShare.toFixed(1)}%) · CPU ${totalCpu.toFixed(1)}%${gpuCompact} · 延迟 ${lagP95.toFixed(1)}ms`;

    // 1. 项目总内存
    elMemVal.textContent = fmtBytes(totalMem);
    elMemShare.textContent = `占系统 ${memShare.toFixed(1)}%`;
    elMemSpark.innerHTML = buildSparklineSvg(
      history.map((pt) => (Number(pt.projectMemBytes) || 0) / (1024 ** 2)),
      { stroke: '#0ea5e9', gradId: 'rmMemGrad' }
    );
    elHostMemBar.style.width = `${Math.min(100, Math.max(0, Number(hostInfo.memPct) || 0))}%`;
    elProjMemBar.style.width = `${Math.min(100, Math.max(0, memShare))}%`;
    elMemSub.textContent = `系统已用 ${fmtBytes(hostInfo.usedMemBytes)} / ${fmtBytes(hostInfo.totalMemBytes)}（${fmtPct(hostInfo.memPct)}）`;

    // 2. 项目总 CPU
    elCpuVal.textContent = fmtPct(totalCpu);
    elHostCpuBadge.textContent = `系统 ${fmtPct(hostInfo.cpuPct)}`;
    elCpuSpark.innerHTML = buildSparklineSvg(
      history.map((pt) => Number(pt.projectCpuPct) || 0),
      {
        stroke: '#10b981',
        gradId: 'rmCpuGrad',
        minMax: [0, Math.max(15, ...history.map((pt) => Math.max(Number(pt.projectCpuPct) || 0, Number(pt.hostCpuPct) || 0)))],
        secondaryValues: history.map((pt) => Number(pt.hostCpuPct) || 0),
        secondaryStroke: '#94a3b8'
      }
    );
    elHostCpuBar.style.width = `${Math.min(100, Math.max(0, Number(hostInfo.cpuPct) || 0))}%`;
    elProjCpuBar.style.width = `${Math.min(100, Math.max(0, totalCpu))}%`;
    elCpuSub.textContent = `${hostInfo.cpuCores || 1} 核 · 绿线为项目，虚线为宿主机 · ${Math.round(pollMs / 1000)}s/次`;

    // 3. GPU 占用
    if (gpu.available) {
      const gpuUtil = Number(gpu.utilPct) || 0;
      const tempPart = gpu.temperatureC != null ? `${Math.round(gpu.temperatureC)}°C` : '';
      const powerPart = gpu.powerDrawW != null ? `${Number(gpu.powerDrawW).toFixed(1)}W` : '';
      elGpuVal.textContent = fmtPct(gpuUtil);
      elGpuMetaBadge.textContent = [tempPart, powerPart].filter(Boolean).join(' · ') || '在线';
      elGpuMetaBadge.className = `rm-badge${gpu.temperatureC >= 85 ? ' is-bad' : gpu.temperatureC >= 75 ? ' is-warn' : ''}`;
      elGpuSpark.innerHTML = buildSparklineSvg(
        history.map((pt) => Number(pt.gpuUtilPct) || 0),
        {
          stroke: '#8b5cf6',
          gradId: 'rmGpuGrad',
          minMax: [0, Math.max(20, ...history.map((pt) => Number(pt.gpuUtilPct) || 0))]
        }
      );
      elGpuBar.style.width = `${Math.min(100, Math.max(0, gpuUtil))}%`;
      const gpuNameShort = String(gpu.name || 'NVIDIA GPU').replace(/^NVIDIA\s+GeForce\s+/i, '');
      elGpuSub.textContent = gpu.projectGpuProcessCount > 0
        ? `${gpuNameShort} · 项目 ${gpu.projectGpuProcessCount} 个 GPU 进程活跃`
        : `${gpuNameShort} · 当前无项目 CUDA 任务`;

      // 4. 显存占用（VRAM）
      const vramUsed = Number(gpu.vramUsedBytes) || 0;
      const vramTotal = Number(gpu.vramTotalBytes) || 0;
      const vramPct = Number(gpu.vramPct) || 0;
      elVramVal.textContent = fmtBytes(vramUsed);
      elVramPctBadge.textContent = fmtPct(vramPct);
      elVramPctBadge.className = `rm-badge${vramPct >= 90 ? ' is-bad' : vramPct >= 75 ? ' is-warn' : ''}`;
      elVramSpark.innerHTML = buildSparklineSvg(
        history.map((pt) => Number(pt.vramPct) || 0),
        { stroke: '#f59e0b', gradId: 'rmVramGrad', minMax: [0, 100] }
      );
      elVramBar.style.width = `${Math.min(100, Math.max(0, vramPct))}%`;
      const projVramText = gpu.projectVramBytes != null
        ? ` · 项目占用 ${fmtBytes(gpu.projectVramBytes)}`
        : (gpu.projectGpuProcessCount > 0 ? ` · 项目 ${gpu.projectGpuProcessCount} 进程在用` : '');
      elVramSub.textContent = `总显存 ${fmtBytes(vramTotal)} · 剩余 ${fmtBytes(Math.max(0, vramTotal - vramUsed))}${projVramText}`;
    } else {
      elGpuVal.textContent = '—';
      elGpuMetaBadge.textContent = '未检测到';
      elGpuMetaBadge.className = 'rm-badge';
      elGpuSpark.innerHTML = buildSparklineSvg([0], { stroke: '#94a3b8', gradId: 'rmGpuGrad', minMax: [0, 100] });
      elGpuBar.style.width = '0%';
      elGpuSub.textContent = '需重启桥接加载 GPU 采集，或本机无可用 nvidia-smi';

      elVramVal.textContent = '—';
      elVramPctBadge.textContent = '—';
      elVramPctBadge.className = 'rm-badge';
      elVramSpark.innerHTML = buildSparklineSvg([0], { stroke: '#94a3b8', gradId: 'rmVramGrad', minMax: [0, 100] });
      elVramBar.style.width = '0%';
      elVramSub.textContent = '暂不可用';
    }

    // 5. 桥接 Node 运行态
    elBridgeVal.textContent = fmtBytes(bridge.rssBytes);
    elLagBadge.textContent = `延迟 ${lagP95.toFixed(1)} ms`;
    elLagBadge.className = `rm-badge${lagP95 >= 80 ? ' is-bad' : lagP95 >= 20 ? ' is-warn' : ' is-ok'}`;
    elHeapText.textContent = `${fmtBytes(bridge.heapUsedBytes)} / ${fmtBytes(bridge.heapTotalBytes)} (${fmtPct(bridge.heapPct)})`;
    elHeapBar.style.width = `${Math.min(100, Math.max(0, Number(bridge.heapPct) || 0))}%`;
    elLagText.textContent = `${lagP95.toFixed(2)} ms（均值 ${(Number(bridge.eventLoopLagMeanMs) || 0).toFixed(2)} ms）`;
    elBridgeSub.textContent = `PID ${bridge.pid || '—'} · 桥接已运行 ${fmtUptime(bridge.uptimeSec)}`;

    // 4. 组件构成
    const roles = Array.isArray(project.byRole) ? project.byRole : [];
    elStackCount.textContent = `${roles.length} 类组件`;
    elSegBar.innerHTML = roles.length
      ? roles.map((r) => {
        const w = Math.max(2, Number(r.sharePct) || 0);
        return `<span class="rm-seg" style="width:${w}%;background:${esc(r.color)}" title="${esc(r.label)}：${esc(fmtBytes(r.rssBytes))}（${r.sharePct.toFixed(1)}%）"></span>`;
      }).join('')
      : '<span class="rm-seg" style="width:100%;background:var(--card-border)"></span>';
    elLegend.innerHTML = roles.map((r) => `
      <span class="rm-leg-item" title="${esc(r.label)}（${r.count} 进程 · CPU ${r.cpuPct.toFixed(1)}%）">
        <i style="background:${esc(r.color)}"></i>
        <span class="rm-leg-name">${esc(r.label)}</span>
        <b>${esc(fmtBytes(r.rssBytes))}</b>
      </span>
    `).join('');
    elStackSub.textContent = project.processTreeAvailable
      ? '实时覆盖桥接 / DSH / MCP / SnowLuma / 网关及子任务'
      : '进程树采样暂不可用，当前仅展示桥接主进程指标';

    // 5. 进程明细表
    const procs = Array.isArray(project.processes) ? project.processes : [];
    const maxRss = Math.max(1, ...procs.map((p) => Number(p.rssBytes) || 0));
    elProcsWrap.innerHTML = procs.length ? `
      <table class="tk-table rm-procs-table">
        <thead>
          <tr>
            <th>组件</th>
            <th>服务 / 进程</th>
            <th class="num">PID</th>
            <th class="num">CPU</th>
            <th class="num">内存占用</th>
            <th class="num">运行时长</th>
          </tr>
        </thead>
        <tbody>
          ${procs.map((p) => {
            const share = totalMem > 0 ? ((p.rssBytes / totalMem) * 100).toFixed(1) : '0.0';
            const barW = Math.max(3, Math.round((p.rssBytes / maxRss) * 100));
            const gpuTag = p.gpuActive
              ? ` <span class="rm-gpu-tag">${p.vramBytes != null ? `GPU ${esc(fmtBytes(p.vramBytes))}` : 'GPU'}</span>`
              : '';
            return `
              <tr>
                <td><span class="rm-role-tag"><i style="background:${esc(p.color)}"></i>${esc(p.roleLabel)}</span></td>
                <td><span class="rm-svc-name">${esc(p.service)}</span> <span class="rm-proc-exe">${esc(p.name)}</span>${gpuTag}</td>
                <td class="num rm-mono">${esc(String(p.pid))}</td>
                <td class="num">${esc(fmtPct(p.cpuPct))}</td>
                <td class="num">
                  <span class="rm-mem-cell">
                    <span class="rm-mini-bar"><i style="width:${barW}%;background:${esc(p.color)}"></i></span>
                    <b>${esc(fmtBytes(p.rssBytes))}</b>
                    <span class="meta">(${share}%)</span>
                  </span>
                </td>
                <td class="num">${p.uptimeSec > 0 ? esc(fmtUptime(p.uptimeSec)) : '—'}</td>
              </tr>
            `;
          }).join('')}
        </tbody>
      </table>
    ` : '<div class="meta">暂无进程记录。</div>';
  }

  function isMonitorActive() {
    if (paused || document.hidden || host.hidden) return false;
    const detailPage = document.getElementById('detailPage');
    if (detailPage && !detailPage.hidden) return false;
    return true;
  }

  async function tick({ force = false } = {}) {
    if (inFlight) return;
    if (!force && !isMonitorActive()) return;
    inFlight = true;
    try {
      const data = await api(`/api/console/system-resources?intervalMs=${encodeURIComponent(String(pollMs))}`);
      if (data?.ok) renderData(data);
    } catch (err) {
      const msg = String(err?.message || err || '');
      if (!lastData) {
        const is404 = /not found|404/i.test(msg);
        elProcCount.textContent = is404 ? '需重启桥接生效' : `采集失败：${msg || '未知错误'}`;
        if (is404) {
          elMemSub.textContent = '当前运行的桥接进程尚未加载 /api/console/system-resources，请点「15 桥接控制 → 重启桥接」后自动恢复。';
          elCpuSub.textContent = '等待桥接重启加载新后端接口…';
        }
      }
    } finally {
      inFlight = false;
    }
  }

  function restartTimer() {
    if (timer) clearInterval(timer);
    timer = setInterval(() => { void tick(); }, pollMs);
  }

  elRateGroup?.addEventListener('click', (e) => {
    const btn = e.target.closest?.('[data-rm-rate]');
    if (!btn) return;
    const nextMs = Number(btn.dataset.rmRate);
    if (!INTERVAL_OPTIONS.includes(nextMs) || nextMs === pollMs) return;
    pollMs = nextMs;
    try { localStorage.setItem(STORAGE_INTERVAL, String(pollMs)); } catch {}
    elRateGroup.querySelectorAll('[data-rm-rate]').forEach((b) => {
      const on = Number(b.dataset.rmRate) === pollMs;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    restartTimer();
    if (!paused) void tick({ force: true });
  });

  elCollapseToggle.addEventListener('click', () => {
    collapsed = !collapsed;
    try { localStorage.setItem(STORAGE_COLLAPSED, collapsed ? '1' : '0'); } catch {}
    syncUiFlags();
  });

  elProcsToggle.addEventListener('click', () => {
    procsOpen = !procsOpen;
    try { localStorage.setItem(STORAGE_PROCS_OPEN, procsOpen ? '1' : '0'); } catch {}
    syncUiFlags();
  });

  elPauseToggle.addEventListener('click', () => {
    paused = !paused;
    syncUiFlags();
    if (!paused) void tick({ force: true });
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && isMonitorActive()) void tick();
  });

  syncUiFlags();
  void tick({ force: true });
  restartTimer();

  const handle = {
    refreshNow: () => void tick(),
    dispose: () => { if (timer) clearInterval(timer); }
  };
  window.__CONSOLE_RESOURCE_MONITOR__ = handle;
  return handle;
}

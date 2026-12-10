// 控制台开发日志/更新日志读模型：展示脱敏 + README 更新日志解析。
// 从 console-server.js 抽出，保持纯函数，不依赖 HTTP/会话状态。

// 开发日志展示前置脱敏：控制台是开发者视图，不展示会话号、QQ、群名和本机路径。
// 只改「展示副本」，README 原文保持不变。
export function sanitizeDevLogText(text, { names = [], ids = [] } = {}) {
  let s = String(text ?? '');
  // 去掉“（日期 用户要求）”里的需求来源字样，只保留日期。
  s = s.replace(/（(\d{4}-\d{2}-\d{2})\s*用户要求[^）]*）/g, '（$1）');
  s = s.replace(/（[^）]*用户要求[^）]*）/g, '');
  const replacements = [
    [/用户明确要求/g, '明确需求'],
    [/用户要求/g, '需求'],
    [/用户反馈/g, '实测反馈'],
    [/用户指定/g, '指定'],
    [/用户选择/g, '设计选择'],
    [/用户认为/g, '评估认为'],
    [/用户截图/g, '截图'],
    [/用户问/g, '问题'],
    [/用户输入/g, '输入'],
    [/用户可见/g, '可见']
  ];
  for (const [re, to] of replacements) s = s.replace(re, to);
  // 群名/昵称按当前会话列表替换，避免在日志里泄露私人群名。
  const redactions = [...new Map((names || []).map((n) => {
    if (typeof n === 'string') return [n, '某群'];
    return [String(n?.name || ''), String(n?.replacement || '某群')];
  }).filter(([name]) => name.length >= 2)).entries()]
    .sort((a, b) => b[0].length - a[0].length);
  for (const [name, replacement] of redactions) s = s.split(name).join(replacement);
  // 会话 key / 群号 / QQ / 本机绝对路径。
  s = s.replace(/\b(group|private):\d+\b/gi, '$1:…');
  s = s.replace(/((?:QQ|qq)\s*[:：]?\s*)\d{5,12}/g, '$1***');
  s = s.replace(/(群号?\s*[:：]?\s*)\d{5,12}/g, '$1***');
  // 已知会话/管理员 QQ 的裸数字也要处理（日志里常有“例如 100002004”这种写法）。
  const knownIds = [...new Set((ids || []).map(String).filter((x) => /^\d{5,12}$/.test(x)))]
    .sort((a, b) => b.length - a.length);
  for (const id of knownIds) s = s.split(id).join('***');
  s = s.replace(/[A-Za-z]:[\\/][^\s，。；、）]+/g, '[本地路径]');
  // 常见密钥形态兜底（正常更新日志不应出现）。
  s = s.replace(/\b(Bearer\s+)[A-Za-z0-9%_.+/=-]{20,}/gi, '$1***');
  s = s.replace(/((?:token|api[_-]?key|password|secret|cookie)\s*[:=：]\s*)[^\s，。；、]+/gi, '$1***');
  return s;
}

// 开发日志：从 README 的「更新日志」章节解析出结构化条目。
// 只读、无网络；按 mtime/size 缓存，避免控制台轮询反复解析整份 README。
export function parseChangelogMarkdown(markdown, { maxSections = 80, maxEntries = 1200 } = {}) {
  const text = String(markdown || '');
  const start = text.search(/(?:^|\n)## 更新日志\s*\n/);
  if (start < 0) return { sections: [], entries: 0 };
  const startAt = text[start] === '\n' ? start + 1 : start;
  let block = text.slice(startAt);
  const next = block.search(/\n## (?!更新日志)/);
  if (next >= 0) block = block.slice(0, next);
  const parts = block.split(/\n(?=### )/).slice(0, maxSections);
  const sections = [];
  let total = 0;
  for (const part of parts) {
    const lines = part.split('\n');
    const heading = String(lines.shift() || '').replace(/^###\s*/, '').trim();
    if (!heading) continue;
    const entries = [];
    let cur = null;
    for (const line of lines) {
      if (/^- /.test(line)) {
        if (cur) entries.push(cur);
        const raw = line.slice(2).trim();
        const m = /^\*\*(.+?)\*\*(.*)$/.exec(raw);
        cur = {
          title: m ? m[1].trim() : raw.slice(0, 80),
          body: m ? m[2].replace(/^[：:]\s*/, '').trim() : ''
        };
      } else if (cur) {
        const add = line.trim();
        if (add) cur.body = `${cur.body}${cur.body ? '\n' : ''}${add}`;
      }
    }
    if (cur) entries.push(cur);
    for (const e of entries) {
      const dm = /(\d{4}-\d{2}-\d{2})/.exec(`${e.title} ${e.body}`);
      e.date = dm ? dm[1] : '';
    }
    if (entries.length) {
      total += entries.length;
      sections.push({ title: heading, entries: entries.slice(0, maxEntries) });
    }
    if (total >= maxEntries) break;
  }
  return { sections, entries: total };
}

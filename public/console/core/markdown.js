// 控制台公共 HTML 转义与极简 Markdown 渲染（R5-5 模块化事实源）。
//
// 安全约束：**先转义再拼标签**。所有文本都过 esc()，链接只放行 http/https，
// 防止角色卡或配置说明里的 <script> / javascript: 被浏览器执行。

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

export function renderMdInline(text) {
  let s = esc(text);
  s = s.replace(/`([^`]+)`/g, (_, c) => `<code>${c}</code>`);
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  return s;
}

export function renderMd(md) {
  const lines = String(md ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let inCode = false;
  let codeBuf = [];
  let listType = null;   // 'ul' | 'ol' | null
  let inQuote = false;

  const closeList = () => { if (listType) { out.push('</' + listType + '>'); listType = null; } };
  const closeQuote = () => { if (inQuote) { out.push('</blockquote>'); inQuote = false; } };

  const inline = (t) => {
    let s = esc(t);
    s = s.replace(/`([^`]+)`/g, (_, c) => `<code>${c}</code>`);
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');
    const safeHref = (u) => (/^https?:\/\//i.test(u) ? u : '');
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, text, url) => {
      const href = safeHref(url);
      return href ? `<a href="${href}" target="_blank" rel="noopener noreferrer">${text}</a>` : text;
    });
    s = s.replace(/&lt;(https?:\/\/[^\s&]+)&gt;/g, (_m, url) =>
      `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`);
    return s;
  };

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');

    if (/^\s*```/.test(line)) {
      if (inCode) { out.push('<pre class="md-code">' + esc(codeBuf.join('\n')) + '</pre>'); codeBuf = []; inCode = false; }
      else { closeList(); closeQuote(); inCode = true; }
      continue;
    }
    if (inCode) { codeBuf.push(raw); continue; }

    if (!line.trim()) { closeList(); closeQuote(); continue; }

    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      closeList(); closeQuote();
      const lvl = Math.min(h[1].length + 2, 6);
      out.push(`<h${lvl} class="md-h">${inline(h[2])}</h${lvl}>`);
      continue;
    }

    const q = /^\s*>\s?(.*)$/.exec(line);
    if (q) {
      closeList();
      if (!inQuote) { out.push('<blockquote class="md-quote">'); inQuote = true; }
      out.push('<p>' + inline(q[1]) + '</p>');
      continue;
    }
    closeQuote();

    const ul = /^\s*[-*+]\s+(.*)$/.exec(line);
    if (ul) {
      if (listType !== 'ul') { closeList(); out.push('<ul class="md-ul">'); listType = 'ul'; }
      out.push('<li>' + inline(ul[1]) + '</li>');
      continue;
    }

    const ol = /^\s*\d+\.\s+(.*)$/.exec(line);
    if (ol) {
      if (listType !== 'ol') { closeList(); out.push('<ol class="md-ol">'); listType = 'ol'; }
      out.push('<li>' + inline(ol[1]) + '</li>');
      continue;
    }
    closeList();

    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { out.push('<hr class="md-hr">'); continue; }

    out.push('<p>' + inline(line) + '</p>');
  }
  if (inCode && codeBuf.length) out.push('<pre class="md-code">' + esc(codeBuf.join('\n')) + '</pre>');
  closeList(); closeQuote();
  return out.join('\n');
}

// 联网搜索与网页抓取插件配置项。
export function createConfigItems(ctx) {
  const readTiebaAuth = () => ctx.secrets.readJson('tieba-auth.json') || {};
  return [
    {
      key: 'webSearchProxy',
      label: '联网搜索代理',
      group: '连接',
      kind: 'text',
      restart: false,
      doc: `## 联网搜索代理

\`web_search\` 工具访问 Bing / DuckDuckGo 时用的代理。

### 什么时候需要
本机直连 Bing 被限流、超时，或想固定搜索出口地区时。

### 格式
\`http://127.0.0.1:7897\`。

### 生效方式
改完**立即生效**。`,
      get: () => String(ctx.config.get().proxy || ''),
      set: (value) => {
        const v = String(value || '').trim();
        if (v && !/^https?:\/\/[^\s]+$/i.test(v)) throw new Error('代理地址应形如 http://127.0.0.1:7897');
        ctx.config.set('proxy', v);
      }
    },
    {
      key: 'tiebaCookie',
      label: '百度贴吧 Cookie（BDUSS / 完整 Cookie）',
      group: '凭据',
      kind: 'secret',
      restart: false,
      doc: `## 百度贴吧 Cookie

用于 \`web_fetch\` / \`qq_crawl_web\` 读取百度贴吧帖子（\`tieba.baidu.com/p/帖子ID\`）的楼主正文、前排回复与配图。
未配置时，贴吧通常会对匿名请求直接返回「百度安全验证」导致读不到内容。

### 怎么取
1. 浏览器登录 <https://tieba.baidu.com> 并随便打开一篇帖子；
2. 按 \`F12\` → **Network（网络）** → 刷新页面 → 点开第一条帖子文档请求 → 复制请求头里的 \`Cookie\` 整串粘贴到这里（推荐，含 \`BAIDUID\` / \`BDUSS\` / \`STOKEN\` 最稳）；
3. 或者直接到 **Application → Cookies → tieba.baidu.com**，只复制 \`BDUSS\` 的值也可以（程序会自动补成 \`BDUSS=...\`）。

### 生效方式
改完**立即生效**（每次抓贴吧时动态读取 \`state/tieba-auth.json\`，无需重启桥接或 DSH）。

### 安全
仅保存在本机 \`state/tieba-auth.json\`，且只向百度贴吧官方域名发送；不写日志、不进仓库。如果遇到强风控或登录态过期，会如实提示打不开，不会绕过验证码。`,
      get: () => {
        const obj = readTiebaAuth();
        return String(obj.cookie || obj.BDUSS || '');
      },
      set: (value) => {
        const cleaned = String(value || '')
          .replace(/[\r\n]+/g, ' ')
          .replace(/^\s*cookie\s*:\s*/i, '')
          .replace(/；/g, ';')
          .trim();
        if (cleaned && /[^\x20-\x7e]/.test(cleaned)) {
          throw new Error('Cookie 不能包含中文或全角字符，请检查是否误保留了示例文字');
        }
        if (cleaned && cleaned.length < 6) {
          throw new Error('这个值太短了，确认没复制错吗？');
        }
        const obj = readTiebaAuth();
        if (cleaned) {
          obj.cookie = cleaned;
          delete obj.BDUSS;
          delete obj.STOKEN;
          delete obj.BAIDUID;
        } else {
          delete obj.cookie;
          delete obj.BDUSS;
          delete obj.STOKEN;
          delete obj.BAIDUID;
        }
        ctx.secrets.writeJson('tieba-auth.json', obj);
      }
    }
  ];
}

// 回归测试：百度贴吧帖子解析与受控读取（src/tieba-post.js）。
//
// 覆盖：
//   1. URL 判定与规范化（识别合法贴吧帖子页，拒绝非贴吧/内网/伪造后缀域名）
//   2. Cookie 组装（支持整串 Cookie、裸 BDUSS、去换行与 Cookie: 前缀；主域名白名单隔离）
//   3. 安全验证页 / 删帖页 / 登录墙必须判 ok:false（绝不能当正文）
//   4. PC 帖子 HTML 解析（标题/吧名/回复数/楼层作者/正文/配图，排除小黄脸与头像）
//   5. 移动端 JSON 接口解析（getPbData 的 post_list、图帖提示、楼中楼预览）
//   6. fetchTiebaPost 回退链（PC 被拦时尝试 JSON 备用；明确删帖不重复请求；不泄露 Cookie 到外域）
//   7. 贴吧图床 Referer 映射（web_view_image 防盗链）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isTiebaPostUrl,
  extractTiebaThreadInfo,
  isTiebaCookieHost,
  buildTiebaCookieHeader,
  detectTiebaBlock,
  parseTiebaPostHtml,
  parseTiebaPbJson,
  fetchTiebaPost
} from '../src/tieba-post.js';
import { refererForHost } from '../src/web-image-fetch.js';

let pass = 0;
let fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) pass++;
  else fail++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
};

console.log('── 1. URL 判定与规范化 ──');
{
  const yes = [
    ['https://tieba.baidu.com/p/11228525060?share_from=qq', '11228525060', 1, false, 'https://tieba.baidu.com/p/11228525060'],
    ['http://tieba.baidu.com/p/987654321?pn=3&see_lz=1', '987654321', 3, true, 'https://tieba.baidu.com/p/987654321?pn=3&see_lz=1'],
    ['https://tiebac.baidu.com/p/11228525060', '11228525060', 1, false, 'https://tieba.baidu.com/p/11228525060'],
    ['https://m.tieba.baidu.com/p/11228525060', '11228525060', 1, false, 'https://tieba.baidu.com/p/11228525060'],
    ['https://jump2.bdimg.com/p/11228525060', '11228525060', 1, false, 'https://tieba.baidu.com/p/11228525060'],
    ['https://tieba.baidu.com/mo/q/m?kz=11228525060&pn=2', '11228525060', 2, false, 'https://tieba.baidu.com/p/11228525060?pn=2']
  ];
  for (const [u, tid, pn, seeLz, canonical] of yes) {
    const info = extractTiebaThreadInfo(u);
    check(`识别 ${u}`, isTiebaPostUrl(u) && info?.tid === tid && info?.pn === pn && info?.seeLz === seeLz && info?.canonicalUrl === canonical, JSON.stringify(info));
  }

  const no = [
    'https://tieba.baidu.com/f?kw=arknights',
    'https://tieba.baidu.com/p/abc',
    'https://tieba.baidu.com.evil.com/p/11228525060',
    'https://evil.com/p/11228525060',
    'http://127.0.0.1/p/11228525060',
    'javascript:alert(1)',
    ''
  ];
  for (const u of no) {
    check(`拒绝非贴吧帖子 ${u || '(空)'}`, isTiebaPostUrl(u) === false);
  }
}

console.log('\n── 2. Cookie 组装与主机白名单 ──');
{
  check('裸 BDUSS 自动补全键名', buildTiebaCookieHeader('abc123token') === 'BDUSS=abc123token');
  check('带 Cookie: 前缀、全角分号与中文字符会安全清理', buildTiebaCookieHeader('Cookie: BAIDUID=1；\r\n BDUSS=值abc2') === 'BAIDUID=1;  BDUSS=abc2' || buildTiebaCookieHeader('Cookie: BAIDUID=1；\r\n BDUSS=值abc2') === 'BAIDUID=1; BDUSS=abc2');
  check('对象优先保留整串并补齐独立字段', buildTiebaCookieHeader({ cookie: 'BAIDUID=a1; BDUSS=b2', STOKEN: 's3' }) === 'BAIDUID=a1; BDUSS=b2; STOKEN=s3');
  check('对象内裸 cookie 字段补 BDUSS=', buildTiebaCookieHeader({ cookie: 'onlybdussvalue' }) === 'BDUSS=onlybdussvalue');
  check('空对象返回空串', buildTiebaCookieHeader({}) === '');
  check('官方贴吧域名允许带 Cookie', isTiebaCookieHost('tieba.baidu.com') && isTiebaCookieHost('c.tieba.baidu.com'));
  check('外部域名禁止带 Cookie', !isTiebaCookieHost('evil.com') && !isTiebaCookieHost('tieba.baidu.com.evil.com') && !isTiebaCookieHost('127.0.0.1'));
}

console.log('\n── 3. 安全验证 / 删帖 / 登录墙拦截 ──');
{
  // 真实抓到的 403 百度安全验证页（来自 2026-11-25 群内实测）
  const verifyHtml = '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>百度安全验证</title></head><body></body></html>';
  const bNoCookie = detectTiebaBlock(verifyHtml, 403, { hasCookie: false });
  check('403 百度安全验证被识别', bNoCookie.blocked === true && bNoCookie.blockKind === 'verify');
  check('无 Cookie 时提示可在控制台配置', /未配置贴吧登录态|控制台/.test(bNoCookie.message), bNoCookie.message);

  const bWithCookie = detectTiebaBlock(verifyHtml, 403, { hasCookie: true });
  check('有 Cookie 时提示可能过期或风控', bWithCookie.blocked && /过期|风控/.test(bWithCookie.message), bWithCookie.message);

  const deletedHtml = '<html><head><title>贴吧404</title></head><body>很抱歉，该贴已被删除</body></html>';
  const bDel = detectTiebaBlock(deletedHtml, 200, { hasCookie: true });
  check('删帖页识别为 deleted', bDel.blocked === true && bDel.blockKind === 'deleted');

  const loginHtml = '<html><head><title>请先登录_百度贴吧</title></head><body>登录后查看</body></html>';
  const bLogin = detectTiebaBlock(loginHtml, 200, { hasCookie: false });
  check('登录页识别为 login', bLogin.blocked === true && bLogin.blockKind === 'login');
}

console.log('\n── 4. PC 帖子 HTML 解析 ──');
{
  const sampleHtml = `<!DOCTYPE html><html><head>
    <title>别管强度了_明日方舟吧_百度贴吧</title>
    <script>
      var PageData = {};
      PageData.forum = { forum_name: "明日方舟" };
      PageData.thread = { title: "别管强度了", reply_num: 42 };
    </script>
  </head><body>
    <h1 class="core_title_txt pull-left">别管强度了</h1>
    <div class="l_post j_l_post" data-field='{"author":{"user_nickname":"罗德岛博士","user_name":"doc1"},"content":{"post_id":1001,"post_no":1,"date":"2026-11-25 19:20"}}'>
      <div id="post_content_1001" class="d_post_content j_d_post_content">
        什么150能量9增伤，无所谓忘了吧，如今我的眼中只有新皮肤！<br>
        <img class="BDE_Image" src="http://tiebapic.baidu.com/forum/pic/item/abc123.jpg" bpic="https://tiebapic.baidu.com/forum/pic/item/abc123_orig.jpg">
        <img class="BDE_Smiley" src="https://tb2.bdstatic.com/tb/editor/images/face/i_f01.png">
      </div>
    </div>
    <div class="l_post j_l_post" data-field='{"author":{"user_nickname":"前排吃瓜"},"content":{"post_id":1002,"post_no":2,"date":"2026-11-25 19:21"}}'>
      <div id="post_content_1002" class="d_post_content j_d_post_content">
        确实，强度是一时的，好看是一辈子的 &amp; 买爆
      </div>
    </div>
  </body></html>`;

  const parsed = parseTiebaPostHtml(sampleHtml, 'https://tieba.baidu.com/p/11228525060?share_from=qq', { hasCookie: true });
  check('HTML 解析 ok=true', parsed.ok === true);
  check('提取吧名', parsed.forum === '明日方舟', parsed.forum);
  check('提取标题', parsed.title === '别管强度了', parsed.title);
  check('提取回复数', parsed.replyNum === 42, String(parsed.replyNum));
  check('提取楼主名', parsed.author === '罗德岛博士', parsed.author);
  check('提取 2 个楼层', parsed.floors.length === 2, String(parsed.floors.length));
  check('楼层正文正确且解码实体', parsed.floors[1].text.includes('好看是一辈子的 & 买爆'), parsed.floors[1].text);
  check('提取原图配图（优先 bpic）', parsed.images.length === 1 && parsed.images[0] === 'https://tiebapic.baidu.com/forum/pic/item/abc123_orig.jpg', JSON.stringify(parsed.images));
  check('过滤贴吧小黄脸表情', !parsed.images.some((u) => u.includes('editor/images')));
  check('格式化文本包含吧名与前排楼层', parsed.text.includes('【明日方舟吧】别管强度了') && parsed.text.includes('2楼 前排吃瓜'));
}

console.log('\n── 4b. 移动 SSR HTML 解析（/mo/q/m 真实结构）──');
{
  const mobileHtml = `<!DOCTYPE html><html><head><title>别管强度了</title></head><body>
    <ul>
      <li tid="154179998108" fn="1" data-info="{&quot;un&quot;:&quot;fvjfessgr&quot;,&quot;floor_num&quot;:1,&quot;name_show&quot;:&quot;0\\u2103\\u5f00\\u6c34&quot;}" class="list_item post_list_item j_post_list_item">
        <div class="post_title_embed">别管强度了 </div>
        <span class="list_item_time">今天 15:04</span>
        <div class="content" lz="1">什么150能量9增伤，无所谓忘了吧<br>
          <div id="pb_less_imgs" class="pb_less_imgs">
            <div class="pb_img_item" data-url='http://tiebapic.baidu.com/forum/w%3D250/sign=aaa/pic1.jpg?tbpicau=2026-12-06&amp;src=http%3A%2F%2Ftiebapic.baidu.com%2Fforum%2Fpic%2Fitem%2Fpic1.jpg'></div>
            <div id="diversBanner">看高清大图，打开贴吧App<span></span></div>
          </div>
        </div>
        <div class="operate_statistic_wrapper"><div class="ti_func_btn btn_reply"><span class="btn_icon">122</span></div></div>
      </li>
      <li tid="154180002970" fn="2" data-info="{&quot;floor_num&quot;:2,&quot;name_show&quot;:&quot;Syo&quot;}" class="list_item post_list_item j_post_list_item">
        <span class="list_item_time">今天 15:05</span>
        <div class="content" lz="0">强度原来全在这上面了<img src="https://tb2.bdstatic.com/tb/editor/images/client/image_emoticon9.png"/></div>
        <div class="fr_list 2 j_floor_panel"><ul class="flist">
          <li class="list_item_floor j_list_item_floor"><a class="user_name ">黯灭:</a><span class="floor_content">？！占模了？！</span></li>
        </ul></div>
      </li>
    </ul>
    <script>var cfg = { forum_name: '明日方舟终末地', thread_id: '11228525060' };</script>
  </body></html>`;

  const mr = parseTiebaPostHtml(mobileHtml, 'https://tieba.baidu.com/p/11228525060', { hasCookie: true });
  check('移动 SSR 解析 ok=true', mr.ok === true);
  check('提取移动页吧名', mr.forum === '明日方舟终末地', mr.forum);
  check('提取移动页标题与回复数', mr.title === '别管强度了' && mr.replyNum === 122, `${mr.title}/${mr.replyNum}`);
  check('解码 data-info unicode 楼主名', mr.author === '0℃开水', mr.author);
  check('保留带签名的 data-url 并升级 https', mr.images.length === 1 && mr.images[0].startsWith('https://tiebapic.baidu.com/') && mr.images[0].includes('tbpicau=2026-12-06'), JSON.stringify(mr.images));
  check('剔除「看高清大图，打开贴吧App」导流横幅', !mr.text.includes('打开贴吧App'));
  check('提取楼中楼预览', mr.floors[1]?.subComments?.[0]?.author === '黯灭' && mr.floors[1]?.subComments?.[0]?.text === '？！占模了？！');
}

console.log('\n── 5. 移动端 JSON 接口解析（getPbData）──');
{
  const pbJson = {
    errno: 0,
    data: {
      is_exists: 1,
      forum: { name: '抽象' },
      thread: { thread_id: '11228525060', title: '纯图分享贴', reply_num: 18 },
      page: { pn: 1 },
      post_list: [
        {
          floor: 1,
          time: 1795606000,
          author: { show_name: '图楼楼主' },
          content: [
            { type: 3, origin_src: 'http://tiebapic.baidu.com/forum/pic/item/p1.jpg' }
          ]
        },
        {
          floor: 2,
          time: 1795606120,
          author: { show_name: '二楼回复' },
          content: [
            { type: 0, text: '这图太典了' },
            { type: 2, c: '滑稽' }
          ],
          sub_post_list: [
            { author: { show_name: '楼中楼甲' }, content: [{ type: 0, text: '哈哈确实' }] }
          ]
        }
      ]
    }
  };
  const r = parseTiebaPbJson(pbJson, 'https://tieba.baidu.com/p/11228525060', { hasCookie: true });
  check('JSON 解析 ok=true', r.ok === true);
  check('吧名与标题正确', r.forum === '抽象' && r.title === '纯图分享贴');
  check('纯图一楼配图升级为 https', r.images[0] === 'https://tiebapic.baidu.com/forum/pic/item/p1.jpg', r.images[0]);
  check('纯图一楼给出 web_view_image 提示', Array.isArray(r.notes) && r.notes.some((n) => n.includes('web_view_image')));
  check('楼中楼回复进入 text', r.text.includes('楼中楼甲：哈哈确实'));

  const errRes = parseTiebaPbJson({ errno: 320036, errmsg: '系统升级中' }, 'https://tieba.baidu.com/p/11228525060');
  check('非零 errno 返回 ok=false', errRes.ok === false && errRes.errno === 320036);
}

console.log('\n── 6. fetchTiebaPost 回退链与凭据传递 ──');
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-tieba-'));
  const authFile = path.join(tmpDir, 'tieba-auth.json');
  fs.writeFileSync(authFile, JSON.stringify({ cookie: 'BAIDUID=test1; BDUSS=secretbduss' }));
  try {
    const calls = [];
    const res = await fetchTiebaPost('https://tieba.baidu.com/p/11228525060?share_from=qq', {
      authFile,
      fetchImpl: async (url, maxChars, opts) => {
        calls.push({ url, maxChars, cookie: opts?.cookie, cookieHosts: opts?.cookieHosts });
        if (url.includes('/mo/q/m')) {
          return { statusCode: 403, contentType: 'text/html', url, body: '<title>百度安全验证</title>' };
        }
        return {
          statusCode: 200,
          contentType: 'application/json',
          url,
          body: JSON.stringify({
            errno: 0,
            data: {
              forum: { name: '测试吧' },
              thread: { thread_id: '11228525060', title: '备用接口成功', reply_num: 3 },
              post_list: [{ floor: 1, author: { show_name: '楼主' }, content: [{ type: 0, text: '你好贴吧' }] }]
            }
          })
        };
      }
    });
    check('主路径 403 时自动回退到 getPbData 并成功', res.ok === true && res.title === '备用接口成功' && calls.length === 2 && calls[0].url.includes('/mo/q/m?kz=11228525060'));
    check('两次请求都带了用户 Cookie 且限定官方域名白名单',
      calls.every((c) => c.cookie === 'BAIDUID=test1; BDUSS=secretbduss' && c.cookieHosts?.has('tieba.baidu.com')));

    // 删帖直接停止，不打备用接口
    let delCalls = 0;
    const delRes = await fetchTiebaPost('https://tieba.baidu.com/p/11228525060', {
      authFile,
      fetchImpl: async (url) => {
        delCalls++;
        return { statusCode: 404, contentType: 'text/html', url, body: '<title>贴吧404</title>该贴已被删除' };
      }
    });
    check('删帖直接返回 deleted 不重复请求', delRes.ok === false && delRes.blockKind === 'deleted' && delCalls === 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

console.log('\n── 7. 贴吧图床 Referer 映射 ──');
{
  check('tiebapic.baidu.com 带贴吧 Referer', refererForHost('tiebapic.baidu.com') === 'https://tieba.baidu.com/');
  check('imgsa.baidu.com 带贴吧 Referer', refererForHost('imgsa.baidu.com') === 'https://tieba.baidu.com/');
  check('imgsrc.baidu.com 带贴吧 Referer', refererForHost('imgsrc.baidu.com') === 'https://tieba.baidu.com/');
}

console.log(`\n${fail === 0 ? '✅' : '❌'} ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);

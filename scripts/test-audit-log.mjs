// R5-3 行为回归：审计脱敏、原子写盘与有界运行日志（src/bridge/audit-log.js）
//
// 覆盖两类断言：
//   1. 必须拦截：会话 agentToken、本机敏感路径/API Key、双层转义工具参数凭据、__proto__ 原型链污染键
//   2. 必须放行：普通中文/英文聊天文本、正常工具参数、UTF-8 BOM JSON 文件读取、超长日志有界裁剪
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createAuditLogger,
  readJsonSafe,
  atomicWriteJson,
  atomicWriteText
} from '../src/bridge/audit-log.js';

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) {
    pass += 1;
    console.log(`PASS ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-audit-log-'));
try {
  // 1. readJsonSafe / atomicWriteJson / atomicWriteText
  {
    const bomFile = path.join(tmp, 'bom.json');
    fs.writeFileSync(bomFile, '\uFEFF{"hello":"world","n":42}', 'utf8');
    const parsed = readJsonSafe(bomFile, null, true);
    check('必须放行：readJsonSafe 剥离 UTF-8 BOM', parsed?.hello === 'world' && parsed?.n === 42);
    check('缺文件非必需时返回 fallback', readJsonSafe(path.join(tmp, 'missing.json'), { ok: 1 })?.ok === 1);
    let threw = false;
    try { readJsonSafe(path.join(tmp, 'missing.json'), null, true); } catch { threw = true; }
    check('必须拦截：required=true 缺文件抛错', threw);

    const outJson = path.join(tmp, 'sub', 'atomic.json');
    atomicWriteJson(outJson, { a: 1 });
    check('atomicWriteJson 自动建目录并写盘', readJsonSafe(outJson, null)?.a === 1);

    const outTxt = path.join(tmp, 'sub', 'note.txt');
    atomicWriteText(outTxt, '达妮娅\n');
    check('atomicWriteText 原子写文本', fs.readFileSync(outTxt, 'utf8') === '达妮娅\n');
  }

  // 2. 敏感文本与多层转义工具参数脱敏
  {
    const tokens = new Set([('test-fixture-' + 'a'.repeat(16))]);
    const printed = [];
    const logger = createAuditLogger({
      stateDir: tmp,
      knownAgentTokens: tokens,
      print: (line) => printed.push(line)
    });

    check('必须放行：正常聊天文本原样保留',
      logger.redactSensitiveText('今天群里聊了新番和猫猫表情包！') === '今天群里聊了新番和猫猫表情包！');

    const tokenRedacted = logger.redactSensitiveText('参数 token=' + ('test-fixture-' + 'a'.repeat(16)) + ' 请查收');
    check('必须拦截：已知 agentToken 被脱敏为 ***', !tokenRedacted.includes(('test-fixture-' + 'a'.repeat(16))) && tokenRedacted.includes('***'));

    const pathRedacted = logger.redactSensitiveText('路径 C:\\Users\\you\\secret.txt 泄露');
    check('必须拦截：SENSITIVE_RE 命中本机路径脱敏', !pathRedacted.includes('C:\\Users\\you'));

    // 双层 JSON 字符串 + 敏感键 + __proto__ 污染尝试
    const doubleEncoded = JSON.stringify(JSON.stringify({
      key: 'group:123',
      text: '你好呀',
      token: ('test-fixture-' + 'a'.repeat(16)),
      nested: { Authorization: 'Bearer sk-test-fixture-000000000000000000000000' },
      __proto__: { polluted: true }
    }));
    const sanitized = logger.sanitizeToolArgs(doubleEncoded);
    check('必须拦截：双层转义工具参数里的 token/Authorization 被脱敏',
      !sanitized.includes(('test-fixture-' + 'a'.repeat(16))) && !sanitized.includes('sk-1234567890'));
    check('必须放行：工具参数中的普通字段保留', sanitized.includes('你好呀') && sanitized.includes('group:123'));
    check('必须拦截：__proto__ 不会污染 Object.prototype', ({}).polluted === undefined);

    // 3. 活动日志、反馈与工具日志有界落盘
    for (let i = 0; i < 510; i++) logger.appendActivity(`msg-${i} agtok_secret_998877`);
    const tail = logger.readActivityTail(5);
    const tailLines = tail.split('\n').filter(Boolean);
    check('readActivityTail 返回最新 N 行且不含明文 token',
      tailLines.length === 5 && tailLines.at(-1).includes('msg-509') && !tail.includes(('test-fixture-' + 'a'.repeat(16))));

    logger.appendFeedbackEntry({ key: 'group:1', message: '报错带 token agtok_secret_998877' });
    const fb = logger.readFeedbackEntries();
    check('反馈条目自动脱敏', fb.length === 1 && !fb[0].message.includes(('test-fixture-' + 'a'.repeat(16))));

    logger.appendToolLog({ tool: 'qq_send_message', args: doubleEncoded, error: ('test-fixture-' + 'a'.repeat(16)) });
    const tools = logger.readToolLog(10);
    check('工具调用日志落盘且 args/error 双重脱敏',
      tools.length === 1
      && !String(tools[0].args).includes(('test-fixture-' + 'a'.repeat(16)))
      && !String(tools[0].error).includes(('test-fixture-' + 'a'.repeat(16))));

    logger.log('启动检查 agtok_secret_998877');
    check('bridge.log 输出同样脱敏', printed.length === 1 && !printed[0].includes(('test-fixture-' + 'a'.repeat(16))));
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`✅ ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);

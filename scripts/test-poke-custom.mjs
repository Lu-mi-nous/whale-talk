// 回归测试：自定义拍一拍文案读取与自拍回显（src/poke-text.js / social-engine / messaging / wake）。
//
// 事故（2026-11-26，group:100002013）：
//   机器人调用 qq_send_poke 拍群友「示例群友A」，QQ 群内显示
//   「蠢鱼1号 拍了拍 示例群友A 的背，并叫了声爸爸」，随后对方调侃「好大儿」「不是你拍我叫我爹的吗」，
//   但机器人一脸茫然回「哪只耳朵听见叫爹了」。
//   真因：handlePokeNotice 把 sender_id === self_id 的 notify/poke 回显直接 return 丢弃，
//   sendPoke 写入的占位记录「[拍一拍] 你拍了拍 示例群友A」从未拿到自定义 suffix。
import {
  extractPokeDetails,
  formatPokeText,
  formatCustomPokeClause,
  registerPokeEchoSource,
  waitForSelfPokeEcho,
  notifySelfPokeEcho
} from '../src/poke-text.js';
import { createSocialEngine } from '../src/social-engine.js';
import { createMessagingCommands } from '../src/console/commands/messaging.js';
import { buildPokeSelfStatusBits } from '../src/pipeline/wake.js';

let pass = 0;
let fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) pass++;
  else fail++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
};

console.log('── 1. extractPokeDetails / formatPokeText / formatCustomPokeClause ──');
{
  const d1 = extractPokeDetails({ action: '拍了拍', suffix: '的背，并叫了声爸爸' });
  check('直接提取 action/suffix', d1.action === '拍了拍' && d1.suffix === '的背，并叫了声爸爸');

  const d2 = extractPokeDetails({
    raw_info: [
      { type: 'qq', uid: '1000000001' },
      { type: 'nor', txt: '亲了亲' },
      { type: 'qq', uid: '9100000005' },
      { type: 'nor', txt: '的日灵，前辈我稀饭你' }
    ]
  });
  check('raw_info 回退提取 action/suffix', d2.action === '亲了亲' && d2.suffix === '的日灵，前辈我稀饭你', JSON.stringify(d2));

  const tSelfCustom = formatPokeText({ actor: '我', target: '示例群友A', action: '拍了拍', suffix: '的背，并叫了声爸爸', isSelf: true });
  check('自拍带自定义后缀保留完整文案', tSelfCustom === '[拍一拍] 你 拍了拍 示例群友A 的背，并叫了声爸爸', tSelfCustom);

  const tSelfPlain = formatPokeText({ actor: '我', target: '小明', action: '拍了拍', suffix: '', isSelf: true });
  check('自拍默认无后缀保持旧文案', tSelfPlain === '[拍一拍] 你拍了拍 小明', tSelfPlain);

  const tOther = formatPokeText({ actor: '群友H', target: '达妮娅的西西', action: '亲了亲', suffix: '的日灵，前辈我稀饭你' });
  check('群友互相拍使用对方昵称与自定义文案', tOther === '[拍一拍] 群友H 亲了亲 达妮娅的西西 的日灵，前辈我稀饭你', tOther);

  check('默认拍了拍无后缀不产生冗余短语', formatCustomPokeClause({ action: '拍了拍', suffix: '' }) === '');
  check('带自定义后缀生成状态短语', formatCustomPokeClause({ action: '拍了拍', suffix: '的背，并叫了声爸爸' }) === '拍了拍 你 的背，并叫了声爸爸');
  check('自定义动词（亲了亲）生成状态短语', formatCustomPokeClause({ action: '亲了亲', suffix: '' }) === '亲了亲 你');
}

console.log('\n── 2. appendSocialV2Poke：自拍回显就地升级且不入未读 ──');
{
  const conversations = new Map();
  const journal = [];
  const getSocialV2State = (key) => {
    if (!conversations.has(key)) {
      conversations.set(key, {
        lastUnreadSeq: 5,
        lastIncomingAt: 1000,
        recentMessages: [],
        unread: [],
        activeTopics: [],
        wakeConfig: { noActionCount: 0 }
      });
    }
    return conversations.get(key);
  };
  const engine = createSocialEngine({
    cfg: { ownerQQ: 1000000000, socialV2: { context: { recentLimit: 20, unreadLimit: 10 } } },
    getSocialV2State,
    saveSocialV2State: () => {},
    appendContextMessage: (_dir, _key, msg) => journal.push(msg),
    STATE_DIR: 'state',
    seenForwardIds: new Map(),
    redactKnownTokensOnly: (s) => s
  });

  const st = getSocialV2State('group:100002013');
  // 场景 A：sendPoke 先写入占位记录，随后 notify/poke 回显到达
  st.recentMessages.push({
    sender: '我',
    text: '[拍一拍] 你拍了拍 示例群友A',
    plain: '[拍一拍] 你拍了拍 示例群友A',
    tail: '[拍一拍] 你拍了拍 示例群友A',
    kind: 'poke',
    isSelf: true,
    poke: { targetId: '9100000010', targetIsSelf: false, groupId: '100002013' },
    time: Date.now()
  });
  const upgraded = engine.appendSocialV2Poke('group:100002013', {
    sender: '我',
    userId: '1000000001',
    targetId: '9100000010',
    targetName: '示例群友A',
    targetIsSelf: false,
    isSelf: true,
    groupId: '100002013',
    action: '拍了拍',
    suffix: '的背，并叫了声爸爸'
  });
  check('占位自拍记录被就地升级，不产生重复条', st.recentMessages.length === 1 && upgraded === st.recentMessages[0]);
  check('升级后的文本包含自定义后缀', upgraded.text.includes('的背，并叫了声爸爸'), upgraded.text);
  check('自拍回显绝不进入 unread、不改动 lastUnreadSeq / lastIncomingAt',
    st.unread.length === 0 && st.lastUnreadSeq === 5 && st.lastIncomingAt === 1000);

  // 场景 B：他人拍他人，带 targetName 与自定义文案
  const otherPoke = engine.appendSocialV2Poke('group:100002013', {
    sender: '小龙娘',
    userId: '10001',
    targetId: '9100000006',
    targetName: '西西',
    targetIsSelf: false,
    groupId: '100002013',
    action: '拍了拍',
    suffix: '的大嘴花，然后被吃了！'
  });
  check('他人拍一拍包含被拍对象昵称和后缀', otherPoke.text === '[拍一拍] 小龙娘 拍了拍 西西 的大嘴花，然后被吃了！', otherPoke.text);
  check('他人拍一拍正常进入 unread 并保存 poke.suffix', st.unread.length === 1 && otherPoke.poke.suffix === '的大嘴花，然后被吃了！');
  check('他人拍别人标 addressedElsewhere=true', otherPoke.addressedElsewhere === true);
  const selfPoke = engine.appendSocialV2Poke('group:100002013', {
    sender: '示例群友C',
    userId: '9100000003',
    targetId: '1000000001',
    targetName: '大肥鱼装AI',
    targetIsSelf: true,
    groupId: '100002013',
    action: '捏了捏',
    suffix: ''
  });
  check('他人拍自己标 addressedElsewhere=false', selfPoke.addressedElsewhere === false);
}

console.log('\n── 3. sendPoke 实时等待自拍回显并直接返回自定义文案 ──');
{
  const state = {
    lastUnreadSeq: 0,
    recentMessages: [],
    unread: [],
    sendTimes: [],
    wakeConfig: { noActionCount: 0 }
  };
  const engine = createSocialEngine({
    cfg: { ownerQQ: 1000000000, socialV2: { context: { recentLimit: 20, unreadLimit: 10 } } },
    getSocialV2State: () => state,
    saveSocialV2State: () => {},
    appendContextMessage: () => {},
    STATE_DIR: 'state',
    seenForwardIds: new Map(),
    redactKnownTokensOnly: (s) => s
  });
  const commands = createMessagingCommands({
    config: { cfg: { socialV2: { send: {}, context: { recentLimit: 20 } } }, log: () => {} },
    operations: { live: { currentMode: 'whale' }, ops: { isTokenFused: () => false }, appendActivity: () => {} },
    sessions: { socialV2: { paused: false }, getSocialV2State: () => state, saveSocialV2State: () => {} },
    social: { modeAllowed: () => true },
    messaging: {
      bot: {
        raw: async () => {
          // 模拟 QQ 在 20ms 后推送自拍 notify/poke 回显
          setTimeout(() => {
            const msg = engine.appendSocialV2Poke('group:100002013', {
              sender: '我',
              userId: '1000000001',
              targetId: '9100000010',
              targetName: '示例群友A',
              targetIsSelf: false,
              isSelf: true,
              groupId: '100002013',
              action: '拍了拍',
              suffix: '的背，并叫了声爸爸'
            });
            notifySelfPokeEcho('group:100002013', '9100000010', msg);
          }, 20);
        }
      },
      resolveGroupMemberName: async () => '示例群友A',
      resolvePokeTarget: ({ ref }) => ({ ok: true, userId: ref, reason: 'numeric' }),
      isSymbolicPokeRef: () => false
    }
  });

  registerPokeEchoSource(true);
  try {
    const res = await commands.sendPoke({
      body: { key: 'group:100002013', targetUserId: '9100000010' },
      headerToken: 'tok',
      agentTokenOk: () => true,
      toolEnabled: () => true
    });
    check('sendPoke 返回 ok 且直接带出自定义 suffix 与 text',
      res.ok === true
      && res.suffix === '的背，并叫了声爸爸'
      && res.text === '[拍一拍] 你 拍了拍 示例群友A 的背，并叫了声爸爸',
      JSON.stringify(res));
    check('recentMessages 中只保留 1 条且含完整自定义文案（无占位副本）',
      state.recentMessages.length === 1 && state.recentMessages[0].text.includes('的背，并叫了声爸爸'));
    check('未污染 unread', state.unread.length === 0);
  } finally {
    registerPokeEchoSource(false);
  }
}

console.log('\n── 4. buildPokeSelfStatusBits 展示自定义拍一拍文案 ──');
{
  const bits = buildPokeSelfStatusBits([
    {
      sender: '群友甲',
      userId: '123456',
      isSelf: false,
      poke: { targetIsSelf: true, action: '拍了拍', suffix: '的小鱼干' }
    }
  ]);
  check('状态行含 QQ 号与自定义后缀', bits.length === 1 && bits[0].includes('QQ=123456') && bits[0].includes('拍了拍 你 的小鱼干'), bits[0]);

  const plainBits = buildPokeSelfStatusBits([
    {
      sender: '群友乙',
      userId: '654321',
      isSelf: false,
      poke: { targetIsSelf: true, action: '拍了拍', suffix: '' }
    }
  ]);
  check('普通无后缀拍一拍不加多余冒号', plainBits.length === 1 && plainBits[0].includes('群友乙 QQ=654321）'), plainBits[0]);
}

console.log(`\n${fail === 0 ? '✅' : '❌'} ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);

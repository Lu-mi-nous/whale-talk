// 会话级 Token 用量读模型：把 token-usage.json 的 sessionId 桶合成按 QQ 会话的两套口径。
// 从 console-server.js 抽出，避免控制台入口继续承载 session 读逻辑。
// 把 token-usage.json 的 sessionId 桶合成为「按 QQ 会话」的两套口径：
//   当前会话 = 映射里的 sessionId 对应的桶；累计 = 该 key 名下全部历史桶 + 摘要器桶。
// 轮换后旧 sessionId 的消耗不会从累计里消失，这是会话级统计的核心需求。
export function buildSessionUsageRows({ usage = {}, currentSessions = {}, displayName = () => '', today = '', scopeDay = '' } = {}) {
  const finish = (v = {}) => {
    const input = Number(v.input) || 0;
    const cacheRead = Number(v.cacheRead) || 0;
    const output = Number(v.output) || 0;
    const totalInput = input + cacheRead;
    return {
      input, cacheRead, output,
      reasoning: Number(v.reasoning) || 0,
      calls: Number(v.calls) || 0,
      totalInput,
      totalTokens: totalInput + output,
      cacheHitRate: totalInput > 0 ? Math.round((cacheRead / totalInput) * 1000) / 10 : 0
    };
  };
  const addInto = (target, source) => {
    target.input += Number(source?.input) || 0;
    target.cacheRead += Number(source?.cacheRead) || 0;
    target.output += Number(source?.output) || 0;
    target.reasoning += Number(source?.reasoning) || 0;
    target.calls += Number(source?.calls) || 0;
  };
  // 按日审阅：scopeDay 非空时，会话表的「当前 / 累计 / 摘要器」都只取那一天；
  // today 仍固定为真实今天（24 号卡的列不受日期下拉影响）。
  const scopeOf = (bucket) => (scopeDay ? (bucket?.days?.[scopeDay] || {}) : bucket);
  const rows = new Map();
  const unowned = [];
  const ensureRow = (key) => {
    let row = rows.get(key);
    if (!row) {
      row = {
        key,
        displayName: displayName(key) || key,
        sessionIds: [],
        current: finish({}),
        cumulative: { input: 0, cacheRead: 0, output: 0, reasoning: 0, calls: 0 },
        summarizer: { input: 0, cacheRead: 0, output: 0, calls: 0 },
        today: { input: 0, cacheRead: 0, output: 0, calls: 0 },
        firstAt: 0,
        lastAt: 0
      };
      rows.set(key, row);
    }
    return row;
  };
  for (const [sessionId, bucket] of Object.entries(usage.sessions || {})) {
    const key = String(bucket?.key || '');
    if (!key) {
      unowned.push({
        sessionId,
        key: null,
        ...finish(scopeOf(bucket)),
        firstAt: Number(bucket?.firstAt) || 0,
        lastAt: Number(bucket?.lastAt) || 0
      });
      continue;
    }
    const row = ensureRow(key);
    row.sessionIds.push(sessionId);
    addInto(row.cumulative, scopeOf(bucket));
    const firstAt = Number(bucket?.firstAt) || 0;
    const lastAt = Number(bucket?.lastAt) || 0;
    if (firstAt && (!row.firstAt || firstAt < row.firstAt)) row.firstAt = firstAt;
    if (lastAt > row.lastAt) row.lastAt = lastAt;
    if (String(currentSessions[key] || '') === sessionId) row.current = finish(scopeOf(bucket));
    const d = today ? bucket?.days?.[today] : null;
    if (d) {
      row.today.input += Number(d.input) || 0;
      row.today.cacheRead += Number(d.cacheRead) || 0;
      row.today.output += Number(d.output) || 0;
      row.today.calls += Number(d.calls) || 0;
    }
  }
  for (const [key, bucket] of Object.entries(usage.summarizer || {})) {
    if (!/^(group|private):\d+$/.test(key)) continue;
    const row = ensureRow(key);
    const scoped = scopeDay ? (bucket?.days?.[scopeDay] || {}) : bucket;
    row.summarizer.input += Number(scoped?.input) || 0;
    row.summarizer.output += Number(scoped?.output) || 0;
    row.summarizer.cacheRead += Number(scoped?.cacheRead) || 0;
    row.summarizer.calls += Number(scoped?.calls) || 0;
    addInto(row.cumulative, scoped);
    const d = today ? bucket?.days?.[today] : null;
    if (d) {
      row.today.input += Number(d.input) || 0;
      row.today.cacheRead += Number(d.cacheRead) || 0;
      row.today.output += Number(d.output) || 0;
      row.today.calls += Number(d.calls) || 0;
    }
  }
  const list = [...rows.values()].map((row) => ({
    ...row,
    sessionCount: row.sessionIds.length,
    currentSessionId: String(currentSessions[row.key] || ''),
    cumulative: finish(row.cumulative),
    today: {
      ...row.today,
      totalInput: row.today.input + row.today.cacheRead,
      totalTokens: row.today.input + row.today.cacheRead + row.today.output
    }
  }));
  list.sort((a, b) => b.cumulative.totalInput - a.cumulative.totalInput);
  unowned.sort((a, b) => b.totalInput - a.totalInput);
  return { rows: list, unowned, scopeDay: scopeDay || 'all' };
}


/**
 * 会话级鉴权读模型：把 agent token 对账 / 当前模式准入从 console-server 移出。
 * sessions 传 services.sessions（含 canonicalV2Key/socialV2），social 传 services.social。
 */
export function createSessionAuthHelpers(sessions = {}, social = {}) {
  const { canonicalV2Key, socialV2 } = sessions;
  const isSessionAllowed = social.isSessionAllowedInCurrentMode;
  function agentTokenOk(key, token) {
    const canonical = typeof canonicalV2Key === 'function' ? canonicalV2Key(key) : key;
    const st = socialV2?.conversations?.get?.(canonical ?? key);
    return !!st && !!st.agentToken && token === st.agentToken;
  }
  return { agentTokenOk, v2SessionAllowed: isSessionAllowed, isPaused: () => socialV2?.paused === true };
}

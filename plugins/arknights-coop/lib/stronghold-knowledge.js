// 卫戍协议核心盟约、附加盟约、升本与机制速查（供大模型决策提示词与羁绊进度计算共用）。

export const CORE_FACTIONS = Object.freeze({
  维多利亚: { thresholds: [3, 6], effect: '装备联动体系：携带装备或进阶重锤大幅提高攻击与伤害' },
  炎: { thresholds: [3, 6], effect: '攻血加成，高层召唤「炎佑」并附加元素损伤' },
  萨尔贡: { thresholds: [3, 6], effect: '开技能在攻击范围生成流沙地面，提供减速、法伤与束缚' },
  谢拉格: { thresholds: [3, 6], effect: '寒冷与冻结控制，高层召唤可切换形态的「雪山巨人」协同作战' },
  阿戈尔: { thresholds: [3, 6], effect: '吞噬身前一格干员继承属性与盟约层数（高度依赖朝向），高层提供复活与巨额生命' },
  拉特兰: { thresholds: [3, 6], effect: '弹药类技能与远程高爆发增伤' },
  叙拉古: { thresholds: [3, 6], effect: '部署后高攻速，高层攻击附加多种异常状态与额外判定' },
  卡西米尔: { thresholds: [3, 6], effect: '骑士冲锋、再部署与高额面板爆发' },
  乌萨斯: { thresholds: [3, 6], effect: '生存、击杀回费与乌萨斯干员数值强化' },
  莱塔尼亚: { thresholds: [3, 6], effect: '法术伤害、奥术联动与技力回转强化' },
  伊比利亚: { thresholds: [3, 6], effect: '控制、破防与审判爆发体系' },
  哥伦比亚: { thresholds: [3, 6], effect: '科技装备、召唤物与经济/防线支援' },
  卡兹戴尔: { thresholds: [3, 6], effect: '高单卡强度、爆发与生存特化' },
  投资人: { thresholds: [3], effect: '经济与高阶资源收益强化体系' }
});

export const SECONDARY_FACTIONS = Object.freeze({
  精准: { thresholds: [2, 4], effect: '提升攻击力乘区与远程输出效率' },
  迅捷: { thresholds: [2], effect: '技能结束时有概率回复技力。序列Ⅰ在 40 层扩大受益范围' },
  坚守: { thresholds: [2, 4], effect: '提升防御/生命与阻挡防线硬度' },
  灵巧: { thresholds: [2, 4], effect: '提升闪避、机动与生存容错' },
  助力: { thresholds: [2], effect: '序列Ⅰ休整结束时给所有已激活盟约加 2 层，满足场上 3 名的强化条件时加 4 层' },
  远见: { thresholds: [2, 4], effect: '强化远程覆盖、召唤与策略触发' },
  奥术: { thresholds: [2, 4], effect: '提升法术伤害与法系穿透乘区' },
  绝技: { thresholds: [2, 4], effect: '提升技能倍率与爆发输出' },
  独行: { thresholds: [1, 2], effect: '单兵作战独立增伤乘区' },
  奇迹: { thresholds: [2, 4], effect: '特殊触发增益与高上限成长' },
  不屈: { thresholds: [2, 4], effect: '受击/生存触发强力保命与反打增益' },
  突袭: { thresholds: [2, 4], effect: '再部署、爆发切入与先手伤害增益' },
  调和: { thresholds: [1], effect: '万能调和与协防羁绊支持' },
  协防干员: { thresholds: [2], effect: '同盟/协防体系干员协同加成' },
  聚合: { thresholds: [2, 3], effect: '召唤/聚合协同增益与团队强化' }
});

export const ALL_FACTION_NAMES = Object.freeze([
  ...Object.keys(CORE_FACTIONS),
  ...Object.keys(SECONDARY_FACTIONS)
]);

export function extractFactionsFromText(rawText) {
  const text = String(rawText ?? '').replace(/\s+/g, '');
  if (!text) return [];
  const found = [];
  for (const name of ALL_FACTION_NAMES) {
    if (text.includes(name)) found.push(name);
  }
  return found;
}

/**
 * 卫戍协议禁选规则：一个干员当且仅当其所属的全部盟约均被禁用时，才会被移出卡池；
 * 多盟约干员只要仍有任意一个所属盟约未被禁用，本局仍可正常刷出。
 */
export function isOperatorBannedByCovenants(operatorCovenants, bannedCovenants) {
  if (!Array.isArray(operatorCovenants) || !operatorCovenants.length) return false;
  if (!Array.isArray(bannedCovenants) || !bannedCovenants.length) return false;
  const bannedSet = new Set(bannedCovenants);
  return operatorCovenants.every(cov => bannedSet.has(cov));
}

export function listBannedOperatorsFromCache(covenantCache, bannedCovenants) {
  if (!covenantCache || !Array.isArray(bannedCovenants) || !bannedCovenants.length) return [];
  const opMap = covenantCache.read?.()?.operatorCovenants ?? {};
  const out = [];
  for (const [op, covs] of Object.entries(opMap)) {
    if (isOperatorBannedByCovenants(covs, bannedCovenants)) out.push(op);
  }
  return out;
}

export function formatSynergyProgress(factionMap) {
  const entries = [...factionMap.entries()];
  if (!entries.length) return '暂无已统计盟约';
  entries.sort((a, b) => b[1] - a[1]);
  return entries.map(([name, count]) => `${name}:${count}张`).join('；');
}

export function formatCovenantHud(covenants, lookupCovenant) {
  if (!covenants?.length) return '尚未确认';
  return covenants.map(badge => {
    const state = badge.active === true ? '已激活' : badge.active === false ? '未激活' : '激活状态未知';
    const count = Number.isInteger(badge.stacks) ? `${badge.stacks}层` : '层数未知';
    const required = lookupCovenant?.(badge.name)?.required;
    const activation = required ? `,需${required}名` : '';
    return `${badge.name}(${state},${count}${activation})`;
  }).join('、');
}

export function describeStackOpportunity(trait, covenants) {
  const text = String(trait ?? '').replace(/\s+/g, '');
  const conversion = /转化\d+层.*临时层数为固定层数/.test(text);
  if (!conversion && !/层数(?:\+|增加)|(?:增加|额外叠加)\d+层/.test(text)) return '';
  const trigger = text.match(/(?:获得时|进入休整期时|休整期结束时|战斗中|作战中|部署时|售出时)/)?.[0];
  if (!trigger) return '';
  const targets = extractFactionsFromText(text);
  const active = covenants?.filter(badge => badge.active === true && targets.includes(badge.name)) ?? [];
  return `${conversion ? '临时层转固定' : '叠层特质'}(${trigger}${active.length ? `，关联已激活${active.map(badge => badge.name).join('/')}` : ''})`;
}

export function readOperatorTraitDetail(detail) {
  const text = String(detail ?? '').normalize('NFKC').replace(/\s+/g, '');
  if (/^\[PRTS\]/i.test(text)) return '';
  const start = text.search(/(?:持续叠加|单次叠加|作战能力|整备能力|特异化|获得时|进入休整期时|休整期结束时|战斗中|作战中|售出时)/);
  return start < 0 ? '' : text.slice(start, start + 340);
}

export function formatOperatorTraits(operator, { covenantCache, liveDetail, rememberedDetail, covenants } = {}) {
  const current = readOperatorTraitDetail(liveDetail);
  const reference = operator?.protocolTrait ?? covenantCache?.lookupOperatorTrait?.(operator?.name);
  const previous = readOperatorTraitDetail(rememberedDetail);
  const pieces = [];
  if (current) pieces.push(`当前实机特质 ${current}`);
  if (reference?.base) {
    pieces.push(`卫戍图鉴${reference.type ? ' ' + reference.type : ''}，初始 ${reference.base}${reference.elite ? '，精锐 ' + reference.elite : ''}`);
  }
  if (!pieces.length && previous) pieces.push(`过往实机特质（需核对当前状态） ${previous}`);
  if (!pieces.length) return '';
  const opportunity = describeStackOpportunity(current || reference?.base || previous, covenants);
  if (opportunity) pieces.push(opportunity);
  return pieces.join('；');
}

export const STRONGHOLD_KNOWLEDGE_PROMPT = `【卫戍协议规则速查】
- 每回合兼顾战力与可持续层数。先检查主路阻挡、输出范围、前排生存和最近掉血。战力不足时补缺口，买牌、升本和调整站位都要留足本回合上场时间。
- 防线稳定后，把资源用在能实战的主盟约上。比较各候选本轮能否触发、还剩几轮可叠、是否接近关键层数收益。优先能补战力又能多次触发的干员和站位，给主盟约留出上场位置。
- 已激活状态和当前层数分别读 HUD。激活通常按场上不同名干员计算，整备区和同名复数按该盟约明确例外处理。只有层数读数才可记为已获得，临时层数和固定层数分别估计。
- 逐个核对参与决策的干员自身的卫戍特质，以当前实机详情为准，其次参考本赛季图鉴。初始和精锐效果分开计算，精锐数值要等到实际精锐化后使用。
- 按获得、进入休整、休整结束、部署、作战和售出等时机预估收益。对每项特质检查场上或整备区、朝向与相邻格、同排、击倒或技能条件、目标盟约是否已激活以及每轮上限。叠层、临时层转固定和利用已有层数增强战力各自计入。买牌、布阵和准备前优先利用能确认触发的特质。
- 同名第 3 名初始干员会合成 1 名精锐。合成材料包括场上和整备区的初始干员，现有精锐单独计数。每次晋升会临时出现 3 名比当前调度中心高一阶的候选（最高 6 阶），从中免费选取 1 名。优先领取再刷新或进入战斗，免费选取按获得类特质判断。
- 防线稳住且预算充足时，比较先升调度中心再买第三张的奖励收益。合成会减少棋子数量并卸下材料装备，先核对合成后主路还剩多少阻挡、能否补上空位以及装备需不需要重新分配。已有两张的即时收益应计入选牌，保留一张长期等同名牌要符合剩余局数与战力需求。
- 盟约禁选：多盟约干员当且仅当其全部所属盟约都被禁用时才会被移出卡池；只要仍有任一所属盟约未被禁，该干员本局仍可正常刷出。
- 升本需用实际战力和剩余回合衡量。决定买牌或部署时，简短说明它补哪个战力缺口，或依靠哪个触发增加哪条盟约的层数。`;

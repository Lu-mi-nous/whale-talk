// 卫戍协议干员目录（基于 PRTS 公开职分与常见盟约归属）。
// power 为局内选牌先验权重，并非游戏内数值属性；保留原 9 名干员 id 以兼容既有测试。
const RAW_OPERATORS = [
  // ── Ⅰ阶（1~2费 / 4星与低阶开局） ──
  { id: 'estone', name: '角峰', tier: 1, role: 'front', factions: ['谢拉格', '坚守'], power: 72 },
  { id: 'ferryman', name: '摆渡人', tier: 1, role: 'front', factions: ['坚守', '不屈'], power: 65 },
  { id: 'zheya', name: '折桠', tier: 1, role: 'front', factions: ['乌萨斯', '不屈'], power: 65 },
  { id: 'lapluma', name: '羽毛笔', tier: 2, role: 'front', factions: ['玻利瓦尔', '迅捷'], power: 71 },
  { id: 'estelle', name: '艾丝黛尔', tier: 1, role: 'front', factions: ['萨尔贡', '坚守'], power: 70 },
  { id: 'wildmane', name: '野鬃', tier: 2, role: 'front', factions: ['卡西米尔', '迅捷'], power: 64 },
  { id: 'mousse', name: '慕斯', tier: 1, role: 'front', factions: ['维多利亚', '灵巧'], power: 63 },
  { id: 'click', name: '卡达', tier: 1, role: 'damage', factions: ['奥术', '精准'], power: 62 },
  { id: 'greyThroat', name: '灰喉', tier: 2, role: 'damage', factions: ['精准', '迅捷'], power: 60 },
  { id: 'indigo', name: '深靛', tier: 1, role: 'damage', factions: ['伊比利亚', '奥术'], power: 58 },
  { id: 'quercus', name: '夏栎', tier: 2, role: 'support', factions: ['维多利亚', '助力'], power: 48 },
  { id: 'gummy', name: '古米', tier: 1, role: 'front', factions: ['乌萨斯', '坚守'], power: 68 },
  { id: 'cuora', name: '蛇屠箱', tier: 1, role: 'front', factions: ['坚守'], power: 69 },
  { id: 'scavenger', name: '清道夫', tier: 1, role: 'front', factions: ['迅捷'], power: 61 },
  { id: 'courier', name: '讯使', tier: 1, role: 'front', factions: ['谢拉格', '坚守'], power: 66 },
  { id: 'myrtle', name: '桃金娘', tier: 1, role: 'front', factions: ['助力'], power: 56 },
  { id: 'beanstalk', name: '豆苗', tier: 1, role: 'damage', factions: ['哥伦比亚', '精准'], power: 57 },
  { id: 'cutter', name: '刻刀', tier: 1, role: 'front', factions: ['哥伦比亚', '灵巧'], power: 65 },
  { id: 'humus', name: '休谟斯', tier: 1, role: 'front', factions: ['哥伦比亚', '坚守'], power: 67 },
  { id: 'bubble', name: '泡泡', tier: 1, role: 'front', factions: ['萨尔贡', '坚守'], power: 67 },
  { id: 'matterhorn', name: '坚雷', tier: 1, role: 'front', factions: ['坚守', '奥术'], power: 66 },
  { id: 'shirayuki', name: '白雪', tier: 1, role: 'damage', factions: ['炎', '精准'], power: 61 },
  { id: 'may', name: '梅', tier: 1, role: 'damage', factions: ['维多利亚', '精准'], power: 60 },
  { id: 'pinecone', name: '松果', tier: 1, role: 'damage', factions: ['哥伦比亚', '精准'], power: 61 },
  { id: 'ambriel', name: '安比尔', tier: 1, role: 'damage', factions: ['拉特兰', '远见'], power: 59 },
  { id: 'haze', name: '夜烟', tier: 1, role: 'damage', factions: ['维多利亚', '奥术'], power: 58 },
  { id: 'perfumer', name: '调香师', tier: 1, role: 'support', factions: ['助力'], power: 52 },
  { id: 'sussurro', name: '苏苏洛', tier: 1, role: 'support', factions: ['助力'], power: 53 },
  { id: 'podenco', name: '波登可', tier: 1, role: 'support', factions: ['助力'], power: 51 },
  { id: 'jaye', name: '孑', tier: 1, role: 'front', factions: ['炎', '灵巧'], power: 68 },
  { id: 'ethan', name: '伊桑', tier: 1, role: 'front', factions: ['灵巧'], power: 60 },
  { id: 'gravel', name: '砾', tier: 1, role: 'front', factions: ['卡西米尔', '灵巧'], power: 62 },
  { id: 'totter', name: '铅踝', tier: 1, role: 'damage', factions: ['远见', '精准'], power: 60 },
  { id: 'luoXiaohei', name: '罗小黑', tier: 1, role: 'front', factions: ['炎', '灵巧'], power: 63 },
  { id: 'beehunter', name: '猎蜂', tier: 1, role: 'front', factions: ['乌萨斯', '迅捷'], power: 63 },
  { id: 'frostleaf', name: '霜叶', tier: 1, role: 'front', factions: ['哥伦比亚', '远见'], power: 62 },
  { id: 'arena', name: '芳汀', tier: 1, role: 'front', factions: ['精准'], power: 64 },

  // ── Ⅱ~Ⅲ阶（中坚 4~5星干员） ──
  { id: 'texas', name: '德克萨斯', tier: 2, role: 'front', factions: ['叙拉古', '迅捷'], power: 74 },
  { id: 'lappland', name: '拉普兰德', tier: 3, role: 'front', factions: ['叙拉古', '绝技'], power: 80 },
  { id: 'specter', name: '幽灵鲨', tier: 3, role: 'front', factions: ['阿戈尔', '坚守'], power: 80 },
  { id: 'bluePoison', name: '蓝毒', tier: 2, role: 'damage', factions: ['阿戈尔', '精准'], power: 72 },
  { id: 'platinum', name: '白金', tier: 2, role: 'damage', factions: ['卡西米尔', '精准'], power: 71 },
  { id: 'nearl', name: '临光', tier: 2, role: 'front', factions: ['卡西米尔', '坚守'], power: 74 },
  { id: 'meteorite', name: '陨星', tier: 2, role: 'damage', factions: ['精准', '远见'], power: 70 },
  { id: 'ptilopsis', name: '白面鸮', tier: 3, role: 'support', factions: ['哥伦比亚', '助力'], power: 66 },
  { id: 'warfarin', name: '华法琳', tier: 3, role: 'support', factions: ['助力'], power: 65 },
  { id: 'silence', name: '赫默', tier: 2, role: 'support', factions: ['哥伦比亚', '助力'], power: 61 },
  { id: 'liskarm', name: '雷蛇', tier: 2, role: 'front', factions: ['坚守', '助力'], power: 74 },
  { id: 'croissant', name: '可颂', tier: 2, role: 'front', factions: ['坚守'], power: 72 },
  { id: 'zima', name: '凛冬', tier: 2, role: 'front', factions: ['乌萨斯', '迅捷'], power: 73 },
  { id: 'istina', name: '真理', tier: 2, role: 'support', factions: ['乌萨斯', '远见'], power: 60 },
  { id: 'pramanix', name: '初雪', tier: 2, role: 'support', factions: ['谢拉格', '助力'], power: 63 },
  { id: 'cliffheart', name: '崖心', tier: 2, role: 'front', factions: ['谢拉格', '灵巧'], power: 68 },
  { id: 'kjera', name: '耶拉', tier: 3, role: 'damage', factions: ['谢拉格', '奥术'], power: 75 },
  { id: 'aurora', name: '极光', tier: 3, role: 'front', factions: ['谢拉格', '坚守'], power: 76 },
  { id: 'rockrock', name: '洛洛', tier: 2, role: 'damage', factions: ['维多利亚', '奥术'], power: 70 },
  { id: 'cantabile', name: '晓歌', tier: 3, role: 'front', factions: ['玻利瓦尔', '灵巧'], power: 75 },
  { id: 'poncirus', name: '青枳', tier: 3, role: 'front', factions: [], power: 72 },
  { id: 'elysium', name: '极境', tier: 2, role: 'front', factions: ['伊比利亚', '助力'], power: 66 },
  { id: 'april', name: '四月', tier: 2, role: 'damage', factions: ['精准', '灵巧'], power: 70 },
  { id: 'kroosAlter', name: '寒芒克洛丝', tier: 3, role: 'damage', factions: ['炎', '精准'], power: 76 },
  { id: 'wuyou', name: '乌有', tier: 2, role: 'front', factions: ['炎', '灵巧'], power: 73 },
  { id: 'leizi', name: '惊蛰', tier: 3, role: 'damage', factions: ['炎', '奥术'], power: 76 },
  { id: 'mulberry', name: '桑葚', tier: 2, role: 'support', factions: ['炎', '助力'], power: 60 },
  { id: 'waaiFu', name: '槐琥', tier: 2, role: 'front', factions: ['炎', '灵巧'], power: 71 },
  { id: 'insider', name: '隐现', tier: 2, role: 'damage', factions: ['拉特兰', '精准'], power: 71 },
  { id: 'executor', name: '送葬人', tier: 3, role: 'damage', factions: ['拉特兰', '精准'], power: 75 },
  { id: 'spuria', name: '空构', tier: 2, role: 'damage', factions: ['拉特兰', '迅捷'], power: 68 },
  { id: 'hibiscusAlter', name: '濯尘芙蓉', tier: 3, role: 'support', factions: ['莱塔尼亚', '奥术'], power: 67 },
  { id: 'bassline', name: '深律', tier: 3, role: 'front', factions: ['莱塔尼亚', '坚守'], power: 75 },
  { id: 'czerny', name: '车尔尼', tier: 2, role: 'front', factions: ['莱塔尼亚', '坚守'], power: 72 },
  { id: 'whisperain', name: '絮雨', tier: 2, role: 'support', factions: ['伊比利亚', '助力'], power: 62 },
  { id: 'akafuyu', name: '赤冬', tier: 3, role: 'front', factions: ['东国', '坚守'], power: 75 },
  { id: 'flint', name: '燧石', tier: 2, role: 'front', factions: ['萨尔贡', '迅捷'], power: 71 },
  { id: 'beeswax', name: '蜜蜡', tier: 2, role: 'damage', factions: ['萨尔贡', '奥术'], power: 70 },
  { id: 'tuye', name: '图耶', tier: 2, role: 'support', factions: ['萨尔贡', '助力'], power: 60 },
  { id: 'scene', name: '稀音', tier: 2, role: 'support', factions: ['萨尔贡', '远见'], power: 62 },
  { id: 'shamare', name: '巫恋', tier: 3, role: 'support', factions: ['叙拉古', '助力'], power: 68 },
  { id: 'proviso', name: '但书', tier: 3, role: 'support', factions: ['卡西米尔', '助力'], power: 66 },
  { id: 'whislash', name: '鞭刃', tier: 2, role: 'front', factions: ['卡西米尔', '迅捷'], power: 72 },
  { id: 'ashlock', name: '灰毫', tier: 3, role: 'front', factions: ['卡西米尔', '坚守'], power: 76 },
  { id: 'andreana', name: '安哲拉', tier: 3, role: 'damage', factions: ['阿戈尔', '远见'], power: 74 },
  { id: 'highmore', name: '海沫', tier: 3, role: 'front', factions: ['伊比利亚', '迅捷'], power: 77 },
  { id: 'peco', name: '柏喙', tier: 2, role: 'front', factions: ['维多利亚', '绝技'], power: 72 },
  { id: 'dagda', name: '达格达', tier: 3, role: 'front', factions: ['维多利亚', '迅捷'], power: 75 },
  { id: 'harmonie', name: '和弦', tier: 3, role: 'damage', factions: ['维多利亚', '奥术'], power: 75 },
  { id: 'vendela', name: '刺玫', tier: 2, role: 'support', factions: ['维多利亚', '助力'], power: 61 },

  // ── Ⅳ~Ⅵ阶（高阶核心 6星与精锐干员） ──
  { id: 'silverAsh', name: '银灰', tier: 5, role: 'front', factions: ['谢拉格', '绝技'], power: 91 },
  { id: 'gnosis', name: '灵知', tier: 4, role: 'support', factions: ['谢拉格', '远见'], power: 83 },
  { id: 'degenbrecher', name: '锏', tier: 6, role: 'front', factions: ['谢拉格', '绝技'], power: 95 },
  { id: 'shu', name: '黍', tier: 6, role: 'front', factions: ['炎', '坚守'], power: 95 },
  { id: 'chongyue', name: '重岳', tier: 5, role: 'front', factions: ['炎', '迅捷'], power: 90 },
  { id: 'lin', name: '林', tier: 4, role: 'damage', factions: ['炎', '奥术'], power: 84 },
  { id: 'lee', name: '老鲤', tier: 4, role: 'front', factions: ['炎', '灵巧'], power: 84 },
  { id: 'dusk', name: '夕', tier: 4, role: 'damage', factions: ['炎', '奥术'], power: 83 },
  { id: 'ling', name: '令', tier: 5, role: 'support', factions: ['炎', '远见'], power: 88 },
  { id: 'qiubai', name: '仇白', tier: 5, role: 'front', factions: ['炎', '绝技'], power: 89 },
  { id: 'zuoLe', name: '左乐', tier: 5, role: 'front', factions: ['炎', '迅捷'], power: 88 },
  { id: 'yu', name: '烛煌', tier: 6, role: 'damage', factions: ['炎', '奥术'], power: 94 },
  { id: 'nian', name: '年', tier: 4, role: 'front', factions: ['炎', '坚守'], power: 85 },
  { id: 'pepe', name: '佩佩', tier: 6, role: 'front', factions: ['萨尔贡', '绝技'], power: 94 },
  { id: 'eunectes', name: '森蚺', tier: 4, role: 'front', factions: ['萨尔贡', '坚守'], power: 84 },
  { id: 'pozyomka', name: '鸿雪', tier: 5, role: 'damage', factions: ['萨尔贡', '精准'], power: 90 },
  { id: 'carnelian', name: '卡涅利安', tier: 4, role: 'damage', factions: ['萨尔贡', '奥术'], power: 83 },
  { id: 'gavialAlter', name: '百炼嘉维尔', tier: 5, role: 'front', factions: ['萨尔贡', '坚守'], power: 91 },
  { id: 'narantuya', name: '娜仁图亚', tier: 5, role: 'damage', factions: ['萨尔贡', '精准'], power: 90 },
  { id: 'vinaVictoria', name: '维娜·维多利亚', tier: 6, role: 'front', factions: ['维多利亚', '绝技'], power: 95 },
  { id: 'jessicaAlter', name: '涤火杰西卡', tier: 5, role: 'front', factions: ['维多利亚', '坚守'], power: 90 },
  { id: 'stainless', name: '白铁', tier: 4, role: 'support', factions: ['维多利亚', '助力'], power: 82 },
  { id: 'horn', name: '号角', tier: 5, role: 'front', factions: ['维多利亚', '精准'], power: 91 },
  { id: 'bagpipe', name: '风笛', tier: 4, role: 'front', factions: ['维多利亚', '迅捷'], power: 86 },
  { id: 'goldenglow', name: '澄闪', tier: 5, role: 'damage', factions: ['维多利亚', '奥术'], power: 91 },
  { id: 'reedAlter', name: '焰影苇草', tier: 5, role: 'support', factions: ['维多利亚', '奥术'], power: 90 },
  { id: 'ines', name: '伊内丝', tier: 5, role: 'front', factions: ['卡兹戴尔', '灵巧'], power: 91 },
  { id: 'ulpianus', name: '乌尔比安', tier: 6, role: 'front', factions: ['阿戈尔', '坚守'], power: 95 },
  { id: 'skadi', name: '斯卡蒂', tier: 4, role: 'front', factions: ['阿戈尔', '独行'], power: 85 },
  { id: 'gladiia', name: '歌蕾蒂娅', tier: 5, role: 'front', factions: ['阿戈尔', '灵巧'], power: 89 },
  { id: 'specterAlter', name: '归溟幽灵鲨', tier: 5, role: 'front', factions: ['阿戈尔', '灵巧'], power: 90 },
  { id: 'mizuki', name: '水月', tier: 4, role: 'front', factions: ['阿戈尔', '灵巧'], power: 84 },
  { id: 'exia', name: '能天使', tier: 4, role: 'damage', factions: ['拉特兰', '精准'], power: 86 },
  { id: 'fiammetta', name: '菲亚梅塔', tier: 5, role: 'damage', factions: ['拉特兰', '精准'], power: 89 },
  { id: 'executorAlter', name: '圣约送葬人', tier: 5, role: 'front', factions: ['拉特兰', '绝技'], power: 90 },
  { id: 'mostima', name: '莫斯提马', tier: 4, role: 'damage', factions: ['拉特兰', '奥术'], power: 83 },
  { id: 'virtuosa', name: '塑心', tier: 6, role: 'support', factions: ['拉特兰', '奥术'], power: 94 },
  { id: 'texasAlter', name: '缄默德克萨斯', tier: 6, role: 'front', factions: ['叙拉古', '灵巧'], power: 95 },
  { id: 'penance', name: '斥罪', tier: 5, role: 'front', factions: ['叙拉古', '坚守'], power: 89 },
  { id: 'vigil', name: '伺夜', tier: 4, role: 'front', factions: ['叙拉古', '助力'], power: 81 },
  { id: 'lapplandAlter', name: '荒芜拉普兰德', tier: 6, role: 'damage', factions: ['叙拉古', '奥术'], power: 95 },
  { id: 'mlynar', name: '玛恩纳', tier: 6, role: 'front', factions: ['卡西米尔', '绝技'], power: 96 },
  { id: 'flametail', name: '焰尾', tier: 4, role: 'front', factions: ['卡西米尔', '灵巧'], power: 84 },
  { id: 'nearlAlter', name: '耀骑士临光', tier: 5, role: 'front', factions: ['卡西米尔', '独行'], power: 91 },
  { id: 'blemishine', name: '瑕光', tier: 4, role: 'front', factions: ['卡西米尔', '坚守'], power: 85 },
  { id: 'fartooth', name: '远牙', tier: 4, role: 'damage', factions: ['卡西米尔', '远见'], power: 84 },
  { id: 'logos', name: '逻各斯', tier: 6, role: 'damage', factions: ['莱塔尼亚', '奥术'], power: 96 },
  { id: 'ebenholz', name: '黑键', tier: 4, role: 'damage', factions: ['莱塔尼亚', '奥术'], power: 84 },
  { id: 'viviana', name: '薇薇安娜', tier: 4, role: 'front', factions: ['莱塔尼亚', '绝技'], power: 84 },
  { id: 'irene', name: '艾丽妮', tier: 5, role: 'front', factions: ['伊比利亚', '绝技'], power: 89 },
  { id: 'thorns', name: '棘刺', tier: 5, role: 'front', factions: ['伊比利亚', '迅捷'], power: 91 },
  { id: 'lumen', name: '流明', tier: 4, role: 'support', factions: ['伊比利亚', '助力'], power: 82 },
  { id: 'mountain', name: '山', tier: 5, role: 'front', factions: ['哥伦比亚', '独行'], power: 91 },
  { id: 'saria', name: '塞雷娅', tier: 5, role: 'front', factions: ['哥伦比亚', '坚守'], power: 92 },
  { id: 'ifrit', name: '伊芙利特', tier: 4, role: 'damage', factions: ['哥伦比亚', '奥术'], power: 87 },
  { id: 'muelsyse', name: '缪尔赛思', tier: 5, role: 'front', factions: ['哥伦比亚', '远见'], power: 89 },
  { id: 'dorothy', name: '多萝西', tier: 4, role: 'damage', factions: ['哥伦比亚', '灵巧'], power: 84 },
  { id: 'wisadel', name: '维什戴尔', tier: 6, role: 'damage', factions: ['卡兹戴尔', '精准'], power: 98 },
  { id: 'mudrock', name: '泥岩', tier: 5, role: 'front', factions: ['卡兹戴尔', '坚守'], power: 92 },
  { id: 'surtr', name: '史尔特尔', tier: 6, role: 'front', factions: ['绝技', '独行'], power: 95 },
  { id: 'eyjafjalla', name: '艾雅法拉', tier: 5, role: 'damage', factions: ['莱塔尼亚', '奥术'], power: 92 },
  { id: 'eyjafjallaAlter', name: '纯烬艾雅法拉', tier: 6, role: 'support', factions: ['莱塔尼亚', '助力'], power: 93 },
  { id: 'kaltsit', name: '凯尔希', tier: 5, role: 'support', factions: ['坚守', '助力'], power: 90 },
  { id: 'suzuran', name: '铃兰', tier: 4, role: 'support', factions: ['东国', '助力'], power: 84 },
  { id: 'blaze', name: '煌', tier: 4, role: 'front', factions: ['炎', '坚守'], power: 88 },
  { id: 'hoshiguma', name: '星熊', tier: 4, role: 'front', factions: ['炎', '坚守'], power: 87 },
  { id: 'chen', name: '陈', tier: 4, role: 'front', factions: ['炎', '绝技'], power: 85 },
  { id: 'chenAlter', name: '假日威龙陈', tier: 6, role: 'damage', factions: ['炎', '精准'], power: 95 },
  { id: 'typhon', name: '提丰', tier: 5, role: 'damage', factions: ['萨米', '精准'], power: 92 },
  { id: 'ray', name: '莱伊', tier: 5, role: 'damage', factions: ['精准', '远见'], power: 91 },
  { id: 'ela', name: '艾拉', tier: 5, role: 'damage', factions: ['精准', '灵巧'], power: 91 },
  { id: 'ascalon', name: '阿斯卡纶', tier: 5, role: 'front', factions: ['卡兹戴尔', '灵巧'], power: 91 },
  { id: 'nymph', name: '妮芙', tier: 5, role: 'damage', factions: ['卡兹戴尔', '奥术'], power: 89 },
  { id: 'rosa', name: '早露', tier: 4, role: 'damage', factions: ['乌萨斯', '远见'], power: 84 },
  { id: 'hellagur', name: '赫拉格', tier: 4, role: 'front', factions: ['乌萨斯', '独行'], power: 85 },
  { id: 'sona', name: '白面鸮', tier: 3, role: 'support', factions: ['哥伦比亚', '助力'], power: 66 },
  // 卫戍协议·规程（act3）常见干员补全，避免商店图标 OCR 噪点（如「四风丸」「奥斯塔回》v」）退化为未知干员
  { id: 'ferryman', name: '摆渡人', tier: 1, role: 'front', factions: ['坚守', '不屈'], power: 66 },
  { id: 'kazemaru', name: '风丸', tier: 1, role: 'front', factions: ['不屈'], power: 68 },
  { id: 'lethe', name: '烈夏', tier: 1, role: 'front', factions: ['乌萨斯'], power: 67 },
  { id: 'zheya', name: '折桠', tier: 1, role: 'front', factions: ['乌萨斯', '不屈'], power: 65 },
  { id: 'aosta', name: '奥斯塔', tier: 3, role: 'damage', factions: ['叙拉古'], power: 78 },
  { id: 'czerny', name: '车尔尼', tier: 3, role: 'front', factions: ['莱塔尼亚', '坚守'], power: 79 },
  { id: 'penance', name: '斥罪', tier: 4, role: 'front', factions: ['叙拉古', '坚守', '不屈'], power: 92 },
  { id: 'fengxu', name: '风絮', tier: 3, role: 'support', factions: ['炎', '聚合'], power: 76 },
  { id: 'xingyuan', name: '星源', tier: 2, role: 'damage', factions: ['助力'], power: 72 },
  { id: 'zheguang', name: '折光', tier: 3, role: 'damage', factions: ['莱塔尼亚'], power: 77 },
  { id: 'weiyi', name: '维伊', tier: 3, role: 'damage', factions: ['乌萨斯'], power: 77 }
];

// 去重（按 id 保留首个，按 name 排序长度降序避免短名误命中长名）
const deduped = [];
const seenIds = new Set();
const seenNames = new Set();
for (const entry of RAW_OPERATORS) {
  if (seenIds.has(entry.id) || seenNames.has(entry.name)) continue;
  seenIds.add(entry.id);
  seenNames.add(entry.name);
  deduped.push(Object.freeze({ ...entry, factions: Object.freeze([...entry.factions]) }));
}

export const OPERATORS = Object.freeze(deduped);

const NORMAL_STRIP = /[\s·•・.。,，:：!！?？|︱_\-()（）\[\]【】]/g;
const OCR_NAME_SUFFIX = /[0-9a-zA-Z<>《》»«oO口□■▪•丷丶“”"'`~·]+$/g;
const UI_NON_OPERATOR = /(?:确认购买|已售罄|售罄|刷新|收起|展开|升级|准备就绪|休息一下|剩余可放置|调度中心|商店|补给|策略)/;

export function normalizeName(text) {
  return String(text ?? '').normalize('NFKC').replace(NORMAL_STRIP, '');
}

const INDEX = OPERATORS.map(op => ({
  op,
  norm: normalizeName(op.name)
})).sort((a, b) => b.norm.length - a.norm.length);

/**
 * 从商店槽位或详情框 OCR 文本匹配干员。
 * 优先精确/最长唯一命中；若文本包含多个已知干员名，为安全返回 null（避免错买）。
 */
export function matchOperatorName(rawText) {
  const norm = normalizeName(rawText);
  if (!norm) return null;

  // 1. 精确匹配
  const clean = norm.replace(OCR_NAME_SUFFIX, '');
  const exact = INDEX.find(entry => entry.norm === norm || entry.norm === clean);
  if (exact) return exact.op;

  // 2. 子串匹配：过滤被更长命中包含的短名（如「陈」vs「假日威龙陈」，「德克萨斯」vs「缄默德克萨斯」）
  // Single-character names match clean titles only, so a missing longer name cannot turn into a different unit.
  const hits = INDEX.filter(entry => entry.norm.length > 1 && norm.includes(entry.norm));
  if (hits.length === 1) return hits[0].op;
  if (hits.length > 1) {
    const maximal = hits.filter(candidate =>
      !hits.some(other => other !== candidate && other.norm.includes(candidate.norm)));
    if (maximal.length === 1) return maximal[0].op;
    return null;
  }

  return null;
}

/**
 * 从详情区文本或职分关键词推断未知干员的角色定位。
 */
export function inferRoleFromText(text = '', factions = []) {
  const norm = normalizeName(text);
  if (/(?:重装|近卫|先锋|近战)/.test(norm)) return 'front';
  if (/(?:医疗|辅助)/.test(norm)) return 'support';
  if (/(?:狙击|术师|特种|远程)/.test(norm)) return 'damage';
  if (Array.isArray(factions) && factions.some(f => f === '坚守' || f === '不屈')) return 'front';
  return null;
}

/**
 * 兜底构造目录外干员（如新赛季新增干员），只在名称干净且费用合法时启用。
 */
export function fallbackOperator(rawText, cost, detailText = '', extraFactions = []) {
  // 卡片/详情名字右侧偶发图标被 OCR 读成尾部 0/O/口/丷/引号（如「摆渡人0」「摆渡人丷“」），先裁掉尾部噪声
  const clean = normalizeName(rawText).replace(OCR_NAME_SUFFIX, '');
  if (!clean || clean.length < 1 || clean.length > 10) return null;
  if (UI_NON_OPERATOR.test(clean) || /^NOINFO$/i.test(clean)) return null;
  if (!/[\u4e00-\u9fa5]{1,}/.test(clean)) return null;
  const factions = Array.isArray(extraFactions) ? [...new Set(extraFactions)] : [];
  const role = inferRoleFromText(detailText, factions) ?? 'damage';
  const tier = Number.isInteger(cost) ? Math.max(1, Math.min(6, cost)) : 1;
  const slug = [...clean].map(ch => ch.codePointAt(0).toString(16)).join('').slice(0, 24);
  return {
    id: `op_${slug}`,
    name: clean,
    tier,
    role,
    factions,
    power: 48 + tier * 7,
    unknown: true
  };
}

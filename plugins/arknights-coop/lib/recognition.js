export function sceneFromText(raw) {
  const text = String(raw ?? '').replace(/[\s·.,，。︱|]/g, '');
  const hasCoop = text.includes('联合模拟');
  const hasAlliance = text.includes('同盟模拟');
  const hasMatchmaking = /搜[寻索]队友/.test(text);
  if (text.includes('选择同盟方式') && text.includes('加入同盟') && /创建同盟|输入同盟密钥/.test(text)) {
    return { scene: 'alliance-choice', label: '已识别创建或加入同盟页面' };
  }
  if (hasCoop && hasAlliance && hasMatchmaking && /物资调配处|协议数据库|功勋兑换处/.test(text)) {
    return { scene: 'coop-lobby', label: '已识别联合模拟入口，有同盟模拟与搜寻队友选项' };
  }
  return { scene: 'unknown', label: '已取得窗口文字，页面尚未匹配' };
}

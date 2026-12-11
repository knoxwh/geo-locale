// 工具栏图标状态：蓝紫 = 已伪装，红橙 = 直连，琥珀 = 补丁失败，默认灰色 = 未注入；
// 页面跳转时浏览器自动清掉图标和提示。

// setIcon 的 path 相对本 service worker 所在的 src/ 解析，所以必须写以 / 开头的扩展根路径，否则会去找不存在的 src/icons/...
const iconFor = (state) => ({
  16: `/icons/states/${state}16.png`,
  32: `/icons/states/${state}32.png`,
});

const ignoreClosedTab = (op) => (err) => {
  // 标签页在消息到达前已关闭属于正常竞态，其余错误（如路径失效）打印出来方便排查
  if (err && /No tab with id/i.test(err.message)) return;
  console.warn(`[Geo Locale] ${op} 失败:`, err);
};

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!sender.tab || sender.frameId !== 0 || typeof msg !== 'string') return;
  if (sender.documentLifecycle && sender.documentLifecycle !== 'active') return;
  const tabId = sender.tab.id;
  // 状态由 label 的开头区分（见 src/geo-locale.js 的 buildStatusLabel）：🇺🇸 已伪装，🇨🇳 直连，其余（⚠️）补丁失败
  const state = msg.startsWith('🇺🇸') ? 'spoof'
    : msg.startsWith('🇨🇳') ? 'direct'
    : 'error';
  chrome.action.setIcon({ tabId, path: iconFor(state) }).catch(ignoreClosedTab('setIcon'));
  chrome.action.setTitle({ tabId, title: msg }).catch(ignoreClosedTab('setTitle'));
});

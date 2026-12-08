// 按标签页切换工具栏图标颜色：蓝紫 = 已伪装，红橙 = 直连，琥珀 = 该伪装但补丁失败；
// 没注入的页面保持 manifest 里的默认灰色图标。
// 鼠标悬停的提示文字是完整状态，例如「🇺🇸 www.bing.com：已伪装 America/New_York（MATCH,SPOOF）」。
// 页面跳转时浏览器会自动清掉该标签页的图标和提示，回到默认灰色。
const iconFor = (state) => ({
  16: `/icons/states/${state}16.png`,
  32: `/icons/states/${state}32.png`,
});

chrome.runtime.onMessage.addListener((label, sender) => {
  if (!sender.tab || sender.frameId !== 0 || typeof label !== 'string') return;
  const tabId = sender.tab.id;
  const state = label.startsWith('🇺🇸') ? 'spoof'
    : label.startsWith('🇨🇳') ? 'direct'
    : 'error';
  chrome.action.setIcon({ tabId, path: iconFor(state) });
  chrome.action.setBadgeText({ tabId, text: '' });
  chrome.action.setTitle({ tabId, title: label });
});

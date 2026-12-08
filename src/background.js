// 按标签页设置工具栏角标：US（绿）= 已伪装，CN（灰）= 直连，!（黄）= 该伪装但补丁失败；没注入的页面不显示。
// 鼠标悬停的提示文字是完整状态，例如「🇺🇸 www.bing.com：已伪装 America/New_York（MATCH,SPOOF）」。
// 页面跳转时浏览器会自动清掉该标签页的角标。
chrome.runtime.onMessage.addListener((label, sender) => {
  if (!sender.tab || sender.frameId !== 0 || typeof label !== 'string') return;
  const tabId = sender.tab.id;
  const [text, color] = label.startsWith('🇺🇸') ? ['US', '#1a7f37']
    : label.startsWith('🇨🇳') ? ['CN', '#6e7781']
    : ['!', '#bf8700'];
  chrome.action.setBadgeText({ tabId, text });
  chrome.action.setBadgeBackgroundColor({ tabId, color });
  chrome.action.setTitle({ tabId, title: label });
});

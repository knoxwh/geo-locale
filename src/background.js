// 1) 工具栏图标状态：蓝紫 = 已伪装，红橙 = 直连，琥珀 = 补丁失败，默认灰色 = 未注入；
//    页面跳转时浏览器自动清掉图标和提示。
// 2) Worker CSP 能力预检：只读监听主/子 frame 响应头里的 Content-Security-Policy，提前算出本 frame 允许的
//    Worker 包装能力位掩码，由 status.js 转给 geo-locale.js，避免在页面里发探测 Worker 触发 Trusted Types / CSP 报错。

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

// Worker 包装能力位掩码：
// 1 = 允许创建 blob: Worker（classic blob 直接拼接）；2 = 允许内部加载同源脚本；
// 4 = 允许内部加载 blob: 脚本；8 = 允许创建 data: Worker（data: 原协议拼接）
const CAP_BLOB_CONCAT = 1;
const CAP_SAME_ORIGIN = 2;
const CAP_BLOB_IMPORT = 4;
const CAP_DATA_URL = 8;
const CAP_ALL = CAP_BLOB_CONCAT | CAP_SAME_ORIGIN | CAP_BLOB_IMPORT | CAP_DATA_URL;

const stripHash = (u) => {
  if (typeof u !== 'string') return '';
  const i = u.indexOf('#');
  return i === -1 ? u : u.slice(0, i);
};

/** 判断 CSP 源列表是否允许从 pageUrl 所在同源加载脚本（用于 blob: Worker 内 importScripts / import） */
function sourceAllowsHost(tokens, urlObj) {
  const defaultPort = urlObj.protocol === 'https:' ? '443' : urlObj.protocol === 'http:' ? '80' : '';
  const pagePort = urlObj.port || defaultPort;
  const pageHost = urlObj.hostname.toLowerCase();
  for (const raw of tokens) {
    const t = raw.toLowerCase();
    if (t === "'self'" || t === "'strict-dynamic'" || t === '*') return true;
    if (t === urlObj.protocol || (t === 'http:' && urlObj.protocol === 'https:')) return true;
    if (t.startsWith("'") || t.endsWith(':')) continue;
    const m = t.match(/^(?:([a-z][a-z0-9+.-]*):\/\/)?([^/:]+)(?::(\d+|\*))?(\/.*)?$/);
    if (!m) continue;
    const [, scheme, hostPat, portPat, pathPat] = m;
    if (pathPat && pathPat !== '/') continue; // 有路径限制时保守回退，避免误放 /workers/ 等子路径
    if (scheme && scheme + ':' !== urlObj.protocol && !(scheme === 'http' && urlObj.protocol === 'https:')) continue;
    const hostOk = hostPat === '*'
      || hostPat === pageHost
      || (hostPat.length > 2 && hostPat.startsWith('*.') && pageHost.endsWith(hostPat.slice(1)) && pageHost.length > hostPat.length - 1);
    if (!hostOk) continue;
    const portOk = !portPat ? pagePort === defaultPort : portPat === '*' || portPat === pagePort;
    if (portOk) return true;
  }
  return false;
}

/** 解析一组强制生效的 Content-Security-Policy 头值，返回能力位掩码 0..15 */
function analyzeWorkerCsp(cspValues, pageUrl) {
  let caps = CAP_ALL;
  if (!cspValues || !cspValues.length) return caps;
  let urlObj;
  try { urlObj = new URL(pageUrl); } catch (e) { return 0; }
  for (const headerVal of cspValues) {
    if (!headerVal) continue;
    for (const policy of String(headerVal).split(',')) {
      const dirs = Object.create(null);
      for (const raw of policy.split(';')) {
        const t = raw.trim();
        if (!t) continue;
        const sp = t.search(/\s/);
        const name = (sp === -1 ? t : t.slice(0, sp)).toLowerCase();
        if (!(name in dirs)) dirs[name] = sp === -1 ? '' : t.slice(sp + 1);
      }
      // 启用 Trusted Types 时不能传普通字符串给 new Worker()，直接放弃包装
      if ('require-trusted-types-for' in dirs) return 0;
      const workerEff = dirs['worker-src'] ?? dirs['child-src'] ?? dirs['script-src'] ?? dirs['default-src'];
      if (workerEff !== undefined) {
        if (!/(?:^|\s)blob:(?:\s|$)/i.test(workerEff)) caps &= ~(CAP_BLOB_CONCAT | CAP_SAME_ORIGIN | CAP_BLOB_IMPORT);
        if (!/(?:^|\s)data:(?:\s|$)/i.test(workerEff)) caps &= ~CAP_DATA_URL;
      }
      if (!caps) return 0;
      const scriptEff = dirs['script-src-elem'] ?? dirs['script-src'] ?? dirs['default-src'];
      if (scriptEff !== undefined) {
        const tokens = scriptEff.trim() ? scriptEff.trim().split(/\s+/) : [];
        if (!sourceAllowsHost(tokens, urlObj)) caps &= ~CAP_SAME_ORIGIN;
        if (!tokens.some((x) => { const l = x.toLowerCase(); return l === 'blob:' || l === "'strict-dynamic'"; })) {
          caps &= ~CAP_BLOB_IMPORT;
        }
      }
    }
  }
  return caps;
}

const frameCsp = new Map(); // `${tabId}:${frameId}:${baseUrl}` -> caps (0..15)
const MAX_FRAME_CSP = 512;

if (typeof chrome !== 'undefined' && chrome.webRequest && chrome.webRequest.onResponseStarted) {
  chrome.webRequest.onResponseStarted.addListener(
    (details) => {
      if (details.tabId < 0 || !details.url) return;
      const cspValues = [];
      for (const h of details.responseHeaders || []) {
        if (h && typeof h.name === 'string' && h.name.toLowerCase() === 'content-security-policy' && h.value) {
          cspValues.push(h.value);
        }
      }
      const key = `${details.tabId}:${details.frameId}:${stripHash(details.url)}`;
      if (frameCsp.has(key)) frameCsp.delete(key);
      else if (frameCsp.size >= MAX_FRAME_CSP) frameCsp.delete(frameCsp.keys().next().value);
      frameCsp.set(key, analyzeWorkerCsp(cspValues, details.url));
    },
    { urls: ['*://*/*'], types: ['main_frame', 'sub_frame'] },
    ['responseHeaders']
  );
}

if (typeof chrome !== 'undefined' && chrome.tabs && chrome.tabs.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    const prefix = `${tabId}:`;
    for (const key of frameCsp.keys()) {
      if (key.startsWith(prefix)) frameCsp.delete(key);
    }
  });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && typeof msg === 'object' && msg.type === 'worker-csp') {
    if (!sender.tab || typeof sender.frameId !== 'number' || !sender.url) {
      if (typeof sendResponse === 'function') sendResponse(null);
      return;
    }
    const key = `${sender.tab.id}:${sender.frameId}:${stripHash(sender.url)}`;
    if (typeof sendResponse === 'function') sendResponse(frameCsp.has(key) ? frameCsp.get(key) : null);
    return;
  }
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

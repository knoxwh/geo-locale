// 隔离环境（ISOLATED world）里的桥接脚本：
// 1) 向后台转发顶层页面状态（设置工具栏图标颜色）；
// 2) 仅当 SPOOF frame 里的 src/geo-locale.js 请求时，向后台查询由 webRequest 预检的 Worker CSP 能力并回传。
// 两边通过 document 上的 CustomEvent 传字符串 detail，不留 DOM 属性或全局变量。
(function () {
  'use strict';

  const STATUS_REQ = 'v8m2qk7r.q';
  const STATUS_RES = 'v8m2qk7r.r';
  const CSP_REQ = 'v8m2qk7r.cq';
  const CSP_PING = 'v8m2qk7r.cp';
  const CSP_RES = 'v8m2qk7r.cr';

  // ---- Worker CSP 能力转发（仅 SPOOF frame 会发起请求，DIRECT 零消息）----
  let cspRequested = false;
  const dropCspReq = () => document.removeEventListener(CSP_REQ, onCspReq);
  const fetchCsp = () => {
    if (cspRequested) return;
    cspRequested = true;
    dropCspReq();
    document.removeEventListener('DOMContentLoaded', dropCspReq);
    try {
      if (!chrome.runtime || !chrome.runtime.id) return;
      const p = chrome.runtime.sendMessage({ type: 'worker-csp' });
      const reply = (caps) => {
        document.dispatchEvent(new CustomEvent(CSP_RES, { detail: typeof caps === 'number' ? String(caps) : '' }));
      };
      if (p && typeof p.then === 'function') p.then(reply, () => reply(null));
    } catch (e) { /* 扩展已重载或上下文失效，忽略 */ }
  };
  function onCspReq(e) {
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    fetchCsp();
  }
  document.addEventListener(CSP_REQ, onCspReq);
  if (!document.dispatchEvent(new CustomEvent(CSP_PING, { cancelable: true }))) {
    fetchCsp();
  } else {
    document.addEventListener('DOMContentLoaded', dropCspReq, { once: true });
  }

  // ---- 以下图标状态上报仅在顶层窗口运行 ----
  if (window.top !== window) return;

  let label = null;
  const reReport = () => { if (label !== null && !document.prerendering) report(label); };
  const onPageShow = (e) => { if (e.persisted) reReport(); };
  const detach = () => {
    window.removeEventListener('pageshow', onPageShow);
    document.removeEventListener('prerenderingchange', reReport);
  };
  const report = (msg) => {
    try {
      if (!chrome.runtime || !chrome.runtime.id) { detach(); return; }
      const p = chrome.runtime.sendMessage(msg);
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (e) {
      detach(); // 扩展已重载或上下文失效，摘除监听不再空跑
    }
  };

  const dropStatus = () => {
    document.removeEventListener(STATUS_RES, onRes);
    if (label === null) detach();
  };
  function onRes(e) {
    if (label !== null || typeof e.detail !== 'string' || !e.detail) return;
    e.preventDefault();
    label = e.detail;
    document.removeEventListener(STATUS_RES, onRes);
    document.removeEventListener('DOMContentLoaded', dropStatus);
    reReport();
  }
  document.addEventListener(STATUS_RES, onRes);

  // bfcache 恢复 / 预渲染激活时不会重跑脚本，但浏览器会重置图标，重新报一次
  window.addEventListener('pageshow', onPageShow);
  document.addEventListener('prerenderingchange', reReport, { once: true });

  // 主环境脚本先跑完时会同步回 STATUS_RES；晚跑时会主动发一次 STATUS_RES，无需定时器轮询
  document.dispatchEvent(new CustomEvent(STATUS_REQ, { detail: '1' }));
  if (label === null) document.addEventListener('DOMContentLoaded', dropStatus, { once: true });
})();

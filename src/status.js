// 隔离环境（ISOLATED world）里的桥接脚本：仅在顶层窗口运行，向后台转发页面状态以设置工具栏图标颜色。
// 两边通过 document 上的 CustomEvent 传字符串 detail，不留 DOM 属性或全局变量。
(function () {
  'use strict';

  const STATUS_REQ = 'v8m2qk7r.q';
  const STATUS_RES = 'v8m2qk7r.r';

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

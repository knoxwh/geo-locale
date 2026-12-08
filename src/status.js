// 隔离环境（ISOLATED world）里的状态转发：向 src/geo-locale.js 要本页状态，交给后台设置图标颜色。
// 主脚本在 MAIN world（要改页面真正的 Date / Intl），那里用不了 chrome.*；本脚本能用 chrome.*，但看不到页面的全局变量，所以靠 DOM 事件传话。
// 两边通过 document 上的 CustomEvent 一问一答，detail 是字符串，可以跨隔离环境传递；不留 DOM 属性或全局变量。
(function () {
  'use strict';

  const STATUS_REQ = 'v8m2qk7r.q';
  const STATUS_RES = 'v8m2qk7r.r';

  let label = null;
  let timer = null;
  const report = (msg) => {
    try {
      const p = chrome.runtime.sendMessage(msg);
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (e) { /* 扩展已重载或上下文失效 */ }
  };

  const onRes = (e) => {
    if (label !== null || typeof e.detail !== 'string' || !e.detail) return;
    e.preventDefault();
    label = e.detail;
    if (timer !== null) { clearInterval(timer); timer = null; }
    document.removeEventListener(STATUS_RES, onRes);
    report(label);
  };
  document.addEventListener(STATUS_RES, onRes);

  // 从往返缓存（bfcache）恢复的页面不会重跑脚本，但浏览器会把图标重置成灰色，重新报一次
  window.addEventListener('pageshow', (e) => {
    if (e.persisted && label !== null) report(label);
  });

  const ask = () => document.dispatchEvent(new CustomEvent(STATUS_REQ, { detail: '1' }));
  ask();
  // 主环境脚本可能比本脚本晚执行，未立刻拿到时才轮询重试；一直没回应就保持灰色
  if (label === null) {
    let tries = 0;
    timer = setInterval(() => {
      if (label !== null || ++tries > 20) { clearInterval(timer); timer = null; return; }
      ask();
    }, 250);
  }
})();

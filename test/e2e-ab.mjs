// 用法：node test/e2e-ab.mjs [--headed] [--perf] [--verbose]（需要 Node 22+ 和本机 Chrome；可用环境变量 CHROME 指定路径）
// 本地回环真浏览器 A/B 对比：同一个 Chrome 分别「不装扩展」和「装本扩展」打开同一组本地页面，逐项比对：
//   - 被钩 API 的形状：name / length / toString / prototype / 属性描述符 / 原型链 / 能否 new / 错误调用的报错类型与文案；
//   - 真 ICU 输出：Date / Intl / Temporal / toLocale* / navigator.language(s)；
//   - 环境：顶层、同源 about:blank / srcdoc / URL iframe、跨域 iframe、URL / module / blob Worker、各种 iframe 插入路径、Trusted Types 页面。
// 基准是原生 Chrome 直接跑在目标环境里：SPOOF 页对比 TZ=America/New_York + en-US 的原生结果，DIRECT 页对比 TZ=Asia/Shanghai + zh-CN。
// 期望伪装的值因此也必须与原生逐字相同；KNOWN 里是已知限制，只报告不算失败。有意外差异时退出码为 1。
// 只连 127.0.0.1：--host-resolver-rules 把假域名映射到本机、其余域名一律解析失败，--no-proxy-server，关掉后台联网和组件更新，
// 每次用全新的临时用户目录，不碰你自己的 Chrome 配置。扩展本身不需要任何依赖，这个脚本也只用 Node 内置模块。
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ARGS = new Set(process.argv.slice(2));
const HEADED = ARGS.has('--headed'), PERF = ARGS.has('--perf'), VERBOSE = ARGS.has('--verbose');
const SPOOF_HOST = 'spoof.example.com', OTHER_HOST = 'other.example.org', DIRECT_HOST = 'direct.example.cn', OTHER_DIRECT_HOST = 'other.example.cn';
const HOSTS = [SPOOF_HOST, OTHER_HOST, DIRECT_HOST, OTHER_DIRECT_HOST];

// 键名（含「[ext 时区 语言] 页面/realm/检查项」前缀）匹配这些正则的差异只报告、不算失败。
// 已知：src/geo-locale.js 末尾「已知限制」里写明的；待修：这个脚本发现、还没修的真实差异，修好后删掉对应条目。
const P = String.raw`^\[ext [^\]]+\] `;
const KNOWN = [
  [new RegExp(P + String.raw`(spoof|direct)/ins/(innerHTML-equal-count|shadowRoot\.innerHTML|setHTMLUnsafe|range\.insertNode|document\.write|window\.open)$`), '已知', '这些插入方式没有同步钩子（等 MutationObserver）或不覆盖'],
  [new RegExp(P + String.raw`spoof/workers/(nested|shared)/`), '已知', '嵌套 / SharedWorker 不补丁'],
  [new RegExp(P + String.raw`direct/workers/`), '已知', 'DIRECT 站点的 Worker 不补丁（系统语言不是中文时才看得出来）'],
  [new RegExp(P + String.raw`spoof-tt/console/(\[EXT\] )?This document requires 'TrustedHTML' assignment`), '已知', '页面自己往 innerHTML 写裸字符串被 Trusted Types 拦截时，调用栈顶是本脚本，记成扩展报错'],
  [new RegExp(P + String.raw`[^/]+/frames/(blank|srcdoc|nested-blank|same-origin-url)/shape\.Temporal\.`), '已知', '旧版 V8 的 Temporal 在首次访问时按访问者 realm 创建（仅对 Chrome < 158 放行）', (ver) => ver > 0 && ver < 158],
];

// ---------------------------------------------------------------- 探针（序列化后在页面 / Worker 里运行，必须自包含）
function realmProbe(g) {
  const out = {};
  const errStr = (label, f) => {
    try { const r = f(); if (r && typeof r.then === 'function') r.then(() => {}, () => {}); return 'ok:' + typeof r; } catch (e) {
      try { if (typeof e.stack === 'string' && /chrome-extension:\/\//.test(e.stack)) out['stackExt.' + label] = true; } catch (_) { /* ignore */ }
      const own = e && e.name && g[e.name] && e instanceof g[e.name] ? '' : ' (other realm)';
      return 'THROW ' + (e && e.name) + ': ' + (e && e.message) + own;
    }
  };
  const T = (k, f) => { try { const v = f(); out[k] = typeof v === 'string' ? v : JSON.stringify(v); } catch (e) { out[k] = 'THROW ' + (e && e.name) + ': ' + (e && e.message); } };
  const FTS = g.Function.prototype.toString;
  const isCtor = (f) => { try { Reflect.construct(String, [], f); return true; } catch (e) { return false; } };
  const protoName = (p) => p === g.Function.prototype ? 'Function.prototype' : p === Function.prototype ? 'PROBE-REALM Function.prototype'
    : typeof p === 'function' ? 'fn ' + p.name : p === null ? 'null' : Object.prototype.toString.call(p);
  const shape = (label, obj, key) => {
    if (!obj) return;
    const d = Object.getOwnPropertyDescriptor(obj, key);
    if (!d) { out['shape.' + label] = 'missing'; return; }
    out['shape.' + label] = ['value', 'get', 'set', 'writable', 'enumerable', 'configurable'].filter(k => k in d)
      .map(k => k + ':' + (typeof d[k] === 'boolean' ? d[k] : typeof d[k])).join(',');
    for (const k of ['value', 'get', 'set']) {
      const f = d[k];
      if (typeof f !== 'function') continue;
      const p = 'shape.' + label + '.' + k;
      out[p] = [f.name, f.length, Reflect.ownKeys(f).map(String).join('|'), protoName(Object.getPrototypeOf(f)), isCtor(f) ? 'ctor' : 'fn',
        Object.prototype.hasOwnProperty.call(f, 'prototype') ? ((pd) => 'prototype ' + typeof pd.value + ' w' + pd.writable + ' e' + pd.enumerable + ' c' + pd.configurable)(Object.getOwnPropertyDescriptor(f, 'prototype')) : 'no-prototype'].join(' / ');
      out[p + '.toString'] = FTS.call(f);
      out[p + '.toStringXRealm'] = Function.prototype.toString.call(f);
      out[p + '.badThis'] = errStr(label + '.' + k + '.badThis', () => Reflect.apply(f, Object.create(null), []));
      if (!isCtor(f)) out[p + '.new'] = errStr(label + '.' + k + '.new', () => new f());
    }
  };
  const keys = (label, o) => { if (o) T('keys.' + label, () => Reflect.ownKeys(o).map(String).join(',')); };
  const D = g.Date, I = g.Intl, DP = D.prototype, DTF = I.DateTimeFormat;
  // 形状
  for (const k of ['now', 'parse', 'UTC']) shape('Date.' + k, D, k);
  shape('Date', g, 'Date');
  for (const k of Reflect.ownKeys(DP)) shape('Date.prototype.' + String(k), DP, k);
  shape('Intl.DateTimeFormat', I, 'DateTimeFormat');
  shape('Intl.DateTimeFormat.supportedLocalesOf', DTF, 'supportedLocalesOf');
  for (const k of Reflect.ownKeys(DTF.prototype)) shape('Intl.DateTimeFormat.prototype.' + String(k), DTF.prototype, k);
  for (const c of ['NumberFormat', 'Collator', 'PluralRules', 'RelativeTimeFormat', 'ListFormat', 'DisplayNames', 'Segmenter', 'Locale', 'DurationFormat']) {
    shape('Intl.' + c, I, c);
    if (I[c]) for (const k of ['resolvedOptions', 'format', 'compare', 'select']) if (Object.prototype.hasOwnProperty.call(I[c].prototype, k)) shape('Intl.' + c + '.prototype.' + k, I[c].prototype, k);
  }
  shape('String.prototype.localeCompare', g.String.prototype, 'localeCompare');
  shape('String.prototype.toLocaleUpperCase', g.String.prototype, 'toLocaleUpperCase');
  shape('String.prototype.toLocaleLowerCase', g.String.prototype, 'toLocaleLowerCase');
  shape('Number.prototype.toLocaleString', g.Number.prototype, 'toLocaleString');
  shape('BigInt.prototype.toLocaleString', g.BigInt && g.BigInt.prototype, 'toLocaleString');
  shape('Array.prototype.toLocaleString', g.Array.prototype, 'toLocaleString');
  shape('Function.prototype.toString', g.Function.prototype, 'toString');
  const NavP = (g.Navigator || g.WorkerNavigator).prototype;
  shape('Navigator.language', NavP, 'language');
  shape('Navigator.languages', NavP, 'languages');
  const Tp = g.Temporal;
  if (Tp) {
    for (const k of Reflect.ownKeys(Tp.Now)) shape('Temporal.Now.' + String(k), Tp.Now, k);
    for (const c of ['Instant', 'ZonedDateTime', 'PlainDate', 'PlainDateTime', 'PlainTime', 'PlainYearMonth', 'PlainMonthDay', 'Duration']) shape('Temporal.' + c + '.prototype.toLocaleString', Tp[c] && Tp[c].prototype, 'toLocaleString');
  }
  shape('Worker', g, 'Worker');
  shape('URL.createObjectURL', g.URL, 'createObjectURL');
  shape('URL.revokeObjectURL', g.URL, 'revokeObjectURL');
  if (g.WorkerLocation) {
    for (const k of ['href', 'origin', 'protocol', 'host', 'hostname', 'port', 'pathname', 'search', 'hash', 'toString']) {
      shape('WorkerLocation.prototype.' + k, g.WorkerLocation.prototype, k);
    }
    if (g.WorkerGlobalScope) {
      for (const k of ['importScripts', 'fetch']) shape('WorkerGlobalScope.prototype.' + k, g.WorkerGlobalScope.prototype, k);
      keys('WorkerGlobalScope.prototype', g.WorkerGlobalScope.prototype);
    }
    if (g.XMLHttpRequest) shape('XMLHttpRequest.prototype.open', g.XMLHttpRequest.prototype, 'open');
    for (const c of ['Request', 'WebSocket', 'EventSource']) shape(c, g, c);
    keys('WorkerLocation.prototype', g.WorkerLocation.prototype);
  }
  if (g.document) {
    if (g.Document) shape('Document.prototype.lastModified', g.Document.prototype, 'lastModified');
    for (const k of ['appendChild', 'insertBefore', 'replaceChild']) shape('Node.prototype.' + k, g.Node.prototype, k);
    for (const k of ['append', 'prepend', 'before', 'after', 'replaceWith', 'insertAdjacentElement', 'insertAdjacentHTML', 'innerHTML', 'outerHTML']) shape('Element.prototype.' + k, g.Element.prototype, k);
    for (const k of ['contentWindow', 'contentDocument']) shape('HTMLIFrameElement.prototype.' + k, g.HTMLIFrameElement.prototype, k);
    shape('ShadowRoot.prototype.innerHTML', g.ShadowRoot.prototype, 'innerHTML');
    keys('Node.prototype', g.Node.prototype); keys('Element.prototype', g.Element.prototype); keys('HTMLIFrameElement.prototype', g.HTMLIFrameElement.prototype);
  }
  keys('Date', D); keys('Date.prototype', DP); keys('Intl', I); keys('Intl.DateTimeFormat', DTF); keys('Intl.DateTimeFormat.prototype', DTF.prototype);
  keys('Navigator.prototype', NavP); keys('Function.prototype', g.Function.prototype); keys('URL', g.URL); keys('Temporal.Now', Tp && Tp.Now);
  keys('global', g); // 不应多出全局变量（顺序也比）
  // 值（固定时间点，避免两次运行的时间差；含 1880 LMT 历史亚分钟偏移）
  const ts = { jan: D.UTC(2024, 0, 15, 12, 34, 56, 789), jul: D.UTC(2024, 6, 15, 12, 34, 56, 789), y1880: D.UTC(1880, 0, 1, 12), y1965: D.UTC(1965, 6, 1, 12), y2100: D.UTC(2100, 6, 1, 12) };
  for (const [n, t] of Object.entries(ts)) {
    const d = new D(t);
    for (const m of ['toString', 'toDateString', 'toTimeString', 'toLocaleString', 'toLocaleDateString', 'toLocaleTimeString', 'getTimezoneOffset', 'getHours', 'getDate', 'getDay', 'getMonth', 'getFullYear', 'getYear']) T('v.' + n + '.' + m, () => d[m]());
    T('v.' + n + '.full', () => d.toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'full' }));
    T('v.' + n + '.dtf', () => new DTF().format(d));
    T('v.' + n + '.parts', () => new DTF(undefined, { dateStyle: 'medium', timeStyle: 'long' }).formatToParts(d));
    for (const z of ['long', 'short', 'shortOffset', 'longOffset', 'shortGeneric', 'longGeneric']) T('v.' + n + '.tzName.' + z, () => new DTF(undefined, { timeZoneName: z }).format(d));
    T('v.' + n + '.explicitTokyo', () => d.toLocaleString('en-US', { timeZone: 'Asia/Tokyo' }));
    T('v.' + n + '.explicitLocale', () => d.toLocaleString('de-DE'));
  }
  T('v.now.getTimezoneOffset', () => new D().getTimezoneOffset());
  T('v.dateFnTz', () => (D().match(/\([^)]+\)$/) || [''])[0]);
  T('v.resolved', () => new DTF().resolvedOptions());
  T('v.resolvedHour', () => new DTF(undefined, { hour: 'numeric' }).resolvedOptions());
  T('v.formatRange', () => new DTF().formatRange(ts.jan, ts.jul));
  T('v.ctorLocal.gap', () => new D(2024, 2, 10, 2, 30).getTime());
  T('v.ctorLocal.overlap', () => new D(2024, 10, 3, 1, 30).getTime());
  T('v.ctorLocal.1965', () => new D(1965, 6, 1, 12).getTime());
  T('v.ctorLocal.y99', () => new D(99, 0, 1).getTime());
  T('v.ctorString', () => new D('2024-07-01T12:00:00').getTime());
  for (const s of ['2024-07-01T12:00:00', '2024-07-01', '2024/07/01 12:00', 'Jul 1 2024 12:00', 'Mon Jul 01 2024 12:00:00 GMT-0400', '2024-07-01T12:00:00Z', 'garbage']) T('v.parse.' + s, () => D.parse(s));
  T('v.setters', () => { const d = new D(2024, 2, 9, 12); d.setDate(10); d.setHours(2); const a = d.getTime(); d.setMonth(6); d.setMinutes(90); d.setFullYear(2023, 0, 1); return [a, d.getTime()]; });
  T('v.utcSetters', () => { const d = new D(ts.jan); d.setUTCHours(3); return [d.getTime(), d.getHours()]; });
  T('v.toPrimitive', () => String(new D(ts.jan) + 0).slice(0, 15));
  T('v.numberFormat', () => [new I.NumberFormat().resolvedOptions().locale, new I.NumberFormat().format(1234567.891), (1234.5).toLocaleString(), (12345678901234567890n).toLocaleString(), [1234.5, new D(ts.jan)].toLocaleString()]);
  T('v.collator', () => [new I.Collator().resolvedOptions().locale, 'a'.localeCompare('B'), ['b', 'a', 'B', 'ä'].sort(new I.Collator().compare).join(), 'i'.toLocaleUpperCase(), 'I'.toLocaleLowerCase()]);
  T('v.plural', () => [new I.PluralRules().resolvedOptions().locale, new I.PluralRules().select(1)]);
  T('v.pluralExplicit', () => [new I.PluralRules('en-US').resolvedOptions().locale, new I.PluralRules('zh-CN').resolvedOptions().locale]);
  T('v.defaultLocaleEdges', () => {
    const loc = (v) => new DTF(v).resolvedOptions().locale;
    const errOf = (f) => { try { f(); return 'ok'; } catch (e) { return e.name; } };
    return [loc({}), loc({ length: 0 }), loc(new Set()), loc(true), loc(123), loc([,]), loc(new I.Locale('de-DE')), 'i'.toLocaleUpperCase({}), errOf(() => new DTF(null)), errOf(() => new DTF(''))];
  });
  T('v.prepareStackTrace', () => {
    const prev = Object.getOwnPropertyDescriptor(g.Error, 'prepareStackTrace');
    g.Error.prepareStackTrace = () => 'CUSTOM';
    g.Error.__orderProbe = 1;
    const keysBefore = Object.getOwnPropertyNames(g.Error);
    try {
      let strStack = null, arrStack = null;
      try { DP.toString.call(Object.create(null)); } catch (e) { strStack = e && e.stack; }
      g.Error.prepareStackTrace = (_, sites) => ['SITES', Array.isArray(sites), sites.length > 0];
      try { DP.toString.call(Object.create(null)); } catch (e) { arrStack = e && e.stack; }
      const keysAfter = Object.getOwnPropertyNames(g.Error);
      return { strStack, arrStack, sameOrder: keysBefore.join(',') === keysAfter.join(',') };
    } finally {
      delete g.Error.__orderProbe;
      if (prev) Object.defineProperty(g.Error, 'prepareStackTrace', prev);
      else delete g.Error.prepareStackTrace;
    }
  });
  T('v.stackTop', () => {
    function stackCheck() {
      try { DP.toString.call(Object.create(null)); return null; } catch (e) {
        const lines = String(e && e.stack).split('\n').filter((l) => /^\s+at\s/.test(l));
        const m = (lines[0] || '').match(/^\s+at\s+(\S+)/);
        return { top: m ? m[1] : '', count: lines.length, hasExt: /chrome-extension:\/\//.test(String(e && e.stack)) };
      }
    }
    return stackCheck();
  });
  if (g.location && g.location.protocol === 'data:') {
    T('v.dataMime', () => g.location.href.slice(5, g.location.href.indexOf(',')).split(';')[0].trim().toLowerCase());
  }
  T('v.relative', () => new I.RelativeTimeFormat().format(-1, 'day'));
  T('v.list', () => new I.ListFormat().format(['a', 'b', 'c']));
  T('v.displayNames', () => new I.DisplayNames(undefined, { type: 'region' }).of('US'));
  T('v.segmenter', () => new I.Segmenter().resolvedOptions().locale);
  T('v.locale', () => new I.Locale('en').maximize().toString());
  T('v.supportedLocalesOf', () => DTF.supportedLocalesOf(['en-US', 'zh-CN', 'xx']));
  T('v.navigator', () => [g.navigator.language, g.navigator.languages]);
  if (Tp) {
    T('v.temporal.timeZoneId', () => Tp.Now.timeZoneId());
    T('v.temporal.zdtZone', () => Tp.Now.zonedDateTimeISO().timeZoneId);
    T('v.temporal.instantLocale', () => Tp.Instant.fromEpochMilliseconds(ts.jan).toLocaleString());
    T('v.temporal.plainDateLocale', () => Tp.PlainDate.from('2024-07-01').toLocaleString());
    T('v.temporal.zdtLocale', () => Tp.Instant.fromEpochMilliseconds(ts.jul).toZonedDateTimeISO('Asia/Tokyo').toLocaleString());
  }
  return out;
}

// 新插入 iframe 的简要指纹
function mini(w) {
  try { const d = new w.Date(Date.UTC(2024, 6, 15, 12)); return [new w.Intl.DateTimeFormat().resolvedOptions().timeZone, d.getTimezoneOffset(), w.navigator.language, String(d), d.toLocaleString()].join(' | '); } catch (e) { return 'THROW ' + e.name + ': ' + e.message; }
}

// ---------------------------------------------------------------- 主页面（在浏览器里运行）
async function pageMain(OTHER_ORIGIN, PERF) {
  const R = { early: window.__early, lastModified: document.lastModified };
  const last = () => window[window.length - 1];
  const mk = () => document.createElement('iframe');
  const box = document.createElement('div');
  document.body.append(box);
  const ins = (name, f) => { try { R['ins/' + name] = mini(f()); } catch (e) { R['ins/' + name] = 'THROW ' + e.message; } };
  const probeSrc = await (await fetch('/probe.js')).text();
  R.top = realmProbe(window);
  // 同源 about:blank / srcdoc：在父页面对它的 window 跑完整探针
  { const f = mk(); box.appendChild(f); R['frames/blank'] = realmProbe(f.contentWindow); }
  { const f = mk(); f.srcdoc = '<p>x'; box.appendChild(f); R['frames/srcdoc'] = realmProbe(last()); }
  { const f = mk(); box.appendChild(f); const g = f.contentDocument.createElement('iframe'); f.contentDocument.body.appendChild(g); R['frames/nested-blank'] = realmProbe(g.contentWindow); }
  // 有真实 URL 的 iframe（同源 / 跨域）：子页面自己跑探针，postMessage 回来
  const viaMessage = (src) => new Promise((res) => {
    const f = mk(); const t = setTimeout(() => res({ error: 'timeout' }), 8000);
    addEventListener('message', function on(e) { if (e.source === f.contentWindow) { removeEventListener('message', on); clearTimeout(t); res(e.data); } });
    f.src = src; box.appendChild(f);
  });
  R['frames/same-origin-url'] = await viaMessage('/frame');
  R['frames/cross-origin-url'] = await viaMessage(OTHER_ORIGIN + '/frame');
  // iframe 插入路径：插入后立刻同步读 window[n]
  const newFrame = (act) => {
    const prev = new Set(); for (let i = 0; i < window.length; i++) prev.add(window[i]);
    act();
    for (let i = 0; i < window.length; i++) if (!prev.has(window[i])) return window[i];
    throw new Error('new frame not found');
  };
  ins('appendChild', () => { box.appendChild(mk()); return last(); });
  ins('append', () => { box.append(mk()); return last(); });
  ins('prepend', () => newFrame(() => box.prepend(mk())));
  ins('insertBefore', () => { box.insertBefore(mk(), null); return last(); });
  ins('after', () => { const a = document.createElement('i'); box.append(a); a.after(mk()); return last(); });
  ins('before', () => { const a = document.createElement('i'); box.append(a); a.before(mk()); return last(); });
  ins('replaceChild', () => { const a = document.createElement('i'); box.append(a); box.replaceChild(mk(), a); return last(); });
  ins('replaceChild-equal-count', () => { const a = mk(); box.append(a); return newFrame(() => box.replaceChild(mk(), a)); });
  ins('replaceChild-2to1', () => { const w = document.createElement('div'); w.append(mk(), mk()); box.append(w); return newFrame(() => box.replaceChild(mk(), w)); });
  ins('replaceWith', () => { const a = document.createElement('i'); box.append(a); a.replaceWith(mk()); return last(); });
  ins('replaceWith-equal-count', () => { const a = mk(); box.append(a); return newFrame(() => a.replaceWith(mk())); });
  ins('replaceWith-2to1', () => { const w = document.createElement('div'); w.append(mk(), mk()); box.append(w); return newFrame(() => w.replaceWith(mk())); });
  ins('insertAdjacentElement', () => { box.insertAdjacentElement('beforeend', mk()); return last(); });
  ins('fragment', () => { const fr = document.createDocumentFragment(); fr.append(mk()); box.appendChild(fr); return last(); });
  ins('detached-innerHTML-then-append', () => { const d = document.createElement('div'); d.innerHTML = '<iframe></iframe>'; box.appendChild(d); return last(); });
  ins('innerHTML', () => { const d = document.createElement('div'); box.append(d); d.innerHTML = '<iframe></iframe>'; return last(); });
  ins('innerHTML-equal-count', () => { const d = document.createElement('div'); box.append(d); d.appendChild(mk()); d.innerHTML = '<iframe></iframe>'; return last(); });
  ins('outerHTML', () => { const d = document.createElement('div'); box.append(d); d.outerHTML = '<div><iframe></iframe></div>'; return last(); });
  ins('insertAdjacentHTML', () => { box.insertAdjacentHTML('beforeend', '<iframe></iframe>'); return last(); });
  ins('createContextualFragment+append', () => { const r = document.createRange(); r.selectNodeContents(box); box.appendChild(r.createContextualFragment('<iframe></iframe>')); return last(); });
  ins('range.insertNode', () => { const r = document.createRange(); r.selectNodeContents(box); r.collapse(false); r.insertNode(mk()); return last(); });
  ins('shadowRoot.innerHTML', () => { const h = document.createElement('div'); box.append(h); h.attachShadow({ mode: 'open' }).innerHTML = '<iframe></iframe>'; return last(); });
  if (Element.prototype.setHTMLUnsafe) ins('setHTMLUnsafe', () => { const d = document.createElement('div'); box.append(d); d.setHTMLUnsafe('<iframe></iframe>'); return last(); });
  ins('document.write', () => { const f = mk(); box.appendChild(f); const doc = f.contentDocument; doc.open(); doc.write('<iframe></iframe>'); doc.close(); return f.contentWindow[0]; });
  ins('window.open', () => { const w = open('about:blank'); try { return w; } finally { setTimeout(() => w && w.close(), 0); } });
  // Worker：每个 Worker 里跑完整探针
  const work = (mkw) => new Promise((res) => {
    let w; try { w = mkw(); } catch (e) { return res({ error: 'THROW ' + e.message }); }
    const t = setTimeout(() => res({ error: 'timeout' }), 8000);
    const port = w.port || w; port.onmessage = (e) => { clearTimeout(t); res(e.data); }; w.onerror = (e) => { clearTimeout(t); res({ error: 'onerror ' + e.message }); };
  });
  const blobOf = (src, type) => URL.createObjectURL(new Blob([src], { type: type || 'text/javascript' }));
  const body = probeSrc + '\npostMessage(realmProbe(self));';
  R['workers/url-classic'] = await work(() => new Worker('/sub/w.js?backend=unary&session=s1#frag'));
  R['workers/url-module'] = await work(() => new Worker('/sub/wm.js?backend=unary&session=s1#frag', { type: 'module' }));
  R['workers/blob-classic'] = await work(() => new Worker(blobOf(body)));
  R['workers/blob-module'] = await work(() => new Worker(blobOf(body), { type: 'module' }));
  R['workers/iframe-ctor'] = await work(() => { const f = mk(); box.appendChild(f); return new f.contentWindow.Worker(blobOf(body)); });
  R['workers/data'] = await work(() => new Worker('data:text/javascript,' + encodeURIComponent(body)));
  R['workers/data-base64'] = await work(() => {
    const bytes = new TextEncoder().encode(body);
    let bin = ''; for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return new Worker('data:text/javascript;base64,' + btoa(bin));
  });
  R['workers/data-module'] = await work(() => new Worker('data:text/javascript,' + encodeURIComponent(body + '\nexport {};'), { type: 'module' }));
  R['workers/data-charset-hash'] = await work(() => new Worker('data:text/javascript;charset=utf-8,' + encodeURIComponent(body) + '#frag'));
  R['workers/nested'] = await work(() => new Worker(blobOf('const w = new Worker(URL.createObjectURL(new Blob([' + JSON.stringify(body) + '], { type: "text/javascript" }))); w.onmessage = (e) => postMessage(e.data);')));
  R['workers/shared'] = await work(() => new SharedWorker('/sw.js'));
  R.al = (await (await fetch('/echo')).json()).al;
  if (PERF) {
    const p = {}; const t = (k, n, f) => { const a = performance.now(); for (let i = 0; i < n; i++) f(i); p[k] = +(performance.now() - a).toFixed(1); };
    const d = document.createElement('div'); box.append(d);
    t('innerHTML x10000 (no iframe)', 10000, (i) => { d.innerHTML = '<p>' + i + '</p><span>x</span>'; });
    t('insertAdjacentHTML x10000 (no iframe)', 10000, (i) => { d.insertAdjacentHTML('beforeend', '<b>' + i + '</b>'); });
    t('outerHTML x10000 (no iframe)', 10000, (i) => { const n = document.createElement('span'); box.append(n); n.outerHTML = '<span>' + i + '</span>'; });
    t('appendChild x10000', 10000, () => { d.appendChild(document.createElement('i')); });
    t('innerHTML x200 (with iframe)', 200, () => { const e = document.createElement('div'); box.append(e); e.innerHTML = '<iframe></iframe>'; e.remove(); });
    R.perf = p;
  }
  return R;
}

// Trusted Types 页面：合法 TrustedHTML 走 innerHTML / outerHTML / insertAdjacentHTML 不应多出报错；裸字符串两边都应被拦
async function ttMain() {
  const R = {}; const last = () => window[window.length - 1];
  const p = trustedTypes.createPolicy('p1', { createHTML: (s) => s });
  const box = document.createElement('div'); document.body.append(box);
  const ins = (name, f) => { try { R[name] = mini(f()); } catch (e) { R[name] = 'THROW ' + e.name + ': ' + e.message; } };
  ins('innerHTML-trusted', () => { const d = document.createElement('div'); box.append(d); d.innerHTML = p.createHTML('<iframe></iframe>'); return last(); });
  ins('outerHTML-trusted', () => { const d = document.createElement('div'); box.append(d); d.outerHTML = p.createHTML('<div><iframe></iframe></div>'); return last(); });
  ins('insertAdjacentHTML-trusted', () => { box.insertAdjacentHTML('beforeend', p.createHTML('<iframe></iframe>')); return last(); });
  ins('tt-raw-string', () => { box.innerHTML = '<iframe></iframe>'; return last(); });
  return R;
}

// ---------------------------------------------------------------- 本地服务器
function startServer() {
  const probe = realmProbe.toString() + '\n' + mini.toString() + '\n';
  const early = `<script>window.__early = (() => { const d = new Date(Date.UTC(2024, 6, 15, 12)); return [Intl.DateTimeFormat().resolvedOptions().timeZone, Intl.DateTimeFormat().resolvedOptions().locale, d.getTimezoneOffset(), navigator.language, String(d), d.toLocaleString()].join(' | '); })();</script>`;
  const log = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const host = (req.headers.host || '').split(':')[0];
    log.push(host + u.pathname);
    const send = (type, body, headers = {}) => { res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', ...headers }); res.end(body); };
    const other = 'http://' + (host === DIRECT_HOST ? OTHER_DIRECT_HOST : OTHER_HOST) + ':' + server.address().port; // 跨域 iframe 与父页同为 SPOOF / DIRECT
    switch (u.pathname) {
      case '/ab': return send('text/html', `<!doctype html><meta charset="utf-8"><title>ab</title>${early}<script src="/probe.js"></script><body><script>window.__r = (${pageMain})(${JSON.stringify(other)}, ${PERF}).then((r) => (window.__done = r), (e) => (window.__done = { fatal: String(e && e.stack || e) }));</script>`,
        { 'last-modified': 'Mon, 15 Jul 2024 12:34:56 GMT' });
      case '/tt': return send('text/html', `<!doctype html><meta charset="utf-8"><title>tt</title><script src="/probe.js"></script><body><script>(${ttMain})().then((r) => (window.__done = r), (e) => (window.__done = { fatal: String(e) }));</script>`,
        { 'content-security-policy': "require-trusted-types-for 'script'; trusted-types p1" });
      case '/frame': return send('text/html', `<!doctype html><meta charset="utf-8">${early}<script src="/probe.js"></script><script>parent.postMessage(Object.assign(realmProbe(window), { early: window.__early, lastModified: document.lastModified }), '*');</script>`,
        { 'last-modified': 'Mon, 15 Jul 2024 12:34:56 GMT' });
      case '/probe.js': return send('text/javascript', probe);
      case '/sub/w-helper.js': return send('text/javascript', 'self.__helperLoc = [location.pathname, location.search, location.hash].join("|");');
      case '/sub/w-nested.js': return send('text/javascript', 'postMessage(location.pathname);');
      case '/sub/w.js': return send('text/javascript', probe + `
        (async () => {
          const r = realmProbe(self);
          r.loc = {
            href: location.href, origin: location.origin, protocol: location.protocol,
            host: location.host, hostname: location.hostname, port: location.port,
            pathname: location.pathname, search: location.search, hash: location.hash,
            str: String(location), isWL: location instanceof WorkerLocation,
            relUrl: new URL('./w-helper.js', location).href,
          };
          importScripts('./w-helper.js');
          r.relImportScripts = self.__helperLoc;
          r.relReq = [new Request('w-helper.js').url, new Request('../echo').url, new Request('/echo').url, new Request('').url];
          r.relFetch = [(await (await fetch('../echo')).json()).ok, (await (await fetch('/echo')).json()).ok];
          r.relXhr = await new Promise((res) => { const x = new XMLHttpRequest(); x.open('GET', '../echo'); x.onload = () => res(JSON.parse(x.responseText).ok); x.onerror = () => res('err'); x.send(); });
          r.relWsBad = (() => { try { new WebSocket('/ws#h'); return 'ok'; } catch (e) { return e.name + ': ' + e.message; } })();
          r.relEs = await new Promise((res) => { const es = new EventSource('../sse'); es.onopen = () => { const u = es.url; es.close(); res(u); }; es.onerror = () => { es.close(); res('err'); }; });
          r.relNested = await new Promise((res) => { const nw = new Worker('./w-nested.js'); nw.onmessage = (e) => { nw.terminate(); res(e.data); }; nw.onerror = (e) => res('err:' + e.message); });
          postMessage(r);
        })();
      `);
      case '/sub/wm.js': return send('text/javascript', probe + `
        (async () => {
          const r = realmProbe(self);
          r.loc = {
            href: location.href, origin: location.origin, protocol: location.protocol,
            host: location.host, hostname: location.hostname, port: location.port,
            pathname: location.pathname, search: location.search, hash: location.hash,
            str: String(location), isWL: location instanceof WorkerLocation,
            relUrl: new URL('./w-helper.js', location).href,
          };
          r.relReq = [new Request('w-helper.js').url, new Request('../echo').url, new Request('/echo').url, new Request('').url];
          r.relFetch = [(await (await fetch('../echo')).json()).ok, (await (await fetch('/echo')).json()).ok];
          r.relXhr = await new Promise((res) => { const x = new XMLHttpRequest(); x.open('GET', '../echo'); x.onload = () => res(JSON.parse(x.responseText).ok); x.onerror = () => res('err'); x.send(); });
          r.relWsBad = (() => { try { new WebSocket('/ws#h'); return 'ok'; } catch (e) { return e.name + ': ' + e.message; } })();
          r.relEs = await new Promise((res) => { const es = new EventSource('../sse'); es.onopen = () => { const u = es.url; es.close(); res(u); }; es.onerror = () => { es.close(); res('err'); }; });
          r.relNested = await new Promise((res) => { const nw = new Worker('./w-nested.js'); nw.onmessage = (e) => { nw.terminate(); res(e.data); }; nw.onerror = (e) => res('err:' + e.message); });
          postMessage(r);
        })();
        export {};
      `);
      case '/sw.js': return send('text/javascript', probe + 'onconnect = (e) => e.ports[0].postMessage(realmProbe(self));');
      case '/sse': return send('text/event-stream', ': ok\n\n');
      case '/echo': return send('application/json', JSON.stringify({ al: req.headers['accept-language'] || null, ok: true }));
      case '/favicon.ico': res.writeHead(204); return res.end();
      default: res.writeHead(404); return res.end();
    }
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, port: server.address().port, log })));
}

// ---------------------------------------------------------------- Chrome（CDP over WebSocket，Node 内置）
function findChrome() {
  const c = [process.env.CHROME, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  const hit = c.find((p) => p && existsSync(p));
  if (!hit) throw new Error('找不到 Chrome，请用环境变量 CHROME 指定');
  return hit;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runChrome({ tz, lang, withExt, pages }) {
  const dir = mkdtempSync(join(tmpdir(), 'geo-locale-ab-'));
  const localeId = lang.replace('-', '_');
  const args = [
    `--user-data-dir=${dir}`, '--remote-debugging-port=0', '--enable-unsafe-extension-debugging',
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update',
    '--disable-sync', '--disable-default-apps', '--no-proxy-server', '--disable-popup-blocking',
    `--host-resolver-rules=${HOSTS.map((h) => `MAP ${h} 127.0.0.1`).join(', ')}, MAP * ~NOTFOUND`,
    `--lang=${lang}`, `--accept-lang=${lang === 'zh-CN' ? 'zh-CN,zh' : 'en-US,en'}`,
    ...(HEADED ? [] : ['--headless=new']), ...(process.platform === 'linux' ? ['--no-sandbox'] : []), 'about:blank',
  ];
  const chrome = spawn(findChrome(), args, { stdio: 'ignore', env: { ...process.env, TZ: tz, LC_ALL: localeId + '.UTF-8', LANG: localeId + '.UTF-8', LANGUAGE: localeId } });
  try {
    let port;
    for (let i = 0; i < 100 && !port; i++) { await sleep(100); try { port = readFileSync(join(dir, 'DevToolsActivePort'), 'utf8').split('\n')[0]; } catch { /* 还没启动 */ } }
    if (!port) throw new Error('Chrome 没有启动（DevToolsActivePort 不存在）');
    const ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    const ws = new WebSocket(ver.webSocketDebuggerUrl);
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    let id = 0; const pending = new Map(); const events = [];
    const rejectPending = (err) => { for (const { rej } of pending.values()) rej(err); pending.clear(); };
    const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
      if (ws.readyState !== WebSocket.OPEN) return rej(new Error('CDP WebSocket 已关闭'));
      const i = ++id; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params, sessionId }));
    });
    ws.onclose = () => rejectPending(new Error('CDP WebSocket 意外断开'));
    ws.onerror = () => rejectPending(new Error('CDP WebSocket 报错'));
    const isMac = process.platform === 'darwin';
    const setupTarget = (s) => Promise.all([
      send('Runtime.enable', {}, s).catch(() => {}),
      send('Log.enable', {}, s).catch(() => {}),
      ...(isMac ? [send('Emulation.setLocaleOverride', { locale: lang }, s).catch(() => {})] : []),
      send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: isMac, flatten: true }, s).catch(() => {}),
    ]);
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id && pending.has(m.id)) { pending.get(m.id).res(m); pending.delete(m.id); return; }
      if (m.method === 'Target.attachedToTarget') {
        const s = m.params.sessionId;
        setupTarget(s).finally(() => send('Runtime.runIfWaitingForDebugger', {}, s).catch(() => {}));
      }
      events.push(m);
    };
    if (withExt) {
      const r = await send('Extensions.loadUnpacked', { path: ROOT });
      if (!r.result) throw new Error('加载扩展失败：' + JSON.stringify(r.error || r));
      await sleep(1500);
    }
    const out = { browser: ver.Browser, pages: {} };
    for (const [name, url] of pages) {
      const { result: { targetId } } = await send('Target.createTarget', { url: 'about:blank' });
      const { result: { sessionId } } = await send('Target.attachToTarget', { targetId, flatten: true });
      await setupTarget(sessionId);
      const from = events.length;
      await send('Page.navigate', { url }, sessionId);
      let val;
      for (let i = 0; i < 300 && val === undefined; i++) {
        await sleep(100);
        const r = await send('Runtime.evaluate', { expression: 'window.__done && JSON.stringify(window.__done)', returnByValue: true }, sessionId);
        if (r.result && r.result.result && typeof r.result.result.value === 'string') val = JSON.parse(r.result.result.value);
      }
      await sleep(300);
      const consoleMsgs = events.slice(from).map(consoleLine).filter(Boolean);
      out.pages[name] = { result: val || { fatal: 'timeout' }, console: consoleMsgs };
      await send('Target.closeTarget', { targetId });
    }
    ws.onclose = null; ws.onerror = null;
    ws.close();
    return out;
  } finally {
    chrome.kill('SIGKILL');
    await sleep(300);
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// 控制台报错：只保留 error 级别；标记是否归到扩展脚本（chrome-extension://）
function consoleLine(m) {
  let text, frames = [];
  if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') { text = m.params.entry.text; frames = [{ url: m.params.entry.url || '' }, ...((m.params.entry.stackTrace || {}).callFrames || [])]; }
  else if (m.method === 'Runtime.exceptionThrown') { const d = m.params.exceptionDetails; text = (d.exception && d.exception.description || d.text).split('\n')[0]; frames = [{ url: d.url || '' }, ...((d.stackTrace || {}).callFrames || [])]; }
  else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') { text = m.params.args.map((a) => a.value ?? a.description).join(' '); frames = (m.params.stackTrace || {}).callFrames || []; }
  else return null;
  if (/favicon/.test(text)) return null;
  const ext = frames.some((f) => /^chrome-extension:/.test(f.url || ''));
  return (ext ? '[EXT] ' : '') + text.replace(/:\d{4,5}\//g, ':PORT/').slice(0, 300);
}

// ---------------------------------------------------------------- 比较
function flatten(obj, prefix, out = {}) {
  for (const [k, v] of Object.entries(obj || {})) {
    const key = prefix + '/' + k;
    if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, key, out); else out[key] = typeof v === 'string' ? v : JSON.stringify(v);
  }
  return out;
}
function compare(label, base, test, report, chromeMajor) {
  const { perf: _p1, ...ra } = base.result || {}, { perf: _p2, ...rb } = test.result || {}; // 计时不参与比较
  const a = flatten(ra, label), b = flatten(rb, label);
  // 控制台报错按条目集合比较（去掉端口号等）
  const ca = new Set(base.console), cb = new Set(test.console);
  for (const line of cb) if (!ca.has(line)) b[label + '/console/' + line.slice(0, 120)] = 'extra error';
  for (const line of ca) if (!cb.has(line)) b[label + '/console/' + line.slice(0, 120)] = 'missing error';
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (key.includes('/console/') ? false : a[key] === b[key]) { report.same++; continue; }
    const known = KNOWN.find(([re, , , cond]) => (!cond || cond(chromeMajor)) && re.test(key));
    (known ? report.known : report.fail).push({ key, native: a[key], ext: b[key], kind: known && known[1], why: known && known[2] });
  }
}

async function main() {
  if (!existsSync(join(ROOT, 'src/user-rules.js')) || !existsSync(join(ROOT, 'rules/accept-language.json'))) {
    console.error('先运行 node scripts/gen-rules.mjs（扩展需要 src/user-rules.js 和 rules/accept-language.json）');
    process.exit(2);
  }
  const { server, port, log } = await startServer();
  const url = (host, path) => `http://${host}:${port}${path}`;
  const spoofPages = [['spoof', url(SPOOF_HOST, '/ab')], ['spoof-tt', url(SPOOF_HOST, '/tt')]];
  const directPages = [['direct', url(DIRECT_HOST, '/ab')]];
  try {
    console.log('原生基准：TZ=America/New_York en-US / TZ=Asia/Shanghai zh-CN');
    const nativeNY = await runChrome({ tz: 'America/New_York', lang: 'en-US', withExt: false, pages: spoofPages });
    const ENVS = [['Asia/Shanghai', 'zh-CN'], ['Europe/London', 'en-US']]; // 装扩展时的系统环境：常见的上海 + 中文，以及伦敦 + 英文（让 DIRECT 的语言补丁真正起作用）
    const nativeDirect = {}; // DIRECT 不改时区，基准是同一系统时区下的原生 zh-CN
    for (const [tz] of ENVS) nativeDirect[tz] = await runChrome({ tz, lang: 'zh-CN', withExt: false, pages: directPages });
    console.log(nativeNY.browser);
    const chromeMajor = Number((nativeNY.browser.match(/Chrome\/(\d+)/) || [])[1]) || 0;
    if (VERBOSE) console.log(JSON.stringify(nativeNY.pages.spoof).slice(0, 1500));
    // 基准本身要对：Chrome 必须真的跑在目标时区和语言里，且 Worker 基准探针全部成功（避免两侧同时报错误判为一致）
    const sanity = (r, tz, lang) => {
      const page = r.pages[Object.keys(r.pages)[0]].result || {};
      const top = page.top || {};
      const res = String(top['v.resolved']), nav = String(top['v.navigator']);
      if (!res.includes(`"timeZone":"${tz}"`) || !res.includes(`"locale":"${lang}"`) || !nav.startsWith(`["${lang}"`)) {
        console.error(`原生基准没有跑在目标时区 / 语言里（期望 ${tz} / ${lang}，TZ 或 --lang 未生效）：`, top['v.resolved'], top['v.navigator']);
        process.exit(2);
      }
      for (const [k, p] of [['workers/url-classic', '/sub/w.js'], ['workers/url-module', '/sub/wm.js']]) {
        const w = page[k] || {};
        const ok = w.loc && w.loc.pathname === p && w.loc.search === '?backend=unary&session=s1' && w.loc.hash === '#frag'
          && w.loc.isWL === true && Array.isArray(w.relFetch) && w.relFetch[0] === true && w.relFetch[1] === true
          && w.relXhr === true && typeof w.relEs === 'string' && w.relEs.endsWith('/sse') && w.relNested === '/sub/w-nested.js'
          && (k !== 'workers/url-classic' || w.relImportScripts === '/sub/w.js|?backend=unary&session=s1|#frag');
        if (!ok) {
          console.error(`原生基准 ${k} 相对 URL / WorkerLocation 探针异常：`, JSON.stringify({ loc: w.loc, relImportScripts: w.relImportScripts, relFetch: w.relFetch, relXhr: w.relXhr, relEs: w.relEs, relNested: w.relNested }));
          process.exit(2);
        }
      }
    };
    sanity(nativeNY, 'America/New_York', 'en-US');
    for (const [tz] of ENVS) sanity(nativeDirect[tz], tz, 'zh-CN');
    const report = { same: 0, known: [], fail: [] };
    for (const [tz, lang] of ENVS) {
      const ext = await runChrome({ tz, lang, withExt: true, pages: [...spoofPages, ...directPages] });
      const tag = `[ext ${tz} ${lang}] `;
      for (const name of Object.keys(nativeNY.pages)) compare(tag + name, nativeNY.pages[name], ext.pages[name], report, chromeMajor);
      compare(tag + 'direct', nativeDirect[tz].pages.direct, ext.pages.direct, report, chromeMajor);
      if (PERF) {
        console.log(`\n性能（${tz} ${lang}，ms）：\n  原生(纽约)`, JSON.stringify(nativeNY.pages.spoof.result.perf), '\n  扩展      ', JSON.stringify(ext.pages.spoof.result.perf));
      }
    }
    const external = log.filter((l) => !HOSTS.includes(l.split('/')[0]));
    if (external.length) report.fail.push({ key: 'server/unexpected-host', native: '', ext: external.join(', ') });
    // KNOWN 去掉环境前缀后合并显示
    const strip = (k) => k.replace(/^\[ext [^\]]+\] /, '');
    const grouped = new Map();
    for (const k of report.known) { const key = `[${k.kind}] ${k.why}`; if (!grouped.has(key)) grouped.set(key, new Set()); grouped.get(key).add(strip(k.key)); }
    console.log(`\n一致 ${report.same} 项；已知限制 / 待修 ${report.known.length} 项；意外差异 ${report.fail.length} 项`);
    for (const [why, ks] of [...grouped].sort()) console.log(`  ${why}：${[...ks].slice(0, VERBOSE ? 9999 : 4).join('，')}${ks.size > 4 && !VERBOSE ? ` 等 ${ks.size} 项` : ''}`);
    // 意外差异：同一检查项在不同环境 / realm 里重复出现时合并成一条，列出出现位置
    const realmRe = /^\[ext ([^\]]+)\] ([^/]+)\/((?:top|ins|console|frames\/[^/]+|workers\/[^/]+)\/)?/;
    const fails = new Map();
    for (const f of report.fail) {
      const m = f.key.match(realmRe);
      const item = m ? f.key.slice(m[0].length) : f.key;
      const where = m ? `${m[2]}/${(m[3] || '').replace(/\/$/, '')}` : '';
      const id = (m ? m[1] + ' | ' : '') + item + ' | ' + f.native + ' | ' + f.ext; // 环境、检查项、两边的值都相同才合并
      const g = fails.get(id) || { env: m ? m[1] : '', item, where: [], native: f.native, ext: f.ext };
      g.where.push(where); fails.set(id, g);
    }
    for (const g of fails.values()) console.log(`  [差异] ${g.env ? '[' + g.env + '] ' : ''}${g.item}  @ ${g.where.join(', ')}\n      原生: ${g.native}\n      扩展: ${g.ext}`);
    process.exitCode = report.fail.length ? 1 : 0;
  } finally {
    server.close();
  }
}

await main();

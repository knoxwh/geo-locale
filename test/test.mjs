// 用法：node test/test.mjs
// 1. 在 vm 里加载域名表、用户规则模板 src/user-rules.example.js 和主脚本（不打补丁），检查若干主机名的判定和命中规则；
// 2. 检查域名表和用户规则的全局变量被主脚本取走后删掉；
// 3. 在独立的 vm 环境里检查语言补丁、DIRECT / SPOOF 整体安装后的语言与时区，以及时区补丁的输出；
// 4. 对比 GEOSITE 查询和朴素实现；
// 5. 检查 rules/accept-language.json（如已生成）与 src/user-rules.js + 内置规则 + 国内域名表生成的一致。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { buildRuleset, collectRuleGroups } from '../scripts/gen-rules.mjs';

// 固定在 en-US locale 下跑：避免中文系统下 tzGolden 期望值失败，也确保 DIRECT 语言补丁测试确实把 en-US 改成了 zh-CN
if (Intl.DateTimeFormat().resolvedOptions().locale !== 'en-US' && !process.env.__GEO_LOCALE_REEXEC__) {
  const r = spawnSync(process.execPath, process.argv.slice(1), {
    stdio: 'inherit',
    env: { ...process.env, LC_ALL: 'en_US.UTF-8', __GEO_LOCALE_REEXEC__: '1' },
  });
  process.exit(r.status ?? 1);
}

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (f) => readFileSync(root + f, 'utf8');

const ctx = vm.createContext({ console, __GEO_LOCALE_TEST__: { noInstall: true }, location: { hostname: 'x' }, Intl, BigInt });
vm.runInContext(read('src/cn-domains.js'), ctx);
const cnTable = JSON.parse(JSON.stringify(ctx.CN_DOMAINS)); // 主脚本会把全局的表删掉，先留一份给 GEOSITE 对比用
vm.runInContext(read('src/user-rules.example.js'), ctx);
vm.runInContext(read('src/geo-locale.js'), ctx);
const T = ctx.__GEO_LOCALE_TEST__;

const cases = [
  ['platform.caiyunapp.com', 'DIRECT', 'GEOSITE,cn,DIRECT'],
  ['www.baidu.com', 'DIRECT', 'DOMAIN-SUFFIX,baidu.com,DIRECT'],
  ['git.corp-example.com', 'DIRECT', 'DOMAIN-SUFFIX,corp-example.com,DIRECT'],
  ['claude.ai', 'SPOOF', 'MATCH,SPOOF'],
  ['www.google.com', 'SPOOF', 'MATCH,SPOOF'],
  ['github.com', 'SPOOF', 'MATCH,SPOOF'],
  ['wiki', 'DIRECT', 'DOMAIN-REGEX,^[^.]+$,DIRECT'],
  ['10.1.2.3', 'DIRECT', 'IP-CIDR,10.0.0.0/8,DIRECT'],
  ['8.8.8.8', 'SPOOF', 'MATCH,SPOOF'],
];
for (const [h, mode, rule] of cases) {
  const p = T.resolvePolicy(h, T.COMPILED_RULES);
  console.log(h.padEnd(26), JSON.stringify(p));
  assert.equal(p.mode, mode, h);
  assert.equal(p.rule, rule, h);
  if (mode === 'SPOOF') assert.equal(p.tz, 'America/New_York', h);
}
console.log('rules', T.COMPILED_RULES.length, T.COMPILED_RULES.filter(r => r.type === 'GEOSITE').length);
assert.equal(T.COMPILED_RULES.filter(r => r.type === 'GEOSITE').length, 1);

assert.equal(typeof ctx.CN_DOMAINS, 'undefined', 'CN_DOMAINS 应已从全局删除');
assert.equal(typeof ctx.GEO_LOCALE_USER_RULES, 'undefined', 'GEO_LOCALE_USER_RULES 应已从全局删除');

// 规则边界：末尾点与不支持的 GEOSITE 值
assert.equal(T.parseRule('DOMAIN,example.com.,DIRECT').test('example.com', null), true);
assert.equal(T.parseRule('DOMAIN-SUFFIX,.example.com.,DIRECT').test('a.example.com', null), true);
assert.throws(() => T.parseRule('GEOSITE,us,SPOOF'), /GEOSITE 仅支持 cn/);

// 状态文案：DIRECT / SPOOF 补丁失败都走 ⚠️，无主机名不算失败
assert.equal(T.buildStatusLabel({ mode: 'SPOOF', tz: 'America/New_York', host: 'a.com', rule: 'MATCH,SPOOF' }, true).startsWith('🇺🇸'), true);
assert.equal(T.buildStatusLabel({ mode: 'SPOOF', tz: 'America/New_York', host: 'a.com', rule: 'MATCH,SPOOF' }, false).startsWith('⚠️'), true);
assert.equal(T.buildStatusLabel({ mode: 'DIRECT', host: 'baidu.com', rule: 'DOMAIN-SUFFIX,baidu.com,DIRECT' }, true).startsWith('🇨🇳'), true);
assert.equal(T.buildStatusLabel({ mode: 'DIRECT', host: 'baidu.com', rule: 'DOMAIN-SUFFIX,baidu.com,DIRECT' }, false).startsWith('⚠️'), true);
assert.equal(T.buildStatusLabel({ mode: 'DIRECT', host: '', rule: '无主机名' }, false).startsWith('🇨🇳'), true);

// 语言补丁：vm 环境有自己的内置对象，补丁不会影响本进程
function realm(tz, langs) {
  const c = vm.createContext({ console, __GEO_LOCALE_TEST__: { noInstall: true }, location: { hostname: 'x' } });
  vm.runInContext(`globalThis.Navigator = class Navigator {
      get language() { if (!(this instanceof Navigator)) throw new TypeError('Illegal invocation'); return 'en-US'; }
      get languages() { if (!(this instanceof Navigator)) throw new TypeError('Illegal invocation'); return ['en-US', 'en']; }
    };
    var navigator = new Navigator();`, c);
  vm.runInContext(read('src/geo-locale.js'), c);
  vm.runInContext(`__GEO_LOCALE_TEST__.patchRealm(globalThis, ${JSON.stringify(tz)}, undefined, ${JSON.stringify(langs)})`, c);
  return (expr) => vm.runInContext(expr, c);
}
const zh = realm(null, ['zh-CN', 'zh']);
assert.equal(zh('navigator.language'), 'zh-CN');
assert.equal(zh('navigator.languages.join()'), 'zh-CN,zh');
assert.equal(zh('Object.isFrozen(navigator.languages) && navigator.languages === navigator.languages'), true);
assert.equal(zh('try { Navigator.prototype.language; "no error" } catch (e) { e instanceof TypeError }'), true);
assert.equal(zh('try { Navigator.prototype.languages; "no error" } catch (e) { e instanceof TypeError }'), true);
assert.equal(zh('new Intl.DateTimeFormat().resolvedOptions().locale'), 'zh-CN');
assert.equal(zh('new Intl.NumberFormat([]).resolvedOptions().locale'), 'zh-CN');
assert.equal(zh('Intl.NumberFormat().resolvedOptions().locale'), 'zh-CN'); // 不带 new 也行
assert.equal(zh('new Intl.Collator().resolvedOptions().locale'), 'zh-CN');
assert.equal(zh('new Intl.NumberFormat("en-US").resolvedOptions().locale'), 'en-US'); // 显式传了的不动
assert.equal(zh('new Date(0).toLocaleDateString("en-US", { timeZone: "UTC" })'), '1/1/1970');
assert.equal(zh('new Date(0).toLocaleDateString(undefined, { timeZone: "UTC" })'), '1970/1/1');
assert.equal(zh('new Date(0).toLocaleDateString([], { timeZone: "UTC" })'), '1970/1/1');
assert.equal(zh('(1234.5).toLocaleString()'), new Intl.NumberFormat('zh-CN').format(1234.5));
assert.equal(zh('Intl.DateTimeFormat().resolvedOptions().timeZone'), Intl.DateTimeFormat().resolvedOptions().timeZone); // 时区不动
assert.equal(zh('Function.prototype.toString.call(Intl.NumberFormat)'), 'function NumberFormat() { [native code] }');
assert.equal(zh('String(Object.getOwnPropertyDescriptor(Navigator.prototype, "language").get)'), 'function get language() { [native code] }');
assert.equal(zh('Intl.DisplayNames.length'), 2);
assert.equal(zh('"a".localeCompare.length'), 1);
assert.equal(zh('try { Intl.PluralRules(); "no error" } catch (e) { e instanceof TypeError }'), true);
const us = realm('America/New_York', null);
assert.equal(us('navigator.language'), 'en-US'); // 只传时区时语言不动
assert.equal(us('Intl.DateTimeFormat().resolvedOptions().timeZone'), 'America/New_York');
console.log('语言补丁检查通过');

// 整体安装（不带 noInstall）：用「系统是中文」的 navigator 模拟，SPOOF 要同时得到美国时区和 en-US，DIRECT 只改语言
function installed(hostname) {
  const c = vm.createContext({ console, __GEO_LOCALE_TEST__: {}, location: { hostname }, Intl, BigInt });
  vm.runInContext(`globalThis.Navigator = class Navigator {
      get language() { return 'zh-CN'; }
      get languages() { return ['zh-CN', 'zh']; }
    };
    var navigator = new Navigator();`, c);
  vm.runInContext(read('src/cn-domains.js'), c);
  vm.runInContext(read('src/geo-locale.js'), c);
  return (expr) => vm.runInContext(expr, c);
}
{
  const spoof = installed('github.com');
  assert.equal(spoof('navigator.language'), 'en-US');
  assert.equal(spoof('navigator.languages.join()'), 'en-US,en');
  assert.equal(spoof('Intl.DateTimeFormat().resolvedOptions().timeZone'), 'America/New_York');
  assert.equal(spoof('new Intl.NumberFormat().resolvedOptions().locale'), 'en-US');
  assert.equal(spoof('new Date(1.7e12).toLocaleString()'), '11/14/2023, 5:13:20 PM');
  assert.equal(spoof('(1234567.5).toLocaleString()'), '1,234,567.5');
  assert.equal(spoof('new Date(1.7e12).toLocaleString("de-DE")'), '14.11.2023, 17:13:20'); // 显式传了的不动，但仍是纽约时间
  assert.equal(spoof('Intl.DateTimeFormat.supportedLocalesOf(["en-US", "zh-CN"]).join()'), 'en-US,zh-CN');
  assert.equal(spoof('Function.prototype.toString.call(Date.prototype.toLocaleString)'), 'function toLocaleString() { [native code] }');
  const direct = installed('www.baidu.com');
  assert.equal(direct('navigator.language'), 'zh-CN');
  assert.equal(direct('navigator.languages.join()'), 'zh-CN,zh');
  assert.equal(direct('new Intl.NumberFormat().resolvedOptions().locale'), 'zh-CN');
  assert.equal(direct('Intl.DateTimeFormat().resolvedOptions().timeZone'), Intl.DateTimeFormat().resolvedOptions().timeZone);
  // 用真实 zh-CN 宿主子进程再验一次 SPOOF：避免主测试进程本身是 en-US 导致 Intl / toLocale* 假通过
  const zhCheck = spawnSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm');
    assert.equal(new Intl.NumberFormat().resolvedOptions().locale, 'zh-CN');
    const c = vm.createContext({ console, __GEO_LOCALE_TEST__: {}, location: { hostname: 'github.com' }, Intl, BigInt });
    vm.runInContext('globalThis.Navigator = class Navigator { get language() { return "zh-CN"; } get languages() { return ["zh-CN", "zh"]; } }; var navigator = new Navigator();', c);
    vm.runInContext(fs.readFileSync(${JSON.stringify(root + 'src/cn-domains.js')}, 'utf8'), c);
    vm.runInContext(fs.readFileSync(${JSON.stringify(root + 'src/geo-locale.js')}, 'utf8'), c);
    const run = (e) => vm.runInContext(e, c);
    assert.equal(run('new Intl.NumberFormat().resolvedOptions().locale'), 'en-US');
    assert.equal(run('new Intl.NumberFormat([]).resolvedOptions().locale'), 'en-US');
    assert.equal(run('new Date(1.7e12).toLocaleString()'), '11/14/2023, 5:13:20 PM');
    assert.equal(run('new Date(1.7e12).toLocaleString([])'), '11/14/2023, 5:13:20 PM');
    assert.equal(run('(1234567.5).toLocaleString()'), '1,234,567.5');
    assert.equal(run('new Date(1.7e12).toString()'), 'Tue Nov 14 2023 17:13:20 GMT-0500 (Eastern Standard Time)');
  `], { env: { ...process.env, LC_ALL: 'zh_CN.UTF-8' }, encoding: 'utf8' });
  assert.equal(zhCheck.status, 0, zhCheck.stderr);
  console.log('SPOOF / DIRECT 整体安装检查通过');
}

// 时区补丁：期望值是补丁在 Chrome 里与原生逐字核对过的输出（见 src/geo-locale.js 末尾「已知限制」4），改 Date 相关代码后用它防回归
const tzGolden = {
  'America/New_York': [
    ["new Date(2024,6,1,12).toString()", "Mon Jul 01 2024 12:00:00 GMT-0400 (Eastern Daylight Time)"],
    ["new Date(0).toString()", "Wed Dec 31 1969 19:00:00 GMT-0500 (Eastern Standard Time)"],
    ["new Date(1.7e12).getTimezoneOffset()", "300"],
    ["new Date(-1e12).toString()", "Sun Apr 24 1938 18:13:20 GMT-0400 (Eastern Daylight Time)"],
    ["new Date(2024,2,10,2,30).toString()", "Sun Mar 10 2024 03:30:00 GMT-0400 (Eastern Daylight Time)"],
    ["new Date(2024,10,3,1,30).toISOString()", "2024-11-03T05:30:00.000Z"],
    ["new Date(\"2024-03-01T10:00:00\").toISOString()", "2024-03-01T15:00:00.000Z"],
    ["new Date(\"2024-03-01\").toISOString()", "2024-03-01T00:00:00.000Z"],
    ["new Date(\"  2024-03-01  \").toISOString()", "2024-03-01T05:00:00.000Z"],
    ["new Date(2024,2,10,1,59,59).toISOString()", "2024-03-10T06:59:59.000Z"],
    ["new Date(2024,2,10,3,0,0).toISOString()", "2024-03-10T07:00:00.000Z"],
    ["new Date(2024,10,3,1,30).getTimezoneOffset()", "240"],
    ["new Date(2024,10,3,2,0).getTimezoneOffset()", "300"],
    ["new Date(8.64e15).toString()", "Fri Sep 12 275760 20:00:00 GMT-0400 (Eastern Daylight Time)"],
    ["new Date(-8.64e15).toString()", "Mon Apr 19 -271821 19:03:58 GMT-0456 (Eastern Daylight Time)"],
    ["new Date(new Date(1.7e12)).getTime()", "1700000000000"],
    ["new Date({valueOf(){return 1.7e12}}).getTime()", "1700000000000"],
    ["new Date(\"1.7e12\").getTime()", "NaN"],
    ["new Date(NaN).getHours()", "NaN"],
    ["new Date(1.7e12).toLocaleString(\"en-US\")", "11/14/2023, 5:13:20 PM"],
    ["(()=>{const d=new Date(2024,0,31);d.setMonth(1);return d.toISOString()})()", "2024-03-02T05:00:00.000Z"],
  ],
  'Australia/Lord_Howe': [
    ["new Date(2024,6,1,12).toString()", "Mon Jul 01 2024 12:00:00 GMT+1030 (Lord Howe Standard Time)"],
    ["new Date(0).toString()", "Thu Jan 01 1970 10:00:00 GMT+1000 (Lord Howe Standard Time)"],
  ],
};
for (const [tz, rows] of Object.entries(tzGolden)) {
  const r = realm(tz, null);
  for (const [expr, want] of rows) assert.equal(String(r(expr)), want, tz + ' ' + expr);
}
console.log('时区补丁检查通过');

// GEOSITE 查询：和「整表读进 Set、逐级去掉最左标签」的朴素实现逐个对比
{
  const set = new Set();
  for (const list of Object.values(cnTable)) for (const d of list.split(' ')) if (d) set.add(d);
  const naive = (host) => {
    const labels = host.split('.');
    for (let i = 0; i < labels.length; i++) if (set.has(labels.slice(i).join('.'))) return true;
    return false;
  };
  const all = [...set];
  const hosts = ['', 'cn', 'com', '.com', 'a..b', 'x.', 'www.google.com', 'a.b.c.d.example.co.uk'];
  for (let i = 0; i < all.length; i += 37) hosts.push(all[i], 'sub.' + all[i], 'x-' + all[i], all[i] + '.invalid-tail');
  const geo = T.COMPILED_RULES.find(r => r.type === 'GEOSITE');
  for (const h of hosts) assert.equal(geo.test(h, null), naive(h), 'GEOSITE ' + h);
  assert.equal(geo.test('baidu.com', { v: 4, n: 0n }), false, 'IP 主机名不查域名表');
  console.log('GEOSITE 查询与朴素实现一致（' + hosts.length + ' 个主机名）');
}

// hookFrames：补 about:blank iframe，跳过已有 hostname 的同源 iframe（避免和 all_frames 双重补丁）
{
  const makeWin = (hostname) => {
    const c = vm.createContext({ console, location: { hostname } });
    return vm.runInContext('globalThis', c);
  };
  const topCtx = vm.createContext({ console, __GEO_LOCALE_TEST__: { noInstall: true }, location: { hostname: 'example.com' } });
  vm.runInContext(read('src/geo-locale.js'), topCtx);
  const topWin = vm.runInContext('globalThis', topCtx);
  const blankWin = makeWin('');
  const subWin = makeWin('example.com');
  let curWin = blankWin;
  topWin.HTMLIFrameElement = class HTMLIFrameElement { get contentWindow() { return curWin; } };
  const shared = { sources: new WeakMap(), realms: new WeakSet(), hooked: new WeakSet() };
  topCtx.__GEO_LOCALE_TEST__.hookFrames(topWin, 'America/New_York', shared, null);
  const iframe = new topWin.HTMLIFrameElement();
  const origBlankDate = blankWin.Date;
  const origSubDate = subWin.Date;
  assert.equal(iframe.contentWindow, blankWin);
  assert.notEqual(blankWin.Date, origBlankDate, 'about:blank iframe 应被补丁');
  curWin = subWin;
  assert.equal(iframe.contentWindow, subWin);
  assert.equal(subWin.Date, origSubDate, '已有 hostname 的 iframe 不应被父页二次补丁');
  console.log('hookFrames 检查通过');
}

// 状态应答：单次应答即摘除监听，不可被页面脚本事后探测
{
  const listeners = new Map();
  const dispatched = [];
  const doc = {
    addEventListener(type, fn, opts) { (listeners.get(type) || listeners.set(type, []).get(type)).push({ fn, once: !!(opts && opts.once) }); },
    dispatchEvent(ev) {
      dispatched.push(ev);
      const list = (listeners.get(ev.type) || []).slice();
      for (const item of list) {
        if (item.once) listeners.set(ev.type, (listeners.get(ev.type) || []).filter(x => x !== item));
        item.fn(ev);
      }
      return !ev.defaultPrevented;
    },
  };
  const c = vm.createContext({
    console, __GEO_LOCALE_TEST__: { noInstall: true }, location: { hostname: 'example.com' },
    document: doc,
    CustomEvent: class CustomEvent {
      constructor(type, init = {}) { this.type = type; this.detail = init.detail; this.cancelable = !!init.cancelable; this.defaultPrevented = false; }
      preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
    },
  });
  vm.runInContext('globalThis.window = globalThis; globalThis.top = globalThis;', c);
  vm.runInContext(read('src/geo-locale.js'), c);
  c.__GEO_LOCALE_TEST__.installStatusResponder('🇺🇸 ok');
  assert.equal(dispatched.length, 1); // 主动发一次
  doc.dispatchEvent(new c.CustomEvent('v8m2qk7r.q'));
  assert.equal(dispatched.length, 3); // req + res
  doc.dispatchEvent(new c.CustomEvent('v8m2qk7r.q'));
  assert.equal(dispatched.length, 4); // 只有 req，不再有 res
  console.log('状态单次应答检查通过');
}

// gen-rules：按规则顺序分段生成 DNR 规则；精确 DOMAIN 的 SPOOF 不连带排除子域；无掩码单 IPv4 与 en-US 兜底
{
  const ZH = 'zh-CN,zh;q=0.9';
  const EN = 'en-US,en;q=0.9';
  const hostIn = (host, list = []) => list.some(d => host === d || host.endsWith('.' + d));
  // 模拟 Chrome DNR 按 priority 降序匹配：高优先级 set 生效后，低优先级 set 不再覆写
  const dnrAcceptLanguage = (rules, url) => {
    const host = new URL(url).hostname.replace(/\.+$/, '');
    for (const { action, condition: c } of [...rules].sort((a, b) => b.priority - a.priority)) {
      if (c.requestDomains && !hostIn(host, c.requestDomains)) continue;
      if (c.excludedRequestDomains && hostIn(host, c.excludedRequestDomains)) continue;
      if (c.regexFilter && !new RegExp(c.regexFilter, c.isUrlFilterCaseSensitive ? '' : 'i').test(url)) continue;
      return action.requestHeaders[0].value;
    }
    return null;
  };

  // 1. 前置 SPOOF 排除内置规则/GEOSITE 后落到 en-US 兜底；精确 DOMAIN 的 SPOOF 不误伤子域；单 IP 支持
  const rs1 = buildRuleset(collectRuleGroups(null, [
    'DOMAIN-SUFFIX,zhihu.com,SPOOF',
    'DOMAIN-SUFFIX,foo.cn,SPOOF',
    'DOMAIN,baidu.com,SPOOF',
    'DOMAIN-SUFFIX,claude.ai,SPOOF',
    'IP-CIDR,2.0.0.1,DIRECT',
  ]));
  assert.equal(dnrAcceptLanguage(rs1, 'https://zhihu.com/'), EN);
  assert.equal(dnrAcceptLanguage(rs1, 'https://www.zhihu.com/'), EN);
  assert.equal(dnrAcceptLanguage(rs1, 'https://foo.cn/'), EN);
  assert.equal(dnrAcceptLanguage(rs1, 'https://x.foo.cn/'), EN);
  assert.equal(dnrAcceptLanguage(rs1, 'https://gov.cn/'), ZH);
  assert.equal(dnrAcceptLanguage(rs1, 'https://www.baidu.com/'), ZH, '精确 DOMAIN 的 SPOOF 不应排除子域');
  assert.equal(dnrAcceptLanguage(rs1, 'http://2.0.0.1/'), ZH);
  assert.equal(dnrAcceptLanguage(rs1, 'http://10.1.2.3/'), null);
  assert.equal(dnrAcceptLanguage(rs1, 'http://wiki/'), null);
  assert.equal(rs1.some(r => (r.condition.excludedRequestDomains || []).includes('claude.ai')), false);

  // 2. 顺序：先 DIRECT 子域、后 SPOOF 父域 → 子域保留 zh-CN，父域其余子域落到 en-US 兜底
  const rs2 = buildRuleset(collectRuleGroups(null, [
    'DOMAIN-SUFFIX,a.foo.cn,DIRECT',
    'DOMAIN-SUFFIX,foo.cn,SPOOF',
  ]));
  assert.equal(rs2.length, 3); // 两段 zh-CN + 一条 en-US 兜底
  assert.equal(rs2[0].priority > rs2[1].priority, true);
  assert.equal(dnrAcceptLanguage(rs2, 'https://a.foo.cn/'), ZH);
  assert.equal(dnrAcceptLanguage(rs2, 'https://x.a.foo.cn/'), ZH);
  assert.equal(dnrAcceptLanguage(rs2, 'https://b.foo.cn/'), EN);
  assert.equal(dnrAcceptLanguage(rs2, 'https://foo.cn/'), EN);
  assert.equal(dnrAcceptLanguage(rs2, 'https://gov.cn/'), ZH);

  // 3. 顺序：先 DIRECT 父域、后 SPOOF 子域（死规则）→ 子域仍 zh-CN
  const rs3 = buildRuleset(collectRuleGroups(null, [
    'DOMAIN-SUFFIX,foo.cn,DIRECT',
    'DOMAIN-SUFFIX,a.foo.cn,SPOOF',
  ]));
  assert.equal(dnrAcceptLanguage(rs3, 'https://a.foo.cn/'), ZH);

  // 4. 顺序：先 SPOOF 父域、后 DIRECT 子域（死规则）→ 子域落到 en-US 兜底
  const rs4 = buildRuleset(collectRuleGroups(null, [
    'DOMAIN-SUFFIX,foo.cn,SPOOF',
    'DOMAIN-SUFFIX,a.foo.cn,DIRECT',
  ]));
  assert.equal(dnrAcceptLanguage(rs4, 'https://a.foo.cn/'), EN);
  assert.equal('excludedRequestDomains' in buildRuleset([{ requestDomains: ['a.com'] }])[0].condition, false);

  // 5. en-US 兜底：优先级最低、id 不重复；只匹配带点且最后一段是字母的主机，IP 与单标签主机不匹配
  for (const rs of [rs1, rs2, buildRuleset([])]) {
    const en = rs[rs.length - 1];
    assert.equal(en.priority, 1);
    assert.equal(en.action.requestHeaders[0].value, EN);
    assert.equal(rs.slice(0, -1).every(r => r.priority > 1 && r.action.requestHeaders[0].value === ZH), true);
    assert.equal(new Set(rs.map(r => r.id)).size, rs.length);
  }
  const enCond = rs2[2].condition;
  const enRe = new RegExp(enCond.regexFilter, enCond.isUrlFilterCaseSensitive ? '' : 'i');
  for (const u of ['http://www.example.net:8090/', 'https://github.com', 'https://EXAMPLE.COM/', 'https://a.b.c/x?y=1', 'https://u:p@foo.com/',
    'https://foo.com.:443/', 'wss://foo.io/s', 'http://xn--fiqs8s.xn--fiqs8s/', 'https://foo.com#h', 'http://wiki.local/']) {
    assert.equal(enRe.test(u), true, u);
  }
  for (const u of ['http://10.1.2.3/', 'http://192.168.0.1:8080/x', 'http://[::1]/', 'http://[fe80::1]:3000/', 'http://wiki/a.b',
    'http://wiki./', 'http://wiki:8080/a.b', 'http://localhost:3000/', 'http://u@10.0.0.1/x.com', 'http://1.2.3.4./']) {
    assert.equal(enRe.test(u), false, u);
  }
  console.log('gen-rules 顺序分段与覆盖检查通过');
}

// background.js：documentLifecycle 过滤、仅忽略标签页已关闭错误
{
  const flush = () => new Promise(r => setImmediate(r));
  let listener;
  const warns = [];
  let iconCalls = 0;
  let nextErr = null;
  const bgCtx = vm.createContext({
    console: { warn: (...a) => warns.push(a) },
    chrome: {
      runtime: { onMessage: { addListener: (fn) => { listener = fn; } } },
      action: {
        setIcon: () => { iconCalls++; return nextErr ? Promise.reject(nextErr) : Promise.resolve(); },
        setTitle: () => Promise.resolve(),
      },
    },
  });
  vm.runInContext(read('src/background.js'), bgCtx);
  listener('🇺🇸 pre', { tab: { id: 1 }, frameId: 0, documentLifecycle: 'prerender' });
  await flush();
  assert.equal(iconCalls, 0, 'prerender 消息不应改写图标');
  nextErr = new Error('No tab with id: 42.');
  listener('🇺🇸 ok', { tab: { id: 42 }, frameId: 0, documentLifecycle: 'active' });
  await flush();
  assert.equal(warns.length, 0, '已关闭标签页错误不应告警');
  nextErr = new Error('Failed to load icon');
  listener('🇺🇸 ok', { tab: { id: 43 }, frameId: 0 });
  await flush();
  assert.equal(warns.length, 1, '其他 setIcon 错误应打印 warn');
  console.log('background.js 生命周期与错误过滤检查通过');
}

// status.js：预渲染延迟上报、仅 bfcache(persisted) 重报、上下文失效后摘除监听
{
  const mkTarget = () => {
    const map = new Map();
    return {
      _map: map,
      addEventListener(t, fn) { (map.get(t) || map.set(t, new Set()).get(t)).add(fn); },
      removeEventListener(t, fn) { map.get(t)?.delete(fn); },
      dispatchEvent(ev) { for (const fn of [...(map.get(ev.type) || [])]) fn(ev); return true; },
    };
  };
  const win = mkTarget();
  const doc = Object.assign(mkTarget(), { prerendering: true });
  const sent = [];
  const runtime = { id: 'ext-id', sendMessage: (m) => { sent.push(m); return Promise.resolve(); } };
  const sCtx = vm.createContext({
    window: win, document: doc, chrome: { runtime },
    CustomEvent: class CustomEvent {
      constructor(type, init = {}) { this.type = type; this.detail = init.detail; }
      preventDefault() {}
    },
    setInterval, clearInterval,
  });
  doc.addEventListener('v8m2qk7r.q', () => doc.dispatchEvent(new sCtx.CustomEvent('v8m2qk7r.r', { detail: '🇺🇸 ok' })));
  vm.runInContext(read('src/status.js'), sCtx);
  assert.equal(sent.length, 0, 'prerendering 期间不应上报');
  doc.prerendering = false;
  doc.dispatchEvent({ type: 'prerenderingchange' });
  assert.deepEqual(sent, ['🇺🇸 ok']);
  win.dispatchEvent({ type: 'pageshow', persisted: false });
  assert.equal(sent.length, 1, '普通 pageshow 不应重复上报');
  win.dispatchEvent({ type: 'pageshow', persisted: true });
  assert.equal(sent.length, 2, 'bfcache 恢复应重报');
  runtime.id = undefined;
  win.dispatchEvent({ type: 'pageshow', persisted: true });
  assert.equal(sent.length, 2);
  assert.equal(win._map.get('pageshow').size, 0, '上下文失效后应摘除监听');
  console.log('status.js 生命周期重报检查通过');
}

if (existsSync(root + 'rules/accept-language.json')) {
  assert.deepEqual(JSON.parse(read('rules/accept-language.json')), buildRuleset(collectRuleGroups()),
    'rules/accept-language.json 过期，运行 node scripts/gen-rules.mjs');
  console.log('rules/accept-language.json 与规则一致');
} else {
  console.log('rules/accept-language.json 未生成，跳过一致性检查（运行 node scripts/gen-rules.mjs）');
}
console.log('全部通过');

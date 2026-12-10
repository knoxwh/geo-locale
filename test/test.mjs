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
    var navigator = new Navigator();
    globalThis.Temporal = {
      Instant: class Instant { toLocaleString(loc, opts) { return JSON.stringify([loc, opts && opts.timeZone]); } },
      Duration: class Duration { toLocaleString(loc, opts) { return JSON.stringify([loc, opts && opts.timeZone]); } },
    };`, c);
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
assert.equal(zh('"a".toLocaleUpperCase.length'), 0);
assert.equal(zh('"a".toLocaleLowerCase.length'), 0);
assert.equal(zh('new Intl.PluralRules().resolvedOptions().locale'), 'zh-CN');
assert.equal(zh('new Intl.PluralRules("zh-CN").resolvedOptions().locale'), new Intl.PluralRules('zh-CN').resolvedOptions().locale);
assert.equal(zh('new Intl.DateTimeFormat({}).resolvedOptions().locale'), 'zh-CN');
assert.equal(zh('new Intl.DateTimeFormat({ length: 0 }).resolvedOptions().locale'), 'zh-CN');
assert.equal(zh('new Intl.DateTimeFormat(new Set()).resolvedOptions().locale'), 'zh-CN');
assert.equal(zh('new Intl.DateTimeFormat(true).resolvedOptions().locale'), 'zh-CN');
assert.equal(zh('new Intl.DateTimeFormat(123).resolvedOptions().locale'), 'zh-CN');
assert.equal(zh('new Intl.DateTimeFormat([,]).resolvedOptions().locale'), 'zh-CN');
assert.equal(zh('new Intl.DateTimeFormat(new Intl.Locale("de-DE")).resolvedOptions().locale'), 'de-DE');
assert.equal(zh('try { new Intl.DateTimeFormat(null); "no" } catch (e) { e.name }'), 'TypeError');
assert.equal(zh('try { new Intl.DateTimeFormat(""); "no" } catch (e) { e.name }'), 'RangeError');
assert.equal(zh('try { Intl.PluralRules(); "no error" } catch (e) { e instanceof TypeError }'), true);
assert.equal(zh('new Temporal.Instant().toLocaleString()'), '["zh-CN",null]');
assert.equal(zh('new Temporal.Duration().toLocaleString()'), '["zh-CN",null]');
assert.equal(zh('new Temporal.Duration().toLocaleString("en-US")'), '["en-US",null]');
const tr = realm(null, ['tr-TR', 'tr']);
assert.equal(tr('"i".toLocaleUpperCase()'), 'İ');
assert.equal(tr('"i".toLocaleUpperCase({})'), 'İ');
assert.equal(tr('"I".toLocaleLowerCase()'), 'ı');
assert.equal(tr('"i".toLocaleUpperCase("en-US")'), 'I');
const us = realm('America/New_York', null);
assert.equal(us('navigator.language'), 'en-US'); // 只传时区时语言不动
assert.equal(us('Intl.DateTimeFormat().resolvedOptions().timeZone'), 'America/New_York');
const nyEn = realm('America/New_York', ['en-US', 'en']);
assert.equal(nyEn('new Intl.PluralRules().resolvedOptions().locale'), 'en-US');
assert.equal(nyEn('new Intl.PluralRules("en-US").resolvedOptions().locale'), new Intl.PluralRules('en-US').resolvedOptions().locale);
assert.equal(nyEn('new Temporal.Instant().toLocaleString()'), '["en-US","America/New_York"]');
assert.equal(nyEn('new Temporal.Instant().toLocaleString(undefined, { timeZone: "UTC" })'), '["en-US","UTC"]');
assert.equal(nyEn('new Temporal.Duration().toLocaleString()'), '["en-US",null]');
assert.equal(nyEn('Function.prototype.toString.call(Temporal.Instant.prototype.toLocaleString)'), 'function toLocaleString() { [native code] }');
// Date.prototype 错误 this 报错文案与原生一致
for (const m of ['getYear', 'setFullYear', 'setMonth', 'setDate', 'setHours', 'setMinutes', 'setSeconds', 'setMilliseconds', 'setYear', 'toString', 'toDateString', 'toTimeString']) {
  assert.equal(nyEn(`try { Date.prototype.${m}.call(Object.create(null)); "" } catch (e) { e.message }`),
    `Method Date.prototype.${m} called on incompatible receiver [object Object]`, `${m} badThis 文案不符`);
}
// Document.prototype.lastModified（按真实 OS 时区解析再转目标时区）+ LMT 亚分钟偏移（Chrome 156+）+ 栈清理与 prepareStackTrace 防护
{
  const c = vm.createContext({ console, __GEO_LOCALE_TEST__: { noInstall: true }, location: { hostname: 'example.com' }, Intl, BigInt });
  const pad2 = (n) => String(n).padStart(2, '0');
  const osRef = new Date(Date.UTC(2024, 6, 15, 12, 34, 56));
  const osStr = `${pad2(osRef.getMonth() + 1)}/${pad2(osRef.getDate())}/${osRef.getFullYear()} ${pad2(osRef.getHours())}:${pad2(osRef.getMinutes())}:${pad2(osRef.getSeconds())}`;
  vm.runInContext(`
    globalThis.navigator = { userAgent: 'Mozilla/5.0 Chrome/158.0.0.0 Safari/537.36' };
    globalThis.Document = class Document {
      get lastModified() {
        if (!(this instanceof Document)) throw new TypeError('Illegal invocation');
        return ${JSON.stringify(osStr)};
      }
    };
    globalThis.document = new Document();
  `, c);
  vm.runInContext(read('src/geo-locale.js'), c, { filename: 'chrome-extension://test-ext-id/src/geo-locale.js' });
  vm.runInContext(`__GEO_LOCALE_TEST__.patchRealm(globalThis, 'America/New_York', { sources: new WeakMap(), realms: new WeakSet(), extOrigin: 'chrome-extension://test-ext-id' }, ['en-US', 'en'])`, c);
  assert.equal(vm.runInContext('document.lastModified', c), '07/15/2024 08:34:56', 'Document.prototype.lastModified 应转成目标时区');
  assert.equal(vm.runInContext('Function.prototype.toString.call(Object.getOwnPropertyDescriptor(Document.prototype, "lastModified").get)', c), 'function get lastModified() { [native code] }');
  // bad this 应抛 Illegal invocation 且 stack 不含扩展地址
  const lmErr = vm.runInContext('try { Object.getOwnPropertyDescriptor(Document.prototype, "lastModified").get.call({}); null } catch (e) { e }', c);
  assert.match(lmErr.message, /Illegal invocation/);
  assert.equal(lmErr.stack.includes('chrome-extension://test-ext-id'), false, 'lastModified 抛错栈不应含扩展地址');
  // Chrome 156+ LMT 亚分钟偏移：默认匹配当前引擎（Node 截断为 296），探测到原生返回小数分钟时保留精确值（296 + 2/60）
  assert.equal(vm.runInContext('new Date(Date.UTC(1880, 0, 1, 12)).getTimezoneOffset()', c), 296);
  {
    const fc = vm.createContext({ console, __GEO_LOCALE_TEST__: { noInstall: true }, location: { hostname: 'example.com' }, Intl, BigInt });
    vm.runInContext(`
      const origGto = Date.prototype.getTimezoneOffset;
      Date.prototype.getTimezoneOffset = function () {
        if (this.getTime() === -5364619200000) return (-5364619200000 - Date.UTC(this.getFullYear(), this.getMonth(), this.getDate(), this.getHours(), this.getMinutes(), this.getSeconds(), this.getMilliseconds())) / 60000;
        return origGto.call(this);
      };
      globalThis.navigator = { userAgent: 'Mozilla/5.0 Chrome/158.0.0.0 Safari/537.36' };
    `, fc);
    vm.runInContext(read('src/geo-locale.js'), fc);
    vm.runInContext(`__GEO_LOCALE_TEST__.patchRealm(globalThis, 'America/New_York', undefined, ['en-US', 'en'])`, fc);
    const gto1880 = vm.runInContext('new Date(Date.UTC(1880, 0, 1, 12)).getTimezoneOffset()', fc);
    assert.ok(Math.abs(gto1880 - (296 + 2 / 60)) < 1e-9, `Chrome 156+ 1880 LMT 偏移应保留小数分钟，实际=${gto1880}`);
  }
  // 包装函数抛错的 Error.stack 不含 chrome-extension://；存在自定义 Error.prepareStackTrace 时跳过清理以保留其返回值与 Error 属性顺序
  const dtStack = vm.runInContext('try { Date.prototype.toString.call(Object.create(null)); "" } catch (e) { e.stack }', c);
  assert.equal(dtStack.includes('chrome-extension://test-ext-id'), false, 'Date.prototype.toString 抛错栈不应含扩展地址');
  const pstRes = vm.runInContext(`(() => {
    Error.prepareStackTrace = () => 'CUSTOM';
    Error.__afterPst = 1;
    const keysBefore = Object.getOwnPropertyNames(Error).join(',');
    let strStack = '';
    try { Date.prototype.toString.call(Object.create(null)); } catch (e) { strStack = e.stack; }
    Error.prepareStackTrace = (_, sites) => ['ARR', Array.isArray(sites), sites.length > 0];
    let arrStack = null;
    try { Date.prototype.toString.call(Object.create(null)); } catch (e) { arrStack = e.stack; }
    const keysAfter = Object.getOwnPropertyNames(Error).join(',');
    delete Error.prepareStackTrace;
    delete Error.__afterPst;
    return { strStack, arrOk: Array.isArray(arrStack) && arrStack[0] === 'ARR' && arrStack[1] && arrStack[2], sameOrder: keysBefore === keysAfter };
  })()`, c);
  assert.deepEqual({ ...pstRes }, { strStack: 'CUSTOM', arrOk: true, sameOrder: true });
  const frozenPst = vm.runInContext(`(() => {
    Object.defineProperty(Error, 'prepareStackTrace', { value: () => 'FROZEN_CUSTOM', writable: false, configurable: false });
    let stack = '';
    try { Date.prototype.toString.call(Object.create(null)); } catch (e) { stack = e.stack; }
    return stack;
  })()`, c);
  assert.equal(frozenPst, 'FROZEN_CUSTOM');
}
// DIRECT + 非中文宿主子进程（America/New_York + en-US）：冬夏两季 Date.prototype.toString / toTimeString / Date() 时区全称均应转成中文
{
  const nyEnHost = spawnSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm');
    const c = vm.createContext({ console, __GEO_LOCALE_TEST__: {}, location: { hostname: 'www.baidu.com' }, Intl, BigInt });
    vm.runInContext('globalThis.Navigator = class Navigator { get language() { return "en-US"; } get languages() { return ["en-US", "en"]; } }; var navigator = new Navigator();', c);
    vm.runInContext(fs.readFileSync(${JSON.stringify(root + 'src/cn-domains.js')}, 'utf8'), c);
    vm.runInContext(fs.readFileSync(${JSON.stringify(root + 'src/geo-locale.js')}, 'utf8'), c);
    const run = (e) => vm.runInContext(e, c);
    assert.match(run('new Date(Date.UTC(2024, 6, 15, 12)).toString()'), /\\(北美东部夏令时间\\)$/);
    assert.match(run('new Date(Date.UTC(2024, 0, 15, 12)).toTimeString()'), /\\(北美东部标准时间\\)$/);
    assert.match(run('Date()'), /\\((北美东部标准时间|北美东部夏令时间)\\)$/);
    assert.equal(run('new Intl.PluralRules().resolvedOptions().locale'), 'zh-CN');
  `], { env: { ...process.env, TZ: 'America/New_York', LC_ALL: 'en_US.UTF-8' }, encoding: 'utf8' });
  assert.equal(nyEnHost.status, 0, nyEnHost.stderr);
}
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
  let blankProbeCount = 0;
  blankWin.origin = 'https://example.com';
  blankWin.location.origin = 'null';
  blankWin.document = { baseURI: 'https://example.com/' };
  blankWin.Blob = class Blob { constructor(parts, opts) { this.text = parts.join(''); this.type = opts?.type; } };
  blankWin.URL = Object.assign(class extends URL {}, { createObjectURL: () => 'blob:https://example.com/x', revokeObjectURL() {} });
  blankWin.Worker = class Worker { constructor(u) { blankProbeCount++; this.url = u; } };
  const frames = [];
  Object.defineProperty(topWin, 'length', { get: () => frames.length, configurable: true });
  topWin.Node = class Node {
    appendChild(child) {
      if (child && child._win) { topWin[frames.length] = child._win; frames.push(child._win); }
      return child;
    }
    replaceChild(next, prev) {
      if (prev && prev._wins) {
        for (const w of prev._wins) { const j = frames.indexOf(w); if (j >= 0) frames.splice(j, 1); }
        if (next && next._win) frames.push(next._win);
        for (let k = 0; k < frames.length; k++) topWin[k] = frames[k];
        return prev;
      }
      const i = frames.indexOf(prev._win);
      if (i >= 0 && next && next._win) { frames[i] = next._win; topWin[i] = next._win; }
      return prev;
    }
  };
  const htmlWins = []; // 模拟原生 HTML 写入：值里含 iframe 时追加下一个 window
  let lastHtml;
  const writeHtml = (v) => {
    lastHtml = v;
    if (String(v).includes('<iframe') && htmlWins.length) { const w = htmlWins.shift(); topWin[frames.length] = w; frames.push(w); }
  };
  topWin.Element = class Element extends topWin.Node {
    insertAdjacentHTML(position, html) { writeHtml(html); }
    get innerHTML() { return 'inner'; }
    set innerHTML(v) { writeHtml(v); }
    get outerHTML() { return 'outer'; }
    set outerHTML(v) { writeHtml(v); }
    replaceWith(next) {
      this.isConnected = false; // 模拟原生 replaceWith 执行后 this 脱离文档
      if (this._wins) {
        for (const w of this._wins) { const j = frames.indexOf(w); if (j >= 0) frames.splice(j, 1); }
        if (next && next._win) frames.push(next._win);
        for (let k = 0; k < frames.length; k++) topWin[k] = frames[k];
        return;
      }
      const i = frames.indexOf(this._win);
      if (i >= 0 && next && next._win) { frames[i] = next._win; topWin[i] = next._win; }
    }
  };
  let curWin = blankWin;
  topWin.HTMLIFrameElement = class HTMLIFrameElement { get contentWindow() { return curWin; } };
  const shared = { sources: new WeakMap(), realms: new WeakSet(), hooked: new WeakSet() };
  topCtx.__GEO_LOCALE_TEST__.patchRealm(topWin, 'America/New_York', shared, ['en-US', 'en']);
  const origBlankWorker = blankWin.Worker;
  const parentMetas = [];
  const parentBlobState = { caps: 15, doc: { querySelectorAll: () => parentMetas.map(c => ({ getAttribute: () => c })) } };
  topCtx.__GEO_LOCALE_TEST__.hookFrames(topWin, 'America/New_York', shared, ['en-US', 'en'], () => '/*P*/\n', parentBlobState);
  const iframe = new topWin.HTMLIFrameElement();
  const origBlankDate = blankWin.Date;
  const origSubDate = subWin.Date;
  assert.equal(iframe.contentWindow, blankWin);
  assert.notEqual(blankWin.Date, origBlankDate, 'about:blank iframe 应被补丁');
  assert.notEqual(blankWin.Worker, origBlankWorker, 'about:blank iframe 应同步挂上 hookWorkers');
  const wrappedBlankWorker = blankWin.Worker;
  const wrappedBlankCreate = blankWin.URL.createObjectURL;
  assert.equal(iframe.contentWindow, blankWin);
  assert.equal(blankWin.Worker, wrappedBlankWorker, '重复访问 contentWindow 不应重复包裹 Worker');
  assert.equal(blankWin.URL.createObjectURL, wrappedBlankCreate, '重复访问 contentWindow 不应重复包裹 URL.createObjectURL');
  assert.equal(blankProbeCount, 0, 'about:blank iframe 复用父级 CSP 状态，不应构造额外 Worker');
  const bw = new blankWin.Worker('/w.js');
  assert.equal(bw.url, 'blob:https://example.com/x', 'about:blank 下应通过 win.origin 识别同源 Worker');
  parentMetas.push("worker-src 'self'");
  const bw2 = new blankWin.Worker('/w2.js');
  assert.equal(bw2.url, '/w2.js', '父文档存在严 <meta> CSP 时，about:blank iframe 应回退原生');
  curWin = subWin;
  assert.equal(iframe.contentWindow, subWin);
  assert.equal(subWin.Date, origSubDate, '已有 hostname 的 iframe 不应被父页二次补丁');

  // 同步 DOM 插入（不经过 contentWindow getter）：appendChild / replaceChild / replaceWith 均应立即补丁
  assert.equal(topWin.Node.prototype.appendChild.length, 1);
  assert.equal(topWin.Node.prototype.replaceChild.length, 2);
  assert.equal(topWin.Function.prototype.toString.call(topWin.Node.prototype.appendChild), 'function appendChild() { [native code] }');
  assert.equal(topWin.Function.prototype.toString.call(topWin.Element.prototype.replaceWith), 'function replaceWith() { [native code] }');
  const hostEl = Object.assign(new topWin.Element(), { isConnected: true });
  const wSync1 = makeWin(''), origD1 = wSync1.Date;
  const f1 = Object.assign(new topWin.Element(), { localName: 'iframe', _win: wSync1, isConnected: true });
  hostEl.appendChild(f1);
  assert.notEqual(topWin[0].Date, origD1, 'appendChild 后同步读 window[0] 应已补丁');
  const wSync2 = makeWin(''), origD2 = wSync2.Date;
  const f2 = Object.assign(new topWin.Element(), { localName: 'iframe', _win: wSync2, isConnected: true });
  hostEl.replaceChild(f2, f1);
  assert.notEqual(topWin[0].Date, origD2, 'replaceChild 替换同数量 iframe 后应已补丁');
  const wSync3 = makeWin(''), origD3 = wSync3.Date;
  const f3 = Object.assign(new topWin.Element(), { localName: 'iframe', _win: wSync3, isConnected: true });
  f2.replaceWith(f3);
  assert.notEqual(topWin[0].Date, origD3, 'replaceWith 后即使 this 已脱离文档，新 iframe 也应已补丁');
  // 2 个 iframe 换成 1 个（before > after）：replaceChild 与 replaceWith 均应同步补丁新 iframe
  const wA = makeWin(''), wB = makeWin(''), wRep1 = makeWin(''), origRep1 = wRep1.Date;
  hostEl.appendChild(Object.assign(new topWin.Element(), { localName: 'iframe', _win: wA }));
  hostEl.appendChild(Object.assign(new topWin.Element(), { localName: 'iframe', _win: wB }));
  const box2 = Object.assign(new topWin.Element(), { localName: 'div', _wins: [wA, wB] });
  const fRep1 = Object.assign(new topWin.Element(), { localName: 'iframe', _win: wRep1 });
  hostEl.replaceChild(fRep1, box2);
  assert.notEqual(wRep1.Date, origRep1, 'replaceChild 2 换 1 后新 iframe 应已补丁');
  const wC = makeWin(''), wRep2 = makeWin(''), origRep2 = wRep2.Date;
  hostEl.appendChild(Object.assign(new topWin.Element(), { localName: 'iframe', _win: wC }));
  const box3 = Object.assign(new topWin.Element(), { localName: 'div', _wins: [wRep1, wC] });
  const fRep2 = Object.assign(new topWin.Element(), { localName: 'iframe', _win: wRep2 });
  box3.replaceWith(fRep2);
  assert.notEqual(wRep2.Date, origRep2, 'replaceWith 2 换 1 后新 iframe 应已补丁');

  // 性能回归保护：非 iframe 替换与 replaceChild 移除旧 iframe 均不扫描 window[i]；已处理 window 由 WeakSet 跳过
  let xoHits = 0;
  const xoWin = { get location() { xoHits++; throw new Error('SecurityError'); } };
  topWin[frames.length] = xoWin;
  frames.push(xoWin);
  const span1 = Object.assign(new topWin.Element(), { localName: 'span', isConnected: true });
  const span2 = Object.assign(new topWin.Element(), { localName: 'span', isConnected: true });
  span1.replaceWith(span2);
  assert.equal(xoHits, 0, '非 iframe 的 replaceWith 不应扫描现有 frames');
  hostEl.replaceChild(span2, f3);
  assert.equal(xoHits, 0, 'replaceChild 仅旧节点为 iframe 时不应扫描现有 frames');
  const wSync4 = makeWin(''), origD4 = wSync4.Date;
  const f4 = Object.assign(new topWin.Element(), { localName: 'iframe', _win: wSync4, isConnected: true });
  f3.replaceWith(f4);
  assert.notEqual(wSync4.Date, origD4, 'replaceWith 插入新 iframe 应立即补丁');
  assert.equal(xoHits, 1, '首次扫描应记录已见跨域 window');
  const wSync5 = makeWin(''), origD5 = wSync5.Date;
  const f5 = Object.assign(new topWin.Element(), { localName: 'iframe', _win: wSync5, isConnected: true });
  f4.replaceWith(f5);
  assert.notEqual(wSync5.Date, origD5, '连续替换 iframe 仍应补丁新 window');
  assert.equal(xoHits, 1, '已见跨域 window 应由 WeakSet 跳过，不再重复触发 SecurityError');

  // HTML 字符串写入：insertAdjacentHTML、innerHTML / outerHTML setter 在 frame 数增加时同步补丁，值原样透传
  const EP = topWin.Element.prototype;
  const fnStr = (f) => topWin.Function.prototype.toString.call(f);
  assert.equal(EP.insertAdjacentHTML.length, 2);
  assert.equal(fnStr(EP.insertAdjacentHTML), 'function insertAdjacentHTML() { [native code] }');
  for (const key of ['innerHTML', 'outerHTML']) {
    const d = Object.getOwnPropertyDescriptor(EP, key);
    assert.equal(d.set.name, 'set ' + key);
    assert.equal(d.set.length, 1);
    assert.equal(fnStr(d.set), 'function set ' + key + '() { [native code] }');
    assert.equal(d.configurable, true);
    assert.equal(d.enumerable, false);
    assert.ok(!Object.prototype.hasOwnProperty.call(d.set, 'prototype'), key + ' setter 不应有 prototype');
    assert.equal(fnStr(d.get), 'get ' + key + '() { return \'' + key.slice(0, 5) + '\'; }', key + ' getter 应保留原函数');
  }
  const htmlEl = Object.assign(new topWin.Element(), { localName: 'div', isConnected: true });
  for (const [label, write] of [
    ['insertAdjacentHTML', (v) => htmlEl.insertAdjacentHTML('beforeend', v)],
    ['innerHTML', (v) => { htmlEl.innerHTML = v; }],
    ['outerHTML', (v) => { htmlEl.outerHTML = v; }],
  ]) {
    const w = makeWin(''), origD = w.Date;
    htmlWins.push(w);
    const trusted = { toString: () => '<iframe></iframe>' }; // 模拟 TrustedHTML：对象应原样交给原生
    write(trusted);
    assert.equal(lastHtml, trusted, label + ' 应原样透传值');
    assert.notEqual(w.Date, origD, label + ' 插入 iframe 后同步读 window[n] 应已补丁');
  }
  let xoHits2 = 0;
  const xoWin2 = { get location() { xoHits2++; throw new Error('SecurityError'); } };
  topWin[frames.length] = xoWin2;
  frames.push(xoWin2);
  htmlEl.innerHTML = '<p>x</p>';
  htmlEl.outerHTML = '<div>x</div>';
  htmlEl.insertAdjacentHTML('beforeend', '<b>y</b>');
  assert.equal(xoHits2, 0, '不含 iframe 的 HTML 写入不应扫描现有 frames');

  // 同源初始 about:blank 导航复用 Window 时，子帧再次执行 geo-locale.js 不应二次补丁，且新 document 挂上 MutationObserver
  {
    const winListeners = new Map();
    const makeEvtWin = () => ({
      addEventListener(type, fn, opts) { (winListeners.get(type) || winListeners.set(type, []).get(type)).push({ fn, capture: !!(opts && opts.capture) }); },
      dispatchEvent(ev) {
        for (const item of (winListeners.get(ev.type) || []).slice()) {
          item.fn(ev);
          if (ev._stopped) break;
        }
        return !ev.defaultPrevented;
      },
    });
    const observedDocs = [];
    class MockCE {
      constructor(type, init = {}) { this.type = type; this.detail = init.detail; this.cancelable = !!init.cancelable; this.defaultPrevented = false; this._stopped = false; }
      preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
      stopImmediatePropagation() { this._stopped = true; }
    }
    const childCtx = vm.createContext({
      console, Intl, BigInt, location: { hostname: '', origin: 'null' }, CustomEvent: MockCE,
      document: { documentElement: null, dispatchEvent: () => true, addEventListener() {} },
      HTMLIFrameElement: class HTMLIFrameElement { get contentWindow() { return null; } },
      MutationObserver: class MutationObserver { observe(d) { observedDocs.push(d); } },
      navigator: { language: 'zh-CN', languages: ['zh-CN'] },
    });
    const childWin = vm.runInContext('globalThis', childCtx);
    const parentEvts = makeEvtWin();
    const parentCtx = vm.createContext({
      console, Intl, BigInt, location: { hostname: 'example.com', origin: 'https://example.com' },
      origin: 'https://example.com', CustomEvent: MockCE,
      document: { baseURI: 'https://example.com/', documentElement: null, dispatchEvent: () => true, addEventListener() {} },
      HTMLIFrameElement: class HTMLIFrameElement { get contentWindow() { return childWin; } },
      MutationObserver: class MutationObserver { observe() {} },
      navigator: { language: 'zh-CN', languages: ['zh-CN'] },
      addEventListener: parentEvts.addEventListener, dispatchEvent: parentEvts.dispatchEvent,
    });
    vm.runInContext('globalThis.window = globalThis; globalThis.top = globalThis; globalThis.parent = globalThis;', parentCtx);
    vm.runInContext(read('src/geo-locale.js'), parentCtx);
    // 父页通过 contentWindow 补丁初始 about:blank 子帧
    const parentWin = vm.runInContext('globalThis', parentCtx);
    assert.equal(new parentWin.HTMLIFrameElement().contentWindow, childWin);
    const patchedDate = childWin.Date;
    const patchedToString = childWin.Date.prototype.toString;
    // 页面脚本事后监听认领事件不应收到（扩展已用 capture + stopImmediatePropagation 截断）
    let pageSawClaim = 0;
    parentWin.addEventListener('v8m2qk7r.rs', () => { pageSawClaim++; });
    assert.equal(winListeners.get('v8m2qk7r.rs')[0].capture, true, '认领监听应注册为 capture');
    // 子帧同源导航复用同一 Window：hostname 变为 example.com，document 换新，脚本再次注入
    const newDoc = { documentElement: null, dispatchEvent: () => true, addEventListener() {} };
    childWin.location = { hostname: 'example.com', origin: 'https://example.com' };
    childWin.document = newDoc;
    childWin.window = childWin;
    childWin.parent = parentWin;
    childWin.top = parentWin;
    vm.runInContext(read('src/geo-locale.js'), childCtx);
    assert.equal(pageSawClaim, 0, '页面监听不应收到 v8m2qk7r.rs 认领事件');
    assert.equal(childWin.Date, patchedDate, '复用 Window 的同源子帧不应二次包裹 Date');
    assert.equal(childWin.Date.prototype.toString, patchedToString, '复用 Window 的同源子帧不应二次包裹 Date.prototype.toString');
    assert.equal(observedDocs.includes(newDoc), true, '复用 Window 的同源子帧新 document 应由祖先挂上 MutationObserver');
  }
  console.log('hookFrames 检查通过');
}

// hookWorkers：CSP 位掩码（含 0/1/3/5/7）、TrustedScriptURL 直通、metaCspCaps、classic blob 直接拼接、延迟 revoke、module 缓冲与 DIRECT 跳过
{
  const c = vm.createContext({ console, __GEO_LOCALE_TEST__: { noInstall: true }, location: { hostname: 'example.com' } });
  vm.runInContext(read('src/geo-locale.js'), c);
  const T = c.__GEO_LOCALE_TEST__;

  const makeHarness = ({ metas = [], origin = 'https://example.com' } = {}) => {
    const created = [], revoked = [], timers = [], constructed = [], docEvents = [];
    const listeners = new Map();
    let failWrap = false;
    class MockBlob {
      constructor(parts, opts) {
        this.text = parts.map(p => (p instanceof MockBlob ? p.text : String(p))).join('');
        this.type = opts?.type || '';
      }
    }
    class MockURL extends URL {
      static createObjectURL(b) { const u = `blob:https://example.com/wrap-${created.length}`; created.push({ u, text: b.text }); return u; }
      static revokeObjectURL(u) { revoked.push(u); }
    }
    class MockWorker {
      constructor(url, opts) {
        if (arguments.length === 0) throw new TypeError('1 argument required');
        if (failWrap && String(url).includes('/wrap-')) throw new TypeError('TrustedScriptURL required');
        constructed.push({ url, opts });
      }
    }
    class MockCustomEvent {
      constructor(type, init = {}) { this.type = type; this.detail = init.detail; this.cancelable = !!init.cancelable; this.defaultPrevented = false; }
      preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
    }
    const doc = {
      baseURI: 'https://example.com/app/',
      querySelectorAll: () => metas.map(content => ({ getAttribute: () => content })),
      addEventListener(type, fn, opts) { (listeners.get(type) || listeners.set(type, []).get(type)).push({ fn, once: !!(opts && opts.once) }); },
      dispatchEvent(ev) {
        docEvents.push(ev);
        const list = (listeners.get(ev.type) || []).slice();
        for (const item of list) {
          if (item.once) listeners.set(ev.type, (listeners.get(ev.type) || []).filter(x => x !== item));
          item.fn(ev);
        }
        return !ev.defaultPrevented;
      },
    };
    const wCtx = vm.createContext({
      console, URL: MockURL, Blob: MockBlob, Worker: MockWorker, CustomEvent: MockCustomEvent, atob,
      origin, location: { origin }, document: doc,
      trustedTypes: { isScriptURL: (v) => !!(v && v.__tt), defaultPolicy: null },
      setTimeout: (fn) => { timers.push(fn); return timers.length; },
    });
    const win = vm.runInContext('globalThis', wCtx);
    const shared = { sources: new WeakMap(), realms: new WeakSet(), hooked: new WeakSet() };
    T.patchRealm(win, 'America/New_York', shared, ['en-US', 'en']);
    return {
      win, doc, shared, created, revoked, timers, constructed, docEvents, metas, listeners,
      sendCsp: (caps) => doc.dispatchEvent(new MockCustomEvent('v8m2qk7r.cr', { detail: typeof caps === 'number' ? String(caps) : caps })),
      setFailWrap: (v) => { failWrap = v; },
    };
  };

  // 1) 未收到后台 CSP 前安全关闭同源、允许 blob/data 直接拼接（9）；收到 caps=15 后同源/blob/module/data 均正常；TrustedScriptURL 直接放行
  {
    const h = makeHarness();
    const patchCalls = [];
    const state = T.hookWorkers(h.win, h.shared, (whole, href) => { patchCalls.push([whole, href ?? null]); return '/*PATCH*/\n'; });
    assert.equal(patchCalls.length, 0, '安装 hookWorkers 时不应提前生成补丁源码');
    assert.equal(h.constructed.length, 0, '不应启动任何探测 Worker');
    assert.equal(state.caps, 9, '收到后台响应前默认只放行 classic blob 与 data 直接拼接（9）');
    assert.equal(h.docEvents.some(e => e.type === 'v8m2qk7r.cq'), true, '应向 status.js 发起 CSP 查询');
    assert.equal(h.win.Function.prototype.toString.call(h.win.Worker), 'function Worker() { [native code] }');
    assert.equal(h.win.Function.prototype.toString.call(h.win.URL.createObjectURL), 'function createObjectURL() { [native code] }');
    assert.equal(h.win.Function.prototype.toString.call(h.win.URL.revokeObjectURL), 'function revokeObjectURL() { [native code] }');

    // 无参数构造应原样抛原生 TypeError，不能被当成 'undefined' 包装
    assert.throws(() => new h.win.Worker(), /1 argument required/);

    // TrustedScriptURL 或存在 defaultPolicy 时直接交原生，避免触发 Trusted Types 拦截
    const ttUrl = { __tt: true, toString: () => 'blob:https://example.com/tt' };
    new h.win.Worker(ttUrl);
    assert.equal(h.constructed.at(-1).url, ttUrl);
    h.win.trustedTypes.defaultPolicy = {};
    const dpBlob = h.win.URL.createObjectURL(new h.win.Blob(['dp'], { type: 'text/javascript' }));
    new h.win.Worker(dpBlob);
    assert.equal(h.constructed.at(-1).url, dpBlob);
    h.win.trustedTypes.defaultPolicy = null;
    assert.equal(patchCalls.length, 0);

    // 收到后台响应前：同源、module blob 与未追踪 blob 均安全回退原生，仅 classic blob 直接拼接
    new h.win.Worker('./early.js');
    assert.equal(h.constructed.at(-1).url, './early.js');
    const earlyModBlob = h.win.URL.createObjectURL(new h.win.Blob(['export {}'], { type: 'text/javascript' }));
    new h.win.Worker(earlyModBlob, { type: 'module' });
    assert.equal(h.constructed.at(-1).url, earlyModBlob);
    new h.win.Worker('blob:https://example.com/early-untracked');
    assert.equal(h.constructed.at(-1).url, 'blob:https://example.com/early-untracked');
    const earlyBlob = h.win.URL.createObjectURL(new h.win.Blob(['early'], { type: 'text/javascript' }));
    new h.win.Worker(earlyBlob);
    assert.equal(h.created.at(-1).text, '/*PATCH*/\nearly');
    h.win.URL.revokeObjectURL(earlyBlob);
    h.revoked.length = 0;
    h.timers.length = 0;

    // 后台回传 caps=15（全允许）
    h.sendCsp(15);
    assert.equal(state.caps, 15);

    // data: Worker 保持原 JS MIME 与 data: 协议（普通与 base64）
    new h.win.Worker('data:text/javascript,postMessage(1)');
    assert.equal(h.constructed.at(-1).url, 'data:text/javascript,' + encodeURIComponent('/*PATCH*/\n\n') + 'postMessage(1)');
    new h.win.Worker('data:text/javascript;base64,' + Buffer.from('postMessage("ok")').toString('base64'));
    assert.equal(h.constructed.at(-1).url.startsWith('data:text/javascript,'), true);
    assert.equal(decodeURIComponent(h.constructed.at(-1).url.slice('data:text/javascript,'.length)), '/*PATCH*/\n\npostMessage("ok")');

    // 跨域 Worker 直接放行
    const buildsBeforeCross = patchCalls.length;
    new h.win.Worker('https://other.test/w.js');
    assert.equal(patchCalls.length, buildsBeforeCross);
    assert.equal(h.constructed.at(-1).url, 'https://other.test/w.js');

    // 同源 classic Worker：包装 importScripts，并传入原脚本 URL 供还原 self.location 与相对路径
    new h.win.Worker('./w.js?backend=a#h');
    assert.equal(h.created.at(-1).text, '/*PATCH*/\nimportScripts("https://example.com/app/w.js?backend=a#h");\n');
    assert.deepEqual(patchCalls.at(-1), [true, 'https://example.com/app/w.js?backend=a#h']);

    // 页面自己创建的 classic blob: Worker 直接拼接原 Blob（不传 workerHref；不走 importScripts(blob:)，立刻 revoke 不必延迟）
    const origBlobUrl = h.win.URL.createObjectURL(new h.win.Blob(['postMessage(1);'], { type: 'text/javascript' }));
    new h.win.Worker(origBlobUrl);
    assert.equal(h.created.at(-1).text, '/*PATCH*/\npostMessage(1);');
    assert.deepEqual(patchCalls.at(-1), [false, null]);
    h.win.URL.revokeObjectURL(origBlobUrl);
    assert.equal(h.revoked.includes(origBlobUrl), true, '直接拼接后原 blobUrl 应立即释放');
    h.revoked.length = 0;
    h.timers.length = 0;

    // module blob: Worker 和未命中缓存的 blob: Worker 仍延迟 revoke，无关 blob 立刻撤销
    const modBlobUrl = h.win.URL.createObjectURL(new h.win.Blob(['export {}'], { type: 'text/javascript' }));
    new h.win.Worker(modBlobUrl, { type: 'module' });
    assert.equal(h.created.at(-1).text.includes(`await import(${JSON.stringify(modBlobUrl)})`), true);
    h.win.URL.revokeObjectURL(modBlobUrl);
    h.win.URL.revokeObjectURL(modBlobUrl);
    new h.win.Worker('blob:https://example.com/untracked');
    h.win.URL.revokeObjectURL('blob:https://example.com/unrelated');
    assert.deepEqual(h.revoked, ['blob:https://example.com/unrelated']);
    for (const fn of h.timers.splice(0)) fn();
    assert.equal(h.revoked.filter(u => u === modBlobUrl).length, 1, '延迟后应恰好撤销一次');
    assert.equal(h.revoked.includes('blob:https://example.com/untracked'), false, '页面未主动 revoke 的 blob 不应被误撤');

    // 收到后台响应后页面插入严 <meta> CSP，同源 Worker 应回退原生
    h.metas.push("worker-src 'self'");
    new h.win.Worker('/after-meta.js');
    assert.equal(h.constructed.at(-1).url, '/after-meta.js');
    h.metas.length = 0;

    // module 同源 Worker 生成 await import + 消息暂存重放
    new h.win.Worker('/m.js', { type: 'module' });
    const modBody = h.created.at(-1).text;
    assert.equal(modBody.includes('await import("https://example.com/m.js")'), true);
    assert.equal(modBody.includes('stopImmediatePropagation'), true);

    // Trusted Types 等导致包装构造抛错时，立刻清理临时 blobUrl 并回退原始参数
    h.setFailWrap(true);
    const beforeRevoked = h.revoked.length;
    new h.win.Worker('/trusted.js');
    assert.equal(h.constructed.at(-1).url, '/trusted.js');
    assert.equal(h.revoked.length, beforeRevoked + 1, '包装失败时应立刻释放临时 blobUrl');
  }

  // 2) 位掩码矩阵：0（Google/Figma/Docs）、1（LinkedIn）、3（worker-src blob + script-src 'self'）、不透明源
  {
    const h = makeHarness();
    let builds = 0;
    const state = T.hookWorkers(h.win, h.shared, () => { builds++; return '/*P*/\n'; });
    h.sendCsp(0);
    assert.equal(state.caps, 0);
    new h.win.Worker('/same-origin.js');
    assert.equal(h.constructed.at(-1).url, '/same-origin.js');
    const u = h.win.URL.createObjectURL(new h.win.Blob(['1'], { type: 'text/javascript' }));
    new h.win.Worker(u);
    assert.equal(h.constructed.at(-1).url, u);
    assert.equal(builds, 0, 'caps=0 时完全回退原生且不序列化补丁');
  }
  {
    const h = makeHarness();
    let builds = 0;
    const state = T.hookWorkers(h.win, h.shared, () => { builds++; return '/*P*/\n'; });
    h.sendCsp(1); // LinkedIn：仅 classic blob 直接拼接
    assert.equal(state.caps, 1);
    new h.win.Worker('/same-origin.js');
    assert.equal(h.constructed.at(-1).url, '/same-origin.js');
    const modBlob = h.win.URL.createObjectURL(new h.win.Blob(['export {}'], { type: 'text/javascript' }));
    new h.win.Worker(modBlob, { type: 'module' });
    assert.equal(h.constructed.at(-1).url, modBlob);
    assert.equal(builds, 0);
    const classicBlob = h.win.URL.createObjectURL(new h.win.Blob(['ok()'], { type: 'text/javascript' }));
    new h.win.Worker(classicBlob);
    assert.equal(builds, 1);
    assert.equal(h.created.at(-1).text, '/*P*/\nok()');
  }
  {
    const h = makeHarness();
    const state = T.hookWorkers(h.win, h.shared, () => '/*P*/\n');
    h.sendCsp(3); // worker-src blob + script-src 'self'：同源与 classic blob 包装，module blob 回退
    assert.equal(state.caps, 3);
    new h.win.Worker('/same.js');
    assert.equal(h.created.at(-1).text, '/*P*/\nimportScripts("https://example.com/same.js");\n');
    const modBlob = h.win.URL.createObjectURL(new h.win.Blob(['export {}'], { type: 'text/javascript' }));
    new h.win.Worker(modBlob, { type: 'module' });
    assert.equal(h.constructed.at(-1).url, modBlob);
  }
  {
    const h = makeHarness();
    const state = T.hookWorkers(h.win, h.shared, () => '/*P*/\n');
    h.sendCsp(8); // worker-src data:（禁用 blob: 但允许 data:）：仅 data: Worker 补丁
    assert.equal(state.caps, 8);
    new h.win.Worker('/same.js');
    assert.equal(h.constructed.at(-1).url, '/same.js');
    new h.win.Worker('data:text/javascript,postMessage(8)');
    assert.equal(h.constructed.at(-1).url, 'data:text/javascript,' + encodeURIComponent('/*P*/\n\n') + 'postMessage(8)');
    new h.win.Worker('data:text/javascript,export {};', { type: 'module' });
    assert.equal(h.constructed.at(-1).url, 'data:text/javascript,' + encodeURIComponent('/*P*/\n\n') + 'export {};');
    assert.deepEqual(h.constructed.at(-1).opts, { type: 'module' });
  }
  {
    const h = makeHarness();
    const state = T.hookWorkers(h.win, h.shared, () => '/*P*/\n');
    h.sendCsp(''); // 后台返回 null（SW 缓存等）：保持安全默认 9，且一次性监听被清理
    assert.equal(state.caps, 9, '空 CSP_RES 不应误转成 0');
    assert.equal((h.listeners.get('v8m2qk7r.cr') || []).length, 0, '收到空 CSP_RES 后应清理一次性监听');
  }
  {
    const h = makeHarness({ origin: 'null' });
    const state = T.hookWorkers(h.win, h.shared, () => '/*P*/\n');
    assert.equal(state.caps, 9);
    assert.equal(h.docEvents.length, 0, '不透明源不应发起 CSP 查询');
  }

  // 2.5) composeDataWorkerUrl 边界：非 JS MIME、非 UTF-8 charset、无效 base64、超 2 MiB 均返回 null；保留原 MIME、charset=utf-8 与 #fragment
  assert.equal(T.composeDataWorkerUrl('data:text/plain,abc', '/*P*/', URL, atob), null);
  assert.equal(T.composeDataWorkerUrl('data:text/javascript;charset=iso-8859-1,%E9', '/*P*/', URL, atob), null);
  assert.equal(T.composeDataWorkerUrl('data:text/javascript;base64,!!!', '/*P*/', URL, atob), null);
  assert.equal(T.composeDataWorkerUrl('data:text/javascript,' + 'a'.repeat(2000001), '/*P*/', URL, atob), null);
  const b64u = T.composeDataWorkerUrl('data:application/javascript;base64,' + Buffer.from('const x="中#%";').toString('base64') + '#frag', '/*P*/', URL, atob);
  assert.ok(b64u.startsWith('data:application/javascript,'));
  assert.equal(decodeURIComponent(b64u.slice('data:application/javascript,'.length)), '/*P*/\nconst x="中#%";');
  const plainHash = T.composeDataWorkerUrl('data:text/javascript;charset=utf-8,postMessage(1)#frag', '/*P*/', URL, atob);
  assert.equal(plainHash, 'data:text/javascript;charset=utf-8,' + encodeURIComponent('/*P*/\n') + 'postMessage(1)#frag');
  const b64Utf8 = T.composeDataWorkerUrl('data:text/javascript;charset=utf-8;base64,' + Buffer.from('postMessage(2)').toString('base64'), '/*P*/', URL, atob);
  assert.equal(b64Utf8, 'data:text/javascript;charset=utf-8,' + encodeURIComponent('/*P*/\n') + 'postMessage(2)');

  // 3) metaCspCaps 判定（含逗号分隔多策略与 data: 位掩码）
  const docWith = (...contents) => ({ querySelectorAll: () => contents.map(c => ({ getAttribute: () => c })) });
  assert.equal(T.metaCspCaps(docWith()), 15);
  assert.equal(T.metaCspCaps(docWith('upgrade-insecure-requests')), 15);
  assert.equal(T.metaCspCaps(docWith("default-src 'self'; worker-src 'self' blob:")), 3);
  assert.equal(T.metaCspCaps(docWith("default-src 'self'; worker-src 'self' blob: data:")), 11);
  assert.equal(T.metaCspCaps(docWith("worker-src 'self' data:")), 8);
  assert.equal(T.metaCspCaps(docWith("worker-src 'self'")), 0);
  assert.equal(T.metaCspCaps(docWith("script-src 'self' https://notblob.example")), 0);
  assert.equal(T.metaCspCaps(docWith("default-src 'self'")), 0);
  assert.equal(T.metaCspCaps(docWith("worker-src 'self' blob:", "script-src 'self'")), 0);
  assert.equal(T.metaCspCaps(docWith("default-src 'self', worker-src 'self' blob:")), 0);
  assert.equal(T.metaCspCaps(docWith("worker-src 'self' blob:; script-src https://cdn.example")), 1);
  assert.equal(T.metaCspCaps(docWith("worker-src 'self' blob:; script-src blob:")), 5);
  assert.equal(T.metaCspCaps(docWith("worker-src 'self' blob:; script-src 'nonce-a' 'strict-dynamic'")), 7);
  assert.equal(T.metaCspCaps(docWith("worker-src 'self' blob: data:; script-src 'nonce-a' 'strict-dynamic'")), 15);
  assert.equal(T.metaCspCaps(docWith("require-trusted-types-for 'script'")), 0);

  // 4) 入口验证：DIRECT 站点不 hook Worker，SPOOF 站点会 hook Worker
  for (const [host, expectHook] of [['baidu.com', false], ['example.com', true]]) {
    class NativeWorker { terminate() {} }
    const ctx = vm.createContext({
      console, Intl, BigInt, location: { hostname: host, origin: `https://${host}` },
      origin: `https://${host}`,
      document: { baseURI: `https://${host}/`, dispatchEvent: () => true, addEventListener() {} },
      CustomEvent: class CustomEvent { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
      Blob: class Blob {}, URL: Object.assign(class extends URL {}, { createObjectURL: () => 'blob:x', revokeObjectURL() {} }),
      Worker: NativeWorker, setTimeout() { return 1; }, clearTimeout() {},
      addEventListener() {}, removeEventListener() {},
      navigator: { language: 'zh-CN', languages: ['zh-CN'] },
    });
    vm.runInContext('globalThis.window = globalThis; globalThis.top = globalThis;', ctx);
    vm.runInContext(read('src/geo-locale.js'), ctx);
    assert.equal(ctx.Worker !== NativeWorker, expectHook, `${host} Worker hook 状态不符`);
  }

  // 6) 生成的 Worker 补丁源码在独立 Worker 环境可执行、同时伪装时区与语言，且抛错栈剔除补丁帧（拼接模式与整脚本包装模式）
  const workerPatch = T.buildWorkerPatchSource('America/New_York', ['en-US', 'en'], false);
  const wEnv = vm.createContext({ console, Intl, BigInt });
  vm.runInContext(`globalThis.self = globalThis; globalThis.WorkerNavigator = class WorkerNavigator {
    get language() { return 'zh-CN'; } get languages() { return ['zh-CN']; }
  }; var navigator = new WorkerNavigator();`, wEnv);
  const concatStack = vm.runInContext(
    workerPatch + 'function userFn() { try { Date.prototype.toString.call({}); } catch (e) { return e.stack; } }\nuserFn();',
    wEnv,
    { filename: 'blob:https://example.com/concat-1' },
  );
  assert.equal(vm.runInContext('navigator.language', wEnv), 'en-US');
  assert.equal(vm.runInContext('navigator.languages.join()', wEnv), 'en-US,en');
  assert.equal(vm.runInContext('Intl.DateTimeFormat().resolvedOptions().timeZone', wEnv), 'America/New_York');
  const concatFrames = concatStack.split('\n').filter(l => /^\s+at\s/.test(l));
  assert.equal(concatFrames[0], '    at Object.toString (<anonymous>)', 'concat 模式栈顶应与原生一致（内置 toString）');
  assert.match(concatFrames[1], /at userFn \(blob:https:\/\/example\.com\/concat-1:/, 'concat 模式紧接其后应直接是用户函数，不含补丁包装帧');
  assert.equal(concatFrames.some(l => /\breadTime\b|\bpatchRealm\b/.test(l)), false, 'concat 模式不应泄漏补丁帧');

  const loaderPatch = T.buildWorkerPatchSource('America/New_York', ['en-US', 'en'], true);
  const wEnv2 = vm.createContext({
    console, Intl, BigInt,
    importScripts: (u) => {
      vm.runInContext('function extUser() { try { Date.prototype.toString.call({}); } catch (e) { globalThis.__st = e.stack; } }\nextUser();', wEnv2, { filename: u });
    },
  });
  vm.runInContext('globalThis.self = globalThis;', wEnv2);
  vm.runInContext(loaderPatch + 'importScripts("https://example.com/w.js");\n', wEnv2, { filename: 'blob:https://example.com/loader-1' });
  const loaderStack = vm.runInContext('globalThis.__st', wEnv2);
  assert.equal(loaderStack.includes('blob:https://example.com/loader-1'), false, '整脚本包装模式不应残留外层 blob 包装帧');
  assert.match(loaderStack, /at extUser \(https:\/\/example\.com\/w\.js:/, '整脚本包装模式应保留用户脚本帧');

  // 7) 同源 Worker 传入 workerHref：还原 WorkerLocation、相对 URL 解析、原生伪装与 receiver 校验；blob Worker 不改动
  {
    const targetUrl = 'https://example.com:8443/app/engine.js?backend=unary&session=s1#frag';
    const basePatch = T.buildWorkerPatchSource('America/New_York', ['en-US', 'en'], true, targetUrl);
    const calls = { imp: [], fetch: [], req: [], xhr: [], ws: [], es: [], worker: [] };
    const wEnv3 = vm.createContext({ console, Intl, BigInt, URL, __calls: calls });
    vm.runInContext(`
      globalThis.self = globalThis;
      const realLoc = new URL('blob:https://example.com/fake-uuid');
      globalThis.WorkerLocation = class WorkerLocation {
        get href() { if (!(this instanceof WorkerLocation)) throw new TypeError('Illegal invocation'); return realLoc.href; }
        get origin() { if (!(this instanceof WorkerLocation)) throw new TypeError('Illegal invocation'); return realLoc.origin; }
        get protocol() { if (!(this instanceof WorkerLocation)) throw new TypeError('Illegal invocation'); return realLoc.protocol; }
        get host() { if (!(this instanceof WorkerLocation)) throw new TypeError('Illegal invocation'); return realLoc.host; }
        get hostname() { if (!(this instanceof WorkerLocation)) throw new TypeError('Illegal invocation'); return realLoc.hostname; }
        get port() { if (!(this instanceof WorkerLocation)) throw new TypeError('Illegal invocation'); return realLoc.port; }
        get pathname() { if (!(this instanceof WorkerLocation)) throw new TypeError('Illegal invocation'); return realLoc.pathname; }
        get search() { if (!(this instanceof WorkerLocation)) throw new TypeError('Illegal invocation'); return realLoc.search; }
        get hash() { if (!(this instanceof WorkerLocation)) throw new TypeError('Illegal invocation'); return realLoc.hash; }
        toString() { if (!(this instanceof WorkerLocation)) throw new TypeError('Illegal invocation'); return realLoc.href; }
      };
      globalThis.WorkerGlobalScope = class WorkerGlobalScope {
        importScripts(...u) { __calls.imp.push(u); }
        fetch(u, init) { __calls.fetch.push([arguments.length, u, init]); return u; }
      };
      globalThis.Request = class Request {
        constructor(u, init) {
          if (arguments.length === 0) throw new TypeError('1 argument required');
          this.url = u; __calls.req.push([u, init]);
        }
      };
      globalThis.XMLHttpRequest = class XMLHttpRequest {
        open(m, u) {
          if (arguments.length < 2) throw new TypeError('2 arguments required');
          __calls.xhr.push([m, u]);
        }
      };
      globalThis.WebSocket = class WebSocket {
        constructor(u) { if (arguments.length === 0) throw new TypeError('1 argument required'); this.url = u; __calls.ws.push(u); }
      };
      globalThis.WebSocket.OPEN = 1;
      globalThis.EventSource = class EventSource {
        constructor(u) { if (arguments.length === 0) throw new TypeError('1 argument required'); this.url = u; __calls.es.push(u); }
      };
      globalThis.EventSource.OPEN = 1;
      globalThis.Worker = class Worker {
        constructor(u) { if (arguments.length === 0) throw new TypeError('1 argument required'); this.url = u; __calls.worker.push(u); }
      };
      globalThis.location = new WorkerLocation();
      Object.setPrototypeOf(globalThis, WorkerGlobalScope.prototype);
    `, wEnv3);
    vm.runInContext(basePatch, wEnv3, { filename: 'blob:https://example.com/base-1' });
    const locRes = { ...vm.runInContext('({ href: location.href, origin: location.origin, protocol: location.protocol, host: location.host, hostname: location.hostname, port: location.port, pathname: location.pathname, search: location.search, hash: location.hash, str: String(location), relUrl: new URL("./sub.wasm", location).href, isWL: location instanceof WorkerLocation })', wEnv3) };
    assert.deepEqual(locRes, {
      href: targetUrl, origin: 'https://example.com:8443', protocol: 'https:',
      host: 'example.com:8443', hostname: 'example.com', port: '8443',
      pathname: '/app/engine.js', search: '?backend=unary&session=s1', hash: '#frag',
      str: targetUrl, relUrl: 'https://example.com:8443/app/sub.wasm', isWL: true,
    });
    assert.throws(() => vm.runInContext('Object.getOwnPropertyDescriptor(WorkerLocation.prototype, "href").get.call({})', wEnv3), /Illegal invocation/);
    assert.throws(() => vm.runInContext('WorkerLocation.prototype.toString.call({})', wEnv3), /Illegal invocation/);
    assert.equal(vm.runInContext('Function.prototype.toString.call(Object.getOwnPropertyDescriptor(WorkerLocation.prototype, "href").get)', wEnv3), 'function get href() { [native code] }');
    assert.equal(vm.runInContext('Function.prototype.toString.call(WorkerLocation.prototype.toString)', wEnv3), 'function toString() { [native code] }');
    assert.equal(vm.runInContext('Function.prototype.toString.call(WorkerGlobalScope.prototype.importScripts)', wEnv3), 'function importScripts() { [native code] }');
    assert.equal(vm.runInContext('Function.prototype.toString.call(WorkerGlobalScope.prototype.fetch)', wEnv3), 'function fetch() { [native code] }');
    assert.equal(vm.runInContext('Function.prototype.toString.call(XMLHttpRequest.prototype.open)', wEnv3), 'function open() { [native code] }');
    assert.equal(vm.runInContext('Function.prototype.toString.call(Request)', wEnv3), 'function Request() { [native code] }');
    assert.equal(vm.runInContext('Object.prototype.hasOwnProperty.call(self, "fetch")', wEnv3), false, '不应在 self 上新增自有 fetch 属性');
    assert.equal(vm.runInContext('WebSocket.OPEN', wEnv3), 1);
    assert.equal(vm.runInContext('EventSource.OPEN', wEnv3), 1);

    vm.runInContext(`
      importScripts('./chunk.js', '/abs.js', '//cdn.test/x.js', 'https://other.test/y.js');
      const r = new Request('./req');
      fetch('./api');
      fetch('/root');
      fetch('');
      fetch('https://other.test/z');
      fetch(r);
      fetch();
      new Request('blob:https://example.com/b');
      const xhr = new XMLHttpRequest();
      xhr.open('GET', '../data.json');
      xhr.open('POST', 'https://other.test/p');
      new WebSocket('/ws');
      new WebSocket('wss://other.test/ws');
      new EventSource('./sse');
      new Worker('./sub.js');
      new Worker('blob:https://example.com/b2');
    `, wEnv3);
    assert.deepEqual(calls.imp.map(a => [...a]), [['https://example.com:8443/app/chunk.js', 'https://example.com:8443/abs.js', 'https://cdn.test/x.js', 'https://other.test/y.js']]);
    assert.deepEqual(calls.req.map(x => x[0]), ['https://example.com:8443/app/req', 'blob:https://example.com/b']);
    assert.equal(calls.fetch[0][1], 'https://example.com:8443/app/api');
    assert.equal(calls.fetch[1][1], 'https://example.com:8443/root');
    assert.equal(calls.fetch[2][1], 'https://example.com:8443/app/engine.js?backend=unary&session=s1');
    assert.equal(calls.fetch[3][1], 'https://other.test/z');
    assert.equal(calls.fetch[4][1].url, 'https://example.com:8443/app/req');
    assert.equal(calls.fetch[5][0], 0);
    assert.deepEqual(calls.xhr.map(a => [...a]), [['GET', 'https://example.com:8443/data.json'], ['POST', 'https://other.test/p']]);
    assert.deepEqual(calls.ws, ['https://example.com:8443/ws', 'wss://other.test/ws']);
    assert.deepEqual(calls.es, ['https://example.com:8443/app/sse']);
    assert.deepEqual(calls.worker, ['https://example.com:8443/app/sub.js', 'blob:https://example.com/b2']);
    assert.throws(() => vm.runInContext('new Request()', wEnv3), /1 argument required/);
    assert.throws(() => vm.runInContext('new WebSocket()', wEnv3), /1 argument required/);
    assert.throws(() => vm.runInContext('new XMLHttpRequest().open("GET")', wEnv3), /2 arguments required/);

    // 不传 workerHref（blob/data Worker）不应改写 WorkerLocation 或 fetch
    const wEnvNoHref = vm.createContext({ console, Intl, BigInt, URL });
    vm.runInContext(`
      globalThis.self = globalThis;
      class WorkerLocation { get href() { return 'blob:https://example.com/orig'; } }
      globalThis.WorkerLocation = WorkerLocation;
      globalThis.__origGet = Object.getOwnPropertyDescriptor(WorkerLocation.prototype, 'href').get;
      globalThis.__origFetch = function fetch() {};
      globalThis.fetch = globalThis.__origFetch;
    `, wEnvNoHref);
    vm.runInContext(workerPatch, wEnvNoHref);
    assert.equal(vm.runInContext('Object.getOwnPropertyDescriptor(WorkerLocation.prototype, "href").get === __origGet', wEnvNoHref), true);
    assert.equal(vm.runInContext('fetch === __origFetch', wEnvNoHref), true);
  }
  console.log('hookWorkers 检查通过');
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
  assert.equal(dnrAcceptLanguage(rs1, 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/'), null);
  assert.equal(dnrAcceptLanguage(rs1, 'https://sub.challenges.cloudflare.com/'), null);
  assert.equal(dnrAcceptLanguage(rs1, 'https://cloudflare.com/'), EN);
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

// manifest.json：两条 content_scripts 均排除 Cloudflare Turnstile，避免帧内主线程与 Worker 语言不一致
{
  const manifest = JSON.parse(read('manifest.json'));
  assert.equal(manifest.content_scripts.length, 2);
  for (const cs of manifest.content_scripts) {
    assert.equal(Array.isArray(cs.exclude_matches) && cs.exclude_matches.includes('*://*.challenges.cloudflare.com/*'), true,
      `${cs.js.join(',')} 应排除 challenges.cloudflare.com`);
  }
}

// background.js：documentLifecycle 过滤、仅忽略标签页已关闭错误、webRequest CSP 预检与清理
{
  const flush = () => new Promise(r => setImmediate(r));
  let listener, onResp, onRemoved;
  const warns = [];
  let iconCalls = 0;
  let nextErr = null;
  const bgCtx = vm.createContext({
    console: { warn: (...a) => warns.push(a) }, URL,
    chrome: {
      runtime: { onMessage: { addListener: (fn) => { listener = fn; } } },
      webRequest: { onResponseStarted: { addListener: (fn) => { onResp = fn; } } },
      tabs: { onRemoved: { addListener: (fn) => { onRemoved = fn; } } },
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

  // webRequest CSP 预检：覆盖 Google/Figma/LinkedIn/script-src 'self'/通配子域/子路径/Report-Only/hash/清理
  const query = (tabId, frameId, url) => {
    let ans;
    listener({ type: 'worker-csp' }, { tab: { id: tabId }, frameId, url }, (v) => { ans = v; });
    return ans;
  };
  const feed = (tabId, frameId, url, headers) => onResp({
    tabId, frameId, url,
    responseHeaders: headers.map(([name, value]) => ({ name, value })),
  });
  assert.equal(query(9, 0, 'https://unseen.example/'), null, '未见过响应时返回 null');
  const cspCases = [
    ['https://www.google.com/', [['Content-Security-Policy', "require-trusted-types-for 'script'"]], 0],
    ['https://www.figma.com/', [['Content-Security-Policy', "worker-src 'self'"]], 0],
    ['https://www.linkedin.com/', [['Content-Security-Policy', "worker-src 'self' blob:; script-src 'nonce-a' https://static.licdn.com"]], 1],
    ['https://app.example.com/', [['Content-Security-Policy', "worker-src 'self' blob:; script-src 'self'"]], 3],
    ['https://app.example.com/b', [['Content-Security-Policy', "worker-src 'self' blob:; script-src blob:"]], 5],
    ['https://sub.example.com/', [['Content-Security-Policy', "worker-src 'self' blob:; script-src https://*.example.com"]], 3],
    ['https://example.com/', [['Content-Security-Policy', "worker-src 'self' blob:; script-src https://*.example.com"]], 1],
    ['https://example.com./', [['Content-Security-Policy', "worker-src 'self' blob:; script-src *."]], 1],
    ['https://example.com/sub', [['Content-Security-Policy', "worker-src 'self' blob:; script-src https://example.com/assets/"]], 1],
    ['https://cursor.sh/login', [['Content-Security-Policy', "worker-src 'self' blob:; script-src 'nonce-a' 'strict-dynamic'"]], 7],
    ['https://cursor.sh/data-only', [['Content-Security-Policy', "worker-src 'self' data:"]], 8],
    ['https://cursor.sh/blob-data', [['Content-Security-Policy', "worker-src 'self' blob: data:; script-src 'self'"]], 11],
    ['https://cursor.sh/ro', [['Content-Security-Policy-Report-Only', "worker-src 'self'"]], 15],
    ['https://cursor.sh/none', [], 15],
  ];
  for (let i = 0; i < cspCases.length; i++) {
    const [u, hdrs, exp] = cspCases[i];
    feed(10, i, u, hdrs);
    assert.equal(query(10, i, u + '#frag'), exp, `${u} CSP 位掩码不符`);
  }
  onRemoved(10);
  assert.equal(query(10, 0, 'https://www.google.com/'), null, '关闭标签页后应清理 CSP 缓存');
  console.log('background.js 生命周期、错误过滤与 CSP 预检检查通过');
}

// status.js：预渲染延迟上报、仅 bfcache(persisted) 重报、上下文失效后摘除监听、顶层与子 frame 的 CSP 桥接
{
  const flush = () => new Promise(r => setImmediate(r));
  const mkTarget = () => {
    const map = new Map();
    return {
      _map: map,
      addEventListener(t, fn, opts) { (map.get(t) || map.set(t, new Set()).get(t)).add(Object.assign(fn, { _once: !!(opts && opts.once) })); },
      removeEventListener(t, fn) { map.get(t)?.delete(fn); },
      dispatchEvent(ev) {
        for (const fn of [...(map.get(ev.type) || [])]) {
          if (fn._once) map.get(ev.type)?.delete(fn);
          fn(ev);
        }
        return !ev.defaultPrevented;
      },
    };
  };
  class MockCE {
    constructor(type, init = {}) { this.type = type; this.detail = init.detail; this.cancelable = !!init.cancelable; this.defaultPrevented = false; }
    preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
  }
  const win = mkTarget();
  win.top = win;
  const doc = Object.assign(mkTarget(), { prerendering: true });
  const sent = [];
  const runtime = {
    id: 'ext-id',
    sendMessage: (m) => { sent.push(m); return Promise.resolve(m && m.type === 'worker-csp' ? 3 : undefined); },
  };
  const sCtx = vm.createContext({
    window: win, document: doc, chrome: { runtime }, CustomEvent: MockCE,
  });
  let receivedCsp = null;
  doc.addEventListener('v8m2qk7r.q', () => doc.dispatchEvent(new MockCE('v8m2qk7r.r', { detail: '🇺🇸 ok' })));
  doc.addEventListener('v8m2qk7r.cr', (e) => { receivedCsp = e.detail; });
  doc.addEventListener('v8m2qk7r.cp', (e) => e.preventDefault()); // 模拟 geo-locale.js 先运行
  vm.runInContext(read('src/status.js'), sCtx);
  await flush();
  assert.equal(receivedCsp, '3', 'MAIN 先运行时应通过 CSP_PING 立即转发后台 CSP 位掩码');
  assert.equal(sent.filter(m => typeof m === 'string').length, 0, 'prerendering 期间不应上报图标');
  doc.prerendering = false;
  doc.dispatchEvent({ type: 'prerenderingchange' });
  assert.deepEqual(sent.filter(m => typeof m === 'string'), ['🇺🇸 ok']);
  win.dispatchEvent({ type: 'pageshow', persisted: false });
  assert.equal(sent.filter(m => typeof m === 'string').length, 1, '普通 pageshow 不应重复上报');
  win.dispatchEvent({ type: 'pageshow', persisted: true });
  assert.equal(sent.filter(m => typeof m === 'string').length, 2, 'bfcache 恢复应重报');
  runtime.id = undefined;
  win.dispatchEvent({ type: 'pageshow', persisted: true });
  assert.equal(sent.filter(m => typeof m === 'string').length, 2);
  assert.equal(win._map.get('pageshow').size, 0, '上下文失效后应摘除监听');

  // 子 frame：不上报图标状态；仅在收到 CSP_REQ 时查后台，DIRECT 不发消息且 DOMContentLoaded 清理监听
  const subSent = [];
  const subWin = Object.assign(mkTarget(), { top: win });
  const subDoc = mkTarget();
  const subCtx = vm.createContext({
    window: subWin, document: subDoc, CustomEvent: MockCE,
    chrome: { runtime: { id: 'ext-id', sendMessage: (m) => { subSent.push(m); return Promise.resolve(7); } } },
  });
  vm.runInContext(read('src/status.js'), subCtx);
  assert.equal(subSent.length, 0, '子 frame 未收到 CSP_REQ 时不应发任何消息');
  let subCsp = null;
  subDoc.addEventListener('v8m2qk7r.cr', (e) => { subCsp = e.detail; });
  subDoc.dispatchEvent(new MockCE('v8m2qk7r.cq', { cancelable: true }));
  await flush();
  assert.equal(subCsp, '7', 'ISOLATED 先运行时应响应 CSP_REQ 并转发后台 CSP');
  assert.equal(subSent.length, 1);

  // 后台返回 null（SW 缓存等）时也应派发空 CSP_RES 以释放 MAIN 的一次性监听
  const nullWin = Object.assign(mkTarget(), { top: win });
  const nullDoc = mkTarget();
  const nullCtx = vm.createContext({
    window: nullWin, document: nullDoc, CustomEvent: MockCE,
    chrome: { runtime: { id: 'ext-id', sendMessage: () => Promise.resolve(null) } },
  });
  let nullRes = 'unset';
  nullDoc.addEventListener('v8m2qk7r.cr', (e) => { nullRes = e.detail; });
  nullDoc.addEventListener('v8m2qk7r.cp', (e) => e.preventDefault());
  vm.runInContext(read('src/status.js'), nullCtx);
  await flush();
  assert.equal(nullRes, '', '后台返回 null 时应派发空串 CSP_RES');

  // 顶层 ISOLATED 先运行（无定时器）：后到 STATUS_RES 应正常上报；若始终未收到则在 DOMContentLoaded 摘除监听
  const lateSent = [];
  const lateWin = mkTarget();
  lateWin.top = lateWin;
  const lateDoc = Object.assign(mkTarget(), { prerendering: false });
  vm.runInContext(read('src/status.js'), vm.createContext({
    window: lateWin, document: lateDoc, CustomEvent: MockCE,
    chrome: { runtime: { id: 'ext-id', sendMessage: (m) => { lateSent.push(m); return Promise.resolve(); } } },
  }));
  assert.equal(lateSent.length, 0);
  assert.equal(lateDoc._map.get('DOMContentLoaded').size, 2);
  lateDoc.dispatchEvent(new MockCE('v8m2qk7r.r', { detail: '🇨🇳 late', cancelable: true }));
  assert.deepEqual(lateSent, ['🇨🇳 late']);
  assert.equal((lateDoc._map.get('v8m2qk7r.r') || new Set()).size, 0, '收到状态后应清理 STATUS_RES 监听');
  assert.equal(lateDoc._map.get('DOMContentLoaded').size, 1, '收到状态后应清理 dropStatus 监听，仅保留 DIRECT 的 dropCspReq');

  const deadWin = mkTarget();
  deadWin.top = deadWin;
  const deadDoc = Object.assign(mkTarget(), { prerendering: false });
  vm.runInContext(read('src/status.js'), vm.createContext({
    window: deadWin, document: deadDoc, CustomEvent: MockCE,
    chrome: { runtime: { id: 'ext-id', sendMessage: () => Promise.resolve() } },
  }));
  deadDoc.dispatchEvent({ type: 'DOMContentLoaded' });
  assert.equal((deadDoc._map.get('v8m2qk7r.r') || new Set()).size, 0);
  assert.equal((deadWin._map.get('pageshow') || new Set()).size, 0, '未注入页面在 DOMContentLoaded 后应清理监听');
  console.log('status.js 生命周期重报与 CSP 桥接检查通过');
}

if (existsSync(root + 'rules/accept-language.json')) {
  assert.deepEqual(JSON.parse(read('rules/accept-language.json')), buildRuleset(collectRuleGroups()),
    'rules/accept-language.json 过期，运行 node scripts/gen-rules.mjs');
  console.log('rules/accept-language.json 与规则一致');
} else {
  console.log('rules/accept-language.json 未生成，跳过一致性检查（运行 node scripts/gen-rules.mjs）');
}
console.log('全部通过');

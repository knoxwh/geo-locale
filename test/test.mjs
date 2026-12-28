// 用法：node test/test.mjs
// 1. 在 vm 里加载域名表、用户规则模板 src/user-rules.example.js 和主脚本（不打补丁），检查若干主机名的判定和命中规则；
// 2. 检查域名表和用户规则的全局变量被主脚本取走后删掉；
// 3. 在独立的 vm 环境里检查 SPOOF / DIRECT 整体安装（DIRECT 零侵入、SPOOF 改时区与 Intl 默认 locale、不改 navigator.language），以及时区补丁的输出；
// 4. 对比 GEOSITE 查询和朴素实现；
// 5. 检查 status.js / background.js / manifest.json。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

// 固定在 en-US locale 下跑，确保 tzGolden 期望值与英文 Chrome 一致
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

// 状态文案：SPOOF 补丁失败走 ⚠️，DIRECT 不打补丁始终走 🇨🇳
assert.equal(T.buildStatusLabel({ mode: 'SPOOF', tz: 'America/New_York', host: 'a.com', rule: 'MATCH,SPOOF' }, true).startsWith('🇺🇸'), true);
assert.equal(T.buildStatusLabel({ mode: 'SPOOF', tz: 'America/New_York', host: 'a.com', rule: 'MATCH,SPOOF' }, false).startsWith('⚠️'), true);
assert.equal(T.buildStatusLabel({ mode: 'DIRECT', host: 'baidu.com', rule: 'DOMAIN-SUFFIX,baidu.com,DIRECT' }, false).startsWith('🇨🇳'), true);
assert.equal(T.buildStatusLabel({ mode: 'DIRECT', host: '', rule: '无主机名' }, false).startsWith('🇨🇳'), true);

// 时区补丁环境：vm 有独立内置对象，补丁不影响本进程
function realm(tz) {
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
  vm.runInContext(`__GEO_LOCALE_TEST__.patchRealm(globalThis, ${JSON.stringify(tz)})`, c);
  return (expr) => vm.runInContext(expr, c);
}
const ny = realm('America/New_York');
assert.equal(ny('navigator.language'), 'en-US'); // 不改语言
assert.equal(ny('navigator.languages.join()'), 'en-US,en');
assert.equal(ny('Intl.DateTimeFormat().resolvedOptions().timeZone'), 'America/New_York');
assert.equal(ny('Intl.NumberFormat().resolvedOptions().locale'), 'en-US');
assert.equal(ny('Intl.NumberFormat("zh-CN").resolvedOptions().locale'), 'zh-CN');
assert.equal(ny('new Temporal.Instant().toLocaleString()'), '["en-US","America/New_York"]');
assert.equal(ny('new Temporal.Instant().toLocaleString(undefined, { timeZone: "UTC" })'), '["en-US","UTC"]');
assert.equal(ny('new Temporal.Instant().toLocaleString("zh-CN")'), '["zh-CN","America/New_York"]');
assert.equal(ny('new Temporal.Duration().toLocaleString()'), '[null,null]');
assert.equal(ny('Function.prototype.toString.call(Temporal.Instant.prototype.toLocaleString)'), 'function toLocaleString() { [native code] }');
// Date.prototype 错误 this 报错文案与原生一致
for (const m of ['getYear', 'setFullYear', 'setMonth', 'setDate', 'setHours', 'setMinutes', 'setSeconds', 'setMilliseconds', 'setYear', 'toString', 'toDateString', 'toTimeString']) {
  assert.equal(ny(`try { Date.prototype.${m}.call(Object.create(null)); "" } catch (e) { e.message }`),
    `Method Date.prototype.${m} called on incompatible receiver [object Object]`, `${m} badThis 文案不符`);
}
// Document.prototype.lastModified（按真实 OS 时区解析再转目标时区）+ LMT 亚分钟偏移（Chrome 156+）+ prepareStackTrace 原样兼容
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
  vm.runInContext(read('src/geo-locale.js'), c);
  vm.runInContext(`__GEO_LOCALE_TEST__.patchRealm(globalThis, 'America/New_York')`, c);
  assert.equal(vm.runInContext('document.lastModified', c), '07/15/2024 08:34:56', 'Document.prototype.lastModified 应转成目标时区');
  assert.equal(vm.runInContext('Function.prototype.toString.call(Object.getOwnPropertyDescriptor(Document.prototype, "lastModified").get)', c), 'function get lastModified() { [native code] }');
  assert.throws(() => vm.runInContext('Object.getOwnPropertyDescriptor(Document.prototype, "lastModified").get.call({})', c), /Illegal invocation/);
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
    vm.runInContext(`__GEO_LOCALE_TEST__.patchRealm(globalThis, 'America/New_York')`, fc);
    const gto1880 = vm.runInContext('new Date(Date.UTC(1880, 0, 1, 12)).getTimezoneOffset()', fc);
    assert.ok(Math.abs(gto1880 - (296 + 2 / 60)) < 1e-9, `Chrome 156+ 1880 LMT 偏移应保留小数分钟，实际=${gto1880}`);
  }
  // 不篡改 Error.prepareStackTrace，保持自定义返回值与 Error 自有属性顺序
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
}

// 整体安装（不带 noInstall）：SPOOF 改时区与 Intl 默认 locale、不改 navigator.language；DIRECT 完全不打补丁
function installed(hostname) {
  const c = vm.createContext({ console, __GEO_LOCALE_TEST__: {}, location: { hostname }, Intl, BigInt });
  vm.runInContext(`globalThis.Navigator = class Navigator {
      get language() { return 'en-US'; }
      get languages() { return ['en-US', 'en']; }
    };
    var navigator = new Navigator();
    globalThis.Node = class Node { appendChild(x) { return x; } };
    globalThis.Element = class Element extends Node { get innerHTML() { return ''; } set innerHTML(_) {} };
    globalThis.HTMLIFrameElement = class HTMLIFrameElement { get contentWindow() { return null; } };
    globalThis.Worker = class Worker {};
    globalThis.__origDate = Date;
    globalThis.__origDTF = Intl.DateTimeFormat;
    globalThis.__origNF = Intl.NumberFormat;
    globalThis.__origFTS = Function.prototype.toString;
    globalThis.__origAppend = Node.prototype.appendChild;
    globalThis.__origInner = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML').set;
    globalThis.__origCW = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow').get;
    globalThis.__origWorker = Worker;`, c);
  vm.runInContext(read('src/cn-domains.js'), c);
  vm.runInContext(read('src/geo-locale.js'), c);
  return (expr) => vm.runInContext(expr, c);
}
{
  const spoof = installed('github.com');
  assert.equal(spoof('navigator.language'), 'en-US');
  assert.equal(spoof('navigator.languages.join()'), 'en-US,en');
  assert.equal(spoof('Intl.DateTimeFormat().resolvedOptions().timeZone'), 'America/New_York');
  assert.equal(spoof('Intl.NumberFormat !== __origNF'), true, 'SPOOF 应将 Intl.NumberFormat 默认 locale 统一为 en-US');
  assert.equal(spoof('Function.prototype.toString.call(Intl.NumberFormat)'), 'function NumberFormat() { [native code] }');
  assert.equal(spoof('Intl.NumberFormat.name'), 'NumberFormat');
  assert.equal(spoof('new Intl.DateTimeFormat("zh-CN").resolvedOptions().locale'), 'zh-CN');
  assert.equal(spoof('new Intl.DateTimeFormat([]).resolvedOptions().locale'), 'en-US');
  assert.equal(spoof('new Date(1.7e12).toLocaleString("zh-CN")'), '2023/11/14 17:13:20');
  assert.equal(spoof('Node.prototype.appendChild === __origAppend'), true, 'SPOOF 不应改写 DOM 插入方法');
  assert.equal(spoof('Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML").set === __origInner'), true, 'SPOOF 不应改写 innerHTML');
  assert.equal(spoof('Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "contentWindow").get === __origCW'), true, 'SPOOF 不应改写 contentWindow');
  assert.equal(spoof('Worker === __origWorker'), true, 'SPOOF 不应改写 Worker');
  assert.equal(spoof('new Date(1.7e12).toLocaleString("en-US")'), '11/14/2023, 5:13:20 PM');
  assert.equal(spoof('new Date(1.7e12).toLocaleString("de-DE")'), '14.11.2023, 17:13:20');
  assert.equal(spoof('Intl.DateTimeFormat.supportedLocalesOf(["en-US", "zh-CN"]).join()'), 'en-US,zh-CN');
  assert.equal(spoof('Function.prototype.toString.call(Date.prototype.toLocaleString)'), 'function toLocaleString() { [native code] }');

  const direct = installed('www.baidu.com');
  assert.equal(direct('Date === __origDate'), true, 'DIRECT 不应改写 Date');
  assert.equal(direct('Intl.DateTimeFormat === __origDTF'), true, 'DIRECT 不应改写 Intl.DateTimeFormat');
  assert.equal(direct('Intl.NumberFormat === __origNF'), true, 'DIRECT 不应改写 Intl.NumberFormat');
  assert.equal(direct('Function.prototype.toString === __origFTS'), true, 'DIRECT 不应改写 Function.prototype.toString');
  assert.equal(direct('Intl.DateTimeFormat().resolvedOptions().timeZone'), Intl.DateTimeFormat().resolvedOptions().timeZone);

  // 中文宿主子进程（各页面用 vm 独立内置 Date/Intl，不共享宿主 Intl）：
  // SPOOF 默认 locale 统一为 en-US、显式 locale 与非法输入行为保留、navigator.language 不动；DIRECT 完全零侵入
  const zhCheck = spawnSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm');
    assert.equal(new Intl.NumberFormat().resolvedOptions().locale, 'zh-CN');
    const read = (p) => fs.readFileSync(${JSON.stringify(root)} + '/' + p, 'utf8');
    const mkPage = (hostname) => {
      const c = vm.createContext({ console, __GEO_LOCALE_TEST__: {}, location: { hostname } });
      vm.runInContext(\`
        globalThis.navigator = { language: 'zh-CN', languages: ['zh-CN', 'zh'] };
        globalThis.__origDate = Date;
        globalThis.__origDTF = Intl.DateTimeFormat;
        globalThis.__origNF = Intl.NumberFormat;
        globalThis.__origCollator = Intl.Collator;
        globalThis.__origLocale = Intl.Locale;
        globalThis.__origFTS = Function.prototype.toString;
      \`, c);
      vm.runInContext(read('src/cn-domains.js'), c);
      vm.runInContext(read('src/geo-locale.js'), c);
      return (e) => vm.runInContext(e, c);
    };
    const run = mkPage('github.com');
    assert.equal(run('navigator.language'), 'zh-CN');
    assert.equal(run('navigator.languages.join()'), 'zh-CN,zh');
    assert.equal(run('Intl.DateTimeFormat().resolvedOptions().timeZone'), 'America/New_York');
    assert.equal(run('Intl.DateTimeFormat().resolvedOptions().locale'), 'en-US');
    assert.equal(run('Intl.NumberFormat().resolvedOptions().locale'), 'en-US');
    assert.equal(run(\`['DateTimeFormat','NumberFormat','Collator','PluralRules','RelativeTimeFormat','ListFormat','Segmenter','DurationFormat'].map(n => new Intl[n]().resolvedOptions().locale).join(',')\`), 'en-US,en-US,en-US,en-US,en-US,en-US,en-US,en-US');
    // PluralRules：默认 locale 的 resolvedOptions().locale 与原生 DefaultLocale 一致；显式 locale 的 CLDR 回退保持原生
    assert.equal(run(\`new Intl.PluralRules().select(1)\`), 'one');
    assert.equal(run(\`new Intl.PluralRules('en-US').resolvedOptions().locale\`), new Intl.PluralRules('en-US').resolvedOptions().locale);
    assert.equal(run(\`new Intl.PluralRules('zh-CN').resolvedOptions().locale\`), new Intl.PluralRules('zh-CN').resolvedOptions().locale);
    assert.equal(run(\`Object.getOwnPropertyNames(Object.getOwnPropertyDescriptor(Intl.PluralRules.prototype, 'resolvedOptions').value).join(',')\`), 'length,name');
    // 不用 new 调用：原生允许的 DateTimeFormat / NumberFormat / Collator 返回实例，其余抛原生 TypeError
    assert.equal(run(\`Intl.DateTimeFormat().resolvedOptions().timeZone\`), 'America/New_York');
    assert.equal(run(\`Intl.NumberFormat().resolvedOptions().locale\`), 'en-US');
    assert.equal(run(\`Intl.Collator().resolvedOptions().locale\`), 'en-US');
    for (const n of ['PluralRules', 'RelativeTimeFormat', 'ListFormat', 'DisplayNames', 'Segmenter', 'DurationFormat']) {
      assert.equal(run(\`(() => { try { Intl.\${n}(); return 'no-throw'; } catch (e) { return e instanceof TypeError ? 'TypeError' : e.name; } })()\`), 'TypeError', n);
      assert.equal(run(\`(() => { try { Intl.\${n}(''); return 'no-throw'; } catch (e) { return e instanceof TypeError ? 'TypeError' : e.name; } })()\`), 'TypeError', n + ' bad locale without new');
    }
    assert.equal(run(\`new Intl.DisplayNames(undefined, { type: 'region' }).of('US')\`), 'United States');
    assert.equal(run(\`[undefined, [], {}, { length: 0 }, [,]].map(l => new Intl.DateTimeFormat(l).resolvedOptions().locale).join(',')\`), 'en-US,en-US,en-US,en-US,en-US');
    assert.equal(run(\`new Intl.NumberFormat([]).resolvedOptions().locale\`), 'en-US');
    // 显式 locale（含 Intl.Locale、数组、非 en-US）原样保留
    assert.equal(run(\`new Intl.DateTimeFormat('zh-CN').resolvedOptions().locale\`), 'zh-CN');
    assert.equal(run(\`new Intl.DateTimeFormat(['zh-CN']).resolvedOptions().locale\`), 'zh-CN');
    assert.equal(run(\`new Intl.DateTimeFormat(new Intl.Locale('zh-CN')).resolvedOptions().locale\`), 'zh-CN');
    assert.equal(run(\`new Intl.NumberFormat('zh-CN').resolvedOptions().locale\`), 'zh-CN');
    assert.equal(run(\`new Intl.Collator('zh-CN').resolvedOptions().locale\`), 'zh-CN');
    assert.equal(run(\`new Intl.DisplayNames('zh-CN', { type: 'region' }).of('US')\`), '美国');
    // 非法 locale 报错与原生一致
    assert.equal(run(\`(() => { try { new Intl.NumberFormat(''); return 'no-throw'; } catch (e) { return e.name + ': ' + e.message; } })()\`), 'RangeError: Incorrect locale information provided');
    assert.equal(run(\`(() => { try { new Intl.DateTimeFormat(null); return 'no-throw'; } catch (e) { return e.name; } })()\`), 'TypeError');
    assert.equal(run(\`[undefined] && (() => { try { new Intl.DateTimeFormat([undefined]); return 'no-throw'; } catch (e) { return e.name; } })()\`), 'TypeError');
    // locales getter 只求值一次（不因预检再传原对象给原生而读两次）
    assert.equal(run(\`(() => { let n = 0; const loc = new Intl.NumberFormat({ length: 1, get 0() { n++; return 'de-DE'; } }).resolvedOptions().locale; return n + ':' + loc; })()\`), '1:de-DE');
    assert.equal(run(\`(() => { let n = 0; const loc = new Intl.PluralRules({ length: 1, get 0() { n++; return 'de-DE'; } }).resolvedOptions().locale; return n + ':' + loc; })()\`), '1:de');
    // Date.toLocale* 默认走 en-US + 目标时区；Invalid Date 与非法 receiver 优先于 locales 校验；Date.toString 时区全称也是英文
    for (const m of ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString']) {
      assert.equal(run(\`new Date(NaN).\${m}('')\`), 'Invalid Date', m + ' NaN empty locale');
      assert.equal(run(\`new Date(NaN).\${m}(null)\`), 'Invalid Date', m + ' NaN null locale');
      assert.equal(run(\`(() => { try { Date.prototype.\${m}.call({}, ''); return 'no-throw'; } catch (e) { return e.name + ': ' + e.message; } })()\`), \`TypeError: Method Date.prototype.\${m} called on incompatible receiver #<Object>\`, m + ' badThis + badLocale');
    }
    assert.equal(run('new Date(1.7e12).toString()'), 'Tue Nov 14 2023 17:13:20 GMT-0500 (Eastern Standard Time)');
    assert.equal(run('new Date(Date.UTC(2024, 6, 15, 12)).toString()'), 'Mon Jul 15 2024 08:00:00 GMT-0400 (Eastern Daylight Time)');
    assert.equal(run('new Date(1.7e12).toLocaleString()'), '11/14/2023, 5:13:20 PM');
    assert.equal(run('new Date(1.7e12).toLocaleDateString()'), '11/14/2023');
    assert.equal(run('new Date(1.7e12).toLocaleTimeString()'), '5:13:20 PM');
    assert.equal(run('new Date(1.7e12).toLocaleString([])'), '11/14/2023, 5:13:20 PM');
    assert.equal(run('new Date(1.7e12).toLocaleString("zh-CN")'), '2023/11/14 17:13:20');
    assert.equal(run('new Date(1.7e12).toLocaleString(undefined, { timeZone: "UTC" })'), '11/14/2023, 10:13:20 PM');
    // 原生形状伪装；不包装 Locale / getCanonicalLocales
    assert.equal(run('Intl.NumberFormat.name'), 'NumberFormat');
    assert.equal(run('Intl.Collator.name'), 'Collator');
    assert.equal(run('Function.prototype.toString.call(Intl.NumberFormat)'), 'function NumberFormat() { [native code] }');
    assert.equal(run('Function.prototype.toString.call(Intl.DateTimeFormat)'), 'function DateTimeFormat() { [native code] }');
    assert.equal(run('Intl.NumberFormat instanceof Function'), true);
    assert.equal(run('Object.getPrototypeOf(Intl.NumberFormat) === Object.getPrototypeOf(__origNF)'), true);
    assert.equal(run('Intl.Locale === __origLocale'), true);
    assert.equal(run('JSON.stringify(Intl.getCanonicalLocales())'), '[]');
    assert.equal(run(\`(() => { try { new Intl.Locale(undefined); return 'no-throw'; } catch (e) { return e.name; } })()\`), 'TypeError');
    // DIRECT 完全零侵入（独立 realm 原生引用逐一比对）
    const d = mkPage('www.baidu.com');
    for (const expr of ['Date === __origDate', 'Intl.DateTimeFormat === __origDTF', 'Intl.NumberFormat === __origNF', 'Intl.Collator === __origCollator', 'Function.prototype.toString === __origFTS']) {
      assert.equal(d(expr), true, 'DIRECT 不应改写: ' + expr);
    }
    assert.equal(d('Intl.DateTimeFormat().resolvedOptions().locale'), 'zh-CN');
    assert.equal(d('Intl.NumberFormat().resolvedOptions().locale'), 'zh-CN');
    // patchRealm 显式传空 locale 时不包装 NumberFormat / PluralRules 等其他 Intl 构造器
    {
      const c2 = vm.createContext({ console, __GEO_LOCALE_TEST__: { noInstall: true }, location: { hostname: 'github.com' } });
      vm.runInContext('globalThis.__origNF = Intl.NumberFormat; globalThis.__origPR = Intl.PluralRules;', c2);
      vm.runInContext(read('src/geo-locale.js'), c2);
      vm.runInContext("__GEO_LOCALE_TEST__.patchRealm(globalThis, 'America/New_York', '')", c2);
      assert.equal(vm.runInContext('Intl.NumberFormat === __origNF && Intl.PluralRules === __origPR', c2), true);
      assert.equal(vm.runInContext('Intl.DateTimeFormat().resolvedOptions().timeZone', c2), 'America/New_York');
      assert.equal(vm.runInContext('Intl.DateTimeFormat().resolvedOptions().locale', c2), 'zh-CN');
    }
  `], { env: { ...process.env, LC_ALL: 'zh_CN.UTF-8' }, encoding: 'utf8' });
  assert.equal(zhCheck.status, 0, zhCheck.stderr);
  console.log('SPOOF / DIRECT 整体安装检查通过');
}

// 时区补丁：期望值是补丁在 Chrome 里与原生逐字核对过的输出（见 src/geo-locale.js 末尾「已知限制」3），改 Date 相关代码后用它防回归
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
  const r = realm(tz);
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

// manifest.json：零敏感权限；geo-locale 走 all_frames、status 仅顶层；排除 Cloudflare Turnstile、不排除 google.com
{
  const manifest = JSON.parse(read('manifest.json'));
  assert.equal('permissions' in manifest, false);
  assert.equal('host_permissions' in manifest, false);
  assert.equal('declarative_net_request' in manifest, false);
  assert.equal(manifest.content_scripts.length, 2);
  assert.equal(manifest.content_scripts[0].all_frames, true);
  assert.equal(manifest.content_scripts[0].world, 'MAIN');
  assert.equal(Boolean(manifest.content_scripts[1].all_frames), false, 'status.js 仅顶层运行，不需要 all_frames');
  for (const cs of manifest.content_scripts) {
    assert.equal(Array.isArray(cs.exclude_matches) && cs.exclude_matches.includes('*://*.challenges.cloudflare.com/*'), true,
      `${cs.js.join(',')} 应排除 challenges.cloudflare.com`);
    assert.equal(cs.exclude_matches.some(p => /google\.com/i.test(p)), false, '不应排除 google.com');
  }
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

// status.js：预渲染延迟上报、仅 bfcache(persisted) 重报、上下文失效后摘除监听、子 frame 静默退出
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
    sendMessage: (m) => { sent.push(m); return Promise.resolve(); },
  };
  const sCtx = vm.createContext({
    window: win, document: doc, chrome: { runtime }, CustomEvent: MockCE,
  });
  doc.addEventListener('v8m2qk7r.q', () => doc.dispatchEvent(new MockCE('v8m2qk7r.r', { detail: '🇺🇸 ok' })));
  vm.runInContext(read('src/status.js'), sCtx);
  await flush();
  assert.equal(sent.length, 0, 'prerendering 期间不应上报图标');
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

  // 子 frame 直接退出，不挂监听也不发消息
  const subSent = [];
  const subWin = Object.assign(mkTarget(), { top: win });
  const subDoc = mkTarget();
  vm.runInContext(read('src/status.js'), vm.createContext({
    window: subWin, document: subDoc, CustomEvent: MockCE,
    chrome: { runtime: { id: 'ext-id', sendMessage: (m) => { subSent.push(m); return Promise.resolve(); } } },
  }));
  assert.equal(subSent.length, 0);
  assert.equal(subDoc._map.size, 0);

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
  assert.equal(lateDoc._map.get('DOMContentLoaded').size, 1);
  lateDoc.dispatchEvent(new MockCE('v8m2qk7r.r', { detail: '🇨🇳 late', cancelable: true }));
  assert.deepEqual(lateSent, ['🇨🇳 late']);
  assert.equal((lateDoc._map.get('v8m2qk7r.r') || new Set()).size, 0, '收到状态后应清理 STATUS_RES 监听');
  assert.equal(lateDoc._map.get('DOMContentLoaded').size, 0, '收到状态后应清理 dropStatus 监听');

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
  console.log('status.js 生命周期重报检查通过');
}

console.log('全部通过');

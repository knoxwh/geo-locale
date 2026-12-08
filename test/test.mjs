// 用法：node test/test.mjs
// 1. 在 vm 里加载域名表、用户规则模板 src/user-rules.example.js 和主脚本（不打补丁），检查若干主机名的判定和命中规则；
// 2. 检查域名表和用户规则的全局变量被主脚本取走后删掉；
// 3. 在独立的 vm 环境里检查语言补丁（DIRECT）和只改时区（SPOOF）时语言不动；
// 4. 检查 rules/zh-accept-language.json（如已生成）与 src/user-rules.js + 内置规则 + 国内域名表生成的一致。
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { buildRuleset, directDomains } from '../scripts/gen-rules.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (f) => readFileSync(root + f, 'utf8');

const ctx = vm.createContext({ console, __FAKE_TZ_TEST__: { noInstall: true }, location: { hostname: 'x' }, Intl, BigInt });
vm.runInContext(read('src/cn-domains.js'), ctx);
vm.runInContext(read('src/user-rules.example.js'), ctx);
vm.runInContext(read('src/fake-timezone.js'), ctx);
const T = ctx.__FAKE_TZ_TEST__;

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
assert.equal(typeof ctx.FAKE_TZ_USER_RULES, 'undefined', 'FAKE_TZ_USER_RULES 应已从全局删除');

// 语言补丁：vm 环境有自己的内置对象，补丁不会影响本进程
function realm(tz, langs) {
  const c = vm.createContext({ __FAKE_TZ_TEST__: { noInstall: true }, location: { hostname: 'x' } });
  vm.runInContext(`globalThis.Navigator = class Navigator { get language() { return 'en-US'; } get languages() { return ['en-US', 'en']; } };
    var navigator = new Navigator();`, c);
  vm.runInContext(read('src/fake-timezone.js'), c);
  vm.runInContext(`__FAKE_TZ_TEST__.patchRealm(globalThis, ${JSON.stringify(tz)}, undefined, ${JSON.stringify(langs)})`, c);
  return (expr) => vm.runInContext(expr, c);
}
const zh = realm(null, ['zh-CN', 'zh']);
assert.equal(zh('navigator.language'), 'zh-CN');
assert.equal(zh('navigator.languages.join()'), 'zh-CN,zh');
assert.equal(zh('Object.isFrozen(navigator.languages) && navigator.languages === navigator.languages'), true);
assert.equal(zh('new Intl.DateTimeFormat().resolvedOptions().locale'), 'zh-CN');
assert.equal(zh('Intl.NumberFormat().resolvedOptions().locale'), 'zh-CN'); // 不带 new 也行
assert.equal(zh('new Intl.Collator().resolvedOptions().locale'), 'zh-CN');
assert.equal(zh('new Intl.NumberFormat("en-US").resolvedOptions().locale'), 'en-US'); // 显式传了的不动
assert.equal(zh('new Date(0).toLocaleDateString("en-US", { timeZone: "UTC" })'), '1/1/1970');
assert.equal(zh('new Date(0).toLocaleDateString(undefined, { timeZone: "UTC" })'), '1970/1/1');
assert.equal(zh('(1234.5).toLocaleString()'), new Intl.NumberFormat('zh-CN').format(1234.5));
assert.equal(zh('Intl.DateTimeFormat().resolvedOptions().timeZone'), Intl.DateTimeFormat().resolvedOptions().timeZone); // 时区不动
assert.equal(zh('Function.prototype.toString.call(Intl.NumberFormat)'), 'function NumberFormat() { [native code] }');
assert.equal(zh('String(Object.getOwnPropertyDescriptor(Navigator.prototype, "language").get)'), 'function get language() { [native code] }');
assert.equal(zh('Intl.DisplayNames.length'), 2);
assert.equal(zh('"a".localeCompare.length'), 1);
assert.equal(zh('try { Intl.PluralRules(); "no error" } catch (e) { e instanceof TypeError }'), true);
const us = realm('America/New_York', null);
assert.equal(us('navigator.language'), 'en-US'); // SPOOF 只改时区
assert.equal(us('Intl.DateTimeFormat().resolvedOptions().timeZone'), 'America/New_York');
console.log('语言补丁检查通过');

if (existsSync(root + 'rules/zh-accept-language.json')) {
  assert.deepEqual(JSON.parse(read('rules/zh-accept-language.json')), buildRuleset(directDomains()),
    'rules/zh-accept-language.json 过期，运行 node scripts/gen-rules.mjs');
  console.log('rules/zh-accept-language.json 与规则一致');
} else {
  console.log('rules/zh-accept-language.json 未生成，跳过一致性检查（运行 node scripts/gen-rules.mjs）');
}
console.log('全部通过');

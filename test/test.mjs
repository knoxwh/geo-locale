// 用法：node test/test.mjs
// 1. 在 vm 里加载域名表、用户规则模板 src/user-rules.example.js 和主脚本（不打补丁），检查若干主机名的判定和命中规则；
// 2. 检查 manifest.json（如已生成）的 exclude_matches 与 src/user-rules.js + 内置规则生成的一致；
// 3. 检查域名表和用户规则的全局变量被主脚本取走后删掉。
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { generateExcludes } from '../scripts/gen-excludes.mjs';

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

if (existsSync(root + 'manifest.json')) {
  const manifest = JSON.parse(read('manifest.json'));
  const expected = generateExcludes();
  for (const cs of manifest.content_scripts) {
    assert.deepEqual(cs.exclude_matches, expected, 'manifest.json 的 exclude_matches 过期，运行 node scripts/gen-excludes.mjs');
  }
  console.log('exclude_matches', expected.length, '条，与规则一致');
} else {
  console.log('manifest.json 未生成，跳过一致性检查（运行 node scripts/gen-excludes.mjs）');
}
console.log('全部通过');

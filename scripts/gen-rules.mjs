#!/usr/bin/env node
// 用法：node scripts/gen-rules.mjs
// 1. src/user-rules.js 不存在时，从 src/user-rules.example.js 复制一份；
// 2. 生成 rules/zh-accept-language.json（declarativeNetRequest 静态规则，不进 git）：
//    请求的域名命中「国内域名表 + src/user-rules.js 和 src/fake-timezone.js 里手写的 DIRECT 规则」时，
//    把 Accept-Language 改成 zh-CN。requestDomains 同时匹配子域，所以 DOMAIN-SUFFIX 直接放进去；
//    DOMAIN 也会连带子域。网段、DOMAIN-KEYWORD、DOMAIN-REGEX 写不进 requestDomains，不改请求头。
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = fileURLToPath(new URL('..', import.meta.url));
export const ACCEPT_LANGUAGE = 'zh-CN,zh;q=0.9';
const RESOURCE_TYPES = ['main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object',
  'xmlhttprequest', 'ping', 'csp_report', 'media', 'websocket', 'webtransport', 'webbundle', 'other'];

/** 直连域名：国内域名表 + 手写 DIRECT 规则里能写成域名的部分 */
export function directDomains(userRulesFile = 'src/user-rules.js') {
  const T = { noInstall: true };
  const ctx = vm.createContext({ console, __FAKE_TZ_TEST__: T, location: { hostname: '' }, Intl, BigInt });
  vm.runInContext(readFileSync(root + 'src/cn-domains.js', 'utf8'), ctx);
  const cn = ctx.CN_DOMAINS;
  vm.runInContext(readFileSync(root + userRulesFile, 'utf8'), ctx);
  vm.runInContext(readFileSync(root + 'src/fake-timezone.js', 'utf8'), ctx);

  const out = new Set();
  for (const r of T.COMPILED_RULES) {
    if (r.policy.mode !== 'DIRECT') continue;
    const value = r.source.split(',')[1];
    if (r.type === 'DOMAIN-SUFFIX' || r.type === 'DOMAIN') out.add(value.toLowerCase().replace(/^\.+/, ''));
    else if (r.type === 'IP-CIDR' && value.endsWith('/32')) out.add(value.slice(0, -3));
  }
  for (const list of Object.values(cn)) for (const d of list.split('\n')) if (d) out.add(d);
  return [...out].sort();
}

export function buildRuleset(domains) {
  return [{
    id: 1,
    priority: 1,
    action: { type: 'modifyHeaders', requestHeaders: [{ header: 'accept-language', operation: 'set', value: ACCEPT_LANGUAGE }] },
    condition: { requestDomains: domains, resourceTypes: RESOURCE_TYPES },
  }];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!existsSync(root + 'src/user-rules.js')) {
    copyFileSync(root + 'src/user-rules.example.js', root + 'src/user-rules.js');
    console.log('src/user-rules.js 不存在，已从 src/user-rules.example.js 复制');
  }
  const domains = directDomains();
  mkdirSync(root + 'rules', { recursive: true });
  writeFileSync(root + 'rules/zh-accept-language.json', JSON.stringify(buildRuleset(domains)) + '\n');
  console.log(`写入 rules/zh-accept-language.json: ${domains.length} 个域名`);
}

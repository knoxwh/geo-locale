#!/usr/bin/env node
// 用法：node scripts/gen-rules.mjs
// 1. src/user-rules.js 不存在时，从 src/user-rules.example.js 复制一份；
// 2. 生成 rules/zh-accept-language.json（declarativeNetRequest 静态规则，不进 git）：
//    请求的域名命中「国内域名表 + src/user-rules.js 和 src/geo-locale.js 里手写的 DIRECT 规则」时，
//    把 Accept-Language 改成 zh-CN。requestDomains / excludedRequestDomains 同时匹配子域：
//    - DOMAIN-SUFFIX 与单 IP 的 DIRECT / SPOOF 按规则顺序分段生成（前置 SPOOF 只排除其后的 DIRECT）；
//    - 精确 DOMAIN 的 DIRECT 也会连带子域；精确 DOMAIN 的 SPOOF 不写入排除列表（避免误伤全部子域）；
//    - 网段、DOMAIN-KEYWORD、DOMAIN-REGEX 写不进 requestDomains，不改请求头。
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = fileURLToPath(new URL('..', import.meta.url));
export const ACCEPT_LANGUAGE = 'zh-CN,zh;q=0.9';
const RESOURCE_TYPES = ['main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object',
  'xmlhttprequest', 'ping', 'csp_report', 'media', 'websocket', 'webtransport', 'webbundle', 'other'];

const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
function ruleDomain(r, includeExactDomain) {
  const value = (r.source.split(',')[1] || '').trim();
  if (r.type === 'DOMAIN-SUFFIX' || (includeExactDomain && r.type === 'DOMAIN')) {
    return value.toLowerCase().replace(/^\.+|\.+$/g, '');
  }
  if (r.type === 'IP-CIDR') {
    if (value.endsWith('/32')) return value.slice(0, -3);
    if (IPV4_RE.test(value)) return value;
  }
  return null;
}

function coveredBy(d, set) {
  if (!set.size) return false;
  if (IPV4_RE.test(d)) return set.has(d);
  for (let i = 0; ;) {
    if (set.has(d.slice(i))) return true;
    const dot = d.indexOf('.', i);
    if (dot < 0) return false;
    i = dot + 1;
  }
}

/** 按规则顺序分段收集 DNR 规则组：前置 SPOOF 只排除排在它后面的 DIRECT / GEOSITE */
export function collectRuleGroups(userRulesFile = 'src/user-rules.js', userRules = null) {
  const T = { noInstall: true };
  const ctx = vm.createContext({ console, __GEO_LOCALE_TEST__: T, location: { hostname: '' }, Intl, BigInt });
  vm.runInContext(readFileSync(root + 'src/cn-domains.js', 'utf8'), ctx);
  const cn = ctx.CN_DOMAINS;
  if (userRules) ctx.GEO_LOCALE_USER_RULES = userRules;
  else vm.runInContext(readFileSync(root + userRulesFile, 'utf8'), ctx);
  vm.runInContext(readFileSync(root + 'src/geo-locale.js', 'utf8'), ctx);

  const groups = [];
  const spoof = new Set();
  let cur = null;
  const addDirect = (d) => {
    if (!d || coveredBy(d, spoof)) return;
    if (!cur) { cur = { include: new Set(), spoof: new Set(spoof) }; groups.push(cur); }
    cur.include.add(d);
  };

  for (const r of T.COMPILED_RULES) {
    if (r.type === 'MATCH') break;
    if (r.policy.mode === 'DIRECT') {
      if (r.type === 'GEOSITE') {
        for (const list of Object.values(cn)) for (const d of list.split(' ')) addDirect(d);
      } else {
        addDirect(ruleDomain(r, true));
      }
    } else if (r.policy.mode === 'SPOOF') {
      const d = ruleDomain(r, false);
      if (d && !coveredBy(d, spoof)) { spoof.add(d); cur = null; }
    }
  }

  return groups.map(({ include, spoof: s }) => {
    const exclude = [];
    for (const d of s) if (coveredBy(d, include)) exclude.push(d);
    return { requestDomains: [...include].sort(), excludedRequestDomains: exclude.sort() };
  });
}

export function buildRuleset(groups) {
  return groups.map(({ requestDomains, excludedRequestDomains = [] }, i) => {
    const condition = { requestDomains, resourceTypes: RESOURCE_TYPES };
    if (excludedRequestDomains.length) condition.excludedRequestDomains = excludedRequestDomains;
    return {
      id: i + 1,
      priority: groups.length - i,
      action: { type: 'modifyHeaders', requestHeaders: [{ header: 'accept-language', operation: 'set', value: ACCEPT_LANGUAGE }] },
      condition,
    };
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!existsSync(root + 'src/user-rules.js')) {
    copyFileSync(root + 'src/user-rules.example.js', root + 'src/user-rules.js');
    console.log('src/user-rules.js 不存在，已从 src/user-rules.example.js 复制');
  }
  const groups = collectRuleGroups();
  const ruleset = buildRuleset(groups);
  mkdirSync(root + 'rules', { recursive: true });
  writeFileSync(root + 'rules/zh-accept-language.json', JSON.stringify(ruleset) + '\n');
  const totalDomains = groups.reduce((n, g) => n + g.requestDomains.length, 0);
  const totalExcl = groups.reduce((n, g) => n + g.excludedRequestDomains.length, 0);
  const meta = `${ruleset.length > 1 ? `${ruleset.length} 条规则，` : ''}${totalDomains} 个域名${totalExcl ? `，排除 ${totalExcl} 个 SPOOF 覆盖域名` : ''}`;
  console.log(`写入 rules/zh-accept-language.json: ${meta}`);
}

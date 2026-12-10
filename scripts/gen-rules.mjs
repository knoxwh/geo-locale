#!/usr/bin/env node
// 用法：node scripts/gen-rules.mjs
// 1. src/user-rules.js 不存在时，从 src/user-rules.example.js 复制一份；
// 2. 生成 rules/accept-language.json（declarativeNetRequest 静态规则，不进 git）：
//    请求的域名命中「国内域名表 + src/user-rules.js 和 src/geo-locale.js 里手写的 DIRECT 规则」时，
//    把 Accept-Language 改成 zh-CN；其余请求（兜底的最低优先级一条）改成 en-US，
//    但 IP 地址、单标签主机名（见 FOREIGN_HOST_RE）与 EXCLUDED_DOMAINS 除外，它们保持浏览器自己的值。
//    requestDomains / excludedRequestDomains 同时匹配子域：
//    - DOMAIN-SUFFIX 与单 IP 的 DIRECT / SPOOF 按规则顺序分段生成（前置 SPOOF 只排除其后的 DIRECT）；
//    - 精确 DOMAIN 的 DIRECT 也会连带子域；精确 DOMAIN 的 SPOOF 不写入排除列表（避免误伤全部子域）；
//    - 网段、DOMAIN-KEYWORD、DOMAIN-REGEX 写不进 requestDomains：命中的 IP / 单标签主机保持原样，
//      命中的普通域名只能落到兜底的 en-US。
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = fileURLToPath(new URL('..', import.meta.url));
export const ACCEPT_LANGUAGE_ZH = 'zh-CN,zh;q=0.9';
export const ACCEPT_LANGUAGE_EN = 'en-US,en;q=0.9';
// 兜底规则只匹配「带点、且最后一段以字母开头」的主机名：排除 IPv4 / IPv6 字面量（最后一段是数字或带 [）和
// 单标签主机（无点），让它们保持浏览器默认值（内置规则把私网 IP 和单标签主机归为 DIRECT，DNR 表达不了；公网 IP 也会一并保持原值）。
// URL 已被 Chrome 规范化（主机小写、punycode），所以这里不必考虑大写和 IDN。
const FOREIGN_HOST_RE = '^[a-z][a-z0-9+.-]*://([^/?#@]*@)?[^/?#:@\\[]*\\.[a-z][a-z0-9-]*\\.?(:[0-9]+)?([/?#]|$)';
// 与 manifest.json 的 exclude_matches 保持一致：Cloudflare Turnstile 验证框强制 Trusted Types 白名单，
// 扩展不注入该帧；这里同步从 en-US 兜底排除，使其请求头 Accept-Language 与未补丁的 navigator.language 一致。
const EXCLUDED_DOMAINS = ['challenges.cloudflare.com'];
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

const setAcceptLanguage = (value) => ({ type: 'modifyHeaders', requestHeaders: [{ header: 'accept-language', operation: 'set', value }] });

/** zh-CN 规则按分段顺序排，越靠前优先级越高；最后一条 en-US 兜底规则优先级最低（1），已被 zh-CN 改过的请求头不会再被它改 */
export function buildRuleset(groups) {
  const rules = groups.map(({ requestDomains, excludedRequestDomains = [] }, i) => {
    const condition = { requestDomains, resourceTypes: RESOURCE_TYPES };
    if (excludedRequestDomains.length) condition.excludedRequestDomains = excludedRequestDomains;
    return { id: i + 1, priority: groups.length - i + 1, action: setAcceptLanguage(ACCEPT_LANGUAGE_ZH), condition };
  });
  rules.push({
    id: groups.length + 1, priority: 1, action: setAcceptLanguage(ACCEPT_LANGUAGE_EN),
    condition: { regexFilter: FOREIGN_HOST_RE, excludedRequestDomains: EXCLUDED_DOMAINS, resourceTypes: RESOURCE_TYPES },
  });
  return rules;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!existsSync(root + 'src/user-rules.js')) {
    copyFileSync(root + 'src/user-rules.example.js', root + 'src/user-rules.js');
    console.log('src/user-rules.js 不存在，已从 src/user-rules.example.js 复制');
  }
  const groups = collectRuleGroups();
  const ruleset = buildRuleset(groups);
  mkdirSync(root + 'rules', { recursive: true });
  writeFileSync(root + 'rules/accept-language.json', JSON.stringify(ruleset) + '\n');
  const totalDomains = groups.reduce((n, g) => n + g.requestDomains.length, 0);
  const totalExcl = groups.reduce((n, g) => n + g.excludedRequestDomains.length, 0);
  const meta = `${groups.length} 组 zh-CN 规则 + 1 条 en-US 兜底，${totalDomains} 个域名${totalExcl ? `，排除 ${totalExcl} 个 SPOOF 覆盖域名` : ''}`;
  console.log(`写入 rules/accept-language.json: ${meta}`);
}

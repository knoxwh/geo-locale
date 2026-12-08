#!/usr/bin/env node
// 用法：node scripts/gen-cn-domains.mjs [输出文件，默认 src/cn-domains.js] [源 URL 或本地文件]
// 从 Loyalsoldier clash-rules 的 direct.txt 生成 src/geo-locale.js 的 GEOSITE,cn 用的分桶域名表。
// 每个桶是一个字符串：域名之间、首尾各一个空格（主脚本用 includes(' 域名 ') 查）。
// 不用换行：字符串字面量里的 \n 转义会让 V8 解析慢近一倍；域名里不会出现空格，所以不会误匹配。
import { writeFileSync, readFileSync } from 'node:fs';

const OUT = process.argv[2] || 'src/cn-domains.js';
const SRC = process.argv[3] ||
  'https://raw.githubusercontent.com/Loyalsoldier/clash-rules/release/direct.txt';

const text = /^https?:/.test(SRC)
  ? await fetch(SRC).then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.text(); })
  : readFileSync(SRC, 'utf8');

const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?)(\.[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?)*$/;
const set = new Set();
for (const line of text.split(/\r?\n/)) {
  // 形如  - '+.example.com'  或  - 'a.example.com'（统一当后缀处理）
  const m = line.match(/^\s*-\s*['"]?([^'"\s#]+)['"]?\s*$/);
  if (!m) continue;
  let d = m[1].toLowerCase().replace(/^\+\./, '').replace(/^\./, '').replace(/\.$/, '');
  if (DOMAIN_RE.test(d)) set.add(d);
}
if (set.size === 0) throw new Error(`未从 ${SRC} 解析出任何有效域名，中止写入`);

// 桶键：倒数第二级标签的首字符；单级（如 cn）放 _tld
const bucketKey = d => {
  const parts = d.split('.');
  return parts.length < 2 ? '_tld' : parts[parts.length - 2][0];
};
const buckets = {};
for (const d of [...set].sort()) (buckets[bucketKey(d)] ||= []).push(d);

const keys = Object.keys(buckets).sort();
const body = keys.map(k => `  ${JSON.stringify(k)}: ${JSON.stringify(' ' + buckets[k].join(' ') + ' ')}`).join(',\n');
const out = `// 自动生成，勿手改。来源：${SRC}\n// 生成时间：${new Date().toISOString()}，共 ${set.size} 条，${keys.length} 个桶\nglobalThis.CN_DOMAINS = {\n${body}\n};\n`;
writeFileSync(OUT, out);
console.log(`写入 ${OUT}: ${set.size} 条域名, ${keys.length} 个桶, ${(Buffer.byteLength(out) / 1024 / 1024).toFixed(2)} MB`);

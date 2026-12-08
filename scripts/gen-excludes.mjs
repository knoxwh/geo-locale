#!/usr/bin/env node
// 用法：node scripts/gen-excludes.mjs
// 由 manifest.template.json 生成 manifest.json（不进 git），exclude_matches 来自 src/user-rules.js 和
// src/fake-timezone.js 手写的 DIRECT 规则（两个 content_scripts 共用一份）。src/user-rules.js 不存在时先从
// src/user-rules.example.js 复制一份。
// 这些站点上扩展根本不注入，工具栏角标也不显示；国内长尾域名仍由脚本内的 GEOSITE,cn 判断为直连。
// Chrome 的 match pattern 不写端口就匹配所有端口，*.x 也包含 x 本身，所以每条规则一个 pattern 就够。
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = fileURLToPath(new URL('..', import.meta.url));

export function generateExcludes(userRulesFile = 'src/user-rules.js') {
  const T = { noInstall: true };
  const ctx = vm.createContext({ console, __FAKE_TZ_TEST__: T, location: { hostname: '' }, Intl, BigInt });
  vm.runInContext(readFileSync(root + userRulesFile, 'utf8'), ctx);
  vm.runInContext(readFileSync(root + 'src/fake-timezone.js', 'utf8'), ctx);

  const out = ['*://localhost/*', '*://127.0.0.1/*']; // 原油猴脚本头部就有的两条
  for (const r of T.COMPILED_RULES) {
    if (r.policy.mode !== 'DIRECT') continue;
    const value = r.source.split(',')[1];
    if (r.type === 'DOMAIN-SUFFIX') out.push(`*://*.${value.toLowerCase().replace(/^\.+/, '')}/*`);
    else if (r.type === 'DOMAIN') out.push(`*://${value.toLowerCase()}/*`);
    else if (r.type === 'IP-CIDR' && value.endsWith('/32')) out.push(`*://${value.slice(0, -3)}/*`);
    else if (r.type === 'IP-CIDR6' && value.endsWith('/128')) out.push(`*://[${value.slice(0, -4)}]/*`);
    // 网段、DOMAIN-KEYWORD、DOMAIN-REGEX、GEOSITE 写不成 match pattern，留给脚本运行时判断
  }
  return [...new Set(out)];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!existsSync(root + 'src/user-rules.js')) {
    copyFileSync(root + 'src/user-rules.example.js', root + 'src/user-rules.js');
    console.log('src/user-rules.js 不存在，已从 src/user-rules.example.js 复制');
  }
  const manifest = JSON.parse(readFileSync(root + 'manifest.template.json', 'utf8'));
  const excludes = generateExcludes();
  for (const cs of manifest.content_scripts) cs.exclude_matches = excludes;
  writeFileSync(root + 'manifest.json', JSON.stringify(manifest, null, 2) + '\n');
  console.log(`写入 manifest.json: ${excludes.length} 条 exclude_matches`);
}

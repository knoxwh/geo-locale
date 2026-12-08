// 用户自定义规则模板 / Template for your own rules.
// scripts/gen-excludes.mjs 在 src/user-rules.js 不存在时会复制本文件生成它；src/user-rules.js 不进 git。
// scripts/gen-excludes.mjs copies this file to src/user-rules.js if that file is missing; src/user-rules.js is git-ignored.
//
// 写法与 src/fake-timezone.js 里的 RULES 一样（Clash 风格：'类型,值,策略'），排在内置规则前面，先命中先生效。
// Same syntax as RULES in src/fake-timezone.js (Clash style: 'TYPE,value,POLICY'); checked before the built-in rules.
// 改完运行 / After editing run:  node scripts/gen-excludes.mjs  然后在 chrome://extensions 刷新扩展 / then reload the extension.
globalThis.FAKE_TZ_USER_RULES = [
  // 公司内网域名 / 网段，一律 DIRECT（不伪装）/ Company intranet domains and ranges: DIRECT (not spoofed)
  'DOMAIN-SUFFIX,corp-example.com,DIRECT',
  'DOMAIN,wiki.corp-example.com,DIRECT',
  'DOMAIN-KEYWORD,mycorp,DIRECT',
  'DOMAIN-REGEX,^(git|jira)\\d*\\.corp-example\\.com$,DIRECT',
  'IP-CIDR,10.20.0.0/16,DIRECT',

  // 其他自定义（强制伪装、或指定别的时区）/ Force spoofing, or use another timezone:
  //   'DOMAIN,claude.ai,SPOOF',
  //   'DOMAIN-SUFFIX,bbc.co.uk,SPOOF:Europe/London',
];

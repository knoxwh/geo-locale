// 用户自定义规则模板 / Template for your own rules.
// 首次安装时复制为 src/user-rules.js（src/user-rules.js 不进 git）：cp src/user-rules.example.js src/user-rules.js
// Copy to src/user-rules.js on first install (git-ignored): cp src/user-rules.example.js src/user-rules.js
//
// 写法与 src/geo-locale.js 里的 RULES 一样（Clash 风格：'类型,值,策略'），排在内置规则前面，先命中先生效。
// Same syntax as RULES in src/geo-locale.js (Clash style: 'TYPE,value,POLICY'); checked before the built-in rules.
// 改完后直接在 chrome://extensions 刷新扩展即可 / After editing, reload the extension in chrome://extensions.
globalThis.GEO_LOCALE_USER_RULES = [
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

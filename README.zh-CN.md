# geo-locale

[English](README.md) · **简体中文**

Chrome（MV3）扩展：按地区切换时区和语言，规则是 `src/geo-locale.js` 里的 Clash 风格规则
（`DOMAIN-SUFFIX`、`IP-CIDR`、`GEOSITE,cn`……`MATCH`）：

- **SPOOF**（其余站点）：网页读到的时区是 `America/New_York`，语言是 `en-US`（`navigator.language` 为 `en-US`，
  `navigator.languages` 为 `["en-US","en"]`，`Intl` / `toLocale*` 的默认语言同理），请求头带 `Accept-Language: en-US,en;q=0.9`，
  不管浏览器自己是什么语言。
- **DIRECT**（国内站点和公司内网）：时区不动；网页读到的语言是 `zh-CN`（`navigator.language(s)`、
  `Intl` / `toLocale*` 的默认语言），请求头带 `Accept-Language: zh-CN,zh;q=0.9`。

纯 JavaScript，无需构建。由油猴脚本 Fake Timezone v2.3 移植而来。

## 原理

- `src/geo-locale.js` 在页面主环境（`"world": "MAIN"`）、`document_start`、所有 frame 里运行，
  改的是页面真正的 `Date` / `Intl` / `navigator` / `Document.prototype.lastModified`。同源 iframe 和 SPOOF 站点的
  同源 / `blob:` / `data:` 专用 Worker（`PATCH_WORKERS`）也会补丁。已知限制见文件末尾。
- `src/cn-domains.js` 是打包进扩展的国内域名表（Loyalsoldier `direct.txt`，约 11 万条），供 `GEOSITE,cn` 使用。
  它紧挨着主脚本之前加载，主脚本取走后删掉这个全局变量。
- 自己的规则（公司内网等）写在 `src/user-rules.js`，不进 git，排在内置规则前面。
- `Accept-Language` 由 declarativeNetRequest 静态规则 `rules/accept-language.json`（不进 git，脚本生成）修改：
  `zh-CN,zh;q=0.9` 的规则，`requestDomains` 是国内域名表加上 DIRECT 的 `DOMAIN-SUFFIX` / `DOMAIN` / 单个 IP 规则（约 10.9 万条，Chrome 能接受）；
  外加一条优先级最低的兜底规则，给其余「带点、最后一段是字母」的主机设成 `en-US,en;q=0.9`。
  它按每个请求自己的域名判断，所以任何页面请求国内域名都是 `zh-CN`，请求其他域名都是 `en-US`，国内页面里请求国外第三方也一样。
  IP 地址和单标签主机名（`http://wiki/`）不改，仍是浏览器自己的请求头。网段、`DOMAIN-KEYWORD`、`DOMAIN-REGEX` 写不进规则：
  这类站点页面里的语言是 `zh-CN`，请求头对 IP 和单标签主机是浏览器原值，对普通域名则是 `en-US`。
- 限制：页面脚本改不了浏览器原生控件（`<input type="date">` 的显示格式）和浏览器界面的语言，它们跟随浏览器 / 系统设置；
  SPOOF 站点的专用 Worker 默认用 `blob:` 包装（`PATCH_WORKERS`），使其时区与语言跟页面一致；后台借助 `webRequest` 权限
  只读预检响应头里的强制 CSP / Trusted Types（并结合页面 `<meta>` CSP），受限站点会自动回退原生，避免扩展主动触发拦截报错
  （但页面自己的 Worker 调用若本来就会被 CSP 拦下，报错仍会记在扩展包装层头上；report-only 策略不会分析，仍可能发报告；
  被包装的同源 Worker 会还原 `self.location` 与 `importScripts` / `fetch` / `Request` / XHR / `WebSocket` / `EventSource` / `Worker`
  的相对 URL 解析，若脚本发生 HTTP 重定向仍按请求时的原 URL；可设 `PATCH_WORKERS = false` 关闭）；
  `challenges.cloudflare.com`（Cloudflare Turnstile）强制 Trusted Types 白名单导致无法包装其 Worker，
  已在 `manifest.json`（`exclude_matches`）与 `en-US` 请求头兜底规则中一并排除，避免验证框主线程与 Worker 语言不一致；
  `SharedWorker`、`ServiceWorker` 和嵌套 Worker 不处理。被包装的原生方法抛错时会从 `Error.stack` 剔除
  扩展及 Worker 补丁栈帧（不重发 `ErrorEvent`）；页面自定义 `Error.prepareStackTrace` 时会跳过清理，
  超过 V8 默认 10 帧上限的调用栈最多会少 3 帧，`data:` Worker 用户帧的 URL 仍含改写后的 `data:` 地址，
  浏览器控制台级归属（如页面自身在 Trusted Types 下写裸字符串到 `innerHTML`）仍可能指向扩展包装层。
- 工具栏图标按标签页变色：**蓝紫** = 已伪装，**红橙** = 直连，**琥珀** = 补丁失败，**灰色**（默认）= 没注入。不用文字角标，16px 下图案不会被挡。
  鼠标悬停可看主机名、命中规则和时区。`src/status.js`（隔离环境，所有 frame）通过 `CustomEvent` 桥接主环境脚本与 `src/background.js`：
  负责上报顶层页面状态给图标，并在 SPOOF frame 里转发后台用 `webRequest` 预检好的 CSP 判定结果。

## 安装

1. 运行 `node scripts/gen-rules.mjs`（`src/user-rules.js` 不存在时从 `src/user-rules.example.js` 复制一份，并生成 `rules/accept-language.json`）。
2. 打开 `chrome://extensions`，开启右上角「开发者模式」，点「加载已解压的扩展程序」，选择本目录。
3. 如果装了油猴脚本「Fake Timezone」「Fake Timezone 状态」，把它们停用，否则两边会重复补丁。
4. 刷新已打开的标签页。

## 修改规则

自己的规则写在 `src/user-rules.js`（模板 `src/user-rules.example.js`），内置规则是 `src/geo-locale.js` 里的 `RULES`。改完运行：

```sh
node scripts/gen-rules.mjs   # 重新生成 rules/accept-language.json
node test/test.mjs           # 规则和语言检查 + 请求头规则是否同步
```

再到 `chrome://extensions` 点一下本扩展的刷新按钮。

`node test/e2e-ab.mjs`（可选；需要 Node 22+ 和本机 Chrome，可用环境变量 `CHROME` 指定路径）会用临时的无头 Chrome
配置加载本扩展，把一组本地测试页的结果和「系统本身就在目标时区 / 语言」的原生 Chrome 逐项对比。只访问 127.0.0.1
（`--no-proxy-server` + `--host-resolver-rules`），不需要 npm 包，运行前要先跑过 `node scripts/gen-rules.mjs`。
加 `--perf` 输出耗时，`--verbose` 输出完整列表。

## 更新国内域名表

```sh
node scripts/gen-cn-domains.mjs                       # 下载 direct.txt，写入 src/cn-domains.js
node scripts/gen-cn-domains.mjs src/cn-domains.js ./direct.txt   # 或用本地文件
node scripts/gen-rules.mjs
```

需要 Node 18+。

## 许可证

[MIT](LICENSE)

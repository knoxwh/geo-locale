# fake-timezone

[English](README.md) · **简体中文**

Chrome（MV3）扩展：让网页读到的浏览器时区变成 `America/New_York`，国内站点和公司内网除外。
哪些站点伪装由 `src/fake-timezone.js` 里的 Clash 风格规则决定（`DOMAIN-SUFFIX`、`IP-CIDR`、`GEOSITE,cn`……`MATCH`）。
纯 JavaScript，无需构建。由油猴脚本 Fake Timezone v2.3 移植而来。

## 原理

- `src/fake-timezone.js` 在页面主环境（`"world": "MAIN"`）、`document_start`、所有 frame 里运行，
  改的是页面真正的 `Date` / `Intl`。同源 iframe 也会补丁；Worker 默认不处理（`PATCH_WORKERS`）。
  已知限制见文件末尾。
- `src/cn-domains.js` 是打包进扩展的国内域名表（Loyalsoldier `direct.txt`，约 11 万条），供 `GEOSITE,cn` 使用。
  它紧挨着主脚本之前加载，主脚本取走后删掉这个全局变量。
- 自己的规则（公司内网等）写在 `src/user-rules.js`，不进 git，排在内置规则前面。`manifest.json` 由
  `manifest.template.json` 在本机生成，`exclude_matches` 来自手写的 DIRECT 规则（你的加内置的），这些站点上扩展完全不注入。
  Chrome 的 match pattern 不写端口就匹配所有端口，`*.x` 也包含 `x` 本身，
  所以 `*://*.example.com/*` 也覆盖 `http://jira.example.com:8090/`。
- 工具栏角标按标签页显示：**US**（绿）= 已伪装，**CN**（灰）= 注入了但直连（比如 `GEOSITE,cn`），
  **!** = 应伪装但补丁失败，不显示 = 没注入。鼠标悬停可看主机名、命中规则和时区。
  `src/status.js`（隔离环境）通过 `CustomEvent` 向主环境脚本要状态，再转给 `src/background.js`。

## 安装

1. 运行 `node scripts/gen-excludes.mjs`（`src/user-rules.js` 不存在时从 `src/user-rules.example.js` 复制一份，并写出 `manifest.json`）。
2. 打开 `chrome://extensions`，开启右上角「开发者模式」，点「加载已解压的扩展程序」，选择本目录。
3. 如果装了油猴脚本「Fake Timezone」「Fake Timezone 状态」，把它们停用，否则两边会重复补丁。
4. 刷新已打开的标签页。

## 修改规则

自己的规则写在 `src/user-rules.js`（模板 `src/user-rules.example.js`），内置规则是 `src/fake-timezone.js` 里的 `RULES`。改完运行：

```sh
node scripts/gen-excludes.mjs   # 重新生成 manifest.json
node test/test.mjs              # 规则检查 + manifest 与规则是否一致
```

再到 `chrome://extensions` 点一下本扩展的刷新按钮。

## 更新国内域名表

```sh
node scripts/gen-cn-domains.mjs                       # 下载 direct.txt，写入 src/cn-domains.js
node scripts/gen-cn-domains.mjs src/cn-domains.js ./direct.txt   # 或用本地文件
```

需要 Node 18+。

## 许可证

[MIT](LICENSE)

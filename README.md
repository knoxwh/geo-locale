# fake-timezone

**English** · [简体中文](README.zh-CN.md)

Chrome (MV3) extension that makes pages see `America/New_York` as the browser timezone, except on
Chinese and intranet sites. Which sites are spoofed is decided by Clash-style rules
(`DOMAIN-SUFFIX`, `IP-CIDR`, `GEOSITE,cn`, ..., `MATCH`) in `src/fake-timezone.js`.
Plain JavaScript, no build step. Ported from the Tampermonkey userscript "Fake Timezone" v2.3.

## How it works

- `src/fake-timezone.js` runs in the page's main world (`"world": "MAIN"`) at `document_start` in all
  frames, so it patches the page's real `Date` / `Intl`. Same-origin iframes are patched too; workers
  are off by default (`PATCH_WORKERS`). Known limits are listed at the end of the file.
- `src/cn-domains.js` is the bundled CN domain list (Loyalsoldier `direct.txt`, ~110k domains) used
  by `GEOSITE,cn`. It loads right before the main script; the script takes it and deletes the global.
- Your own rules (company intranet etc.) live in `src/user-rules.js`, which is git-ignored and checked
  before the built-in rules. `manifest.json` is generated locally from `manifest.template.json`, and
  its `exclude_matches` come from the hand-written DIRECT rules (yours plus the built-in ones), so on
  those sites nothing is injected at all. Chrome match patterns without a port match every port, and `*.x`
  includes `x`, so `*://*.example.com/*` also covers `http://jira.example.com:8090/`.
- Toolbar badge, per tab: **US** (green) = spoofed, **CN** (grey) = injected but DIRECT (e.g.
  `GEOSITE,cn`), **!** = should spoof but the patch failed, nothing = not injected. Hover for host,
  matched rule and timezone. `src/status.js` (isolated world) asks the main-world script over a
  `CustomEvent` and forwards the answer to `src/background.js`.

## Install

1. `node scripts/gen-excludes.mjs` (creates `src/user-rules.js` from `src/user-rules.example.js` if
   missing, and writes `manifest.json`).
2. `chrome://extensions` → turn on **Developer mode** → **Load unpacked** → pick this folder.
3. If the Tampermonkey scripts "Fake Timezone" / "Fake Timezone 状态" are installed, disable them, or
   both will patch the same pages.
4. Reload open tabs.

## Changing rules

Put your own rules in `src/user-rules.js` (template: `src/user-rules.example.js`); the built-in ones are
`RULES` in `src/fake-timezone.js`. Then:

```sh
node scripts/gen-excludes.mjs   # regenerate manifest.json
node test/test.mjs              # rule checks + manifest/rules in sync
```

and click the reload button of the extension in `chrome://extensions`.

## Updating the CN domain list

```sh
node scripts/gen-cn-domains.mjs                       # fetch direct.txt, write src/cn-domains.js
node scripts/gen-cn-domains.mjs src/cn-domains.js ./direct.txt   # or from a local file
```

Needs Node 18+.

## License

[MIT](LICENSE)

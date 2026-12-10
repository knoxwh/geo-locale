# geo-locale

**English** · [简体中文](README.zh-CN.md)

Chrome (MV3) extension that switches timezone and language by region, using Clash-style rules
(`DOMAIN-SUFFIX`, `IP-CIDR`, `GEOSITE,cn`, ..., `MATCH`) in `src/geo-locale.js`:

- **SPOOF** (everything else): pages see the timezone `America/New_York` and `en-US` as their language
  (`navigator.language` = `en-US`, `navigator.languages` = `["en-US","en"]`, same default locale for
  `Intl` / `toLocale*`), and requests send `Accept-Language: en-US,en;q=0.9`, whatever the browser's own
  language is.
- **DIRECT** (Chinese and intranet sites): timezone is left alone; pages see `zh-CN` as their language
  (`navigator.language(s)`, the default locale of `Intl` / `toLocale*`) and requests send
  `Accept-Language: zh-CN,zh;q=0.9`.

Plain JavaScript, no build step. Ported from the Tampermonkey userscript "Fake Timezone" v2.3.

## How it works

- `src/geo-locale.js` runs in the page's main world (`"world": "MAIN"`) at `document_start` in all
  frames, so it patches the page's real `Date` / `Intl` / `navigator` / `Document.prototype.lastModified`.
  Same-origin iframes and SPOOF sites' same-origin / `blob:` / `data:` dedicated workers (`PATCH_WORKERS`)
  are patched too. Known limits are listed at the end of the file.
- `src/cn-domains.js` is the bundled CN domain list (Loyalsoldier `direct.txt`, ~110k domains) used
  by `GEOSITE,cn`. It loads right before the main script; the script takes it and deletes the global.
- Your own rules (company intranet etc.) live in `src/user-rules.js`, which is git-ignored and checked
  before the built-in rules.
- `Accept-Language` is set by a declarativeNetRequest static ruleset, `rules/accept-language.json`
  (git-ignored, generated): `zh-CN,zh;q=0.9` rules whose `requestDomains` are the CN list plus the
  domains of the DIRECT `DOMAIN-SUFFIX` / `DOMAIN` / single-IP rules (~109k entries; Chrome accepts it),
  and one lowest-priority catch-all that sets `en-US,en;q=0.9` for every other host with a dot and an
  alphabetic last label. It goes by the domain of each request, so a request to a Chinese domain from any
  page gets `zh-CN` and a request to anything else gets `en-US`, even from a Chinese page. IP addresses
  and single-label hosts (`http://wiki/`) are left alone and keep the browser's header. IP ranges,
  `DOMAIN-KEYWORD` and `DOMAIN-REGEX` rules can't be expressed in the ruleset: on those sites the in-page
  language is `zh-CN`, and the header is the browser's for IPs and single-label hosts, `en-US` for ordinary domains.
- Limits: page scripts can't change browser-native widgets (the display format of `<input type="date">`)
  or the browser UI language; they follow the browser / OS. On SPOOF sites, dedicated workers are wrapped
  in a `blob:` script so they see the same timezone and language as the page; `src/background.js` reads
  enforced response CSP / Trusted Types headers via the `webRequest` permission (combined with in-page
  `<meta>` CSP) so restricted sites fall back to native without triggering extra extension errors
  (if a page's own worker call would already be blocked by CSP, the error is still attributed to the
  extension wrapper; `Content-Security-Policy-Report-Only` headers are not analyzed and may still emit
  reports; wrapped same-origin workers restore `self.location` and relative URL resolution for
  `importScripts` / `fetch` / `Request` / `XHR` / `WebSocket` / `EventSource` / `Worker`, using the
  requested script URL if it redirects; set `PATCH_WORKERS = false` to disable). `challenges.cloudflare.com` (Cloudflare Turnstile) enforces a
  Trusted Types allowlist that prevents wrapping its workers, so it is excluded from both content-script
  injection (`exclude_matches`) and the `en-US` `Accept-Language` catch-all rule to avoid frame/worker
  language mismatch. `SharedWorker`, `ServiceWorker`, and nested workers are not patched. Wrapped native
  methods strip extension and worker-patch frames from `Error.stack` when they throw (without
  re-dispatching `ErrorEvent`); scrubbing is skipped if a custom `Error.prepareStackTrace` is present,
  stacks deeper than V8's default 10-frame limit lose up to 3 frames, `data:` worker user frames still
  contain the rewritten `data:` URL, and browser-level console attribution (e.g. a page writing a raw
  string to `innerHTML` under Trusted Types) can still point at the extension wrapper.
- Toolbar icon colour, per tab: **blue/violet** = spoofed, **red/orange** = DIRECT, **amber** = patch
  failed, **grey** (the default) = not injected. No text badge, so the glyph stays
  visible at 16px. Hover for host, matched rule and timezone.
  `src/status.js` (isolated world, all frames) bridges `src/geo-locale.js` and `src/background.js` over
  `CustomEvent`: it forwards top-frame status for the toolbar icon and relays `webRequest`-derived CSP
  verdicts to SPOOF frames.

## Install

1. `node scripts/gen-rules.mjs` (creates `src/user-rules.js` from `src/user-rules.example.js` if
   missing, and writes `rules/accept-language.json`).
2. `chrome://extensions` → turn on **Developer mode** → **Load unpacked** → pick this folder.
3. If the Tampermonkey scripts "Fake Timezone" / "Fake Timezone 状态" are installed, disable them, or
   both will patch the same pages.
4. Reload open tabs.

## Changing rules

Put your own rules in `src/user-rules.js` (template: `src/user-rules.example.js`); the built-in ones are
`RULES` in `src/geo-locale.js`. Then:

```sh
node scripts/gen-rules.mjs   # regenerate rules/accept-language.json
node test/test.mjs           # rule and language checks + ruleset in sync
```

and click the reload button of the extension in `chrome://extensions`.

`node test/e2e-ab.mjs` (optional; Node 22+ and a local Chrome, path via the `CHROME` env var) loads the
extension into a throwaway headless Chrome profile and compares a set of local test pages against native
Chrome running in the target time zone / language. It only talks to 127.0.0.1 (`--no-proxy-server` and
`--host-resolver-rules`), needs no npm packages, and expects `node scripts/gen-rules.mjs` to have been run.
Add `--perf` for timings, `--verbose` for full lists.

## Updating the CN domain list

```sh
node scripts/gen-cn-domains.mjs                       # fetch direct.txt, write src/cn-domains.js
node scripts/gen-cn-domains.mjs src/cn-domains.js ./direct.txt   # or from a local file
node scripts/gen-rules.mjs
```

Needs Node 18+.

## License

[MIT](LICENSE)

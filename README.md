# geo-locale

**English** · [简体中文](README.zh-CN.md)

Chrome (MV3) extension that switches timezone by region, using Clash-style rules
(`DOMAIN-SUFFIX`, `IP-CIDR`, `GEOSITE,cn`, ..., `MATCH`) in `src/geo-locale.js`:

- **SPOOF** (everything else): pages see the timezone `America/New_York` (`Date`, `Intl.DateTimeFormat`,
  `Temporal.Now`, `Temporal.Instant.prototype.toLocaleString`, `Document.prototype.lastModified`) and the
  `Intl` default locale `en-US` (`TARGET_LOCALE`).
- **DIRECT** (Chinese and intranet sites): completely untouched; pages keep the system's real timezone
  and locale with zero native API hooks.

On SPOOF pages, `Intl` default locale (also the default of `Date.prototype.toLocale*`, `Temporal.Instant.prototype.toLocaleString`,
and `Date.prototype.toString` time-zone names) is unified to `TARGET_LOCALE` (`en-US`); explicit locale arguments and invalid-locale
errors keep native behavior. `navigator.language(s)` and `Accept-Language` are not modified; set Chrome itself to `en-US` to change them.
Plain JavaScript, no build step. Ported from the Tampermonkey userscript "Fake Timezone" v2.3.

## How it works

- `src/geo-locale.js` runs in the page's main world (`"world": "MAIN"`) at `document_start` in all
  URL frames (`all_frames: true`), patching `Date` / locale-taking `Intl.*` constructors / `Temporal` /
  `Document.prototype.lastModified` (with lightweight `Function.prototype.toString` masking) on SPOOF
  sites, and leaving DIRECT sites completely untouched. Known limits are listed at the end of the file.
- `src/cn-domains.js` is the bundled CN domain list (Loyalsoldier `direct.txt`, ~110k domains) used
  by `GEOSITE,cn`. It loads right before the main script; the script takes it and deletes the global.
- Your own rules (company intranet etc.) live in `src/user-rules.js`, which is git-ignored and checked
  before the built-in rules.
- Limits: to stay low-intrusion and zero-breakage (no DOM prototype hooks, no `MutationObserver`, no Worker
  wrapping, no `webRequest` or host permissions), Web Workers (`Worker` / `SharedWorker` / `ServiceWorker`)
  and dynamically created `about:blank` / `srcdoc` iframes keep the system timezone and locale. URL iframes are patched
  automatically by Chrome's `all_frames: true`. `challenges.cloudflare.com` (Cloudflare Turnstile) is excluded
  from injection (`exclude_matches`) to avoid frame/worker timezone mismatch. `Error.stack` is not scrubbed on
  patched methods; browser-native widgets (`<input type="date">`), system timezone, and non-JS network
  signals (HTTP headers / WebRTC / DNS) are not affected.
- Toolbar icon colour, per tab: **blue/violet** = spoofed, **red/orange** = DIRECT, **amber** = patch
  failed, **grey** (the default) = not injected. No text badge, so the glyph stays
  visible at 16px. Hover for host, matched rule and timezone.
  `src/status.js` (isolated world, top frame only) relays top-frame status from `src/geo-locale.js` to
  `src/background.js` over `CustomEvent`.

## Install

1. `cp src/user-rules.example.js src/user-rules.js` (if `src/user-rules.js` does not exist yet).
2. `chrome://extensions` → turn on **Developer mode** → **Load unpacked** → pick this folder.
3. If the Tampermonkey scripts "Fake Timezone" / "Fake Timezone 状态" are installed, disable them, or
   both will patch the same pages.
4. Reload open tabs.

## Changing rules

Put your own rules in `src/user-rules.js` (template: `src/user-rules.example.js`); the built-in ones are
`RULES` in `src/geo-locale.js`. Then click the reload button of the extension in `chrome://extensions`
(optionally run `node test/test.mjs` to verify rule and timezone behavior).

`node test/e2e-ab.mjs` (optional; Node 22+ and a local Chrome, path via the `CHROME` env var) loads the
extension into a throwaway headless Chrome profile and compares a set of local test pages against native
Chrome running in the target time zone. It only talks to 127.0.0.1 (`--no-proxy-server` and
`--host-resolver-rules`), needs no npm packages, and expects `src/user-rules.js` to exist.
Add `--perf` for timings, `--verbose` for full lists.

## Updating the CN domain list

```sh
node scripts/gen-cn-domains.mjs                       # fetch direct.txt, write src/cn-domains.js
node scripts/gen-cn-domains.mjs src/cn-domains.js ./direct.txt   # or from a local file
```

Needs Node 18+.

## License

[MIT](LICENSE)

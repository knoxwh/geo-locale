/*
 * ========================= 使用说明 =========================
 * 1. 是否伪装由页面 location.hostname 在运行时按 RULES 判断。
 *    HTTP 请求头 Accept-Language 在页面脚本之外，由 declarativeNetRequest 静态规则 rules/accept-language.json 改：
 *    scripts/gen-rules.mjs 从 DIRECT 规则和国内域名表生成它，改了 RULES 要重新运行（node test/test.mjs 会检查两者是否一致）。
 *    它只能按请求域名匹配：请求域名命中 DIRECT 规则的发 zh-CN，其余带点、顶级域是字母的域名发 en-US；
 *    IP 地址和单标签主机名不改请求头，所以 IP-CIDR 与单标签的 DIRECT 站点只改页面里的语言。
 *    DOMAIN-KEYWORD、DOMAIN-REGEX 命中的普通域名，请求头会是 en-US，只有页面里的语言是 DIRECT_LANGUAGES。
 *    - DIRECT：时区不动，页面看到的就是系统真实时区；语言改成 DIRECT_LANGUAGES。
 *    - SPOOF ：伪装成 TARGET_TZ，语言改成 SPOOF_LANGUAGES；也可写 SPOOF:Europe/London 指定别的时区。
 * 2. RULES 写法与 Clash 一致：'类型,值,策略'，从上往下，先命中先生效。
 *    支持的类型：
 *      DOMAIN          完整域名
 *      DOMAIN-SUFFIX   域名后缀（含主域本身，如 baidu.com 同时匹配 www.baidu.com）
 *      DOMAIN-KEYWORD  域名包含关键字
 *      DOMAIN-REGEX    正则（注意字符串里反斜杠要写两个：'\\.'）
 *      IP-CIDR / IP-CIDR6  仅当 hostname 本身就是 IP 时才判断，不做 DNS 解析
 *      MATCH           兜底，必须放最后
 *    以 # 开头的条目是注释，空字符串会被忽略。末尾的 ,no-resolve 会被忽略（兼容 Clash 写法）。
 * 3. 已知限制见文件末尾「已知限制」。
 */

(function () {
  'use strict';

  // src/cn-domains.js 先于本文件在同一环境运行，把表挂在 globalThis.CN_DOMAINS；
  // 这里取走后立刻删掉，不在页面上留下全局变量
  const CN_DB = typeof globalThis.CN_DOMAINS === 'object' ? globalThis.CN_DOMAINS : null;
  delete globalThis.CN_DOMAINS;
  // src/user-rules.js（用户自己的规则，不进 git）同样先运行，挂在 globalThis.GEO_LOCALE_USER_RULES
  const USER_RULES = Array.isArray(globalThis.GEO_LOCALE_USER_RULES) ? globalThis.GEO_LOCALE_USER_RULES : [];
  delete globalThis.GEO_LOCALE_USER_RULES;

  // ======================================================================
  // 一、配置
  // ======================================================================

  /** 默认伪装的时区（规则里写 SPOOF 就用它） */
  const TARGET_TZ = 'America/New_York';

  /** 直连（DIRECT）站点上页面看到的语言：navigator.language(s) 与 Intl / toLocale* 的默认语言。时区不动 */
  const DIRECT_LANGUAGES = ['zh-CN', 'zh'];

  /** 伪装（SPOOF）站点上页面看到的语言，同上；跟美国时区配套，不随浏览器界面语言变 */
  const SPOOF_LANGUAGES = ['en-US', 'en'];

  /** 给同源 iframe（含 about:blank / srcdoc）补丁 */
  const PATCH_IFRAMES = true;

  /**
   * 给 SPOOF 站点上的同源（及 blob:）专用 Worker 补丁（用 Blob 包一层再启动），默认开启以保证 Worker 与页面的时区和语言一致。
   * 后台通过 webRequest 预检响应头 CSP / Trusted Types（并结合页面 <meta> CSP），受限时自动回退原生且不触发拦截报错；
   * 其余副作用见文件末尾「已知限制」，可改成 false 关闭。
   */
  const PATCH_WORKERS = true;

  // ======================================================================
  // 二、规则表（Clash 风格）
  // ======================================================================

  const RULES = [
    // ====================================================================
    // 【用户自定义规则区】写在 src/user-rules.js 里（模板见 src/user-rules.example.js），优先级最高
    // ====================================================================
    ...USER_RULES,

    // ====================================================================
    // 【内置规则】一般不用改
    // ====================================================================

    '# ---- 内网 / 私有 IP（只对 hostname 本身是 IP 时生效）----',
    'IP-CIDR,10.0.0.0/8,DIRECT,no-resolve',
    'IP-CIDR,172.16.0.0/12,DIRECT,no-resolve',
    'IP-CIDR,192.168.0.0/16,DIRECT,no-resolve',
    'IP-CIDR,127.0.0.0/8,DIRECT,no-resolve',
    'IP-CIDR,100.64.0.0/10,DIRECT,no-resolve', // CGNAT / Tailscale
    'IP-CIDR,169.254.0.0/16,DIRECT,no-resolve',
    'IP-CIDR6,::1/128,DIRECT,no-resolve',
    'IP-CIDR6,fc00::/7,DIRECT,no-resolve',
    'IP-CIDR6,fe80::/10,DIRECT,no-resolve',

    '# ---- 内网域名后缀 ----',
    'DOMAIN-SUFFIX,local,DIRECT',
    'DOMAIN-SUFFIX,lan,DIRECT',
    'DOMAIN-SUFFIX,internal,DIRECT',
    'DOMAIN-SUFFIX,intranet,DIRECT',
    'DOMAIN-SUFFIX,corp,DIRECT',
    'DOMAIN-SUFFIX,home.arpa,DIRECT',
    'DOMAIN-SUFFIX,localhost,DIRECT',
    'DOMAIN-SUFFIX,localdomain,DIRECT', // 以下三个保留名也出现在 Clash 的 fake-ip-filter 里
    'DOMAIN-SUFFIX,test,DIRECT',
    'DOMAIN-SUFFIX,example,DIRECT',
    'DOMAIN-SUFFIX,invalid,DIRECT',
    'DOMAIN-REGEX,^[^.]+$,DIRECT', // 不带点的单标签主机名，如 http://wiki/

    '# ---- 国内站点 ----',
    'DOMAIN-SUFFIX,cn,DIRECT', // 所有 .cn（含 com.cn、gov.cn、edu.cn、apple.com.cn）
    'DOMAIN-SUFFIX,xn--fiqs8s,DIRECT', // .中国
    // 搜索 / 腾讯 / 阿里 / 字节
    'DOMAIN-SUFFIX,baidu.com,DIRECT', 'DOMAIN-SUFFIX,bdstatic.com,DIRECT',
    'DOMAIN-SUFFIX,qq.com,DIRECT', 'DOMAIN-SUFFIX,tencent.com,DIRECT',
    'DOMAIN-SUFFIX,gtimg.com,DIRECT', 'DOMAIN-SUFFIX,weixin.com,DIRECT',
    'DOMAIN-SUFFIX,wechat.com,DIRECT', 'DOMAIN-SUFFIX,qcloud.com,DIRECT',
    'DOMAIN-SUFFIX,myqcloud.com,DIRECT',
    'DOMAIN-SUFFIX,taobao.com,DIRECT', 'DOMAIN-SUFFIX,tmall.com,DIRECT',
    'DOMAIN-SUFFIX,alipay.com,DIRECT', 'DOMAIN-SUFFIX,alipayobjects.com,DIRECT',
    'DOMAIN-SUFFIX,aliyun.com,DIRECT', 'DOMAIN-SUFFIX,aliyuncs.com,DIRECT',
    'DOMAIN-SUFFIX,alibaba.com,DIRECT', 'DOMAIN-SUFFIX,1688.com,DIRECT',
    'DOMAIN-SUFFIX,alicdn.com,DIRECT', 'DOMAIN-SUFFIX,mmstat.com,DIRECT',
    'DOMAIN-SUFFIX,aliyundrive.com,DIRECT', 'DOMAIN-SUFFIX,dingtalk.com,DIRECT',
    'DOMAIN-SUFFIX,amap.com,DIRECT', 'DOMAIN-SUFFIX,ele.me,DIRECT',
    'DOMAIN-SUFFIX,bytedance.com,DIRECT', 'DOMAIN-SUFFIX,toutiao.com,DIRECT',
    'DOMAIN-SUFFIX,douyin.com,DIRECT', 'DOMAIN-SUFFIX,douyinpic.com,DIRECT',
    'DOMAIN-SUFFIX,snssdk.com,DIRECT', 'DOMAIN-SUFFIX,byteimg.com,DIRECT',
    // 电商 / 生活
    'DOMAIN-SUFFIX,jd.com,DIRECT', 'DOMAIN-SUFFIX,360buyimg.com,DIRECT',
    'DOMAIN-SUFFIX,pinduoduo.com,DIRECT', 'DOMAIN-SUFFIX,meituan.com,DIRECT',
    'DOMAIN-SUFFIX,dianping.com,DIRECT', 'DOMAIN-SUFFIX,ctrip.com,DIRECT',
    'DOMAIN-SUFFIX,xiaohongshu.com,DIRECT', 'DOMAIN-SUFFIX,xhscdn.com,DIRECT',
    'DOMAIN-SUFFIX,58.com,DIRECT',
    // 社区 / 视频 / 媒体
    'DOMAIN-SUFFIX,bilibili.com,DIRECT', 'DOMAIN-SUFFIX,hdslb.com,DIRECT',
    'DOMAIN-SUFFIX,bilivideo.com,DIRECT', 'DOMAIN-SUFFIX,zhihu.com,DIRECT',
    'DOMAIN-SUFFIX,zhimg.com,DIRECT', 'DOMAIN-SUFFIX,weibo.com,DIRECT',
    'DOMAIN-SUFFIX,douban.com,DIRECT', 'DOMAIN-SUFFIX,iqiyi.com,DIRECT',
    'DOMAIN-SUFFIX,youku.com,DIRECT', 'DOMAIN-SUFFIX,kuaishou.com,DIRECT',
    'DOMAIN-SUFFIX,sohu.com,DIRECT', 'DOMAIN-SUFFIX,jianshu.com,DIRECT',
    // 网易 / 开发者社区
    'DOMAIN-SUFFIX,163.com,DIRECT', 'DOMAIN-SUFFIX,126.com,DIRECT',
    'DOMAIN-SUFFIX,126.net,DIRECT', 'DOMAIN-SUFFIX,netease.com,DIRECT',
    'DOMAIN-SUFFIX,csdn.net,DIRECT', 'DOMAIN-SUFFIX,cnblogs.com,DIRECT',
    'DOMAIN-SUFFIX,gitee.com,DIRECT', 'DOMAIN-SUFFIX,oschina.net,DIRECT',
    // 手机 / 硬件厂商
    'DOMAIN-SUFFIX,mi.com,DIRECT', 'DOMAIN-SUFFIX,xiaomi.com,DIRECT',
    'DOMAIN-SUFFIX,huawei.com,DIRECT', 'DOMAIN-SUFFIX,hicloud.com,DIRECT',

    '# ---- 国内域名大表（src/cn-domains.js，来自 Loyalsoldier direct.txt）----',
    'GEOSITE,cn,DIRECT',

    '# ---- 兜底：其余一律伪装 ----',
    'MATCH,SPOOF',
  ];

  // ======================================================================
  // 三、规则引擎（解析 + 匹配）
  // ======================================================================

  const NativeDTF = Intl.DateTimeFormat; // 补丁之前的原生构造函数，用来校验时区名
  const validTzs = new Set([TARGET_TZ]);

  /** 解析策略：DIRECT / SPOOF / SPOOF:时区；非法返回 null */
  function parsePolicy(token) {
    const t = String(token || '').trim();
    if (/^direct$/i.test(t)) return { mode: 'DIRECT' };
    const m = /^spoof(?::(.+))?$/i.exec(t);
    if (!m) return null;
    const tz = m[1] ? m[1].trim() : TARGET_TZ;
    // 内置默认时区不用校验：第一次创建 Intl.DateTimeFormat 要加载 ICU 时区数据，实测每个页面白白多花约 7ms；
    // 只有用户在规则里写了别的时区（SPOOF:xxx）才校验，并缓存避免重复构造
    if (!validTzs.has(tz)) {
      try {
        new NativeDTF('en-US', { timeZone: tz });
        validTzs.add(tz);
      } catch (e) {
        return null; // 时区名不存在
      }
    }
    return { mode: 'SPOOF', tz };
  }

  /** hostname 规范化：小写、去 IPv6 方括号、去末尾的点 */
  function normalizeHost(h) {
    return String(h || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  }

  function parseIPv4(s) {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
    if (!m) return null;
    let n = 0n;
    for (let i = 1; i <= 4; i++) {
      const o = Number(m[i]);
      if (o > 255) return null;
      n = (n << 8n) | BigInt(o);
    }
    return n;
  }

  function parseIPv6(str) {
    let s = str;
    if (!s.includes(':') || !/^[0-9a-f:.]+$/i.test(s)) return null;
    const li = s.lastIndexOf(':');
    const last = s.slice(li + 1);
    if (last.includes('.')) {
      // 末尾内嵌 IPv4，如 ::ffff:1.2.3.4，换成两组十六进制
      const v4 = parseIPv4(last);
      if (v4 === null) return null;
      s = s.slice(0, li + 1) + (v4 >> 16n).toString(16) + ':' + (v4 & 0xffffn).toString(16);
    }
    const halves = s.split('::');
    if (halves.length > 2) return null;
    const head = halves[0] ? halves[0].split(':') : [];
    const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
    let groups;
    if (halves.length === 2) {
      if (head.length + tail.length > 7) return null;
      groups = [...head, ...new Array(8 - head.length - tail.length).fill('0'), ...tail];
    } else {
      if (head.length !== 8) return null;
      groups = head;
    }
    let n = 0n;
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
      n = (n << 16n) | BigInt(parseInt(g, 16));
    }
    return n;
  }

  /** 把 hostname 解析成 IP；不是 IP 返回 null。IPv4 映射的 IPv6 按 IPv4 处理 */
  function parseHostIP(host) {
    const v4 = parseIPv4(host);
    if (v4 !== null) return { v: 4, n: v4 };
    const v6 = parseIPv6(host);
    if (v6 === null) return null;
    if (v6 >> 32n === 0xffffn) return { v: 4, n: v6 & 0xffffffffn };
    return { v: 6, n: v6 };
  }

  function parseCidr(value) {
    const parts = value.split('/');
    if (parts.length > 2) throw new Error('CIDR 格式无效');
    const [addr, lenStr] = parts;
    const v4 = parseIPv4(addr);
    const v6 = v4 === null ? parseIPv6(addr.toLowerCase()) : null;
    if (v4 === null && v6 === null) throw new Error('CIDR 地址无效');
    const version = v4 !== null ? 4 : 6;
    const bits = version === 4 ? 32 : 128;
    if (lenStr !== undefined && !/^\d+$/.test(lenStr)) throw new Error('CIDR 前缀无效');
    const prefix = lenStr === undefined ? bits : Number(lenStr);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > bits) throw new Error('CIDR 前缀无效');
    const shift = BigInt(bits - prefix);
    const base = (v4 !== null ? v4 : v6) >> shift;
    return (ip) => ip.v === version && ip.n >> shift === base;
  }

  /** 把一行规则编译成 { type, policy, test(host, ip) }；注释/空行返回 null；非法抛错 */
  function parseRule(raw) {
    const line = String(raw).trim();
    if (!line || line.startsWith('#')) return null;

    const body = line.replace(/,\s*no-resolve\s*$/i, '');
    const src = body.replace(/\s*,\s*/g, ','); // 规范化后的规则原文，给工具栏图标的提示文字用
    const first = body.indexOf(',');
    const last = body.lastIndexOf(',');
    if (first < 0) throw new Error('缺少逗号');
    const type = body.slice(0, first).trim().toUpperCase();
    const policy = parsePolicy(body.slice(last + 1));
    if (!policy) throw new Error('策略无效（只能是 DIRECT / SPOOF / SPOOF:时区）');

    if (type === 'MATCH' || type === 'FINAL') {
      return { source: src, type: 'MATCH', policy, test: () => true };
    }
    if (first === last) throw new Error('缺少匹配值');
    const value = body.slice(first + 1, last).trim();
    if (!value) throw new Error('匹配值为空');

    // 域名类规则只匹配域名，hostname 是 IP 时不匹配（与 Clash 一致）
    switch (type) {
      case 'DOMAIN': {
        const v = value.toLowerCase().replace(/\.+$/, '');
        return { source: src, type, policy, test: (host, ip) => !ip && host === v };
      }
      case 'DOMAIN-SUFFIX': {
        const v = value.toLowerCase().replace(/^\.+|\.+$/g, '');
        const dotV = '.' + v; // 提前拼好，匹配时不用每次新建字符串
        return { source: src, type, policy, test: (host, ip) => !ip && (host === v || host.endsWith(dotV)) };
      }
      case 'DOMAIN-KEYWORD': {
        const v = value.toLowerCase();
        return { source: src, type, policy, test: (host, ip) => !ip && host.includes(v) };
      }
      case 'DOMAIN-REGEX': {
        const re = new RegExp(value, 'i');
        return { source: src, type, policy, test: (host, ip) => !ip && re.test(host) };
      }
      case 'IP-CIDR':
      case 'IP-CIDR6': {
        const inCidr = parseCidr(value);
        return { source: src, type, policy, test: (host, ip) => !!ip && inCidr(ip) };
      }
      case 'GEOSITE': {
        // 查 src/cn-domains.js 的 CN_DB：按「倒数第二级标签首字符」分桶，单级后缀在 _tld；
        // 桶是「首尾和域名之间各一个空格」的字符串，用 includes(' 域名 ') 查（空格不会出现在主机名里）。
        // value 目前只支持 cn；表没加载成功时一律不命中
        if (value.toLowerCase() !== 'cn') throw new Error('GEOSITE 仅支持 cn');
        if (!CN_DB) return { source: src, type, policy, test: () => false };
        return {
          source: src, type, policy,
          test: (host, ip) => {
            if (ip) return false;
            // 两级及以上的各级后缀，倒数第二级标签都一样，所以共用一个桶
            const lastDot = host.lastIndexOf('.');
            const prevDot = lastDot > 0 ? host.lastIndexOf('.', lastDot - 1) : -1;
            const bucket = lastDot < 0 ? null : CN_DB[host[prevDot + 1]];
            // 从完整主机名开始，逐级去掉最左边的标签，查每一级后缀；最后一级（顶级域）查 _tld
            for (let i = 0; ;) {
              const list = i > lastDot ? CN_DB._tld : bucket;
              if (list && list.includes(' ' + host.slice(i) + ' ')) return true;
              const dot = host.indexOf('.', i);
              if (dot < 0) return false;
              i = dot + 1;
            }
          },
        };
      }
      default:
        throw new Error('不支持的规则类型 ' + type);
    }
  }

  /** 编译规则数组；非法规则打印警告并跳过 */
  function parseRules(lines) {
    const compiled = [];
    const shouldWarn = typeof window === 'undefined' || window.top === window;
    for (const raw of lines) {
      try {
        const r = parseRule(raw);
        if (r) compiled.push(r);
      } catch (e) {
        if (shouldWarn) console.warn('[Geo Locale] 忽略无效规则: ' + JSON.stringify(raw) + ' - ' + e.message);
      }
    }
    return compiled;
  }

  /** 复制策略对象并附上 host 和命中的规则原文（不改动编译规则里共享的 policy 对象） */
  function withRule(policy, host, rule) {
    return Object.assign({}, policy, { host, rule: rule || '' });
  }

  /** 按 hostname 找出第一条命中的规则，返回 { mode: 'DIRECT' } 或 { mode: 'SPOOF', tz }，另附 host、rule */
  function resolvePolicy(hostname, compiled) {
    const host = normalizeHost(hostname);
    if (!host) return { mode: 'DIRECT', host, rule: '无主机名' }; // about:blank 等没有主机名的页面不动
    const ip = parseHostIP(host);
    for (const r of compiled) {
      if (r.test(host, ip)) return withRule(r.policy, host, r.source);
    }
    return { mode: 'SPOOF', tz: TARGET_TZ, host, rule: 'MATCH,SPOOF' };
  }

  // ======================================================================
  // 四、时区补丁（对一个 JS 全局环境生效：window / iframe / worker）
  //
  // 注意：这个函数会被 toString() 后塞进 Worker 的 Blob，所以必须自包含，
  // 不能引用外面的任何变量，只能用 JS 内置对象。
  // ======================================================================

  /**
   * @param win    要打补丁的全局对象（window、iframe 的 contentWindow、worker 的 self）
   * @param tz     目标时区，如 'America/New_York'
   * @param shared 可选：{ sources: WeakMap, realms: WeakSet }，同一页面的多个 window 共用，
   *               这样跨 iframe 调用 Function.prototype.toString 也能伪装
   * @param langs  可选：如 ['zh-CN', 'zh']，改 navigator.language(s) 和 Intl / toLocale* 的默认语言；
   *               tz 为 null 时只改语言
   */
  function patchRealm(win, tz, shared, langs) {
    'use strict';
    shared = shared || {};
    if (!shared.sources) shared.sources = new WeakMap();
    if (!shared.realms) shared.realms = new WeakSet();

    const RealDate = win.Date;
    const DateProto = RealDate.prototype;
    if (shared.realms.has(DateProto)) return; // 这个环境已经打过补丁
    shared.realms.add(DateProto);

    // iframe 里的函数原型链要指向它自己的 Function.prototype，否则跨窗口一比就露馅
    const foreign = win.Function.prototype !== Function.prototype;
    const extOrigin = (shared && shared.extOrigin) || '';
    const workerLines = (shared && shared.workerLines) || 0;
    let workerUrl = '';
    if (workerLines && !extOrigin) {
      const st = new win.Error().stack;
      if (typeof st === 'string') {
        const m = st.match(/^\s+at\s+patchRealm\s+\((.+):\d+:\d+\)$/m);
        if (m) workerUrl = m[1];
      }
    }
    const shouldScrub = !!(extOrigin || workerUrl);
    const workerPrefix = workerUrl ? workerUrl + ':' : '';

    // ---------- 工具：错误栈清理、安装函数、伪装成原生 ----------

    /** 从 Error.stack 剔除本扩展 / Worker 补丁帧；存在自定义 Error.prepareStackTrace 时跳过，避免破坏其返回值与属性顺序 */
    function scrub(e, targetWin) {
      if (!shouldScrub || !e || (typeof e !== 'object' && typeof e !== 'function')) return;
      const w = targetWin || win;
      const errs = w && w.Error && w.Error !== Error ? [Error, w.Error] : [Error];
      for (let i = 0; i < errs.length; i++) {
        const d = Object.getOwnPropertyDescriptor(errs[i], 'prepareStackTrace');
        if (d && (d.get || typeof d.value === 'function')) return;
      }
      try {
        const s = e.stack;
        if (typeof s !== 'string') return;
        if (extOrigin ? s.indexOf(extOrigin) === -1 : s.indexOf(workerPrefix) === -1) return;
        const lines = s.split('\n');
        const out = [];
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          let drop = false;
          if (/^\s+at\s/.test(line)) {
            if (extOrigin) {
              drop = line.indexOf(extOrigin) !== -1;
            } else {
              const pos = line.lastIndexOf(workerPrefix);
              if (pos > 0 && (line.charCodeAt(pos - 1) === 40 || line.charCodeAt(pos - 1) === 32)) {
                const m = line.slice(pos + workerPrefix.length).match(/^(\d+):\d+\)?$/);
                if (m && Number(m[1]) <= workerLines) drop = true;
              }
            }
          }
          if (!drop) out.push(line);
        }
        if (out.length !== lines.length) {
          try { e.stack = out.join('\n'); } catch (_) { /* 忽略不可写 stack */ }
        }
      } catch (_) { /* 清理失败不影响原错误抛出 */ }
    }
    if (extOrigin && !shared.scrub) shared.scrub = scrub;

    /** 登记「原生」toString 结果，并修正原型链；返回 fn 本身 */
    function disguise(fn) {
      if (foreign) Object.setPrototypeOf(fn, win.Function.prototype);
      shared.sources.set(fn, 'function ' + fn.name + '() { [native code] }');
      return fn;
    }

    /** 包装非构造原生方法：抛错时剔除补丁栈帧，并保持 name / length / 无 prototype / toString */
    function wrapFn(fn) {
      if (!shouldScrub) return disguise(fn);
      const name = fn.name;
      const holder = {
        [name]() {
          try { return Reflect.apply(fn, this, arguments); }
          catch (e) { scrub(e); throw e; }
        },
      };
      const w = holder[name];
      Object.defineProperty(w, 'length', { value: fn.length });
      return disguise(w);
    }

    /** 覆盖属性值，保持原来的 writable / enumerable / configurable */
    function install(target, key, value) {
      const old = Object.getOwnPropertyDescriptor(target, key);
      Object.defineProperty(target, key, {
        value,
        writable: old ? old.writable : true,
        enumerable: old ? old.enumerable : false,
        configurable: old ? old.configurable : true,
      });
    }

    /** 补齐伪造构造函数的静态属性、length、原型链、prototype 与 constructor */
    function wrapConstructor(target, name, Native, Fake) {
      for (const key of Reflect.ownKeys(Native)) {
        if (key === 'length' || key === 'name' || key === 'prototype') continue;
        Object.defineProperty(Fake, key, Object.getOwnPropertyDescriptor(Native, key));
      }
      if (Fake.length !== Native.length) {
        Object.defineProperty(Fake, 'length', { value: Native.length });
      }
      Object.setPrototypeOf(Fake, Object.getPrototypeOf(Native));
      Object.defineProperty(Fake, 'prototype', {
        value: Native.prototype, writable: false, enumerable: false, configurable: false,
      });
      install(Native.prototype, 'constructor', disguise(Fake));
      install(target, name, Fake);
    }

    const OrigDTF = win.Intl && win.Intl.DateTimeFormat;
    if (langs) patchLanguage(langs);
    if (!tz) {
      if (langs && OrigDTF) patchDirectDateNames(langs[0], OrigDTF);
      if (shared.workerHref) patchWorkerBaseUrl(shared.workerHref);
      hookToString();
      return;
    }

    /** DIRECT 站点在非目标语言系统上（如英文系统访问中文站）只翻译 Date toString / toTimeString / Date() 括号里的时区全称 */
    function patchDirectDateNames(lang, BaseDTF) {
      try {
        const origToStr = DateProto.toString;
        const origToTime = DateProto.toTimeString;
        const origGetTime = DateProto.getTime;
        const origNow = RealDate.now;
        const fmtParts = BaseDTF.prototype.formatToParts;
        const osTz = new BaseDTF().resolvedOptions().timeZone;
        const dtfLoc = new BaseDTF(lang, { timeZone: osTz, timeZoneName: 'long' });
        const pick = (t) => {
          for (const p of Reflect.apply(fmtParts, dtfLoc, [t])) if (p.type === 'timeZoneName') return p.value;
          return '';
        };
        const parens = (s) => {
          const i = s.lastIndexOf('(');
          return i !== -1 && s.endsWith(')') ? s.slice(i + 1, -1) : '';
        };
        const jan = RealDate.UTC(2024, 0, 1, 12);
        const jul = RealDate.UTC(2024, 6, 1, 12);
        const rawJan = parens(Reflect.apply(origToStr, new RealDate(jan), []));
        const rawJul = parens(Reflect.apply(origToStr, new RealDate(jul), []));
        const locJan = pick(jan);
        const locJul = pick(jul);
        if (!rawJan || !locJan || (rawJan === locJan && rawJul === locJul)) return;
        const nameMap = new Map([[rawJan, locJan]]);
        if (rawJul && locJul) nameMap.set(rawJul, locJul);
        const localize = (str, t) => {
          const i = str.lastIndexOf('(');
          if (i === -1 || !str.endsWith(')')) return str;
          const raw = str.slice(i + 1, -1);
          let loc = nameMap.get(raw);
          if (loc === undefined) {
            loc = (t === t ? pick(t) : '') || raw;
            nameMap.set(raw, loc);
          }
          return str.slice(0, i + 1) + loc + ')';
        };
        const methods = {
          toString() {
            const s = Reflect.apply(origToStr, this, []);
            return s === 'Invalid Date' ? s : localize(s, Reflect.apply(origGetTime, this, []));
          },
          toTimeString() {
            const s = Reflect.apply(origToTime, this, []);
            return s === 'Invalid Date' ? s : localize(s, Reflect.apply(origGetTime, this, []));
          },
        };
        install(DateProto, 'toString', wrapFn(methods.toString));
        install(DateProto, 'toTimeString', wrapFn(methods.toTimeString));
        const FakeDate = function Date(year, monthIndex, date, hours, minutes, seconds, ms) {
          try {
            if (!new.target) return localize(Reflect.apply(RealDate, this, []), Reflect.apply(origNow, RealDate, []));
            return Reflect.construct(RealDate, arguments, new.target);
          } catch (e) { scrub(e); throw e; }
        };
        wrapConstructor(win, 'Date', RealDate, FakeDate);
      } catch (e) { /* 无法读取系统时区名时保持原生 */ }
    }

    // ---------- 保存原生实现（补丁之前） ----------

    const getTime = DateProto.getTime;
    const setTime = DateProto.setTime;
    const realParse = RealDate.parse;
    const realNow = RealDate.now;
    const nativeLocale = {
      toLocaleString: DateProto.toLocaleString,
      toLocaleDateString: DateProto.toLocaleDateString,
      toLocaleTimeString: DateProto.toLocaleTimeString,
    };
    const NativeDTF = win.Intl.DateTimeFormat;
    const formatToParts = NativeDTF.prototype.formatToParts;

    // ---------- 核心：时间戳 <-> 目标时区的本地时间 ----------

    // 三个格式化器第一次用到时才创建：每个页面和 iframe 都会走到这里，但很多页面根本不读日期；
    // 时区名只在 toString 系列里用，更少见。
    const lazy = (make) => { let v = null; return () => v || (v = make()); };
    // 只用一次 formatToParts 取出年月日时分秒，不依赖星期缩写、longOffset 等
    const dtfFields = lazy(() => new NativeDTF('en-US', {
      timeZone: tz, era: 'short', year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23',
    }));
    // patchLanguage 已在取 NativeDTF 之前运行，所以 SPOOF 模式下 dtfName(undefined) 也会自动取到 en-US，
    // 使 Date.prototype.toString() 的时区全称与伪装语言一致；此时复用同一个格式化器避免夏令时重复 formatToParts
    const dtfName = lazy(() => new NativeDTF(undefined, { timeZone: tz, timeZoneName: 'long' }));
    const sameEnName = !!(langs && /^en(?:-|$)/i.test(langs[0]));
    const dtfNameEn = sameEnName ? dtfName : lazy(() => new NativeDTF('en-US', { timeZone: tz, timeZoneName: 'long' }));

    /** 公历日期 -> 距 1970-01-01 的天数（纯数字运算，不受 Date 范围限制；month 为 1~12） */
    function daysFromCivil(y, m, d) {
      y -= m <= 2 ? 1 : 0;
      const era = Math.floor(y / 400);
      const yoe = y - era * 400;
      const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
      return era * 146097 + yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy - 719468;
    }

    const DAY_MS = 86400000;
    /**
     * 把年月日时分秒毫秒拼成「墙上时间」数值（以 UTC 形式表示，还没扣时区偏移）。
     * 各项先取整，月、日、时等可以溢出（如 13 月、32 日），和 Date 构造函数的行为一致。
     * 纯数字运算，不经过 Date，所以不会在 ±8.64e15 边界被提前截成 NaN，年份 0~99 也不会被映射成 19xx。
     */
    function makeLocal(y, mo, d, h, mi, s, ms) {
      const v = [y, mo, d, h, mi, s, ms];
      for (let i = 0; i < 7; i++) {
        if (!Number.isFinite(v[i])) return NaN;
        v[i] = Math.trunc(v[i]);
      }
      const year = v[0] + Math.floor(v[1] / 12);
      const month = ((v[1] % 12) + 12) % 12;
      const days = daysFromCivil(year, month + 1, 1) + v[2] - 1;
      return days * DAY_MS + v[3] * 3600000 + v[4] * 60000 + v[5] * 1000 + v[6];
    }

    const MAX_TIME = 8.64e15;
    // 按 UTC 自然日缓存时区偏移：同日首尾偏移一致则整天走纯算术，免掉 formatToParts；
    // 偏移不同（夏令时/历史规则跳变日）记为 null，回退到按秒缓存的 formatToParts。
    const dayCache = new Map();
    const secCache = new Map();
    let lastSec = NaN;
    let lastFields = null;

    function rawFieldsAt(t) {
      const sec = Math.floor(t / 1000);
      let v = secCache.get(sec);
      if (v) return v;
      const map = Object.create(null);
      for (const p of Reflect.apply(formatToParts, dtfFields(), [t])) map[p.type] = p.value;
      let year = Number(map.year);
      if (map.era === 'BC') year = 1 - year;
      const days = daysFromCivil(year, +map.month, +map.day);
      const hour = map.hour % 24;
      const localSec = days * DAY_MS + hour * 3600000 + map.minute * 60000 + map.second * 1000;
      v = {
        year,
        month: map.month - 1,
        day: +map.day,
        hour,
        minute: +map.minute,
        second: +map.second,
        offsetMs: localSec - sec * 1000,
        dow: (((days + 4) % 7) + 7) % 7, // 1970-01-01 是星期四
      };
      if (secCache.size > 500) secCache.clear();
      secCache.set(sec, v);
      return v;
    }

    // 缓存整 UTC 日的固定偏移：首尾偏移相同视为全天无跳变（假设同一 UTC 日内不会跳变后再跳回原偏移）
    function dayOffset(t) {
      const dayKey = Math.floor(t / DAY_MS);
      let o = dayCache.get(dayKey);
      if (o !== undefined) return o;
      const start = dayKey * DAY_MS;
      const end = start + DAY_MS - 1000;
      if (start < -MAX_TIME || end > MAX_TIME) return null;
      const o1 = rawFieldsAt(start).offsetMs;
      const o2 = rawFieldsAt(end).offsetMs;
      o = o1 === o2 ? o1 : null;
      if (dayCache.size > 500) dayCache.clear();
      dayCache.set(dayKey, o);
      return o;
    }

    /** 时间戳 t 在目标时区的各字段（不含 ms）。offsetMs 为东区为正（和 getTimezoneOffset 相反） */
    function fieldsAt(t) {
      const sec = Math.floor(t / 1000);
      if (sec === lastSec) return lastFields;
      const offsetMs = dayOffset(t);
      let v;
      if (offsetMs === null) {
        v = rawFieldsAt(t);
      } else {
        const localSec = sec * 1000 + offsetMs;
        const days = Math.floor(localSec / DAY_MS);
        let rem = (localSec - days * DAY_MS) / 1000; // 0 ~ 86399
        const second = rem % 60;
        rem = (rem - second) / 60;
        const minute = rem % 60;
        const hour = (rem - minute) / 60;
        // daysFromCivil 的逆变换（Howard Hinnant）
        const z = days + 719468;
        const era = Math.floor(z / 146097);
        const doe = z - era * 146097;
        const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
        const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
        const mp = Math.floor((5 * doy + 2) / 153);
        const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
        const m = mp + (mp < 10 ? 3 : -9);
        v = {
          year: yoe + era * 400 + (m <= 2 ? 1 : 0),
          month: m - 1,
          day, hour, minute, second, offsetMs,
          dow: (((days + 4) % 7) + 7) % 7,
        };
      }
      lastSec = sec;
      lastFields = v;
      return v;
    }

    const offsetAt = (t) => {
      const clamped = Math.max(-MAX_TIME, Math.min(MAX_TIME, t));
      const o = dayOffset(clamped);
      return o !== null ? o : rawFieldsAt(clamped).offsetMs;
    };

    /**
     * 把「目标时区的墙上时间」（以 UTC 形式表示的数值 L）换算成真正的时间戳。
     * 夏令时边界按 ECMAScript 规定处理：
     *   - 重复的时间（秋季回拨）取较早的那一次；
     *   - 不存在的时间（春季跳过）按跳变之前的偏移换算，结果落到跳变之后。
     */
    function localToUtc(L) {
      if (L !== L) return NaN;
      const before = offsetAt(L - DAY_MS);
      const after = offsetAt(L + DAY_MS);
      const candidates = [];
      for (const o of before === after ? [before] : [before, after]) {
        const t = L - o;
        if (offsetAt(t) === o) candidates.push(t);
      }
      const t = candidates.length ? Math.min(...candidates) : L - before;
      return Math.abs(t) > MAX_TIME ? NaN : t + 0;
    }

    // ---------- 格式化（对齐 Chrome 原生 toString 的样子） ----------

    const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const pad = (n, w) => String(n).padStart(w, '0');

    function gmtString(offsetMs) {
      const mins = Math.trunc(offsetMs / 60000); // V8 对带秒的历史偏移（LMT）是截断到分钟
      const abs = Math.abs(mins);
      return 'GMT' + (mins < 0 ? '-' : '+') + pad(Math.floor(abs / 60), 2) + pad(abs % 60, 2);
    }

    /** 某一年里的标准时间偏移：取 1 月 1 日和 7 月 1 日偏移中较小的那个 */
    function standardOffset(year) {
      return Math.min(offsetAt(makeLocal(year, 0, 1, 0, 0, 0, 0)), offsetAt(makeLocal(year, 6, 1, 0, 0, 0, 0)));
    }

    // 原生 Chrome 用「该时区当前的」夏令时/标准时间全称（如 Eastern Standard Time），
    // 不管日期多久远；而 Intl 的 long 名对很早的日期会退化成 GMT-05:00 或旧的时区群名，
    // 所以标准时间名用近年的日期取，夏令时名优先用该时刻自己的。
    function pickZoneName(dtf, t) {
      for (const p of Reflect.apply(formatToParts, dtf, [t])) if (p.type === 'timeZoneName') return p.value;
      return tz;
    }

    let refNames = null;
    function referenceNames() {
      if (refNames) return refNames;
      const jan = makeLocal(2024, 0, 1, 0, 0, 0, 0);
      const jul = makeLocal(2024, 6, 1, 0, 0, 0, 0);
      const [oj, ol] = [offsetAt(jan), offsetAt(jul)];
      refNames = oj === ol
        ? { std: pickZoneName(dtfName(), jan), dst: null }
        : (oj < ol
          ? { std: pickZoneName(dtfName(), jan), dst: pickZoneName(dtfName(), jul) }
          : { std: pickZoneName(dtfName(), jul), dst: pickZoneName(dtfName(), jan) });
      return refNames;
    }

    /**
     * 当前是不是夏令时。1970 年之前 ICU 没有完整的历史数据，原生是按现行规则外推的，
     * 所以那段时间也按「2024 年同月同日同时刻是不是夏令时」来判断，才能和原生一致。
     */
    function isDaylight(t, f) {
      if (t >= 0) return f.offsetMs > standardOffset(f.year);
      const std = standardOffset(2024);
      const modern = makeLocal(2024, f.month, f.day, f.hour, f.minute, 0, 0);
      return offsetAt(modern - std) > std;
    }

    function zoneName(t, f) {
      const ref = referenceNames();
      if (!isDaylight(t, f)) return ref.std;
      if (t >= 0) {
        const en = pickZoneName(dtfNameEn(), t);
        if (/Daylight|Summer/i.test(en)) return sameEnName ? en : pickZoneName(dtfName(), t);
      }
      return ref.dst || ref.std;
    }

    function dateString(f) {
      const y = f.year < 0 ? '-' + pad(-f.year, 4) : pad(f.year, 4);
      return DAYS[f.dow] + ' ' + MONTHS[f.month] + ' ' + pad(f.day, 2) + ' ' + y;
    }

    function timeString(f, t) {
      return pad(f.hour, 2) + ':' + pad(f.minute, 2) + ':' + pad(f.second, 2) +
        ' ' + gmtString(f.offsetMs) + ' (' + zoneName(t, f) + ')';
    }

    const fullString = (t) => {
      const f = fieldsAt(t);
      return dateString(f) + ' ' + timeString(f, t);
    };

    // ---------- 字符串解析：不带时区的按目标时区解释 ----------

    const ISO_DATE_ONLY = /^[+-]?\d{4,6}(?:-\d\d(?:-\d\d)?)?$/;
    const ISO_DATE_TIME = /^[+-]?\d{4,6}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:[.,]\d+)?)?(Z|[+-]\d\d:?\d\d)?$/i;

    /** 非 ISO 格式的字符串里有没有写明时区（GMT / UTC / EST / +0800 ...） */
    function legacyHasZone(s) {
      const x = s.replace(/\([^)]*\)/g, ' ');
      if (/\b(?:GMT|UTC?|[ECMP][SD]T)\b|(?:^|[\s\d])Z\b/i.test(x)) return true;
      return /\d:\d\d(?::\d\d(?:\.\d+)?)?\s*(?:[ap]m)?\s*[+-]\d{1,2}(?::?\d\d)?\b/i.test(x);
    }

    function parseString(str) {
      const t = Reflect.apply(realParse, RealDate, [str]); // 先让原生解析，判断是否合法
      if (t !== t) return t;
      if (ISO_DATE_ONLY.test(str)) return t; // 纯日期（不含首尾空白）按 UTC 解析，ISO 标准规定，保持不动
      const s = str.trim();
      let asUtc;
      const m = ISO_DATE_TIME.exec(s);
      if (m) {
        if (m[1]) return t; // 带 Z 或 ±hh:mm
        asUtc = s + 'Z';
      } else {
        if (legacyHasZone(s)) return t;
        asUtc = s.replace(/\([^)]*\)/g, ' ') + ' GMT';
      }
      // 把字符串当 UTC 解析，得到的数值正好就是「墙上时间」，再换算成目标时区的时间戳
      const u = Reflect.apply(realParse, RealDate, [asUtc]);
      return u !== u ? t : localToUtc(u);
    }

    function toPrimitive(v) {
      if (Object(v) !== v) return v;
      const ex = v[Symbol.toPrimitive];
      if (ex !== undefined && ex !== null) {
        const r = Reflect.apply(ex, v, ['default']);
        if (Object(r) !== r) return r;
        throw new TypeError('Cannot convert object to primitive value');
      }
      for (const name of ['valueOf', 'toString']) {
        const fn = v[name];
        if (typeof fn === 'function') {
          const r = Reflect.apply(fn, v, []);
          if (Object(r) !== r) return r;
        }
      }
      throw new TypeError('Cannot convert object to primitive value');
    }

    // ---------- Date 构造函数 ----------

    // 参数名和个数必须与原生一致（length === 7）
    const FakeDate = function Date(year, monthIndex, date, hours, minutes, seconds, ms) {
      try {
        if (!new.target) return fullString(Reflect.apply(realNow, RealDate, [])); // Date() 当函数调用
        const n = arguments.length;
        let t;
        if (n === 0) {
          return Reflect.construct(RealDate, [], new.target);
        } else if (n === 1) {
          let tv;
          // 只有对象才可能是 Date；数字、字符串直接走下面，避免对每个 new Date(number) 都抛一次异常再捕获（慢约 30 倍）
          if (typeof year === 'object' && year !== null) {
            try {
              tv = Reflect.apply(getTime, year, []); // 传入的是 Date 对象：直接复制时间值
            } catch (e) {
              tv = undefined;
            }
          }
          if (tv !== undefined) {
            t = tv;
          } else {
            const prim = toPrimitive(year);
            t = typeof prim === 'string' ? parseString(prim) : +prim;
          }
        } else {
          let y = +year;
          const yi = Math.trunc(y);
          if (yi >= 0 && yi <= 99) y = 1900 + yi; // 两位年份映射到 19xx
          t = localToUtc(makeLocal(
            y, +monthIndex,
            n > 2 ? +date : 1, n > 3 ? +hours : 0, n > 4 ? +minutes : 0,
            n > 5 ? +seconds : 0, n > 6 ? +ms : 0
          ));
        }
        return Reflect.construct(RealDate, [t], new.target);
      } catch (e) { scrub(e); throw e; }
    };

    // 复制静态属性（now / UTC / parse），保持原型链与 prototype
    wrapConstructor(win, 'Date', RealDate, FakeDate);

    // ---------- Date.prototype 与 Date.parse ----------

    // 补丁前先保存原生方法，供错误 receiver 时复现精确报错文案，以及探测历史 LMT 偏移精度
    const origDate = Object.create(null);
    for (const key of [
      'getTimezoneOffset', 'getFullYear', 'getYear', 'getMonth', 'getDate', 'getDay',
      'getHours', 'getMinutes', 'getSeconds', 'getMilliseconds',
      'setFullYear', 'setMonth', 'setDate', 'setHours', 'setMinutes', 'setSeconds', 'setMilliseconds', 'setYear',
      'toString', 'toDateString', 'toTimeString',
    ]) origDate[key] = DateProto[key];

    // Chrome 156+ (V8 646e0b7) 的 getTimezoneOffset() 对 1900 年前历史 LMT 偏移保留小数分钟，此前截断为整数；
    // 在 1800-01-01 12:00 UTC 探测一次原生行为，整分系统时区回退到 UA 的 Chrome 主版本 >= 156
    const fractionalOffset = (() => {
      try {
        const probe = -5364619200000; // Date.UTC(1800, 0, 1, 12)
        const d = new RealDate(probe);
        const gto = Reflect.apply(origDate.getTimezoneOffset, d, []);
        const local = RealDate.UTC(
          Reflect.apply(origDate.getFullYear, d, []), Reflect.apply(origDate.getMonth, d, []),
          Reflect.apply(origDate.getDate, d, []), Reflect.apply(origDate.getHours, d, []),
          Reflect.apply(origDate.getMinutes, d, []), Reflect.apply(origDate.getSeconds, d, []),
          Reflect.apply(origDate.getMilliseconds, d, [])
        );
        const westMs = probe - local;
        if (Number.isFinite(gto) && Number.isFinite(westMs) && westMs % 60000 !== 0) {
          if (Math.round(gto * 60000) === westMs) return true;
          if (gto === Math.trunc(westMs / 60000)) return false;
        }
        const ua = win.navigator && win.navigator.userAgent;
        const m = typeof ua === 'string' && /Chrome\/(\d+)\./.exec(ua);
        return m ? Number(m[1]) >= 156 : false;
      } catch (e) { return false; }
    })();

    function readTime(self, orig) {
      try { return Reflect.apply(getTime, self, []); }
      catch (e) { return Reflect.apply(orig, self, []); }
    }

    /** 以下用对象字面量的方法简写定义：name 正确、没有 prototype、不能 new，和原生方法一致 */
    const methods = {
      // ----- 读取 -----
      getTimezoneOffset() {
        const t = readTime(this, origDate.getTimezoneOffset);
        if (t !== t) return NaN;
        const mins = offsetAt(t) / 60000;
        return 0 - (fractionalOffset ? mins : Math.trunc(mins));
      },
      getFullYear() { const t = readTime(this, origDate.getFullYear); return t !== t ? NaN : fieldsAt(t).year; },
      getYear() { const t = readTime(this, origDate.getYear); return t !== t ? NaN : fieldsAt(t).year - 1900; },
      getMonth() { const t = readTime(this, origDate.getMonth); return t !== t ? NaN : fieldsAt(t).month; },
      getDate() { const t = readTime(this, origDate.getDate); return t !== t ? NaN : fieldsAt(t).day; },
      getDay() { const t = readTime(this, origDate.getDay); return t !== t ? NaN : fieldsAt(t).dow; },
      getHours() { const t = readTime(this, origDate.getHours); return t !== t ? NaN : fieldsAt(t).hour; },
      getMinutes() { const t = readTime(this, origDate.getMinutes); return t !== t ? NaN : fieldsAt(t).minute; },
      getSeconds() { const t = readTime(this, origDate.getSeconds); return t !== t ? NaN : fieldsAt(t).second; },
      // 负时间戳也要得到 0~999
      getMilliseconds() {
        const t = readTime(this, origDate.getMilliseconds);
        return t !== t ? NaN : ((t % 1000) + 1000) % 1000;
      },

      // ----- 写入：按目标时区换算，返回新的时间戳 -----
      setFullYear(year, month, date) { return setLocal(this, 0, 3, arguments, origDate.setFullYear); },
      setMonth(month, date) { return setLocal(this, 1, 2, arguments, origDate.setMonth); },
      setDate(date) { return setLocal(this, 2, 1, arguments, origDate.setDate); },
      setHours(hours, minutes, seconds, ms) { return setLocal(this, 3, 4, arguments, origDate.setHours); },
      setMinutes(minutes, seconds, ms) { return setLocal(this, 4, 3, arguments, origDate.setMinutes); },
      setSeconds(seconds, ms) { return setLocal(this, 5, 2, arguments, origDate.setSeconds); },
      setMilliseconds(ms) { return setLocal(this, 6, 1, arguments, origDate.setMilliseconds); },
      setYear(year) {
        readTime(this, origDate.setYear); // 先校验 this 是 Date
        let y = +year;
        const yi = Math.trunc(y);
        if (yi >= 0 && yi <= 99) y = 1900 + yi;
        return setLocal(this, 0, 1, [y], origDate.setYear);
      },

      // ----- 字符串 -----
      toString() {
        const t = readTime(this, origDate.toString);
        return t !== t ? 'Invalid Date' : fullString(t);
      },
      toDateString() {
        const t = readTime(this, origDate.toDateString);
        return t !== t ? 'Invalid Date' : dateString(fieldsAt(t));
      },
      toTimeString() {
        const t = readTime(this, origDate.toTimeString);
        return t !== t ? 'Invalid Date' : timeString(fieldsAt(t), t);
      },
      // 交给原生实现，只在没写 timeZone 时补上目标时区（原生会处理默认的日期/时间字段）
      toLocaleString() {
        return Reflect.apply(nativeLocale.toLocaleString, this, [arguments[0], withTz(arguments[1])]);
      },
      toLocaleDateString() {
        return Reflect.apply(nativeLocale.toLocaleDateString, this, [arguments[0], withTz(arguments[1])]);
      },
      toLocaleTimeString() {
        return Reflect.apply(nativeLocale.toLocaleTimeString, this, [arguments[0], withTz(arguments[1])]);
      },
    };

    /**
     * 通用的本地 setter：first 是第一个参数对应的字段下标
     * （0 年 1 月 2 日 3 时 4 分 5 秒 6 毫秒），count 是最多接收几个参数。
     */
    function setLocal(date, first, count, argv, orig) {
      const t = readTime(date, orig); // 顺便检查 this 是不是 Date 并复现原生报错文案
      const nums = [];
      for (let i = 0; i < count && i < argv.length; i++) nums.push(+argv[i]);
      if (argv.length === 0) nums.push(NaN);
      let base;
      if (t !== t) {
        if (first !== 0) return NaN; // 无效日期：只有 setFullYear 能把它救活
        base = [1970, 0, 1, 0, 0, 0, 0];
      } else {
        const f = fieldsAt(t);
        base = [f.year, f.month, f.day, f.hour, f.minute, f.second, t - Math.floor(t / 1000) * 1000];
      }
      for (let i = 0; i < nums.length; i++) base[first + i] = nums[i];
      return Reflect.apply(setTime, date, [localToUtc(makeLocal(...base))]);
    }

    /** 没指定 timeZone 就补上目标时区；显式传了的保持原样 */
    function withTz(options) {
      if (options === undefined) return { timeZone: tz };
      if (options === null) return options; // 交给原生去报错
      const o = Object(options);
      if (o.timeZone !== undefined) return options;
      const copy = Object.create(o);
      Object.defineProperty(copy, 'timeZone', { value: tz, enumerable: true, writable: true, configurable: true });
      return copy;
    }

    for (const key of Object.keys(methods)) install(DateProto, key, wrapFn(methods[key]));

    const statics = {
      parse(string) { return parseString(`${string}`); },
    };
    install(FakeDate, 'parse', wrapFn(statics.parse));

    // ---------- Document.prototype.lastModified（浏览器按真实 OS 时区格式化 MM/DD/YYYY HH:MM:SS） ----------

    const DocProto = win.Document && win.Document.prototype;
    const lmDesc = DocProto && Object.getOwnPropertyDescriptor(DocProto, 'lastModified');
    const origLastMod = lmDesc && lmDesc.get;
    if (typeof origLastMod === 'function' && lmDesc.configurable) {
      const holder = {
        get lastModified() {
          try {
            const raw = Reflect.apply(origLastMod, this, []);
            const m = typeof raw === 'string' && /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})$/.exec(raw);
            if (!m) return raw;
            const rd = new RealDate(+m[3], +m[1] - 1, +m[2], +m[4], +m[5], +m[6]);
            if (+m[3] < 100) Reflect.apply(origDate.setFullYear, rd, [+m[3]]);
            const t = Reflect.apply(getTime, rd, []);
            if (t !== t) return raw;
            const f = fieldsAt(t);
            return pad(f.month + 1, 2) + '/' + pad(f.day, 2) + '/' + pad(f.year, 4) + ' ' +
              pad(f.hour, 2) + ':' + pad(f.minute, 2) + ':' + pad(f.second, 2);
          } catch (e) { scrub(e); throw e; }
        },
      };
      const get = disguise(Object.getOwnPropertyDescriptor(holder, 'lastModified').get);
      Object.defineProperty(DocProto, 'lastModified', {
        get, set: lmDesc.set, enumerable: lmDesc.enumerable, configurable: lmDesc.configurable,
      });
    }

    // ---------- Intl.DateTimeFormat ----------
    // 没写 timeZone 的实例直接注入目标时区，resolvedOptions().timeZone 自然就是目标时区；
    // 显式传了 timeZone 的实例原样保留，所以不需要再改 resolvedOptions。

    const FakeDTF = function DateTimeFormat() {
      try {
        return Reflect.construct(NativeDTF, [arguments[0], withTz(arguments[1])], new.target || FakeDTF);
      } catch (e) { scrub(e); throw e; }
    };
    wrapConstructor(win.Intl, 'DateTimeFormat', NativeDTF, FakeDTF);

    // ---------- Temporal（如果浏览器有） ----------

    const Now = win.Temporal && win.Temporal.Now;
    if (Now) {
      if (typeof Now.timeZoneId === 'function') {
        const holder = { timeZoneId() { return tz; } };
        install(Now, 'timeZoneId', wrapFn(holder.timeZoneId));
      }
      // 这几个不传时区时默认取系统时区，补上目标时区
      for (const key of ['zonedDateTimeISO', 'plainDateTimeISO', 'plainDateISO', 'plainTimeISO']) {
        const orig = Now[key];
        if (typeof orig !== 'function') continue;
        const holder = {
          [key]() { return Reflect.apply(orig, this, arguments[0] === undefined ? [tz] : arguments); },
        };
        install(Now, key, wrapFn(holder[key]));
      }
    }
    const InstProto = win.Temporal && win.Temporal.Instant && win.Temporal.Instant.prototype;
    const origInstLocale = InstProto && InstProto.toLocaleString;
    if (typeof origInstLocale === 'function') {
      // Instant.toLocaleString 不传 timeZone 时默认取系统时区；其余 Temporal 类型不依赖系统时区
      const holder = {
        toLocaleString() { return Reflect.apply(origInstLocale, this, [arguments[0], withTz(arguments[1])]); },
      };
      install(InstProto, 'toLocaleString', wrapFn(holder.toLocaleString));
    }

    if (shared.workerHref) patchWorkerBaseUrl(shared.workerHref);
    hookToString();

    // ---------- 语言：navigator.language(s)，以及没传 locales 时 Intl / toLocale* 的默认语言 ----------

    function patchLanguage(langs) {
      const lang = langs[0];
      const frozen = Object.freeze(langs.slice());

      const NavProto = (win.Navigator || win.WorkerNavigator || {}).prototype; // worker 里是 WorkerNavigator
      for (const [key, val] of [['language', lang], ['languages', frozen]]) {
        const old = NavProto && Object.getOwnPropertyDescriptor(NavProto, key);
        if (!old || !old.get) continue;
        const origGet = old.get;
        const holder = {
          get [key]() {
            try {
              Reflect.apply(origGet, this, []); // 保留原生 receiver 校验（如 Navigator.prototype.language 抛 Illegal invocation）
              return val;
            } catch (e) { scrub(e); throw e; }
          },
        };
        const get = disguise(Object.getOwnPropertyDescriptor(holder, key).get); // name 为 'get language'
        Object.defineProperty(NavProto, key, { get, set: old.set, enumerable: old.enumerable, configurable: old.configurable });
      }

      // 按 ECMA-402 CanonicalizeLocaleList：undefined、非 string/null 的原始值、空数组、无有效索引元素的类数组（如 {}、new Set()、[,]）
      // 均落回系统 DefaultLocale()；必须保留 null（抛 TypeError）、string（含 '' 抛 RangeError）与 Intl.Locale 实例
      const objToStr = Object.prototype.toString;
      const isDefaultLocale = (v) => {
        if (v === undefined) return true;
        if (v === null || typeof v === 'string') return false;
        if (typeof v !== 'object' && typeof v !== 'function') return true;
        if (objToStr.call(v) === '[object Intl.Locale]') return false;
        const len = Number(v.length);
        if (!(len >= 1)) return true;
        const n = Math.min(Math.trunc(len), 1024);
        for (let i = 0; i < n; i++) if (i in v) return false;
        return len <= 1024;
      };
      // V8 对显式传入 'en-US'/'zh-CN' 的 PluralRules 会把 resolvedOptions().locale 截成 'en'/'zh'，
      // 而原生默认构造返回完整的 'en-US'/'zh-CN'；仅对默认构造的实例还原完整 tag
      const defaultPlural = new WeakSet();
      for (const name of ['DateTimeFormat', 'NumberFormat', 'Collator', 'PluralRules', 'RelativeTimeFormat',
        'ListFormat', 'DisplayNames', 'Segmenter', 'DurationFormat']) {
        const Native = win.Intl[name];
        if (typeof Native !== 'function') continue;
        const callable = name === 'DateTimeFormat' || name === 'NumberFormat' || name === 'Collator'; // 这三个可以不带 new
        const isPR = name === 'PluralRules';
        const Fake = { [name]: function () {
          try {
            if (!new.target && !callable) return Reflect.apply(Native, this, arguments); // 让原生去报 "requires 'new'"
            const args = [];
            for (let i = 0; i < arguments.length; i++) args[i] = arguments[i];
            const defaulted = isDefaultLocale(args[0]);
            if (defaulted) args[0] = lang;
            const inst = Reflect.construct(Native, args, new.target || Fake);
            if (isPR && defaulted) defaultPlural.add(inst);
            return inst;
          } catch (e) { scrub(e); throw e; }
        } }[name];
        wrapConstructor(win.Intl, name, Native, Fake);
        if (isPR) {
          const origRO = Native.prototype.resolvedOptions;
          if (typeof origRO === 'function') {
            const holder = {
              resolvedOptions() {
                const opts = Reflect.apply(origRO, this, arguments);
                if (defaultPlural.has(this)) opts.locale = lang;
                return opts;
              },
            };
            Object.defineProperty(holder.resolvedOptions, 'length', { value: origRO.length });
            install(Native.prototype, 'resolvedOptions', wrapFn(holder.resolvedOptions));
          }
        }
      }

      // toLocale* / localeCompare：第 index 个参数 locales 走默认语言时补上 lang
      function defaultLocale(proto, key, index) {
        const orig = proto && proto[key];
        if (typeof orig !== 'function') return;
        const holder = { [key]() {
          const args = [];
          for (let i = 0; i < arguments.length; i++) args[i] = arguments[i];
          if (isDefaultLocale(args[index])) args[index] = lang;
          return Reflect.apply(orig, this, args);
        } };
        Object.defineProperty(holder[key], 'length', { value: orig.length });
        install(proto, key, wrapFn(holder[key]));
      }
      for (const key of ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString']) defaultLocale(DateProto, key, 0);
      defaultLocale(win.Number.prototype, 'toLocaleString', 0);
      defaultLocale(win.BigInt && win.BigInt.prototype, 'toLocaleString', 0);
      defaultLocale(win.String.prototype, 'localeCompare', 1);
      defaultLocale(win.String.prototype, 'toLocaleUpperCase', 0);
      defaultLocale(win.String.prototype, 'toLocaleLowerCase', 0);
      const T = win.Temporal;
      if (T) {
        for (const name of ['Instant', 'ZonedDateTime', 'PlainDate', 'PlainTime', 'PlainDateTime', 'PlainYearMonth', 'PlainMonthDay', 'Duration']) {
          defaultLocale(T[name] && T[name].prototype, 'toLocaleString', 0);
        }
      }
    }

    // ---------- Worker 基准地址：同源 Worker 被 blob: 包装后还原 self.location 与相对路径解析 ----------

    function patchWorkerBaseUrl(href) {
      const NativeURL = win.URL;
      if (typeof NativeURL !== 'function') return;
      let base;
      try { base = new NativeURL(href); } catch (e) { return; }

      const locProto = win.WorkerLocation && win.WorkerLocation.prototype;
      if (locProto) {
        for (const key of ['href', 'origin', 'protocol', 'host', 'hostname', 'port', 'pathname', 'search', 'hash']) {
          const old = Object.getOwnPropertyDescriptor(locProto, key);
          if (!old || !old.get || !old.configurable) continue;
          const origGet = old.get;
          const val = base[key];
          const holder = {
            get [key]() {
              try {
                Reflect.apply(origGet, this, []); // 保留原生 receiver 校验（Illegal invocation）
                return val;
              } catch (e) { scrub(e); throw e; }
            },
          };
          const get = disguise(Object.getOwnPropertyDescriptor(holder, key).get);
          Object.defineProperty(locProto, key, { get, set: old.set, enumerable: old.enumerable, configurable: old.configurable });
        }
        const origLocStr = locProto.toString;
        if (typeof origLocStr === 'function') {
          const val = base.href;
          const holder = {
            toString() {
              Reflect.apply(origLocStr, this, []);
              return val;
            },
          };
          Object.defineProperty(holder.toString, 'length', { value: origLocStr.length });
          install(locProto, 'toString', wrapFn(holder.toString));
        }
      }

      const resolveUrl = (val) => {
        if (typeof val !== 'string' || /^[\x00-\x20]*[a-zA-Z][a-zA-Z\d+.-]*:/.test(val)) return val;
        try { return new NativeURL(val, base).href; } catch (e) { return val; }
      };

      const wgsProto = win.WorkerGlobalScope && win.WorkerGlobalScope.prototype;
      const fnHost = (key) => (wgsProto && Object.prototype.hasOwnProperty.call(wgsProto, key))
        ? wgsProto
        : (Object.prototype.hasOwnProperty.call(win, key) ? win : null);

      const impHost = fnHost('importScripts');
      if (impHost && typeof impHost.importScripts === 'function') {
        const origImp = impHost.importScripts;
        const holder = {
          importScripts() {
            const args = [];
            for (let i = 0; i < arguments.length; i++) args[i] = resolveUrl(arguments[i]);
            return Reflect.apply(origImp, this, args);
          },
        };
        Object.defineProperty(holder.importScripts, 'length', { value: origImp.length });
        install(impHost, 'importScripts', wrapFn(holder.importScripts));
      }

      const wrapUrlMethod = (target, key, idx) => {
        const orig = target && target[key];
        if (typeof orig !== 'function') return;
        const holder = {
          [key]() {
            if (arguments.length <= idx) return Reflect.apply(orig, this, arguments);
            const args = [];
            for (let i = 0; i < arguments.length; i++) args[i] = arguments[i];
            args[idx] = resolveUrl(args[idx]);
            return Reflect.apply(orig, this, args);
          },
        };
        Object.defineProperty(holder[key], 'length', { value: orig.length });
        install(target, key, wrapFn(holder[key]));
      };
      wrapUrlMethod(fnHost('fetch'), 'fetch', 0);
      wrapUrlMethod(win.XMLHttpRequest && win.XMLHttpRequest.prototype, 'open', 1);

      for (const name of ['Request', 'WebSocket', 'EventSource', 'Worker']) {
        const Native = win[name];
        if (typeof Native !== 'function') continue;
        const Fake = { [name]: function () {
          try {
            if (!new.target) return Reflect.apply(Native, this, arguments);
            if (arguments.length === 0) return Reflect.construct(Native, arguments, new.target);
            const args = [];
            for (let i = 0; i < arguments.length; i++) args[i] = arguments[i];
            args[0] = resolveUrl(args[0]);
            return Reflect.construct(Native, args, new.target);
          } catch (e) { scrub(e); throw e; }
        } }[name];
        wrapConstructor(win, name, Native, Fake);
      }
    }

    // ---------- Function.prototype.toString：被替换的函数显示成原生 ----------

    function hookToString() {
      const nativeFnToString = win.Function.prototype.toString;
      const holder = {
        toString() {
          const s = shared.sources.get(this);
          return s !== undefined ? s : Reflect.apply(nativeFnToString, this, []);
        },
      };
      install(win.Function.prototype, 'toString', wrapFn(holder.toString));
    }
  }

  // ======================================================================
  // 五、iframe 与 Worker
  // ======================================================================

  /** 给同源 iframe 补丁：getter 钩子 + 同步 DOM 插入钩子 + MutationObserver，尽力而为 */
  function hookFrames(win, tz, shared, langs, getWorkerSource, blobState) {
    const proto = win.HTMLIFrameElement && win.HTMLIFrameElement.prototype;
    if (!proto || shared.hooked.has(proto)) return;
    shared.hooked.add(proto);
    const foreign = win.Function.prototype !== Function.prototype;
    const scrubErr = (e) => { if (shared.scrub) shared.scrub(e, win); };

    function patchWindow(w) {
      try {
        if (!w) return;
        // 带真实主机名的同源 iframe 已由 manifest 的 all_frames: true 在 document_start 独立注入，避免重复补丁和重复挂 observer
        if (w.location && w.location.hostname) return;
        patchRealm(w, tz, shared, langs); // 跨域 iframe 访问 w.location / w.Date 会抛 SecurityError，直接放弃
        if (getWorkerSource) hookWorkers(w, shared, getWorkerSource, blobState);
        hookFrames(w, tz, shared, langs, getWorkerSource, blobState); // iframe 里面再嵌的 iframe 也处理
      } catch (e) { /* 跨域或已销毁，忽略 */ }
    }

    // 1) 读 contentWindow / contentDocument 时顺手打补丁
    let origContentWindowGet = null;
    for (const key of ['contentWindow', 'contentDocument']) {
      const desc = Object.getOwnPropertyDescriptor(proto, key);
      if (!desc || !desc.get) continue;
      const origGet = desc.get;
      if (key === 'contentWindow') origContentWindowGet = origGet;
      const holder = {
        get [key]() {
          try {
            const v = Reflect.apply(origGet, this, []);
            patchWindow(key === 'contentWindow' ? v : v && v.defaultView);
            return v;
          } catch (e) { scrubErr(e); throw e; }
        },
      };
      const newGet = Object.getOwnPropertyDescriptor(holder, key).get; // name 为 'get contentWindow'
      if (foreign) Object.setPrototypeOf(newGet, win.Function.prototype);
      shared.sources.set(newGet, 'function ' + newGet.name + '() { [native code] }');
      Object.defineProperty(proto, key, { get: newGet, set: desc.set, enumerable: desc.enumerable, configurable: desc.configurable });
    }

    // 2) 同步 DOM 插入钩子：避免 appendChild(iframe) 等插入后立刻读 window[window.length - 1] 绕过异步 MutationObserver；
    //    通过 win.length 前后对比做快速路径，非 iframe 插入零遍历零分配
    const lenDesc = Object.getOwnPropertyDescriptor(win, 'length');
    const origLenGet = lenDesc && lenDesc.get;
    const getFrameCount = origLenGet
      ? () => Reflect.apply(origLenGet, win, [])
      : () => (typeof win.length === 'number' ? win.length : 0);
    const seenWins = new WeakSet();
    const hasIframeArg = (args, firstOnly) => {
      const n = firstOnly ? (args.length ? 1 : 0) : args.length;
      for (let i = 0; i < n; i++) {
        if (args[i] && args[i].localName === 'iframe') return true;
      }
      return false;
    };
    const patchFrames = (count) => {
      for (let i = 0; i < count; i++) {
        const w = win[i];
        if (w && !seenWins.has(w)) {
          seenWins.add(w);
          patchWindow(w);
        }
      }
    };
    const wrapInsert = (target, key, isReplace) => {
      const desc = target && Object.getOwnPropertyDescriptor(target, key);
      const orig = desc && desc.value;
      if (typeof orig !== 'function' || (!desc.writable && !desc.configurable)) return;
      const firstOnly = key === 'replaceChild';
      const holder = {
        [key]() {
          const before = getFrameCount();
          let ret;
          try { ret = Reflect.apply(orig, this, arguments); }
          catch (e) { scrubErr(e); throw e; }
          try {
            const after = getFrameCount();
            if (after > before || (isReplace && after > 0 && hasIframeArg(arguments, firstOnly))) patchFrames(after);
          } catch (e) { /* 补丁检查失败不影响页面 DOM 操作 */ }
          return ret;
        },
      };
      const fn = holder[key];
      Object.defineProperty(fn, 'length', { value: orig.length });
      if (foreign) Object.setPrototypeOf(fn, win.Function.prototype);
      shared.sources.set(fn, 'function ' + key + '() { [native code] }');
      Object.defineProperty(target, key, {
        value: fn, writable: desc.writable, enumerable: desc.enumerable, configurable: desc.configurable,
      });
    };
    const NodeProto = win.Node && win.Node.prototype;
    for (const [k, rep] of [['appendChild', false], ['insertBefore', false], ['replaceChild', true]]) {
      wrapInsert(NodeProto, k, rep);
    }
    const ElemProto = win.Element && win.Element.prototype;
    for (const [k, rep] of [['append', false], ['prepend', false], ['before', false], ['after', false], ['replaceWith', true], ['insertAdjacentElement', false], ['insertAdjacentHTML', false]]) {
      wrapInsert(ElemProto, k, rep);
    }
    // HTML 字符串写入：innerHTML / outerHTML 的 setter 只在 frame 数增加时同步补丁；值（含 TrustedHTML）原样交给原生，不解析字符串。
    // 等量替换（原有 1 个 iframe 又被替换成 1 个）不增加 frame 数，仍靠下面的 MutationObserver
    const wrapHtmlSetter = (target, key) => {
      const desc = target && Object.getOwnPropertyDescriptor(target, key);
      const origSet = desc && desc.set;
      if (typeof origSet !== 'function' || !desc.configurable) return;
      const holder = {
        set [key](v) {
          const before = getFrameCount();
          try { Reflect.apply(origSet, this, arguments); }
          catch (e) { scrubErr(e); throw e; }
          try {
            const after = getFrameCount();
            if (after > before) patchFrames(after);
          } catch (e) { /* 补丁检查失败不影响页面 DOM 操作 */ }
        },
      };
      const newSet = Object.getOwnPropertyDescriptor(holder, key).set; // name 为 'set innerHTML'
      if (foreign) Object.setPrototypeOf(newSet, win.Function.prototype);
      shared.sources.set(newSet, 'function ' + newSet.name + '() { [native code] }');
      Object.defineProperty(target, key, { get: desc.get, set: newSet, enumerable: desc.enumerable, configurable: desc.configurable });
    };
    wrapHtmlSetter(ElemProto, 'innerHTML');
    wrapHtmlSetter(ElemProto, 'outerHTML');

    // 3) iframe 插入文档兜底（覆盖等量替换、ShadowRoot.innerHTML、解析期插入等，about:blank 此时已有 window）
    const getCW = (f) => (origContentWindowGet ? Reflect.apply(origContentWindowGet, f, []) : f.contentWindow);
    const scan = (node) => {
      if (!node || node.nodeType !== 1) return;
      if (node.tagName === 'IFRAME') { patchWindow(getCW(node)); return; }
      if (!node.firstElementChild || !node.getElementsByTagName) return;
      for (const f of node.getElementsByTagName('iframe')) patchWindow(getCW(f));
    };
    const observeDoc = (doc) => {
      try {
        new win.MutationObserver((records) => {
          for (const r of records) for (const n of r.addedNodes) scan(n);
        }).observe(doc, { childList: true, subtree: true });
        scan(doc.documentElement);
      } catch (e) { /* 文档不可用，跳过 */ }
    };
    observeDoc(win.document);
    // 浏览器把初始 about:blank iframe 导航到同源 URL 时会复用同一个 Window；登记其 Date.prototype 供同源子帧认领，避免二次补丁
    if (shared.childDocs && typeof window !== 'undefined' && win !== window && win.Date && win.Date.prototype) {
      shared.childDocs.set(win.Date.prototype, observeDoc);
    }
  }

  /** 把补丁源码生成成可以放进 Worker 的脚本文本；wholeScript=true 表示整份 Worker 脚本都是外层包装（用户代码在外部 URL），workerHref 为同源脚本原 URL */
  function buildWorkerPatchSource(tz, langs, patchFnSource, wholeScript, workerHref) {
    const lines = wholeScript ? 1e9 : patchFnSource.split('\n').length;
    const cfg = workerHref
      ? '{ workerLines: ' + lines + ', workerHref: ' + JSON.stringify(workerHref) + ' }'
      : '{ workerLines: ' + lines + ' }';
    return '(' + patchFnSource + ')(self, ' + JSON.stringify(tz) + ', ' + cfg + ', ' + JSON.stringify(langs) + ');\n';
  }

  // Worker 包装能力位掩码（与 src/background.js 保持一致）：
  // 1 = 允许创建 blob: Worker（classic blob 直接拼接）；2 = 允许内部加载同源脚本；
  // 4 = 允许内部加载 blob: 脚本；8 = 允许创建 data: Worker（data: 原协议拼接）
  const CAP_BLOB_CONCAT = 1;
  const CAP_SAME_ORIGIN = 2;
  const CAP_BLOB_IMPORT = 4;
  const CAP_DATA_URL = 8;
  const CAP_ALL = CAP_BLOB_CONCAT | CAP_SAME_ORIGIN | CAP_BLOB_IMPORT | CAP_DATA_URL;
  const MAX_DATA_URL = 2000000;
  const CSP_REQ = 'v8m2qk7r.cq';
  const CSP_PING = 'v8m2qk7r.cp';
  const CSP_RES = 'v8m2qk7r.cr';

  /** 将 data: JS Worker URL 拼上补丁后保持原 JS MIME 与 data: 协议返回（支持普通与 base64；非 UTF-8 字符集、超 2 MiB 或非 JS MIME 返回 null） */
  function composeDataWorkerUrl(href, patchSource, URLCtor, atobFn) {
    const comma = href.indexOf(',');
    if (comma === -1) return null;
    const meta = href.slice(5, comma);
    const parts = meta.split(';');
    const mime = parts[0].trim().toLowerCase();
    if (!/^(?:text|application)\/(?:x-)?(?:java|ecma)script$/.test(mime)) return null;
    const isBase64 = parts.length > 1 && /^\s*base64\s*$/i.test(parts[parts.length - 1]);
    const params = parts.slice(1, isBase64 ? -1 : parts.length);
    let hasUtf8 = false;
    for (const raw of params) {
      const p = raw.trim();
      if (!p) continue;
      const cm = p.match(/^charset\s*=\s*"?([^"\s;]+)"?$/i);
      if (cm) {
        const cs = cm[1].toLowerCase();
        if (cs !== 'utf-8' && cs !== 'utf8' && cs !== 'us-ascii' && cs !== 'ascii') return null;
        if (cs === 'utf-8' || cs === 'utf8') hasUtf8 = true;
      }
    }
    let body = href.slice(comma + 1);
    let result = 'data:' + mime + (hasUtf8 ? ';charset=utf-8' : '') + ',' + encodeURIComponent(patchSource + '\n');
    if (!isBase64) {
      result += body;
    } else {
      if (typeof atobFn !== 'function') return null;
      const hash = body.indexOf('#');
      if (hash !== -1) body = body.slice(0, hash);
      body = body.replace(/%([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
      let bytes;
      try { bytes = atobFn(body); } catch (e) { return null; }
      const HEX = '0123456789ABCDEF';
      const chunks = [];
      let chunk = '';
      for (let i = 0; i < bytes.length; i++) {
        const c = bytes.charCodeAt(i);
        if (c < 0x21 || c === 0x23 || c === 0x25 || c >= 0x7f) {
          chunk += '%' + HEX.charAt(c >> 4) + HEX.charAt(c & 15);
        } else {
          chunk += bytes.charAt(i);
        }
        if (chunk.length >= 8192) { chunks.push(chunk); chunk = ''; }
      }
      chunks.push(chunk);
      result += chunks.join('');
    }
    try { return new URLCtor(result).href.length > MAX_DATA_URL ? null : result; }
    catch (e) { return null; }
  }

  /** 检查 <meta http-equiv="Content-Security-Policy"> 允许的 Worker 包装能力位掩码 0..15 */
  function metaCspCaps(doc) {
    let caps = CAP_ALL;
    try {
      const metas = doc && doc.querySelectorAll && doc.querySelectorAll('meta[http-equiv="content-security-policy" i]');
      if (!metas || !metas.length) return caps;
      for (const meta of metas) {
        const content = (meta.getAttribute && meta.getAttribute('content')) || '';
        for (const policy of content.split(',')) {
          const dirs = Object.create(null);
          for (const raw of policy.split(';')) {
            const t = raw.trim();
            if (!t) continue;
            const sp = t.search(/\s/);
            const name = (sp === -1 ? t : t.slice(0, sp)).toLowerCase();
            if (!(name in dirs)) dirs[name] = sp === -1 ? '' : t.slice(sp + 1);
          }
          if ('require-trusted-types-for' in dirs) return 0;
          const workerEff = dirs['worker-src'] ?? dirs['child-src'] ?? dirs['script-src'] ?? dirs['default-src'];
          if (workerEff !== undefined) {
            if (!/(?:^|\s)blob:(?:\s|$)/i.test(workerEff)) caps &= ~(CAP_BLOB_CONCAT | CAP_SAME_ORIGIN | CAP_BLOB_IMPORT);
            if (!/(?:^|\s)data:(?:\s|$)/i.test(workerEff)) caps &= ~CAP_DATA_URL;
          }
          if (!caps) return 0;
          const scriptEff = dirs['script-src-elem'] ?? dirs['script-src'] ?? dirs['default-src'];
          if (scriptEff !== undefined) {
            if (!/(?:^|\s)(?:'self'|'strict-dynamic'|\*)(?:\s|$)/i.test(scriptEff)) caps &= ~CAP_SAME_ORIGIN;
            if (!/(?:^|\s)(?:blob:|'strict-dynamic')(?:\s|$)/i.test(scriptEff)) caps &= ~CAP_BLOB_IMPORT;
          }
        }
      }
    } catch (e) { return 0; }
    return caps;
  }

  /** 通过 status.js 向后台查询 webRequest 预检好的 Worker CSP 能力，不主动触发任何页面 CSP / Trusted Types 报错 */
  function requestWorkerCsp(win) {
    // 收到后台响应前（或 SW 缓存未经过 webRequest）只保留不依赖 script-src 且保持原协议的 blob/data 直接拼接
    const state = { caps: CAP_BLOB_CONCAT | CAP_DATA_URL, doc: win.document || null };
    try {
      const doc = win.document;
      const NativeCustomEvent = win.CustomEvent;
      if (!doc || typeof doc.addEventListener !== 'function' || typeof doc.dispatchEvent !== 'function' || typeof NativeCustomEvent !== 'function') {
        return state;
      }
      doc.addEventListener(CSP_RES, (e) => {
        if (e && typeof e.detail === 'string' && /^(?:[0-9]|1[0-5])$/.test(e.detail)) state.caps = Number(e.detail);
      }, { once: true });
      // 先主动问一次：若 status.js 已先运行会 preventDefault() 并去查后台；否则等 status.js 发 CSP_PING 再回一声
      if (doc.dispatchEvent(new NativeCustomEvent(CSP_REQ, { cancelable: true }))) {
        doc.addEventListener(CSP_PING, (e) => {
          if (e && typeof e.preventDefault === 'function') e.preventDefault();
        }, { once: true });
      }
    } catch (e) { /* 查询失败时保持安全默认 */ }
    return state;
  }

  /** 包装 Worker 构造函数：按 CSP 能力将同源与 blob: 脚本用 Blob 包一层，先跑补丁再加载原脚本 */
  function hookWorkers(win, shared, getPatchSource, blobState) {
    const RealWorker = win.Worker;
    const wProto = RealWorker && RealWorker.prototype;
    const URLCtor = win.URL;
    if (typeof RealWorker !== 'function' || !wProto || !URLCtor || shared.hooked.has(wProto)) return blobState || null;
    shared.hooked.add(wProto);

    const origCreate = URLCtor.createObjectURL;
    const origRevoke = URLCtor.revokeObjectURL;
    const origSetTimeout = win.setTimeout;
    const origAtob = win.atob;
    if (typeof origCreate !== 'function' || typeof origRevoke !== 'function') return blobState || null;
    const foreign = win.Function.prototype !== Function.prototype;
    const scrubErr = (e) => { if (shared.scrub) shared.scrub(e, win); };
    const BlobCtor = win.Blob;

    // about:blank / srcdoc iframe 的 location.origin 是 'null'，win.origin 才是真实源
    const getOrigin = () => (win.origin && win.origin !== 'null') ? win.origin : (win.location && win.location.origin);
    // 向后台获取 webRequest 预检的 CSP 能力；about:blank / srcdoc iframe 复用父级状态；不透明源无需查询
    const initOrigin = getOrigin();
    const state = blobState || (initOrigin && initOrigin !== 'null'
      ? requestWorkerCsp(win)
      : { caps: CAP_BLOB_CONCAT | CAP_DATA_URL, doc: win.document || null });

    // 记录页面创建的 JS Blob（上限 64 条，revoke 时同步删），classic blob: Worker 可直接拼接 [patch, origBlob]
    // 避开 worker-src blob: + script-src 'self' 时 importScripts(blob:) 被 script-src 拦住的问题
    const trackedBlobs = new Map();
    const createDesc = Object.getOwnPropertyDescriptor(URLCtor, 'createObjectURL');
    if (createDesc && (createDesc.writable || createDesc.configurable)) {
      const holder = {
        createObjectURL(obj) {
          let url;
          try { url = Reflect.apply(origCreate, this, arguments); }
          catch (e) { scrubErr(e); throw e; }
          if (typeof url === 'string' && BlobCtor && obj instanceof BlobCtor && (!obj.type || /javascript|ecmascript/i.test(obj.type))) {
            if (trackedBlobs.size >= 64) trackedBlobs.delete(trackedBlobs.keys().next().value);
            trackedBlobs.set(url, obj);
          }
          return url;
        },
      };
      const fakeCreate = holder.createObjectURL;
      if (foreign) Object.setPrototypeOf(fakeCreate, win.Function.prototype);
      shared.sources.set(fakeCreate, 'function createObjectURL() { [native code] }');
      Object.defineProperty(URLCtor, 'createObjectURL', {
        value: fakeCreate,
        writable: createDesc.writable, enumerable: createDesc.enumerable, configurable: createDesc.configurable,
      });
    }

    // 对走 import()/importScripts() 的 blobUrl 延迟撤销，避免页面立刻 revokeObjectURL 导致异步加载失败
    const deferredRevokes = new Map();
    const revokeDesc = Object.getOwnPropertyDescriptor(URLCtor, 'revokeObjectURL');
    if (revokeDesc && (revokeDesc.writable || revokeDesc.configurable)) {
      const holder = {
        revokeObjectURL(url) {
          try {
            if (arguments.length > 0) {
              const key = `${url}`;
              trackedBlobs.delete(key);
              if (deferredRevokes.has(key)) {
                deferredRevokes.set(key, true);
                return;
              }
            }
            return Reflect.apply(origRevoke, this, arguments);
          } catch (e) { scrubErr(e); throw e; }
        },
      };
      const fakeRevoke = holder.revokeObjectURL;
      if (foreign) Object.setPrototypeOf(fakeRevoke, win.Function.prototype);
      shared.sources.set(fakeRevoke, 'function revokeObjectURL() { [native code] }');
      Object.defineProperty(URLCtor, 'revokeObjectURL', {
        value: fakeRevoke,
        writable: revokeDesc.writable, enumerable: revokeDesc.enumerable, configurable: revokeDesc.configurable,
      });
    }

    const FakeWorker = function Worker(scriptURL) {
      try {
        if (!new.target) return Reflect.apply(RealWorker, this, arguments); // 让原生去报 "requires 'new'"
        if (arguments.length === 0) return Reflect.construct(RealWorker, arguments, new.target); // 让原生去报 "1 argument required"
        // 页面传了 TrustedScriptURL 或注册了 default policy 说明启用了 Trusted Types，直接走原生避免拦截报错
        const tt = win.trustedTypes;
        if (tt && ((typeof tt.isScriptURL === 'function' && tt.isScriptURL(scriptURL)) || tt.defaultPolicy)) {
          return Reflect.construct(RealWorker, arguments, new.target);
        }
        const options = arguments[1];
        let blobUrl = null;
        try {
          const abs = new URLCtor(`${scriptURL}`, win.document.baseURI);
          let caps = state.caps;
          if (caps) caps &= metaCspCaps(win.document);
          if (caps && state.doc && state.doc !== win.document) caps &= metaCspCaps(state.doc);
          if (abs.protocol === 'data:') {
            if ((caps & CAP_DATA_URL) !== 0) {
              const patchSource = typeof getPatchSource === 'function' ? getPatchSource(false) : getPatchSource;
              const atobFn = typeof origAtob === 'function' ? (s) => Reflect.apply(origAtob, win, [s]) : null;
              const dataUrl = composeDataWorkerUrl(abs.href, patchSource, URLCtor, atobFn);
              if (dataUrl) return Reflect.construct(RealWorker, [dataUrl, options], new.target);
            }
          } else {
            const isBlob = abs.protocol === 'blob:';
            const isModule = !!(options && options.type === 'module');
            const origBlob = isBlob && !isModule ? trackedBlobs.get(abs.href) : null;
            const winOrigin = getOrigin();
            const isSameOrigin = !isBlob && !!winOrigin && winOrigin !== 'null' && abs.origin === winOrigin;
            const canWrap = origBlob
              ? (caps & CAP_BLOB_CONCAT) !== 0
              : isBlob
                ? (caps & (CAP_BLOB_CONCAT | CAP_BLOB_IMPORT)) === (CAP_BLOB_CONCAT | CAP_BLOB_IMPORT)
                : isSameOrigin && (caps & (CAP_BLOB_CONCAT | CAP_SAME_ORIGIN)) === (CAP_BLOB_CONCAT | CAP_SAME_ORIGIN);
            if (canWrap) {
              const patchSource = typeof getPatchSource === 'function' ? getPatchSource(!origBlob, isSameOrigin ? abs.href : null) : getPatchSource;
              let parts;
              if (origBlob) {
                parts = [patchSource, origBlob];
              } else {
                // module worker 用 await import() 会异步挂起，先暂存期间到达的 message 事件，加载完再重放
                const loader = isModule
                  ? 'const __q=[],__c=e=>{e.stopImmediatePropagation();__q.push(e);};self.addEventListener("message",__c);'
                    + 'try{await import(' + JSON.stringify(abs.href) + ');}finally{self.removeEventListener("message",__c);'
                    + 'for(const e of __q)self.dispatchEvent(new MessageEvent("message",{data:e.data,origin:e.origin,lastEventId:e.lastEventId,source:e.source,ports:[...e.ports]}));}\n'
                  : 'importScripts(' + JSON.stringify(abs.href) + ');\n';
                parts = [patchSource + loader];
              }
              blobUrl = origCreate.call(URLCtor, new BlobCtor(parts, { type: 'text/javascript' }));
              const w = Reflect.construct(RealWorker, [blobUrl, options], new.target);
              if (typeof origSetTimeout === 'function') {
                if (isBlob && !origBlob && !deferredRevokes.has(abs.href)) {
                  deferredRevokes.set(abs.href, false);
                  origSetTimeout.call(win, () => {
                    const shouldRevoke = deferredRevokes.get(abs.href);
                    deferredRevokes.delete(abs.href);
                    if (shouldRevoke) origRevoke.call(URLCtor, abs.href);
                  }, 30000);
                }
                origSetTimeout.call(win, () => origRevoke.call(URLCtor, blobUrl), 30000);
              }
              return w;
            }
          }
        } catch (e) {
          if (blobUrl) try { origRevoke.call(URLCtor, blobUrl); } catch (_) { /* 忽略 */ }
        }
        return Reflect.construct(RealWorker, arguments, new.target);
      } catch (e) { scrubErr(e); throw e; }
    };
    Object.setPrototypeOf(FakeWorker, Object.getPrototypeOf(RealWorker));
    Object.defineProperty(FakeWorker, 'prototype', {
      value: RealWorker.prototype, writable: false, enumerable: false, configurable: false,
    });
    Object.defineProperty(RealWorker.prototype, 'constructor', {
      value: FakeWorker, writable: true, enumerable: false, configurable: true,
    });
    shared.sources.set(FakeWorker, 'function Worker() { [native code] }');
    Object.defineProperty(win, 'Worker', {
      value: FakeWorker, writable: true, enumerable: false, configurable: true,
    });
    return state;
  }

  // ======================================================================
  // 六、入口
  // ======================================================================

  // 状态问答与复用 Window 认领事件名（const 不会提升，必须放在入口调用之前）
  const STATUS_REQ = 'v8m2qk7r.q';
  const STATUS_RES = 'v8m2qk7r.r';
  const REALM_SYNC = 'v8m2qk7r.rs';

  const nativeFnToString = Function.prototype.toString; // 补丁前先留着，用来取 patchRealm 的源码
  const EXT_ORIGIN = (() => {
    const m = (new Error().stack || '').match(/chrome-extension:\/\/[^/\s):]+/);
    return m ? m[0] : '';
  })();

  // 测试钩子：测试脚本在 vm 里先放一个 __GEO_LOCALE_TEST__ 对象，这里把内部函数交出去
  const isTest = typeof __GEO_LOCALE_TEST__ === 'object' && __GEO_LOCALE_TEST__;

  const COMPILED_RULES = parseRules(RULES);
  if (isTest) {
    Object.assign(__GEO_LOCALE_TEST__, {
      RULES, COMPILED_RULES, parseRules, parseRule, resolvePolicy, patchRealm, hookFrames, hookWorkers,
      metaCspCaps, composeDataWorkerUrl, buildStatusLabel, installStatusResponder,
      buildWorkerPatchSource: (tz, langs, wholeScript, workerHref) => buildWorkerPatchSource(tz, langs, nativeFnToString.call(patchRealm), wholeScript, workerHref),
    });
    if (__GEO_LOCALE_TEST__.noInstall) return;
  }

  /** 检测本 iframe 是否由同源祖先在初始 about:blank 阶段补丁并复用 Window；是则把新 document 交给祖先的 MutationObserver 并跳过二次补丁 */
  function claimReusedRealm() {
    if (typeof window === 'undefined' || window !== globalThis || window.top === window) return false;
    const NativeCE = typeof CustomEvent === 'function' ? CustomEvent : null;
    if (!NativeCE) return false;
    const dispatch = typeof EventTarget === 'function' && EventTarget.prototype && EventTarget.prototype.dispatchEvent;
    let p = window.parent;
    while (p) {
      try {
        const ev = new NativeCE(REALM_SYNC, { detail: { proto: Date.prototype, doc: document }, cancelable: true });
        if (dispatch ? !Reflect.apply(dispatch, p, [ev]) : !p.dispatchEvent(ev)) return true;
        if (p === p.parent) break;
        p = p.parent;
      } catch (e) { break; }
    }
    return false;
  }

  const policy = resolvePolicy(location.hostname, COMPILED_RULES);
  // SPOOF：改时区，语言改成 SPOOF_LANGUAGES；DIRECT：时区不动，只把语言改成 DIRECT_LANGUAGES。
  // about:blank 等没有主机名的 DIRECT 页面不动（由父页面的 iframe 钩子处理）
  const tz = policy.mode === 'SPOOF' ? policy.tz : null;
  const langs = policy.mode === 'SPOOF' ? SPOOF_LANGUAGES : policy.host ? DIRECT_LANGUAGES : null;
  let applied = false; // 是否真的打上了补丁
  if (tz || langs) {
    if (claimReusedRealm()) {
      applied = true;
    } else {
      const shared = { sources: new WeakMap(), realms: new WeakSet(), hooked: new WeakSet(), childDocs: new WeakMap(), extOrigin: EXT_ORIGIN };
      try {
        patchRealm(globalThis, tz, shared, langs);
        applied = true;
      } catch (e) {
        console.warn('[Geo Locale] 补丁失败:', e);
      }
      if (applied && typeof window !== 'undefined' && window === globalThis) {
        // 仅在 SPOOF（改了时区）站点启用 Worker 补丁；国内/内网 DIRECT 站点不包装，避免无谓拦截与相对路径风险
        // 懒生成 Worker 补丁源码：只在实际调用 new Worker() 时才序列化 patchRealm，避免每个页面/iframe 启动都拷贝一份源码
        let patchFnSrc = null, workerConcatSrc = null, workerLoaderSrc = null;
        const getWorkerSource = PATCH_WORKERS && tz
          ? (wholeScript, workerHref) => {
            if (workerHref) {
              return buildWorkerPatchSource(tz, langs, patchFnSrc || (patchFnSrc = nativeFnToString.call(patchRealm)), wholeScript, workerHref);
            }
            return wholeScript
              ? (workerLoaderSrc || (workerLoaderSrc = buildWorkerPatchSource(tz, langs, patchFnSrc || (patchFnSrc = nativeFnToString.call(patchRealm)), true)))
              : (workerConcatSrc || (workerConcatSrc = buildWorkerPatchSource(tz, langs, patchFnSrc || (patchFnSrc = nativeFnToString.call(patchRealm)), false)));
          }
          : null;
        const blobState = getWorkerSource ? hookWorkers(window, shared, getWorkerSource) : null;
        if (PATCH_IFRAMES) {
          hookFrames(window, tz, shared, langs, getWorkerSource, blobState);
          try {
            window.addEventListener(REALM_SYNC, (ev) => {
              if (ev && ev.stopImmediatePropagation) ev.stopImmediatePropagation();
              const d = ev && ev.detail;
              const observe = d && shared.childDocs.get(d.proto);
              if (!observe) return;
              shared.childDocs.delete(d.proto);
              ev.preventDefault();
              if (d.doc) observe(d.doc);
            }, { capture: true });
          } catch (e) { /* 忽略 */ }
        }
      }
    }
  }
  // 无论哪种情况，都回答状态脚本的询问（见下）
  installStatusResponder(buildStatusLabel(policy, applied));

  // ======================================================================
  // 七、状态应答（给 src/status.js 用，它把状态转给后台，设置工具栏图标颜色）
  //
  // 本文件在页面主环境（world: MAIN）运行，补丁才能改到页面真正的 Date / Intl，但用不了 chrome.* API，
  // 所以由隔离环境的 src/status.js 来问。
  // 两边通过 document 上的 CustomEvent 一问一答，detail 是字符串，可以跨隔离环境传递；
  // 不留任何 DOM 属性或全局变量。只在顶层窗口应答。
  // ======================================================================

  /** 生成工具栏图标悬停提示的文字（以国旗开头，src/background.js 靠它选图标颜色） */
  function buildStatusLabel(policy, applied) {
    const host = policy.host ? policy.host + '：' : '';
    const rule = policy.rule ? '（' + policy.rule + '）' : '';
    if (policy.mode === 'SPOOF') {
      if (applied) return '🇺🇸 ' + host + '已伪装 ' + policy.tz + rule;
      return '⚠️ ' + host + '未伪装（补丁失败' + (policy.rule ? '，' + policy.rule : '') + '）';
    }
    if (policy.host && !applied) {
      return '⚠️ ' + host + '直连（补丁失败' + (policy.rule ? '，' + policy.rule : '') + '）';
    }
    return '🇨🇳 ' + host + '直连' + rule;
  }

  function installStatusResponder(label) {
    try {
      if (typeof window === 'undefined' || window !== globalThis) return;
      if (window.top !== window) return; // iframe 里不应答，图标只反映顶层页面
      const NativeCustomEvent = CustomEvent;
      const send = () => document.dispatchEvent(new NativeCustomEvent(STATUS_RES, { detail: label, cancelable: true }));
      // 先主动发一次：若 status.js 已先运行并 preventDefault()，不再挂监听器；否则只应答一次即摘除，避免事后探测
      if (send()) document.addEventListener(STATUS_REQ, send, { once: true });
    } catch (e) { /* 状态显示失败不影响伪装 */ }
  }

  // ======================================================================
  // 已知限制
  // ======================================================================
  // 1. Worker / SharedWorker / ServiceWorker：
  //    PATCH_WORKERS = true（默认）时，在 SPOOF 站点会把同源及 blob: 的专用 Worker 用 Blob 包一层，
  //    data: 专用 Worker 保持 data: 协议拼接补丁（超 Chrome ~2 MiB URL 上限时回退原生），
  //    使 Worker 里的时区与语言和页面一致；国内/内网 DIRECT 站点不包装。
  //    后台通过 webRequest 只读预检响应头里的 CSP / Trusted Types，页面内同步校验 <meta> CSP，
  //    受限时自动回退原生且不产生控制台 / 扩展拦截报错；离线 Service Worker 缓存等未经过 webRequest
  //    的页面会保守跳过同源 Worker 包装。
  //    副作用：同源 Worker 被 blob: 包装后会还原 self.location 与常用相对 URL 解析（importScripts / fetch / Request /
  //    XMLHttpRequest.open / WebSocket / EventSource / Worker；若脚本地址发生 HTTP 重定向，仍按请求时的原 URL）；
  //    blob: Worker 的 self.location 会变成新的 blob: 地址，data: Worker 的 self.location.href 会包含拼接的
  //    补丁源码（保留原 JS MIME 与 utf-8，去掉 ;base64 等参数；非 UTF-8 字符集回退原生），classic blob:/data: Worker 开头的
  //    "use strict" 会失效，data: module Worker 若有静态外链 import 会在顶层补丁之前执行（可在顶部设 PATCH_WORKERS = false 关闭）。
  //    SharedWorker 和 ServiceWorker（脚本由浏览器按注册地址加载）不处理；
  //    Worker 里再创建的嵌套 Worker 也不处理。
  // 2. iframe：只能处理同源的。跨域 iframe 访问不到它的 window，只能靠浏览器在那个 frame
  //    里按它自己的域名再跑一次本脚本（manifest 里 all_frames: true，默认会跑）。
  //    动态创建的 about:blank / srcdoc iframe 靠同步 DOM 插入钩子、contentWindow getter 与 MutationObserver 补；
  //    若初始 about:blank iframe 随后导航到同源 URL 并复用 Window，子帧会认领已有补丁并沿用父页的 webRequest Worker CSP 判定
  //    （子页自身的 <meta> CSP 仍会动态校验，但子页 HTTP 响应头 CSP 若比父页更严，Worker 仍可能被拦截）。
  //    Element 的 innerHTML / outerHTML 只在 frame 数增加时同步补丁：等量或减少替换（如容器里原有 1 个 iframe，
  //    又被 innerHTML 换成 1 个）之后立刻读 window.frames[i] 拿到的是未补丁的新 window，要等 MutationObserver；
  //    ShadowRoot 的 innerHTML、setHTMLUnsafe、Range.insertNode、document.write 写入的 iframe 也没有同步钩子。
  //    页面自己往 innerHTML 等写入未经 Trusted Types 处理的字符串被拦截时，调用栈顶是本脚本，Chrome 可能记成扩展报错。
  //    sandbox="allow-scripts" 匿名沙箱 iframe 及 window.open 弹出的空白窗口不一定覆盖。
  // 3. Function.prototype.toString 与错误堆栈伪装：
  //    被替换的函数在 toString / Function.prototype.toString.call 下显示 "function xxx() { [native code] }"，
  //    name、length、没有 prototype、不能 new、属性描述符都和原生一致；包装函数同步抛错时会从 Error.stack 剔除本扩展或 Worker
  //    补丁栈帧，不拦截重发 window ErrorEvent（避免 isTrusted 变 false）。
  //    已知边界：页面自定义了 Error.prepareStackTrace 时会跳过栈清理（避免破坏自定义返回值与 Error 属性顺序，扩展栈帧会暴露）；
  //    调用栈深度超过 V8 默认 10 帧（Error.stackTraceLimit）时，剔除包装帧后最多会比原生少 3 帧；
  //    classic blob: / data: Worker 拼接模式里用户自身栈帧存在行号偏移，且 data: Worker 的用户帧 URL 仍包含整条 data: 地址；
  //    另外仍骗不过未捕获异常 / 浏览器控制台级报错归属（如页面自身触发 Trusted Types 拦截）、
  //    从未被补丁的 iframe / worker 里反查、以及引擎级别的检测（比如测各函数的调用耗时）。
  // 4. 不带时区的字符串解析（如 '2025/01/01 10:00'）靠正则判断字符串里有没有写明时区，
  //    极少见的写法可能判错；Intl.DateTimeFormat 的 formatRange 等未特别处理，
  //    因为没写 timeZone 的实例已经被注入了目标时区，结果是对的。
  //    toString 里的时区全称取「该时区近年的标准/夏令时名称」，1970 年以前按现行规则外推夏令时，
  //    与 Chrome 在测试里逐字一致（NY、London、Lord_Howe、Kolkata、Sao_Paulo、Kathmandu），
  //    但个别时区在 1970 年以前的夏令时标记可能与 ICU 原生有出入。
  // 5. 本脚本只改 JS 层看到的时区与语言（HTTP 请求头 Accept-Language 由扩展的 declarativeNetRequest
  //    静态规则改写）；系统时区、其他 HTTP 头、TCP 指纹等不在管辖内。
  //    页面脚本也改不到浏览器原生控件（如 <input type="date"> 的显示格式）和浏览器界面的语言，
  //    它们仍跟随浏览器 / 系统设置。
})();


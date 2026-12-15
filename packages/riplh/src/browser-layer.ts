import type {
  AssetAnalyzeInput,
  AuditInput,
  AuditOptions,
  BrowserAuditOptions,
  BrowserBindingLike,
  BrowserGapRunContext,
  BrowserLayerAdapter,
  BrowserTarget,
  BundleBrowserVerdict,
  BundleScriptProfile,
  CachedAssetSummary,
  CdpSendOptions,
  CdpSessionTransport,
  CruxFieldData,
  FetchedResource,
  FullAuditOutput,
  LighthouseResult,
  ResourceTimingInput,
  SiteAssetCache,
  StylesheetInput,
  SubresourceManifest,
} from './types.js'
import { cachedResponse, utf8Length } from './http-response.js'
import { pathMatches, scriptPaths, withScriptPaths } from './script-paths.js'

const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 11; moto g power (2022)) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Mobile Safari/537.36'
const DESKTOP_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36'
const DEFAULT_QUIET_MS = 300
const MOBILE_BYTES_PER_SECOND = 204_800 // 1.6 Mbps
const DEFAULT_MAX_SETTLE_MS = 1200
// Layout changes beyond a doubling or halving weaken the evidence for text paint timing.
const MAX_TEXT_DOM_RATIO = 2
const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_DOM_RATIO_THRESHOLD = 5.0
const DEFAULT_SCRIPT_DIFF_THRESHOLD = 0.35
const DEFAULT_MAX_CACHED_BODY_BYTES = 512 * 1024
const MAX_SCRIPT_BODY_BYTES = 1_048_576

const INLINE_SCRIPT_RE = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi
const SCRIPT_TYPE_RE = /\btype\s*=\s*["']?([^"'\s>]+)/i
const SCRIPT_SRC_RE = /\bsrc\s*=/i
const HYDRATION_DATA_RE = /__NUXT|__NEXT_DATA__|__next_f\b|__next_s\b|__next_c\b|__BUILD_MANIFEST|__sveltekit_|kit\.start\(|window\.__INITIAL_STATE__|__REMIX_CONTEXT|__remixContext|__ASTRO|___chunkMapping|q:func|window\.pagePath\b|___webpackCompilationHash|__staticRouterHydrationData|__GATSBY|__Docusaurus|GoogleDevelopersObject|import\(["']\/build\/q-|__CF\$cv\$params|\$RC\(|\$RB=\[\];\$RV=|\$RX\(|\$RT=performance\.now|vinext\.navigationRuntime|__reactRouterContext|__reactRouterManifest|\$_TSR\b|__TSR_|qFuncs_|qwikevents|Drupal\.settings|mw\.config\.set|RLCONF\s*=|RLSTATE\s*=|RLPAGEMODULES\s*=|__REQUEST_CONTEXT__|_wpemojiSettings|wp\.i18n\.setLocaleData|elementorFrontendConfig|wc_add_to_cart_params|wpApiSettings|var\s+Shopify\s*=|ShopifyAnalytics|Shopify\.theme|trekkie\.load|window\.BOOMR|web-pixels-manager|__VP_HASH_MAP__|__VP_SITE_DATA__|window\.hubConfig|window\.digitalData|window\._googlesitekit|window\.__INITIAL_DATA__|window\.__WEBAPP_CONFIG__/i
const IGNORED_FINGERPRINT_SCRIPT_RE = /\/cdn-cgi\/scripts\//i
const FRAMEWORK_CHUNK_PATH_RE = /(?:^|\/)(?:_next\/static\/|_nuxt\/|_astro\/|_app\/immutable\/|build\/q-|component---|webpack-runtime|chunks\/|assets\/[^/-]*-[\w-]{6,}\.m?js|core\/bundle-[^/]*\.[0-9a-f]{8,}\.m?js|[^/]+\.[0-9a-f]{12,}\.m?js)/i
const RISKY_INLINE_RE = /createElement|document\.write|importScripts|geolocation|Notification|\beval\s*\(|new\s+Function\b|https?:\/\/[^\s"'`]+\.m?js(?:[?#"'\s`]|$)/i
const INLINE_TOKEN_RE = /\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->|\/\/[^\r\n]*|(['"])(?:\\[\s\S]|(?!\1)[^\\])*\1|`(?:\\[\s\S]|[^\\`$])*`|\b\d+(?:\.\d+)?\b/g
const KEEP_STRING_RE = /https?:\/\/|\.m?js(?:[?#"'\s`]|$)/i
const URL_IN_STRING_RE = /https?:\/\/[^\s"'`<>]+/gi
const SCRIPT_URL_EXT_RE = /\.m?js(?:[?#]|$)/i
const IGNORED_SETTLE_TYPES = new Set(['EventSource', 'WebSocket', 'Ping', 'Media'])
const CRITICAL_INFLIGHT_TYPES = new Set(['Document', 'Stylesheet', 'Script', 'Font', 'XHR', 'Fetch'])
const MULTI_PART_TLDS = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'me.uk',
  'com.au',
  'net.au',
  'org.au',
  'edu.au',
  'gov.au',
  'co.nz',
  'co.jp',
  'ne.jp',
  'or.jp',
  'co.kr',
  'com.br',
  'com.mx',
  'com.cn',
  'com.tw',
  'com.hk',
  'com.sg',
  'co.in',
  'co.za',
  'co.il',
  'com.tr',
  'com.ar',
  'com.pl',
  'co.id',
  'com.my',
  'com.ph',
  'com.vn',
  'com.ua',
])
const LIGHTHOUSE_INSPECTOR_ISSUES = new Set([
  'MixedContentIssue',
  'CookieIssue',
  'BlockedByResponseIssue',
  'HeavyAdIssue',
  'ContentSecurityPolicyIssue',
])

// Helper-only imports never need the scripts sent to Chrome.
let cachedBrowserScripts: ReturnType<typeof createBrowserScripts> | undefined

function createBrowserScripts() {
  const observer = `
(() => {
  const m = window.__riplhCdp = {
    fp: null,
    fcp: null,
    lcp: null,
    lcpUrl: '',
    lcpLoadTime: 0,
    lcpTag: '',
    cls: 0,
    longTasks: [],
    geoOnStart: false,
    notifOnStart: false,
  };
  let sessionVal = 0, sessionStart = 0, prevEnd = 0;
  const recordCls = (entries) => {
    for (const e of entries) {
      // Do not filter hadRecentInput: automated CDP loads have zero user input,
      // and Blink marks layout shifts within 500ms of Target/Page navigation as hadRecentInput.
      if (sessionStart && (e.startTime - prevEnd < 1000) && (e.startTime - sessionStart < 5000)) {
        sessionVal += e.value;
      } else {
        sessionStart = e.startTime;
        sessionVal = e.value;
      }
      prevEnd = e.startTime + e.duration;
      if (sessionVal > m.cls) m.cls = sessionVal;
    }
  };
  let lastTextParent;
  const recordLcp = (entries) => {
    for (const e of entries) {
      const element = e.element;
      const parent = !e.url && element?.parentElement;
      const tag = element?.tagName || '';
      // A text block can replace its first line before the next paint.
      // Remember the parent now, while Chrome still exposes the element.
      m.previousTextPaint = parent && parent === lastTextParent && tag === m.lcpTag &&
        e.startTime - m.lcp <= ${DEFAULT_QUIET_MS} ? m.lcp : 0;
      lastTextParent = parent;
      m.lcp = e.startTime;
      m.lcpUrl = e.url || '';
      m.lcpLoadTime = e.loadTime || 0;
      m.lcpTag = tag;
      obs.lcpElement = element;
    }
  };
  const obs = window.__riplhObs = {};
  try {
    obs.recordPaint = (entries) => {
      for (const e of entries) {
        if (e.name === 'first-paint') m.fp = e.startTime;
        if (e.name === 'first-contentful-paint' && m.fcp === null) {
          m.fcp = e.startTime;
          obs.onContent?.();
        }
      }
    };
    const po = new PerformanceObserver((list) => obs.recordPaint(list.getEntries()));
    po.observe({ type: 'paint', buffered: true });
    obs.paint = po;
  } catch {}
  try {
    const lo = new PerformanceObserver((list) => recordLcp(list.getEntries()));
    lo.observe({ type: 'largest-contentful-paint', buffered: true });
    obs.lcp = lo;
    obs.recordLcp = recordLcp;
  } catch {}
  try {
    const co = new PerformanceObserver((list) => recordCls(list.getEntries()));
    co.observe({ type: 'layout-shift', buffered: true });
    obs.cls = co;
    obs.recordCls = recordCls;
  } catch {}
  const recordTasks = (entries, queued = false) => {
    for (const e of entries) {
      const task = { start: e.startTime, duration: e.duration };
      if (queued && e.name === 'self') task.pageOnly = true;
      m.longTasks.push(task);
    }
  };
  try {
    const to = new PerformanceObserver((list) => recordTasks(list.getEntries()));
    to.observe({ type: 'longtask', buffered: true });
    obs.lt = to;
    obs.recordTasks = recordTasks;
  } catch {}
  try {
    if (navigator.geolocation) {
      for (const fn of ['getCurrentPosition', 'watchPosition']) {
        const orig = navigator.geolocation[fn];
        if (typeof orig === 'function') {
          navigator.geolocation[fn] = function(...args) {
            if (!navigator.userActivation?.isActive) m.geoOnStart = true;
            return orig.apply(this, args);
          };
        }
      }
    }
    if (typeof Notification !== 'undefined' && typeof Notification.requestPermission === 'function') {
      const origReq = Notification.requestPermission;
      Notification.requestPermission = function(...args) {
        if (!navigator.userActivation?.isActive) m.notifOnStart = true;
        return origReq.apply(this, args);
      };
    }
  } catch {}
})();
`

  const inspect = `(() => {
  try {
    const obs = window.__riplhObs;
    if (obs?.lcp && obs.recordLcp) obs.recordLcp(obs.lcp.takeRecords());
    if (obs?.cls && obs.recordCls) obs.recordCls(obs.cls.takeRecords());
    const m = window.__riplhCdp;
    if (obs?.paint && m?.fcp === null) obs.recordPaint(performance.getEntriesByType('paint'));
    // A late text paint can depend on a script absent from the initial HTML.
    // Require both its evaluation after FCP and its callback in the exact paint frame.
    if (m?.fcp > 0 && m.lcp > m.fcp + 50 && !m.lcpUrl && m.lcpTag !== 'IMG' && m.lcpTag !== 'VIDEO') {
      const frames = performance.getEntriesByType('long-animation-frame');
      const frame = frames.find(f => f.presentationTime === m.lcp) ||
        (m.previousTextPaint ? frames.find(f => f.presentationTime === m.previousTextPaint) : undefined);
      const draw = frame?.scripts.find(s => s.invoker === 'FrameRequestCallback' && s.sourceURL);
      if (draw) {
        const init = frames.flatMap(f => f.scripts).find(s => s.sourceURL === draw.sourceURL &&
          (s.invokerType === 'classic-script' || s.invokerType === 'module-script'));
        if (init && init.startTime >= m.fcp && init.startTime < draw.startTime && draw.startTime < m.lcp)
          m.lcpScript = { url: init.sourceURL, start: init.startTime };
      }
    }
    if (m?.fcp > 0 && m.lcp > m.fcp && !m.lcpUrl && !m.lcpScript &&
        m.lcpTag !== 'IMG' && m.lcpTag !== 'VIDEO' && obs?.lcpElement && document.fonts) {
      const family = getComputedStyle(obs.lcpElement).fontFamily.split(',')[0].trim().replace(/^["']|["']$/g, '');
      for (const face of document.fonts) {
        if (face.status === 'loaded' && (face.display === 'auto' || face.display === 'block') &&
            face.family.replace(/^["']|["']$/g, '') === family) {
          m.blockingTextFont = true;
          break;
        }
      }
    }
    if (obs?.lt && obs.recordTasks) {
      // Early work can block delivery of the entire observer batch. Recover it
      // when it overlaps the first quiet window after FCP. Later work on the
      // parent page still needs an observer callback, unlike child frames.
      const pending = obs.lt.takeRecords();
      const fcp = window.__riplhCdp?.fcp;
      const early = fcp != null && pending.some(e => e.name === 'self' &&
        e.startTime < fcp + ${DEFAULT_QUIET_MS} && e.startTime + e.duration > fcp);
      obs.recordTasks(pending.filter(e =>
        (early && e.name === 'self') ||
        e.name === 'same-origin-descendant' || e.name === 'cross-origin-descendant'
      ), true);
    }
    // Attribute work during a blank first paint only when Chrome identifies
    // the initiating script and confirms that it did not block rendering.
    if (m?.fp > 0 && m.fp < m.fcp && m.longTasks.length) {
      const urls = new Set(performance.getEntriesByType('resource')
        .filter(r => r.renderBlockingStatus === 'non-blocking').map(r => r.name));
      const scripts = performance.getEntriesByType('long-animation-frame').flatMap(f => f.scripts);
      let i = 0;
      for (const task of m.longTasks) {
        if (task.start < m.fp || task.start >= m.fcp) continue;
        while (i < scripts.length && scripts[i].startTime < task.start) i++;
        const script = scripts[i];
        if (script && script.startTime < task.start + task.duration && urls.has(script.sourceURL))
          task.scriptUrl = script.sourceURL;
      }
    }
  } catch {}

  const doctypeStr = document.doctype
    ? new XMLSerializer().serializeToString(document.doctype) + '\\n'
    : '';
  const html = doctypeStr + document.documentElement.outerHTML;

  const parseRgba = (s) => {
    if (!s || s === 'transparent') return [0, 0, 0, 0];
    const m = s.match(/rgba?\\(\\s*([\\d.]+)[,\\s]+([\\d.]+)[,\\s]+([\\d.]+)(?:[,\\/\\s]+([\\d.]+%?))?/i);
    if (!m) return null;
    let a = m[4] === undefined ? 1 : (m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]));
    if (Number.isNaN(a)) a = 1;
    return [parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]), Math.max(0, Math.min(1, a))];
  };
  const blend = (fg, bg) => {
    const a = fg[3] + bg[3] * (1 - fg[3]);
    if (a <= 0) return [255, 255, 255, 0];
    return [
      (fg[0] * fg[3] + bg[0] * bg[3] * (1 - fg[3])) / a,
      (fg[1] * fg[3] + bg[1] * bg[3] * (1 - fg[3])) / a,
      (fg[2] * fg[3] + bg[2] * bg[3] * (1 - fg[3])) / a,
      a,
    ];
  };
  const relLum = (rgb) => {
    const ch = (v) => {
      const c = v / 255;
      return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * ch(rgb[0]) + 0.7152 * ch(rgb[1]) + 0.0722 * ch(rgb[2]);
  };
  const contrastRatio = (fg, bg) => {
    const l1 = relLum(fg), l2 = relLum(bg);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  const isVisuallyHidden = (el, cs, r) => {
    if (r.width <= 1 && r.height <= 1) return true;
    if (cs.clip === 'rect(0px, 0px, 0px, 0px)' || cs.clipPath === 'inset(50%)') return true;
    if (r.right <= 0 || r.bottom <= 0) return true;
    const vw = window.innerWidth || 412;
    if (r.left >= vw + 4) return true;
    return false;
  };
  const csCache = new Map();
  const getCS = (el) => {
    let cs = csCache.get(el);
    if (!cs) {
      cs = getComputedStyle(el);
      csCache.set(el, cs);
    }
    return cs;
  };
  const clipHiddenCache = new Map();
  const isClipHiddenAncestor = (el) => {
    let res = clipHiddenCache.get(el);
    if (res !== undefined) return res;
    const cs = getCS(el);
    if (cs.overflow === 'hidden' || cs.overflow === 'clip') {
      const cr = el.getBoundingClientRect();
      res = cr.width <= 1 && cr.height <= 1;
    } else {
      res = false;
    }
    clipHiddenCache.set(el, res);
    return res;
  };
  const hiddenCache = new Map();
  const HIDDEN_RES = { hidden: true, opacity: 0 };
  const isHiddenChain = (el) => {
    const cached = hiddenCache.get(el);
    if (cached) return cached;
    const cs = getCS(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse' || el.getAttribute('aria-hidden') === 'true') {
      hiddenCache.set(el, HIDDEN_RES);
      return HIDDEN_RES;
    }
    const o = parseFloat(cs.opacity);
    const selfOp = Number.isNaN(o) ? 1 : o;
    if (selfOp <= 0.01) {
      hiddenCache.set(el, HIDDEN_RES);
      return HIDDEN_RES;
    }
    const parent = el.parentElement;
    if (!parent || parent.nodeType !== 1) {
      const res = { hidden: false, opacity: selfOp };
      hiddenCache.set(el, res);
      return res;
    }
    if (isClipHiddenAncestor(parent)) {
      hiddenCache.set(el, HIDDEN_RES);
      return HIDDEN_RES;
    }
    const parentRes = isHiddenChain(parent);
    if (parentRes.hidden) {
      hiddenCache.set(el, HIDDEN_RES);
      return HIDDEN_RES;
    }
    const op = parentRes.opacity * selfOp;
    const res = op <= 0.01 ? HIDDEN_RES : { hidden: false, opacity: op };
    hiddenCache.set(el, res);
    return res;
  };

  // 1. Blink-exact WCAG 2.5.8 target-size
  let tsApplicable = false;
  let tsFailures = 0;
  try {
    const sel = 'a[href],button,input:not([type="hidden"]),select,textarea,summary,[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="tab"],[role="switch"],[role="menuitem"],[tabindex]:not([tabindex="-1"])';
    const raw = Array.from(document.querySelectorAll(sel));
    const targets = [];
    for (const el of raw) {
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      const cs = getCS(el);
      if (isVisuallyHidden(el, cs, r)) continue;
      if (isHiddenChain(el).hidden) continue;
      // Inline link in prose exemption (WCAG 2.5.8 / axe-core).
      // Skip DOM walk for >=24px targets once tsApplicable is already true.
      const isLargeTarget = r.width >= 23.9 && r.height >= 23.9;
      let inlineExempt = false;
      if (cs.display === 'inline' && (!isLargeTarget || !tsApplicable)) {
        let blk = el.parentElement;
        while (blk && getCS(blk).display === 'inline') blk = blk.parentElement;
        if (blk) {
          let nonLinkText = false;
          for (const n of blk.childNodes) {
            if (n.nodeType === 3 && n.textContent && n.textContent.trim().length > 0) {
              nonLinkText = true;
              break;
            }
          }
          if (nonLinkText) inlineExempt = true;
        }
      }
      if (!inlineExempt) tsApplicable = true;
      targets.push({ el, r, inlineExempt });
    }
    targets.sort((a, b) => a.r.top - b.r.top);
    const maxBottom = new Array(targets.length);
    let runningMaxBottom = -Infinity;
    for (let i = 0; i < targets.length; i++) {
      if (targets[i].r.bottom > runningMaxBottom) runningMaxBottom = targets[i].r.bottom;
      maxBottom[i] = runningMaxBottom;
    }
    for (let i = 0; i < targets.length; i++) {
      const a = targets[i];
      if (a.inlineExempt) continue;
      if (a.r.width >= 23.9 && a.r.height >= 23.9) continue;
      const cx = (a.r.left + a.r.right) / 2;
      const cy = (a.r.top + a.r.bottom) / 2;
      let underspaced = false;
      for (let j = i + 1; j < targets.length; j++) {
        const b = targets[j];
        if (b.r.top - cy >= 12) break;
        const dx = Math.max(b.r.left - cx, 0, cx - b.r.right);
        const dy = Math.max(b.r.top - cy, 0, cy - b.r.bottom);
        if (dx * dx + dy * dy < 143.5 && !a.el.contains(b.el) && !b.el.contains(a.el)) {
          underspaced = true;
          break;
        }
      }
      if (!underspaced) {
        for (let j = i - 1; j >= 0; j--) {
          if (cy - maxBottom[j] >= 12) break;
          const b = targets[j];
          const dx = Math.max(b.r.left - cx, 0, cx - b.r.right);
          const dy = Math.max(b.r.top - cy, 0, cy - b.r.bottom);
          if (dx * dx + dy * dy < 143.5 && !a.el.contains(b.el) && !b.el.contains(a.el)) {
            underspaced = true;
            break;
          }
        }
      }
      if (underspaced) tsFailures++;
    }
  } catch {}

  // 2. Blink-exact WCAG 1.4.3 color-contrast
  let ccApplicable = false;
  let ccFailures = 0;
  try {
    const mediaRects = [];
    for (const m of document.querySelectorAll('img,picture,video,canvas,svg')) {
      const mr = m.getBoundingClientRect();
      if (mr.width >= 24 && mr.height >= 24) mediaRects.push({ el: m, r: mr });
    }
    const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'VIDEO', 'AUDIO', 'OPTION', 'IFRAME', 'OBJECT', 'SELECT']);
    const checkedEls = new Set();
    const ccRoot = document.body || document.documentElement;
    const walker = document.createTreeWalker(
      ccRoot,
      NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
      {
        acceptNode(n) {
          if (n.nodeType === 1) {
            if (
              skipTags.has(n.tagName)
              || n.getAttribute('aria-hidden') === 'true'
              || n.hasAttribute('disabled')
              || n.getAttribute('aria-disabled') === 'true'
            ) {
              return NodeFilter.FILTER_REJECT;
            }
            return NodeFilter.FILTER_SKIP;
          }
          return n.nodeValue && n.nodeValue.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
        },
      },
    );
    const bgCache = new Map();
    const BG_INCOMPLETE = { incomplete: true, opaque: false, color: [255, 255, 255, 1] };
    const BG_WHITE = { incomplete: false, opaque: false, color: [255, 255, 255, 1] };
    const getEffectiveBg = (node) => {
      if (!node || node.nodeType !== 1) return BG_WHITE;
      const cached = bgCache.get(node);
      if (cached) return cached;
      const ccs = getCS(node);
      if (
        (ccs.mixBlendMode && ccs.mixBlendMode !== 'normal')
        || (ccs.backdropFilter && ccs.backdropFilter !== 'none')
        || (ccs.filter && ccs.filter !== 'none')
        || (ccs.backgroundImage && ccs.backgroundImage !== 'none')
      ) {
        bgCache.set(node, BG_INCOMPLETE);
        return BG_INCOMPLETE;
      }
      const bgc = parseRgba(ccs.backgroundColor);
      const curOp = parseFloat(ccs.opacity);
      const effOp = Number.isNaN(curOp) ? 1 : curOp;
      const layerAlpha = bgc && bgc[3] > 0 ? bgc[3] * effOp : 0;
      if (bgc && layerAlpha >= 0.999) {
        const res = { incomplete: false, opaque: true, color: [bgc[0], bgc[1], bgc[2], 1] };
        bgCache.set(node, res);
        return res;
      }
      const parentBg = getEffectiveBg(node.parentElement);
      if (parentBg.incomplete) {
        bgCache.set(node, BG_INCOMPLETE);
        return BG_INCOMPLETE;
      }
      const color = bgc && layerAlpha > 0
        ? blend([bgc[0], bgc[1], bgc[2], layerAlpha], parentBg.color)
        : parentBg.color;
      const res = { incomplete: false, opaque: parentBg.opaque, color };
      bgCache.set(node, res);
      return res;
    };
    let node;
    while ((node = walker.nextNode()) && checkedEls.size < 400) {
      const el = node.parentElement;
      if (!el || checkedEls.has(el) || skipTags.has(el.tagName)) continue;
      checkedEls.add(el);
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      const cs = getCS(el);
      if (isVisuallyHidden(el, cs, r)) continue;
      const hc = isHiddenChain(el);
      if (hc.hidden) continue;
      if (cs.textShadow && cs.textShadow !== 'none') continue;
      if (cs.backgroundClip === 'text' || cs.webkitBackgroundClip === 'text') continue;
      if (cs.webkitTextFillColor === 'rgba(0, 0, 0, 0)' || cs.webkitTextFillColor === 'transparent') continue;

      const fgRaw = parseRgba(cs.color);
      if (!fgRaw || fgRaw[3] <= 0.01) continue;

      const bgInfo = getEffectiveBg(el);
      if (bgInfo.incomplete) continue;
      // Check if overlapping an <img>/<video>/<svg>/<canvas> behind text (unless opaque bg was found)
      if (!bgInfo.opaque) {
        let overlapsMedia = false;
        for (const mr of mediaRects) {
          if (r.left < mr.r.right && r.right > mr.r.left && r.top < mr.r.bottom && r.bottom > mr.r.top) {
            if (mr.el.contains(el) || el.contains(mr.el)) continue;
            overlapsMedia = true;
            break;
          }
        }
        if (overlapsMedia) continue;
      }

      const bg = bgInfo.color;
      const fgEff = blend([fgRaw[0], fgRaw[1], fgRaw[2], fgRaw[3] * hc.opacity], bg);
      const ratio = contrastRatio(fgEff, bg);
      const fs = parseFloat(cs.fontSize) || 16;
      const fw = parseInt(cs.fontWeight, 10) || (cs.fontWeight === 'bold' ? 700 : 400);
      const isLarge = fs >= 24 || (fs >= 18.66 && fw >= 700);
      const minRatio = isLarge ? 2.995 : 4.495;
      ccApplicable = true;
      if (ratio < minRatio) ccFailures++;
    }
  } catch {}

  // 3. Lighthouse-exact image-aspect-ratio & image-size-responsive (+ natural dimensions map)
  let iarFailures = 0;
  let isrFailures = 0;
  const images = {};
  try {
    const dpr = window.devicePixelRatio || 1;
    const vw = window.innerWidth || 412;
    const vh = window.innerHeight || 823;
    const densityRe = / \\d+(\\.\\d+)?x/;
    for (const img of document.querySelectorAll('img')) {
      if (!img.complete) continue;
      const nw = img.naturalWidth, nh = img.naturalHeight;
      if (!nw || !nh) continue;
      const src = img.currentSrc || img.src || '';
      if (src && !src.startsWith('data:') && !images[src]) images[src] = [nw, nh];
      if (img.src && img.src !== src && !img.src.startsWith('data:') && !images[img.src]) images[img.src] = [nw, nh];
      if (/\\.svg(?:[?#]|$)/i.test(src) || src.startsWith('data:image/svg')) continue;
      const r = img.getBoundingClientRect();
      const dw = r.width, dh = r.height;
      if (dw <= 1 || dh <= 1) continue;
      const cs = getCS(img);
      if (cs.objectFit !== 'fill') continue;

      // image-aspect-ratio (LH THRESHOLD_PX = 2, naturalWidth/Height > 5)
      if (nw > 5 && nh > 5 && cs.visibility !== 'hidden' && cs.display !== 'none' && parseFloat(cs.opacity) > 0.01) {
        const natRatio = nw / nh;
        const targetH = dw / natRatio;
        const targetW = dh * natRatio;
        const match = targetH < targetW ? Math.abs(targetH - dh) < 2.2 : Math.abs(targetW - dw) < 2.2;
        if (!match) iarFailures++;
      }

      // image-size-responsive (LH visible & smaller than viewport, skip pixelated & density srcset)
      const inVp = r.top <= vh && r.bottom >= 0 && r.left <= vw && r.right >= 0;
      const smallerThanVp = dw <= vw && dh <= vh;
      const imgRend = cs.imageRendering;
      if (inVp && smallerThanVp && imgRend !== 'pixelated' && imgRend !== 'crisp-edges' && !densityRe.test(img.srcset || '')) {
        const isSmall = dw <= 64 && dh <= 64;
        const factor = isSmall ? 1.0 : 0.75;
        const expW = dw * dpr * factor;
        const expH = dh * dpr * factor;
        const actualPx = nw * nh;
        const expectedPx = expW * expH;
        if (actualPx < expectedPx && (nw < expW - 4 || nh < expH - 4)) {
          isrFailures++;
        }
      }
    }
  } catch {}

  return {
    html,
    finalUrl: location.href,
    metrics: window.__riplhCdp || {},
    dom: {
      targetSize: { applicable: tsApplicable, failures: tsFailures },
      colorContrast: { applicable: ccApplicable, failures: ccFailures },
      imageAspectRatio: { failures: iarFailures },
      imageSizeResponsive: { failures: isrFailures },
      images,
    },
  };
})`

  // Reuse the paint observer and the same CDP call. A blank background can
  // persist after load while a client-rendered page is still starting up.
  const waitForContent = `(() => {
  const inspect = ${inspect};
  const obs = window.__riplhObs;
  const m = window.__riplhCdp;
  if (!obs?.paint || m?.fcp !== null) return inspect();
  obs.recordPaint(performance.getEntriesByType('paint'));
  if (!m.fp || m.fcp !== null) return inspect();
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ${2 * DEFAULT_QUIET_MS});
    obs.onContent = () => { clearTimeout(timer); resolve(); };
  }).then(() => {
    delete obs.onContent;
    return inspect();
  });
})()`
  return { observer, inspect: `${inspect}()`, waitForContent }
}

function fnv1a64Hex(input: string): string {
  // The FNV prime is 2^40 + 435. Each half times 435 fits exactly in a JS number.
  let high = 0xCBF29CE4
  let low = 0x84222325
  for (let i = 0; i < input.length; i++) {
    low = (low ^ input.charCodeAt(i)) >>> 0
    const product = low * 435
    high = (high * 435 + (low << 8) + Math.floor(product / 2 ** 32)) >>> 0
    low = product >>> 0
  }
  return high.toString(16).padStart(8, '0') + low.toString(16).padStart(8, '0')
}

function base64ToBytes(b64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(b64, 'base64')
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  }
  const binary = atob(b64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++)
    out[i] = binary.charCodeAt(i)
  return out
}

const textDecoder = new TextDecoder('utf-8', { fatal: false })
const assetDecoder = new TextDecoder('utf-8', { fatal: true })

function readAssetBody(body: string, base64Encoded: boolean) {
  if (!base64Encoded)
    return { bodyText: body, decodedBytes: utf8Length(body) }

  const bytes = base64ToBytes(body)
  try {
    return { bodyText: assetDecoder.decode(bytes), decodedBytes: bytes.byteLength }
  }
  catch (error) {
    // Binary responses can still be replayed verbatim, but cannot be analyzed as UTF-8.
    if (!(error instanceof TypeError))
      throw error
    return { bodyText: '', decodedBytes: bytes.byteLength }
  }
}

function getRegistrableDomain(urlOrHost: string): string {
  let host = urlOrHost
  if (host.includes('://')) {
    try {
      host = new URL(host).hostname
    }
    catch {
      return ''
    }
  }
  host = host.toLowerCase().replace(/\.$/, '')
  if (!host || host === 'localhost' || /^\d+(?:\.\d+){3}$/.test(host) || host.includes(':'))
    return host
  const parts = host.split('.')
  if (parts.length <= 2)
    return host
  const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`
  if (MULTI_PART_TLDS.has(lastTwo) && parts.length >= 3)
    return `${parts[parts.length - 3]}.${lastTwo}`
  return lastTwo
}

function normalizeScriptUrl(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.origin}${parsed.pathname}`
  }
  catch {
    return url
  }
}

function isCommentOnlyScript(body: string): boolean {
  let i = 0
  const n = body.length
  while (i < n) {
    const ch = body.charCodeAt(i)
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
      i++
      continue
    }
    if (ch === 47 && i + 1 < n) {
      const next = body.charCodeAt(i + 1)
      if (next === 47) {
        const nl = body.indexOf('\n', i + 2)
        i = nl === -1 ? n : nl + 1
        continue
      }
      if (next === 42) {
        const end = body.indexOf('*/', i + 2)
        if (end === -1)
          return true
        i = end + 2
        continue
      }
    }
    if (ch === 60 && body.startsWith('<!--', i)) {
      const end = body.indexOf('-->', i + 4)
      if (end === -1)
        return true
      i = end + 3
      continue
    }
    return false
  }
  return true
}

function normalizeInlineUrlLiteral(rawUrl: string, pageDomain: string): string {
  try {
    const parsed = new URL(rawUrl)
    const stripped = `${parsed.origin}${parsed.pathname}`
    if (SCRIPT_URL_EXT_RE.test(parsed.pathname))
      return stripped
    const urlDomain = getRegistrableDomain(parsed.hostname)
    if (pageDomain && urlDomain && urlDomain === pageDomain)
      return '$SAME_ORIGIN'
    return stripped
  }
  catch {
    return rawUrl
  }
}

function normalizeInlineScript(code: string, pageDomain = ''): string {
  const normalized = code.replace(INLINE_TOKEN_RE, (tok) => {
    const first = tok.charCodeAt(0)
    // Strip JS/HTML comments without touching `//` inside quoted strings.
    if (first === 47 || first === 60)
      return ' '
    if (first === 34 || first === 39 || first === 96) {
      if (!KEEP_STRING_RE.test(tok))
        return '""'
      return tok.replace(URL_IN_STRING_RE, u => normalizeInlineUrlLiteral(u, pageDomain))
    }
    return '0'
  })
  return normalized.replace(/\s+/g, ' ').trim()
}

function fingerprintFromProfile(origin: string, profile: BundleScriptProfile): string {
  const externalScripts = [...profile.firstPartyScripts, ...profile.thirdPartyScripts].sort()
  return fnv1a64Hex(JSON.stringify({
    origin,
    externalScripts,
    inlineHashes: profile.inlineHashes,
    frameFingerprint: profile.frameFingerprint,
    startupFingerprint: profile.startupFingerprint,
  }))
}

/**
 * Extracts a normalized script bundle profile (first-party scripts, third-party scripts,
 * and structurally normalized executable inline script hashes) for exact and fuzzy deduplication.
 */
export function extractBundleProfile(
  url: string,
  html: string,
  manifest: SubresourceManifest,
): BundleScriptProfile {
  const pageDomain = getRegistrableDomain(url)
  const fpSet = new Set<string>()
  const tpSet = new Set<string>()
  for (const src of manifest.scriptUrls) {
    if (IGNORED_FINGERPRINT_SCRIPT_RE.test(src))
      continue
    const norm = normalizeScriptUrl(src)
    const srcDomain = getRegistrableDomain(norm)
    let pathname = ''
    try {
      pathname = new URL(norm).pathname
    }
    catch {}
    if (!pageDomain || !srcDomain || srcDomain === pageDomain || FRAMEWORK_CHUNK_PATH_RE.test(pathname))
      fpSet.add(norm)
    else
      tpSet.add(norm)
  }
  const firstPartyScripts = [...fpSet].sort()
  const thirdPartyScripts = [...tpSet].sort()

  const inlineHashSet = new Set<string>()
  let pathChecks: BundleScriptProfile['pathChecks']
  const inlineDetails: Record<string, { bytes: number, risky: boolean }> = {}
  let inlineBytes = 0
  INLINE_SCRIPT_RE.lastIndex = 0
  let match = INLINE_SCRIPT_RE.exec(html)
  while (match !== null) {
    const attrs = match[1] ?? ''
    const body = (match[2] ?? '').trim()
    match = INLINE_SCRIPT_RE.exec(html)
    if (!body || SCRIPT_SRC_RE.test(attrs))
      continue
    const typeMatch = SCRIPT_TYPE_RE.exec(attrs)
    const mime = typeMatch ? typeMatch[1]!.toLowerCase() : ''
    if (mime && mime !== 'text/javascript' && mime !== 'application/javascript' && mime !== 'module')
      continue
    if (isCommentOnlyScript(body))
      continue
    if (HYDRATION_DATA_RE.test(body.slice(0, 4096)))
      continue
    const paths = scriptPaths(body)
    if (paths)
      (pathChecks ??= []).push(...paths)
    const normalized = normalizeInlineScript(body, pageDomain)
    const hash = fnv1a64Hex(normalized)
    if (!inlineHashSet.has(hash)) {
      inlineHashSet.add(hash)
      const bytes = body.length
      inlineBytes += bytes
      inlineDetails[hash] = { bytes, risky: RISKY_INLINE_RE.test(body) }
    }
  }
  const inlineHashes = [...inlineHashSet].sort()

  return {
    firstPartyScripts,
    thirdPartyScripts,
    ...(pathChecks ? { pathChecks } : {}),
    ...(manifest.eagerFrameOrigins?.length
      ? { frameFingerprint: fnv1a64Hex(JSON.stringify([...manifest.eagerFrameOrigins].sort())) }
      : {}),
    ...(manifest.startupHandlers?.length
      ? { startupFingerprint: fnv1a64Hex(JSON.stringify([...manifest.startupHandlers].sort())) }
      : {}),
    inlineHashes,
    inlineBytes,
    inlineDetails,
  }
}

export interface ComputeBundleDiffScoreOptions {
  elementCount?: number
  domRatioThreshold?: number
}

export interface MatchBundleVerdictOptions extends ComputeBundleDiffScoreOptions {
  scriptDiffThreshold?: number
  allowBudgetFallback?: boolean
}

/**
 * Computes a continuous bundle divergence score in `[0, 1]` between a page's `BundleScriptProfile`
 * and a cached Layer 2 `BundleBrowserVerdict` (`0.0` = identical, `1.0` = totally different app).
 */
export function computeBundleDiffScore(
  profile: BundleScriptProfile,
  candidate: BundleBrowserVerdict,
  options: ComputeBundleDiffScoreOptions = {},
): number {
  const cp = candidate.profile
  if (!cp)
    return 1

  // 1. First-party scripts
  const pageFp = new Set(profile.firstPartyScripts)
  const candFp = new Set(cp.firstPartyScripts)
  let shared = 0
  let newCount = 0
  let removedCount = 0
  let allDiffAreFrameworkChunks = true
  for (const s of pageFp) {
    if (candFp.has(s)) {
      shared++
    }
    else {
      newCount++
      if (!FRAMEWORK_CHUNK_PATH_RE.test(s))
        allDiffAreFrameworkChunks = false
    }
  }
  for (const s of candFp) {
    if (!pageFp.has(s)) {
      removedCount++
      if (!FRAMEWORK_CHUNK_PATH_RE.test(s))
        allDiffAreFrameworkChunks = false
    }
  }
  const union = shared + newCount + removedCount
  const fpJaccard = union === 0 ? 1 : shared / union
  const fpNewRatio = newCount / Math.max(1, pageFp.size)
  let fpScore = union === 0 ? 0 : (0.60 * (1 - fpJaccard) + 0.40 * fpNewRatio)
  const cleanBp = (candidate.consoleErrors?.length ?? 0) === 0
    && (candidate.deprecations?.length ?? 0) === 0
    && (candidate.thirdPartyCookies?.length ?? 0) === 0
  if (allDiffAreFrameworkChunks && ((shared >= 1 && newCount <= 2) || (shared >= 3 && fpJaccard >= 0.30)))
    fpScore *= 0.45
  else if (newCount === 0 && shared >= 1 && cleanBp && (candidate.tbtMs ?? 0) < 100)
    fpScore *= 0.35
  fpScore = Math.min(1, Math.max(0, fpScore))

  // 2. Third-party scripts
  const pageTp = new Set(profile.thirdPartyScripts)
  const candTp = new Set(cp.thirdPartyScripts)
  let tpShared = 0
  let tpNew = 0
  let tpRemoved = 0
  for (const s of pageTp) {
    if (candTp.has(s))
      tpShared++
    else
      tpNew++
  }
  for (const s of candTp) {
    if (!pageTp.has(s))
      tpRemoved++
  }
  const tpUnion = tpShared + tpNew + tpRemoved
  const tpJaccard = tpUnion === 0 ? 1 : tpShared / tpUnion
  const tpScore = tpUnion === 0
    ? 0
    : Math.min(1, 0.50 * (1 - tpJaccard) + 0.50 * Math.min(1, tpNew * 0.35 + tpRemoved * 0.15))

  // 3. Inline scripts (use max of page-only vs candidate-only bytes to avoid double-counting)
  const pageInlines = new Set(profile.inlineHashes)
  const candInlines = new Set(cp.inlineHashes)
  let inlinesDiffer = false
  let pageOnlyBytes = 0
  let candOnlyBytes = 0
  let hasRiskyInline = false
  for (const h of pageInlines) {
    if (!candInlines.has(h)) {
      inlinesDiffer = true
      const detail = profile.inlineDetails?.[h]
      pageOnlyBytes += detail ? detail.bytes : profile.inlineBytes
      if (detail?.risky)
        hasRiskyInline = true
    }
  }
  for (const h of candInlines) {
    if (!pageInlines.has(h)) {
      inlinesDiffer = true
      const detail = cp.inlineDetails?.[h]
      candOnlyBytes += detail ? detail.bytes : cp.inlineBytes
      if (detail?.risky)
        hasRiskyInline = true
    }
  }
  const effInlineBytes = Math.max(pageOnlyBytes, candOnlyBytes)
  const bytesNorm = Math.min(1, effInlineBytes / 16_384)
  const inlineScore = !inlinesDiffer
    ? 0
    : hasRiskyInline
      ? Math.min(1, 0.55 + 0.45 * bytesNorm)
      : bytesNorm

  // 4. DOM element ratio
  const hasDom = options.elementCount !== undefined
    && options.elementCount > 0
    && candidate.elementCount > 0
  const lowTbtSafe = candidate.tbtMs !== null && candidate.tbtMs < 50
  let domScore = 0
  let ratio = 1
  if (hasDom) {
    ratio = Math.max(
      options.elementCount! / candidate.elementCount,
      candidate.elementCount / options.elementCount!,
    )
    domScore = Math.max(0, Math.min(1, (Math.log2(ratio) - 0.5) / 3.0))
    if (lowTbtSafe)
      domScore *= 0.40
  }

  // Composite + dominance floors
  let score = hasDom
    ? (0.40 * fpScore + 0.25 * tpScore + 0.15 * inlineScore + 0.20 * domScore)
    : ((0.40 * fpScore + 0.25 * tpScore + 0.15 * inlineScore) / 0.80)

  if (pageFp.size > 0 && candFp.size > 0 && shared === 0)
    score = Math.max(score, 0.75)

  const extremeDomRatio = options.domRatioThreshold ?? DEFAULT_DOM_RATIO_THRESHOLD
  if (
    hasDom
    && ratio >= extremeDomRatio
    && !(lowTbtSafe && fpScore <= 0.10 && tpScore === 0 && !hasRiskyInline)
  ) {
    score = Math.max(score, 0.55)
  }

  return Math.min(1, Math.max(0, score))
}

/**
 * Matches a page's `BundleScriptProfile` against an origin pool of cached Layer 2 verdicts
 * using continuous `computeBundleDiffScore` ranking and optional budget fallback.
 */
export function matchBundleVerdict(
  profile: BundleScriptProfile,
  candidates: BundleBrowserVerdict[],
  options: MatchBundleVerdictOptions = {},
): BundleBrowserVerdict | undefined {
  const threshold = options.scriptDiffThreshold ?? DEFAULT_SCRIPT_DIFF_THRESHOLD
  let best: { verdict: BundleBrowserVerdict, score: number, ratio: number } | undefined

  for (const cand of candidates) {
    // Frames and startup handlers can load scripts absent from the parent's bundle.
    if (!options.allowBudgetFallback && (
      !cand.profile || cand.profile.frameFingerprint !== profile.frameFingerprint
      || cand.profile.startupFingerprint !== profile.startupFingerprint
    )) {
      continue
    }
    const score = computeBundleDiffScore(profile, cand, {
      elementCount: options.elementCount,
      domRatioThreshold: options.domRatioThreshold,
    })
    const ratio = options.elementCount !== undefined && options.elementCount > 0 && cand.elementCount > 0
      ? Math.max(options.elementCount / cand.elementCount, cand.elementCount / options.elementCount)
      : 1
    if (
      !best
      || score < best.score
      || (score === best.score && ratio < best.ratio)
    ) {
      best = { verdict: cand, score, ratio }
    }
  }

  if (!best)
    return undefined
  if (options.allowBudgetFallback || best.score <= threshold)
    return best.verdict
  return undefined
}

/**
 * Fingerprint external scripts, normalized executable inline scripts and eager frame origins.
 * JSON and hydration data do not affect the key.
 */
export function computeJsFingerprint(
  url: string,
  html: string,
  manifest: SubresourceManifest,
  assets?: CachedAssetSummary[],
): string {
  let origin = ''
  let pathname = ''
  try {
    const parsed = new URL(url)
    origin = parsed.origin
    pathname = parsed.pathname
  }
  catch {}
  const profile = extractBundleProfile(url, html, manifest)
  const fingerprint = fingerprintFromProfile(origin, profile)
  // Slices have all the asset summaries up front. Give each branch its own
  // persistent key, separate from Chrome's bundle-wide key.
  const checks = assets && withScriptPaths(profile, assets).pathChecks
  if (!checks?.length)
    return fingerprint
  return fnv1a64Hex(JSON.stringify([fingerprint, checks.filter(check => pathMatches(pathname, check))]))
}

export function logNormalScore(val: number, p10: number, med: number): number {
  const lnMed = Math.log(med)
  const lnP10 = Math.log(p10)
  const sigma = (lnMed - lnP10) / (Math.SQRT2 * 0.9061938024368232)
  const z = (Math.log(Math.max(val, 0.0001)) - lnMed) / (sigma * Math.SQRT2)
  const sign = z < 0 ? -1 : 1
  const x = Math.abs(z)
  const t = 1 / (1 + 0.3275911 * x)
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x)
  return Math.max(0, Math.min(1, 0.5 * (1 - sign * y)))
}

export function recomputeCategoryScores(lhr: LighthouseResult): void {
  for (const cat of Object.values(lhr.categories)) {
    if (!cat?.auditRefs)
      continue
    // Match the Rust category rules after replacing static results with browser data.
    if (cat.id === 'performance' && lhr.gatherMode === 'snapshot') {
      cat.score = null
      continue
    }
    const fraction = cat.categoryScoreDisplayMode === 'fraction'
    let score = 0
    let weight = 0
    for (const ref of cat.auditRefs) {
      if (!fraction && ref.weight <= 0)
        continue
      const audit = lhr.audits[ref.id]
      if (audit?.score == null)
        continue
      const mode = audit.scoreDisplayMode
      if (mode === 'notApplicable' || mode === 'manual' || mode === 'informative' || mode === 'error')
        continue
      score += fraction ? Number(audit.score >= 0.9) : audit.score * ref.weight
      weight += fraction ? 1 : ref.weight
    }
    cat.score = weight ? Math.round((score / weight) * 100) / 100 : null
  }
}

export function createWebSocketCdpTransport(
  ws: WebSocket,
  options: { accept?: boolean, onClose?: () => Promise<void> | void, commandTimeoutMs?: number } = {},
): CdpSessionTransport {
  if (options.accept && 'accept' in ws && typeof (ws as any).accept === 'function')
    (ws as any).accept()

  let nextId = 1
  const pending = new Map<number, { resolve: (v: any) => void, reject: (e: any) => void }>()
  const listeners = new Map<string, Array<(p: any) => void>>()
  const cmdTimeout = options.commandTimeoutMs ?? 15_000

  const ready = ws.readyState === 1
    ? Promise.resolve()
    : new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve(), { once: true })
        ws.addEventListener('error', () => reject(new Error('CDP WebSocket connection failed')), { once: true })
      })

  ws.addEventListener('message', (ev: MessageEvent) => {
    const raw = typeof ev.data === 'string'
      ? ev.data
      : textDecoder.decode(ev.data as ArrayBuffer)
    const msg = JSON.parse(raw)
    if (msg.id) {
      const p = pending.get(msg.id)
      if (p) {
        pending.delete(msg.id)
        if (msg.error)
          p.reject(new Error(`${msg.error.message} (${msg.error.code})`))
        else
          p.resolve(msg.result)
      }
    }
    else if (msg.method) {
      const key = msg.sessionId ? `${msg.sessionId}:${msg.method}` : msg.method
      const fns = listeners.get(key)
      if (fns) {
        for (const fn of fns)
          fn(msg.params)
      }
    }
  })

  ws.addEventListener('close', () => {
    for (const [, p] of pending)
      p.reject(new Error('CDP WebSocket closed before response'))
    pending.clear()
  })

  return {
    supportsDocumentResponsePause: !options.accept && !!ws.url && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(ws.url).hostname),
    async send(method, params = {}, sessionId, sendOptions?: CdpSendOptions) {
      if (sendOptions?.signal?.aborted)
        throw sendOptions.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
      await ready
      if (sendOptions?.signal?.aborted)
        throw sendOptions.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
      const id = nextId++
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params }
      const effectiveTimeout = sendOptions?.timeoutMs ?? cmdTimeout
      return new Promise((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const onAbort = () => {
          if (pending.delete(id)) {
            clearTimeout(timer)
            reject(sendOptions?.signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
          }
        }
        const cleanup = () => {
          clearTimeout(timer)
          sendOptions?.signal?.removeEventListener('abort', onAbort)
        }
        timer = setTimeout(() => {
          if (pending.delete(id)) {
            cleanup()
            reject(new Error(`CDP command timed out: ${method}`))
          }
        }, effectiveTimeout)
        sendOptions?.signal?.addEventListener('abort', onAbort, { once: true })
        pending.set(id, {
          resolve: (v) => {
            cleanup()
            resolve(v)
          },
          reject: (e) => {
            cleanup()
            reject(e)
          },
        })
        ws.send(JSON.stringify(payload))
      })
    },
    on(method, handler, sessionId) {
      const key = sessionId ? `${sessionId}:${method}` : method
      let list = listeners.get(key)
      if (!list) {
        list = []
        listeners.set(key, list)
      }
      list.push(handler)
    },
    clearSession(sessionId) {
      for (const key of [...listeners.keys()]) {
        if (key.startsWith(`${sessionId}:`))
          listeners.delete(key)
      }
    },
    async close() {
      try {
        ws.close()
      }
      catch {}
      await options.onClose?.()
    },
  }
}

function isCdpTransport(target: BrowserTarget): target is CdpSessionTransport {
  return typeof (target as CdpSessionTransport).send === 'function'
    && typeof (target as CdpSessionTransport).on === 'function'
    && typeof (target as CdpSessionTransport).clearSession === 'function'
}

function isCloudflareBinding(target: BrowserTarget): target is BrowserBindingLike {
  return (typeof (target as BrowserBindingLike).acquire === 'function' && typeof (target as BrowserBindingLike).connectSession === 'function')
    || typeof (target as BrowserBindingLike).fetch === 'function'
}

export interface ConnectedBrowser {
  transport: CdpSessionTransport
  defaultMobileCpuRate: number
  close: () => Promise<void>
}

export async function connectBrowserTarget(target: BrowserTarget): Promise<ConnectedBrowser> {
  if (isCdpTransport(target)) {
    return {
      transport: target,
      // Real CDP CPU throttling slows renderer IPC/paint as well as JS; rate 3 matches Lighthouse 13's simulated 4x Moto G Power TBT.
      defaultMobileCpuRate: 3,
      close: async () => { await target.close?.() },
    }
  }
  if ('connect' in target && typeof target.connect === 'function') {
    const transport = await target.connect()
    return {
      transport,
      defaultMobileCpuRate: target.cpuThrottleRate ?? 3,
      close: async () => {
        await transport.close?.()
        await target.close?.()
      },
    }
  }
  if ('wsUrl' in target && typeof target.wsUrl === 'string') {
    const ws = new WebSocket(target.wsUrl)
    const transport = createWebSocketCdpTransport(ws)
    return {
      transport,
      defaultMobileCpuRate: target.cpuThrottleRate ?? 3,
      close: async () => {
        await transport.close?.()
        await target.close?.()
      },
    }
  }
  if (isCloudflareBinding(target)) {
    let sessionId: string | undefined
    let ws: WebSocket | null | undefined
    if (typeof target.acquire === 'function' && typeof target.connectSession === 'function') {
      const session = await target.acquire({ targets: true })
      sessionId = session.sessionId
      const conn = await target.connectSession(sessionId)
      const resp = await conn.webSocket.fetch('https://browser-binding.invalid', {
        headers: { Upgrade: 'websocket' },
      })
      ws = resp.webSocket
    }
    else if (typeof target.fetch === 'function') {
      const acq = await target.fetch('http://fake.host/v1/acquire')
      if (!acq.ok)
        throw new Error(`Cloudflare Browser Rendering acquire failed: HTTP ${acq.status}`)
      const data = await acq.json() as { sessionId: string }
      sessionId = data.sessionId
      const resp = await target.fetch(`http://fake.host/v1/connectDevtools?browser_session=${encodeURIComponent(sessionId)}`, {
        headers: { Upgrade: 'websocket' },
      })
      ws = resp.webSocket
    }
    if (!ws)
      throw new Error('Cloudflare Browser Rendering binding did not return a WebSocket')

    const transport = createWebSocketCdpTransport(ws, {
      accept: true,
      onClose: async () => {
        if (sessionId && typeof target.closeSession === 'function')
          await target.closeSession(sessionId).catch(() => {})
      },
    })
    return {
      transport,
      // Calibrated on Cloudflare Browser Rendering container vCPUs (rate 2 matches desktop 4x Moto G Power TBT).
      defaultMobileCpuRate: 2,
      close: async () => { await transport.close?.() },
    }
  }
  throw new Error('Unsupported browser target provided to createAuditor({ browser })')
}

function setBinaryAudit(lhr: LighthouseResult, id: string, title: string, pass: boolean, detailsText?: string): void {
  const existing = lhr.audits[id]
  lhr.audits[id] = {
    id,
    title: existing?.title || title,
    description: existing?.description || title,
    score: pass ? 1 : 0,
    scoreDisplayMode: 'binary',
    displayValue: pass ? undefined : detailsText,
    explanation: pass ? undefined : detailsText,
  }
}

function setMetricAudit(
  lhr: LighthouseResult,
  id: string,
  title: string,
  description: string,
  valueMs: number,
  p10: number,
  med: number,
  unit: 's' | 'ms' = 's',
): void {
  const rounded = Math.round(valueMs)
  lhr.audits[id] = {
    id,
    title: lhr.audits[id]?.title || title,
    description: lhr.audits[id]?.description || description,
    score: Math.round(logNormalScore(rounded, p10, med) * 100) / 100,
    scoreDisplayMode: 'numeric',
    numericValue: rounded,
    numericUnit: 'millisecond',
    displayValue: unit === 's' ? `${(rounded / 1000).toFixed(1)} s` : `${rounded} ms`,
  }
}

interface CdpReqRecord {
  requestId: string
  errorText?: string
  frameId?: string
  fromCache?: boolean
  url?: string
  origin?: string
  method?: string
  type?: string
  priority?: string
  initiatorType?: string
  startTs?: number
  endTs?: number
  encodedDataLength?: number
  status?: number
  headers?: Record<string, string>
  protocol?: string
  mimeType?: string
}

interface CdpMetricsSnapshot {
  fcp?: number | null
  lcp?: number | null
  lcpUrl?: string
  lcpLoadTime?: number
  lcpTag?: string
  lcpScript?: { url: string, start: number }
  blockingTextFont?: boolean
  cls?: number
  longTasks?: Array<{ start: number, duration: number, pageOnly?: boolean, scriptUrl?: string }>
  geoOnStart?: boolean
  notifOnStart?: boolean
}

function textPaintDelay(postFcpMs: number): number {
  return postFcpMs <= 50 ? 0 : Math.min(4000, postFcpMs * 1.1)
}

// Estimate which scripts finish after simulated FCP if they use the entire
// mobile connection and finish in the order observed by Chrome.
function scriptsAfterMobileFcp(requests: CdpReqRecord[], fcpMs: number): Set<string> {
  const budget = fcpMs * MOBILE_BYTES_PER_SECOND / 1000
  const scripts = requests.filter(r => r.type === 'Script' && r.endTs !== undefined)
    .sort((a, b) => a.endTs! - b.endTs!)
  const seen = new Set<string>()
  const late = new Set<string>()
  let bytes = 0
  for (const script of scripts) {
    // A later refetch cannot delay the first execution of the same URL.
    if (!script.url || seen.has(script.url))
      continue
    seen.add(script.url)
    if (script.encodedDataLength && script.encodedDataLength > 0) {
      bytes += script.encodedDataLength
      if (bytes > budget)
        late.add(script.url)
    }
  }
  return late
}

const REQUEST_PRIORITIES = ['VeryLow', 'Low', 'Medium', 'High', 'VeryHigh']
const PAINT_RESOURCES = new Set(['Document', 'Stylesheet', 'Script', 'Font', 'Image'])

// Estimate a busy mobile link using only successful transfers in the same
// frame that finished by the target and had at least its initial priority.
function mobileTransferTimeMs(target: CdpReqRecord, requests: CdpReqRecord[]): number {
  const priority = REQUEST_PRIORITIES.indexOf(target.priority ?? '')
  if (priority < 0 || !target.frameId || target.endTs === undefined || target.fromCache)
    return 0
  let bytes = 0
  for (const r of requests) {
    if (r.frameId !== target.frameId || r.fromCache || r.endTs === undefined || r.endTs > target.endTs)
      continue
    if (!r.status || r.status < 200 || r.status >= 300 || !r.encodedDataLength || r.encodedDataLength < 0)
      continue
    if (PAINT_RESOURCES.has(r.type ?? '') && REQUEST_PRIORITIES.indexOf(r.priority ?? '') >= priority)
      bytes += r.encodedDataLength
  }
  return bytes / MOBILE_BYTES_PER_SECOND * 1000
}

interface PaintEstimate {
  ms: number
  blockingFont?: boolean
  script?: { transferMs: number, renderMs: number }
  requestStart?: number
  requestEnd?: number
}

function refineCdpLanternLcp(input: {
  isDesktop: boolean
  rustFcpMs: number
  rustTextLcpMs?: number
  mainOrigin: string
  mainFrameId?: string
  mainStartTs?: number
  finishedReqs: CdpReqRecord[]
  metrics: CdpMetricsSnapshot
}): PaintEstimate | null {
  const { isDesktop, rustFcpMs, mainOrigin, finishedReqs, metrics } = input
  if (typeof metrics.fcp !== 'number' || !Number.isFinite(metrics.fcp) || metrics.fcp <= 0)
    return null

  const rtt = isDesktop ? 40 : 150
  const throughputBps = isDesktop ? 1_280_000 : MOBILE_BYTES_PER_SECOND
  const obsFcp = metrics.fcp
  const obsLcp = typeof metrics.lcp === 'number' && metrics.lcp > 0 ? Math.max(metrics.lcp, obsFcp) : obsFcp
  const postFcpDelta = Math.max(0, obsLcp - obsFcp)

  let lcpReq: CdpReqRecord | null = null
  for (const r of finishedReqs) {
    if (r.type === 'Document')
      continue
    if (metrics.lcpUrl && r.url === metrics.lcpUrl && !lcpReq) {
      lcpReq = r
      break
    }
  }

  // Case 1: Chrome observed a real image LCP element with a matched CDP network record.
  if (lcpReq && (lcpReq.encodedDataLength || 0) > 0) {
    const lcpBytes = lcpReq.encodedDataLength || 0
    const chainRtts = lcpReq.initiatorType === 'script' ? 2 * rtt : rtt
    const originRtt = lcpReq.origin && lcpReq.origin !== mainOrigin ? 2 * rtt : 0
    const requestStart = rustFcpMs + chainRtts + originRtt
    const requestEnd = requestStart + (lcpBytes / throughputBps) * 1000
    const directMs = requestEnd + Math.min(2500, postFcpDelta * 0.8)
    // Like Lantern, keep the direct path for same-frame paints. For a later
    // image, average it with a pessimistic path bounded below by wire time.
    const transferMs = !isDesktop && postFcpDelta > 0 && lcpReq.type === 'Image' && lcpReq.frameId === input.mainFrameId
      ? mobileTransferTimeMs(lcpReq, finishedReqs)
      : 0
    const extraMs = Math.max(0, transferMs - directMs) / 2
    return { ms: directMs + extraMs, requestStart, requestEnd: requestEnd + extraMs }
  }

  // Case 2: Chrome observed a text LCP (no image URL).
  // Ignore small gaps unless Chrome observed a blocking font between paints.
  // When text LCP painted later (e.g. webfont or post-hydration hero text), add
  // the observed post-FCP delta without pulling in a static `<img>` `rustLcpMs` guess.
  if (!metrics.lcpUrl) {
    const directMs = rustFcpMs + textPaintDelay(postFcpDelta)
    const script = metrics.lcpScript
    if (!isDesktop && script && script.start >= obsFcp && script.start < obsLcp) {
      const req = finishedReqs.find(r => r.type === 'Script' && r.url === script.url && r.frameId === input.mainFrameId)
      if (req?.status && req.status >= 200 && req.status < 300 && req.encodedDataLength && req.encodedDataLength > 0) {
        // The callback needs the script first. Overlap its transfer with FCP,
        // then keep only the observed time from evaluation to presentation.
        const transferMs = mobileTransferTimeMs(req, finishedReqs)
        const renderMs = obsLcp - script.start
        if (transferMs > 0 && transferMs + renderMs > directMs)
          return { ms: transferMs + renderMs, script: { transferMs, renderMs } }
      }
    }
    // A blocking face can finish just one frame after first paint. Project
    // its stylesheet and font transfers onto the mobile link even then.
    if (!isDesktop && metrics.blockingTextFont && input.mainStartTs && input.mainFrameId && input.rustTextLcpMs) {
      const first = input.mainStartTs + obsFcp / 1000
      const last = input.mainStartTs + obsLcp / 1000
      let bytes = 0
      let stylesheetEnd = 0
      let fontStart = Infinity
      for (const r of finishedReqs) {
        if ((r.type !== 'Font' && r.type !== 'Stylesheet') || r.frameId !== input.mainFrameId || r.fromCache
          || !r.status || r.status < 200 || r.status >= 300 || !r.encodedDataLength || r.encodedDataLength < 0
          || !r.endTs || r.endTs > last || !r.url?.startsWith('http') || r.priority !== 'VeryHigh') {
          continue
        }
        if (r.type === 'Stylesheet' && r.endTs <= first)
          stylesheetEnd = Math.max(stylesheetEnd, r.endTs)
        else if (r.type === 'Font' && r.endTs > first && r.startTs && r.startTs <= first)
          fontStart = Math.min(fontStart, r.startTs)
        else
          continue
        bytes += r.encodedDataLength
      }
      // Count the two round trips only for sequential requests. A preloaded
      // font can overlap the stylesheet and first paint.
      if (stylesheetEnd && Number.isFinite(fontStart) && fontStart >= stylesheetEnd) {
        // The font group may contain other faces. Bound its cost by the
        // simulated text paint and never shorten the observed delay.
        const ms = Math.min(input.rustTextLcpMs, rustFcpMs + 2 * rtt + bytes / throughputBps * 1000)
        if (ms > directMs)
          return { ms, blockingFont: true }
      }
    }
    return { ms: directMs }
  }

  // Case 3: Image LCP without a matched CDP network record (e.g. data URI / video poster / cache).
  return { ms: rustFcpMs + rtt + Math.min(3000, postFcpDelta) }
}

function setTbtAudit(lhr: LighthouseResult, tbtMs: number, isDesktop: boolean, note?: string): void {
  const p10 = isDesktop ? 150 : 200
  const med = isDesktop ? 350 : 600
  const rounded = Math.round(tbtMs)
  lhr.audits['total-blocking-time'] = {
    id: 'total-blocking-time',
    title: 'Total Blocking Time',
    description: 'Sum of blocking portions of long tasks between FCP and load settle.',
    score: Math.round(logNormalScore(rounded, p10, med) * 100) / 100,
    scoreDisplayMode: 'numeric',
    numericValue: rounded,
    numericUnit: 'millisecond',
    displayValue: `${rounded} ms`,
    explanation: note,
  }
}

function setClsAudit(lhr: LighthouseResult, cls: number, note?: string): void {
  const score = cls <= 0.0001
    ? 1
    : Math.round(logNormalScore(cls, 0.1, 0.25) * 100) / 100
  const rounded = Math.round(cls * 1000) / 1000
  lhr.audits['cumulative-layout-shift'] = {
    id: 'cumulative-layout-shift',
    title: 'Cumulative Layout Shift',
    description: 'Cumulative Layout Shift measures the movement of visible elements within the viewport.',
    score,
    scoreDisplayMode: 'numeric',
    numericValue: rounded,
    numericUnit: 'unitless',
    displayValue: rounded.toFixed(3),
    explanation: note,
  }
}

function updateLcpBreakdown(lhr: LighthouseResult, estimate: PaintEstimate): void {
  const breakdown = lhr.audits['lcp-breakdown-insight']
  if (breakdown?.details?.type !== 'table')
    return
  const items = breakdown.details.items
  const ttfb = items.find(item => item.subpart === 'Time to first byte')?.duration
  const render = items.find(item => item.subpart === 'Element render delay')
  if (typeof ttfb === 'number' && render) {
    const lcpMs = Math.round(estimate.ms)
    const delay = items.find(item => item.subpart === 'Resource load delay')
    const duration = items.find(item => item.subpart === 'Resource load duration')
    const start = Math.max(ttfb, Math.round(estimate.requestStart ?? ttfb))
    const end = Math.max(start, Math.round(estimate.requestEnd ?? start))
    if (delay)
      delay.duration = start - ttfb
    if (duration)
      duration.duration = end - start
    render.duration = Math.max(0, lcpMs - end)
    breakdown.description = 'Estimated LCP phases based on simulated loading and browser paint timing.'
    breakdown.displayValue = `TTFB ${ttfb} ms / LCP ${lcpMs} ms`
  }
}

export interface ApplyBundleVerdictOptions {
  domRatioThreshold?: number
  scriptDiffScore?: number
  budgetFallback?: boolean
  reuseTextPaint?: boolean
}

export function applyBundleVerdict(
  output: FullAuditOutput,
  verdict: BundleBrowserVerdict,
  options: ApplyBundleVerdictOptions = {},
): FullAuditOutput {
  const threshold = options.budgetFallback
    ? Number.POSITIVE_INFINITY
    : (options.domRatioThreshold ?? DEFAULT_DOM_RATIO_THRESHOLD)
  const lhr = output.lhr
  setBinaryAudit(lhr, 'errors-in-console', 'Browser errors were logged to the console', verdict.consoleErrors.length === 0, verdict.consoleErrors.slice(0, 3).join('; '))
  setBinaryAudit(lhr, 'deprecations', 'Avoids deprecated APIs', verdict.deprecations.length === 0, verdict.deprecations.slice(0, 3).join('; '))
  setBinaryAudit(lhr, 'third-party-cookies', 'Avoids third-party cookies', verdict.thirdPartyCookies.length === 0, verdict.thirdPartyCookies.slice(0, 3).join('; '))
  setBinaryAudit(lhr, 'inspector-issues', 'No issues in the Issues panel in Chrome DevTools', verdict.inspectorIssues.length === 0, verdict.inspectorIssues.slice(0, 3).join('; '))
  setBinaryAudit(lhr, 'geolocation-on-start', 'Avoids requesting the geolocation permission on page load', !verdict.geoOnStart)
  setBinaryAudit(lhr, 'notification-on-start', 'Avoids requesting the notification permission on page load', !verdict.notifOnStart)

  const pageEls = Math.max(1, output.stats.elementCount)
  const refEls = Math.max(1, verdict.elementCount)
  const ratio = Math.max(pageEls / refEls, refEls / pageEls)
  const lowTbtSafe = verdict.tbtMs !== null && verdict.tbtMs < 50
  const reason = options.budgetFallback ? 'origin budget fallback' : 'matching JS fingerprint'
  // Limit speculative non-blocking JS costs for similar text pages. Keep this
  // page's document, blocking resource and layout costs through its own FCP.
  const fcp = lhr.audits['first-contentful-paint']?.numericValue
  const lcp = lhr.audits['largest-contentful-paint']
  if (options.reuseTextPaint && verdict.paint?.kind === 'text' && typeof fcp === 'number' && lcp?.numericValue) {
    // A script can update the fragment after drawing. Match the original request
    // and the final document so the transfer cost never spreads to a sibling.
    const script = verdict.paint.script
    const font = verdict.paint.font
    const samePage = (script?.requestedUrl ?? font?.requestedUrl ?? verdict.paint.pageUrl) === lhr.requestedUrl
      && verdict.sourceUrl.split('#', 1)[0] === lhr.finalUrl.split('#', 1)[0]
    // The static FCP can already include the stylesheet transfer on a repeat.
    const estimate = Math.round(samePage && font
      ? Math.max(fcp, font.paintMs)
      : Math.max(fcp + verdict.paint.delayMs, samePage && script ? script.transferMs + script.renderMs : 0))
    // Hydration can expand the measured page beyond the size limit for siblings.
    if (samePage || (ratio <= Math.min(MAX_TEXT_DOM_RATIO, threshold) && estimate < lcp.numericValue)) {
      const desktop = verdict.formFactor === 'desktop'
      setMetricAudit(lhr, lcp.id, lcp.title, lcp.description, estimate, desktop ? 1200 : 2500, desktop ? 2400 : 4000)
      lhr.audits[lcp.id]!.explanation = samePage && script
        ? 'Includes the mobile transfer and rendering time of the script that drew this text.'
        : `Estimated from this page's first paint and the text paint delay observed on ${verdict.sourceUrl}.`
      updateLcpBreakdown(lhr, { ms: estimate })
    }
  }
  const tbtMs = verdict.sourceUrl !== lhr.finalUrl && verdict.sharedTbtMs !== undefined ? verdict.sharedTbtMs : verdict.tbtMs
  if (tbtMs !== null && (ratio <= threshold || lowTbtSafe)) {
    setTbtAudit(lhr, tbtMs, verdict.formFactor === 'desktop', `Inherited from ${verdict.sourceUrl} (${reason})`)
  }
  const hasClsAlready = lhr.audits['cumulative-layout-shift']?.score !== null && lhr.audits['cumulative-layout-shift']?.score !== undefined
  // Hydration can expand the same document beyond the cross-page size limit.
  if (!hasClsAlready && verdict.cls != null && (verdict.sourceUrl === lhr.finalUrl || ratio <= threshold || verdict.cls <= 0.05)) {
    setClsAudit(lhr, verdict.cls, `Inherited from ${verdict.sourceUrl} (${reason})`)
  }

  recomputeCategoryScores(lhr)
  output.layer = 'hybrid-deduped'
  output.browserProvenance = {
    layer: 'hybrid-deduped',
    jsFingerprint: verdict.jsFingerprint,
    inheritedFrom: verdict.sourceUrl,
    ...(options.scriptDiffScore !== undefined ? { scriptDiffScore: Math.round(options.scriptDiffScore * 10_000) / 10_000 } : {}),
    ...(options.budgetFallback ? { budgetFallback: true } : {}),
  }
  return output
}

function isHtmlContentType(contentType: string | null | undefined): boolean {
  if (!contentType)
    return true
  const mime = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  return mime === '' || mime === 'text/html' || mime === 'application/xhtml+xml'
}

function createAbortError(signal?: AbortSignal): unknown {
  return signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError')
}

async function raceWithTimeoutAndSignal<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
  timeoutMessage = 'Operation timed out',
): Promise<T> {
  if (signal?.aborted)
    throw createAbortError(signal)
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        onAbort = () => reject(createAbortError(signal))
        timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs)
        signal?.addEventListener('abort', onAbort, { once: true })
      }),
    ])
  }
  finally {
    if (timer)
      clearTimeout(timer)
    if (onAbort)
      signal?.removeEventListener('abort', onAbort)
  }
}

function escapeCdpUrlPattern(url: string): string {
  return url.replace(/[\\*?]/g, '\\$&')
}

async function replayPatterns(cache: SiteAssetCache, origin: string) {
  if (!cache.getHttpResponse)
    return
  if (cache.listHttpResponseUrls) {
    try {
      const prefix = `${origin}/`
      const patterns = []
      for (const url of await cache.listHttpResponseUrls()) {
        if (url !== origin && !url.startsWith(prefix))
          continue
        patterns.push({ urlPattern: escapeCdpUrlPattern(url), requestStage: 'Request' })
        if (patterns.length === 100)
          break
      }
      return patterns.length ? patterns : undefined
    }
    catch {
      // A missing cache index still permits lookups by URL.
    }
  }
  const urlPattern = `${escapeCdpUrlPattern(origin)}/*`
  return [
    { urlPattern, resourceType: 'Stylesheet', requestStage: 'Request' },
    { urlPattern, resourceType: 'Script', requestStage: 'Request' },
  ]
}

function inferImageFormat(
  contentType: string | null | undefined,
  url: string,
): 'png' | 'jpeg' | 'gif' | 'webp' | 'avif' | 'svg' | undefined {
  const ct = contentType?.toLowerCase() ?? ''
  if (ct.includes('avif'))
    return 'avif'
  if (ct.includes('webp'))
    return 'webp'
  if (ct.includes('png'))
    return 'png'
  if (ct.includes('jpeg') || ct.includes('jpg'))
    return 'jpeg'
  if (ct.includes('gif'))
    return 'gif'
  if (ct.includes('svg'))
    return 'svg'
  try {
    const pathname = new URL(url).pathname.toLowerCase()
    if (pathname.endsWith('.avif'))
      return 'avif'
    if (pathname.endsWith('.webp'))
      return 'webp'
    if (pathname.endsWith('.png'))
      return 'png'
    if (pathname.endsWith('.jpg') || pathname.endsWith('.jpeg'))
      return 'jpeg'
    if (pathname.endsWith('.gif'))
      return 'gif'
    if (pathname.endsWith('.svg'))
      return 'svg'
  }
  catch {}
  return undefined
}

export interface BrowserGapRunParams {
  cdp: CdpSessionTransport
  url: string
  cache: SiteAssetCache
  options: AuditOptions
  crux: CruxFieldData | null
  staticJsFingerprint?: string
  staticProfile?: BundleScriptProfile
  signal?: AbortSignal
  browserOptions: BrowserAuditOptions
  defaultMobileCpuRate: number
  pendingDisposals?: Set<Promise<void>>
  fetchSiteFile: (origin: string, path: string) => Promise<FetchedResource>
  audit: (input: AuditInput) => FullAuditOutput
  auditAsync?: (input: AuditInput) => Promise<FullAuditOutput>
  analyzeAsset: (input: AssetAnalyzeInput) => CachedAssetSummary
  analyzeAssetAsync?: (input: AssetAnalyzeInput) => Promise<CachedAssetSummary>
  registerStylesheetAsync?: (content: string) => Promise<string | undefined>
  hasStylesheet?: (contentHash: string) => boolean
  extractSubresourceManifest: (input: { url: string, html: string, finalUrl?: string | null }) => SubresourceManifest
  onDocument?: (html: string, finalUrl: string) => void
}

export async function runBrowserGapAudit(params: BrowserGapRunParams): Promise<FullAuditOutput> {
  const { cdp, url, cache, options, crux, staticJsFingerprint, staticProfile, signal, browserOptions, defaultMobileCpuRate, pendingDisposals, fetchSiteFile, audit, auditAsync, analyzeAsset, analyzeAssetAsync, registerStylesheetAsync, hasStylesheet, extractSubresourceManifest, onDocument } = params
  if (signal?.aborted)
    throw createAbortError(signal)

  const isDesktop = options.formFactor === 'desktop'
  const cpuRate = browserOptions.cpuThrottleRate ?? (isDesktop ? 1 : defaultMobileCpuRate)
  const quietMs = browserOptions.quietMs ?? DEFAULT_QUIET_MS
  const navTimeoutMs = browserOptions.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxCachedBodyBytes = browserOptions.maxCachedBodyBytes ?? DEFAULT_MAX_CACHED_BODY_BYTES

  const origin0 = new URL(url).origin
  // Navigation can fail before we await these parallel cache reads.
  const siteFilesPromise = Promise.all([
    fetchSiteFile(origin0, '/robots.txt'),
    options.includeAgentic === false ? Promise.resolve(null) : fetchSiteFile(origin0, '/llms.txt'),
  ]).then(files => ({ files }), (error: unknown) => ({ error }))

  const patternsPromise = replayPatterns(cache, origin0)

  const { browserContextId } = await cdp.send('Target.createBrowserContext', { disposeOnDetach: true }, undefined, { signal })
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId }, undefined, { signal })
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true }, undefined, { signal })

  const consoleErrors: string[] = []
  const deprecations: string[] = []
  const thirdPartyCookies: string[] = []
  const inspectorIssues: string[] = []
  const reqMeta = new Map<string, CdpReqRecord>()
  let replaySizes: Map<string, number> | undefined
  const finishedReqs: CdpReqRecord[] = []
  const inflightIds = new Set<string>()
  const attachedChildSessions: string[] = []
  let mainDoc = null as CdpReqRecord | null
  let unreachable = false
  const redirectChain: string[] = []
  let ttfbMs: number | null = null
  let lastNetActivityMs = Date.now()
  let lastCriticalNetActivityMs = lastNetActivityMs
  let lastThirdPartyScriptFinishedAt: number | null = null
  let hasFontRequest = false
  let onSettleActivity: (() => void) | undefined
  let cdpCacheHits = 0
  let cdpCacheMisses = 0
  let sessionClosed = false
  let disposed = false

  let loadFired = false
  let dclAt: number | null = null
  let loadResolve!: () => void
  const loadDone = new Promise<void>((r) => {
    loadResolve = r
  })

  const isCriticalReq = (type: string, method?: string): boolean => {
    if (!type)
      return true
    if ((type === 'XHR' || type === 'Fetch') && method && method.toUpperCase() === 'POST')
      return false
    return CRITICAL_INFLIGHT_TYPES.has(type)
  }

  const countCriticalInflight = (): number => {
    let count = 0
    for (const id of inflightIds) {
      const m = reqMeta.get(id)
      if (!m || isCriticalReq(String(m.type ?? ''), m.method))
        count++
    }
    return count
  }

  const disposeContext = (): Promise<void> => {
    if (disposed)
      return Promise.resolve()
    disposed = true
    sessionClosed = true
    onSettleActivity = undefined
    for (const childSid of attachedChildSessions)
      cdp.clearSession(childSid)
    cdp.clearSession(sessionId)
    const p = raceWithTimeoutAndSignal(
      cdp.send('Target.disposeBrowserContext', { browserContextId }, undefined, { timeoutMs: 2000 }).catch(() => {}),
      2000,
    ).catch(() => {})
    if (pendingDisposals) {
      pendingDisposals.add(p)
      void p.finally(() => pendingDisposals.delete(p))
    }
    return p
  }

  const bindDiagnosticListeners = (sid: string): void => {
    cdp.on('Runtime.exceptionThrown', (ev) => {
      consoleErrors.push(ev.exceptionDetails?.text || 'Uncaught exception')
    }, sid)
    cdp.on('Runtime.consoleAPICalled', (ev) => {
      if (ev.type === 'error')
        consoleErrors.push(String(ev.args?.[0]?.value ?? ev.args?.[0]?.description ?? 'console.error'))
    }, sid)
    cdp.on('Log.entryAdded', (ev) => {
      const entry = ev?.entry
      if (entry?.level !== 'error')
        return
      const text = String(entry.text ?? 'Console error')
      if (text.includes('ERR_BLOCKED_BY_CLIENT.Inspector'))
        return
      consoleErrors.push(text)
    }, sid)
    cdp.on('Audits.issueAdded', ({ issue }) => {
      if (!issue)
        return
      const code = String(issue.code ?? '')
      if (code === 'DeprecationIssue') {
        deprecations.push(issue.details?.deprecationIssueDetails?.type || 'deprecation')
        return
      }
      if (code === 'CookieIssue') {
        const d = issue.details?.cookieIssueDetails
        const warns: string[] = d?.cookieWarningReasons || []
        const excl: string[] = d?.cookieExclusionReasons || []
        inspectorIssues.push(code)
        if (warns.includes('WarnThirdPartyPhaseout') || excl.includes('ExcludeThirdPartyPhaseout'))
          thirdPartyCookies.push(d?.cookie?.name || d?.rawCookieLine || 'cookie')
        return
      }
      if (LIGHTHOUSE_INSPECTOR_ISSUES.has(code))
        inspectorIssues.push(code)
    }, sid)
  }

  const attachChildSession = (childSid: string): void => {
    attachedChildSessions.push(childSid)
    bindDiagnosticListeners(childSid)
    cdp.on('Target.attachedToTarget', (ev) => {
      if (ev?.sessionId && (ev.targetInfo?.type === 'iframe' || ev.targetInfo?.type === 'page'))
        attachChildSession(String(ev.sessionId))
    }, childSid)
    void Promise.all([
      cdp.send('Audits.enable', {}, childSid).catch(() => {}),
      cdp.send('Log.enable', {}, childSid).catch(() => {}),
      cdp.send('Runtime.enable', {}, childSid).catch(() => {}),
      cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, childSid).catch(() => {}),
    ])
  }

  try {
    const fetchPatterns = await patternsPromise

    // Chrome spends CPU enforcing the slowdown even while waiting for HTML.
    // Pause in our observer so the first inline script cannot race the rate change.
    const deferThrottle = cpuRate > 1 && cdp.supportsDocumentResponsePause
    const scripts = cachedBrowserScripts ??= createBrowserScripts()
    const observer = deferThrottle ? `debugger;\n${scripts.observer}` : scripts.observer
    const throttle = () => cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuRate }, sessionId, { signal })
    let resumed: Promise<unknown> | undefined
    const setupCalls: Array<Promise<any>> = [
      cdp.send('Page.enable', {}, sessionId, { signal }),
      cdp.send('Network.enable', {}, sessionId, { signal }),
      cdp.send('Runtime.enable', {}, sessionId, { signal }),
      cdp.send('Log.enable', {}, sessionId, { signal }),
      cdp.send('Audits.enable', {}, sessionId, { signal }),
      cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId, { signal }).catch(() => {}),
      cdp.send('Emulation.setDeviceMetricsOverride', isDesktop
        ? { width: 1350, height: 940, deviceScaleFactor: 1, mobile: false }
        : { width: 412, height: 823, deviceScaleFactor: 1.75, mobile: true }, sessionId, { signal }),
      cdp.send('Emulation.setUserAgentOverride', { userAgent: isDesktop ? DESKTOP_UA : MOBILE_UA }, sessionId, { signal }),
      cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: observer }, sessionId, { signal }),
    ]
    if (fetchPatterns) {
      setupCalls.push(cdp.send('Fetch.enable', { patterns: fetchPatterns }, sessionId, { signal }))
    }
    if (deferThrottle) {
      setupCalls.push(cdp.send('Debugger.enable', { maxScriptsCacheSize: 0 }, sessionId, { signal }))
      cdp.on('Debugger.paused', () => {
        if (resumed || sessionClosed || signal?.aborted)
          return
        // Disabling the debugger resumes execution. Wait for Chrome to confirm the rate first.
        resumed = throttle().then(() => cdp.send('Debugger.disable', {}, sessionId, { signal }))
        // A paused page cannot fire load. Wake the waiter and rethrow below.
        resumed.catch(loadResolve)
      }, sessionId)
    }
    else if (cpuRate > 1) {
      setupCalls.push(throttle())
    }
    await Promise.all(setupCalls)

    cdp.on('Target.attachedToTarget', (ev) => {
      if (ev?.sessionId && (ev.targetInfo?.type === 'iframe' || ev.targetInfo?.type === 'page'))
        attachChildSession(String(ev.sessionId))
    }, sessionId)

    if (fetchPatterns) {
      cdp.on('Fetch.requestPaused', async (ev) => {
        if (sessionClosed || signal?.aborted)
          return
        const reqUrl = String(ev.request?.url ?? '')
        if (ev.request?.method === 'GET' && cache.getHttpResponse) {
          const cached = await cache.getHttpResponse(reqUrl)
          if (sessionClosed || signal?.aborted)
            return
          if (cached) {
            cdpCacheHits++
            // Chrome reports the decoded body size for a fulfilled request.
            // Fetch can pause before Network.requestWillBeSent arrives.
            if (ev.networkId && cached.transferBytes > 0) {
              replaySizes ??= new Map()
              replaySizes.set(ev.networkId, cached.transferBytes)
            }
            try {
              await cdp.send('Fetch.fulfillRequest', {
                requestId: ev.requestId,
                responseCode: cached.status,
                responseHeaders: cached.responseHeaders,
                body: cached.bodyBase64,
              }, sessionId)
              return
            }
            catch {
              replaySizes?.delete(ev.networkId)
            }
          }
        }
        if (sessionClosed || signal?.aborted)
          return
        cdpCacheMisses++
        try {
          await cdp.send('Fetch.continueRequest', { requestId: ev.requestId }, sessionId)
        }
        catch {}
      }, sessionId)
    }

    bindDiagnosticListeners(sessionId)

    cdp.on('Network.requestWillBeSent', (ev) => {
      const reqType = String(ev.type ?? '')
      const reqMethod = typeof ev.request?.method === 'string' ? ev.request.method : undefined
      if (reqType === 'Font')
        hasFontRequest = true
      if (!IGNORED_SETTLE_TYPES.has(reqType)) {
        const now = Date.now()
        lastNetActivityMs = now
        if (isCriticalReq(reqType, reqMethod))
          lastCriticalNetActivityMs = now
        // Chrome uses an empty loader ID for worker requests. The page session
        // can see them start without ever receiving the completion event.
        if (ev.loaderId !== '')
          inflightIds.add(ev.requestId)
      }
      if (ev.type === 'Document') {
        if (ev.redirectResponse?.url)
          redirectChain.push(String(ev.redirectResponse.url))
      }
      let reqOrigin = ''
      try {
        reqOrigin = new URL(String(ev.request?.url ?? '')).origin
      }
      catch {}
      const meta: CdpReqRecord = {
        requestId: ev.requestId,
        frameId: ev.frameId,
        url: ev.request?.url,
        origin: reqOrigin,
        method: reqMethod,
        type: ev.type,
        priority: ev.request?.initialPriority,
        initiatorType: ev.initiator?.type,
        startTs: typeof ev.timestamp === 'number' ? ev.timestamp : undefined,
      }
      reqMeta.set(ev.requestId, meta)
      // A client-side redirect can fail before the next response sends headers.
      if (reqType === 'Document' && (!mainDoc || (meta.frameId && meta.frameId === mainDoc.frameId))) {
        mainDoc = meta
        loadFired = false
        ttfbMs = null
      }
      if (!IGNORED_SETTLE_TYPES.has(reqType))
        onSettleActivity?.()
    }, sessionId)

    cdp.on('Network.responseReceived', (ev) => {
      const meta: CdpReqRecord = reqMeta.get(ev.requestId) || { requestId: ev.requestId, url: ev.response?.url, type: ev.type }
      const reqType = String(ev.type ?? meta.type ?? '')
      if (reqType === 'Font')
        hasFontRequest = true
      if (!IGNORED_SETTLE_TYPES.has(reqType)) {
        const now = Date.now()
        lastNetActivityMs = now
        if (isCriticalReq(reqType, meta.method))
          lastCriticalNetActivityMs = now
      }
      const headers: Record<string, string> = {}
      for (const [k, v] of Object.entries(ev.response?.headers || {}))
        headers[k.toLowerCase()] = String(v)
      meta.status = ev.response?.status
      meta.fromCache = ev.response?.fromDiskCache || ev.response?.fromPrefetchCache || ev.response?.fromServiceWorker
      meta.headers = headers
      meta.protocol = ev.response?.protocol
      meta.mimeType = ev.response?.mimeType
      meta.url = ev.response?.url
      if (meta.url) {
        try {
          meta.origin = new URL(meta.url).origin
        }
        catch {}
      }
      if (ev.type === 'Document' && (!mainDoc || meta === mainDoc)) {
        mainDoc = meta
        if (typeof ev.response?.timing?.receiveHeadersEnd === 'number')
          ttfbMs = ev.response.timing.receiveHeadersEnd
      }
      reqMeta.set(ev.requestId, meta)
    }, sessionId)

    cdp.on('Network.loadingFinished', (ev) => {
      inflightIds.delete(ev.requestId)
      const meta = reqMeta.get(ev.requestId)
      if (!meta)
        return
      const reqType = String(meta.type ?? '')
      const now = Date.now()
      if (!IGNORED_SETTLE_TYPES.has(reqType)) {
        lastNetActivityMs = now
        if (isCriticalReq(reqType, meta.method))
          lastCriticalNetActivityMs = now
      }
      if (meta.type === 'Script' && meta.origin) {
        const docDomain = getRegistrableDomain(mainDoc?.origin || origin0)
        if (getRegistrableDomain(meta.origin) !== docDomain)
          lastThirdPartyScriptFinishedAt = now
      }
      meta.encodedDataLength = replaySizes?.get(ev.requestId) ?? ev.encodedDataLength
      meta.endTs = typeof ev.timestamp === 'number' ? ev.timestamp : undefined
      finishedReqs.push({ ...meta })
      onSettleActivity?.()
    }, sessionId)

    cdp.on('Network.loadingFailed', (ev) => {
      inflightIds.delete(ev.requestId)
      const meta = reqMeta.get(ev.requestId)
      // Chrome can commit the response headers before the body breaks.
      if (meta?.type === 'Document')
        meta.errorText = ev.errorText || 'Incomplete document'
      const reqType = String(meta?.type ?? '')
      if (!IGNORED_SETTLE_TYPES.has(reqType)) {
        const now = Date.now()
        lastNetActivityMs = now
        if (isCriticalReq(reqType, meta?.method))
          lastCriticalNetActivityMs = now
      }
      onSettleActivity?.()
    }, sessionId)

    cdp.on('Page.frameNavigated', ({ frame }) => {
      if (!frame.parentId)
        unreachable = Boolean(frame.unreachableUrl)
    }, sessionId)

    cdp.on('Page.domContentEventFired', () => {
      if (dclAt === null)
        dclAt = Date.now()
    }, sessionId)

    cdp.on('Page.loadEventFired', () => {
      loadFired = true
      loadResolve()
      onSettleActivity?.()
    }, sessionId)

    const navStart = Date.now()
    const navigation = await cdp.send('Page.navigate', { url }, sessionId, { timeoutMs: navTimeoutMs, signal })
    if (navigation?.errorText)
      throw new Error(`Navigation failed for ${url} (${navigation.errorText})`)

    await new Promise<void>((resolve, reject) => {
      let settled = false
      let navTimer: ReturnType<typeof setTimeout> | undefined
      let dclPoll: ReturnType<typeof setInterval> | undefined
      let onAbort: (() => void) | undefined
      const cleanup = () => {
        clearTimeout(navTimer)
        if (dclPoll)
          clearInterval(dclPoll)
        if (onAbort)
          signal?.removeEventListener('abort', onAbort)
      }
      const done = () => {
        if (settled)
          return
        settled = true
        cleanup()
        resolve()
      }
      onAbort = () => {
        if (settled)
          return
        settled = true
        cleanup()
        reject(createAbortError(signal))
      }
      if (signal?.aborted) {
        onAbort()
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      navTimer = setTimeout(done, navTimeoutMs)
      dclPoll = setInterval(() => {
        if (dclAt === null)
          return
        const now = Date.now()
        const sinceDcl = now - dclAt
        const critInflight = countCriticalInflight()
        const critIdleFor = now - lastCriticalNetActivityMs
        const idleFor = now - lastNetActivityMs
        if (
          (sinceDcl >= 4000 && critInflight === 0)
          || sinceDcl >= 6000
          || (sinceDcl >= 1500 && critInflight === 0 && critIdleFor >= 600)
          || (sinceDcl >= 1000 && idleFor >= 1000 && critInflight <= 1)
        ) {
          done()
        }
      }, 50)
      void loadDone.then(done)
    })
    // A pause during stopLoading is too late to validate the measurement.
    const resumeAtLoad = resumed
    if (resumeAtLoad)
      await resumeAtLoad

    const documentPending = () => !loadFired && mainDoc && inflightIds.has(mainDoc.requestId)
    const documentTimeout = () => new Error(`Navigation failed for ${url} (document timed out)`)
    if (!loadFired && !signal?.aborted) {
      // stopLoading may leave a partial DOM without a loadingFailed event.
      if (documentPending())
        throw documentTimeout()
      await cdp.send('Page.stopLoading', {}, sessionId, { timeoutMs: 1000 }).catch(() => {})
    }

    function requireDocument(doc: CdpReqRecord | null) {
      if (doc?.errorText)
        throw new Error(`Navigation failed for ${url} (${doc.errorText})`)
      if (!doc?.status)
        throw new Error(`Navigation failed for ${url} (no document response)`)
      const contentType = doc.headers?.['content-type'] || doc.mimeType
      if (!isHtmlContentType(contentType))
        throw new Error(`Skipping non-HTML response (${contentType}) for ${doc.url || url}`)
      return doc
    }
    const initialDoc = requireDocument(mainDoc)
    if (deferThrottle && !resumeAtLoad)
      throw new Error(`Cannot confirm CPU throttling before page scripts for ${url}`)

    // Cold Auto and forced browser audits have no static profile. Read the
    // response during the quiet period and reuse it for the bundle verdict.
    const rawDocUrl = initialDoc.url || url
    let rawManifest: SubresourceManifest | undefined
    const rawMainDocPromise: Promise<string | undefined> = (!staticJsFingerprint && initialDoc.requestId)
      ? cdp.send('Network.getResponseBody', { requestId: initialDoc.requestId }, sessionId, { timeoutMs: 2000, signal })
          .then((b: { body?: string, base64Encoded?: boolean }) => {
            if (!b?.body)
              return undefined
            return b.base64Encoded ? textDecoder.decode(base64ToBytes(b.body)) : String(b.body)
          })
          .catch(() => undefined)
      : Promise.resolve(undefined)

    if (quietMs > 0) {
      if (signal?.aborted)
        throw createAbortError(signal)
      const settleStart = Date.now()
      const hasCallerQuiet = browserOptions.quietMs !== undefined
      const alreadyWaitedPostDcl = !loadFired && dclAt !== null && (settleStart - dclAt >= 1000)
      // A startup handler can import another script after load. Give it the
      // same rendering window as a third-party script present at load.
      const allowStartupGrace = !hasCallerQuiet && !alreadyWaitedPostDcl
      let startupGraceMs = allowStartupGrace && staticProfile?.startupFingerprint ? 600 : 0
      let maxSettleMs = Math.max(quietMs, hasCallerQuiet ? Math.min(DEFAULT_MAX_SETTLE_MS, quietMs * 4) : DEFAULT_MAX_SETTLE_MS)
      if (alreadyWaitedPostDcl)
        maxSettleMs = Math.min(maxSettleMs, 200)
      if (hasFontRequest) {
        const fontsCapMs = Math.min(300, maxSettleMs)
        await raceWithTimeoutAndSignal(
          cdp.send('Runtime.evaluate', { expression: 'document.fonts ? document.fonts.ready : Promise.resolve()', awaitPromise: true }, sessionId, { timeoutMs: fontsCapMs, signal }).catch(() => {}),
          fontsCapMs,
          signal,
        ).catch((err) => {
          if (signal?.aborted)
            throw err
        })
      }
      const docDomain = getRegistrableDomain(mainDoc?.origin || origin0)
      const hasThirdPartyScript = lastThirdPartyScriptFinishedAt !== null
        || finishedReqs.some(r => r.type === 'Script' && r.origin && getRegistrableDomain(r.origin) !== docDomain)
      const rawMinSettle = hasThirdPartyScript
        ? (lastThirdPartyScriptFinishedAt !== null
            ? Math.max(200, 600 - (Date.now() - lastThirdPartyScriptFinishedAt))
            : 600)
        : 200
      const minSettleMs = alreadyWaitedPostDcl
        ? Math.min(200, maxSettleMs)
        : Math.min(maxSettleMs, hasCallerQuiet ? Math.min(quietMs, rawMinSettle) : rawMinSettle)

      await new Promise<void>((resolve, reject) => {
        let settled = false
        let wakeTimer: ReturnType<typeof setTimeout> | undefined

        const finish = (err?: unknown) => {
          if (settled)
            return
          settled = true
          clearTimeout(wakeTimer)
          onSettleActivity = undefined
          if (onAbort)
            signal?.removeEventListener('abort', onAbort)
          if (err)
            reject(err)
          else
            resolve()
        }

        function onAbort() {
          finish(createAbortError(signal))
        }

        // Even one outstanding download can replace the largest element or move
        // the layout. Keep the caller's quiet period and the existing deadline.
        const hasPendingPaintResource = () => {
          if (hasCallerQuiet || alreadyWaitedPostDcl || !mainDoc?.frameId)
            return false
          for (const id of inflightIds) {
            const req = reqMeta.get(id)
            if (req?.frameId !== mainDoc.frameId)
              continue
            if (req.type === 'Script' || req.type === 'Stylesheet' || req.type === 'Font')
              return true
            if (req.type === 'Image' && (req.priority === 'High' || req.priority === 'VeryHigh'))
              return true
            // A single startup request can still populate the page after load.
            if ((req.type === 'Fetch' || req.type === 'XHR') && req.method === 'GET'
              && req.origin && req.origin === mainDoc.origin && req.priority !== 'Low' && req.priority !== 'VeryLow') {
              return true
            }
          }
          return false
        }

        const schedule = () => {
          if (settled)
            return
          clearTimeout(wakeTimer)
          const now = Date.now()
          // A new main document can replace a loaded page during the quiet period.
          if (documentPending()) {
            const remaining = navStart + navTimeoutMs - now
            if (remaining <= 0)
              finish(documentTimeout())
            else
              wakeTimer = setTimeout(schedule, remaining)
            return
          }
          const deadline = settleStart + maxSettleMs + startupGraceMs
          if (now >= deadline) {
            finish()
            return
          }
          const minEnd = Math.max(settleStart + minSettleMs, (lastThirdPartyScriptFinishedAt ?? 0) + startupGraceMs)
          const pending = inflightIds.size > 2 || hasPendingPaintResource()
          if (now >= minEnd && !pending && now - lastNetActivityMs >= quietMs) {
            finish()
            return
          }
          const target = pending
            ? deadline
            : Math.min(deadline, Math.max(minEnd, lastNetActivityMs + quietMs))
          wakeTimer = setTimeout(schedule, Math.max(1, target - now))
        }

        if (signal?.aborted) {
          onAbort()
          return
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        onSettleActivity = schedule
        if (allowStartupGrace && !staticProfile) {
          void rawMainDocPromise.then((rawHtml) => {
            if (!rawHtml || settled)
              return
            rawManifest = extractSubresourceManifest({ url, html: rawHtml, finalUrl: rawDocUrl })
            if (rawManifest.startupHandlers?.length) {
              startupGraceMs = 600
              schedule()
            }
          }).catch(finish)
        }
        schedule()
      })
    }

    if (signal?.aborted)
      throw createAbortError(signal)

    interface DomInspectPayload {
      html?: string
      finalUrl?: string
      metrics?: CdpMetricsSnapshot
      dom?: {
        targetSize?: { applicable: boolean, failures: number }
        colorContrast?: { applicable: boolean, failures: number }
        imageAspectRatio?: { failures: number }
        imageSizeResponsive?: { failures: number }
        images?: Record<string, [number, number]>
      }
    }

    const evaluateDomInspect = async (): Promise<DomInspectPayload> => {
      try {
        const res = await raceWithTimeoutAndSignal(
          cdp.send('Runtime.evaluate', {
            expression: browserOptions.quietMs === undefined ? scripts.waitForContent : scripts.inspect,
            awaitPromise: true,
            returnByValue: true,
          }, sessionId, { timeoutMs: 6000, signal }),
          6000,
          signal,
          'DOM inspection timed out',
        )
        const val = res?.result?.value
        if (typeof val === 'string')
          return JSON.parse(val || '{}') as DomInspectPayload
        if (val && typeof val === 'object')
          return val as DomInspectPayload
        return {}
      }
      catch (err) {
        if (signal?.aborted)
          throw err
        return {}
      }
    }

    // Pipeline CPU throttle reset + DOM inspection over CDP (FIFO session ordering applies rate 1 before evaluate).
    const [, inspected] = await Promise.all([
      cpuRate > 1
        ? cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }, sessionId, { timeoutMs: 2000, signal }).catch(() => {})
        : Promise.resolve(),
      evaluateDomInspect(),
    ])
    let html = typeof inspected.html === 'string' ? inspected.html : ''
    if (!html && !signal?.aborted) {
      try {
        const fallback = await raceWithTimeoutAndSignal(
          cdp.send('Runtime.evaluate', {
            expression: 'document.documentElement ? document.documentElement.outerHTML : ""',
            returnByValue: true,
          }, sessionId, { timeoutMs: 3000, signal }),
          3000,
          signal,
          'Fallback outerHTML timed out',
        )
        if (typeof fallback?.result?.value === 'string')
          html = fallback.result.value
      }
      catch (err) {
        if (signal?.aborted)
          throw err
      }
    }
    const finalUrl = typeof inspected.finalUrl === 'string' ? inspected.finalUrl : ''
    if (documentPending())
      throw documentTimeout()
    const inspectedDoc = requireDocument(mainDoc)
    if (unreachable || finalUrl.startsWith('chrome-error:'))
      throw new Error(`Navigation failed for ${url} (Chrome error page)`)
    const metrics: CdpMetricsSnapshot = inspected.metrics ?? {}
    const dom = inspected.dom
    const domImages = dom?.images

    const resolvedFinalUrl = finalUrl || url
    const finalOrigin = new URL(resolvedFinalUrl).origin
    const finalDomain = getRegistrableDomain(finalOrigin)
    const stylesheets: StylesheetInput[] = []
    const cachedAssets: CachedAssetSummary[] = []
    const resources: ResourceTimingInput[] = []
    const seenUrls = new Set<string>()
    const uniqueReqs: Array<{ req: CdpReqRecord, kind: 'stylesheet' | 'script' | 'image' | 'font' | 'other' }> = []
    const lcpUrl = metrics?.lcpUrl || ''

    for (const req of finishedReqs) {
      if (req.type === 'Document' || typeof req.url !== 'string' || !req.url.startsWith('http') || seenUrls.has(req.url))
        continue
      seenUrls.add(req.url)
      const kind = req.type === 'Stylesheet'
        ? 'stylesheet'
        : req.type === 'Script'
          ? 'script'
          : req.type === 'Image'
            ? 'image'
            : req.type === 'Font' ? 'font' : 'other'
      uniqueReqs.push({ req, kind })
    }

    const cacheLookups = await Promise.all(uniqueReqs.map(async ({ req, kind }) => {
      const reqUrl = req.url!
      const [cachedSummary, cachedHttp] = await Promise.all([
        cache.getAsset(reqUrl),
        kind === 'stylesheet' ? cache.getHttpResponse?.(reqUrl) : undefined,
      ])
      return { req, kind, cachedSummary, cachedHttp }
    }))

    const toFetchBody: Array<{ req: CdpReqRecord, kind: 'stylesheet' | 'script' }> = []

    for (const { req, kind, cachedSummary, cachedHttp } of cacheLookups) {
      const reqUrl = req.url!
      const isHero = Boolean(lcpUrl && reqUrl === lcpUrl)
      if (cachedSummary && (kind !== 'stylesheet' || cachedHttp)) {
        cachedAssets.push(cachedSummary)
        if (kind === 'stylesheet' && cachedHttp) {
          let hash = cachedHttp.contentHash
          if (hasStylesheet && cachedHttp.bodyText) {
            if (!hash || !hasStylesheet(hash)) {
              hash = await registerStylesheetAsync?.(cachedHttp.bodyText)
              if (hash)
                cachedHttp.contentHash = hash
            }
          }
          stylesheets.push(
            hash && hasStylesheet?.(hash)
              ? { href: reqUrl, content: '', contentHash: hash, transferBytes: cachedSummary.transferBytes }
              : { href: reqUrl, content: cachedHttp.bodyText, transferBytes: cachedSummary.transferBytes },
          )
        }
        resources.push({
          url: reqUrl,
          resourceType: kind,
          transferBytes: cachedSummary.transferBytes,
          decodedBytes: cachedSummary.decodedBytes,
          isHeroCandidate: isHero,
          statusCode: cachedSummary.statusCode,
          cacheControl: cachedSummary.cacheControl,
          contentType: cachedSummary.contentType,
          protocol: cachedSummary.protocol,
        })
      }
      else if (kind === 'stylesheet') {
        toFetchBody.push({ req, kind })
      }
      else if (kind === 'script') {
        if ((req.encodedDataLength || 0) > MAX_SCRIPT_BODY_BYTES) {
          resources.push({
            url: reqUrl,
            resourceType: kind,
            transferBytes: req.encodedDataLength || 0,
            decodedBytes: req.encodedDataLength || 0,
            isHeroCandidate: isHero,
            statusCode: req.status || 200,
            cacheControl: req.headers?.['cache-control'] || null,
            contentType: req.headers?.['content-type'] || req.mimeType || null,
            protocol: req.protocol || null,
          })
        }
        else {
          toFetchBody.push({ req, kind })
        }
      }
      else if (kind === 'image') {
        const contentType = req.headers?.['content-type'] || req.mimeType || undefined
        const dims = domImages?.[reqUrl]
        const format = inferImageFormat(contentType, reqUrl)
        const transferBytes = req.encodedDataLength || 0
        const summary: CachedAssetSummary = {
          url: reqUrl,
          kind: 'image',
          transferBytes,
          decodedBytes: transferBytes,
          statusCode: req.status || 200,
          cacheControl: req.headers?.['cache-control'] || undefined,
          expires: req.headers?.expires || undefined,
          pragma: req.headers?.pragma || undefined,
          contentType,
          protocol: req.protocol || undefined,
          ...(dims && dims[0] > 0 && dims[1] > 0 && format
            ? { imageMeta: { width: dims[0], height: dims[1], format } }
            : {}),
        }
        await cache.setAsset(reqUrl, summary)
        cachedAssets.push(summary)
        resources.push({
          url: reqUrl,
          resourceType: 'image',
          transferBytes,
          decodedBytes: transferBytes,
          isHeroCandidate: isHero,
          statusCode: req.status || 200,
          cacheControl: req.headers?.['cache-control'] || null,
          contentType: contentType || null,
          protocol: req.protocol || null,
        })
      }
      else {
        resources.push({
          url: reqUrl,
          resourceType: kind,
          transferBytes: req.encodedDataLength || 0,
          decodedBytes: req.encodedDataLength || 0,
          isHeroCandidate: isHero,
          statusCode: req.status || 200,
          cacheControl: req.headers?.['cache-control'] || null,
          contentType: req.headers?.['content-type'] || req.mimeType || null,
          protocol: req.protocol || null,
        })
      }
    }

    // Prioritize stylesheets first, then first-party scripts, then third-party scripts.
    toFetchBody.sort((a, b) => {
      const rank = (item: { req: CdpReqRecord, kind: 'stylesheet' | 'script' }): number => {
        if (item.kind === 'stylesheet')
          return 0
        const d = item.req.origin ? getRegistrableDomain(item.req.origin) : ''
        return d && d === finalDomain ? 1 : 2
      }
      return rank(a) - rank(b)
    })

    const bodyBatch = toFetchBody.slice(0, 28)
    const overflowBatch = toFetchBody.slice(28)

    const [rawMainDocHtml] = await Promise.all([
      rawMainDocPromise,
      ...bodyBatch.map(async ({ req, kind }) => {
        const reqUrl = req.url!
        const isHero = Boolean(lcpUrl && reqUrl === lcpUrl)
        try {
          const b = await cdp.send('Network.getResponseBody', { requestId: req.requestId }, sessionId, { timeoutMs: 4000, signal })
          const { bodyText, decodedBytes } = readAssetBody(String(b.body ?? ''), b.base64Encoded)
          const transferBytes = req.encodedDataLength || decodedBytes

          const reqHeaders = req.headers || {}
          const hasSetCookie = Boolean(reqHeaders['set-cookie'])
          const hasNoStore = /\bno-store\b/i.test(reqHeaders['cache-control'] ?? '')

          const analyzeInput: AssetAnalyzeInput = {
            url: reqUrl,
            kind,
            content: bodyText,
            headerBytesB64: null,
            transferBytes,
            decodedBytes,
            statusCode: req.status || 200,
            cacheControl: reqHeaders['cache-control'] || null,
            expires: reqHeaders.expires || null,
            pragma: reqHeaders.pragma || null,
            contentType: reqHeaders['content-type'] || req.mimeType || null,
            protocol: req.protocol || null,
            isFirstParty: new URL(reqUrl).origin === finalOrigin,
          }
          const [summary, contentHash] = await Promise.all([
            analyzeAssetAsync ? analyzeAssetAsync(analyzeInput) : Promise.resolve(analyzeAsset(analyzeInput)),
            kind === 'stylesheet' && bodyText && registerStylesheetAsync
              ? registerStylesheetAsync(bodyText)
              : Promise.resolve(undefined),
          ])

          if (cache.setHttpResponse && !hasSetCookie && !hasNoStore && decodedBytes <= maxCachedBodyBytes) {
            const responseHeaders = Object.entries(reqHeaders)
              .filter(([k]) => !k.startsWith(':') && k !== 'content-encoding' && k !== 'content-length' && k !== 'transfer-encoding' && k !== 'set-cookie')
              .map(([name, value]) => ({ name, value: String(value) }))
            const httpEntry = cachedResponse({
              status: req.status || 200,
              headers: reqHeaders,
              responseHeaders,
              bodyText,
              contentHash,
              transferBytes,
              contentType: reqHeaders['content-type'] || req.mimeType || '',
              protocol: req.protocol || 'h2',
            }, b.base64Encoded ? b.body : undefined)
            await cache.setHttpResponse(reqUrl, httpEntry)
          }

          await cache.setAsset(reqUrl, summary)
          cachedAssets.push(summary)
          if (kind === 'stylesheet') {
            stylesheets.push(
              contentHash && hasStylesheet?.(contentHash)
                ? { href: reqUrl, content: '', contentHash, transferBytes }
                : { href: reqUrl, content: bodyText, transferBytes },
            )
            await cache.setStylesheet?.(reqUrl, {
              content: bodyText,
              contentHash,
              transferBytes,
              summary,
              responseHeaders: reqHeaders,
              cachedAt: Date.now(),
            })
          }
          resources.push({
            url: reqUrl,
            resourceType: kind,
            transferBytes,
            decodedBytes,
            isHeroCandidate: isHero,
            statusCode: req.status || 200,
            cacheControl: reqHeaders['cache-control'] || null,
            contentType: reqHeaders['content-type'] || req.mimeType || null,
            protocol: req.protocol || null,
          })
        }
        catch {
          resources.push({
            url: reqUrl,
            resourceType: kind,
            transferBytes: req.encodedDataLength || 0,
            decodedBytes: req.encodedDataLength || 0,
            isHeroCandidate: isHero,
            statusCode: req.status || 200,
            cacheControl: req.headers?.['cache-control'] || null,
            contentType: req.headers?.['content-type'] || req.mimeType || null,
            protocol: req.protocol || null,
          })
        }
      }),
    ])

    // All CDP reads are complete; dispose the browser context asynchronously in parallel with Rust audit().
    if (pendingDisposals)
      void disposeContext()

    for (const { req, kind } of overflowBatch) {
      const reqUrl = req.url!
      resources.push({
        url: reqUrl,
        resourceType: kind,
        transferBytes: req.encodedDataLength || 0,
        decodedBytes: req.encodedDataLength || 0,
        isHeroCandidate: Boolean(lcpUrl && reqUrl === lcpUrl),
        statusCode: req.status || 200,
        cacheControl: req.headers?.['cache-control'] || null,
        contentType: req.headers?.['content-type'] || req.mimeType || null,
        protocol: req.protocol || null,
      })
    }

    const siteFiles = await siteFilesPromise
    if ('error' in siteFiles)
      throw siteFiles.error
    const [robotsTxt, llmsTxt] = siteFiles.files
    const mergedCrux: CruxFieldData = {
      ...crux,
      cls: crux?.cls ?? (metrics?.cls ?? 0),
    }

    const auditInput: AuditInput = {
      url,
      html,
      finalUrl: resolvedFinalUrl,
      statusCode: inspectedDoc.status,
      headers: inspectedDoc.headers || {},
      redirectChain,
      robotsTxt,
      llmsTxt,
      stylesheets,
      resources,
      cachedAssets,
      ttfbMs: ttfbMs ?? (Date.now() - navStart),
      htmlTransferBytes: inspectedDoc.encodedDataLength || undefined,
      fetchTime: new Date().toISOString(),
      httpProtocol: inspectedDoc.protocol || 'h2',
      crux: mergedCrux,
      options,
    }
    const out = auditAsync ? await auditAsync(auditInput) : audit(auditInput)

    const rustFcpMs = out.lhr.audits['first-contentful-paint']?.numericValue
    let scriptPaint: PaintEstimate['script']
    let fontPaintMs: number | undefined
    // Refine Lantern LCP using Chrome's observed LCP element
    if (options.gatherMode !== 'snapshot' && !crux?.lcpMs) {
      if (typeof rustFcpMs === 'number') {
        const refinedLcp = refineCdpLanternLcp({
          isDesktop,
          rustFcpMs,
          rustTextLcpMs: out.stats.lcpCandidate === 'text' ? out.lhr.audits['largest-contentful-paint']?.numericValue : undefined,
          mainOrigin: finalOrigin,
          mainFrameId: inspectedDoc.frameId,
          mainStartTs: crux?.fcpMs ? undefined : inspectedDoc.startTs,
          finishedReqs,
          metrics: metrics || {},
        })
        if (refinedLcp !== null) {
          scriptPaint = refinedLcp.script
          if (refinedLcp.blockingFont)
            fontPaintMs = refinedLcp.ms
          setMetricAudit(out.lhr, 'largest-contentful-paint', 'Largest Contentful Paint', 'Largest Contentful Paint marks the time at which the largest text or image is painted.', refinedLcp.ms, isDesktop ? 1200 : 2500, isDesktop ? 2400 : 4000)
          updateLcpBreakdown(out.lhr, refinedLcp)
        }
      }
    }

    const fcpFloor = metrics?.fcp ?? 0
    const tasks = metrics.longTasks ?? []
    const lateScripts = !isDesktop && options.gatherMode !== 'snapshot' && !crux?.fcpMs && rustFcpMs && tasks.some(t => t.scriptUrl)
      ? scriptsAfterMobileFcp(finishedReqs, rustFcpMs)
      : undefined
    // Apply the long-task allowance only to time within the post-FCP window.
    let tbtMs = 0
    let sharedTbtMs = 0
    let projected = false
    for (const task of tasks) {
      const afterFcp = task.start + task.duration - Math.max(task.start, fcpFloor)
      const blocking = Math.max(0, afterFcp - 50)
      // Move the task as a unit. Siblings can only reuse the observed portion.
      const moved = task.scriptUrl && lateScripts?.has(task.scriptUrl)
      tbtMs += moved ? Math.max(0, task.duration - 50) : blocking
      if (moved)
        projected = true
      if (!task.pageOnly)
        sharedTbtMs += blocking
    }
    setTbtAudit(out.lhr, tbtMs, isDesktop, projected ? 'Includes script work estimated to run after first contentful paint on mobile 4G.' : undefined)
    setBinaryAudit(out.lhr, 'errors-in-console', 'Browser errors were logged to the console', consoleErrors.length === 0, consoleErrors.slice(0, 3).join('; '))
    setBinaryAudit(out.lhr, 'deprecations', 'Avoids deprecated APIs', deprecations.length === 0, deprecations.slice(0, 3).join('; '))
    setBinaryAudit(out.lhr, 'third-party-cookies', 'Avoids third-party cookies', thirdPartyCookies.length === 0, thirdPartyCookies.slice(0, 3).join('; '))
    setBinaryAudit(out.lhr, 'inspector-issues', 'No issues in the Issues panel in Chrome DevTools', inspectorIssues.length === 0, inspectorIssues.slice(0, 3).join('; '))
    setBinaryAudit(out.lhr, 'geolocation-on-start', 'Avoids requesting the geolocation permission on page load', !metrics?.geoOnStart)
    setBinaryAudit(out.lhr, 'notification-on-start', 'Avoids requesting the notification permission on page load', !metrics?.notifOnStart)

    if (dom?.targetSize) {
      if (dom.targetSize.applicable) {
        setBinaryAudit(
          out.lhr,
          'target-size',
          'Touch targets have sufficient size and spacing',
          dom.targetSize.failures === 0,
          dom.targetSize.failures > 0 ? `${dom.targetSize.failures} touch target(s) smaller than 24x24px with insufficient spacing` : undefined,
        )
      }
      else if (out.lhr.audits['target-size']) {
        out.lhr.audits['target-size'].score = null
        out.lhr.audits['target-size'].scoreDisplayMode = 'notApplicable'
      }
    }
    if (dom?.colorContrast) {
      if (dom.colorContrast.applicable) {
        setBinaryAudit(
          out.lhr,
          'color-contrast',
          'Background and foreground colors have a sufficient contrast ratio',
          dom.colorContrast.failures === 0,
          dom.colorContrast.failures > 0 ? `${dom.colorContrast.failures} text element(s) fail WCAG AA contrast` : undefined,
        )
      }
      else if (out.lhr.audits['color-contrast']) {
        out.lhr.audits['color-contrast'].score = null
        out.lhr.audits['color-contrast'].scoreDisplayMode = 'notApplicable'
      }
    }
    if (dom?.imageAspectRatio) {
      setBinaryAudit(
        out.lhr,
        'image-aspect-ratio',
        'Displays images with correct aspect ratio',
        dom.imageAspectRatio.failures === 0,
        dom.imageAspectRatio.failures > 0 ? `${dom.imageAspectRatio.failures} image(s) with distorted aspect ratio` : undefined,
      )
    }
    if (dom?.imageSizeResponsive) {
      setBinaryAudit(
        out.lhr,
        'image-size-responsive',
        'Serves images with appropriate resolution',
        dom.imageSizeResponsive.failures === 0,
        dom.imageSizeResponsive.failures > 0 ? `${dom.imageSizeResponsive.failures} image(s) with low resolution` : undefined,
      )
    }

    recomputeCategoryScores(out.lhr)

    const manifest = extractSubresourceManifest({ url, html, finalUrl: resolvedFinalUrl })
    const hydratedProfile = withScriptPaths(extractBundleProfile(resolvedFinalUrl, html, manifest), cachedAssets)
    const jsFingerprint = fingerprintFromProfile(finalOrigin, hydratedProfile)
    // Chrome can miss the script body even though the initial fetch captured it.
    if (staticProfile?.pathChecks && staticJsFingerprint === jsFingerprint)
      hydratedProfile.pathChecks ??= staticProfile.pathChecks
    const formFactor = isDesktop ? 'desktop' : 'mobile'
    const originKey = `${formFactor}:${finalOrigin}`
    // A different hero on another page is only meaningful if the layout
    // engine recognized the one Chrome actually painted on this page.
    let paint: BundleBrowserVerdict['paint']
    if (metrics?.lcp && metrics.lcp > 0 && options.gatherMode !== 'snapshot') {
      const image = metrics.lcpUrl || metrics.lcpTag === 'IMG' || metrics.lcpTag === 'VIDEO'
      if (image && out.stats.lcpCandidate === 'image') {
        paint = { kind: 'image' }
      }
      else if (!image && out.stats.lcpCandidate === 'text' && metrics.fcp && metrics.fcp > 0 && metrics.lcp >= metrics.fcp) {
        // A fast first paint can hide a slow text replacement. Use the measured
        // outcome even when Chrome cannot attribute the replacement to a script.
        const goodLcpMs = isDesktop ? 1200 : 2500
        // A simulated font transfer alone does not imply a late replacement on siblings.
        const delayMs = textPaintDelay(metrics.lcp - metrics.fcp)
        const lcp = fontPaintMs && rustFcpMs != null
          ? rustFcpMs + delayMs
          : out.lhr.audits['largest-contentful-paint']?.numericValue
        const pageOnly = crux?.fcpMs == null && crux?.lcpMs == null && lcp != null && lcp > goodLcpMs
          && (scriptPaint || (rustFcpMs != null && rustFcpMs <= goodLcpMs))
        paint = {
          kind: 'text',
          delayMs,
          stylesheetUrls: manifest.stylesheetUrls,
          ...(pageOnly ? { pageUrl: url } : {}),
          ...(fontPaintMs ? { font: { requestedUrl: url, paintMs: fontPaintMs } } : {}),
          ...(scriptPaint ? { script: { requestedUrl: url, ...scriptPaint } } : {}),
        }
      }
    }
    const verdict: BundleBrowserVerdict = {
      ...(paint ? { paint } : {}),
      jsFingerprint,
      sourceUrl: resolvedFinalUrl,
      elementCount: out.stats.elementCount,
      formFactor,
      deprecations,
      thirdPartyCookies,
      consoleErrors,
      inspectorIssues,
      geoOnStart: Boolean(metrics?.geoOnStart),
      notifOnStart: Boolean(metrics?.notifOnStart),
      tbtMs: Math.round(tbtMs),
      // Pending and projected tasks can depend on this page's startup.
      // If they explain all blocking work, keep a sibling's own estimate.
      ...(sharedTbtMs < tbtMs ? { sharedTbtMs: Math.round(sharedTbtMs) || null } : {}),
      cls: Math.round((metrics?.cls ?? 0) * 1000) / 1000,
      profile: hydratedProfile,
    }
    await cache.setBundleVerdict?.(`${formFactor}:${jsFingerprint}`, verdict)
    await cache.addOriginVerdict?.(originKey, verdict)

    let effectiveStaticFp = staticJsFingerprint
    let effectiveStaticProfile = staticProfile
    if (!effectiveStaticFp && rawMainDocHtml && initialDoc === inspectedDoc) {
      if (!rawManifest || rawDocUrl !== resolvedFinalUrl)
        rawManifest = extractSubresourceManifest({ url, html: rawMainDocHtml, finalUrl: resolvedFinalUrl })
      effectiveStaticProfile = extractBundleProfile(resolvedFinalUrl, rawMainDocHtml, rawManifest)
      effectiveStaticFp = fingerprintFromProfile(finalOrigin, effectiveStaticProfile)
    }
    if (effectiveStaticFp && effectiveStaticFp !== jsFingerprint) {
      const staticVerdict: BundleBrowserVerdict = {
        ...verdict,
        jsFingerprint: effectiveStaticFp,
        profile: effectiveStaticProfile ? withScriptPaths(effectiveStaticProfile, cachedAssets) : hydratedProfile,
      }
      await cache.setBundleVerdict?.(`${formFactor}:${effectiveStaticFp}`, staticVerdict)
      await cache.addOriginVerdict?.(originKey, staticVerdict)
    }

    out.layer = 'browser'
    out.browserProvenance = {
      layer: 'browser',
      jsFingerprint,
      cdpCacheHits,
      cdpCacheMisses,
      cpuThrottleRate: cpuRate,
    }
    onDocument?.(html, resolvedFinalUrl)
    return out
  }
  finally {
    if (!disposed) {
      if (pendingDisposals)
        void disposeContext()
      else
        await disposeContext()
    }
  }
}

/**
 * Creates a treeshakable Layer 2 browser adapter for `createAuditor({ browser })`.
 * Works in Node.js, browsers, and Cloudflare Workers (`env.BROWSER`) with zero Node built-ins.
 */
export function createBrowserLayer(
  target: BrowserTarget,
  browserOptions: BrowserAuditOptions = {},
): BrowserLayerAdapter {
  let connPromise: Promise<ConnectedBrowser> | undefined
  const pendingDisposals = new Set<Promise<void>>()
  const domRatioThreshold = browserOptions.domRatioThreshold ?? DEFAULT_DOM_RATIO_THRESHOLD
  const scriptDiffThreshold = browserOptions.scriptDiffThreshold ?? DEFAULT_SCRIPT_DIFF_THRESHOLD
  const maxCachedBodyBytes = browserOptions.maxCachedBodyBytes ?? DEFAULT_MAX_CACHED_BODY_BYTES

  function getConnection(): Promise<ConnectedBrowser> {
    if (!connPromise)
      connPromise = connectBrowserTarget(target)
    return connPromise
  }

  return {
    domRatioThreshold,
    scriptDiffThreshold,
    maxBrowserRunsPerOrigin: browserOptions.maxBrowserRunsPerOrigin,
    maxCachedBodyBytes,
    fingerprint: (url, html, manifest, profile) => profile
      ? fingerprintFromProfile(new URL(url).origin, profile)
      : computeJsFingerprint(url, html, manifest),
    extractProfile: extractBundleProfile,
    scoreVerdict(profile, candidate, opts) {
      return computeBundleDiffScore(profile, candidate, { domRatioThreshold, ...opts })
    },
    matchVerdict(profile, candidates, opts) {
      return matchBundleVerdict(profile, candidates, { domRatioThreshold, scriptDiffThreshold, ...opts })
    },
    async run(ctx: BrowserGapRunContext): Promise<FullAuditOutput> {
      const conn = await getConnection()
      return runBrowserGapAudit({
        cdp: conn.transport,
        url: ctx.url,
        cache: ctx.cache,
        options: ctx.options,
        crux: ctx.crux,
        staticJsFingerprint: ctx.staticJsFingerprint,
        staticProfile: ctx.staticProfile,
        signal: ctx.signal,
        browserOptions,
        defaultMobileCpuRate: conn.defaultMobileCpuRate,
        pendingDisposals,
        fetchSiteFile: ctx.fetchSiteFile,
        audit: ctx.audit,
        auditAsync: ctx.auditAsync,
        analyzeAsset: ctx.analyzeAsset,
        analyzeAssetAsync: ctx.analyzeAssetAsync,
        registerStylesheetAsync: ctx.registerStylesheetAsync,
        hasStylesheet: ctx.hasStylesheet,
        extractSubresourceManifest: ctx.extractSubresourceManifest,
        onDocument: ctx.onDocument,
      })
    },
    applyVerdict(output: FullAuditOutput, verdict: BundleBrowserVerdict, opts): FullAuditOutput {
      return applyBundleVerdict(output, verdict, { domRatioThreshold, ...opts })
    },
    async close(): Promise<void> {
      if (pendingDisposals.size > 0)
        await Promise.allSettled([...pendingDisposals])
      if (connPromise) {
        const conn = await connPromise.catch(() => undefined)
        connPromise = undefined
        await conn?.close()
      }
      else if ('close' in target && typeof target.close === 'function') {
        await target.close()
      }
    },
  }
}

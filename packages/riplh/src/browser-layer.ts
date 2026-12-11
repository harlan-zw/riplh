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
  CachedAssetSummary,
  CachedHttpResponse,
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

const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 11; moto g power (2022)) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Mobile Safari/537.36'
const DESKTOP_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36'
const DEFAULT_QUIET_MS = 450
const DEFAULT_MAX_SETTLE_MS = 1800
const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_DOM_RATIO_THRESHOLD = 2.5
const DEFAULT_MAX_CACHED_BODY_BYTES = 512 * 1024

const INLINE_SCRIPT_RE = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi
const SCRIPT_TYPE_RE = /\btype\s*=\s*["']?([^"'\s>]+)/i
const SCRIPT_SRC_RE = /\bsrc\s*=/i
const HYDRATION_DATA_RE = /__NUXT|__NEXT_DATA__|__next_f\b|__sveltekit_|window\.__INITIAL_STATE__|__REMIX_CONTEXT|__remixContext|__ASTRO|___chunkMapping|q:func/i
const LIGHTHOUSE_INSPECTOR_ISSUES = new Set([
  'MixedContentIssue',
  'CookieIssue',
  'BlockedByResponseIssue',
  'HeavyAdIssue',
  'ContentSecurityPolicyIssue',
])

const OBSERVER_SCRIPT = `
(() => {
  const m = window.__riplhCdp = {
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
      if (e.hadRecentInput) continue;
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
  const recordLcp = (entries) => {
    if (!entries.length) return;
    const e = entries[entries.length - 1];
    m.lcp = e.startTime;
    m.lcpUrl = e.url || '';
    m.lcpLoadTime = e.loadTime || 0;
    m.lcpTag = e.element?.tagName || '';
  };
  const obs = window.__riplhObs = {};
  try {
    const po = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (e.name === 'first-contentful-paint' && m.fcp === null) m.fcp = e.startTime;
      }
    });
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
  try {
    const to = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        m.longTasks.push({ start: e.startTime, duration: e.duration });
      }
    });
    to.observe({ type: 'longtask', buffered: true });
    obs.lt = to;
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

const DOM_INSPECT_EXPRESSION = `(() => {
  try {
    const obs = window.__riplhObs;
    if (obs?.lcp && obs.recordLcp) obs.recordLcp(obs.lcp.takeRecords());
    if (obs?.cls && obs.recordCls) obs.recordCls(obs.cls.takeRecords());
    if (obs?.paint && window.__riplhCdp && window.__riplhCdp.fcp === null) {
      for (const e of performance.getEntriesByType('paint')) {
        if (e.name === 'first-contentful-paint') window.__riplhCdp.fcp = e.startTime;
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
  const isHiddenChain = (el) => {
    let cur = el;
    let op = 1;
    while (cur && cur.nodeType === 1) {
      const cs = getComputedStyle(cur);
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return { hidden: true, opacity: 0 };
      if (cur.getAttribute('aria-hidden') === 'true') return { hidden: true, opacity: 0 };
      const o = parseFloat(cs.opacity);
      if (!Number.isNaN(o)) op *= o;
      if (op <= 0.01) return { hidden: true, opacity: 0 };
      if ((cs.overflow === 'hidden' || cs.overflow === 'clip') && cur !== el) {
        const cr = cur.getBoundingClientRect();
        if (cr.width <= 1 && cr.height <= 1) return { hidden: true, opacity: 0 };
      }
      cur = cur.parentElement;
    }
    return { hidden: false, opacity: op };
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
      const cs = getComputedStyle(el);
      if (isVisuallyHidden(el, cs, r)) continue;
      if (isHiddenChain(el).hidden) continue;
      // Inline link in prose exemption (WCAG 2.5.8 / axe-core)
      let inlineExempt = false;
      if (cs.display === 'inline') {
        let blk = el.parentElement;
        while (blk && getComputedStyle(blk).display === 'inline') blk = blk.parentElement;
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
      targets.push({ el, r, inlineExempt });
    }
    tsApplicable = targets.some(t => !t.inlineExempt);
    for (let i = 0; i < targets.length; i++) {
      const a = targets[i];
      if (a.inlineExempt) continue;
      if (a.r.width >= 23.9 && a.r.height >= 23.9) continue;
      const cx = (a.r.left + a.r.right) / 2;
      const cy = (a.r.top + a.r.bottom) / 2;
      let underspaced = false;
      for (let j = 0; j < targets.length; j++) {
        if (i === j) continue;
        const b = targets[j];
        if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
        // Distance from center (cx, cy) to rect b; if < 12px (24px circle) -> fails spacing
        const dx = Math.max(b.r.left - cx, 0, cx - b.r.right);
        const dy = Math.max(b.r.top - cy, 0, cy - b.r.bottom);
        if (dx * dx + dy * dy < 144 - 0.5) {
          underspaced = true;
          break;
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
    const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'VIDEO', 'AUDIO', 'OPTION', 'IFRAME', 'OBJECT']);
    const checkedEls = new Set();
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode()) && checkedEls.size < 400) {
      if (!node.nodeValue || !node.nodeValue.trim()) continue;
      const el = node.parentElement;
      if (!el || checkedEls.has(el) || skipTags.has(el.tagName)) continue;
      if (el.closest('svg,noscript,template,select,[aria-hidden="true"],[disabled],[aria-disabled="true"]')) continue;
      checkedEls.add(el);
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      const cs = getComputedStyle(el);
      if (isVisuallyHidden(el, cs, r)) continue;
      const hc = isHiddenChain(el);
      if (hc.hidden) continue;
      if (cs.textShadow && cs.textShadow !== 'none') continue;
      if (cs.backgroundClip === 'text' || cs.webkitBackgroundClip === 'text') continue;
      if (cs.webkitTextFillColor === 'rgba(0, 0, 0, 0)' || cs.webkitTextFillColor === 'transparent') continue;

      const fgRaw = parseRgba(cs.color);
      if (!fgRaw || fgRaw[3] <= 0.01) continue;

      // Walk ancestors to composite effective background; bail out (incomplete) on gradients/images/filters
      const bgLayers = [];
      let incomplete = false;
      let cur = el;
      let opaque = false;
      while (cur && cur.nodeType === 1) {
        const ccs = cur === el ? cs : getComputedStyle(cur);
        if (ccs.mixBlendMode && ccs.mixBlendMode !== 'normal') { incomplete = true; break; }
        if (ccs.backdropFilter && ccs.backdropFilter !== 'none') { incomplete = true; break; }
        if (ccs.filter && ccs.filter !== 'none') { incomplete = true; break; }
        if (ccs.backgroundImage && ccs.backgroundImage !== 'none') { incomplete = true; break; }
        const bgc = parseRgba(ccs.backgroundColor);
        const curOp = parseFloat(ccs.opacity);
        const effOp = Number.isNaN(curOp) ? 1 : curOp;
        if (bgc && bgc[3] > 0) {
          const layerAlpha = bgc[3] * effOp;
          bgLayers.push([bgc[0], bgc[1], bgc[2], layerAlpha]);
          if (layerAlpha >= 0.999) { opaque = true; break; }
        }
        cur = cur.parentElement;
      }
      if (incomplete) continue;
      // Check if overlapping an <img>/<video>/<svg>/<canvas> behind text (unless opaque bg was found on element itself)
      if (!opaque || bgLayers.length === 0) {
        let overlapsMedia = false;
        for (const mr of mediaRects) {
          if (mr.el.contains(el) || el.contains(mr.el)) continue;
          if (r.left < mr.r.right && r.right > mr.r.left && r.top < mr.r.bottom && r.bottom > mr.r.top) {
            overlapsMedia = true;
            break;
          }
        }
        if (overlapsMedia) continue;
      }

      let bg = [255, 255, 255, 1];
      for (let i = bgLayers.length - 1; i >= 0; i--) bg = blend(bgLayers[i], bg);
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

  // 3. Lighthouse-exact image-aspect-ratio & image-size-responsive
  let iarFailures = 0;
  let isrFailures = 0;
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
      if (/\\.svg(?:[?#]|$)/i.test(src) || src.startsWith('data:image/svg')) continue;
      const r = img.getBoundingClientRect();
      const dw = r.width, dh = r.height;
      if (dw <= 1 || dh <= 1) continue;
      const cs = getComputedStyle(img);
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

  return JSON.stringify({
    html,
    finalUrl: location.href,
    metrics: window.__riplhCdp || {},
    dom: {
      targetSize: { applicable: tsApplicable, failures: tsFailures },
      colorContrast: { applicable: ccApplicable, failures: ccFailures },
      imageAspectRatio: { failures: iarFailures },
      imageSizeResponsive: { failures: isrFailures },
    },
  });
})()`

function fnv1a64Hex(input: string): string {
  let hash = 0xCBF29CE484222325n
  const prime = 0x100000001B3n
  const mask = 0xFFFFFFFFFFFFFFFFn
  for (let i = 0; i < input.length; i++) {
    hash ^= BigInt(input.charCodeAt(i))
    hash = (hash * prime) & mask
  }
  return hash.toString(16).padStart(16, '0')
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++)
    out[i] = binary.charCodeAt(i)
  return out
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: false })

function normalizeScriptUrl(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.origin}${parsed.pathname}`
  }
  catch {
    return url
  }
}

/**
 * Computes a deterministic JS bundle fingerprint for a page from its `<script src>` entries
 * and executable inline scripts (excluding JSON/hydration state blobs and per-page modulepreload hints).
 */
export function computeJsFingerprint(
  url: string,
  html: string,
  manifest: SubresourceManifest,
): string {
  let origin = ''
  try {
    origin = new URL(url).origin
  }
  catch {}

  const externalSet = new Set<string>()
  for (const src of manifest.scriptUrls)
    externalSet.add(normalizeScriptUrl(src))
  const externalScripts = [...externalSet].sort()

  const inlineHashes: string[] = []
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
    if (HYDRATION_DATA_RE.test(body.slice(0, 140)))
      continue
    inlineHashes.push(fnv1a64Hex(body))
  }
  inlineHashes.sort()

  return fnv1a64Hex(JSON.stringify({ origin, externalScripts, inlineHashes }))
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
    let num = 0
    let den = 0
    for (const ref of cat.auditRefs) {
      if (!ref.weight)
        continue
      const a = lhr.audits[ref.id]
      if (!a || a.score === null || a.score === undefined)
        continue
      if (a.scoreDisplayMode === 'notApplicable' || a.scoreDisplayMode === 'manual' || a.scoreDisplayMode === 'informative')
        continue
      num += a.score * ref.weight
      den += ref.weight
    }
    if (den > 0)
      cat.score = Math.round((num / den) * 100) / 100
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
    async send(method, params = {}, sessionId) {
      await ready
      const id = nextId++
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (pending.delete(id))
            reject(new Error(`CDP command timed out: ${method}`))
        }, cmdTimeout)
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer)
            resolve(v)
          },
          reject: (e) => {
            clearTimeout(timer)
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
      defaultMobileCpuRate: 4,
      close: async () => { await target.close?.() },
    }
  }
  if ('connect' in target && typeof target.connect === 'function') {
    const transport = await target.connect()
    return {
      transport,
      defaultMobileCpuRate: target.cpuThrottleRate ?? 4,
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
      defaultMobileCpuRate: target.cpuThrottleRate ?? 4,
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
  url?: string
  origin?: string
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
  cls?: number
  longTasks?: Array<{ start: number, duration: number }>
  geoOnStart?: boolean
  notifOnStart?: boolean
}

function refineCdpLanternLcp(input: {
  isDesktop: boolean
  rustFcpMs: number
  rustLcpMs: number
  hasBlockingFont: boolean
  navStartTs: number | null
  mainOrigin: string
  finishedReqs: CdpReqRecord[]
  metrics: CdpMetricsSnapshot
}): number | null {
  const { isDesktop, rustFcpMs, rustLcpMs, hasBlockingFont, navStartTs, mainOrigin, finishedReqs, metrics } = input
  if (typeof metrics.fcp !== 'number' || !Number.isFinite(metrics.fcp) || metrics.fcp <= 0)
    return null

  const rtt = isDesktop ? 40 : 150
  const throughputBps = isDesktop ? 1_280_000 : 204_800 // 10 Mbps desktop / 1.6 Mbps mobile 4G
  const baseTs = navStartTs ?? 0
  const obsFcp = metrics.fcp
  const obsLcp = typeof metrics.lcp === 'number' && metrics.lcp > 0 ? Math.max(metrics.lcp, obsFcp) : obsFcp
  const postFcpDelta = Math.max(0, obsLcp - obsFcp)
  const lcpCutoffMs = Math.max(obsLcp, metrics.lcpLoadTime || 0)

  let preLcpCssJsBytes = 0
  let lcpReq: CdpReqRecord | null = null
  for (const r of finishedReqs) {
    if (r.type === 'Document')
      continue
    const bytes = Math.max(0, r.encodedDataLength || 0)
    const startMs = r.startTs != null && navStartTs != null ? (r.startTs - baseTs) * 1000 : 0
    if (metrics.lcpUrl && r.url === metrics.lcpUrl && !lcpReq)
      lcpReq = r
    const countsForLcp = r.type === 'Stylesheet'
      || r.type === 'Script'
      || (hasBlockingFont && r.type === 'Font')
    if (startMs <= lcpCutoffMs + 40 && countsForLcp)
      preLcpCssJsBytes += bytes
  }

  // Case 1: Chrome observed a real image LCP element
  if (lcpReq && (lcpReq.encodedDataLength || 0) > 0) {
    const lcpBytes = lcpReq.encodedDataLength || 0
    const chainRtts = lcpReq.initiatorType === 'script' ? 2 * rtt : rtt
    const originRtt = lcpReq.origin && lcpReq.origin !== mainOrigin ? 2 * rtt : 0
    const contentionBytes = Math.max(0, preLcpCssJsBytes - 300_000) * 0.5
    const imgLcpMs = rustFcpMs
      + chainRtts
      + originRtt
      + ((lcpBytes + contentionBytes) / throughputBps) * 1000
      + Math.min(3000, postFcpDelta * 0.8)
    return Math.max(rustFcpMs, 0.5 * rustLcpMs + 0.5 * imgLcpMs)
  }

  // Case 2: Chrome observed a text LCP (no image URL).
  // When text LCP painted on the same frame as FCP (`postFcpDelta <= 50`), Lantern
  // gives `LCP === FCP` regardless of non-blocking background JS bundle size.
  // When text LCP painted later (e.g. webfont or post-hydration hero text), add
  // the observed post-FCP delta without pulling in a static `<img>` `rustLcpMs` guess.
  if (!metrics.lcpUrl) {
    if (postFcpDelta <= 50)
      return rustFcpMs
    return rustFcpMs + Math.min(4000, postFcpDelta * 1.1)
  }

  // Case 3: Image LCP without a matched CDP network record (e.g. data URI / cache)
  const heavyContentionMs = preLcpCssJsBytes > 900_000
    ? ((preLcpCssJsBytes - 400_000) / throughputBps) * 1000 * 0.85
    : 0
  return Math.max(rustFcpMs, rustLcpMs, rustFcpMs + heavyContentionMs + Math.min(4000, postFcpDelta * 1.1))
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

export function applyBundleVerdict(
  output: FullAuditOutput,
  verdict: BundleBrowserVerdict,
  options: { domRatioThreshold?: number } = {},
): FullAuditOutput {
  const threshold = options.domRatioThreshold ?? DEFAULT_DOM_RATIO_THRESHOLD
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
  if (verdict.tbtMs !== null && (ratio <= threshold || lowTbtSafe)) {
    setTbtAudit(lhr, verdict.tbtMs, verdict.formFactor === 'desktop', `Inherited from ${verdict.sourceUrl} (matching JS fingerprint)`)
  }
  const hasClsAlready = lhr.audits['cumulative-layout-shift']?.score !== null && lhr.audits['cumulative-layout-shift']?.score !== undefined
  if (!hasClsAlready && verdict.cls !== null && verdict.cls !== undefined && (ratio <= threshold || verdict.cls <= 0.05) && lhr.audits['unsized-images']?.score !== 0) {
    setClsAudit(lhr, verdict.cls, `Inherited from ${verdict.sourceUrl} (matching JS fingerprint)`)
  }

  recomputeCategoryScores(lhr)
  output.layer = 'hybrid-deduped'
  output.browserProvenance = {
    layer: 'hybrid-deduped',
    jsFingerprint: verdict.jsFingerprint,
    inheritedFrom: verdict.sourceUrl,
  }
  return output
}

export interface BrowserGapRunParams {
  cdp: CdpSessionTransport
  url: string
  cache: SiteAssetCache
  options: AuditOptions
  crux: CruxFieldData | null
  staticJsFingerprint?: string
  browserOptions: BrowserAuditOptions
  defaultMobileCpuRate: number
  fetchSiteFile: (origin: string, path: string) => Promise<FetchedResource>
  audit: (input: AuditInput) => FullAuditOutput
  analyzeAsset: (input: AssetAnalyzeInput) => CachedAssetSummary
  extractSubresourceManifest: (input: { url: string, html: string, finalUrl?: string | null }) => SubresourceManifest
  onDocument?: (html: string, finalUrl: string) => void
}

export async function runBrowserGapAudit(params: BrowserGapRunParams): Promise<FullAuditOutput> {
  const { cdp, url, cache, options, crux, staticJsFingerprint, browserOptions, defaultMobileCpuRate, fetchSiteFile, audit, analyzeAsset, extractSubresourceManifest, onDocument } = params
  const isDesktop = options.formFactor === 'desktop'
  const cpuRate = browserOptions.cpuThrottleRate ?? (isDesktop ? 1 : defaultMobileCpuRate)
  const quietMs = browserOptions.quietMs ?? DEFAULT_QUIET_MS
  const navTimeoutMs = browserOptions.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxCachedBodyBytes = browserOptions.maxCachedBodyBytes ?? DEFAULT_MAX_CACHED_BODY_BYTES

  const { browserContextId } = await cdp.send('Target.createBrowserContext', { disposeOnDetach: true })
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId })
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })

  const origin0 = new URL(url).origin
  const siteFilesPromise = Promise.all([
    fetchSiteFile(origin0, '/robots.txt'),
    fetchSiteFile(origin0, '/llms.txt'),
  ])

  const consoleErrors: string[] = []
  const deprecations: string[] = []
  const thirdPartyCookies: string[] = []
  const inspectorIssues: string[] = []
  const reqMeta = new Map<string, CdpReqRecord>()
  const finishedReqs: CdpReqRecord[] = []
  const inflightIds = new Set<string>()
  const attachedChildSessions: string[] = []
  let mainDoc = null as CdpReqRecord | null
  const redirectChain: string[] = []
  let ttfbMs: number | null = null
  let navStartTs: number | null = null
  let lastNetActivityMs = Date.now()
  let cdpCacheHits = 0
  let cdpCacheMisses = 0

  let loadResolve!: () => void
  const loadDone = new Promise<void>((r) => {
    loadResolve = r
  })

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
      cdp.send('Network.enable', {}, childSid).catch(() => {}),
      cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, childSid).catch(() => {}),
    ])
  }

  try {
    const setupCalls: Array<Promise<any>> = [
      cdp.send('Page.enable', {}, sessionId),
      cdp.send('Network.enable', {}, sessionId),
      cdp.send('Runtime.enable', {}, sessionId),
      cdp.send('Log.enable', {}, sessionId),
      cdp.send('Audits.enable', {}, sessionId),
      cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId).catch(() => {}),
      cdp.send('Emulation.setDeviceMetricsOverride', isDesktop
        ? { width: 1350, height: 940, deviceScaleFactor: 1, mobile: false }
        : { width: 412, height: 823, deviceScaleFactor: 1.75, mobile: true }, sessionId),
      cdp.send('Emulation.setUserAgentOverride', { userAgent: isDesktop ? DESKTOP_UA : MOBILE_UA }, sessionId),
      cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: OBSERVER_SCRIPT }, sessionId),
      cdp.send('Fetch.enable', {
        patterns: [
          { resourceType: 'Stylesheet', requestStage: 'Request' },
          { resourceType: 'Script', requestStage: 'Request' },
          { resourceType: 'Font', requestStage: 'Request' },
          { resourceType: 'Image', requestStage: 'Request' },
        ],
      }, sessionId),
    ]
    if (cpuRate > 1)
      setupCalls.push(cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuRate }, sessionId))
    await Promise.all(setupCalls)

    cdp.on('Target.attachedToTarget', (ev) => {
      if (ev?.sessionId && (ev.targetInfo?.type === 'iframe' || ev.targetInfo?.type === 'page'))
        attachChildSession(String(ev.sessionId))
    }, sessionId)

    cdp.on('Fetch.requestPaused', async (ev) => {
      const reqUrl = String(ev.request?.url ?? '')
      if (ev.request?.method === 'GET' && cache.getHttpResponse) {
        const cached = await cache.getHttpResponse(reqUrl)
        if (cached) {
          cdpCacheHits++
          try {
            await cdp.send('Fetch.fulfillRequest', {
              requestId: ev.requestId,
              responseCode: cached.status,
              responseHeaders: cached.responseHeaders,
              body: cached.bodyBase64,
            }, sessionId)
            return
          }
          catch {}
        }
      }
      cdpCacheMisses++
      try {
        await cdp.send('Fetch.continueRequest', { requestId: ev.requestId }, sessionId)
      }
      catch {}
    }, sessionId)

    bindDiagnosticListeners(sessionId)

    cdp.on('Network.requestWillBeSent', (ev) => {
      lastNetActivityMs = Date.now()
      inflightIds.add(ev.requestId)
      if (ev.type === 'Document') {
        if (navStartTs === null && typeof ev.timestamp === 'number')
          navStartTs = ev.timestamp
        if (ev.redirectResponse?.url)
          redirectChain.push(String(ev.redirectResponse.url))
      }
      let reqOrigin = ''
      try {
        reqOrigin = new URL(String(ev.request?.url ?? '')).origin
      }
      catch {}
      reqMeta.set(ev.requestId, {
        requestId: ev.requestId,
        url: ev.request?.url,
        origin: reqOrigin,
        type: ev.type,
        priority: ev.request?.initialPriority,
        initiatorType: ev.initiator?.type,
        startTs: typeof ev.timestamp === 'number' ? ev.timestamp : undefined,
      })
    }, sessionId)

    cdp.on('Network.responseReceived', (ev) => {
      lastNetActivityMs = Date.now()
      const meta: CdpReqRecord = reqMeta.get(ev.requestId) || { requestId: ev.requestId, url: ev.response?.url, type: ev.type }
      const headers: Record<string, string> = {}
      for (const [k, v] of Object.entries(ev.response?.headers || {}))
        headers[k.toLowerCase()] = String(v)
      meta.status = ev.response?.status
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
      if (ev.type === 'Document' && !mainDoc) {
        mainDoc = meta
        if (typeof ev.response?.timing?.receiveHeadersEnd === 'number')
          ttfbMs = ev.response.timing.receiveHeadersEnd
      }
      reqMeta.set(ev.requestId, meta)
    }, sessionId)

    cdp.on('Network.loadingFinished', (ev) => {
      lastNetActivityMs = Date.now()
      inflightIds.delete(ev.requestId)
      const meta = reqMeta.get(ev.requestId)
      if (!meta)
        return
      meta.encodedDataLength = ev.encodedDataLength
      meta.endTs = typeof ev.timestamp === 'number' ? ev.timestamp : undefined
      finishedReqs.push({ ...meta })
    }, sessionId)

    cdp.on('Network.loadingFailed', (ev) => {
      lastNetActivityMs = Date.now()
      inflightIds.delete(ev.requestId)
    }, sessionId)

    cdp.on('Page.loadEventFired', () => loadResolve(), sessionId)

    const navStart = Date.now()
    await cdp.send('Page.navigate', { url }, sessionId)
    await Promise.race([loadDone, new Promise(r => setTimeout(r, navTimeoutMs))])

    if (quietMs > 0) {
      const settleStart = Date.now()
      const maxSettleMs = Math.max(quietMs, DEFAULT_MAX_SETTLE_MS)
      await Promise.race([
        cdp.send('Runtime.evaluate', { expression: 'document.fonts ? document.fonts.ready : Promise.resolve()', awaitPromise: true }, sessionId).catch(() => {}),
        new Promise(r => setTimeout(r, Math.min(500, maxSettleMs))),
      ])
      const docOrigin = mainDoc?.origin || origin0
      const hasThirdPartyScript = finishedReqs.some(r => r.type === 'Script' && r.origin && r.origin !== docOrigin)
      const minSettleMs = hasThirdPartyScript ? Math.min(1250, maxSettleMs) : 0
      while (Date.now() - settleStart < maxSettleMs) {
        const elapsed = Date.now() - settleStart
        const idleFor = Date.now() - lastNetActivityMs
        if (elapsed >= minSettleMs && inflightIds.size <= 2 && idleFor >= quietMs)
          break
        const remaining = maxSettleMs - elapsed
        if (remaining <= 0)
          break
        await new Promise(r => setTimeout(r, Math.min(80, remaining)))
      }
    }

    const evaluateDomInspect = async () => {
      try {
        const res = await cdp.send('Runtime.evaluate', {
          expression: DOM_INSPECT_EXPRESSION,
          returnByValue: true,
        }, sessionId)
        return JSON.parse(String(res.result?.value || '{}')) as {
          html?: string
          finalUrl?: string
          metrics?: CdpMetricsSnapshot
          dom?: {
            targetSize?: { applicable: boolean, failures: number }
            colorContrast?: { applicable: boolean, failures: number }
            imageAspectRatio?: { failures: number }
            imageSizeResponsive?: { failures: number }
          }
        }
      }
      catch {
        return {}
      }
    }

    let inspected = await evaluateDomInspect()
    if (typeof inspected.html !== 'string') {
      await new Promise(r => setTimeout(r, 200))
      inspected = await evaluateDomInspect()
    }
    let html = typeof inspected.html === 'string' ? inspected.html : ''
    if (!html) {
      try {
        const fallback = await cdp.send('Runtime.evaluate', {
          expression: 'document.documentElement ? document.documentElement.outerHTML : ""',
          returnByValue: true,
        }, sessionId)
        if (typeof fallback.result?.value === 'string')
          html = fallback.result.value
      }
      catch {}
    }
    const finalUrl = typeof inspected.finalUrl === 'string' ? inspected.finalUrl : ''
    const metrics: CdpMetricsSnapshot = inspected.metrics ?? {}
    const dom = inspected.dom

    const resolvedFinalUrl = finalUrl || url
    const finalOrigin = new URL(resolvedFinalUrl).origin
    const stylesheets: StylesheetInput[] = []
    const cachedAssets: CachedAssetSummary[] = []
    const resources: ResourceTimingInput[] = []
    const seenUrls = new Set<string>()
    const toFetchBody: Array<{ req: CdpReqRecord, kind: 'stylesheet' | 'script' | 'image' | 'font' }> = []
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
      const isHero = Boolean(lcpUrl && req.url === lcpUrl)
      const cachedSummary = await cache.getAsset(req.url)
      const cachedHttp = await cache.getHttpResponse?.(req.url)
      if (cachedSummary && (kind !== 'stylesheet' || cachedHttp)) {
        cachedAssets.push(cachedSummary)
        if (kind === 'stylesheet' && cachedHttp)
          stylesheets.push({ href: req.url, content: cachedHttp.bodyText, transferBytes: cachedSummary.transferBytes })
        resources.push({
          url: req.url,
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
      else if (kind === 'stylesheet' || kind === 'script' || kind === 'image' || kind === 'font') {
        toFetchBody.push({ req, kind })
      }
      else {
        resources.push({
          url: req.url,
          resourceType: kind,
          transferBytes: req.encodedDataLength || 0,
          decodedBytes: req.encodedDataLength || 0,
          statusCode: req.status || 200,
          cacheControl: req.headers?.['cache-control'] || null,
          contentType: req.headers?.['content-type'] || req.mimeType || null,
          protocol: req.protocol || null,
        })
      }
    }

    const bodyBatch = toFetchBody.slice(0, 28)
    const overflowBatch = toFetchBody.slice(28)

    await Promise.all(bodyBatch.map(async ({ req, kind }) => {
      const reqUrl = req.url!
      const isHero = Boolean(lcpUrl && reqUrl === lcpUrl)
      try {
        const b = await cdp.send('Network.getResponseBody', { requestId: req.requestId }, sessionId)
        const rawBytes = b.base64Encoded ? base64ToBytes(b.body) : textEncoder.encode(b.body)
        const bodyBase64 = b.base64Encoded ? b.body : bytesToBase64(rawBytes)
        const bodyText = b.base64Encoded ? '' : b.body
        const transferBytes = req.encodedDataLength || rawBytes.byteLength
        const responseHeaders = Object.entries(req.headers || {})
          .filter(([k]) => !k.startsWith(':') && k !== 'content-encoding' && k !== 'content-length' && k !== 'transfer-encoding')
          .map(([name, value]) => ({ name, value: String(value) }))

        if (rawBytes.byteLength <= maxCachedBodyBytes && cache.setHttpResponse) {
          const httpEntry: CachedHttpResponse = {
            status: req.status || 200,
            headers: req.headers || {},
            responseHeaders,
            bodyBase64,
            bodyText,
            transferBytes,
            contentType: req.headers?.['content-type'] || req.mimeType || '',
            protocol: req.protocol || 'h2',
          }
          await cache.setHttpResponse(reqUrl, httpEntry)
        }

        if (kind === 'stylesheet' || kind === 'script' || kind === 'image') {
          const summary = analyzeAsset({
            url: reqUrl,
            kind,
            content: kind === 'image' ? null : bodyText,
            headerBytesB64: kind === 'image' ? bytesToBase64(rawBytes.subarray(0, 4096)) : null,
            transferBytes,
            decodedBytes: rawBytes.byteLength,
            statusCode: req.status || 200,
            cacheControl: req.headers?.['cache-control'] || null,
            expires: req.headers?.expires || null,
            pragma: req.headers?.pragma || null,
            contentType: req.headers?.['content-type'] || req.mimeType || null,
            protocol: req.protocol || null,
            isFirstParty: new URL(reqUrl).origin === finalOrigin,
          })
          await cache.setAsset(reqUrl, summary)
          cachedAssets.push(summary)
          if (kind === 'stylesheet') {
            stylesheets.push({ href: reqUrl, content: bodyText, transferBytes })
            await cache.setStylesheet?.(reqUrl, {
              content: bodyText,
              transferBytes,
              summary,
              responseHeaders: req.headers || {},
              cachedAt: Date.now(),
            })
          }
        }
        resources.push({
          url: reqUrl,
          resourceType: kind,
          transferBytes,
          decodedBytes: rawBytes.byteLength,
          isHeroCandidate: isHero,
          statusCode: req.status || 200,
          cacheControl: req.headers?.['cache-control'] || null,
          contentType: req.headers?.['content-type'] || req.mimeType || null,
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
    }))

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

    const [robotsTxt, llmsTxt] = await siteFilesPromise
    const mergedCrux: CruxFieldData = {
      ...crux,
      cls: crux?.cls ?? (metrics?.cls ?? 0),
    }

    const out = audit({
      url,
      html,
      finalUrl: resolvedFinalUrl,
      statusCode: mainDoc?.status || 200,
      headers: mainDoc?.headers || {},
      redirectChain,
      robotsTxt,
      llmsTxt,
      stylesheets,
      resources,
      cachedAssets,
      ttfbMs: ttfbMs ?? (Date.now() - navStart),
      htmlTransferBytes: mainDoc?.encodedDataLength || undefined,
      fetchTime: new Date().toISOString(),
      httpProtocol: mainDoc?.protocol || 'h2',
      crux: mergedCrux,
      options,
    })

    // Refine Lantern LCP using Chrome's observed LCP element & pre-LCP non-image waterfall
    if (options.gatherMode !== 'snapshot' && !crux?.lcpMs) {
      const rustFcpMs = out.lhr.audits['first-contentful-paint']?.numericValue
      const rustLcpMs = out.lhr.audits['largest-contentful-paint']?.numericValue
      if (typeof rustFcpMs === 'number' && typeof rustLcpMs === 'number') {
        const hasBlockingFont = out.lhr.audits['font-display-insight']?.score === 0
          || out.lhr.audits['font-display']?.score === 0
        const refinedLcp = refineCdpLanternLcp({
          isDesktop,
          rustFcpMs,
          rustLcpMs,
          hasBlockingFont,
          navStartTs,
          mainOrigin: finalOrigin,
          finishedReqs,
          metrics: metrics || {},
        })
        if (refinedLcp !== null)
          setMetricAudit(out.lhr, 'largest-contentful-paint', 'Largest Contentful Paint', 'Largest Contentful Paint marks the time at which the largest text or image is painted.', refinedLcp, isDesktop ? 1200 : 2500, isDesktop ? 2400 : 4000)
      }
    }

    const fcpFloor = metrics?.fcp ?? 0
    const tbtMs = (metrics?.longTasks || [])
      .filter(t => t.start + t.duration > fcpFloor)
      .reduce((acc, t) => acc + Math.max(0, t.duration - 50), 0)
    setTbtAudit(out.lhr, tbtMs, isDesktop)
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
    const jsFingerprint = computeJsFingerprint(resolvedFinalUrl, html, manifest)
    const formFactor = isDesktop ? 'desktop' : 'mobile'
    const verdict: BundleBrowserVerdict = {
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
      cls: Math.round((metrics?.cls ?? 0) * 1000) / 1000,
    }
    await cache.setBundleVerdict?.(`${formFactor}:${jsFingerprint}`, verdict)
    if (staticJsFingerprint && staticJsFingerprint !== jsFingerprint) {
      await cache.setBundleVerdict?.(`${formFactor}:${staticJsFingerprint}`, {
        ...verdict,
        jsFingerprint: staticJsFingerprint,
      })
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
    for (const childSid of attachedChildSessions)
      cdp.clearSession(childSid)
    cdp.clearSession(sessionId)
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {})
    await cdp.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {})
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
  const domRatioThreshold = browserOptions.domRatioThreshold ?? DEFAULT_DOM_RATIO_THRESHOLD
  const maxCachedBodyBytes = browserOptions.maxCachedBodyBytes ?? DEFAULT_MAX_CACHED_BODY_BYTES

  function getConnection(): Promise<ConnectedBrowser> {
    if (!connPromise)
      connPromise = connectBrowserTarget(target)
    return connPromise
  }

  return {
    domRatioThreshold,
    maxCachedBodyBytes,
    fingerprint: computeJsFingerprint,
    async run(ctx: BrowserGapRunContext): Promise<FullAuditOutput> {
      const conn = await getConnection()
      return runBrowserGapAudit({
        cdp: conn.transport,
        url: ctx.url,
        cache: ctx.cache,
        options: ctx.options,
        crux: ctx.crux,
        staticJsFingerprint: ctx.staticJsFingerprint,
        browserOptions,
        defaultMobileCpuRate: conn.defaultMobileCpuRate,
        fetchSiteFile: ctx.fetchSiteFile,
        audit: ctx.audit,
        analyzeAsset: ctx.analyzeAsset,
        extractSubresourceManifest: ctx.extractSubresourceManifest,
        onDocument: ctx.onDocument,
      })
    },
    applyVerdict(output: FullAuditOutput, verdict: BundleBrowserVerdict): FullAuditOutput {
      return applyBundleVerdict(output, verdict, { domRatioThreshold })
    },
    async close(): Promise<void> {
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

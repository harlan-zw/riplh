// Deterministic fixtures for local and CI performance + peak WASM linear memory benchmarks.

export function buildCss(ruleCount: number): string {
  const parts = [
    'body{font-family:system-ui,sans-serif;font-size:16px;line-height:1.5;color:#111;background:#fff}',
    '.hero{padding:32px;display:flex;gap:16px}',
    '.btn{display:inline-block;padding:10px 16px;color:#fff;background:#005fcc;text-decoration:none}',
    '.card{padding:16px;margin-bottom:12px;border:1px solid #ddd}',
  ]
  for (let i = 0; i < ruleCount; i++)
    parts.push(`.u-${i}{color:#222;padding:${i % 16}px;margin:${i % 8}px}`)
  return parts.join('\n')
}

export function buildJs(fnCount: number): string {
  const parts: string[] = []
  for (let i = 0; i < fnCount; i++)
    parts.push(`export function f${i}(x){return x+${i};}`)
  return parts.join('\n')
}

export function buildPageHtml({
  sections = 140,
  svgs = 16,
  hydrationKb = 64,
  pageIdx = 0,
}: {
  sections?: number
  svgs?: number
  hydrationKb?: number
  pageIdx?: number
} = {}): string {
  const parts: string[] = [
    `<!DOCTYPE html><html lang="en"><head>`
    + `<meta charset="utf-8">`
    + `<meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<meta name="description" content="Benchmark page ${pageIdx} for riplh audit performance testing.">`
    + `<link rel="canonical" href="https://example.com/docs/page-${pageIdx}">`
    + `<link rel="stylesheet" href="https://example.com/assets/app.css">`
    + `<script type="module" src="https://example.com/assets/app.js"></script>`
    + `<script type="application/ld+json">{"@context":"https://schema.org","@type":"Article","headline":"Page ${pageIdx}"}</script>`
    + `<title>Benchmark Page ${pageIdx}</title></head><body>`
    + `<header><nav aria-label="Primary"><a class="btn" href="/">Home</a><a class="btn" href="/docs">Docs</a></nav></header>`
    + `<main><section class="hero"><h1>Benchmark Page ${pageIdx}</h1>`
    + `<img src="https://example.com/hero.webp" alt="Hero banner" width="1200" height="630" fetchpriority="high">`
    + `</section>`,
  ]

  for (let s = 0; s < sections; s++) {
    parts.push(
      `<article class="card u-${s % 200}"><h2>Section ${s}</h2>`
      + `<p>Fast zero-Chrome Lighthouse 13.5 auditing in Rust and WebAssembly with CSS cascade and 2D layout.</p>`
      + `<a class="btn" href="/docs/section-${s}">Read section ${s}</a></article>`,
    )
  }

  for (let i = 0; i < svgs; i++) {
    parts.push(
      `<a class="btn" href="/icon-${i}"><svg width="24" height="24" role="img"><title>Icon ${i}</title>`
      + `<path d="M0 0 L12 12 L24 0 Z"/><circle cx="12" cy="12" r="6"/><rect x="2" y="2" width="20" height="20"/></svg></a>`,
    )
  }

  parts.push('</main><footer><p>Copyright Example</p></footer>')
  if (hydrationKb > 0) {
    const payload = '"x",'.repeat(Math.floor((hydrationKb * 1024) / 4))
    parts.push(`<script id="__NUXT_DATA__" type="application/json">{"d":[${payload}0]}</script>`)
  }
  parts.push('</body></html>')
  return parts.join('')
}

export function docsAuditFixture() {
  const css = buildCss(2_000)
  const js = buildJs(800)
  const html = buildPageHtml({ sections: 160, svgs: 20, hydrationKb: 64, pageIdx: 1 })
  return {
    url: 'https://example.com/docs/page-1',
    finalUrl: 'https://example.com/docs/page-1',
    html,
    statusCode: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'public, max-age=3600',
    },
    ttfbMs: 120,
    serverResponseMs: 120,
    stylesheets: [{
      href: 'https://example.com/assets/app.css',
      content: css,
      transferBytes: Math.round(css.length / 4),
    }],
    scripts: [{
      url: 'https://example.com/assets/app.js',
      content: js,
      transferBytes: Math.round(js.length / 3),
      decodedBytes: js.length,
    }],
    httpProtocol: 'h2',
    fetchTime: '2026-01-01T00:00:00.000Z',
  }
}

export function hydrationSvgFixture() {
  return buildPageHtml({ sections: 80, svgs: 150, hydrationKb: 512, pageIdx: 2 })
}

export function hostileCapFixture() {
  const hugeBody = '<div class="card u-1"><p>Hostile oversized document node content.</p></div>'.repeat(35_000)
  const hugeCss = buildCss(35_000)
  return {
    url: 'https://example.com/hostile',
    html: `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Hostile</title></head><body><main>${hugeBody}</main></body></html>`,
    statusCode: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
    stylesheets: [{
      href: 'https://example.com/assets/huge.css',
      content: hugeCss,
      transferBytes: Math.round(hugeCss.length / 4),
    }],
  }
}

export function sliceFixture(pageCount = 10) {
  const css = buildCss(2_000)
  const js = buildJs(800)
  const pages = Array.from({ length: pageCount }, (_, i) => ({
    url: `https://example.com/docs/page-${i}`,
    html: buildPageHtml({ sections: 100, svgs: 12, hydrationKb: 64, pageIdx: i }),
  }))
  return { css, js, pages }
}

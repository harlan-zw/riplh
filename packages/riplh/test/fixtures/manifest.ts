export const manifestInput = {
  url: 'https://original.example/page',
  finalUrl: 'https://example.com/section/page',
  html: `<!DOCTYPE html>
<html lang="en"><head>
  <title>Subresource discovery</title>
  <base href="./styles/">
  <link rel="preload" href="https://example.com/section/styles/z.css">
  <link rel="stylesheet" href="./z.css">
  <link rel="stylesheet" href="a.css?theme=compact&amp;variant=1">
  <link rel="alternate stylesheet" href="z.css">
  <link rel="stylesheet" href="data:text/css,body{}">
  <link rel="modulepreload" href="/runtime.js">
  <link rel="preload" href=" /runtime.js ">
  <script src="/runtime.js"></script>
  <script src=" ./app.js "></script>
  <script src="./app.js"></script>
</head><body>
  <img src="./app.js" alt="">
  <img src="../photo.png?width=100&amp;height=100" alt="">
  <img src="//static.example.org/image.svg" alt="">
  <img src="data:image/svg+xml,ignored" alt="">
  <img src=" " alt="">
  <iframe src="/local-preview"></iframe>
  <iframe src="https://preview.example.org/main?id=1"></iframe>
  <iframe src="//preview.example.org/other"></iframe>
  <iframe title="Pending preview"></iframe>
  <iframe srcdoc="<p>Preview</p>"></iframe>
  <iframe loading="LAZY" src="/video"></iframe>
  <template><iframe src="/inactive"></iframe></template>
  <noscript><iframe src="/fallback"></iframe></noscript>
</body></html>`,
}

export const expectedManifest = {
  elementCount: 30,
  eagerFrameOrigins: [
    'https://example.com',
    'https://preview.example.org',
    'https://preview.example.org',
    'about:blank',
    'about:srcdoc',
  ],
  stylesheetUrls: [
    'https://example.com/section/styles/z.css',
    'https://example.com/section/styles/a.css?theme=compact&variant=1',
  ],
  scriptUrls: [
    'https://example.com/runtime.js',
    'https://example.com/section/app.js',
  ],
  imageUrls: [
    'https://example.com/section/app.js',
    'https://example.com/photo.png?width=100&height=100',
  ],
  preloadUrls: [
    'https://example.com/section/styles/z.css',
    'https://example.com/runtime.js',
  ],
}

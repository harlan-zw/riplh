const passingForm = `
    <section class="targets">
      <button id="action-primary" aria-label="Open settings"></button>
      <button id="action-secondary" aria-label="Close settings"></button>
    </section>
    <label id="email-caption" for="email-input">Email address</label>
    <input id="email-input" type="email">
    <p id="instructions">Read the settings before continuing.</p>
    <p id="confirmation">Changes apply immediately.</p>`

const passingStyles = `
    .targets { display: flex; gap: 2px; margin-bottom: 24px; }
    button, input { box-sizing: border-box; background: #fff; color: #111; border: 1px solid #111; }
    button { width: 32px; height: 32px; padding: 0; }
    input { display: block; width: 160px; height: 32px; }
    #instructions { color: #111; }`

function page(body, styles = '') {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Accessibility fixture</title>
  <style>
    body { background: #fff; color: #111; font: 16px sans-serif; }${styles}
  </style>
</head>
<body>
  <main>${body}
  </main>
</body>
</html>`
}

function formFixture(id, { body = passingForm, styles = passingStyles, failures = {} } = {}) {
  return {
    id,
    html: page(body, styles),
    expected: {
      'button-name': result(failures['button-name']),
      'label': result(failures.label),
      'target-size': result(failures['target-size']),
      'color-contrast': result(failures['color-contrast']),
    },
  }
}

function result(nodes = []) {
  return { outcome: nodes.length ? 'fail' : 'pass', nodes }
}

function notApplicable() {
  return { outcome: 'notApplicable', nodes: [] }
}

const unnamedPrimary = passingForm.replace(' aria-label="Open settings"', '')
const lowContrastStyles = passingStyles.replace('#instructions { color: #111; }', '#instructions { color: #aaa; }')
// A visible SVG marks First Contentful Paint without introducing text or targets.
const decorativeMark = '<svg aria-hidden="true" width="16" height="16"><rect width="16" height="16" fill="#111"/></svg>'

export const fixtures = [
  // Each failure changes exactly one attribute or declaration from this control.
  formFixture('all-pass'),
  formFixture('button-name-fail', {
    body: unnamedPrimary,
    failures: { 'button-name': ['action-primary'] },
  }),
  formFixture('label-fail', {
    body: passingForm.replace(' for="email-input"', ''),
    failures: { label: ['email-input'] },
  }),
  formFixture('target-size-fail', {
    // Two undersized adjacent targets fail the spacing exception as well as the size check.
    styles: passingStyles.replace('width: 32px', 'width: 14px'),
    failures: { 'target-size': ['action-primary', 'action-secondary'] },
  }),
  formFixture('color-contrast-fail', {
    styles: lowContrastStyles,
    failures: { 'color-contrast': ['instructions'] },
  }),
  {
    id: 'not-applicable',
    html: page(`\n    ${decorativeMark}`),
    expected: {
      'button-name': notApplicable(),
      'label': notApplicable(),
      'target-size': notApplicable(),
      'color-contrast': notApplicable(),
    },
  },
  formFixture('hydrated-settings', {
    // Hydration moves the button-name failure, breaks the label and fixes the text contrast.
    body: `${unnamedPrimary}
    <script>
      document.addEventListener('DOMContentLoaded', () => {
        document.getElementById('action-primary').setAttribute('aria-label', 'Open settings')
        document.getElementById('action-secondary').removeAttribute('aria-label')
        document.getElementById('email-caption').removeAttribute('for')
        document.getElementById('instructions').style.color = '#111'
      })
    </script>`,
    styles: lowContrastStyles,
    failures: { 'button-name': ['action-secondary'], 'label': ['email-input'] },
  }),
  formFixture('client-rendered-controls', {
    // The source contains no rendered elements to which these four audits apply.
    body: `
    <script>
      document.addEventListener('DOMContentLoaded', () => {
        document.querySelector('main').innerHTML = ${JSON.stringify(passingForm)}
      })
    </script>`,
  }),
]

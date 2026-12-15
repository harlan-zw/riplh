import { createAuditWorker } from './client'

async function check() {
  const client = createAuditWorker()
  const page = { url: location.href, html: '<title>Home</title>' }
  try {
    const [home, blank] = await Promise.all([client.audit(page), client.audit({ ...page, html: '<main>Blank</main>' })])
    if (home.checks['document-title']?.[0] !== 1 || blank.checks['document-title']?.[0] !== 0)
      throw new Error('Expected only the first page to pass the title check.')

    const pending = client.audit(page)
    client.close()
    const results = await Promise.allSettled([pending, client.audit(page)])
    if (results.some(result => result.status !== 'rejected' || result.reason.name !== 'AbortError'))
      throw new Error('Closing the worker should cancel pending and future audits.')
    return 'Passed. Only the first page has a title. Closing the worker cancelled the remaining work.'
  }
  finally {
    client.close()
  }
}

const output = document.querySelector('output')!
check().then((message) => {
  output.value = message
}, (error: unknown) => {
  output.value = String(error)
})

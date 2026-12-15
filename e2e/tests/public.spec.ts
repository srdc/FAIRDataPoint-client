import { Page } from '@playwright/test'
import { test, expect } from '../support/test'
import { env } from '../support/env'
import { names, descriptions, fixture, runId } from '../support/data'
import { open } from '../support/ui'


const anonymous = { storageState: { cookies: [], origins: [] } }

type Ids = { catalog: string, dataset: string, csvw: string, draftCsvw: string }
let ids: Ids

const iri = (prefix: string, id: string) => `${env.apiUrl}/${prefix}/${id}`

const NOISE = [/\/label\?iri=/, /fonts\.googleapis\.com/, /fonts\.gstatic\.com/]

const NAMED_THEME = 'https://hdeu-dcat.acceptance.data.health.europa.eu/resource/authority/health-theme/LIFECOURSE_HEALTH'
const UNNAMED_CATEGORY = 'https://hdeu-dcat.acceptance.data.health.europa.eu/resource/authority/healthcategories/RQSH'

const NAME_PREDICATES = [
  'http://www.w3.org/2004/02/skos/core#prefLabel',
  'http://www.w3.org/2000/01/rdf-schema#label',
  'http://purl.org/dc/terms/title',
  'http://xmlns.com/foaf/0.1/name',
]

function namesIn(jsonLd: any): Map<string, string[]> {
  const names = new Map<string, string[]>()
  const walk = (node: any) => {
    if (Array.isArray(node)) {
      node.forEach(walk)
      return
    }
    if (!node || typeof node !== 'object') return
    const id = node['@id']
    if (typeof id === 'string' && !id.startsWith('_:')) {
      NAME_PREDICATES.flatMap((p) => node[p] || [])
        .map((v: any) => v && v['@value'])
        .filter(Boolean)
        .forEach((name: string) => names.set(id, [...(names.get(id) || []), name]))
    }
    Object.values(node).forEach(walk)
  }
  walk(jsonLd)
  return names
}

// Links to the FDP's own records point into the client
function linkIri(href: string): string {
  if (href.startsWith(`${env.apiUrl}/`)) return href
  return href.startsWith(`${env.uiUrl}/`) ? `${env.apiUrl}/${href.slice(env.uiUrl.length + 1)}` : href
}

function watchRequests(page: Page): string[] {
  const failures: string[] = []
  page.on('response', (res) => {
    const url = res.url()
    if (NOISE.some((re) => re.test(url)) || res.status() < 400) return
    if (ids?.draftCsvw && url.includes(ids.draftCsvw) && [403, 404].includes(res.status())) return
    failures.push(`${res.request().method()} ${res.status()} ${url}`)
  })
  page.on('requestfailed', (req) => {
    if (!NOISE.some((re) => re.test(req.url()))) failures.push(`${req.method()} failed ${req.url()} (${req.failure()?.errorText})`)
  })
  return failures
}

test.describe('anonymous visitor: published metadata', () => {
  test.describe.configure({ mode: 'serial' })
  test.use(anonymous)

  test.beforeAll(async ({ api }) => {
    const catalog = await api.create('catalog', fixture('catalog', {
      TITLE: names.publicCatalog,
      DESCRIPTION: descriptions.catalog,
      PARENT: env.apiUrl,
    }))
    const dataset = await api.create('dataset', fixture('dataset', {
      TITLE: names.publicDataset,
      DESCRIPTION: descriptions.dataset,
      IDENTIFIER: `e2e-test-public-${runId}`,
      PARENT: iri('catalog', catalog),
    }))
    const csvw = await api.create('csvw', fixture('csvw', { TITLE: names.publicCsvw, PARENT: iri('dataset', dataset) }))
    const draftCsvw = await api.create('csvw', fixture('csvw', { TITLE: names.publicDraftCsvw, PARENT: iri('dataset', dataset) }))
    for (const [prefix, id] of [['catalog', catalog], ['dataset', dataset], ['csvw', csvw]]) {
      await api.publish(prefix, id)
    }
    ids = { catalog, dataset, csvw, draftCsvw }

    const datasetTurtle = (await api.getTurtle('dataset', dataset)).body
    for (const id of [csvw, draftCsvw]) {
      expect(datasetTurtle, `the FDP links csvw/${id} to the dataset (healthdcatap:hasVariables)`)
        .toContain(iri('csvw', id))
    }
  })

  test('the API serves published metadata and refuses the draft', async ({ request }) => {
    for (const [prefix, id] of [['catalog', ids.catalog], ['dataset', ids.dataset], ['csvw', ids.csvw]]) {
      const res = await request.get(iri(prefix, id), { headers: { Accept: 'text/turtle' } })
      expect(res.status(), `GET ${prefix}/${id} without a session`).toBe(200)
    }
    const content = await request.get(`${iri('csvw', ids.csvw)}/content?page=0&size=1`, { headers: { Accept: 'text/turtle' } })
    expect(content.status(), 'GET csvw/<published>/content without a session').toBe(200)
    expect(await content.text()).toContain(names.publicCsvw)

    for (const url of [iri('csvw', ids.draftCsvw), `${iri('csvw', ids.draftCsvw)}/content?page=0&size=1`]) {
      const res = await request.get(url, { headers: { Accept: 'text/turtle' } })
      expect([403, 404], `GET ${url} without a session must be refused`).toContain(res.status())
      expect(await res.text(), `${url} must not leak the draft`).not.toContain(names.publicDraftCsvw)
    }
  })

  test('catalog, dataset and data dictionary pages load without editor actions', async ({ page, entity }) => {
    const failures = watchRequests(page)
    for (const [route, title] of [
      [`/catalog/${ids.catalog}`, names.publicCatalog],
      [`/dataset/${ids.dataset}`, names.publicDataset],
      [`/csvw/${ids.csvw}`, names.publicCsvw],
    ]) {
      await open(page, route)
      await entity.waitLoaded()
      await expect(entity.title(), route).toContainText(title)
      await expect(entity.title(), route).not.toContainText('[DRAFT]')
      for (const action of ['edit', 'settings', 'delete', 'publish'] as const) {
        await expect(entity.action(action), `${route}: no ${action} action`).toHaveCount(0)
      }
    }
    expect(failures, `failed requests:\n${failures.join('\n')}`).toEqual([])
  })

  test('the catalog lists the dataset', async ({ page, entity }) => {
    await open(page, `/catalog/${ids.catalog}`)
    const list = await entity.itemListLoaded()
    await expect(list.locator('[data-cy=item]', { hasText: names.publicDataset })).toBeVisible()
    await expect(list.locator('[data-cy=create], [data-cy=import]')).toHaveCount(0)
  })

  test('the data dictionary lists its variables', async ({ page }) => {
    await open(page, `/csvw/${ids.csvw}`)
    const pager = page.locator('[data-cy=content-pager]')
    await expect(pager).toContainText('of 3')
    for (const variable of ['age', 'bmi', 'smoker']) {
      await expect(pager.getByText(variable, { exact: true }).first()).toBeVisible()
    }
  })

  test('the dataset names its published data dictionary and keeps the draft hidden', async ({ page, entity }) => {
    const failures = watchRequests(page)
    await open(page, `/dataset/${ids.dataset}`)
    await entity.waitLoaded()

    const variables = entity.metadataItem('Variables')
    await expect(variables, 'the published CSVW is shown by its dct:title').toContainText(names.publicCsvw)
    await expect(variables, 'the draft CSVW title must not leak').not.toContainText(names.publicDraftCsvw)
    await expect(variables.locator('[data-cy=create-inline-child], [data-cy=import-inline-child], [data-cy=remove-inline-child]'))
      .toHaveCount(0)
    expect(failures, `failed requests:\n${failures.join('\n')}`).toEqual([])
  })

  test('linked values show the name given in the dataset\'s own RDF', async ({ page, entity, request }) => {
    const res = await request.get(iri('dataset', ids.dataset), { headers: { Accept: 'application/ld+json' } })
    expect(res.status(), 'GET dataset as JSON-LD without a session').toBe(200)
    const names = namesIn(await res.json())
    expect(names.get(NAMED_THEME), 'test data: the health theme is named in the record').toEqual(['LIFECOURSE HEALTH'])
    expect(names.has(UNNAMED_CATEGORY), 'test data: the health category has no name in the record').toBe(false)

    // Answer "no label" so the text does not depend on the network
    const asked: string[] = []
    page.on('request', (req) => {
      const url = new URL(req.url())
      if (url.pathname.endsWith('/label') && url.searchParams.has('iri')) asked.push(url.searchParams.get('iri') as string)
    })
    await page.route((url) => url.pathname.endsWith('/label') && url.searchParams.get('iri') === UNNAMED_CATEGORY,
      (route) => route.fulfill({ status: 204 }))

    await open(page, `/dataset/${ids.dataset}`)
    await entity.waitLoaded()
    for (const more of await page.locator('.entity-metadata .show-more-link', { hasText: 'Show more' }).all()) {
      await more.click()
    }

    await expect(entity.metadataItem('Health theme').locator('a.link')).toHaveText(['LIFECOURSE HEALTH'])
    await expect(entity.metadataItem('Health category').locator('a.link')).toHaveText(['RQSH'])
    await expect(entity.metadataItem('Health category').locator('a.link')).toHaveAttribute('href', UNNAMED_CATEGORY)

    let checked: string[] = []
    await expect.poll(async () => {
      const links = await page.locator('.entity-metadata a[href]')
        .evaluateAll((as) => as.map((a) => ({ text: (a as HTMLElement).innerText.replace(/\s+/g, ' ').trim(), href: (a as HTMLAnchorElement).href })))
      const named = links.filter((l) => names.has(linkIri(l.href)))
      checked = named.map((l) => linkIri(l.href))
      return named
        .filter((l) => !(names.get(linkIri(l.href)) as string[]).includes(l.text))
        .map((l) => `"${l.text}" shown for <${linkIri(l.href)}>, named ${JSON.stringify(names.get(linkIri(l.href)))}`)
    }, { message: 'links whose IRI is named in the record show that name' }).toEqual([])
    expect(checked, 'the named health theme is among the checked links').toContain(NAMED_THEME)

    expect(asked, 'a value named in the record is not looked up').not.toContain(NAMED_THEME)
    expect(asked, 'a value without a name is looked up as before').toContain(UNNAMED_CATEGORY)
  })

  test('the unpublished data dictionary does not open', async ({ page, entity }) => {
    await open(page, `/csvw/${ids.draftCsvw}`)
    await expect(page.locator('.status-flash__alert--danger')).toContainText(/403|404/)
    await expect(entity.title()).toHaveCount(0)
    await expect(page.getByText(names.publicDraftCsvw)).toHaveCount(0)
  })
})

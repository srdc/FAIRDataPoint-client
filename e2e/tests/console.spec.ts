import fs from 'fs'
import path from 'path'
import { Page } from '@playwright/test'
import { test, expect } from '../support/test'
import { FdpApi, registerCreated } from '../support/api'
import { env, paths, ensureStateDir } from '../support/env'
import { descriptions, fixture, fixtureFile, runId } from '../support/data'
import { open, waitForImportPage } from '../support/ui'
import {
  Allowed, ConsoleWatch, Finding, Pass, describeFindings, idsIn, isAllowed,
} from '../support/console'

// Writes (KORA import, draft CSVW): local stack only, never a shared FDP

const ALLOWED: Allowed[] = [
  {
    // The FDP lists draft children to visitors but refuses them
    kind: 'request',
    pass: 'anonymous',
    message: /^GET 403$/,
    request: /\/csvw\/[0-9a-f-]{36}\/content\?page=0&size=1&/,
    body: /not allow to view this record in state DRAFT/,
    why: 'visitor: title lookup of a draft data dictionary listed by its parent',
  },
]

type Data = {
  catalog: string
  datasets: { id: string, csvws: string[], distributions: string[] }[]
  profile?: string
  user?: string
  schema?: string
  resourceDefinition?: string
}
type Kora = { catalog?: string, dataset?: string, csvw?: string, draftCsvw?: string }

const koraWorkbook = path.join(paths.fixtures, 'kora-synthetic.xlsx')
const koraFile = path.join(path.dirname(paths.created), `console-${runId}.json`)
const kora = {
  get(): Kora {
    try { return JSON.parse(fs.readFileSync(koraFile, 'utf8')) } catch { return {} }
  },
  set(update: Kora): void {
    ensureStateDir()
    fs.writeFileSync(koraFile, JSON.stringify({ ...kora.get(), ...update }, null, 2))
  },
}
const iri = (prefix: string, id: string) => `${env.apiUrl}/${prefix}/${id}`

async function discover(api: FdpApi): Promise<Data> {
  const root = (await api.getTurtle('', '')).body
  const candidates = process.env.FDP_CONSOLE_CATALOG ? [process.env.FDP_CONSOLE_CATALOG] : idsIn(root, 'catalog').sort()
  let best: Data | undefined
  let bestCount = -1
  for (const catalog of candidates) {
    const turtle = (await api.getTurtle('catalog', catalog)).body
    if (!process.env.FDP_CONSOLE_CATALOG && !turtle.includes('STAGE Example Participant')) continue
    const datasets = []
    for (const id of idsIn(turtle, 'dataset')) {
      const ds = (await api.getTurtle('dataset', id)).body
      datasets.push({ id, csvws: idsIn(ds, 'csvw'), distributions: idsIn(ds, 'distribution') })
    }
    const count = datasets.reduce((n, d) => n + d.csvws.length, 0)
    if (count > bestCount) {
      best = { catalog, datasets }
      bestCount = count
    }
  }
  if (!best) throw new Error('No example catalogue on this FDP: run the adapter (abacus_survey,abacus_observation) with its example config first.')

  const users: any[] = await api.getJson('/users')
  const schemas: any[] = await api.getJson('/metadata-schemas?drafts=true')
  const definitions: any[] = await api.getJson('/resource-definitions')
  return {
    ...best,
    profile: (root.match(/\/profile\/([0-9a-f-]{36})/) || [])[1],
    user: (users.find((u) => u.email === 'albert.einstein@example.com') || users[0])?.uuid,
    schema: schemas[0]?.uuid,
    resourceDefinition: (definitions.find((r) => r.urlPrefix === 'dataset') || definitions[0])?.uuid,
  }
}

let data: Data

test.beforeAll(async ({ api }) => {
  data = await discover(api)
})

async function record(page: Page, pass: Pass, title: string, steps: (w: ConsoleWatch) => Promise<void>) {
  const watch = new ConsoleWatch(page, pass)
  try {
    await steps(watch)
  } finally {
    watch.save(title)
  }
  return watch
}

function expectClean(watch: ConsoleWatch) {
  const unexpected = watch.findings.filter((f: Finding) => !isAllowed(f, ALLOWED))
  expect(unexpected, `console errors, page errors or failed requests:\n${describeFindings(unexpected)}`).toEqual([])
}

async function sweep(page: Page, pass: Pass, title: string, steps: (w: ConsoleWatch) => Promise<void>) {
  expectClean(await record(page, pass, title, steps))
}

async function pageAndSort(page: Page, w: ConsoleWatch) {
  const info = page.locator('.content-pager__info')
  if (!(await info.count())) return
  const total = Number(((await info.innerText()).match(/of\s+(\d+)/) || [])[1] || 0)
  if (total > 10) {
    await w.act('10 per page', () => info.locator('select').selectOption('10'))
    await w.act('page 2', () => page.locator('.pagination .page-link', { hasText: /^\s*2\s*$/ }).click())
  }
  const sort = page.locator('[data-cy^=csvw-sort-]').first()
  if (await sort.count()) await w.act('sorted', () => sort.click())
}

// No Turtle file for a CSVW: the client would publish it without preview
async function importPage(page: Page, w: ConsoleWatch, entity: 'dataset' | 'csvw', parent: string) {
  if (!(await page.locator('[data-cy=import-source]').count())) return // redirected (no session)
  await waitForImportPage(page)
  if (entity === 'dataset') {
    const route = page.url().replace(env.uiUrl, '')
    const vars = {
      TITLE: `${env.namePrefix} console preview ${runId}`, DESCRIPTION: descriptions.dataset, IDENTIFIER: `e2e-console-${runId}`, PARENT: parent,
    }
    await w.act('Turtle file chosen (preview)', () => page.locator('[data-cy=import-ttl-file]').setInputFiles(fixtureFile(entity, vars)))
    await expect(page.locator('[data-cy=import-source]'), 'the preview form replaces the source select').toHaveCount(0)
    await w.visit(route) // open the page again for the Excel options
    await waitForImportPage(page)
  }
  await w.act('Excel source', () => page.locator('[data-cy=import-source]').selectOption('excel'))
  if (entity === 'csvw') {
    await w.act('KORA mode', () => page.locator('[data-cy=excel-mode]').selectOption('kora'))
    await w.act('German', () => page.locator('[data-cy=excel-language]').selectOption('de'))
  }
}

const passes: { pass: Pass, storageState: any }[] = [
  { pass: 'admin', storageState: paths.authState },
  { pass: 'anonymous', storageState: { cookies: [], origins: [] } },
]

for (const { pass, storageState } of passes) {
  test.describe(`${pass}`, () => {
    test.use({ storageState })

    if (pass === 'admin') {
      test('admin: KORA dictionary imported through the extractor (creates the synthetic CSVW)', async ({ page, api }) => {
        test.setTimeout(env.excelTimeoutMs + 120_000)
        const catalog = await api.create('catalog', fixture('catalog', {
          TITLE: `${env.namePrefix} console catalog ${runId}`, DESCRIPTION: descriptions.catalog, PARENT: env.apiUrl,
        }))
        const dataset = await api.create('dataset', fixture('dataset', {
          TITLE: `${env.namePrefix} console dataset ${runId}`,
          DESCRIPTION: descriptions.dataset,
          IDENTIFIER: `e2e-test-console-${runId}`,
          PARENT: iri('catalog', catalog),
        }))
        kora.set({ catalog, dataset })
        const watch = await record(page, pass, test.info().title, async (w) => {
          await w.visit(`/dataset/${dataset}/import-csvw`)
          await waitForImportPage(page)
          await page.locator('[data-cy=import-source]').selectOption('excel')
          await page.locator('[data-cy=excel-mode]').selectOption('kora')
          await page.locator('[data-cy=excel-language]').selectOption('de')
          await page.locator('[data-cy=excel-file]').setInputFiles(koraWorkbook)
          await page.locator('[data-cy=skip-preview]').check()
          await page.locator('[data-cy=excel-extract]').click()
          const failed = page.locator('.status-flash__alert--danger')
          await expect.poll(async () => {
            if (await failed.count()) return `error: ${await failed.first().innerText()}`
            return /\/csvw\/[^/]+$/.test(page.url()) ? 'published' : 'running'
          }, { timeout: env.excelTimeoutMs, intervals: [2_000] }).toBe('published')
          await w.settle()
        })
        const csvw = (page.url().match(/\/csvw\/([^/?#]+)$/) as RegExpMatchArray)[1]
        registerCreated('csvw', csvw)
        // A draft CSVW next to it: what a visitor must not see
        const draftCsvw = await api.create('csvw', fixture('csvw', {
          TITLE: `${env.namePrefix} console draft variables ${runId}`, PARENT: iri('dataset', dataset),
        }))
        for (const [prefix, id] of [['catalog', catalog], ['dataset', dataset], ['csvw', csvw]]) {
          await api.publish(prefix, id)
        }
        kora.set({ csvw, draftCsvw })
        expectClean(watch)
      })
    }

    test(`${pass}: FDP root and the example catalogue`, async ({ page }) => {
      await sweep(page, pass, test.info().title, async (w) => {
        await w.visit('/')
        await w.visit(`/catalog/${data.catalog}`)
      })
    })

    test(`${pass}: example datasets and distributions`, async ({ page }) => {
      await sweep(page, pass, test.info().title, async (w) => {
        for (const ds of data.datasets) {
          await w.visit(`/dataset/${ds.id}`)
          for (const id of ds.distributions) await w.visit(`/distribution/${id}`)
        }
      })
    })

    test(`${pass}: example data dictionaries (each CSVW, paging and sorting)`, async ({ page }) => {
      await sweep(page, pass, test.info().title, async (w) => {
        for (const id of data.datasets.flatMap((d) => d.csvws)) {
          await w.visit(`/csvw/${id}`, () => pageAndSort(page, w))
        }
      })
    })

    test(`${pass}: synthetic KORA data dictionary and its dataset (with a draft dictionary)`, async ({ page }) => {
      const k = kora.get()
      test.skip(!k.csvw, 'the admin pass did not import the KORA workbook')
      await sweep(page, pass, test.info().title, async (w) => {
        await w.visit(`/catalog/${k.catalog}`)
        await w.visit(`/dataset/${k.dataset}`)
        await w.visit(`/csvw/${k.csvw}`, () => pageAndSort(page, w))
      })
    })

    test(`${pass}: search`, async ({ page }) => {
      await sweep(page, pass, test.info().title, async (w) => {
        await w.visit('/search?q=example')
        await w.visit('/search?q=Body%20Metrics')
      })
    })

    test(`${pass}: login and my metadata`, async ({ page }) => {
      await sweep(page, pass, test.info().title, async (w) => {
        await w.visit('/login')
        await w.visit('/my-metadata')
      })
    })

    test(`${pass}: import pages (Turtle preview, Excel, KORA)`, async ({ page }) => {
      const dataset = data.datasets[0].id
      await sweep(page, pass, test.info().title, async (w) => {
        await w.visit(`/catalog/${data.catalog}/import-dataset`)
        await importPage(page, w, 'dataset', iri('catalog', data.catalog))
        await w.visit(`/dataset/${dataset}/import-csvw`)
        await importPage(page, w, 'csvw', iri('dataset', dataset))
      })
    })

    test(`${pass}: create and edit forms`, async ({ page }) => {
      const ds = data.datasets.find((d) => d.csvws.length && d.distributions.length) || data.datasets[0]
      await sweep(page, pass, test.info().title, async (w) => {
        await w.visit('/create-catalog')
        await w.visit(`/catalog/${data.catalog}/create-dataset`)
        await w.visit(`/dataset/${ds.id}/create-distribution`)
        await w.visit(`/dataset/${ds.id}/create-csvw`)
        await w.visit('/edit')
        await w.visit(`/catalog/${data.catalog}/edit`)
        await w.visit(`/dataset/${ds.id}/edit`)
        if (ds.distributions[0]) await w.visit(`/distribution/${ds.distributions[0]}/edit`)
        if (ds.csvws[0]) await w.visit(`/csvw/${ds.csvws[0]}/edit`)
      })
    })

    test(`${pass}: record settings and FDP settings`, async ({ page }) => {
      await sweep(page, pass, test.info().title, async (w) => {
        await w.visit(`/catalog/${data.catalog}/settings`)
        await w.visit(`/dataset/${data.datasets[0].id}/settings`)
        await w.visit('/settings')
      })
    })

    test(`${pass}: users, profile and API keys`, async ({ page }) => {
      await sweep(page, pass, test.info().title, async (w) => {
        await w.visit('/users')
        await w.visit('/users/create')
        await w.visit('/users/current')
        if (data.user) await w.visit(`/users/${data.user}`)
        await w.visit('/api-keys')
        if (data.profile) {
          await w.visit(`/profile/${data.profile}`, async () => {
            await expect(page.locator('.entity-metadata__item h3', { hasText: 'Shapes' })).toBeVisible()
            await expect(page.locator('.entity-metadata__item li').first()).not.toBeEmpty()
          })
        }
      })
    })

    test(`${pass}: schemas and resource definitions`, async ({ page }) => {
      await sweep(page, pass, test.info().title, async (w) => {
        await w.visit('/schemas')
        await w.visit('/schemas/create')
        await w.visit('/schemas/import')
        await w.visit('/schemas/update')
        if (data.schema) {
          await w.visit(`/schemas/${data.schema}`)
          await w.visit(`/schemas/${data.schema}/release`)
        }
        await w.visit('/resource-definitions')
        await w.visit('/resource-definitions/create')
        if (data.resourceDefinition) await w.visit(`/resource-definitions/${data.resourceDefinition}`)
      })
    })
  })
}

test.describe('label lookups', () => {
  test.use({ storageState: { cookies: [], origins: [] } })

  // In-app navigation, so the client keeps its state
  async function navigate(page: Page, route: string) {
    await page.evaluate((r) => (document.querySelector('#app') as any).__vue__.$router.push(r), route)
    await page.waitForURL((url) => url.pathname.endsWith(route === '/' ? '' : route))
  }

  async function quiet(page: Page) {
    await page.locator('.loader').first().waitFor({ state: 'detached', timeout: 30_000 }).catch(() => undefined)
    await page.waitForLoadState('networkidle')
  }

  test('each IRI is asked at most once per session, also across pages; never the FDP\'s own records or client pages',
    async ({ page }) => {
      const asked: string[] = []
      page.on('request', (req) => {
        if (/\/label\?iri=/.test(req.url())) asked.push(new URL(req.url()).searchParams.get('iri') as string)
      })
      let loads = 0
      page.on('load', () => { loads += 1 })

      const [first, second] = data.datasets
      const routes = [`/catalog/${data.catalog}`, `/dataset/${second.id}`, `/dataset/${first.id}`,
        ...first.distributions.map((id) => `/distribution/${id}`), ...first.csvws.slice(0, 2).map((id) => `/csvw/${id}`), '/']
      await open(page, `/dataset/${first.id}`)
      await quiet(page)
      const onFirstPage = asked.length
      for (const route of routes) {
        await navigate(page, route)
        await quiet(page)
      }

      expect(loads, 'in-app navigation only (one page load)').toBe(1)
      expect(onFirstPage, 'the dataset page asks for labels').toBeGreaterThan(0)
      const twice = [...new Set(asked.filter((iri, i) => asked.indexOf(iri) !== i))]
      expect(twice, 'IRIs asked more than once').toEqual([])
      const own = asked.filter((iri) => iri.startsWith(env.apiUrl) || iri.startsWith(`${env.uiUrl}/`))
      expect(own, 'IRIs of the FDP\'s own records or of client pages').toEqual([])
    })

  test('a label is shown; "no label" (204, or 404 from an older FDP) keeps the default and is asked once', async ({ page }) => {
    const labelled = 'http://data.europa.eu/eli/reg/2025/327/oj'
    const noLabel = 'https://w3id.org/dpv/dpv-pd#Age'
    const oldFdpNoLabel = 'https://w3id.org/dpv/dpv-pd#Gender'
    const answered: Record<string, number> = {}
    await page.route(/\/label\?iri=/, async (route) => {
      const iri = new URL(route.request().url()).searchParams.get('iri') as string
      answered[iri] = (answered[iri] || 0) + 1
      if (iri === labelled) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ label: 'Mocked label', lang: 'en' }) })
      } else if (iri === noLabel) {
        await route.fulfill({ status: 204 })
      } else if (iri === oldFdpNoLabel) {
        await route.fulfill({ status: 404 })
      } else {
        await route.continue()
      }
    })

    const [first, second] = data.datasets
    await open(page, `/dataset/${first.id}`)
    await quiet(page)
    await expect(page.locator(`a.link[href="${labelled}"]`).first()).toHaveText('Mocked label')
    await expect(page.locator(`a.link[href="${noLabel}"]`).first()).toHaveText('Age')
    await expect(page.locator(`a.link[href="${oldFdpNoLabel}"]`).first()).toHaveText('Gender')

    await navigate(page, `/dataset/${second.id}`)
    await quiet(page)
    await navigate(page, `/dataset/${first.id}`)
    await quiet(page)
    await expect(page.locator(`a.link[href="${labelled}"]`).first()).toHaveText('Mocked label')
    await expect(page.locator(`a.link[href="${oldFdpNoLabel}"]`).first()).toHaveText('Gender')
    for (const iri of [labelled, noLabel, oldFdpNoLabel]) {
      expect(answered[iri], `${iri} asked once`).toBe(1)
    }
  })
})

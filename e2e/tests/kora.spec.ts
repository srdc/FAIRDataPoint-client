import path from 'path'
import { test, expect } from '../support/test'
import { registerCreated } from '../support/api'
import { env, paths } from '../support/env'
import { names, descriptions, fixture } from '../support/data'
import { open, waitForImportPage } from '../support/ui'

const workbook = path.join(paths.fixtures, 'kora-synthetic.xlsx')

const cases = [
  {
    language: 'de', select: 'de',
    titles: ['Alter in Jahren', 'Geschlecht der Testperson', 'Rauchstatus'],
    absent: ['Age in years', 'Sex of the test person', 'Smoking status'],
  },
  {
    language: 'en', select: null, // the default option
    titles: ['Age in years', 'Sex of the test person', 'Smoking status'],
    absent: ['Alter in Jahren', 'Geschlecht der Testperson', 'Rauchstatus'],
  },
]

test.describe('KORA language', () => {
  test.describe.configure({ mode: 'serial' })
  let datasetId: string

  test.beforeAll(async ({ api }) => {
    const catalogId = await api.create('catalog', fixture('catalog', {
      TITLE: names.koraCatalog, DESCRIPTION: descriptions.catalog, PARENT: env.apiUrl,
    }))
    registerCreated('catalog', catalogId)
    datasetId = await api.create('dataset', fixture('dataset', {
      TITLE: names.koraDataset,
      DESCRIPTION: descriptions.dataset,
      IDENTIFIER: `e2e-test-kora-${catalogId}`,
      PARENT: `${env.apiUrl}/catalog/${catalogId}`,
    }))
    registerCreated('dataset', datasetId)
  })

  test('the Language select is shown for KORA only', async ({ page }) => {
    await open(page, `/dataset/${datasetId}/import-csvw`)
    await waitForImportPage(page)
    await page.locator('[data-cy=import-source]').selectOption('excel')
    await page.locator('[data-cy=excel-mode]').selectOption('standard')
    await expect(page.locator('[data-cy=excel-language]')).toHaveCount(0)
    await page.locator('[data-cy=excel-mode]').selectOption('kora')
    await expect(page.locator('[data-cy=excel-language]')).toBeVisible()
    await expect(page.locator('[data-cy=excel-language] option')).toHaveText(['English (default)', 'German'])
    await expect(page.locator('[data-cy=excel-language]')).toHaveValue('en')
  })

  for (const c of cases) {
    test(`KORA ${c.select ? c.language : 'default'}: request sends language=${c.language}, variable titles from the ${c.language} columns`,
      async ({ page, entity, api }) => {
        await open(page, `/dataset/${datasetId}/import-csvw`)
        await waitForImportPage(page)
        await page.locator('[data-cy=import-source]').selectOption('excel')
        await page.locator('[data-cy=excel-mode]').selectOption('kora')
        if (c.select) await page.locator('[data-cy=excel-language]').selectOption(c.select)
        await page.locator('[data-cy=excel-file]').setInputFiles(workbook)
        await page.locator('[data-cy=skip-preview]').check()
        const created = page.waitForResponse(r => r.request().method() === 'POST' && /\/extractions$/.test(r.url()))
        await page.locator('[data-cy=excel-extract]').click()
        // the job shows the language the extractor received
        const response = await created
        const { jobId } = await response.json()
        const job = await (await page.request.get(`${response.url()}/${jobId}`)).json()
        expect(job.language, `the extractor received language=${c.language}`).toBe(c.language)

        const extractError = page.locator('.status-flash__alert--danger')
        await expect.poll(async () => {
          if (await extractError.count()) return `error: ${await extractError.first().innerText()}`
          if (/\/csvw\/[^/]+$/.test(page.url())) return 'published'
          return 'running'
        }, { timeout: env.excelTimeoutMs, intervals: [2_000] }).toBe('published')

        const id = await entity.expectAt('csvw')
        registerCreated('csvw', id)
        const { status, body } = await api.getTurtle('csvw', id)
        expect(status).toBe(200)
        for (const t of c.titles) expect(body, `variable title "${t}"`).toContain(`"${t}"`)
        for (const t of c.absent) expect(body, `no "${t}"`).not.toContain(`"${t}"`)
        await expect(page.getByText(c.titles[0]).first()).toBeVisible()
      })
  }
})

import fs from 'fs'
import path from 'path'
import { Page, Request } from '@playwright/test'
import { env, paths } from './env'
import { runId } from './data'
import { appPath, goto } from './ui'

/**
 * Console sweep (suite `console`): what the browser reports while a page is used.
 */

export type Pass = 'anonymous' | 'admin'
export type Kind = 'console.error' | 'console.warning' | 'pageerror' | 'request'

export type Finding = {
  pass: Pass
  /** The client route the test opened ('/dataset/<id>'), plus the step on it ('/csvw/<id> page 2'). */
  route: string
  at: string
  kind: Kind
  /** Console text, error message or '<METHOD> <status>' / '<METHOD> <network error>'. */
  message: string
  request?: string
  body?: string
}

/** An expected finding; each entry says why. */
export type Allowed = { kind: Kind, pass?: Pass, message?: RegExp, request?: RegExp, body?: RegExp, why: string }

export const findingsFile = path.join(paths.root, 'reports', 'console', `findings-${runId}.jsonl`)

const firstLine = (text: string) => text.split('\n')[0].trim()

export class ConsoleWatch {
  readonly findings: Finding[] = []

  private step = ''

  private inFlight = new Set<Request>()

  private lastActivity = Date.now()

  constructor(private readonly page: Page, private readonly pass: Pass) {
    page.on('console', (msg) => {
      const type = msg.type()
      if (type !== 'error' && type !== 'warning') return
      const text = msg.text()
      if (text.startsWith('Failed to load resource')) return // the request is recorded below
      const { url, lineNumber } = msg.location()
      this.add({ kind: `console.${type}` as Kind, message: firstLine(text), request: url ? `${url}:${lineNumber}` : undefined })
    })
    page.on('pageerror', (err) => this.add({ kind: 'pageerror', message: firstLine(err.message) }))
    page.on('request', (req) => {
      this.inFlight.add(req)
      this.lastActivity = Date.now()
    })
    const done = (req: Request) => {
      this.inFlight.delete(req)
      this.lastActivity = Date.now()
    }
    page.on('requestfinished', done)
    page.on('requestfailed', (req) => {
      done(req)
      this.add({ kind: 'request', message: `${req.method()} ${req.failure()?.errorText || 'failed'}`, request: req.url() })
    })
    page.on('response', async (res) => {
      if (res.status() < 400) return
      const finding = this.add({ kind: 'request', message: `${res.request().method()} ${res.status()}`, request: res.url() })
      const body = (await res.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 200)
      if (body) finding.body = body
    })
  }

  private add(f: Omit<Finding, 'pass' | 'route' | 'at'>): Finding {
    const finding: Finding = { pass: this.pass, route: this.step, at: appPath(this.page.url()), ...f }
    this.findings.push(finding)
    return finding
  }

  /** Waits until no request has been in flight for `quietMs` (labels and child titles load after the page). */
  async settle(quietMs = 800, timeoutMs = 30_000): Promise<void> {
    const start = Date.now()
    await this.page.locator('.loader').first().waitFor({ state: 'detached', timeout: timeoutMs }).catch(() => undefined)
    for (;;) {
      if (this.inFlight.size === 0 && Date.now() - this.lastActivity >= quietMs) return
      if (Date.now() - start > timeoutMs) return
      await this.page.waitForTimeout(100)
    }
  }

  /** Opens a client route and waits until the page and everything it loads afterwards are done. */
  async visit(route: string, then?: () => Promise<unknown>): Promise<void> {
    this.step = route
    await goto(this.page, route)
    await this.page.locator('#app').waitFor()
    await this.settle()
    if (then) {
      await then()
      await this.settle()
    }
  }

  /** Records what follows under '<route> <what>' (a step on the same page, e.g. paging). */
  async act(what: string, action: () => Promise<unknown>): Promise<void> {
    const route = this.step.split(' » ')[0]
    this.step = `${route} » ${what}`
    await action()
    await this.settle()
  }

  /** Appends this test's findings to reports/console/findings-<run>.jsonl. */
  save(test: string): void {
    fs.mkdirSync(path.dirname(findingsFile), { recursive: true })
    const lines = this.findings.map((f) => JSON.stringify({ test, ...f }))
    if (lines.length) fs.appendFileSync(findingsFile, `${lines.join('\n')}\n`)
  }
}

export function isAllowed(f: Finding, allowed: Allowed[]): boolean {
  return allowed.some((a) => a.kind === f.kind
    && (!a.pass || a.pass === f.pass)
    && (!a.message || a.message.test(f.message))
    && (!a.request || a.request.test(f.request || ''))
    && (!a.body || a.body.test(f.body || '')))
}

/** One line per finding, for assertion messages. */
export function describeFindings(findings: Finding[]): string {
  return findings.map((f) => `[${f.pass}] ${f.route}${f.at !== f.route.split(' » ')[0] ? ` (at ${f.at})` : ''}: `
    + `${f.kind} ${f.message}${f.request ? `  ${f.request}` : ''}${f.body ? `  «${f.body}»` : ''}`).join('\n')
}

/** Ids of UUID-shaped path segments, e.g. the ids in '.../dataset/<id>'. */
export function idsIn(text: string, prefix: string): string[] {
  const re = new RegExp(`${env.apiUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/${prefix}/([0-9a-f-]{36})(?![0-9a-f-])`, 'g')
  return [...new Set([...text.matchAll(re)].map((m) => m[1]))]
}

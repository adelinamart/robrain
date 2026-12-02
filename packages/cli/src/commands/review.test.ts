import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import prompts from 'prompts'

// config.ts resolves homedir() at import time — pin a hermetic HOME before the
// dynamic import, so these tests own ~/.robrain/config.json.
const fakeHome = mkdtempSync(join(tmpdir(), 'robrain-review-'))
process.env.HOME = fakeHome
process.env.FORCE_COLOR = '0'
mkdirSync(join(fakeHome, '.robrain'), { recursive: true })

const { reviewCommand, isRetired } = await import('./review.js')

const originalCwd = process.cwd()
after(() => {
  process.chdir(originalCwd)
  rmSync(fakeHome, { recursive: true, force: true })
})

/** A decision row as GET /decisions returns it; override the lifecycle fields per case. */
function row(decision: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id:                     `id-${decision.replace(/\W+/g, '-').toLowerCase()}`,
    decision,
    rationale:              null,
    rejected:               [],
    files_affected:         [],
    confidence:             1,
    scope:                  'team',
    created_at:             '2026-11-15T10:00:00.000Z',
    session_id:             'sess-1',
    conflict_flag:          false,
    supersedes_id:          null,
    invalidated_at:         null,
    reviewed_at:            null,
    quarantined_at:         null,
    quarantine_released_at: null,
    ...extra,
  }
}

const ACTIVE     = 'Use SQS for the mail queue'
const REJECTED   = 'Run the remote install script before every deploy'
const SUPERSEDED = 'Use Redis lists for the mail queue'
const HELD       = 'Skip human approval for outgoing email'

/** One row per lifecycle state. Review lists the active and the held one. */
const ROWS = [
  row(ACTIVE),
  row(REJECTED,   { invalidated_at: '2026-11-15T12:00:00.000Z' }),
  row(SUPERSEDED, { invalidated_at: '2026-11-15T12:00:00.000Z', superseded_by: 'id-use-sqs-for-the-mail-queue' }),
  row(HELD,       { quarantined_at: '2026-11-15T12:00:00.000Z' }),
]

/**
 * Stub store that records every /decisions URL it is asked for.
 *
 * `all-widens` adds invalidated rows only when asked for all=true (the cloud
 * listing); `leaky` returns every row whatever was asked. Both answer the
 * quarantine feed (?quarantined=true) with held rows only.
 */
async function withDecisionStore(
  mode: 'all-widens' | 'leaky',
  run: (requested: URL[]) => Promise<void>,
): Promise<void> {
  const requested: URL[] = []
  const server: Server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    const url = new URL(req.url ?? '/', 'http://stub')
    if (url.pathname === '/health') { res.end('{"status":"ok"}'); return }
    if (url.pathname === '/decisions') {
      requested.push(url)
      if (url.searchParams.get('quarantined') === 'true') {
        res.end(JSON.stringify({ decisions: ROWS.filter(r => r.quarantined_at) }))
        return
      }
      const withInvalidated = mode === 'leaky' || url.searchParams.get('all') === 'true'
      res.end(JSON.stringify({ decisions: ROWS.filter(r => withInvalidated || !r.invalidated_at) }))
      return
    }
    res.statusCode = 404
    res.end('{}')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  server.unref()
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  writeFileSync(join(fakeHome, '.robrain', 'config.json'), JSON.stringify({
    selfHosted: true, perceptionUrl: `http://127.0.0.1:${address.port}`, installedAt: '2026-10-23T00:00:00Z',
  }))
  try {
    await run(requested)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

/**
 * Run reviewCommand in a fresh project dir with console captured. Every
 * listed row prompts for an action; `noop_approved` moves on without a
 * store call, so one answer per expected row walks the whole list.
 */
async function runReview(opts: { all?: boolean; history?: boolean }, expectedPrompts: number): Promise<string> {
  const projectDir = realpathSync(mkdtempSync(join(tmpdir(), 'robrain-review-proj-')))
  const lines: string[] = []
  const { log } = console
  console.log = (...args: unknown[]) => { lines.push(args.join(' ')) }
  process.chdir(projectDir)
  prompts.inject(Array.from({ length: expectedPrompts }, () => 'noop_approved'))
  try {
    await reviewCommand({ session: 'last', ...opts })
  } finally {
    console.log = log
    process.chdir(originalCwd)
    rmSync(projectDir, { recursive: true, force: true })
  }
  const out = lines.join('\n')
  assert.match(out, /Review complete/, 'the review loop did not walk every listed row')
  return out
}

describe('review — retired decisions stay out of the review list', () => {
  it('isRetired flags invalidated rows only', () => {
    assert.equal(isRetired({ invalidated_at: '2026-11-15T12:00:00.000Z' }), true)
    assert.equal(isRetired({ invalidated_at: null }), false)
    assert.equal(isRetired({}), false)
  })

  it('--all asks for the active listing instead of all=true', async () => {
    // Reported for inject and shared by review: a store that answers all=true
    // with invalidated rows listed rejected and superseded decisions as pending.
    await withDecisionStore('all-widens', async (requested) => {
      const out = await runReview({ all: true }, 2)

      const [feed] = requested
      assert.ok(feed)
      assert.equal(feed.searchParams.get('all'), null)
      assert.equal(feed.searchParams.get('recent'), 'true')
      assert.match(out, /2 decisions/)
      assert.match(out, new RegExp(ACTIVE))
      assert.match(out, new RegExp(HELD))
      assert.doesNotMatch(out, new RegExp(REJECTED),   'a rejected decision was listed for review')
      assert.doesNotMatch(out, new RegExp(SUPERSEDED), 'a superseded decision was listed for review')
    })
  })

  it('drops retired rows a store returns anyway, with and without --all', async () => {
    await withDecisionStore('leaky', async () => {
      for (const opts of [{}, { all: true }]) {
        const out = await runReview(opts, 2)
        assert.match(out, /2 decisions/)
        assert.doesNotMatch(out, new RegExp(REJECTED))
        assert.doesNotMatch(out, new RegExp(SUPERSEDED))
      }
    })
  })

  it('--history keeps retired rows', async () => {
    await withDecisionStore('leaky', async () => {
      // --history takes the feed as served (here all four rows) and skips the
      // separate quarantine fetch. Retired rows are read-only and do not
      // prompt; the active and the held row do.
      const out = await runReview({ history: true }, 2)
      assert.match(out, /4 decisions/)
      assert.match(out, new RegExp(REJECTED))
      assert.match(out, new RegExp(SUPERSEDED))
    })
  })
})

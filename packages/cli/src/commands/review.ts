// src/commands/review.ts
// ─────────────────────────────────────────────────────────────
// robrain review [--session last|SESSION_ID] [--all] [--limit N]
//
// Shows decisions captured in recent sessions so developers can
// review what the system stored, edit wrong decisions, and delete
// hallucinated ones before they pollute future injections.
//
// This is the trust layer — developers should never have to rely
// on memories they've never seen.
// ─────────────────────────────────────────────────────────────

import chalk   from 'chalk'
import { createSpinner } from '../lib/spinner.js'
import prompts from 'prompts'
import { readConfig, isAuthenticated, isCloudInstall } from '../lib/config.js'
import { failPerception, failPerceptionUnreachable } from '../lib/perception-errors.js'
import { gatherProjectInfo }           from '../lib/project.js'
import { cwd }                         from 'process'

interface ReviewOptions {
  session?: string    // 'last' | session_id
  all?:     boolean   // show all decisions, not just last session
  history?: boolean   // include invalidated decisions to show full lifecycle
  approveAll?: boolean // bulk-approve all reviewable decisions in current result set
  limit?:   number    // max decisions to show (default 20)
  quarantined?: boolean // only what trust screening held back
}

interface StoredDecision {
  id:              string
  decision:        string
  rationale:       string | null
  rejected:        Array<{ option: string; reason: string }>
  files_affected:  string[]
  confidence:      number
  scope:           string
  created_at:      string
  session_id:      string
  conflict_flag:   boolean
  /** Other decision id when conflict_flag and a conflicts_with edge exists (for corrections). */
  conflict_counterpart_id?: string | null
  supersedes_id:   string | null    // lifecycle: decision this one replaced
  invalidated_at:  string | null    // lifecycle: when this was superseded
  reviewed_at?:    string | null    // lifecycle: when the user explicitly approved (older Perception versions omit)
  superseded_by?:  string | null    // lifecycle: id of decision that replaced this
  historical_relevance?: number          // quality: composite-score signal (older Perception versions omit)
  source_turn_sequence?: number | null   // provenance: originating turn in the session
  source_excerpt?:       string | null   // provenance: ≤300-char user-message excerpt
  injected_count?:       number          // quality: times injected into context
  used_count?:           number          // quality: times judged used in the reply
  trust_score?:          number | string | null  // trust: 0 safe → 1 hostile (NUMERIC arrives as string)
  trust_flags?:          Array<{ type: string; evidence: string }> | null
  quarantined_at?:       string | null   // trust: held out of all injection surfaces until approved
  quarantine_released_at?: string | null // trust: when a human released it (via Accept)
  author_email?:         string | null   // who decided (Perception ≥ 2.6; null on older rows)
  source?:               string          // sensing | manual | promoted | ...
}

/**
 * Whether a row has left the active set: rejected or superseded decisions
 * carry invalidated_at. Quarantined rows are not retired; review is where a
 * human releases them, so they stay listed.
 */
export function isRetired(d: { invalidated_at?: string | null }): boolean {
  return !!d.invalidated_at
}

/** Mirrors Perception's demotion gate (packages/perception-self-hosted/src/scoring.ts DEMOTION). */
const RARELY_USED_MIN_INJECTED = 5
const RARELY_USED_MAX_RATIO    = 0.2

function truncateExcerpt(text: string, max = 80): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`
}

export async function reviewCommand(opts: ReviewOptions): Promise<void> {
  console.log()

  if (!isAuthenticated()) {
    console.log(chalk.red('  ✗ Not authenticated. Run: npx robrain install'))
    process.exit(1)
  }

  const config  = readConfig()
  const info    = gatherProjectInfo(cwd())
  const percUrl = config.perceptionUrl
  const percKey = config.perceptionKey ?? ''

  if (!percUrl) {
    console.log(chalk.red('  ✗ Perception URL not configured. Run: npx robrain install'))
    process.exit(1)
  }

  // ── Fetch decisions from Perception ───────────────────────
  const spinner = createSpinner({ text: 'Fetching stored decisions...', color: 'green' }).start()

  const limit = opts.limit ?? 20
  const params = new URLSearchParams({
    project_id: info.id,
    limit:      String(limit),
    ...(opts.session && opts.session !== 'last' && { session_id: opts.session }),
    // Always `recent`, never `all`. Both --all and the default want the
    // active listing, which every store serves as `recent`; on some stores
    // `all` also returns retired rows, which belong to --history only.
    recent: 'true',
    ...(opts.history ? { history: 'true' } : {}),
  })

  let decisions: StoredDecision[] = []

  try {
    // --quarantined shows only what trust screening held back, so the usual
    // feed is skipped and the quarantine feed below is the whole list.
    if (!opts.quarantined) {
      const res = await fetch(`${percUrl}/decisions?${params}`, {
        headers: percKey ? { 'Authorization': `Bearer ${percKey}` } : {},
      })

      if (!res.ok) {
        failPerception(spinner, res.status, { cloud: isCloudInstall(), perceptionUrl: percUrl })
      }

      const data = await res.json() as { decisions: StoredDecision[] }
      // Retired rows are shown by --history only. Drop them here as well,
      // so the review list holds live decisions whatever the store returned.
      decisions  = (data.decisions ?? []).filter(d => opts.history || !isRetired(d))
    }

    // Quarantined rows (write-time trust screening) are excluded from the
    // recent/all feeds server-side — they are injection feeds. Fetch them
    // separately so review remains the human release path. --history already
    // includes them inline; a session-scoped view stays session-scoped.
    if (opts.quarantined || (!opts.history && (!opts.session || opts.session === 'last'))) {
      try {
        const qParams = new URLSearchParams({
          project_id: info.id,
          quarantined: 'true',
          limit:      String(limit),
        })
        const qRes = await fetch(`${percUrl}/decisions?${qParams}`, {
          headers: percKey ? { 'Authorization': `Bearer ${percKey}` } : {},
        })
        if (qRes.ok) {
          const qData = await qRes.json() as { decisions: StoredDecision[] }
          const seen  = new Set(decisions.map(d => d.id))
          decisions.push(...(qData.decisions ?? []).filter(d => !seen.has(d.id)))
        } else if (opts.quarantined) {
          // The only fetch of this run failed: say so instead of "all caught up".
          failPerception(spinner, qRes.status, { cloud: isCloudInstall(), perceptionUrl: percUrl })
        }
      } catch (err) {
        // Older Perception without the quarantine surface — nothing to merge.
        // With --quarantined it is the only source, so an unreachable server is an error.
        if (opts.quarantined) throw err
      }
    }

    // Newest decisions first (matches Perception ORDER BY created_at DESC; belt-and-suspenders).
    if (!opts.history) {
      decisions.sort(
        (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
      )
    }
  } catch {
    failPerceptionUnreachable(spinner, { cloud: isCloudInstall(), perceptionUrl: percUrl })
  }

  spinner.stop()

  if (decisions.length === 0) {
    if (opts.history) {
      console.log(chalk.dim(`  No decisions stored yet for ${chalk.bold(info.name)}.`))
      console.log(chalk.dim('  Run an agent session (Claude Code, Cursor, Codex, …) to start capturing memory.\n'))
    } else if (opts.quarantined) {
      console.log(chalk.green(`  ✓ Nothing is held by trust screening for ${chalk.bold(info.name)}.\n`))
    } else {
      console.log(chalk.green(`  ✓ All caught up — no decisions need review for ${chalk.bold(info.name)}.`))
      console.log(chalk.dim('  Run an agent session to capture more, or use --history to see all decisions.\n'))
    }
    return
  }

  if (opts.approveAll) {
    // Quarantined rows are excluded from bulk approval on purpose: releasing
    // one from trust quarantine must be an individual, eyes-on decision.
    const quarantinedCount = decisions.filter(d => d.quarantined_at).length
    if (quarantinedCount > 0) {
      console.log(chalk.yellow(
        `  🛡 ${quarantinedCount} quarantined decision${quarantinedCount === 1 ? '' : 's'} skipped — review individually to release.`,
      ))
    }
    const reviewable = decisions.filter(d => !d.invalidated_at && !d.reviewed_at && !d.quarantined_at)
    if (reviewable.length === 0) {
      console.log(chalk.green(`  ✓ No reviewable decisions to approve for ${chalk.bold(info.name)}.\n`))
      return
    }

    const { confirmApproveAll } = await prompts({
      type: 'confirm',
      name: 'confirmApproveAll',
      message: `Approve ${reviewable.length} decision${reviewable.length === 1 ? '' : 's'} in bulk?`,
      initial: false,
    })

    if (!confirmApproveAll) {
      console.log(chalk.dim('  Cancelled.\n'))
      return
    }

    await approveManyDecisionsInline(reviewable, percUrl, percKey)
    console.log(chalk.green('  ✓ Bulk approval complete\n'))
    return
  }

  // ── Display header ─────────────────────────────────────────
  console.log(chalk.bold(`  Memory review — ${info.name}`))
  console.log(chalk.dim(`  ${decisions.length} decision${decisions.length === 1 ? '' : 's'} · Project ID: ${info.id}`))
  if (opts.history) {
    console.log(chalk.dim('  Showing full history including approved and superseded decisions\n'))
  } else {
    console.log(chalk.dim('  Showing decisions that still need review · use --history to see full lifecycle\n'))
  }

  // ── Display each decision ──────────────────────────────────
  for (const [i, d] of decisions.entries()) {
    const index = chalk.dim(`[${i + 1}/${decisions.length}]`)
    const date  = new Date(d.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
    const conf  = d.confidence >= 0.9 ? chalk.green('high')
                : d.confidence >= 0.6 ? chalk.yellow('medium')
                : chalk.red('low')

    // Lifecycle state
    const isSuperseded   = !!d.invalidated_at
    const isApproved     = !isSuperseded && !!d.reviewed_at
    const isQuarantined  = !!d.quarantined_at
    const reviewedDate = isApproved && d.reviewed_at
      ? new Date(d.reviewed_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
      : null

    const statusLabel  = isQuarantined
      ? chalk.red('  🛡 QUARANTINED (trust) — excluded from injection until accepted')
      : isSuperseded
      ? chalk.dim('  ↩ SUPERSEDED')
      : isApproved
      ? chalk.green(`  ✓ APPROVED — ${reviewedDate}`)
      : d.conflict_flag
      ? chalk.yellow('  ⚠ CONFLICT — needs resolution')
      : null

    if (statusLabel) console.log(statusLabel)
    if (isQuarantined && d.trust_flags?.length) {
      const score = d.trust_score != null ? ` (trust ${Number(d.trust_score).toFixed(2)})` : ''
      console.log(chalk.red(`     flags:    `) + chalk.dim(
        d.trust_flags.map(f => `${f.type}: ${f.evidence}`).join(' · '),
      ) + chalk.dim(score))
    }

    // Decision text — dim if superseded
    const decisionText = isSuperseded
      ? chalk.dim(`  ${index} ${d.decision}`)
      : `  ${index} ${chalk.bold(d.decision)}`
    console.log(decisionText)

    if (d.rationale) {
      console.log(chalk.dim(`     because: `) + (isSuperseded ? chalk.dim(d.rationale) : d.rationale))
    }

    if (d.rejected.length > 0) {
      const vetoes = d.rejected.map(r => `${chalk.dim(r.option)} ${chalk.dim(`(${r.reason})`)}`).join(', ')
      console.log(chalk.dim(`     rejected: `) + vetoes)
    }

    if (d.files_affected.length > 0) {
      console.log(chalk.dim(`     files:    `) + d.files_affected.slice(0, 3).join(', ') + (d.files_affected.length > 3 ? ` +${d.files_affected.length - 3} more` : ''))
    }

    // Provenance — who decided, and which session/turn it was captured from
    if (d.session_id && (d.source_turn_sequence != null || d.source_excerpt || d.author_email)) {
      const turn    = d.source_turn_sequence != null && d.source !== 'manual' ? ` · turn ${d.source_turn_sequence}` : ''
      const excerpt = d.source_excerpt ? ` · "${truncateExcerpt(d.source_excerpt)}"` : ''
      const by      = d.author_email ? ` · by ${d.author_email}` : ''
      const origin  = d.source === 'manual' ? 'written by hand' : `session ${d.session_id.slice(0, 8)}${turn}`
      console.log(chalk.dim(`     from:     ${origin} · ${date}${by}${excerpt}`))
    }

    // Quality stats — historical relevance + injection/usage counters
    if (typeof d.historical_relevance === 'number' || typeof d.injected_count === 'number') {
      const injected = d.injected_count ?? 0
      const used     = d.used_count ?? 0
      const parts = [
        ...(typeof d.historical_relevance === 'number' ? [`relevance ${d.historical_relevance.toFixed(2)}`] : []),
        `injected ${injected}× · used ${used}×`,
      ]
      const rarelyUsed = injected >= RARELY_USED_MIN_INJECTED && used / injected < RARELY_USED_MAX_RATIO
      console.log(chalk.dim(`     stats:    ${parts.join(' · ')}`) + (rarelyUsed ? chalk.yellow('  ⚠ rarely used') : ''))
    }

    // Lifecycle info
    if (d.supersedes_id) {
      console.log(chalk.dim(`     ↩ replaces: `) + chalk.dim(`earlier decision (${d.supersedes_id.slice(0, 8)}...)`))
    }
    if (isSuperseded && d.invalidated_at) {
      const supersededDate = new Date(d.invalidated_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
      console.log(chalk.dim(`     ↪ superseded: ${supersededDate}`))
    }

    console.log(chalk.dim(`     ${date} · confidence: `) + conf + chalk.dim(` · scope: ${d.scope}`))

    // Superseded rows are read-only in the UI (history only).
    if (isSuperseded) {
      console.log()
      continue
    }

    // ── Per-decision inline action ─────────────────────────
    // Default review (unreviewed only from API): Accept / Edit / Reject …
    // `--history`: already-approved rows stay visible with a ✓ badge; keep
    // Edit / Reject / Skip so users can change their mind without repeating Accept.
    const { action } = await prompts({
      type:    'select',
      name:    'action',
      message: isApproved ? 'Action (already approved — edit or reject if needed):' : 'Action:',
      choices: [
        ...(!isApproved
          ? [
              {
                title: isQuarantined
                  ? '✔  Accept — release from quarantine'
                  : '✔  Accept — looks correct',
                value: 'accept',
              },
            ]
          : [
              { title: '✓  Already approved (no change)', value: 'noop_approved' },
            ]),
        { title: '✏️  Edit — fix decision text',  value: 'edit'    },
        { title: '❌ Reject — delete this',       value: 'reject'  },
        ...(d.conflict_flag
          ? [{ title: '⚠️  Resolve conflict',     value: 'resolve' }]
          : []
        ),
        { title: '⏭  Skip remaining',            value: 'skip_all'},
      ],
    })

    console.log()

    if (!action || action === 'skip_all') break

    if (action === 'noop_approved') {
      console.log()
      continue
    }

    if (action === 'edit') {
      await editDecisionInline(d, percUrl, percKey, info.id)
    }

    if (action === 'reject') {
      await rejectDecisionInline(d, percUrl, percKey)
    }

    if (action === 'resolve') {
      await resolveConflictInline(d, percUrl, percKey, info.id)
    }

    if (action === 'accept') {
      await approveDecisionInline(d, percUrl, percKey)
    }
  }

  console.log(chalk.green('  ✓ Review complete\n'))
}

// ── Inline: edit a single decision ────────────────────────────

function normalizedRationale(value: string | null | undefined): string | null {
  if (value == null) return null
  const t = value.trim()
  return t === '' ? null : t
}

async function editDecisionInline(
  d: StoredDecision,
  percUrl: string,
  percKey: string,
  projectId: string,
): Promise<void> {
  const { newDecision } = await prompts({
    type:    'text',
    name:    'newDecision',
    message: 'Corrected decision:',
    initial:  d.decision,
  })

  if (newDecision == null) {
    console.log(chalk.dim('  Cancelled.'))
    return
  }

  const trimmedDecision = newDecision.trim()
  if (trimmedDecision === '') {
    console.log(chalk.dim('  Cancelled.'))
    return
  }

  const priorRationale = normalizedRationale(d.rationale)

  const { newRationale } = await prompts({
    type:    'text',
    name:    'newRationale',
    message: 'Corrected rationale (blank removes; unchanged text keeps current):',
    initial:  d.rationale ?? '',
  })

  // Cancelled rationale step — keep prior rationale; decision text may still have changed.
  let correctedRationale: string | null
  if (newRationale == null) {
    correctedRationale = priorRationale
  } else if (newRationale.trim() === '') {
    correctedRationale = null
  } else {
    correctedRationale = newRationale.trim()
  }

  const decisionChanged = trimmedDecision !== d.decision.trim()
  const rationaleChanged = correctedRationale !== priorRationale

  if (!decisionChanged && !rationaleChanged) {
    console.log(chalk.dim('  No change made.'))
    return
  }

  const spinner = createSpinner('Saving correction...').start()
  try {
    const res = await fetch(`${percUrl}/corrections`, {
      method: 'POST',
      headers: {
        'Content-Type':  'application/json',
        ...(percKey ? { 'Authorization': `Bearer ${percKey}` } : {}),
        'X-Project-Id':  projectId,
        'X-Session-Id':  d.session_id,
      },
      body: JSON.stringify({
        decision_id:          d.id,
        corrected_decision:   trimmedDecision,
        corrected_rationale:  correctedRationale,
        invalidate:           true,
        source:               'user_correction',
      }),
    })
    res.ok
      ? spinner.succeed(chalk.green('✔ Decision updated'))
      : spinner.fail('Could not save correction')
  } catch {
    spinner.fail('Could not reach Perception API')
  }
}

// ── Inline: approve (mark as reviewed) a single decision ──────

async function approveDecisionInline(
  d: StoredDecision,
  percUrl: string,
  percKey: string,
): Promise<void> {
  const spinner = createSpinner('Recording approval...').start()
  try {
    const res = await fetch(`${percUrl}/corrections`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(percKey ? { 'Authorization': `Bearer ${percKey}` } : {}),
      },
      body: JSON.stringify({
        decision_id: d.id,
        approve:     true,
        source:      'user_correction',
      }),
    })
    res.ok
      ? spinner.succeed(chalk.green('✔ Approved — won\'t show in default review until edited'))
      : spinner.fail(chalk.yellow(`Could not record approval (${res.status}) — decision will reappear.`))
  } catch {
    spinner.fail(chalk.yellow('Could not reach Perception API — approval not recorded; decision will reappear.'))
  }
}

async function approveManyDecisionsInline(
  decisions: StoredDecision[],
  percUrl: string,
  percKey: string,
): Promise<void> {
  const spinner = createSpinner(`Recording approvals for ${decisions.length} decision${decisions.length === 1 ? '' : 's'}...`).start()
  let approvedCount = 0

  for (const d of decisions) {
    try {
      const res = await fetch(`${percUrl}/corrections`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(percKey ? { 'Authorization': `Bearer ${percKey}` } : {}),
        },
        body: JSON.stringify({
          decision_id: d.id,
          approve:     true,
          source:      'user_correction',
        }),
      })
      if (res.ok) approvedCount++
    } catch {
      // Continue best-effort and report final count.
    }
  }

  if (approvedCount === decisions.length) {
    spinner.succeed(chalk.green(`✔ Approved ${approvedCount} decision${approvedCount === 1 ? '' : 's'}`))
    return
  }

  if (approvedCount === 0) {
    spinner.fail(chalk.yellow('Could not record approvals — no decisions were approved'))
    return
  }

  spinner.warn(
    chalk.yellow(
      `Partially approved ${approvedCount}/${decisions.length}. Re-run review to approve remaining decisions.`,
    ),
  )
}

// ── Inline: reject (invalidate) a single decision ─────────────

async function rejectDecisionInline(
  d: StoredDecision,
  percUrl: string,
  percKey: string,
): Promise<void> {
  const { confirm } = await prompts({
    type:    'confirm',
    name:    'confirm',
    message: chalk.yellow(`Reject "${d.decision.slice(0, 60)}"? It won't be injected in future sessions.`),
    initial:  false,
  })

  if (!confirm) {
    console.log(chalk.dim('  Skipped.'))
    return
  }

  const spinner = createSpinner('Rejecting...').start()
  try {
    const res = await fetch(`${percUrl}/corrections`, {
      method: 'POST',
      headers: {
        'Content-Type':  'application/json',
        ...(percKey ? { 'Authorization': `Bearer ${percKey}` } : {}),
      },
      body: JSON.stringify({
        decision_id: d.id,
        invalidate:  true,
        source:      'user_correction',
      }),
    })
    res.ok
      ? spinner.succeed(chalk.green('❌ Decision rejected — won\'t appear in future sessions'))
      : spinner.fail('Could not reject decision')
  } catch {
    spinner.fail('Could not reach Perception API')
  }
}

// ── Inline: resolve a conflict ─────────────────────────────────

async function resolveConflictInline(
  d: StoredDecision,
  percUrl: string,
  percKey: string,
  projectId: string,
): Promise<void> {
  const { resolution } = await prompts({
    type:    'select',
    name:    'resolution',
    message: 'Resolve conflict:',
    choices: [
      { title: '✔  Keep this — it\'s correct',          value: 'keep'       },
      { title: '❌ Reject this — older decision stands', value: 'invalidate' },
    ],
  })

  if (!resolution) return

  const spinner = createSpinner('Resolving...').start()
  try {
    const res = await fetch(`${percUrl}/corrections`, {
      method: 'POST',
      headers: {
        'Content-Type':  'application/json',
        ...(percKey ? { 'Authorization': `Bearer ${percKey}` } : {}),
        'X-Project-Id':  projectId,
        'X-Session-Id':  d.session_id,
      },
      body: JSON.stringify({
        decision_id:              d.id,
        invalidate:             resolution === 'invalidate',
        resolved_conflict_keep: resolution === 'keep',
        ...(resolution === 'keep' && d.conflict_counterpart_id
          ? { counterpart_id: d.conflict_counterpart_id }
          : {}),
        source:                   'user_correction',
      }),
    })
    if (res.ok) {
      resolution === 'keep'
        ? spinner.succeed(chalk.green('✔ Conflict resolved — decision kept'))
        : spinner.succeed(chalk.green('❌ Conflict resolved — decision rejected'))
    } else {
      spinner.fail('Could not resolve conflict')
    }
  } catch {
    spinner.fail('Could not reach Perception API')
  }
}



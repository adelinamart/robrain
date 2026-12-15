// packages/sensing-mcp/src/server.ts
// ─────────────────────────────────────────────────────────────
// Sensing MCP server — tool definitions.
// index.ts imports this dynamically AFTER loadEnv(), so config
// reads the final environment. Exported as a factory so tests
// can call the real tools over an in-memory transport.
// ─────────────────────────────────────────────────────────────

import { randomBytes } from 'node:crypto'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { SessionTurn } from '@robrain/shared'
import { redactSecrets, totalRedactions } from '@robrain/shared'
import { streamBuffer } from './buffer.js'
import {
  classifyDecision,
  classifyTopicShift,
  getLastClassifierFailure,
  clearSessionEmbeddings,
} from './classifiers/index.js'
import {
  routeDecisionSignal,
  routeReplyScore,
  routeFlushTurns,
} from './router.js'
import { config, isThinMode } from './config.js'
import { getCaptureSettings } from './capture-settings.js'
import { MAX_PENDING_CONFLICT_NOTICES, rememberConflictNotice } from './pending-notices.js'
import { SessionRegistry } from './session-registry.js'

// ── Active session registry (survives restarts via file mirror) ──

export const sessionRegistry = new SessionRegistry(config.sessionRegistryPath)

/** Last Perception POST /signals failure for diagnostics (sensing_get_status). */
let lastDecisionShipFailure: string | null = null

/**
 * Self-hosted conflict heads-ups waiting for the session's next
 * sensing_record_turn (or sensing_end_session). The save runs in the
 * background so record_turn never waits on model calls; the heads-up
 * arrives one turn late. In memory only — lost on restart, while the
 * flag itself stays in Perception for `robrain review`.
 */
const pendingConflictNotices = new Map<string, string[]>()

function holdConflictNotice(sessionId: string, notice: string): void {
  // A save that finishes after end_session has nowhere to deliver.
  if (!sessionRegistry.get(sessionId)) return
  rememberConflictNotice(pendingConflictNotices, sessionId, notice, MAX_PENDING_CONFLICT_NOTICES)
}

function takeConflictNotice(sessionId: string): string | null {
  const held = pendingConflictNotices.get(sessionId)
  pendingConflictNotices.delete(sessionId)
  return held?.length ? held.join(' ') : null
}

function generateSessionId(): string {
  return `${new Date().toISOString()}-${randomBytes(2).toString('hex')}`
}

function resolveSessionId(raw: string | null | undefined): string {
  if (raw == null) return generateSessionId()
  const t = raw.trim()
  return t.length > 0 ? t : generateSessionId()
}

// ── MCP Server setup ───────────────────────────────────────

export function buildServer(): McpServer {
  const server = new McpServer({
    name:    'sensing-mcp',
    version: '2.8.6',
  })

  // ─────────────────────────────────────────────────────────────
  // TOOL 1 — sensing_start_session
  // Called once when a new Claude Code session opens.
  // Warms the embedding model and fetches the always-on summary.
  // ─────────────────────────────────────────────────────────────

  server.tool(
    'sensing_start_session',
    'Signal the start of a new Claude Code session. Call this once at the beginning of every session. Returns the always-on project summary to inject into your context. session_id may be omitted or empty — the server generates a unique id and returns it (use that id for sensing_record_turn and sensing_end_session).',
    {
      project_id:  z.string().describe('Repository name or path hash identifying the project'),
      session_id:  z.string().nullish().describe(
        'Unique id for this session. Omit, use null, or "" to let the server generate one (recommended). Otherwise supply a fresh id per chat (e.g. ISO timestamp + 4 hex chars).',
      ),
      // working_dir was removed 2026-07-23: it was only ever logged locally and
      // never forwarded, but instructing agents to send an absolute local path
      // trips editor security policies (Codex flags it as data egress). Old
      // instruction blocks that still pass it are tolerated — zod strips
      // unknown keys.
    },
    {
      // openWorldHint is false on every tool here: the server talks only to
      // the one Perception endpoint it was configured with, never beyond it.
      readOnlyHint:    false,
      destructiveHint: false,
      idempotentHint:  false,
      openWorldHint:   false,
    },
    async ({ project_id, session_id }) => {
      const sessionId = resolveSessionId(session_id)

      sessionRegistry.register(sessionId, project_id)

      // TODO: fetch always_on_summary from projects table via Perception API
      // For now, return placeholder until Perception is wired
      const summaryResult = await fetchAlwaysOnSummary(project_id)
      // Warm the capture settings so the first turn's classifier does not
      // wait on Perception. Not awaited: the reply must not depend on it.
      if (!isThinMode()) void getCaptureSettings(project_id)

      console.error(`[Sensing] Session started: ${sessionId} (${project_id})`)

      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            status: summaryResult.registrationError ? 'project_not_registered' : 'ready',
            session_id: sessionId,
            project_id,
            always_on_summary: summaryResult.text,
            ...(summaryResult.registrationError
              ? { perception_error: summaryResult.registrationError }
              : {}),
          }),
        }],
      }
    }
  )

  // ─────────────────────────────────────────────────────────────
  // TOOL 2 — sensing_record_turn
  // Called after every user + Claude exchange.
  // Returns immediately (buffer write is synchronous).
  // topic_shift is the only result computed inline. A self-hosted
  // conflict heads-up from an earlier turn's save rides along.
  // ─────────────────────────────────────────────────────────────

  const recordTurnDescription =
    'Record a completed conversation turn (user message + Claude reply). Call this after every exchange. Survives server restarts — keep using the same session_id even if the server reconnected mid-conversation. Returns whether a topic shift was detected — if true, call your context injection tool.' +
    (isThinMode()
      ? ''
      : ' A new durable rule from the user is still recorded when it conflicts with an older one. If conflict_notice is set, tell the user that sentence; it can refer to a rule from an earlier turn. Both decisions were saved. It is a heads-up, not a stop.')

  server.tool(
    'sensing_record_turn',
    recordTurnDescription,
    {
      session_id:       z.string().describe('Session identifier from sensing_start_session'),
      sequence:         z.number().int().describe('Turn number within the session, starting at 1'),
      user_message:     z.string().describe('The full user message text'),
      claude_reply:     z.string().describe('The full Claude reply text'),
      files_touched:    z.array(z.string()).default([]).describe('Files read or modified during this turn'),
      injected_memory_ids: z.array(z.string()).default([]).describe('IDs of memories Control injected before this turn, for feedback scoring'),
    },
    {
      readOnlyHint:    false,
      destructiveHint: false,
      idempotentHint:  false,
      openWorldHint:   false,
    },
    async ({ session_id, sequence, user_message, claude_reply, files_touched, injected_memory_ids }) => {
      if (session_id.trim().length === 0) {
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ error: 'session_id is empty. Call sensing_start_session first.' }),
          }],
        }
      }

      let session = sessionRegistry.get(session_id)
      if (!session) {
        // Server restarted mid-conversation (editor reconnect, crash, upgrade).
        // Resume from the file mirror — or adopt an unknown id outright — so the
        // client keeps its session_id instead of splitting one conversation
        // across multiple session rows. Perception upserts the sessions row on
        // signal ingest, so downstream needs no re-registration.
        const resumed = sessionRegistry.resume(session_id)
        if (resumed) {
          session = resumed
          console.error(`[Sensing] Session resumed after restart: ${session_id} (${session.project_id})`)
        } else {
          session = sessionRegistry.adopt(session_id)
          console.error(`[Sensing] Unknown session adopted: ${session_id} (${session.project_id})`)
        }
      }

      const redactedUser  = redactSecrets(user_message)
      const redactedReply = redactSecrets(claude_reply)
      const secretsRedacted =
        totalRedactions(redactedUser.redactions) + totalRedactions(redactedReply.redactions)
      if (secretsRedacted > 0) {
        console.error(`[Sensing] Redacted ${secretsRedacted} secret(s) from turn ${sequence} before buffering`)
      }

      const turn: SessionTurn = {
        session_id,
        sequence,
        user_message: redactedUser.text,
        claude_reply: redactedReply.text,
        files_touched,
        timestamp: new Date().toISOString(),
      }

      // ── Layer A: buffer immediately (synchronous) ──────────
      streamBuffer.push(turn)
      session.turn_count++

      // ── Topic shift: embedding delta (inline, capped so MCP does not hang on retries) ──
      let topicShift = false
      let taskDescription: string | null = null

      try {
        const topicShiftAbort = AbortSignal.timeout(config.topicShiftInlineTimeoutMs)
        const shiftSignal = await withTimeout(
          classifyTopicShift(turn, topicShiftAbort),
          config.topicShiftInlineTimeoutMs,
          null,
        )
        if (shiftSignal) {
          topicShift      = true
          taskDescription = shiftSignal.task_description
        }
      } catch (err) {
        // Embedding failure degrades gracefully — no shift detected
        console.error('[Sensing] Topic shift classifier error:', err)
      }

      // ── Layer B: decision classifier + Perception (background — do not block MCP) ──
      // Thin mode (cloud): no local classifier — ship the raw turn immediately
      // with needs_classification=true (same signal shape as flush-on-close);
      // server-side calibrated re-extraction classifies it. Failed ships stay
      // unclassified so the end_session flush retries them.
      // Self-hosted: a conflict heads-up from this save is held for the next call.
      const projectId = session.project_id
      const conflictNotice = takeConflictNotice(session_id)
      setImmediate(() => {
        void (isThinMode()
          ? shipThinModeTurn(turn, projectId, session_id, sequence)
          : shipRecordedTurn(turn, projectId, session_id, sequence))
      })

      // Reply scorer — non-blocking
      if (injected_memory_ids.length > 0) {
        setImmediate(async () => {
          try {
            await routeReplyScore({
              session_id:          turn.session_id,
              sequence:            turn.sequence,
              injected_memory_ids: injected_memory_ids,
              term_match_score:    0,
              final_score:         0,
              // Already redacted above — Perception judges usage against this
              // directly instead of a session_turns row that never exists.
              claude_reply:        turn.claude_reply,
            })
          } catch (err) {
            console.error('[Sensing] Reply scorer error:', err)
          }
        })
      }

      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            buffered:         true,
            topic_shift:      topicShift,
            task_description: taskDescription,
            secrets_redacted: secretsRedacted,
            sequence,
            ...(conflictNotice ? { conflict_notice: conflictNotice } : {}),
          }),
        }],
      }
    }
  )

  // ─────────────────────────────────────────────────────────────
  // TOOL 3 — sensing_end_session
  // Called when the session closes.
  // Triggers flush-on-close: ships unclassified turns to Perception.
  // ─────────────────────────────────────────────────────────────

  server.tool(
    'sensing_end_session',
    'Signal the end of a Claude Code session. Triggers the flush-on-close hook to ship any unclassified buffered turns to Perception before the session closes.',
    {
      session_id: z.string().describe('Session identifier from sensing_start_session'),
      summary:    z.string().optional().describe('Optional brief summary of what was accomplished this session'),
    },
    {
      readOnlyHint:    false,
      destructiveHint: false,
      // Repeating the call with the same id is a no-op ("Session not found").
      idempotentHint:  true,
      openWorldHint:   false,
    },
    async ({ session_id, summary }) => {
      // Resume from the file mirror too, so a session that outlived a server
      // restart still flushes and gets removed from the mirror.
      const session = sessionRegistry.get(session_id) ?? sessionRegistry.resume(session_id)
      if (!session) {
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ error: 'Session not found.' }),
          }],
        }
      }

      // ── Flush-on-close: return immediately; ship turns in the background ──
      const unclassified = streamBuffer.flush(session_id)
      const flushed = unclassified.length
      const projectId = session.project_id

      void routeFlushTurns(unclassified, projectId)
        .then(errors => {
          if (errors.length) {
            console.error('[Sensing] Flush-on-close errors:', errors.join('; '))
          }
        })
        .catch(err => console.error('[Sensing] Flush-on-close failed:', err))

      sessionRegistry.remove(session_id)
      clearSessionEmbeddings(session_id)
      const conflictNotice = takeConflictNotice(session_id)

      console.error(`[Sensing] Session ended: ${session_id} — flushing ${flushed} turn(s) in background`)

      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            session_id,
            flushed,
            pending: flushed,
            summary: summary ?? null,
            ...(conflictNotice ? { conflict_notice: conflictNotice } : {}),
          }),
        }],
      }
    }
  )

  // ─────────────────────────────────────────────────────────────
  // TOOL 4 — sensing_get_status
  // Debug / health check. Shows buffer state for a session.
  // ─────────────────────────────────────────────────────────────

  server.tool(
    'sensing_get_status',
    'Get the current status of the Sensing buffer for a session. Useful for debugging.',
    {
      session_id: z.string().describe('Session identifier'),
    },
    {
      readOnlyHint:    true,
      destructiveHint: false,
      idempotentHint:  true,
      openWorldHint:   false,
    },
    async ({ session_id }) => {
      const session = sessionRegistry.get(session_id)
      const bufferStats = streamBuffer.stats(session_id)

      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            // Only surfaced in thin mode so full-mode status output stays byte-identical.
            ...(isThinMode() ? { mode: 'cloud-thin' } : {}),
            session_found:    !!session,
            project_id:       session?.project_id,
            started_at:       session?.started_at,
            turn_count:       session?.turn_count ?? 0,
            buffer_size:      bufferStats.total,
            unclassified:     bufferStats.unclassified,
            last_decision_ship_failure: lastDecisionShipFailure,
            last_classifier_failure: getLastClassifierFailure(),
            perception_url:   config.perceptionApiUrl,
            embedding_provider: config.embedding.provider,
            topic_shift_embeddings_disabled: config.topicShiftDisableEmbedding,
          }),
        }],
      }
    }
  )

  return server
}

// ─────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────

async function shipThinModeTurn(
  turn: SessionTurn,
  projectId: string,
  sessionId: string,
  sequence: number,
): Promise<void> {
  try {
    const errors = await routeFlushTurns([turn], projectId)
    if (errors.length === 0) {
      lastDecisionShipFailure = null
      streamBuffer.markClassified(sessionId, sequence)
    } else {
      lastDecisionShipFailure = `${sessionId} seq ${sequence}: ${errors.join('; ')}`
    }
  } catch (err) {
    console.error('[Sensing] Decision classifier error:', err)
  }
}

async function shipRecordedTurn(
  turn: SessionTurn,
  projectId: string,
  sessionId: string,
  sequence: number,
): Promise<void> {
  try {
    const decisionSignal = await classifyDecision(turn, projectId)
    if (!decisionSignal) return
    const outcome = await routeDecisionSignal(decisionSignal, projectId)
    if (outcome.persisted) {
      lastDecisionShipFailure = null
      streamBuffer.markClassified(sessionId, sequence)
      if (outcome.conflictNotice) holdConflictNotice(sessionId, outcome.conflictNotice)
      return
    }
    lastDecisionShipFailure =
      outcome.userFacing ??
      `${sessionId} seq ${sequence}: Perception did not persist signal (see Sensing stderr / Perception logs)`
  } catch (err) {
    console.error('[Sensing] Decision classifier error:', err)
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  // Promise.race abandons the loser — attach .catch so a late reject cannot crash the process.
  promise.catch(err => {
    console.error('[Sensing] Suppressed late rejection after timeout:', err)
  })
  return Promise.race([
    promise,
    new Promise<T>(resolve => setTimeout(() => resolve(fallback), ms)),
  ])
}

async function fetchAlwaysOnSummary(projectId: string): Promise<{
  text: string
  registrationError?: string
}> {
  if (!config.perceptionApiUrl) {
    return {
      text: `Project: ${projectId}. No summary yet — will be populated after first session completes.`,
    }
  }
  try {
    const res = await fetch(
      `${config.perceptionApiUrl}/projects/${projectId}/summary`,
      {
        headers: { Authorization: `Bearer ${config.perceptionApiKey}` },
        signal: AbortSignal.timeout(config.fetchTimeoutMs),
      },
    )
    const raw = await res.text()
    if (!res.ok) {
      let msg = `Could not load summary for project_id ${projectId} (HTTP ${res.status}).`
      try {
        const j = JSON.parse(raw) as { message?: string; hint?: string }
        if (j.message || j.hint) msg = [j.message, j.hint].filter(Boolean).join(' ')
      } catch { /* use generic */ }
      console.error('[Sensing] always-on summary fetch failed:', res.status, raw.slice(0, 500))
      return {
        text:              `Project: ${projectId}`,
        registrationError: msg,
      }
    }
    const data = JSON.parse(raw) as { always_on_summary?: string }
    return { text: data.always_on_summary ?? `Project: ${projectId}` }
  } catch (err) {
    console.error('[Sensing] always-on summary fetch error:', err)
    return { text: `Project: ${projectId}` }
  }
}

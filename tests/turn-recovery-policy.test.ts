import { describe, expect, it } from 'vitest'
import type { ChatMessage, RunStep, TurnRecoveryRecord } from '@shared/types'
import {
  AUTOMATIC_RECOVERY_DELAYS_MS,
  automaticRecoveryDecision,
  buildTurnRecoveryPreview,
  captureTurnRecoveryProgress,
  createTurnRecoveryRecord,
  markTurnRecoveryDisconnected,
  matchRecoveryRun,
  recoveryFingerprint,
  recoveryIdentityMatches,
  recoveryStateFromRemoteStatus,
  sanitizeTurnRecoveryDiagnostic,
  updateTurnRecovery,
} from '../src/shared/turn-recovery-policy'

const now = '2027-01-02T00:00:00.000Z'

function step(id: string, kind: RunStep['kind'], status: RunStep['status']): RunStep {
  return { id, kind, status, title: `${kind}:${id}`, startedAt: now, ...(status !== 'running' ? { completedAt: now } : {}) }
}

function message(steps: RunStep[] = []): ChatMessage {
  return { id: 'assistant', role: 'assistant', text: 'partial', createdAt: now, status: 'streaming', tools: [], steps }
}

function record(runId = 'run-original'): TurnRecoveryRecord {
  const saved = createTurnRecoveryRecord({
    actionId: 'action-original', conversationId: 'conversation', messageId: 'assistant', userMessageId: 'user',
    workspaceId: 'workspace', owner: 'account', generation: 'generation', threadId: 'thread', model: 'model',
    permissionMode: 'auto', now,
  })
  saved.runId = runId || undefined
  return saved
}

describe('ordinary turn recovery records', () => {
  it('persists identity, stable IDs and budget without prompt or tool arguments', () => {
    const saved = record()
    saved.turnId = 'turn-original'
    updateTurnRecovery(saved, { phase: 'run_bound', state: 'running' }, now)
    markTurnRecoveryDisconnected(saved, message([step('read', 'read', 'completed'), step('upload', 'command', 'running')]),
      new Error('network connection reset'), now)
    const restored = JSON.parse(JSON.stringify(saved)) as TurnRecoveryRecord

    expect(restored).toMatchObject({
      actionId: 'action-original', workspaceId: 'workspace', owner: 'account', generation: 'generation',
      threadId: 'thread', turnId: 'turn-original', runId: 'run-original', state: 'unknown', terminalConfirmed: false,
      lastConfirmed: { id: 'read' }, unconfirmedOperations: [{ id: 'upload' }], automatic: { attempts: 0 },
    })
    expect(JSON.stringify(restored)).not.toContain('partial')
    expect(restored).not.toHaveProperty('prompt')
    expect(restored).not.toHaveProperty('toolArguments')
  })

  it('captures confirmed progress separately from unconfirmed operations', () => {
    const saved = record()
    captureTurnRecoveryProgress(saved, message([
      step('think', 'thinking', 'completed'), step('report', 'edit', 'completed'), step('upload', 'tool', 'running'),
    ]), now)
    expect(saved.lastConfirmed).toMatchObject({ id: 'report', at: now })
    expect(saved.unconfirmedOperations).toEqual([{ id: 'upload', label: 'tool:upload', at: now }])
  })

  it('keeps disconnection and timeout distinct from remote failure or a confirmed stop', () => {
    const disconnected = record()
    markTurnRecoveryDisconnected(disconnected, message(), new Error('turn/start timed out.'), now)
    expect(disconnected).toMatchObject({ state: 'unknown', cause: 'timeout', terminalConfirmed: false })
    expect(recoveryStateFromRemoteStatus('failed')).toEqual({ state: 'failed', terminalConfirmed: true })
    expect(recoveryStateFromRemoteStatus('stopped')).toEqual({ state: 'stopped', terminalConfirmed: true })
    expect(recoveryStateFromRemoteStatus('mystery')).toEqual({ state: 'unknown', terminalConfirmed: false })
  })
})

describe('stable session show matching', () => {
  it.each([
    { runId: '', runs: [{ runId: 'run-original', status: 'completed' }], kind: 'missing_id' },
    { runId: 'run-original', runs: [], kind: 'not_found' },
    { runId: 'run-original', runs: [{ runId: 'run-original', status: 'running' }, { runId: 'run-original', status: 'completed' }], kind: 'ambiguous' },
  ])('keeps $kind unresolved instead of guessing', ({ runId, runs, kind }) => {
    expect(matchRecoveryRun(record(runId), runs)).toMatchObject({ kind, state: 'unknown', terminalConfirmed: false })
  })

  it('matches only the exact persisted run ID, never the newest nearby run', () => {
    expect(matchRecoveryRun(record(), [
      { runId: 'run-newer', status: 'completed' }, { runId: 'run-original', status: 'running' },
    ])).toEqual({ kind: 'matched', run: { runId: 'run-original', status: 'running' }, state: 'running', terminalConfirmed: false })
  })

  it('rejects account, generation, workspace or thread changes', () => {
    const identity = { workspaceId: 'workspace', owner: 'account', generation: 'generation', threadId: 'thread' }
    expect(recoveryIdentityMatches(record(), identity)).toBe(true)
    for (const patch of [{ owner: 'other' }, { generation: 'other' }, { workspaceId: 'other' }, { threadId: 'other' }]) {
      expect(recoveryIdentityMatches(record(), { ...identity, ...patch })).toBe(false)
    }
  })
})

describe('automatic read-only observation budget', () => {
  it('uses bounded delays and does not reset the deadline after restart', () => {
    const saved = record()
    markTurnRecoveryDisconnected(saved, message(), new Error('offline'), now)
    const base = { enabled: true, online: true, identityValid: true }
    for (let attempt = 0; attempt < AUTOMATIC_RECOVERY_DELAYS_MS.length; attempt += 1) {
      const at = new Date(Date.parse(now) + attempt * 1_000).toISOString()
      const decision = automaticRecoveryDecision(saved, { ...base, now: at })
      expect(decision).toEqual({
        eligible: true,
        nextCheckAt: new Date(Math.min(
          Date.parse(at) + AUTOMATIC_RECOVERY_DELAYS_MS[attempt], Date.parse(saved.automatic!.deadlineAt),
        )).toISOString(),
      })
      saved.automatic!.attempts += 1
    }
    expect(automaticRecoveryDecision(saved, { ...base, now })).toEqual({ eligible: false, reason: 'exhausted' })
  })

  it('does not spin offline, cross identities, track stopped tasks or query without a stable ID', () => {
    const saved = record()
    markTurnRecoveryDisconnected(saved, message(), new Error('offline'), now)
    const base = { now, enabled: true, online: true, identityValid: true }
    expect(automaticRecoveryDecision(saved, { ...base, online: false })).toEqual({ eligible: false, reason: 'offline' })
    expect(automaticRecoveryDecision(saved, { ...base, identityValid: false })).toEqual({ eligible: false, reason: 'identity' })
    expect(automaticRecoveryDecision(saved, { ...base, enabled: false })).toEqual({ eligible: false, reason: 'disabled' })
    saved.trackingStopped = true
    expect(automaticRecoveryDecision(saved, base)).toEqual({ eligible: false, reason: 'stopped' })
    saved.trackingStopped = false
    saved.runId = undefined
    expect(automaticRecoveryDecision(saved, base)).toEqual({ eligible: false, reason: 'missing_id' })
  })
})

describe('safe continuation preview', () => {
  it('blocks an unknown write and a merely disconnected task', () => {
    const saved = record()
    updateTurnRecovery(saved, { state: 'stopped', terminalConfirmed: true, phase: 'settled' }, now)
    const unknownWrite = buildTurnRecoveryPreview(saved, message([step('upload', 'command', 'running')]))
    expect(unknownWrite.canContinue).toBe(false)
    expect(unknownWrite.blockers.join('\n')).toContain('结果未知')

    updateTurnRecovery(saved, { state: 'unknown', terminalConfirmed: false }, now)
    expect(buildTurnRecoveryPreview(saved, message([step('read', 'read', 'completed')])).canContinue).toBe(false)
  })

  it('allows only read-only remaining work with plan enforcement', () => {
    const saved = record()
    updateTurnRecovery(saved, { state: 'failed', terminalConfirmed: true, phase: 'settled' }, now)
    const preview = buildTurnRecoveryPreview(saved, message([
      step('report', 'edit', 'completed'), step('verify', 'read', 'failed'),
    ]))
    expect(preview).toMatchObject({ canContinue: true, permissionMode: 'plan', blockers: [] })
  })

  it('does not mistake browser controls for read-only web receipts', () => {
    const saved = record()
    updateTurnRecovery(saved, { state: 'failed', terminalConfirmed: true, phase: 'settled' }, now)
    const browser = buildTurnRecoveryPreview(saved, message([
      { ...step('click', 'web', 'completed'), toolName: 'browser_click' },
    ]))
    expect(browser.steps[0].scope).toBe('write_or_unknown')
    expect(browser.permissionMode).toBe('deny')

    const fetch = buildTurnRecoveryPreview(saved, message([
      { ...step('fetch', 'web', 'completed'), toolName: 'web_fetch' },
    ]))
    expect(fetch.steps[0].scope).toBe('read_only')
    expect(fetch.permissionMode).toBe('plan')
  })

  it('uses no-tool enforcement when only response composition remains', () => {
    const saved = record()
    updateTurnRecovery(saved, { state: 'stopped', terminalConfirmed: true, phase: 'settled' }, now)
    expect(buildTurnRecoveryPreview(saved, message([step('answer', 'message', 'running')])))
      .toMatchObject({ canContinue: true, permissionMode: 'deny', blockers: [] })
  })

  it('requires reliable step receipts and invalidates a preview after a late result', () => {
    const saved = record()
    updateTurnRecovery(saved, { state: 'failed', terminalConfirmed: true, phase: 'settled' }, now)
    const original = message([step('answer', 'message', 'running')])
    expect(buildTurnRecoveryPreview(saved, message()).canContinue).toBe(false)
    const before = recoveryFingerprint(saved, original)
    updateTurnRecovery(saved, { state: 'completed', terminalConfirmed: true, revision: saved.revision }, now)
    expect(recoveryFingerprint(saved, original)).not.toBe(before)
  })
})

describe('diagnostic redaction', () => {
  it('removes credentials, private paths, prompt bodies and tool arguments', () => {
    const result = sanitizeTurnRecoveryDiagnostic([
      'Bearer abc.def.ghi token=super-secret sk-abcdefghijklmnop',
      'failed at /Users/private/project/report.txt',
      'prompt: full private conversation',
      'tool_arguments={"path":"/Users/private/project/report.txt"}',
    ].join('\n'))
    expect(result).not.toContain('abc.def.ghi')
    expect(result).not.toContain('super-secret')
    expect(result).not.toContain('sk-abcdefghijklmnop')
    expect(result).not.toContain('/Users/private')
    expect(result).not.toContain('full private conversation')
    expect(result).toContain('[已省略正文或工具参数]')
  })
})

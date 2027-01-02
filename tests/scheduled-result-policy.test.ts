import { describe, expect, it } from 'vitest'
import type { ScheduledTask, ScheduledTaskComparisonPayload, ScheduledTaskRun } from '@shared/types'
import { evaluateScheduledResult, normalizeScheduledComparison } from '../src/main/scheduled-result-policy'

function payload(status: string, extra: Record<string, string> = {}, businessStatus?: 'normal' | 'failed'): ScheduledTaskComparisonPayload {
  return {
    version: 1,
    items: [
      { id: 'b', values: { status, observedAt: extra.time ?? 'first' } },
      { id: 'a', values: { status, observedAt: extra.time ?? 'first' } },
    ],
    ...(businessStatus ? { businessStatus } : {}),
  }
}
function task(): ScheduledTask {
  return {
    id: 'task', name: 'check', prompt: 'check', workspaceId: 'w', model: 'm', permissionMode: 'auto',
    schedule: { kind: 'interval', everyMinutes: 60, anchorAt: '2027-01-01T00:00:00Z' }, enabled: true,
    nextRunAt: '2027-01-01T01:00:00Z', createdAt: '2027-01-01T00:00:00Z', updatedAt: '2027-01-01T00:00:00Z',
    notificationPolicy: { mode: 'changed', comparisonFields: ['status'] },
  }
}
function run(id: string): ScheduledTaskRun {
  return { id, taskId: 'task', workspaceId: 'w', model: 'm', permissionMode: 'auto', trigger: 'scheduled', status: 'running', createdAt: '2027-01-01T00:00:00Z' }
}
function settle(current: ScheduledTask, id: string, status: 'completed' | 'failed', comparison?: unknown, error?: string) {
  const evaluated = evaluateScheduledResult({ task: current, run: run(id), status, comparison, error, now: `2027-01-01T02:0${id.length}:00Z` })
  if (evaluated.baseline) current.comparisonBaseline = evaluated.baseline
  else delete current.comparisonBaseline
  if (evaluated.consecutiveFailure) current.consecutiveFailure = evaluated.consecutiveFailure
  else delete current.consecutiveFailure
  return evaluated
}

describe('bounded structured scheduled comparison', () => {
  it('handles A/A(order+time)/B/failure/failure/B without losing history semantics', () => {
    const current = task()
    const first = settle(current, '1', 'completed', payload('open'))
    expect(first.comparisonResult.status).toBe('baseline')
    expect(first.notification.deliver).toBe(true)
    const baseline = current.comparisonBaseline

    const second = settle(current, '22', 'completed', { ...payload('open', { time: 'later' }), items: payload('open', { time: 'later' }).items.reverse() })
    expect(second.comparisonResult.status).toBe('unchanged')
    expect(second.notification.deliver).toBe(false)
    expect(current.comparisonBaseline).not.toBe(baseline) // independent of the 30-run history window

    const third = settle(current, '333', 'completed', payload('closed'))
    expect(third.comparisonResult.status).toBe('changed')
    expect(third.comparisonResult.changed).toEqual(['a', 'b'])
    expect(third.notification.deliver).toBe(true)

    const fourth = settle(current, '4444', 'failed', undefined, 'login expired')
    const fifth = settle(current, '55555', 'failed', undefined, 'login expired')
    expect(fourth.comparisonResult.status).toBe('failed')
    expect(fifth.comparisonResult.status).toBe('repeated_failure')
    expect(fifth.notification.deliver).toBe(false)
    expect(fifth.consecutiveFailure?.count).toBe(2)
    expect(current.comparisonBaseline?.sourceRunId).toBe(third.baseline?.sourceRunId)

    const recovered = settle(current, '666666', 'completed', payload('closed'))
    expect(recovered.comparisonResult.status).toBe('recovered')
    expect(recovered.notification.deliver).toBe(true)
    expect(recovered.comparisonResult.changed).toEqual([])
  })

  it('marks prose or missing fields incomparable, never unchanged', () => {
    const current = task()
    const result = settle(current, '1', 'completed', 'no changes in the natural-language report')
    expect(result.comparisonResult.status).toBe('incomparable')
    expect(result.notification.deliver).toBe(true)
    expect(current.comparisonBaseline).toBeUndefined()
    expect(normalizeScheduledComparison({ version: 1, items: [] }, ['missing']).ok).toBe(false)
  })

  it('does not replace a healthy baseline for a declared business failure', () => {
    const current = task()
    settle(current, '1', 'completed', payload('open', {}, 'normal'))
    const baseline = current.comparisonBaseline
    const failed = settle(current, '22', 'completed', payload('empty', {}, 'failed'))
    expect(failed.comparisonResult.status).toBe('changed')
    expect(failed.notification.deliver).toBe(true)
    expect(current.comparisonBaseline).toBe(baseline)
  })

  it('rejects unbounded or unstable contracts', () => {
    expect(normalizeScheduledComparison({ version: 1, items: Array.from({ length: 201 }, (_, id) => ({ id: String(id), values: {} })) }).ok).toBe(false)
    expect(normalizeScheduledComparison({ version: 1, items: [{ id: 'same', values: {} }, { id: 'same', values: {} }] }).ok).toBe(false)
    expect(normalizeScheduledComparison({ version: 1, items: [{ id: 'x', values: { value: Number.NaN } }] }).ok).toBe(false)
  })
})

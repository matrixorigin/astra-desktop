import { createHash } from 'node:crypto'
import type {
  ScheduledTask,
  ScheduledTaskComparisonPayload,
  ScheduledTaskComparisonResult,
  ScheduledTaskComparisonValue,
  ScheduledTaskNotificationDecision,
  ScheduledTaskRun,
} from '@shared/types'

export const SCHEDULED_COMPARISON_MAX_ITEMS = 200
export const SCHEDULED_COMPARISON_MAX_FIELDS = 32
export const SCHEDULED_NOTIFICATION_RECEIPT_RETENTION = 1000

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function scalar(value: unknown): value is ScheduledTaskComparisonValue {
  return value === null || typeof value === 'boolean' || typeof value === 'string'
    || (typeof value === 'number' && Number.isFinite(value))
}

export type NormalizedComparison =
  | { ok: true; payload: ScheduledTaskComparisonPayload }
  | { ok: false; reason: string }

/** Accepts only a bounded, explicit structured contract; prose is never guessed at. */
export function normalizeScheduledComparison(input: unknown, selectedFields?: readonly string[]): NormalizedComparison {
  if (!record(input) || input.version !== 1 || !Array.isArray(input.items)) {
    return { ok: false, reason: '结果没有 version=1 的结构化比较数据。' }
  }
  if (input.items.length > SCHEDULED_COMPARISON_MAX_ITEMS) {
    return { ok: false, reason: `比较条目超过 ${SCHEDULED_COMPARISON_MAX_ITEMS} 条上限。` }
  }
  const fields = selectedFields?.map((field) => field.trim()).filter(Boolean).slice(0, SCHEDULED_COMPARISON_MAX_FIELDS)
  const seen = new Set<string>()
  const items: ScheduledTaskComparisonPayload['items'] = []
  let matchedSelectedField = !fields?.length
  for (const raw of input.items) {
    if (!record(raw) || typeof raw.id !== 'string' || !raw.id.trim() || raw.id.length > 128 || !record(raw.values)) {
      return { ok: false, reason: '每个比较条目都需要稳定且唯一的 id（最长 128 字符）及 values 对象。' }
    }
    const id = raw.id.trim()
    if (seen.has(id)) return { ok: false, reason: `比较条目 id 重复：${id}` }
    seen.add(id)
    const entries = Object.entries(raw.values)
    if (entries.length > SCHEDULED_COMPARISON_MAX_FIELDS) {
      return { ok: false, reason: `单个比较条目的字段超过 ${SCHEDULED_COMPARISON_MAX_FIELDS} 个上限。` }
    }
    const values: Record<string, ScheduledTaskComparisonValue> = {}
    for (const [key, value] of entries.sort(([a], [b]) => a.localeCompare(b))) {
      if (!key || key.length > 128 || !scalar(value) || (typeof value === 'string' && value.length > 4000)) {
        return { ok: false, reason: '比较字段必须是名称不超过 128 字符的有限标量。' }
      }
      if (fields?.length && !fields.includes(key)) continue
      matchedSelectedField = true
      values[key] = value
    }
    items.push({ id, values })
  }
  if (!matchedSelectedField) return { ok: false, reason: '结果不包含所选的比较字段，无法可靠比较。' }
  if (input.businessStatus !== undefined && input.businessStatus !== 'normal'
    && input.businessStatus !== 'attention' && input.businessStatus !== 'failed') {
    return { ok: false, reason: 'businessStatus 仅支持 normal、attention 或 failed。' }
  }
  const payload: ScheduledTaskComparisonPayload = {
    version: 1,
    items,
    ...(typeof input.businessStatus === 'string' ? { businessStatus: input.businessStatus as 'normal' | 'attention' | 'failed' } : {}),
  }
  if (JSON.stringify(payload).length > 256_000) return { ok: false, reason: '结构化比较结果超过 256000 字符上限。' }
  return { ok: true, payload }
}

export function compareScheduledPayloads(
  previous: ScheduledTaskComparisonPayload,
  current: ScheduledTaskComparisonPayload,
): Pick<ScheduledTaskComparisonResult, 'added' | 'removed' | 'changed'> {
  const before = new Map(previous.items.map((item) => [item.id, item.values]))
  const after = new Map(current.items.map((item) => [item.id, item.values]))
  const added = [...after.keys()].filter((id) => !before.has(id)).sort()
  const removed = [...before.keys()].filter((id) => !after.has(id)).sort()
  const changed = [...after.keys()].filter((id) => before.has(id)
    && JSON.stringify(before.get(id)) !== JSON.stringify(after.get(id))).sort()
  return { added, removed, changed }
}

export function scheduledFailureSignature(error: string | undefined): string {
  return createHash('sha256').update((error || 'Scheduled task failed.').trim().slice(0, 1000)).digest('hex')
}

function decision(run: ScheduledTaskRun, deliver: boolean, reason: string, createdAt: string): ScheduledTaskNotificationDecision {
  return {
    key: `scheduled-run:${run.id}:result`,
    deliver,
    banner: deliver,
    sound: deliver,
    unread: deliver,
    reason,
    createdAt,
  }
}

export interface ScheduledResultEvaluation {
  comparison?: ScheduledTaskComparisonPayload
  comparisonResult: ScheduledTaskComparisonResult
  notification: ScheduledTaskNotificationDecision
  baseline?: ScheduledTask['comparisonBaseline']
  consecutiveFailure?: ScheduledTask['consecutiveFailure']
}

/** Pure settlement policy. The caller persists the returned baseline and decision atomically. */
export function evaluateScheduledResult(input: {
  task: ScheduledTask
  run: ScheduledTaskRun
  status: 'completed' | 'failed' | 'interrupted' | 'skipped'
  error?: string
  comparison?: unknown
  now: string
}): ScheduledResultEvaluation {
  const { task, run, status, now } = input
  const mode = task.notificationPolicy?.mode ?? 'always'
  if (status !== 'completed') {
    if (status !== 'failed') {
      return {
        comparisonResult: { status: 'incomparable', added: [], removed: [], changed: [], reason: '运行未成功完成，不参与比较。' },
        notification: decision(run, false, '跳过或中断仅保留历史，不发送普通结果通知。', now),
        baseline: task.comparisonBaseline,
        consecutiveFailure: task.consecutiveFailure,
      }
    }
    const signature = scheduledFailureSignature(input.error)
    const repeated = task.consecutiveFailure?.signature === signature
    const failure = { signature, count: repeated ? task.consecutiveFailure!.count + 1 : 1 }
    const deliver = !repeated && mode !== 'daily_summary'
    return {
      comparisonResult: {
        status: repeated ? 'repeated_failure' : 'failed', added: [], removed: [], changed: [],
        reason: repeated ? `同一失败原因已连续出现 ${failure.count} 次。` : input.error || '运行失败。',
      },
      notification: decision(run, deliver, repeated ? '同因失败已合并，仅累计次数。' : '运行失败。', now),
      baseline: task.comparisonBaseline,
      consecutiveFailure: failure,
    }
  }

  const normalized = normalizeScheduledComparison(input.comparison, task.notificationPolicy?.comparisonFields)
  const previousFailure = task.consecutiveFailure
  const businessFailed = normalized.ok && normalized.payload.businessStatus === 'failed'
  const attention = normalized.ok && normalized.payload.businessStatus !== undefined && normalized.payload.businessStatus !== 'normal'
  let comparisonResult: ScheduledTaskComparisonResult
  let baseline = task.comparisonBaseline
  if (!normalized.ok) {
    comparisonResult = {
      status: previousFailure ? 'recovered' : 'incomparable', added: [], removed: [], changed: [],
      reason: previousFailure ? `运行已恢复；${normalized.reason}` : normalized.reason,
    }
  } else {
    const diff = baseline ? compareScheduledPayloads(baseline.payload, normalized.payload) : { added: [], removed: [], changed: [] }
    const hasChanges = diff.added.length + diff.removed.length + diff.changed.length > 0
    comparisonResult = {
      status: previousFailure ? 'recovered' : baseline ? (hasChanges || attention ? 'changed' : 'unchanged') : 'baseline',
      ...diff,
      reason: previousFailure
        ? '运行已从失败中恢复。'
        : attention
          ? '业务结果声明需要处理。'
          : baseline
            ? hasChanges ? '结构化结果发生变化。' : '结构化结果无变化。'
            : '已建立独立比较基线。',
    }
    // Business failures never replace the last healthy baseline.
    if (!businessFailed) baseline = { sourceRunId: run.id, capturedAt: now, payload: normalized.payload }
  }
  const important = attention || Boolean(previousFailure) || comparisonResult.status === 'changed'
  const deliver = mode === 'always'
    || (mode === 'changed' && (important || comparisonResult.status === 'baseline' || comparisonResult.status === 'incomparable'))
    || (mode === 'errors' && important)
  return {
    ...(normalized.ok ? { comparison: normalized.payload } : {}),
    comparisonResult,
    notification: decision(run, deliver, comparisonResult.reason || '运行已完成。', now),
    baseline,
    consecutiveFailure: undefined,
  }
}

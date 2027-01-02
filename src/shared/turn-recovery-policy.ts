import type {
  ChatMessage,
  PermissionMode,
  RunStep,
  TurnRecoveryCause,
  TurnRecoveryPreview,
  TurnRecoveryRecord,
  TurnRecoveryState,
  TurnRecoveryStepEvidence,
} from './types'

export const AUTOMATIC_RECOVERY_DELAYS_MS = [30_000, 60_000, 120_000, 300_000, 900_000, 1_800_000] as const
export const AUTOMATIC_RECOVERY_WINDOW_MS = 30 * 60_000

export function createTurnRecoveryRecord(input: {
  actionId: string
  conversationId: string
  messageId: string
  userMessageId: string
  workspaceId: string
  owner?: string
  generation?: string
  threadId: string
  model: string
  permissionMode: PermissionMode
  recoveryAttemptOf?: string
  now: string
}): TurnRecoveryRecord {
  return {
    schemaVersion: 1,
    revision: 1,
    actionId: input.actionId,
    conversationId: input.conversationId,
    messageId: input.messageId,
    userMessageId: input.userMessageId,
    workspaceId: input.workspaceId,
    ...(input.owner ? { owner: input.owner } : {}),
    ...(input.generation ? { generation: input.generation } : {}),
    threadId: input.threadId,
    model: input.model,
    permissionMode: input.permissionMode,
    observation: 'session-show',
    phase: 'prepared',
    state: 'unknown',
    cause: 'unknown',
    terminalConfirmed: false,
    createdAt: input.now,
    updatedAt: input.now,
    unconfirmedOperations: [],
    ...(input.recoveryAttemptOf ? { recoveryAttemptOf: input.recoveryAttemptOf } : {}),
  }
}

export function updateTurnRecovery(
  record: TurnRecoveryRecord,
  patch: Partial<Omit<TurnRecoveryRecord, 'schemaVersion' | 'actionId' | 'createdAt' | 'revision'>>,
  now: string,
): TurnRecoveryRecord {
  Object.assign(record, patch, { revision: record.revision + 1, updatedAt: now })
  return record
}

export function captureTurnRecoveryProgress(record: TurnRecoveryRecord, message: ChatMessage, now: string): void {
  const steps = message.steps || []
  const confirmed = [...steps].reverse().find((step) => step.status === 'completed' && step.kind !== 'thinking' && step.kind !== 'message')
    || [...steps].reverse().find((step) => step.status === 'completed')
  if (confirmed) {
    record.lastConfirmed = {
      id: confirmed.id,
      label: confirmed.title.slice(0, 160),
      at: confirmed.completedAt || confirmed.startedAt,
    }
  }
  record.unconfirmedOperations = steps
    .filter((step) => step.status === 'running' && step.kind !== 'thinking' && step.kind !== 'message')
    .map((step) => ({ id: step.id, label: step.title.slice(0, 160), at: step.startedAt }))
  record.updatedAt = now
}

export function classifyTurnRecoveryCause(value: unknown): TurnRecoveryCause {
  const text = value instanceof Error ? value.message : String(value)
  if (/unauthori[sz]ed|forbidden|login|登录|auth.*(?:expired|changed|generation)|凭证|认证/i.test(text)) return 'authentication'
  if (/permission denied|权限|approval.*denied/i.test(text)) return 'permission'
  if (/workspace.*(?:missing|unavailable)|directory.*(?:missing|not found)|工作目录|工作区.*(?:不存在|失效)/i.test(text)) return 'workspace'
  if (/model.*(?:unavailable|not found)|模型不可用/i.test(text)) return 'model'
  if (/context.*(?:limit|length|too long)|上下文.*(?:超限|过长)/i.test(text)) return 'context'
  if (/timed?\s*out|timeout|超时/i.test(text)) return 'timeout'
  if (/network|fetch failed|connection|connect.*(?:reset|refused|closed)|socket|ECONN|EAI_AGAIN|ENET|EHOST|stream.*(?:disconnect|closed|ended)|连接.*(?:断|失败)|网络/i.test(text)) return 'connection'
  if (/command.*(?:failed|exit)|exit code|命令.*失败/i.test(text)) return 'command'
  return 'unknown'
}

export function sanitizeTurnRecoveryDiagnostic(value: unknown): string {
  const raw = value instanceof Error ? value.message : String(value)
  return raw.split('\n').map((line) => {
    if (/(?:tool[_ ]?arguments?|arguments?|prompt|input|command|content|正文|工具参数)\s*[:=]/i.test(line)) return '[已省略正文或工具参数]'
    return line
      .replace(/Bearer\s+[A-Za-z0-9._~+/-]+/gi, 'Bearer [已脱敏]')
      .replace(/\b(api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|token)\s*[:=]\s*[^\s,;]+/gi, '$1=[已脱敏]')
      .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[已脱敏密钥]')
      .replace(/data:[^;\s]+;base64,[A-Za-z0-9+/=]+/gi, '[已省略内联数据]')
      .replace(/(?:file:\/\/)?(?:\/Users|\/home|\/private|\/var|\/tmp|\/Volumes)\/[^\s"'<>]+/g, '[已脱敏路径]')
      .replace(/\b[A-Za-z]:\\(?:Users|Windows|Temp)\\[^\s"'<>]+/g, '[已脱敏路径]')
  }).join('\n').slice(0, 1_600)
}

export function markTurnRecoveryDisconnected(
  record: TurnRecoveryRecord,
  message: ChatMessage,
  error: unknown,
  now: string,
): TurnRecoveryRecord {
  captureTurnRecoveryProgress(record, message, now)
  const automatic = record.automatic || {
    startedAt: now,
    deadlineAt: new Date(Date.parse(now) + AUTOMATIC_RECOVERY_WINDOW_MS).toISOString(),
    attempts: 0,
    nextCheckAt: new Date(Date.parse(now) + AUTOMATIC_RECOVERY_DELAYS_MS[0]).toISOString(),
  }
  return updateTurnRecovery(record, {
    phase: record.phase === 'prepared' ? 'sent' : record.phase,
    state: 'unknown',
    cause: classifyTurnRecoveryCause(error),
    terminalConfirmed: false,
    disconnectedAt: record.disconnectedAt || now,
    diagnostic: {
      stage: 'reconnect',
      message: sanitizeTurnRecoveryDiagnostic(error),
    },
    automatic,
  }, now)
}

export type RecoveryRunSummary = { runId: string; status: string }
export type RecoveryRunMatch =
  | { kind: 'missing_id' | 'not_found' | 'ambiguous'; state: 'unknown'; terminalConfirmed: false }
  | { kind: 'matched'; run: RecoveryRunSummary; state: TurnRecoveryState; terminalConfirmed: boolean }

export function recoveryStateFromRemoteStatus(status: string): Pick<TurnRecoveryRecord, 'state' | 'terminalConfirmed'> {
  const value = status.toLowerCase()
  if (/^(completed|complete|succeeded|success|finished)$/.test(value)) return { state: 'completed', terminalConfirmed: true }
  if (/^(failed|error|errored)$/.test(value)) return { state: 'failed', terminalConfirmed: true }
  if (/^(cancelled|canceled|stopped|interrupted)$/.test(value)) return { state: 'stopped', terminalConfirmed: true }
  if (/^(paused|waiting_input|waiting_approval|blocked)$/.test(value)) return { state: 'paused', terminalConfirmed: false }
  if (/^(running|active|started|pending|queued)$/.test(value)) return { state: 'running', terminalConfirmed: false }
  return { state: 'unknown', terminalConfirmed: false }
}

/** session show data is authoritative only when the persisted stable run ID selects exactly one run. */
export function matchRecoveryRun(record: Pick<TurnRecoveryRecord, 'runId'>, runs: RecoveryRunSummary[]): RecoveryRunMatch {
  if (!record.runId) return { kind: 'missing_id', state: 'unknown', terminalConfirmed: false }
  const matches = runs.filter((run) => run.runId === record.runId)
  if (matches.length === 0) return { kind: 'not_found', state: 'unknown', terminalConfirmed: false }
  if (matches.length !== 1) return { kind: 'ambiguous', state: 'unknown', terminalConfirmed: false }
  return { kind: 'matched', run: matches[0], ...recoveryStateFromRemoteStatus(matches[0].status) }
}

export function recoveryIdentityMatches(
  record: TurnRecoveryRecord,
  identity: { workspaceId: string; owner?: string; generation?: string; threadId: string },
): boolean {
  return record.workspaceId === identity.workspaceId
    && (record.owner || '') === (identity.owner || '')
    && (record.generation || '') === (identity.generation || '')
    && record.threadId === identity.threadId
}

export type AutomaticRecoveryDecision = {
  eligible: boolean
  reason?: 'disabled' | 'stopped' | 'terminal' | 'missing_id' | 'identity' | 'offline' | 'exhausted'
  nextCheckAt?: string
}

export function automaticRecoveryDecision(
  record: TurnRecoveryRecord,
  input: { now: string; enabled: boolean; online: boolean; identityValid: boolean },
): AutomaticRecoveryDecision {
  if (!input.enabled) return { eligible: false, reason: 'disabled' }
  if (record.trackingStopped) return { eligible: false, reason: 'stopped' }
  if (record.terminalConfirmed) return { eligible: false, reason: 'terminal' }
  if (!record.runId) return { eligible: false, reason: 'missing_id' }
  if (!input.identityValid) return { eligible: false, reason: 'identity' }
  if (!input.online) return { eligible: false, reason: 'offline' }
  const budget = record.automatic
  if (!budget) return { eligible: false, reason: 'exhausted' }
  const nowMs = Date.parse(input.now)
  if (budget.exhaustedAt || budget.attempts >= AUTOMATIC_RECOVERY_DELAYS_MS.length || nowMs >= Date.parse(budget.deadlineAt)) {
    return { eligible: false, reason: 'exhausted' }
  }
  const delay = AUTOMATIC_RECOVERY_DELAYS_MS[Math.min(budget.attempts, AUTOMATIC_RECOVERY_DELAYS_MS.length - 1)]
  const nextCheckAt = new Date(Math.min(nowMs + delay, Date.parse(budget.deadlineAt))).toISOString()
  return { eligible: true, nextCheckAt }
}

export function recoveryFingerprint(record: TurnRecoveryRecord, message: ChatMessage): string {
  return JSON.stringify({
    actionId: record.actionId,
    revision: record.revision,
    runId: record.runId,
    state: record.state,
    terminalConfirmed: record.terminalConfirmed,
    messageStatus: message.status,
    steps: (message.steps || []).map((step) => [step.id, step.status, step.kind]),
  })
}

function recoveryStepScope(step: RunStep): TurnRecoveryStepEvidence['scope'] {
  if (step.kind === 'thinking' || step.kind === 'message') return 'none'
  if (step.kind === 'read' || step.kind === 'search') return 'read_only'
  if (step.kind === 'web') {
    const tool = step.toolName?.toLowerCase()
    return tool === 'web_fetch' || tool === 'web_search' ? 'read_only' : 'write_or_unknown'
  }
  return 'write_or_unknown'
}

export function buildTurnRecoveryPreview(record: TurnRecoveryRecord, message: ChatMessage): Omit<TurnRecoveryPreview, 'previewId'> {
  const steps = (message.steps || []).map((step): TurnRecoveryStepEvidence => ({
    id: step.id,
    label: step.title.slice(0, 160),
    result: step.status === 'completed' ? 'confirmed_success' : step.status === 'failed' ? 'failed' : 'unknown',
    scope: recoveryStepScope(step),
  }))
  const blockers: string[] = []
  if (!record.terminalConfirmed || !['failed', 'interrupted', 'stopped'].includes(record.state)) {
    blockers.push('尚未确认原任务已经停止；请先用稳定运行 ID 核对原任务。')
  }
  if (steps.length === 0) blockers.push('只有自然语言进展，没有可靠步骤回执；请人工检查。')
  if (steps.some((step) => step.result === 'unknown' && step.scope === 'write_or_unknown')) {
    blockers.push('存在结果未知的命令、编辑或工具操作，已阻断继续，避免重复执行。')
  }
  if (steps.some((step) => step.result === 'failed' && step.scope === 'write_or_unknown')) {
    blockers.push('存在失败的写操作或未知工具，需要人工决定是否重做。')
  }
  const permissionMode = steps.some((step) => step.scope === 'read_only') ? 'plan' : 'deny'
  return {
    fingerprint: recoveryFingerprint(record, message),
    sourceActionId: record.actionId,
    canContinue: blockers.length === 0,
    permissionMode,
    blockers,
    steps,
  }
}

export function mergeRecoveredAssistantText(current: string, candidates: string[], authoritative = false): string {
  const canonical = candidates.filter(Boolean).join('\n\n')
  if (!canonical) return current
  return authoritative || canonical.length >= current.length ? canonical : current
}

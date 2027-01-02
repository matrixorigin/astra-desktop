import type { AstraSessionInspection } from './subagents'
import { messagesForRun } from './subagents'
import type { Conversation, ChatMessage, TurnRecoveryPreview, TurnRecoveryRecord } from '@shared/types'
import {
  automaticRecoveryDecision,
  buildTurnRecoveryPreview,
  matchRecoveryRun,
  mergeRecoveredAssistantText,
  recoveryFingerprint,
  sanitizeTurnRecoveryDiagnostic,
  updateTurnRecovery,
} from '@shared/turn-recovery-policy'

export interface TurnRecoveryHost {
  conversations(): Conversation[]
  automaticEnabled(): boolean
  online(): boolean
  identityValid(conversation: Conversation, record: TurnRecoveryRecord): boolean
  inspect(conversation: Conversation, record: TurnRecoveryRecord): Promise<AstraSessionInspection>
  save(conversation: Conversation): Promise<void>
  changed(): void | Promise<void>
  terminal(conversation: Conversation, message: ChatMessage, record: TurnRecoveryRecord): void
  continue(conversation: Conversation, source: ChatMessage, preview: TurnRecoveryPreview): Promise<void>
  busy(conversationId: string): boolean
  now?(): Date
}

type RecoveryTarget = { conversation: Conversation; message: ChatMessage; record: TurnRecoveryRecord }

export class OrdinaryTurnRecovery {
  private readonly checks = new Map<string, Promise<TurnRecoveryRecord>>()
  private readonly continuations = new Map<string, Promise<Conversation>>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly previews = new Map<string, { key: string; fingerprint: string; preview: TurnRecoveryPreview }>()

  constructor(private readonly host: TurnRecoveryHost) {}

  private now(): string {
    return (this.host.now?.() || new Date()).toISOString()
  }

  private target(conversationId: string, messageId: string): RecoveryTarget {
    const conversation = this.host.conversations().find((item) => item.id === conversationId)
    const message = conversation?.messages.find((item) => item.id === messageId && item.role === 'assistant')
    const record = message?.recovery
    if (!conversation || !message || !record || record.conversationId !== conversationId || record.messageId !== messageId) {
      throw new Error('没有找到原任务的恢复记录。')
    }
    return { conversation, message, record }
  }

  check(conversationId: string, messageId: string, automatic = false): Promise<TurnRecoveryRecord> {
    const key = `${conversationId}:${messageId}`
    const pending = this.checks.get(key)
    if (pending) return pending
    const operation = this.performCheck(conversationId, messageId, automatic)
      .finally(() => { this.checks.delete(key) })
    this.checks.set(key, operation)
    return operation
  }

  private async performCheck(conversationId: string, messageId: string, automatic: boolean): Promise<TurnRecoveryRecord> {
    const initial = this.target(conversationId, messageId)
    const { record } = initial
    if (record.trackingStopped && automatic) return record
    if (record.terminalConfirmed) {
      this.clearTimer(record.actionId)
      return record
    }
    if (!this.host.identityValid(initial.conversation, record)) {
      throw new Error('账号、登录会话或工作区已变化，未查询或回填原任务。')
    }
    if (automatic) {
      const decision = automaticRecoveryDecision(record, {
        now: this.now(), enabled: this.host.automaticEnabled(), online: this.host.online(), identityValid: true,
      })
      if (!decision.eligible) {
        if (decision.reason === 'exhausted' && record.automatic && !record.automatic.exhaustedAt) {
          updateTurnRecovery(record, { automatic: { ...record.automatic, exhaustedAt: this.now(), nextCheckAt: undefined } }, this.now())
          await this.host.save(initial.conversation)
          await this.host.changed()
        }
        return record
      }
      updateTurnRecovery(record, {
        automatic: { ...record.automatic!, attempts: record.automatic!.attempts + 1, nextCheckAt: undefined },
      }, this.now())
      // Persist the consumed attempt and original deadline before a network call can crash or hang.
      await this.host.save(initial.conversation)
    }
    const previousTerminal = record.terminalConfirmed
    try {
      if (!record.runId) {
        updateTurnRecovery(record, {
          lastCheckedAt: this.now(), state: 'unknown', terminalConfirmed: false,
          diagnostic: { stage: 'observation', message: '缺少已保存的稳定 runId，不能用开始时间或最新运行猜测原任务。' },
        }, this.now())
      } else {
        const inspection = await this.host.inspect(initial.conversation, record)
        const current = this.target(conversationId, messageId)
        if (current.message !== initial.message || current.record !== record || !this.host.identityValid(current.conversation, record)) {
          throw new Error('查询期间账号、工作区或原轮次已变化，迟到结果未写入。')
        }
        const match = matchRecoveryRun(record, inspection.runs)
        if (match.kind !== 'matched') {
          const detail = match.kind === 'not_found'
            ? 'session show 暂未返回原 runId；记录缺失不能证明任务从未执行。'
            : '原 runId 对应多个候选，保持结果待确认。'
          updateTurnRecovery(record, {
            lastCheckedAt: this.now(), state: 'unknown', terminalConfirmed: false,
            diagnostic: { stage: 'observation', message: detail },
          }, this.now())
        } else if (!record.terminalConfirmed) {
          const observed = messagesForRun(inspection, match.run.runId)
          const assistants = observed.filter((item) => item.role === 'assistant')
          current.message.text = mergeRecoveredAssistantText(
            current.message.text,
            assistants.map((item) => item.text),
            match.terminalConfirmed,
          )
          const tools = assistants.flatMap((item) => item.tools)
          const steps = assistants.flatMap((item) => item.steps || [])
          if (tools.length) current.message.tools = tools
          if (steps.length) current.message.steps = steps
          if (match.state === 'completed') current.message.status = 'completed'
          else if (match.state === 'failed') current.message.status = 'failed'
          else if (match.state === 'stopped') current.message.status = 'interrupted'
          updateTurnRecovery(record, {
            phase: match.terminalConfirmed ? 'settled' : record.phase,
            state: match.state,
            terminalConfirmed: match.terminalConfirmed,
            cause: match.state === 'stopped' ? 'user_stop' : match.state === 'failed' ? 'technical' : record.cause,
            lastCheckedAt: this.now(),
            diagnostic: match.state === 'unknown'
              ? { stage: 'observation', message: `上游返回未识别状态 ${sanitizeTurnRecoveryDiagnostic(match.run.status)}，保持结果待确认。` }
              : record.diagnostic,
          }, this.now())
        }
      }
    } catch (error) {
      if (automatic) {
        updateTurnRecovery(record, {
          lastCheckedAt: this.now(), state: 'unknown', terminalConfirmed: false,
          diagnostic: { stage: 'observation', message: sanitizeTurnRecoveryDiagnostic(error) },
        }, this.now())
      } else {
        throw error
      }
    }
    if (automatic && !record.terminalConfirmed && record.automatic) {
      const decision = automaticRecoveryDecision(record, {
        now: this.now(), enabled: this.host.automaticEnabled(), online: this.host.online(), identityValid: true,
      })
      record.automatic = {
        ...record.automatic,
        ...(decision.nextCheckAt ? { nextCheckAt: decision.nextCheckAt } : {}),
        ...(!decision.eligible && decision.reason === 'exhausted' ? { exhaustedAt: this.now() } : {}),
      }
    }
    if (record.terminalConfirmed && !previousTerminal && !record.resultNotificationAt) {
      record.resultNotificationAt = this.now()
      this.host.terminal(initial.conversation, initial.message, record)
    }
    await this.host.save(initial.conversation)
    await this.host.changed()
    this.schedule(initial.conversation, initial.message)
    return record
  }

  async stopTracking(conversationId: string, messageId: string): Promise<TurnRecoveryRecord> {
    const { conversation, record } = this.target(conversationId, messageId)
    this.clearTimer(record.actionId)
    if (!record.trackingStopped) updateTurnRecovery(record, { trackingStopped: true }, this.now())
    await this.host.save(conversation)
    await this.host.changed()
    return record
  }

  preview(conversationId: string, messageId: string): TurnRecoveryPreview {
    const { conversation, message, record } = this.target(conversationId, messageId)
    if (!this.host.identityValid(conversation, record)) throw new Error('原任务属于另一个账号或工作区，不能继续。')
    const built = buildTurnRecoveryPreview(record, message)
    const blockers = [...built.blockers]
    if (this.host.busy(conversationId)) blockers.push('当前会话已有新任务，请等它结束并重新核对。')
    if (conversation.messages.some((item) => item.status === 'queued')) blockers.push('存在待处理插话或排队消息，请先确认它们的去向。')
    if (conversation.messages.some((item) => item.recovery?.recoveryAttemptOf === record.actionId)) {
      blockers.push('已存在关联的恢复尝试，请核对那次执行，不能重复续做。')
    }
    const preview: TurnRecoveryPreview = {
      ...built,
      previewId: crypto.randomUUID(),
      canContinue: built.canContinue && blockers.length === 0,
      blockers,
    }
    const key = `${conversationId}:${messageId}`
    this.previews.set(preview.previewId, { key, fingerprint: recoveryFingerprint(record, message), preview })
    while (this.previews.size > 32) this.previews.delete(this.previews.keys().next().value!)
    return preview
  }

  continue(conversationId: string, messageId: string, previewId: string): Promise<Conversation> {
    const key = `${conversationId}:${messageId}`
    const pending = this.continuations.get(key)
    if (pending) return pending
    const operation = this.performContinue(conversationId, messageId, previewId)
      .finally(() => { this.continuations.delete(key) })
    this.continuations.set(key, operation)
    return operation
  }

  private async performContinue(conversationId: string, messageId: string, previewId: string): Promise<Conversation> {
    const { conversation, message, record } = this.target(conversationId, messageId)
    const saved = this.previews.get(previewId)
    if (!saved || saved.key !== `${conversationId}:${messageId}` || saved.fingerprint !== recoveryFingerprint(record, message)) {
      throw new Error('原任务状态已变化，请重新生成恢复预览。')
    }
    this.previews.delete(previewId)
    const fresh = this.preview(conversationId, messageId)
    this.previews.delete(fresh.previewId)
    if (!fresh.canContinue || fresh.sourceActionId !== saved.preview.sourceActionId || fresh.permissionMode !== saved.preview.permissionMode) {
      throw new Error('恢复条件已变化，未创建新执行。')
    }
    await this.host.continue(conversation, message, saved.preview)
    return conversation
  }

  scheduleAll(): void {
    for (const conversation of this.host.conversations()) {
      for (const message of conversation.messages) {
        if (message.role === 'assistant' && message.recovery) this.schedule(conversation, message)
      }
    }
  }

  private schedule(conversation: Conversation, message: ChatMessage): void {
    const record = message.recovery!
    this.clearTimer(record.actionId)
    const identityValid = this.host.identityValid(conversation, record)
    const decision = automaticRecoveryDecision(record, {
      now: this.now(), enabled: this.host.automaticEnabled(), online: this.host.online(), identityValid,
    })
    if (!decision.eligible) return
    const due = record.automatic?.nextCheckAt || decision.nextCheckAt!
    const delay = Math.max(0, Date.parse(due) - Date.parse(this.now()))
    const timer = setTimeout(() => {
      this.timers.delete(record.actionId)
      void this.check(conversation.id, message.id, true).catch(() => undefined)
    }, delay)
    timer.unref()
    this.timers.set(record.actionId, timer)
  }

  reschedule(): void {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    this.scheduleAll()
  }

  private clearTimer(actionId: string): void {
    const timer = this.timers.get(actionId)
    if (timer) clearTimeout(timer)
    this.timers.delete(actionId)
  }
}

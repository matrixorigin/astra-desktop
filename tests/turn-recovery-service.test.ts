import { afterEach, describe, expect, it, vi } from 'vitest'
import { OrdinaryTurnRecovery, type TurnRecoveryHost } from '../src/main/turn-recovery-service'
import { createTurnRecoveryRecord, markTurnRecoveryDisconnected } from '../src/shared/turn-recovery-policy'
import type { AstraSessionInspection } from '../src/main/subagents'
import type { ChatMessage, Conversation, TurnRecoveryRecord } from '../src/shared/types'

const now = '2027-01-02T00:00:00.000Z'

function recoveryRecord(): TurnRecoveryRecord {
  const record = createTurnRecoveryRecord({
    actionId: 'action-original', conversationId: 'conversation', messageId: 'assistant', userMessageId: 'user',
    workspaceId: 'workspace', owner: 'account', generation: 'generation', threadId: 'thread', model: 'model',
    permissionMode: 'auto', now,
  })
  record.runId = 'run-original'
  record.turnId = 'turn-original'
  record.phase = 'run_bound'
  return record
}

function inspection(status: string, text = ''): AstraSessionInspection {
  const assistant: ChatMessage = {
    id: 'remote-assistant', role: 'assistant', text, createdAt: now, status: 'completed', tools: [],
  }
  return {
    runs: [{ runId: 'run-original', depth: 0, status }],
    messages: text ? [assistant] : [],
    messagesByRunId: new Map(text ? [['run-original', [assistant]]] : []),
    eventsByRunId: new Map(),
  }
}

function fixture() {
  const record = recoveryRecord()
  const message: ChatMessage = {
    id: 'assistant', role: 'assistant', text: 'a stale draft that is deliberately longer', createdAt: now,
    status: 'streaming', tools: [],
    steps: [{ id: 'answer', kind: 'message', title: '最终答复', status: 'running', startedAt: now }],
    recovery: record,
  }
  const conversation: Conversation = {
    id: 'conversation', workspaceId: 'workspace', title: 'Recovery', model: 'model', source: 'astra',
    messages: [message], createdAt: now, updatedAt: now,
  }
  const continueRecovery = vi.fn(async () => {
    const linked = recoveryRecord()
    linked.actionId = 'action-recovery'
    linked.messageId = 'recovery-assistant'
    linked.recoveryAttemptOf = record.actionId
    conversation.messages.push({
      id: linked.messageId, role: 'assistant', text: '', createdAt: now, status: 'streaming', tools: [], recovery: linked,
    })
  })
  const host: TurnRecoveryHost = {
    conversations: () => [conversation],
    automaticEnabled: () => true,
    online: () => true,
    identityValid: () => true,
    inspect: vi.fn(async () => inspection('running')),
    save: vi.fn(async () => {}),
    changed: vi.fn(),
    terminal: vi.fn(),
    continue: continueRecovery,
    busy: () => false,
    now: () => new Date(),
  }
  return { conversation, message, record, host, continueRecovery }
}

afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
})

describe('ordinary turn recovery service', () => {
  it('uses a shorter authoritative final response and notifies a recovered terminal only once', async () => {
    const { message, record, host } = fixture()
    host.inspect = vi.fn(async () => inspection('completed', 'final'))
    const service = new OrdinaryTurnRecovery(host)

    await service.check('conversation', 'assistant')
    await service.check('conversation', 'assistant')

    expect(message.text).toBe('final')
    expect(message.status).toBe('completed')
    expect(record.terminalConfirmed).toBe(true)
    expect(host.inspect).toHaveBeenCalledTimes(1)
    expect(host.terminal).toHaveBeenCalledTimes(1)
  })

  it('coalesces duplicate continuation clicks and blocks a new attempt after the linked attempt is persisted', async () => {
    const { conversation, record, host, continueRecovery } = fixture()
    record.state = 'failed'
    record.terminalConfirmed = true
    record.phase = 'settled'
    const service = new OrdinaryTurnRecovery(host)
    const preview = service.preview('conversation', 'assistant')
    expect(preview.canContinue).toBe(true)

    await Promise.all([
      service.continue('conversation', 'assistant', preview.previewId),
      service.continue('conversation', 'assistant', preview.previewId),
    ])
    expect(continueRecovery).toHaveBeenCalledTimes(1)
    expect(conversation.messages.some((item) => item.recovery?.recoveryAttemptOf === record.actionId)).toBe(true)

    const repeated = service.preview('conversation', 'assistant')
    expect(repeated.canContinue).toBe(false)
    expect(repeated.blockers.join('\n')).toContain('不能重复续做')
    await expect(service.continue('conversation', 'assistant', repeated.previewId)).rejects.toThrow('未创建新执行')
    expect(continueRecovery).toHaveBeenCalledTimes(1)
  })

  it('resumes the persisted automatic schedule without resetting its budget', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(now)
    const { message, record, host } = fixture()
    markTurnRecoveryDisconnected(record, message, new Error('network offline'), now)
    const service = new OrdinaryTurnRecovery(host)
    service.scheduleAll()

    await vi.advanceTimersByTimeAsync(29_000)
    expect(host.inspect).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_000)

    expect(host.inspect).toHaveBeenCalledTimes(1)
    expect(record.automatic?.attempts).toBe(1)
    expect(record.automatic?.nextCheckAt).toBe('2027-01-02T00:01:30.000Z')
    expect(host.continue).not.toHaveBeenCalled()
    record.terminalConfirmed = true
    service.reschedule()
  })

  it('persists the consumed attempt and original deadline before inspection begins', async () => {
    const { message, record, host } = fixture()
    markTurnRecoveryDisconnected(record, message, new Error('network offline'), now)
    host.now = () => new Date(now)
    const persisted: TurnRecoveryRecord[] = []
    host.save = vi.fn(async () => { persisted.push(structuredClone(record)) })
    let persistedAtInspect: TurnRecoveryRecord[] = []
    host.inspect = vi.fn(async () => {
      persistedAtInspect = structuredClone(persisted)
      return inspection('running')
    })
    const service = new OrdinaryTurnRecovery(host)

    await service.check('conversation', 'assistant', true)

    expect(persistedAtInspect).toHaveLength(1)
    expect(persistedAtInspect[0].automatic).toMatchObject({
      attempts: 1,
      deadlineAt: '2027-01-02T00:30:00.000Z',
    })
    expect(host.save).toHaveBeenCalledTimes(2)
    record.terminalConfirmed = true
    service.reschedule()
  })

  it('does not query while offline', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(now)
    const { message, record, host } = fixture()
    markTurnRecoveryDisconnected(record, message, new Error('network offline'), now)
    host.online = () => false
    const service = new OrdinaryTurnRecovery(host)
    service.scheduleAll()

    await vi.advanceTimersByTimeAsync(31 * 60_000)
    expect(host.inspect).not.toHaveBeenCalled()
    expect(record.automatic?.attempts).toBe(0)
  })
})

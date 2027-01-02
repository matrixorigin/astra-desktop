import { describe, expect, it } from 'vitest'
import type {
  Approval,
  Conversation,
  DesktopNotificationItem,
  FileAttachment,
  TaskInboxDisposition,
  TaskInboxItem,
  Workspace,
} from '../src/shared/types'
import {
  buildTaskInbox,
  dueTaskInboxReminders,
  markTaskInboxResultsRead,
  resolveTaskInboxResult,
  taskInboxResultId,
  trackTaskInboxResult,
} from '../src/main/task-inbox'
import { taskInboxBadgeCount } from '../src/renderer/TaskInbox'

const now = '2026-12-22T00:00:00.000Z'
const workspaces: Workspace[] = [
  { id: 'workspace-a', name: 'Workspace A', path: '/a' },
  { id: 'workspace-b', name: 'Workspace B', path: '/b' },
]

function conversation(id: string, status: 'completed' | 'failed' | 'interrupted' = 'completed', overrides: Partial<Conversation> = {}): Conversation {
  return {
    id,
    workspaceId: 'workspace-a',
    title: id,
    model: 'test-model',
    source: 'astra',
    unread: true,
    messages: [{
      id: `message-${id}`,
      role: status === 'completed' ? 'assistant' : 'system',
      status,
      text: 'task result',
      tools: [],
      createdAt: now,
    }],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

describe('taskInboxBadgeCount', () => {
  it('counts every native item without double-counting a matching task result', () => {
    const notifications: DesktopNotificationItem[] = Array.from({ length: 21 }, (_, index) => ({
      id: `native-${index}`,
      kind: 'completed',
      conversationId: `conversation-${index}`,
      messageId: `message-${index}`,
      title: `Task ${index}`,
      body: 'done',
      createdAt: now,
    }))
    const duplicateTask: TaskInboxItem = {
      id: 'result:conversation-0:message-0',
      kind: 'completed',
      conversationId: 'conversation-0',
      messageId: 'message-0',
      title: 'Task 0',
      workspaceName: 'Workspace A',
      createdAt: now,
    }
    const snapshot = { taskInbox: [duplicateTask], notifications: { unreadCount: 21, items: notifications } }

    expect(taskInboxBadgeCount(snapshot)).toBe(21)
    expect(taskInboxBadgeCount({ ...snapshot, taskInbox: [] })).toBe(21)
  })
})

describe('resolveTaskInboxResult', () => {
  it('prefers stored results and falls back to legacy messages only when needed', () => {
    const storedResult = { status: 'completed' as const, messageId: 'stored-message', createdAt: '2026-12-22T01:00:00.000Z' }
    const stored = conversation('stored', 'failed', { taskInboxResult: storedResult })
    const legacy = conversation('legacy')
    const failed = conversation('legacy-failed', 'failed')
    const interrupted = conversation('interrupted', 'interrupted')
    const empty = conversation('empty', 'completed', { messages: [] })

    expect(resolveTaskInboxResult(stored)).toBe(storedResult)
    expect(resolveTaskInboxResult(legacy)).toEqual({ status: 'completed', messageId: 'message-legacy', createdAt: now })
    expect(resolveTaskInboxResult(failed)).toEqual({ status: 'failed', messageId: 'message-legacy-failed', createdAt: now })
    expect(resolveTaskInboxResult(interrupted)?.status).toBe('interrupted')
    expect(resolveTaskInboxResult(empty)).toBeUndefined()
  })
})

describe('persistent task dispositions', () => {
  it('keeps pending results after read without clearing approvals or unrelated unread state', () => {
    const completed = conversation('completed')
    const failed = conversation('failed', 'failed', { workspaceId: 'workspace-b' })
    const interrupted = conversation('interrupted', 'interrupted')
    const archived = conversation('archived', 'completed', { archivedAt: now })
    const unreadable = conversation('unreadable', 'completed', { snapshotReadError: 'broken snapshot' })
    const alreadyRead = conversation('already-read', 'completed', { unread: false })
    const approvalConversation = conversation('approval', 'completed', { messages: [] })
    const conversations = [completed, failed, interrupted, archived, unreadable, alreadyRead, approvalConversation]
    const approval = {
      id: 'approval-1',
      conversationId: approvalConversation.id,
      header: 'Approval required',
      tool: 'shell',
    } as Approval
    const dispositions: TaskInboxDisposition[] = []

    expect(markTaskInboxResultsRead(conversations, dispositions)).toBe(true)
    expect(Object.fromEntries(conversations.map((item) => [item.id, item.unread]))).toEqual({
      completed: false,
      failed: false,
      interrupted: true,
      archived: true,
      unreadable: true,
      'already-read': false,
      approval: true,
    })
    expect(buildTaskInbox(conversations, workspaces, [approval], dispositions, now).map((item) => item.kind))
      .toEqual(['approval', 'completed', 'failed'])
    expect(markTaskInboxResultsRead(conversations, dispositions)).toBe(false)
  })

  it('separates handled and snoozed state from read state and isolates owners', () => {
    const item = conversation('owned', 'completed', { moiOwner: 'account-a', unread: true })
    const dispositions: TaskInboxDisposition[] = []
    expect(trackTaskInboxResult(dispositions, item, 'account-a')).toBe(true)
    item.unread = false
    const id = taskInboxResultId(item)!
    dispositions[0].remindAt = '2026-12-22T01:00:00.000Z'

    expect(buildTaskInbox([item], workspaces, [], dispositions, now)).toEqual([])
    expect(buildTaskInbox([item], workspaces, [], dispositions, '2026-12-22T02:00:00.000Z')).toHaveLength(1)
    expect(buildTaskInbox([item], workspaces, [], [{ id, owner: 'account-b' }], '2026-12-22T02:00:00.000Z')).toEqual([])

    dispositions[0].handledAt = '2026-12-22T03:00:00.000Z'
    expect(buildTaskInbox([item], workspaces, [], dispositions, '2026-12-22T04:00:00.000Z')).toEqual([])
  })

  it('only returns due, unresolved reminders once', () => {
    const item = conversation('reminder')
    const id = taskInboxResultId(item)!
    const dispositions: TaskInboxDisposition[] = [{ id, remindAt: '2026-12-22T01:00:00.000Z' }]
    expect(dueTaskInboxReminders([item], workspaces, dispositions, now)).toEqual([])
    expect(dueTaskInboxReminders([item], workspaces, dispositions, '2026-12-22T02:00:00.000Z')).toHaveLength(1)
    dispositions[0].remindedAt = '2026-12-22T02:00:00.000Z'
    expect(dueTaskInboxReminders([item], workspaces, dispositions, '2026-12-22T03:00:00.000Z')).toEqual([])
    delete dispositions[0].remindedAt
    dispositions[0].handledAt = '2026-12-22T03:00:00.000Z'
    expect(dueTaskInboxReminders([item], workspaces, dispositions, '2026-12-22T04:00:00.000Z')).toEqual([])
  })
})

describe('task inbox details', () => {
  it('projects the real approval, failure text and result artifacts for inline actions', () => {
    const failed = conversation('failed-detail', 'failed', {
      messages: [{ id: 'failure-message', role: 'system', status: 'failed', text: 'exit code 17: permission denied', tools: [], createdAt: now }],
    })
    const artifact = { id: 'artifact-1', name: 'report.md' } as FileAttachment
    const completed = conversation('artifact-result', 'completed', {
      taskInboxResult: { status: 'completed', messageId: 'result-message', createdAt: now },
      messages: [{ id: 'result-message', role: 'assistant', status: 'completed', text: 'Report ready', tools: [], createdAt: now, attachments: [artifact] }],
    })
    const approvalConversation = conversation('approval-detail', 'completed', { messages: [] })
    const approval: Approval = {
      id: 'approval-detail-id', conversationId: approvalConversation.id, threadId: 'thread', turnId: 'turn',
      tool: 'shell', header: 'Run tests', reason: 'Needs confirmation', args: { command: 'pnpm test' },
    }

    const items = buildTaskInbox([failed, completed, approvalConversation], workspaces, [approval], [], now)
    expect(items.find((item) => item.id === 'approval:approval-detail-id')?.approval).toBe(approval)
    expect(items.find((item) => item.conversationId === failed.id)?.resultText).toBe('exit code 17: permission denied')
    expect(items.find((item) => item.conversationId === completed.id)?.artifacts).toEqual([{ id: 'artifact-1', name: 'report.md' }])
  })
})

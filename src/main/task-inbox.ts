import type {
  Approval,
  ChatMessage,
  Conversation,
  TaskInboxDisposition,
  TaskInboxItem,
  TaskInboxResult,
  Workspace,
} from '@shared/types'

function previousTaskResult(messages: ChatMessage[]): TaskInboxResult | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message.role === 'system' && (message.status === 'failed' || message.status === 'interrupted')) {
      return { status: message.status, messageId: message.id, createdAt: message.createdAt }
    }
    if (message.role === 'assistant' && message.status === 'completed' && !message.attachments?.length) {
      return { status: 'completed', messageId: message.id, createdAt: message.createdAt }
    }
  }
}

export function resolveTaskInboxResult(conversation: Conversation): TaskInboxResult | undefined {
  return conversation.taskInboxResult ?? previousTaskResult(conversation.messages)
}

export function taskInboxResultId(conversation: Conversation, result = resolveTaskInboxResult(conversation)): string | undefined {
  return result && result.status !== 'interrupted'
    ? 'result:' + conversation.id + ':' + (result.messageId ?? result.createdAt)
    : undefined
}

function dispositionFor(dispositions: TaskInboxDisposition[], id: string, owner?: string): TaskInboxDisposition | undefined {
  return dispositions.find((item) => item.id === id && item.owner === owner)
}

/** Preserve an unread result as an independent pending item before read state is cleared. */
export function trackTaskInboxResult(
  dispositions: TaskInboxDisposition[],
  conversation: Conversation,
  owner?: string,
): boolean {
  if (!conversation.unread || conversation.archivedAt || conversation.snapshotReadError) return false
  const id = taskInboxResultId(conversation)
  if (!id || dispositionFor(dispositions, id, owner)) return false
  dispositions.push({ id, owner })
  return true
}

export function buildTaskInbox(
  conversations: Conversation[],
  workspaces: Workspace[],
  approvals: Approval[],
  dispositions: TaskInboxDisposition[] = [],
  now = new Date().toISOString(),
): TaskInboxItem[] {
  const byId = new Map(conversations.map((conversation) => [conversation.id, conversation]))
  const names = new Map(workspaces.map(({ id, name }) => [id, name]))
  const items: TaskInboxItem[] = []
  for (const approval of approvals) {
    const conversation = byId.get(approval.conversationId)
    if (!conversation) continue
    items.push({
      id: 'approval:' + approval.id,
      kind: 'approval',
      conversationId: conversation.id,
      approvalId: approval.id,
      scheduledTaskId: approval.scheduledTaskId,
      scheduledRunId: approval.scheduledRunId,
      title: conversation.title,
      workspaceName: names.get(conversation.workspaceId) ?? '',
      detail: approval.header || approval.tool,
      approval,
      createdAt: conversation.updatedAt,
    })
  }
  const results: TaskInboxItem[] = []
  for (const conversation of conversations) {
    if (conversation.archivedAt || conversation.snapshotReadError) continue
    const result = resolveTaskInboxResult(conversation)
    const id = taskInboxResultId(conversation, result)
    if (!result || !id || result.status === 'interrupted') continue
    const owner = conversation.moiOwner
    const disposition = dispositionFor(dispositions, id, owner)
    if ((!conversation.unread && !disposition) || disposition?.handledAt) continue
    if (disposition?.remindAt && Date.parse(disposition.remindAt) > Date.parse(now)) continue
    const message = result.messageId
      ? conversation.messages.find((entry) => entry.id === result.messageId)
      : undefined
    results.push({
      id,
      kind: result.status,
      conversationId: conversation.id,
      messageId: result.messageId,
      title: conversation.title,
      workspaceName: names.get(conversation.workspaceId) ?? '',
      createdAt: result.createdAt,
      detail: message?.text,
      resultText: message?.text,
      artifacts: message?.attachments?.map(({ id, name }) => ({ id, name })),
    })
  }
  return [...items.sort(byLatest), ...results.sort(byLatest)]
}

export function markTaskInboxResultsRead(
  conversations: Conversation[],
  dispositions: TaskInboxDisposition[],
  owner?: string,
): boolean {
  let changed = false
  for (const conversation of conversations) {
    if (!conversation.unread || conversation.archivedAt || conversation.snapshotReadError || !taskInboxResultId(conversation)) continue
    if (trackTaskInboxResult(dispositions, conversation, owner)) changed = true
    conversation.unread = false
    changed = true
  }
  return changed
}

export function dueTaskInboxReminders(
  conversations: Conversation[],
  workspaces: Workspace[],
  dispositions: TaskInboxDisposition[],
  now = new Date().toISOString(),
): TaskInboxItem[] {
  return buildTaskInbox(conversations, workspaces, [], dispositions, now).filter((item) => {
    const conversation = conversations.find((entry) => entry.id === item.conversationId)
    const disposition = conversation && dispositionFor(dispositions, item.id, conversation.moiOwner)
    return Boolean(disposition?.remindAt && Date.parse(disposition.remindAt) <= Date.parse(now) && !disposition.remindedAt)
  })
}

function byLatest(a: TaskInboxItem, b: TaskInboxItem): number {
  return b.createdAt.localeCompare(a.createdAt)
}

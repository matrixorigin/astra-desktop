import type { ChatMessage, Conversation, TaskReuseDraft, TaskReuseSource, WorkspaceTaskTemplateInput } from '@shared/types'

export type { TaskReuseDraft } from '@shared/types'

const SECRET = /(?:authorization|bearer\s+\S+|password|passwd|secret|token|api[-_ ]?key|credential|private[-_ ]?key|cookie|-----BEGIN|:\/\/[^/\s]+@|\b(?:sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9_]{12,}|eyJ[a-z0-9_-]{16,}|AKIA[A-Z0-9]{16})|\b[A-Z_][A-Z0-9_]*=)/i
const PRIVATE_PATH = /(?:~\/[^\s]+|\/(?:Users|home|tmp|private|var\/folders)\/[^\s]+|[A-Za-z]:\\(?:Users|Temp)\\[^\s]+)/g
const VERSION = /\bv?\d+\.\d+(?:\.\d+)+(?:[-+][\w.-]+)?\b/g
const ENVIRONMENT = /\b(?:production|staging|development|测试环境|预发环境|生产环境)\b/gi
const MAX_SOURCE_CHARS = 2000
const MAX_STEPS = 12

/** Stable extraction sources are persisted only when the user saves a template. */
function cleanText(value: string, warnings: string[]): string | undefined {
  const safeLines = value.split('\n').filter((line) => {
    if (!SECRET.test(line)) return true
    warnings.push('已排除可能含凭据或令牌的内容。')
    return false
  })
  let text = safeLines.join('\n')
  if (PRIVATE_PATH.test(text)) warnings.push('私人或临时路径已替换为必填变量，请重新选择资源。')
  PRIVATE_PATH.lastIndex = 0
  text = text.replace(PRIVATE_PATH, '{{资源路径}}').replace(VERSION, '{{版本}}').replace(ENVIRONMENT, '{{环境}}').trim()
  return text ? text.slice(0, MAX_SOURCE_CHARS) : undefined
}

function ordinaryRequest(message: ChatMessage): boolean {
  return message.role === 'user' && !message.interjection && !message.guidance && message.status !== 'queued'
}

/**
 * Deterministic extraction from one successful assistant turn. No model call and
 * no execution: only user goals, applied interjections and observed exitCode=0 commands.
 */
export function extractTaskReuseDraft(
  conversation: Pick<Conversation, 'id' | 'workspaceId' | 'title' | 'messages'>,
  sourceMessageId: string,
): TaskReuseDraft {
  const sourceIndex = conversation.messages.findIndex((message) => message.id === sourceMessageId)
  const source = conversation.messages[sourceIndex]
  if (!source || source.role !== 'assistant' || source.status !== 'completed') {
    throw new Error('只能从一个已成功完成的助手轮次提取复用草稿。')
  }
  let previousAssistant = -1
  for (let index = 0; index < sourceIndex; index += 1) {
    if (conversation.messages[index].role === 'assistant') previousAssistant = index
  }
  const turnMessages = conversation.messages.slice(previousAssistant + 1, sourceIndex + 1)
  const warnings: string[] = []
  const sources: TaskReuseSource[] = []
  const requestSteps: string[] = []
  for (const message of turnMessages) {
    const kind = ordinaryRequest(message) ? 'request'
      : message.role === 'user' && message.guidance?.status === 'applied' ? 'applied_interjection'
        : undefined
    if (!kind) continue
    const text = cleanText(message.text, warnings)
    if (!text) continue
    sources.push({ messageId: message.id, kind, text })
    requestSteps.push(`${kind === 'request' ? '目标' : '已采纳补充'}：${text}`)
  }
  const commands = new Set<string>()
  for (const step of source.steps ?? []) {
    // Missing exitCode is deliberately unconfirmed, including legacy snapshots.
    if (step.kind !== 'command' || step.status !== 'completed' || step.exitCode !== 0) continue
    const command = (step.detail ?? step.title).trim()
    if (!command || command.length > 500 || SECRET.test(command) || commands.has(command)) continue
    commands.add(command)
    sources.push({ messageId: source.id, kind: 'verified_command', text: command })
  }
  if (!requestSteps.length && !commands.size) throw new Error('没有可安全复用的已确认目标或可靠成功步骤，请手动新建模板。')
  const steps = [...requestSteps, ...[...commands].map((command) => `已验证命令（执行前重新确认）：\`${command}\``)].slice(0, MAX_STEPS)
  return {
    conversationId: conversation.id,
    workspaceId: conversation.workspaceId,
    sourceMessageId,
    name: `${conversation.title || '成功任务'} · 复用`.slice(0, 80),
    steps: steps.join('\n\n'),
    roles: '',
    access: 'read-only',
    deliverables: '按以上目标重新执行并核对结果；不要复用旧审批、历史结果或一次性附件。',
    sources,
    warnings: [...new Set(warnings)],
  }
}

export function taskReuseTemplate(draft: TaskReuseDraft): WorkspaceTaskTemplateInput {
  return { name: draft.name, steps: draft.steps, roles: draft.roles, access: draft.access, deliverables: draft.deliverables }
}

export function taskReuseRequest(template: WorkspaceTaskTemplateInput): string {
  return [
    `任务：${template.name}`,
    `执行步骤：\n${template.steps}`,
    template.roles && `角色分工：\n${template.roles}`,
    template.access === 'read-only' ? '读写范围：只读取工作区。' : '读写范围：按当前会话权限修改工作区。',
    template.deliverables && `交付要求：\n${template.deliverables}`,
  ].filter(Boolean).join('\n\n')
}

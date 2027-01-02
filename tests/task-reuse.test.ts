import { describe, expect, it } from 'vitest'
import type { ChatMessage, RunStep } from '@shared/types'
import { extractTaskReuseDraft, taskReuseRequest, taskReuseTemplate } from '../src/main/task-reuse'

const at = '2027-01-02T03:00:00.000Z'
function message(input: Partial<ChatMessage> & Pick<ChatMessage, 'id' | 'role' | 'text'>): ChatMessage {
  return { createdAt: at, tools: [], ...input }
}
function command(id: string, detail: string, status: 'completed' | 'failed', exitCode?: number): RunStep {
  return { id, kind: 'command', title: detail, detail, status, exitCode, startedAt: at }
}

describe('successful turn reuse extraction', () => {
  it('keeps only the goal, applied interjections and reliable successful commands', () => {
    const source = message({
      id: 'assistant-done', role: 'assistant', text: '旧结果与密钥不会复制', status: 'completed',
      steps: [
        command('failed', 'pnpm test old', 'failed', 1),
        command('unconfirmed', 'pnpm typecheck', 'completed'),
        command('secret', 'curl -H "Authorization: Bearer secret-token-value"', 'completed', 0),
        command('ok', 'zsh -lic \'pnpm vitest run tests/work.test.ts\'', 'completed', 0),
        command('duplicate', 'zsh -lic \'pnpm vitest run tests/work.test.ts\'', 'completed', 0),
      ],
    })
    const draft = extractTaskReuseDraft({
      id: 'conversation-a', workspaceId: 'workspace-a', title: '回归报告',
      messages: [
        message({ id: 'goal', role: 'user', text: '检查 v1.2.3，在测试环境生成报告' }),
        message({ id: 'applied-a', role: 'user', text: '按模块分类', interjection: true, guidance: { turnId: 'turn', status: 'applied' } }),
        message({ id: 'returned', role: 'user', text: '退回内容不能纳入', interjection: true, guidance: { turnId: 'turn', status: 'returned' } }),
        message({ id: 'unconfirmed', role: 'user', text: '未确认内容不能纳入', interjection: true, guidance: { turnId: 'turn', status: 'unconfirmed' } }),
        message({ id: 'applied-b', role: 'user', text: '临时文件 /tmp/private-report.txt 不要带出', interjection: true, guidance: { turnId: 'turn', status: 'applied' } }),
        source,
      ],
    }, source.id)

    expect(draft.steps).toContain('检查 {{版本}}')
    expect(draft.steps).toContain('按模块分类')
    expect(draft.steps).toContain('{{资源路径}}')
    expect(draft.steps.match(/pnpm vitest run/g)).toHaveLength(1)
    expect(draft.steps).not.toContain('pnpm test old')
    expect(draft.steps).not.toContain('pnpm typecheck')
    expect(draft.steps).not.toContain('退回内容')
    expect(draft.steps).not.toContain('未确认内容')
    expect(draft.steps).not.toContain('/tmp/private-report.txt')
    expect(JSON.stringify(draft)).not.toContain('secret-token-value')
    expect(draft.sources.map((source) => source.kind)).toEqual(['request', 'applied_interjection', 'applied_interjection', 'verified_command'])
    expect(draft.access).toBe('read-only')
    expect(draft.warnings.length).toBeGreaterThan(0)
  })

  it('does not turn a failed or legacy unconfirmed turn into an executable template', () => {
    const conversation = {
      id: 'conversation-a', workspaceId: 'workspace-a', title: '失败轮次',
      messages: [message({ id: 'assistant-failed', role: 'assistant', text: '失败', status: 'failed' })],
    }
    expect(() => extractTaskReuseDraft(conversation, 'assistant-failed')).toThrow('成功完成')
    const legacy = message({ id: 'assistant-legacy', role: 'assistant', text: '', status: 'completed', steps: [command('legacy', 'pnpm test', 'completed')] })
    expect(() => extractTaskReuseDraft({ ...conversation, messages: [legacy] }, legacy.id)).toThrow('没有可安全复用')
  })

  it('builds an editable template and preview without executing anything', () => {
    const source = message({ id: 'done', role: 'assistant', text: '旧结果', status: 'completed', steps: [command('ok', 'pnpm test', 'completed', 0)] })
    const draft = extractTaskReuseDraft({ id: 'c', workspaceId: 'w', title: 't', messages: [source] }, source.id)
    const template = taskReuseTemplate(draft)
    const edited = { ...template, steps: `${template.steps}\n再次使用 {{版本}} 与 {{版本}}` }
    const request = taskReuseRequest(edited)
    expect(request).toContain('pnpm test')
    expect(request).toContain('旧审批')
    expect(request.match(/\{\{版本\}\}/g)).toHaveLength(2)
    expect(source.steps).toHaveLength(1) // extraction and preview did not mutate or rerun the source
  })
})

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { MessageList } from '../src/renderer/MessageList'
import type { ChatMessage, Conversation } from '../src/shared/types'
import { appendTimelineText, finalizeTimeline, recordTimelineInterjection, recordTimelineStep } from '../src/shared/turn-timeline'

function assistant(): ChatMessage {
  return {
    id: 'answer', role: 'assistant', text: '', createdAt: '2027-01-02T00:00:00.000Z',
    status: 'completed', tools: [], steps: [], usage: { input: 10, output: 20 },
  }
}

function append(message: ChatMessage, text: string): void {
  const offset = message.text.length
  message.text += text
  appendTimelineText(message, offset, text)
}

describe('MessageList turn timeline', () => {
  it('renders interjections between progress and keeps one final outcome', () => {
    const response = assistant()
    response.steps!.push({ id: 'tool-1', kind: 'tool', title: '读取文件', status: 'completed', startedAt: response.createdAt })
    const first = { id: 'a', role: 'user' as const, text: '插话 A', createdAt: response.createdAt, tools: [], status: 'completed' as const, guidance: { turnId: 'turn', status: 'applied' as const } }
    const second = { ...first, id: 'b', text: '插话 B' }
    append(response, '进展 1')
    recordTimelineStep(response, 'tool-1')
    recordTimelineInterjection(response, first.id)
    append(response, '进展 2')
    recordTimelineInterjection(response, second.id)
    append(response, '最终答复')
    finalizeTimeline(response)
    const conversation: Conversation = {
      id: 'chat', title: 'Timeline', model: 'test', createdAt: response.createdAt,
      updatedAt: response.createdAt, messages: [first, response, second], source: 'astra',
    }
    const markup = renderToStaticMarkup(createElement(MessageList, {
      conversation, start: 0, end: 3,
      onLoadEarlier: vi.fn(), onLoadLater: vi.fn(), onOpenLink: vi.fn(), onOpenDocument: vi.fn(),
      baseDirectory: '/tmp', onLinkAction: vi.fn(), onEditMessage: vi.fn(), onRegenerateMessage: vi.fn(),
      onBranchMessage: vi.fn(), canRetry: true, onEditQueued: vi.fn(), onCopyQueued: vi.fn(), onCancelQueued: vi.fn(),
    }))
    const order = ['进展 1', '读取文件', '插话 A', '进展 2', '插话 B', '最终答复'].map((text) => markup.indexOf(text))
    expect(order).toEqual([...order].sort((left, right) => left - right))
    expect(order.every((index) => index >= 0)).toBe(true)
    expect(markup.match(/插话 A/g)).toHaveLength(1)
    expect(markup.match(/插话 B/g)).toHaveLength(1)
    expect(markup.match(/message-usage/g)).toHaveLength(1)
    expect(markup.match(/data-message-id="answer"/g)).toHaveLength(1)
  })

  it('keeps one outcome when a completed turn has only tool steps', () => {
    const response = assistant()
    response.steps!.push({ id: 'tool-only', kind: 'tool', title: '仅工具步骤', status: 'completed', startedAt: response.createdAt })
    recordTimelineStep(response, 'tool-only')
    finalizeTimeline(response)
    const conversation: Conversation = {
      id: 'chat', title: 'Tool only', model: 'test', createdAt: response.createdAt,
      updatedAt: response.createdAt, messages: [response], source: 'astra',
    }
    const markup = renderToStaticMarkup(createElement(MessageList, {
      conversation, start: 0, end: 1,
      onLoadEarlier: vi.fn(), onLoadLater: vi.fn(), onOpenLink: vi.fn(), onOpenDocument: vi.fn(),
      baseDirectory: '/tmp', onLinkAction: vi.fn(), onEditMessage: vi.fn(), onRegenerateMessage: vi.fn(),
      onBranchMessage: vi.fn(), canRetry: true, onEditQueued: vi.fn(), onCopyQueued: vi.fn(), onCancelQueued: vi.fn(),
    }))
    expect(markup).toContain('仅工具步骤')
    expect(markup.match(/message-usage/g)).toHaveLength(1)
  })

  it('keeps a legacy assistant response unchanged without a timeline', () => {
    const response = { ...assistant(), text: '旧消息原文', usage: undefined }
    const conversation: Conversation = {
      id: 'chat', title: 'Legacy', model: 'test', createdAt: response.createdAt,
      updatedAt: response.createdAt, messages: [response], source: 'astra',
    }
    const markup = renderToStaticMarkup(createElement(MessageList, {
      conversation, start: 0, end: 1,
      onLoadEarlier: vi.fn(), onLoadLater: vi.fn(), onOpenLink: vi.fn(), onOpenDocument: vi.fn(),
      baseDirectory: '/tmp', onLinkAction: vi.fn(), onEditMessage: vi.fn(), onRegenerateMessage: vi.fn(),
      onBranchMessage: vi.fn(), canRetry: true, onEditQueued: vi.fn(), onCopyQueued: vi.fn(), onCancelQueued: vi.fn(),
    }))
    expect(markup).toContain('旧消息原文')
    expect(markup).not.toContain('turn-timeline')
  })
})

import { describe, expect, it } from 'vitest'
import type { ChatMessage, TurnTimelineFragment } from '../src/shared/types'
import {
  appendTimelineText,
  finalizeTimeline,
  hasUsableTimeline,
  mergeTimelineFragment,
  recordTimelineInterjection,
  recordTimelineStep,
  timelineText,
} from '../src/shared/turn-timeline'
import { groupConsecutiveToolSteps } from '../src/renderer/run-step-groups'

function assistant(): ChatMessage {
  return {
    id: 'answer', role: 'assistant', text: '', createdAt: '2027-01-02T00:00:00.000Z',
    status: 'streaming', tools: [], steps: [],
  }
}

function append(message: ChatMessage, text: string): TurnTimelineFragment | undefined {
  const offset = message.text.length
  message.text += text
  return appendTimelineText(message, offset, text)
}

describe('turn display timeline', () => {
  it('keeps progress, interjections and one final answer in visible receive order', () => {
    const message = assistant()
    const originalMessages = [{ id: 'a', role: 'user' as const }, message, { id: 'b', role: 'user' as const }]
    append(message, '进展 1')
    recordTimelineInterjection(message, 'a')
    append(message, '进展 2')
    recordTimelineInterjection(message, 'b')
    append(message, '结论')
    finalizeTimeline(message)

    expect(message.timeline?.fragments.map((fragment) => [
      fragment.kind,
      fragment.kind === 'text' ? timelineText(message, fragment) : fragment.messageId,
    ])).toEqual([
      ['text', '进展 1'], ['interjection', 'a'], ['text', '进展 2'],
      ['interjection', 'b'], ['text', '结论'],
    ])
    expect(message.timeline?.fragments.filter((fragment) => fragment.id === message.timeline?.finalFragmentId)).toHaveLength(1)
    expect(message.timeline?.finalFragmentId).toBe(message.timeline?.fragments.at(-1)?.id)
    expect(originalMessages.map((entry) => entry.id)).toEqual(['a', 'answer', 'b'])
    expect(message.text).toBe('进展 1进展 2结论')
  })

  it('appends Markdown links and code fences across deltas in the same segment', () => {
    const message = assistant()
    const chunks = ['前', '半 [链', '接](https://example.invalid)\n\n``', '`ts\nconst value', ' = "`";', '\n```\n']
    const fragments = chunks.map((chunk) => append(message, chunk))
    expect(new Set(fragments.map((fragment) => fragment?.id))).toEqual(new Set(['answer:text:0']))
    expect(message.timeline?.fragments).toHaveLength(1)
    expect(message.timeline?.fragments[0]).toMatchObject({ start: 0, end: message.text.length })
    expect(message.text).toBe(chunks.join(''))
  })

  it('deduplicates stable IDs and sorts a late fragment by its recorded sequence', () => {
    const first: TurnTimelineFragment = { id: 'answer:text:0', sequence: 1, kind: 'text', messageId: 'answer', start: 0, end: 3 }
    const third: TurnTimelineFragment = { id: 'answer:interjection:b', sequence: 3, kind: 'interjection', messageId: 'b' }
    const second: TurnTimelineFragment = { id: 'answer:interjection:a', sequence: 2, kind: 'interjection', messageId: 'a' }
    let timeline = mergeTimelineFragment(undefined, first)
    timeline = mergeTimelineFragment(timeline, third)
    timeline = mergeTimelineFragment(timeline, second)
    timeline = mergeTimelineFragment(timeline, { ...first, end: 2 })
    timeline = mergeTimelineFragment(timeline, second)
    expect(timeline.fragments).toEqual([first, second, third])
  })

  it('groups 509 consecutive tools without losing their stable stage identity', () => {
    const message = assistant()
    for (let index = 0; index < 509; index += 1) {
      const id = `tool-${index}`
      message.steps!.push({ id, kind: 'tool', title: id, status: 'completed', startedAt: message.createdAt })
      recordTimelineStep(message, id)
    }
    const stage = message.timeline?.fragments[0]
    expect(stage?.kind).toBe('steps')
    if (stage?.kind !== 'steps') throw new Error('expected a tool stage')
    expect(stage.stepIds).toHaveLength(509)
    const collapsed = groupConsecutiveToolSteps(message.steps!, 3)
    expect(collapsed).toHaveLength(1)
    expect(collapsed[0]).toMatchObject({ type: 'group', id: 'tool-0' })
    expect(collapsed[0].type === 'group' && collapsed[0].steps.map((step) => step.id)).toEqual(['tool-506', 'tool-507', 'tool-508'])
    expect(groupConsecutiveToolSteps(message.steps!)[0]).toMatchObject({ type: 'group', id: 'tool-0' })
  })

  it('keeps legacy text and rejects invalid output ranges instead of guessing', () => {
    const legacy = assistant()
    legacy.text = '旧消息原文'
    expect(hasUsableTimeline(legacy)).toBe(false)
    legacy.timeline = { version: 1, fragments: [{ id: 'bad', sequence: 1, kind: 'text', messageId: 'answer', start: 2, end: 99 }] }
    expect(hasUsableTimeline(legacy)).toBe(false)
  })
})

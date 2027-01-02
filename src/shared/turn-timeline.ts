import type { ChatMessage, TurnTimeline, TurnTimelineFragment } from './types'

function timelineFor(message: ChatMessage): TurnTimeline {
  if (message.timeline?.version !== 1) message.timeline = { version: 1, fragments: [] }
  return message.timeline
}

function nextSequence(timeline: TurnTimeline): number {
  return Math.max(0, ...timeline.fragments.map((fragment) => fragment.sequence)) + 1
}

export function appendTimelineText(message: ChatMessage, offset: number, text: string): TurnTimelineFragment | undefined {
  if (!text || !Number.isSafeInteger(offset) || offset < 0) return undefined
  const timeline = timelineFor(message)
  const last = timeline.fragments.at(-1)
  if (last?.kind === 'text' && last.messageId === message.id && last.end === offset) {
    last.end += text.length
    delete timeline.finalFragmentId
    return last
  }
  const id = `${message.id}:text:${offset}`
  const existing = timeline.fragments.find((fragment) => fragment.id === id)
  if (existing?.kind === 'text') {
    existing.end = Math.max(existing.end, offset + text.length)
    delete timeline.finalFragmentId
    return existing
  }
  const fragment: TurnTimelineFragment = {
    id, sequence: nextSequence(timeline), kind: 'text', messageId: message.id,
    start: offset, end: offset + text.length,
  }
  timeline.fragments.push(fragment)
  delete timeline.finalFragmentId
  return fragment
}

export function recordTimelineStep(message: ChatMessage, stepId: string): TurnTimelineFragment {
  const timeline = timelineFor(message)
  const existing = timeline.fragments.find((fragment) => fragment.kind === 'steps' && fragment.stepIds.includes(stepId))
  if (existing) return existing
  const last = timeline.fragments.at(-1)
  if (last?.kind === 'steps') {
    last.stepIds.push(stepId)
    return last
  }
  const fragment: TurnTimelineFragment = {
    id: `${message.id}:steps:${stepId}`, sequence: nextSequence(timeline), kind: 'steps', stepIds: [stepId],
  }
  timeline.fragments.push(fragment)
  return fragment
}

export function recordTimelineInterjection(message: ChatMessage, interjectionId: string): TurnTimelineFragment {
  const timeline = timelineFor(message)
  const id = `${message.id}:interjection:${interjectionId}`
  const existing = timeline.fragments.find((fragment) => fragment.id === id)
  if (existing) return existing
  const fragment: TurnTimelineFragment = {
    id, sequence: nextSequence(timeline), kind: 'interjection', messageId: interjectionId,
  }
  timeline.fragments.push(fragment)
  return fragment
}

export function finalizeTimeline(message: ChatMessage): void {
  if (message.timeline?.version !== 1) return
  const final = [...message.timeline.fragments].reverse().find((fragment) => fragment.kind === 'text' && fragment.end > fragment.start)
  if (final) message.timeline.finalFragmentId = final.id
}

export function mergeTimelineFragment(
  current: TurnTimeline | undefined,
  incoming: TurnTimelineFragment,
): TurnTimeline {
  const timeline: TurnTimeline = current?.version === 1
    ? { ...current, fragments: current.fragments.map((fragment) => fragment.kind === 'steps' ? { ...fragment, stepIds: [...fragment.stepIds] } : { ...fragment }) }
    : { version: 1, fragments: [] }
  const index = timeline.fragments.findIndex((fragment) => fragment.id === incoming.id)
  if (index < 0) {
    timeline.fragments.push({ ...incoming, ...(incoming.kind === 'steps' ? { stepIds: [...incoming.stepIds] } : {}) })
  } else {
    const existing = timeline.fragments[index]
    if (existing.kind === 'text' && incoming.kind === 'text' && existing.start === incoming.start) {
      timeline.fragments[index] = { ...existing, end: Math.max(existing.end, incoming.end) }
    } else if (existing.kind === 'steps' && incoming.kind === 'steps') {
      timeline.fragments[index] = { ...existing, stepIds: [...new Set([...existing.stepIds, ...incoming.stepIds])] }
    }
  }
  timeline.fragments.sort((left, right) => left.sequence - right.sequence)
  if (timeline.finalFragmentId && !timeline.fragments.some((fragment) => fragment.id === timeline.finalFragmentId)) {
    delete timeline.finalFragmentId
  }
  return timeline
}

export function timelineText(message: ChatMessage, fragment: Extract<TurnTimelineFragment, { kind: 'text' }>): string | undefined {
  if (fragment.messageId !== message.id || !Number.isSafeInteger(fragment.start) || !Number.isSafeInteger(fragment.end)
    || fragment.start < 0 || fragment.end < fragment.start || fragment.end > message.text.length) return undefined
  return message.text.slice(fragment.start, fragment.end)
}

export function hasUsableTimeline(message: ChatMessage): boolean {
  return message.role === 'assistant' && message.timeline?.version === 1 && message.timeline.fragments.length > 0
    && message.timeline.fragments.every((fragment) => fragment.kind !== 'text' || timelineText(message, fragment) !== undefined)
}

import type { SendAction, SendMessageMode } from './types'

export type InterjectionIntent = 'queue' | 'guide' | 'stop' | 'redirect' | 'replace'

export function interjectionIntent(text: string, mode: SendMessageMode): InterjectionIntent {
  if (mode === 'queue') return 'queue'
  if (mode === 'replace') return 'replace'
  if (mode === 'redirect') return 'redirect'
  if (mode === 'guide') return 'guide'
  const input = text.trim()
  if (/^(?:请\s*)?(?:先\s*|立即\s*)?(?:停(?:下|下来|一下)?|停止(?:当前任务)?|别做了|取消当前任务)(?:吧)?[。！!\s]*$|^(?:please\s+)?(?:stop|stop now|cancel the current task)[.!\s]*$/iu.test(input)) return 'stop'
  if (/^(?:请)?(?:立即)?(?:改为|改做|换成|切换到)|^(?:please\s+)?(?:switch to|change direction to)\s/iu.test(input)) return 'redirect'
  if (/^(?:请)?(?:停止当前任务[，、。,:：]+|另开(?:一个)?任务[，、。,:：]+|(?:独立|新的?)任务[:：])\s*\S|^(?:please\s+)?(?:new task\s*:|stop and)\s+\S/iu.test(input)) return 'replace'
  return 'guide'
}

export interface SendPreviewInput {
  text: string
  mode: SendMessageMode
  running: boolean
  canGuide: boolean
  hasAttachments: boolean
  hasReferences: boolean
  reconnecting: boolean
}

export function previewSendAction(input: SendPreviewInput): SendAction {
  if (!input.running) return 'send'
  const intent = interjectionIntent(input.text, input.mode)
  if (intent === 'redirect' || intent === 'replace') return intent
  const contentForcesQueue = input.hasAttachments || input.hasReferences
  if (intent === 'stop' && !contentForcesQueue) return 'stop'
  if (intent === 'guide' && !contentForcesQueue && input.canGuide && !input.reconnecting) return 'guide'
  return 'queue'
}

export function sendActionNeedsConfirmation(_text: string, mode: SendMessageMode, action: SendAction): boolean {
  return mode === 'steer' && (action === 'stop' || action === 'redirect' || action === 'replace')
}

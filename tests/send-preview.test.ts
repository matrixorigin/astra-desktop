import { describe, expect, it } from 'vitest'
import { interjectionIntent, previewSendAction, sendActionNeedsConfirmation, type SendPreviewInput } from '../src/shared/send-preview'

const running: SendPreviewInput = {
  text: '请补充测试',
  mode: 'steer',
  running: true,
  canGuide: true,
  hasAttachments: false,
  hasReferences: false,
  reconnecting: false,
}

describe('send action preview', () => {
  it('requires confirmation for text-inferred redirection but never upgrades an explicit ordinary supplement', () => {
    const text = '换成中文输出，其他步骤保持不变'
    expect(interjectionIntent(text, 'steer')).toBe('redirect')
    const inferred = previewSendAction({ ...running, text })
    expect(inferred).toBe('redirect')
    expect(sendActionNeedsConfirmation(text, 'steer', inferred)).toBe(true)

    expect(previewSendAction({ ...running, text, mode: 'guide' })).toBe('guide')
    expect(sendActionNeedsConfirmation(text, 'guide', 'guide')).toBe(false)
  })

  it('previews attachment and reference fallback, then updates when the attachment is removed', () => {
    expect(previewSendAction({ ...running, hasAttachments: true })).toBe('queue')
    expect(previewSendAction({ ...running, hasReferences: true })).toBe('queue')
    expect(previewSendAction(running)).toBe('guide')
  })

  it('explains queueing for an old CLI or a reconnecting run', () => {
    expect(previewSendAction({ ...running, canGuide: false })).toBe('queue')
    expect(previewSendAction({ ...running, reconnecting: true })).toBe('queue')
  })

  it('honors explicit queue, redirect and replacement without text-based confirmation', () => {
    expect(previewSendAction({ ...running, mode: 'queue' })).toBe('queue')
    expect(previewSendAction({ ...running, mode: 'redirect' })).toBe('redirect')
    expect(previewSendAction({ ...running, mode: 'replace' })).toBe('replace')
    expect(sendActionNeedsConfirmation('换成中文输出', 'redirect', 'redirect')).toBe(false)
    expect(sendActionNeedsConfirmation('另开任务：修复登录', 'replace', 'replace')).toBe(false)
  })

  it('does not label an idle submission as an interruption', () => {
    expect(previewSendAction({ ...running, running: false, text: '换成中文输出', mode: 'redirect' })).toBe('send')
    expect(sendActionNeedsConfirmation('停止', 'steer', 'send')).toBe(false)
  })
})

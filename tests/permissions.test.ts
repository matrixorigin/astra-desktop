import { describe, expect, it } from 'vitest'
import {
  isPermissionExpansion,
  normalizeConversationPermissionPatch,
  normalizePermissionSelection,
  resolvePermissionSnapshot,
  resolveQueuedPermission,
} from '../src/shared/permissions'
import type { Conversation, DesktopSnapshot, Workspace } from '../src/shared/types'

const settings = { permissionMode: 'prompt' } as DesktopSnapshot['settings']
const workspaceA = { id: 'a', permissionMode: 'auto' } as Workspace
const workspaceB = { id: 'b' } as Workspace
const conversationA = { id: 'conversation-a', workspaceId: 'a' } as Conversation
const conversationB = { id: 'conversation-b', workspaceId: 'a' } as Conversation

 describe('scoped permissions', () => {
  it('keeps a session expansion out of global settings and sibling conversations', () => {
    const selected = normalizePermissionSelection({ scope: 'session', mode: 'bypass' })
    conversationA.permissionMode = selected?.mode

    expect(resolvePermissionSnapshot(settings, workspaceA, conversationA)).toEqual({ mode: 'bypass', source: 'session' })
    expect(resolvePermissionSnapshot(settings, workspaceA, conversationB)).toEqual({ mode: 'auto', source: 'workspace' })
    expect(resolvePermissionSnapshot(settings, workspaceB, undefined)).toEqual({ mode: 'prompt', source: 'global' })
    expect(settings.permissionMode).toBe('prompt')
    expect(workspaceA.permissionMode).toBe('auto')
    expect(conversationB.permissionMode).toBeUndefined()
  })

  it('keeps a one-turn override on the message snapshot only and restores inheritance afterwards', () => {
    const turn = normalizePermissionSelection({ scope: 'turn', mode: 'bypass' })
    const snapshot = resolvePermissionSnapshot(settings, workspaceA, conversationA, turn)
    expect(snapshot).toEqual({ mode: 'bypass', source: 'turn' })
    expect(resolvePermissionSnapshot(settings, workspaceA, conversationB)).toEqual({ mode: 'auto', source: 'workspace' })
  })

  it('supports persisted session and workspace values without changing the global default', () => {
    const persisted = JSON.parse(JSON.stringify({ conversationA, workspaceA, settings })) as {
      conversationA: Conversation
      workspaceA: Workspace
      settings: DesktopSnapshot['settings']
    }
    expect(resolvePermissionSnapshot(persisted.settings, persisted.workspaceA, persisted.conversationA).source).toBe('session')
    expect(persisted.settings.permissionMode).toBe('prompt')
    expect(normalizeConversationPermissionPatch({ scope: 'session', mode: undefined })).toEqual({ scope: 'session', mode: undefined })
  })

  it('rejects malformed IPC permission input', () => {
    expect(() => normalizePermissionSelection({ scope: 'workspace', mode: 'bypass' })).toThrow('权限范围数据无效')
    expect(() => normalizePermissionSelection({ scope: 'turn', mode: 'everything' })).toThrow('权限范围数据无效')
    expect(() => normalizeConversationPermissionPatch({ scope: 'session', mode: 'everything' })).toThrow('权限模式无效')
  })
})

describe('queued permission snapshots', () => {
  it('does not expand a queued global permission when defaults later expand', () => {
    const queued = { mode: 'prompt', source: 'global' } as const
    expect(resolveQueuedPermission(queued, { mode: 'bypass', source: 'global' })).toEqual(queued)
  })

  it('applies a later restriction to queued work', () => {
    expect(resolveQueuedPermission(
      { mode: 'auto', source: 'workspace' },
      { mode: 'plan', source: 'workspace' },
    )).toEqual({ mode: 'plan', source: 'workspace' })
  })

  it('retains an explicit one-turn grant while leaving hard-limit enforcement to turn execution', () => {
    expect(resolveQueuedPermission(
      { mode: 'bypass', source: 'turn' },
      { mode: 'prompt', source: 'global' },
    )).toEqual({ mode: 'bypass', source: 'turn' })
  })

  it('orders permission expansion independently of the selected scope', () => {
    expect(isPermissionExpansion('prompt', 'auto')).toBe(true)
    expect(isPermissionExpansion('bypass', 'plan')).toBe(false)
  })
})

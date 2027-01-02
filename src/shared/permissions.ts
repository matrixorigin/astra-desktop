import {
  PERMISSION_MODES,
  type Conversation,
  type ConversationPermissionPatch,
  type DesktopSnapshot,
  type PermissionMode,
  type PermissionSelection,
  type PermissionSnapshot,
  type Workspace,
} from './types'

const PERMISSION_RESTRICTION: Record<PermissionMode, number> = {
  deny: 0,
  plan: 1,
  prompt: 2,
  accept_edits: 3,
  auto: 4,
  bypass: 5,
}

export function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === 'string' && (PERMISSION_MODES as readonly string[]).includes(value)
}

export function normalizePermissionSelection(value: unknown): PermissionSelection | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object') throw new Error('权限范围数据无效。')
  const candidate = value as Partial<PermissionSelection>
  if ((candidate.scope !== 'turn' && candidate.scope !== 'session') || !isPermissionMode(candidate.mode)) {
    throw new Error('权限范围数据无效。')
  }
  return { scope: candidate.scope, mode: candidate.mode }
}

export function normalizeConversationPermissionPatch(value: unknown): ConversationPermissionPatch {
  if (!value || typeof value !== 'object') throw new Error('权限范围数据无效。')
  const candidate = value as Partial<ConversationPermissionPatch>
  if (candidate.scope !== 'session' && candidate.scope !== 'workspace') throw new Error('权限范围数据无效。')
  if (candidate.mode !== undefined && !isPermissionMode(candidate.mode)) throw new Error('权限模式无效。')
  return { scope: candidate.scope, mode: candidate.mode }
}

export function resolvePermissionSnapshot(
  settings: Pick<DesktopSnapshot['settings'], 'permissionMode'>,
  workspace?: Pick<Workspace, 'permissionMode'>,
  conversation?: Pick<Conversation, 'permissionMode'> | null,
  selection?: PermissionSelection,
): PermissionSnapshot {
  if (selection) return { mode: selection.mode, source: selection.scope }
  if (conversation && isPermissionMode(conversation.permissionMode)) {
    return { mode: conversation.permissionMode, source: 'session' }
  }
  if (workspace && isPermissionMode(workspace.permissionMode)) {
    return { mode: workspace.permissionMode, source: 'workspace' }
  }
  return { mode: settings.permissionMode, source: 'global' }
}

/** A queued turn never becomes broader. Later restrictions still apply, except to an explicit one-turn override. */
export function resolveQueuedPermission(
  queued: PermissionSnapshot,
  current: PermissionSnapshot,
): PermissionSnapshot {
  if (queued.source === 'turn') return queued
  return PERMISSION_RESTRICTION[current.mode] < PERMISSION_RESTRICTION[queued.mode] ? current : queued
}

export function isPermissionExpansion(from: PermissionMode, to: PermissionMode): boolean {
  return PERMISSION_RESTRICTION[to] > PERMISSION_RESTRICTION[from]
}

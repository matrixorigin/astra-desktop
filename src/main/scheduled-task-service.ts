import type {
  ScheduledTask,
  ScheduledTaskInput,
  ScheduledTaskPatch,
  ScheduledTaskNotificationDecision,
  ScheduledTaskNotificationPolicy,
  ScheduledTaskPermissionMode,
  ScheduledTaskRun,
  ScheduledTaskRunStatus,
  ScheduledTaskRunTrigger,
} from '@shared/types'
import { normalizeScheduledTaskPermissionMode } from '@shared/types'
import {
  SCHEDULE_APPROVAL_TIMEOUT_MS,
  SCHEDULE_POLL_INTERVAL_MS,
  SCHEDULE_RUN_RETENTION,
  assertValidSchedule,
  coalesceMissedOccurrences,
  nextRunAfter,
  summarizeMissedOccurrences,
} from './task-schedule'
import { evaluateScheduledResult, SCHEDULED_NOTIFICATION_RECEIPT_RETENTION } from './scheduled-result-policy'

export interface ScheduledTaskStoreData {
  scheduledTasks?: ScheduledTask[]
  scheduledRuns?: ScheduledTaskRun[]
  scheduledNotificationReceipts?: string[]
  workspaces: Array<{ id: string; available?: boolean }>
  conversations?: Array<{
    id: string
    scheduledRunId?: string
    messages?: Array<{ role: string; text?: string; status?: string }>
  }>
}

/** Deliberately minimal: DesktopStore and deterministic test stores both fit. */
export interface ScheduledTaskStore {
  getCurrent(): ScheduledTaskStoreData
  save(): Promise<void>
  saveScheduledTask(task: ScheduledTask, previous?: ScheduledTask): Promise<void>
}

export interface ScheduledTaskScope {
  workspaceId: string
  owner?: string
  generation?: string
  allowAuto?: boolean
}

export interface ScheduledTaskClock {
  now(): Date
  setTimeout(callback: () => void, delayMs: number): unknown
  clearTimeout(handle: unknown): void
}

export type ScheduledTaskLauncher = (task: ScheduledTask, run: ScheduledTaskRun) => Promise<void>
export type ScheduledTaskBusyChecker = (workspaceId: string) => boolean | Promise<boolean>

export interface ScheduledTaskRunSettlement {
  status: 'completed' | 'failed' | 'interrupted' | 'skipped'
  summary?: string
  error?: string
  approvalOutcome?: 'allowed_once' | 'denied' | 'timed_out'
  comparison?: unknown
}

/** Extra persisted metadata; the shared run shape remains unchanged. */
export interface ScheduledTaskRunSnapshot extends ScheduledTaskRun {
  taskSnapshot: Readonly<ScheduledTask>
}

export interface ScheduledTaskServiceCallbacks {
  onRunChange?: (run: ScheduledTaskRun) => void
  onApprovalRequired?: (task: ScheduledTask, run: ScheduledTaskRun) => void
  onNotification?: (task: ScheduledTask, run: ScheduledTaskRun, decision: ScheduledTaskNotificationDecision) => void
  onError?: (error: unknown) => void
}

export interface ScheduledTaskServiceOptions {
  store: ScheduledTaskStore
  clock?: ScheduledTaskClock
  launcher: ScheduledTaskLauncher
  busyChecker?: ScheduledTaskBusyChecker
  authScope?: () => { owner?: string; generation?: string } | null
  randomId?: () => string
  callbacks?: ScheduledTaskServiceCallbacks
}

const ACTIVE_STATUSES = new Set<ScheduledTaskRunStatus>(['queued', 'running', 'waiting_approval'])
const TERMINAL_STATUSES = new Set<ScheduledTaskRunStatus>(['completed', 'failed', 'interrupted', 'skipped'])
const PERMISSION_MODES = new Set<ScheduledTaskPermissionMode>(['plan', 'deny', 'prompt', 'auto'])
const EXECUTION_FIELDS = ['name', 'prompt', 'workspaceId', 'model', 'reasoningEffort', 'permissionMode', 'schedule', 'notificationPolicy'] as const
const NOTIFICATION_MODES = new Set(['always', 'changed', 'errors', 'daily_summary'])
const scheduleAutoAuthorization = '请先在对话中手动开启自动审批或完全访问，或者在定时任务界面修改权限。'

const systemClock: ScheduledTaskClock = {
  now: () => new Date(),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function validIso(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

function validTime(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function immutableTaskSnapshot(task: ScheduledTask): Readonly<ScheduledTask> {
  const snapshot = structuredClone(task)
  Object.freeze(snapshot.schedule)
  return Object.freeze(snapshot)
}

/** Runtime guard for untrusted persisted data and IPC-shaped input. */
export function isAlwaysPermissionMode(value: unknown): boolean {
  return value === 'always'
}

export class ScheduledTaskService {
  private readonly clock: ScheduledTaskClock
  private readonly launcher: ScheduledTaskLauncher
  private readonly busyChecker: ScheduledTaskBusyChecker
  private readonly randomId: () => string
  private readonly callbacks: ScheduledTaskServiceCallbacks
  private readonly approvalTimers = new Map<string, unknown>()
  private readonly approvalRunIds = new Map<string, string>()
  private readonly activeRunIds = new Set<string>()
  private activeRunId?: string
  private pollTimer?: unknown
  private started = false
  private operationQueue: Promise<void> = Promise.resolve()

  constructor(private readonly options: ScheduledTaskServiceOptions) {
    this.clock = options.clock ?? systemClock
    this.launcher = options.launcher
    this.randomId = options.randomId ?? (() => crypto.randomUUID())
    this.callbacks = options.callbacks ?? {}
    this.data.scheduledTasks ??= []
    this.data.scheduledRuns ??= []
    this.busyChecker = options.busyChecker ?? ((workspaceId) => {
      const workspace = this.data.workspaces.find((item) => item.id === workspaceId)
      return workspace?.available === false
    })
    this.normalizeLoadedTasks()
    for (const run of this.runs) {
      if (ACTIVE_STATUSES.has(run.status)) this.activeRunIds.add(run.id)
    }
    const active = this.runs.filter((run) => ACTIVE_STATUSES.has(run.status))
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0]
    this.activeRunId = active?.id
  }

  private get data(): ScheduledTaskStoreData {
    return this.options.store.getCurrent()
  }

  private get tasks(): ScheduledTask[] {
    return this.data.scheduledTasks ?? []
  }

  private get runs(): ScheduledTaskRun[] {
    return this.data.scheduledRuns ?? []
  }

  private nowIso(): string {
    return this.clock.now().toISOString()
  }

  private newId(prefix: string): string {
    let id = `${prefix}-${this.randomId()}`
    while (this.tasks.some((task) => isRecord(task) && task.id === id) || this.runs.some((run) => isRecord(run) && run.id === id)) {
      id = `${prefix}-${this.randomId()}`
    }
    return id
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationQueue.then(operation, operation)
    this.operationQueue = result.then(() => undefined, () => undefined)
    return result
  }

  private notifyRun(run: ScheduledTaskRun): void {
    try {
      this.callbacks.onRunChange?.(structuredClone(run))
    } catch (error) {
      this.reportError(error)
    }
  }

  private rememberDecision(run: ScheduledTaskRun, decision: ScheduledTaskNotificationDecision): boolean {
    run.notificationDecisions = [...(run.notificationDecisions ?? []).filter((item) => item.key !== decision.key), decision].slice(-8)
    this.data.scheduledNotificationReceipts ??= []
    if (this.data.scheduledNotificationReceipts.includes(decision.key)) return false
    this.data.scheduledNotificationReceipts.push(decision.key)
    this.data.scheduledNotificationReceipts = this.data.scheduledNotificationReceipts.slice(-SCHEDULED_NOTIFICATION_RECEIPT_RETENTION)
    return decision.deliver
  }

  private emitNotification(task: ScheduledTask, run: ScheduledTaskRun): void {
    const decision = run.notificationDecisions?.at(-1)
    if (!decision?.deliver) return
    try {
      this.callbacks.onNotification?.(structuredClone(task), structuredClone(run), structuredClone(decision))
    } catch (error) {
      this.reportError(error)
    }
  }

  private reportError(error: unknown): void {
    try {
      this.callbacks.onError?.(error)
    } catch {
      // Callbacks must not change scheduler state transitions.
    }
  }

  private requireTask(id: string): ScheduledTask {
    const task = this.tasks.find((item) => item.id === id)
    if (!task) throw new Error(`Scheduled task not found: ${id}`)
    return task
  }

  private checkScope(scope: ScheduledTaskScope): void {
    const auth = this.options.authScope?.()
    if (!auth || auth.owner !== scope.owner || auth.generation !== scope.generation) {
      throw new Error('登录状态已变更，请回到当前会话重试。')
    }
  }

  private requireWorkspace(id: string): void {
    if (!nonEmptyString(id) || !this.data.workspaces.some((workspace) => workspace.id === id)) {
      throw new Error('Scheduled task workspace does not exist.')
    }
  }

  private validateInput(input: ScheduledTaskInput): void {
    if (!isRecord(input)) throw new Error('Scheduled task input must be an object.')
    if (!nonEmptyString(input.name) || !nonEmptyString(input.prompt) || !nonEmptyString(input.model)) {
      throw new Error('Scheduled task name, prompt, and model are required.')
    }
    if (isAlwaysPermissionMode(input.permissionMode)) throw new Error('The always permission mode is not supported.')
    if (!PERMISSION_MODES.has(input.permissionMode)) throw new Error('Invalid scheduled task permission mode.')
    if (input.reasoningEffort !== undefined && !nonEmptyString(input.reasoningEffort)) {
      throw new Error('reasoningEffort must be a non-empty string.')
    }
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new Error('enabled must be a boolean.')
    if (input.clientRequestId !== undefined && (!nonEmptyString(input.clientRequestId) || input.clientRequestId.length > 128)) {
      throw new Error('clientRequestId must be a non-empty string no longer than 128 characters.')
    }
    if (input.notificationPolicy !== undefined) this.validateNotificationPolicy(input.notificationPolicy)
    assertValidSchedule(input.schedule)
    this.requireWorkspace(input.workspaceId)
  }

  private validateNotificationPolicy(policy: ScheduledTaskNotificationPolicy): void {
    if (!isRecord(policy) || !NOTIFICATION_MODES.has(policy.mode)) throw new Error('Invalid scheduled task notification mode.')
    if (policy.comparisonFields !== undefined && (!Array.isArray(policy.comparisonFields) || policy.comparisonFields.length > 32
      || policy.comparisonFields.some((field) => !nonEmptyString(field) || field.length > 128))) {
      throw new Error('comparisonFields must contain at most 32 non-empty field names.')
    }
    if (policy.mode === 'daily_summary' && !validTime(policy.dailyTime)) {
      throw new Error('daily_summary requires dailyTime in HH:mm format.')
    }
  }

  private normalizeLoadedTasks(): void {
    const seen = new Set<string>()
    for (const [index, raw] of (this.data.scheduledTasks ?? []).entries()) {
      const task = (isRecord(raw) ? raw : {}) as unknown as ScheduledTask
      let error: string | undefined
      if (!nonEmptyString(task.id)) {
        task.id = this.newId('task')
        error = 'Loaded task has no valid id.'
      } else if (seen.has(task.id)) {
        error = 'Loaded task has a duplicate id.'
      }
      seen.add(task.id)
      if (
        !nonEmptyString(task.name)
        || !nonEmptyString(task.prompt)
        || !nonEmptyString(task.workspaceId)
        || !nonEmptyString(task.model)
        || !PERMISSION_MODES.has(task.permissionMode)
        || typeof task.enabled !== 'boolean'
        || !(validIso(task.nextRunAt) || (task.schedule?.kind === 'once' && task.nextRunAt === null))
        || !validIso(task.createdAt)
        || !validIso(task.updatedAt)
      ) {
        error ??= 'Loaded task is malformed.'
      }
      const scheduleError = validateLoadedSchedule(task.schedule)
      if (scheduleError) error = scheduleError
      if (error) {
        task.enabled = false
        task.lastError = error
        task.updatedAt = this.nowIso()
      }
      task.permissionMode = normalizeScheduledTaskPermissionMode(task.permissionMode)
      // Preserve array identity: DesktopStore owns persistence and replacements.
      this.tasks[index] = task
    }
  }

  private retainRuns(): void {
    const byTask = new Map<string, ScheduledTaskRun[]>()
    for (const run of this.runs) {
      if (!TERMINAL_STATUSES.has(run.status)) continue
      const list = byTask.get(run.taskId) ?? []
      list.push(run)
      byTask.set(run.taskId, list)
    }
    const keep = new Set<string>()
    for (const list of byTask.values()) {
      list.sort((a, b) => {
        const aTime = Date.parse(a.finishedAt ?? a.createdAt)
        const bTime = Date.parse(b.finishedAt ?? b.createdAt)
        return bTime - aTime || b.id.localeCompare(a.id)
      })
      for (const run of list.slice(0, SCHEDULE_RUN_RETENTION)) keep.add(run.id)
    }
    const retained = this.runs.filter((run) => ACTIVE_STATUSES.has(run.status) || keep.has(run.id))
    retained.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    this.data.scheduledRuns = retained
  }

  private async save(): Promise<void> {
    this.retainRuns()
    await this.options.store.save()
  }

  private async saveTask(task: ScheduledTask, previous?: ScheduledTask): Promise<void> {
    this.retainRuns()
    await this.options.store.saveScheduledTask(task, previous)
  }

  listTasks(scope?: ScheduledTaskScope): ScheduledTask[] {
    if (scope) this.checkScope(scope)
    return structuredClone(scope
      ? this.tasks.filter((task) => task.workspaceId === scope.workspaceId && task.moiOwner === scope.owner)
      : this.tasks)
  }

  listRuns(taskId?: string): ScheduledTaskRun[] {
    return structuredClone(this.runs.filter((run) => taskId === undefined || run.taskId === taskId))
  }

  async create(input: ScheduledTaskInput, moiOwner?: string, scope?: ScheduledTaskScope): Promise<ScheduledTask> {
    return this.enqueue(async () => {
      if (scope) this.checkScope(scope)
      this.validateInput(input)
      const permissionMode = normalizeScheduledTaskPermissionMode(input.permissionMode)
      if (scope && !scope.allowAuto && permissionMode === 'auto') throw new Error(scheduleAutoAuthorization)
      if (input.clientRequestId) {
        const duplicate = this.tasks.find((item) => item.clientRequestId === input.clientRequestId && item.moiOwner === moiOwner)
        if (duplicate) {
          if (duplicate.prompt !== input.prompt || duplicate.workspaceId !== input.workspaceId
            || JSON.stringify(duplicate.schedule) !== JSON.stringify(input.schedule)) {
            throw new Error('clientRequestId was already used for a different scheduled task.')
          }
          return structuredClone(duplicate)
        }
      }
      const now = this.nowIso()
      const task: ScheduledTask = {
        id: this.newId('task'),
        name: input.name.trim(),
        prompt: input.prompt,
        workspaceId: input.workspaceId,
        model: input.model,
        ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
        permissionMode,
        schedule: structuredClone(input.schedule),
        enabled: input.enabled ?? true,
        nextRunAt: nextRunAfter(input.schedule, now),
        createdAt: now,
        updatedAt: now,
        moiOwner,
        ...(input.sourceMessageId ? { sourceMessageId: input.sourceMessageId } : {}),
        ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
        ...(input.notificationPolicy ? { notificationPolicy: structuredClone(input.notificationPolicy) } : {}),
      }
      await this.saveTask(task)
      return structuredClone(task)
    })
  }

  async update(id: string, patch: ScheduledTaskPatch, scope?: ScheduledTaskScope): Promise<ScheduledTask> {
    return this.enqueue(async () => {
      if (scope) this.checkScope(scope)
      const task = this.requireTask(id)
      if (scope && (task.workspaceId !== scope.workspaceId || task.moiOwner !== scope.owner)) {
        throw new Error('该定时任务不属于当前工作区或账号。')
      }
      if (!isRecord(patch)) throw new Error('Scheduled task patch must be an object.')
      const permissionMode = normalizeScheduledTaskPermissionMode(patch.permissionMode ?? task.permissionMode)
      if (scope && !scope.allowAuto && permissionMode === 'auto'
        && (patch.permissionMode !== undefined || patch.prompt !== undefined || patch.schedule !== undefined || patch.enabled === true)) {
        throw new Error(scheduleAutoAuthorization)
      }
      if (this.runs.some((run) => run.taskId === id && ACTIVE_STATUSES.has(run.status))) {
        if (EXECUTION_FIELDS.some((field) => Object.prototype.hasOwnProperty.call(patch, field))) {
          throw new Error('Cannot edit task execution fields while it has an active run.')
        }
      }
      const next: ScheduledTaskInput = {
        name: patch.name ?? task.name,
        prompt: patch.prompt ?? task.prompt,
        workspaceId: patch.workspaceId ?? task.workspaceId,
        model: patch.model ?? task.model,
        ...(patch.reasoningEffort === undefined && task.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: patch.reasoningEffort ?? task.reasoningEffort }),
        permissionMode,
        schedule: patch.schedule ?? task.schedule,
        enabled: patch.enabled ?? task.enabled,
        ...(patch.clientRequestId ?? task.clientRequestId ? { clientRequestId: patch.clientRequestId ?? task.clientRequestId } : {}),
        ...(patch.sourceMessageId ?? task.sourceMessageId ? { sourceMessageId: patch.sourceMessageId ?? task.sourceMessageId } : {}),
        ...(patch.notificationPolicy ?? task.notificationPolicy ? { notificationPolicy: patch.notificationPolicy ?? task.notificationPolicy } : {}),
      }
      this.validateInput(next)
      const updated = { ...task, ...next, enabled: next.enabled ?? task.enabled, updatedAt: this.nowIso() }
      if (patch.schedule !== undefined || patch.enabled === true) {
        updated.nextRunAt = nextRunAfter(updated.schedule, updated.updatedAt)
        delete updated.missedOnce
      }
      if (patch.prompt !== undefined || patch.workspaceId !== undefined || patch.notificationPolicy?.comparisonFields !== undefined) {
        // Comparison scope changed: a new success must explicitly establish a fresh baseline.
        delete updated.comparisonBaseline
        delete updated.consecutiveFailure
      }
      delete updated.lastError
      await this.saveTask(updated, task)
      return structuredClone(updated)
    })
  }

  async setEnabled(id: string, enabled: boolean): Promise<ScheduledTask> {
    return this.enqueue(async () => {
      if (typeof enabled !== 'boolean') throw new Error('enabled must be a boolean.')
      const task = this.requireTask(id)
      const updated = { ...task, enabled, updatedAt: this.nowIso() }
      if (enabled) {
        assertValidSchedule(task.schedule)
        updated.nextRunAt = nextRunAfter(task.schedule, updated.updatedAt)
      }
      delete updated.lastError
      await this.saveTask(updated, task)
      return structuredClone(updated)
    })
  }

  async delete(id: string): Promise<void> {
    return this.enqueue(async () => {
      const task = this.requireTask(id)
      if (this.runs.some((run) => run.taskId === id && ACTIVE_STATUSES.has(run.status))) {
        throw new Error('Cannot delete a scheduled task with an active run.')
      }
      this.data.scheduledTasks = this.tasks.filter((item) => item.id !== task.id)
      this.data.scheduledRuns = this.runs.filter((run) => run.taskId !== id)
      await this.options.store.save()
    })
  }

  async runNow(id: string): Promise<ScheduledTaskRun> {
    return this.enqueue(async () => {
      const task = this.requireTask(id)
      const scope = this.options.authScope?.()
      if (scope === null || (scope && task.moiOwner !== scope.owner)) throw new Error('定时任务不属于当前 MOI 账号。')
      this.requireWorkspace(task.workspaceId)
      const scheduledFor = task.schedule.kind === 'once' ? new Date(task.schedule.at).toISOString() : undefined
      const existing = scheduledFor ? this.runs.find((run) => run.taskId === task.id && run.scheduledFor === scheduledFor) : undefined
      if (existing) return structuredClone(existing)
      if (task.schedule.kind === 'once' && task.nextRunAt === null) throw new Error('This one-time occurrence was already consumed.')
      if (this.activeRunId) throw new Error('Another scheduled task run is already active.')
      let busy = false
      try {
        busy = await this.busyChecker(task.workspaceId)
      } catch (error) {
        throw new Error(`Workspace availability check failed: ${errorMessage(error)}`)
      }
      if (busy) throw new Error('Workspace is busy; wait for the current task to finish.')
      const now = this.nowIso()
      const { run } = this.reserveOccurrence(task, 'manual', scheduledFor, now, scope?.generation)
      try {
        await this.save() // The occurrence and queued run are durable before any side effect.
      } catch (error) {
        this.rollbackReservation(task, run)
        throw error
      }
      this.notifyRun(run)
      if (task.schedule.kind === 'once' && task.schedule.action === 'remind') {
        await this.finishRun(run.id, { status: 'completed', summary: task.prompt })
      } else if (task.permissionMode === 'deny') {
        await this.finishRun(run.id, {
          status: 'skipped',
          error: 'Execution denied by the task permission mode.',
          approvalOutcome: 'denied',
        })
      } else {
        void this.launch(run)
      }
      return structuredClone(this.runs.find((item) => item.id === run.id) ?? run)
    })
  }

  async tick(): Promise<void> {
    return this.enqueue(async () => {
      const now = this.clock.now()
      const nowIso = now.toISOString()
      const due = this.tasks.filter((task) => task.enabled && task.nextRunAt !== null && Date.parse(task.nextRunAt) <= now.getTime())
        .sort((a, b) => Date.parse(a.nextRunAt!) - Date.parse(b.nextRunAt!))
      for (const task of due) {
        if (this.activeRunId) break
        const scope = this.options.authScope?.()
        if (scope === null || (scope && task.moiOwner !== scope.owner)) continue
        if (this.runs.some((run) => run.taskId === task.id && ACTIVE_STATUSES.has(run.status))) continue
        assertValidSchedule(task.schedule)
        if (task.schedule.kind === 'once') {
          if (await this.tickOnce(task, now, scope?.generation)) break
          continue
        }
        const cursor = Date.parse(task.nextRunAt!)
        if (!Number.isFinite(cursor)) continue
        const missed = summarizeMissedOccurrences(task.schedule, new Date(cursor - 1), now)
        if (!missed.count || !missed.last) continue
        const slot = coalesceMissedOccurrences(missed, now)
        task.nextRunAt = nextRunAfter(task.schedule, now)
        task.updatedAt = nowIso
        if (!slot.scheduledFor) continue
        if (this.runs.some((run) => run.taskId === task.id && run.scheduledFor === slot.scheduledFor)) {
          await this.save()
          continue
        }

        let busy = false
        let busyError = ''
        try {
          busy = await this.busyChecker(task.workspaceId)
        } catch (error) {
          busy = true
          busyError = `Workspace availability check failed: ${errorMessage(error)}`
        }
        const workspaceExists = this.data.workspaces.some((workspace) => workspace.id === task.workspaceId)
        if (slot.action === 'skip' || busy || !workspaceExists || task.permissionMode === 'deny') {
          const { run: skipped, existing } = this.reserveOccurrence(
            task, missed.count > 1 ? 'catch_up' : 'scheduled', slot.scheduledFor, nowIso, scope?.generation, slot.missedCount,
          )
          if (existing) continue
          skipped.status = 'skipped'
          skipped.finishedAt = nowIso
          skipped.error = !workspaceExists
            ? 'Scheduled task workspace does not exist.'
            : busy
              ? busyError || 'Workspace is busy; the due slot was skipped.'
              : task.permissionMode === 'deny'
                ? 'Execution denied by the task permission mode.'
                : 'All missed occurrences are older than the 24-hour catch-up window.'
          if (!busy && workspaceExists && task.permissionMode === 'deny') skipped.approvalOutcome = 'denied'
          this.release(skipped.id)
          await this.save()
          this.notifyRun(skipped)
          continue
        }

        const trigger: ScheduledTaskRunTrigger = slot.scheduledFor === nowIso ? 'scheduled' : 'catch_up'
        const { run, existing } = this.reserveOccurrence(task, trigger, slot.scheduledFor, nowIso, scope?.generation, slot.missedCount)
        if (existing) continue
        try {
          await this.save()
        } catch (error) {
          this.rollbackReservation(task, run)
          throw error
        }
        this.notifyRun(run)
        void this.launch(run)
        break
      }
    })
  }

  private async tickOnce(task: ScheduledTask, now: Date, moiGeneration?: string): Promise<boolean> {
    if (task.schedule.kind !== 'once') return false
    const schedule = task.schedule
    const scheduledFor = new Date(schedule.at).toISOString()
    const nowIso = now.toISOString()
    const late = now.getTime() - Date.parse(scheduledFor) > SCHEDULE_POLL_INTERVAL_MS
    const windowMs = (schedule.catchUpWindowMinutes ?? 1440) * 60_000
    const outsideWindow = late && now.getTime() - Date.parse(scheduledFor) > windowMs
    const needsConfirmation = late && schedule.missedPolicy === 'ask'
    const shouldSkip = late && (schedule.missedPolicy === 'skip' || (schedule.missedPolicy === 'catch_up' && outsideWindow))
    const trigger: ScheduledTaskRunTrigger = late ? 'catch_up' : 'scheduled'

    if (!needsConfirmation && !shouldSkip && schedule.action === 'execute') {
      const workspaceExists = this.data.workspaces.some((workspace) => workspace.id === task.workspaceId)
      let busy = !workspaceExists
      try {
        if (workspaceExists) busy = await this.busyChecker(task.workspaceId)
      } catch {
        busy = true
      }
      if (busy || task.permissionMode === 'deny') {
        const { run, existing } = this.reserveOccurrence(task, trigger, scheduledFor, nowIso, moiGeneration, late ? 1 : undefined)
        if (existing) return false
        this.release(run.id)
        await this.finishRun(run.id, {
          status: 'skipped',
          error: !workspaceExists ? 'Scheduled task workspace does not exist.'
            : task.permissionMode === 'deny' ? 'Execution denied by the task permission mode.'
              : 'Workspace is busy; the one-time occurrence was skipped.',
          ...(task.permissionMode === 'deny' ? { approvalOutcome: 'denied' as const } : {}),
        })
        return false
      }
    }

    const { run, existing } = this.reserveOccurrence(task, trigger, scheduledFor, nowIso, moiGeneration, late ? 1 : undefined)
    if (existing) {
      task.nextRunAt = null
      task.enabled = false
      await this.save()
      return false
    }
    if (needsConfirmation) {
      run.status = 'skipped'
      run.finishedAt = nowIso
      run.resolutionRequired = true
      run.error = outsideWindow ? 'The catch-up window expired; explicit confirmation is required.' : 'The occurrence was missed; explicit confirmation is required.'
      task.missedOnce = { scheduledFor, detectedAt: nowIso, runId: run.id }
      const deliver = this.rememberDecision(run, {
        key: `scheduled-run:${run.id}:missed`, deliver: true, banner: true, sound: true, unread: true,
        reason: run.error, createdAt: nowIso,
      })
      this.release(run.id)
      await this.save()
      this.notifyRun(run)
      if (deliver) this.emitNotification(task, run)
      return false
    }
    try {
      await this.save()
    } catch (error) {
      this.rollbackReservation(task, run)
      throw error
    }
    this.notifyRun(run)
    if (shouldSkip) await this.finishRun(run.id, { status: 'skipped', error: 'The missed one-time occurrence was skipped by policy.' })
    else if (schedule.action === 'remind') await this.finishRun(run.id, { status: 'completed', summary: task.prompt })
    else {
      void this.launch(run)
      return true
    }
    return false
  }

  /** Single reservation path for scheduled, catch-up and manual occurrences. */
  private reserveOccurrence(
    task: ScheduledTask,
    trigger: ScheduledTaskRunTrigger,
    scheduledFor: string | undefined,
    now: string,
    moiGeneration?: string,
    missedCount?: number,
  ): { run: ScheduledTaskRunSnapshot; existing?: ScheduledTaskRun } {
    const existing = scheduledFor
      ? this.runs.find((run) => run.taskId === task.id && run.scheduledFor === scheduledFor)
      : undefined
    if (existing) return { run: existing as ScheduledTaskRunSnapshot, existing }
    const run = this.makeRun(task, trigger, scheduledFor, now, moiGeneration, missedCount)
    if (task.schedule.kind === 'once') {
      task.nextRunAt = null
      task.enabled = false
      task.updatedAt = now
      delete task.missedOnce
      run.submissionState = task.schedule.action === 'execute' ? 'queued' : undefined
    }
    this.reserve(run)
    this.runs.push(run)
    return { run }
  }

  private rollbackReservation(task: ScheduledTask, run: ScheduledTaskRun): void {
    this.release(run.id)
    const index = this.runs.indexOf(run)
    if (index >= 0) this.runs.splice(index, 1)
    if (task.schedule.kind === 'once' && !this.runs.some((item) => item.taskId === task.id && item.scheduledFor === run.scheduledFor)) {
      task.nextRunAt = new Date(task.schedule.at).toISOString()
      task.enabled = true
    }
  }

  private makeRun(
    task: ScheduledTask,
    trigger: ScheduledTaskRunTrigger,
    scheduledFor: string | undefined,
    now: string,
    moiGeneration?: string,
    missedCount?: number,
  ): ScheduledTaskRunSnapshot {
    return {
      id: this.newId('run'),
      taskId: task.id,
      workspaceId: task.workspaceId,
      model: task.model,
      ...(task.reasoningEffort === undefined ? {} : { reasoningEffort: task.reasoningEffort }),
      permissionMode: task.permissionMode,
      trigger,
      ...(scheduledFor === undefined ? {} : { scheduledFor }),
      ...(missedCount === undefined ? {} : { missedCount }),
      status: 'queued',
      createdAt: now,
      moiGeneration,
      taskSnapshot: immutableTaskSnapshot(task),
    }
  }

  private reserve(run: ScheduledTaskRun): void {
    this.activeRunIds.add(run.id)
    this.activeRunId = run.id
  }

  private release(runId: string): void {
    this.clearApprovalTimer(runId)
    this.activeRunIds.delete(runId)
    if (this.activeRunId === runId) this.activeRunId = undefined
  }

  private async launch(initialRun: ScheduledTaskRun): Promise<void> {
    const run = this.runs.find((item) => item.id === initialRun.id)
    const task = this.tasks.find((item) => item.id === initialRun.taskId)
    if (!run || !task || !ACTIVE_STATUSES.has(run.status)) return
    const snapshot = (run as ScheduledTaskRunSnapshot).taskSnapshot
    if (!snapshot) {
      await this.settle(run.id, { status: 'failed', error: 'Run execution snapshot is missing.' })
      return
    }
    run.status = 'running'
    run.startedAt = this.nowIso()
    task.lastRunAt = run.startedAt
    try {
      await this.save()
    } catch (error) {
      await this.settle(run.id, { status: 'failed', error: errorMessage(error) }).catch(() => undefined)
      return
    }
    if (!ACTIVE_STATUSES.has(run.status)) return
    this.notifyRun(run)
    try {
      await this.launcher(immutableTaskSnapshot(snapshot), structuredClone(run))
      if (ACTIVE_STATUSES.has(run.status)) await this.settle(run.id, { status: 'completed' })
    } catch (error) {
      if (ACTIVE_STATUSES.has(run.status)) {
        // A transport error cannot prove that Astra did not accept a one-time submission.
        if (task.schedule.kind === 'once' && task.schedule.action === 'execute') run.submissionState = 'unknown'
        await this.settle(run.id, { status: 'failed', error: errorMessage(error) }).catch(() => undefined)
      }
    }
  }

  async settle(runId: string, settlement: ScheduledTaskRunSettlement): Promise<ScheduledTaskRun> {
    return this.enqueue(() => this.finishRun(runId, settlement))
  }

  private async finishRun(runId: string, settlement: ScheduledTaskRunSettlement): Promise<ScheduledTaskRun> {
    const run = this.runs.find((item) => item.id === runId)
    if (!run) throw new Error(`Scheduled run not found: ${runId}`)
    if (TERMINAL_STATUSES.has(run.status)) return structuredClone(run)
    if (!TERMINAL_STATUSES.has(settlement.status)) throw new Error('Invalid terminal run status.')
    const task = this.tasks.find((item) => item.id === run.taskId)
    const now = this.nowIso()
    run.status = settlement.status
    run.finishedAt = now
    if (settlement.summary !== undefined) run.summary = settlement.summary
    if (settlement.error !== undefined) run.error = settlement.error
    if (settlement.approvalOutcome !== undefined) run.approvalOutcome = settlement.approvalOutcome
    if (task) {
      task.lastRunAt ??= run.startedAt ?? now
      if (run.status === 'failed' || run.status === 'interrupted') task.lastError = run.error ?? run.status
      else delete task.lastError
      if (task.schedule.kind === 'once') {
        task.nextRunAt = null
        task.enabled = false
        delete task.missedOnce
      }
      const evaluation = evaluateScheduledResult({ task, run, status: settlement.status, error: settlement.error, comparison: settlement.comparison, now })
      if (evaluation.comparison) run.comparison = evaluation.comparison
      run.comparisonResult = evaluation.comparisonResult
      if (evaluation.baseline) task.comparisonBaseline = evaluation.baseline
      else delete task.comparisonBaseline
      if (evaluation.consecutiveFailure) task.consecutiveFailure = evaluation.consecutiveFailure
      else delete task.consecutiveFailure
      this.rememberDecision(run, evaluation.notification)
    }
    await this.save()
    this.release(runId)
    this.notifyRun(run)
    if (task) this.emitNotification(task, run)
    return structuredClone(run)
  }

  async resolveMissedOnce(runId: string, action: 'run' | 'skip'): Promise<ScheduledTaskRun> {
    return this.enqueue(async () => {
      const run = this.runs.find((item) => item.id === runId && item.resolutionRequired)
      if (!run) throw new Error('No missed one-time occurrence is awaiting confirmation.')
      const task = this.requireTask(run.taskId)
      if (task.schedule.kind !== 'once') throw new Error('Only a one-time occurrence can be resolved here.')
      const scope = this.options.authScope?.()
      if (scope === null || (scope && task.moiOwner !== scope.owner)) throw new Error('定时任务不属于当前 MOI 账号。')
      if (action !== 'run' && action !== 'skip') throw new Error('Missed occurrence action must be run or skip.')
      if (action === 'run') {
        if (this.activeRunId) throw new Error('Another scheduled task run is already active.')
        this.requireWorkspace(task.workspaceId)
        if (await this.busyChecker(task.workspaceId)) throw new Error('Workspace is busy; wait for the current task to finish.')
      }
      run.resolutionRequired = undefined
      delete task.missedOnce
      if (action === 'skip') {
        run.error = 'The missed one-time occurrence was skipped by the user.'
        await this.save()
        this.notifyRun(run)
        return structuredClone(run)
      }
      run.status = 'queued'
      run.finishedAt = undefined
      run.error = undefined
      this.reserve(run)
      await this.save()
      this.notifyRun(run)
      if (task.schedule.action === 'remind') await this.finishRun(run.id, { status: 'completed', summary: task.prompt })
      else void this.launch(run)
      return structuredClone(run)
    })
  }

  async noteApproval(approval: string | { id?: string; scheduledRunId?: string }): Promise<ScheduledTaskRun> {
    return this.enqueue(async () => {
      const runId = typeof approval === 'string' ? approval : approval.scheduledRunId
      if (!runId) throw new Error('Approval is not linked to a scheduled run.')
      const run = this.runs.find((item) => item.id === runId)
      if (!run) throw new Error(`Scheduled run not found: ${runId}`)
      if (typeof approval !== 'string' && approval.id) this.approvalRunIds.set(approval.id, runId)
      if (run.trigger === 'manual' || (run.permissionMode !== 'prompt' && run.permissionMode !== 'auto')) {
        throw new Error('This run does not use scheduled approval handling.')
      }
      if (TERMINAL_STATUSES.has(run.status)) return structuredClone(run)
      if (run.status !== 'running' && run.status !== 'queued' && run.status !== 'waiting_approval') {
        throw new Error('Approval can only be noted for an active run.')
      }
      this.clearApprovalTimer(runId)
      run.status = 'waiting_approval'
      const task = this.tasks.find((item) => item.id === run.taskId)
      const deliver = this.rememberDecision(run, {
        key: `scheduled-run:${run.id}:approval`, deliver: true, banner: true, sound: true, unread: true,
        reason: '审批需要人工响应，不受普通结果通知策略过滤。', createdAt: this.nowIso(),
      })
      await this.save()
      const timer = this.clock.setTimeout(() => {
        this.approvalTimers.delete(runId)
        void this.settle(runId, {
          status: 'failed',
          error: 'Scheduled approval timed out after 120 seconds.',
          approvalOutcome: 'timed_out',
        }).catch((error) => this.reportError(error))
      }, SCHEDULE_APPROVAL_TIMEOUT_MS)
      this.approvalTimers.set(runId, timer)
      this.notifyRun(run)
      if (task) {
        try {
          this.callbacks.onApprovalRequired?.(structuredClone(task), structuredClone(run))
        } catch (error) {
          this.reportError(error)
        }
        if (deliver) this.emitNotification(task, run)
      }
      return structuredClone(run)
    })
  }

  async clearApproval(
    approvalOrRunId: string | { id?: string; scheduledRunId?: string },
    outcome?: 'allowed_once' | 'denied' | 'closed',
  ): Promise<ScheduledTaskRun | undefined> {
    return this.enqueue(async () => {
      const resolvedRunId = typeof approvalOrRunId === 'string'
        ? (this.runs.some((run) => run.id === approvalOrRunId) ? approvalOrRunId : this.approvalRunIds.get(approvalOrRunId))
        : approvalOrRunId.scheduledRunId ?? (approvalOrRunId.id ? this.approvalRunIds.get(approvalOrRunId.id) : undefined)
      if (typeof approvalOrRunId !== 'string' && approvalOrRunId.id) {
        this.approvalRunIds.delete(approvalOrRunId.id)
      } else if (typeof approvalOrRunId === 'string') {
        this.approvalRunIds.delete(approvalOrRunId)
      }
      if (!resolvedRunId) return undefined
      const run = this.runs.find((item) => item.id === resolvedRunId)
      if (outcome === 'closed') {
        // A different prompt for this run can already have arrived.
        if ([...this.approvalRunIds.values()].includes(resolvedRunId)) return structuredClone(run)
        this.clearApprovalTimer(resolvedRunId)
        if (run?.status === 'waiting_approval') {
          run.status = 'running'
          await this.save()
          this.notifyRun(run)
        }
        return structuredClone(run)
      }
      this.clearApprovalTimer(resolvedRunId)
      if (run && outcome && ACTIVE_STATUSES.has(run.status)) {
        run.approvalOutcome = outcome
        await this.save()
      }
      return structuredClone(run)
    })
  }

  private clearApprovalTimer(runId: string): void {
    const timer = this.approvalTimers.get(runId)
    if (timer !== undefined) this.clock.clearTimeout(timer)
    this.approvalTimers.delete(runId)
  }

  async settleConversation(
    conversationId: string,
    outcome?: 'completed' | 'failed' | 'interrupted',
    summary?: string,
    error?: string,
  ): Promise<ScheduledTaskRun | undefined> {
    return this.enqueue(async () => {
      const conversation = this.data.conversations?.find((item) => item.id === conversationId)
      const run = this.runs.find((item) => item.id === conversation?.scheduledRunId)
        ?? this.runs.find((item) => item.conversationId === conversationId && ACTIVE_STATUSES.has(item.status))
      if (!run) return undefined
      let conversationLinked = false
      if (!run.conversationId) {
        run.conversationId = conversationId
        conversationLinked = true
      }
      let status = outcome
      let detail = summary
      let failure = error
      if (!status && conversation?.messages) {
        const messages = conversation.messages.filter((message) => message.role === 'assistant')
        const last = messages.at(-1)
        if (last?.status === 'failed') status = 'failed'
        else if (last?.status === 'interrupted') status = 'interrupted'
        else if (last?.status === 'completed') status = 'completed'
        if (status) detail ??= last?.text
      }
      if (!status) {
        if (conversationLinked) await this.save()
        return structuredClone(run)
      }
      if (status === 'failed' && !failure) failure = 'Scheduled conversation failed.'
      if (status === 'interrupted' && !failure) failure = 'Scheduled conversation was interrupted.'
      return this.finishRun(run.id, { status, summary: detail, error: failure })
    })
  }

  async cancelRun(runId: string): Promise<ScheduledTaskRun> {
    return this.settle(runId, { status: 'interrupted', error: 'Cancelled by user.' })
  }

  async reconcile(): Promise<void> {
    return this.enqueue(async () => {
      this.normalizeLoadedTasks()
      const now = this.nowIso()
      for (const run of this.runs) {
        if (!ACTIVE_STATUSES.has(run.status)) continue
        run.status = 'interrupted'
        run.finishedAt = now
        run.error = 'Run was interrupted by application restart or reconciliation.'
        const task = this.tasks.find((item) => item.id === run.taskId)
        if (task) {
          task.lastRunAt ??= run.startedAt ?? now
          task.lastError = run.error
        }
        this.release(run.id)
        this.notifyRun(run)
      }
      this.activeRunId = undefined
      this.activeRunIds.clear()
      await this.save()
    })
  }

  private armPollTimer(): void {
    if (!this.started) return
    this.pollTimer = this.clock.setTimeout(() => {
      this.pollTimer = undefined
      void this.tick()
        .catch((error) => this.reportError(error))
        .finally(() => this.armPollTimer())
    }, SCHEDULE_POLL_INTERVAL_MS)
  }

  async start(): Promise<void> {
    if (this.started) return
    await this.reconcile()
    await this.enqueue(async () => {
      if (this.started) return
      this.started = true
      this.armPollTimer()
    })
  }

  async stop(): Promise<void> {
    return this.enqueue(async () => {
      this.started = false
      if (this.pollTimer !== undefined) this.clock.clearTimeout(this.pollTimer)
      this.pollTimer = undefined
      for (const runId of [...this.approvalTimers.keys()]) this.clearApprovalTimer(runId)
    })
  }
}

// Kept local to avoid another dependency while still validating unknown schedules.
function validateLoadedSchedule(value: unknown): string | undefined {
  try {
    assertValidSchedule(value)
    return undefined
  } catch (error) {
    return errorMessage(error)
  }
}

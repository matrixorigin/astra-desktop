import { describe, expect, it, vi } from 'vitest'
import type { ScheduledTask, ScheduledTaskInput, ScheduledTaskNotificationDecision, ScheduledTaskRun } from '@shared/types'
import { ScheduledTaskService, type ScheduledTaskClock, type ScheduledTaskStoreData } from '../src/main/scheduled-task-service'

class Clock implements ScheduledTaskClock {
  time = new Date('2027-03-01T12:00:00.000Z')
  now(): Date { return new Date(this.time) }
  setTimeout(): number { return 1 }
  clearTimeout(): void {}
}
class Store {
  data: ScheduledTaskStoreData = { scheduledTasks: [], scheduledRuns: [], workspaces: [{ id: 'w' }], conversations: [] }
  snapshots: ScheduledTaskStoreData[] = []
  getCurrent(): ScheduledTaskStoreData { return this.data }
  async save(): Promise<void> { this.snapshots.push(structuredClone(this.data)) }
  async saveScheduledTask(task: ScheduledTask, previous?: ScheduledTask): Promise<void> {
    this.data.scheduledTasks = previous ? this.data.scheduledTasks!.map((item) => item === previous ? task : item) : [...this.data.scheduledTasks!, task]
    await this.save()
  }
}
function input(schedule: Partial<Extract<ScheduledTaskInput['schedule'], { kind: 'once' }>> = {}): ScheduledTaskInput {
  return {
    name: 'once', prompt: 'follow up', workspaceId: 'w', model: 'm', permissionMode: 'auto',
    schedule: { kind: 'once', at: '2027-03-02T07:00:00.000Z', timeZone: 'America/New_York', action: 'execute', missedPolicy: 'ask', ...schedule },
    clientRequestId: 'client-once',
  }
}
function setup(
  launcher = vi.fn(async () => undefined),
  decision = vi.fn(),
  authScope?: () => { owner?: string; generation?: string } | null,
  busyChecker?: (workspaceId: string) => boolean | Promise<boolean>,
) {
  const store = new Store()
  const clock = new Clock()
  let sequence = 0
  const service = new ScheduledTaskService({
    store, clock, launcher, authScope, busyChecker, randomId: () => `id-${++sequence}`,
    callbacks: { onNotification: (_task, _run, value) => decision(value) },
  })
  return { service, store, clock, launcher, decision }
}
async function flush(): Promise<void> { for (let index = 0; index < 12; index += 1) await Promise.resolve() }

async function dueTask(policy: 'ask' | 'catch_up' | 'skip' = 'ask') {
  const context = setup(vi.fn(async () => undefined))
  await context.service.create(input({ missedPolicy: policy, catchUpWindowMinutes: 60 }))
  context.clock.time = new Date('2027-03-02T09:00:00.000Z')
  await context.service.tick()
  await flush()
  return context
}

describe('one-time schedule state machine', () => {
  it('deduplicates creation and reserves one occurrence across tick, duplicate ticks and concurrent runNow', async () => {
    const gate = Promise.withResolvers<void>()
    const { service, launcher } = setup(vi.fn(() => gate.promise))
    const task = await service.create(input())
    expect((await service.create(input())).id).toBe(task.id)
    const [manualA, manualB] = await Promise.all([service.runNow(task.id), service.runNow(task.id)])
    expect(manualA.id).toBe(manualB.id)
    await service.tick()
    await flush()
    expect(launcher).toHaveBeenCalledTimes(1)
    expect(service.listRuns(task.id)).toHaveLength(1)
    expect(service.listTasks()[0].nextRunAt).toBeNull()
    gate.resolve()
    await flush()
    await service.tick()
    expect(launcher).toHaveBeenCalledTimes(1)
    expect(service.listRuns(task.id)).toHaveLength(1)
  })

  it('marks a failed submission unknown and never automatically retries after restart', async () => {
    const { service, store, launcher } = setup(vi.fn(async () => { throw new Error('receipt lost') }))
    const task = await service.create(input())
    await service.runNow(task.id)
    await flush()
    expect(launcher).toHaveBeenCalledTimes(1)
    expect(service.listRuns()[0]).toMatchObject({ status: 'failed', submissionState: 'unknown' })
    expect(service.listTasks()[0].nextRunAt).toBeNull()

    const recovered = new ScheduledTaskService({ store, launcher: vi.fn(async () => undefined) })
    await recovered.reconcile()
    await recovered.tick()
    await flush()
    expect(recovered.listRuns()).toHaveLength(1)
    expect(recovered.listRuns()[0].submissionState).toBe('unknown')
  })

  it('reconciles a durable queued occurrence as interrupted without creating another run', async () => {
    const { service, store, launcher } = setup(vi.fn(() => new Promise<void>(() => undefined)))
    const task = await service.create(input())
    await service.runNow(task.id)
    await flush()
    expect(launcher).toHaveBeenCalledTimes(1)
    const recovered = new ScheduledTaskService({ store, launcher: vi.fn(async () => undefined) })
    await recovered.reconcile()
    await recovered.tick()
    expect(recovered.listRuns()).toHaveLength(1)
    expect(recovered.listRuns()[0].status).toBe('interrupted')
    expect(recovered.listTasks()[0].nextRunAt).toBeNull()
  })

  it('completes reminders without invoking the launcher', async () => {
    const { service, launcher, decision, clock } = setup()
    const task = await service.create(input({ action: 'remind' }))
    clock.time = new Date('2027-03-02T07:00:00.000Z')
    await service.tick()
    await flush()
    expect(launcher).not.toHaveBeenCalled()
    expect(service.listRuns(task.id)[0]).toMatchObject({ status: 'completed', summary: 'follow up' })
    expect(decision).toHaveBeenCalledTimes(1)
    expect(service.listTasks()[0].nextRunAt).toBeNull()
  })

  it.each(['ask', 'catch_up', 'skip'] as const)('applies the %s missed policy without duplicate runs', async (policy) => {
    const { service, launcher } = await dueTask(policy)
    const run = service.listRuns()[0]
    if (policy === 'ask') expect(run).toMatchObject({ status: 'skipped', resolutionRequired: true })
    if (policy === 'catch_up' || policy === 'skip') expect(run.status).toBe('skipped')
    if (policy === 'catch_up' || policy === 'skip') expect(run.resolutionRequired).toBeUndefined()
    expect(launcher).not.toHaveBeenCalled()
    expect(service.listRuns()).toHaveLength(1)
  })

  it('runs a catch-up inside its window once and requires explicit resolution outside it', async () => {
    const { service, launcher, clock } = setup()
    const task = await service.create(input({ missedPolicy: 'catch_up', catchUpWindowMinutes: 180 }))
    clock.time = new Date('2027-03-02T09:00:00.000Z')
    await service.tick()
    await flush()
    expect(launcher).toHaveBeenCalledTimes(1)
    expect(service.listRuns(task.id)[0].trigger).toBe('catch_up')
  })

  it('reuses the reserved run when the user resolves a missed occurrence', async () => {
    const { service, launcher } = await dueTask('ask')
    const original = service.listRuns()[0]
    const resolved = await service.resolveMissedOnce(original.id, 'run')
    await flush()
    expect(resolved.id).toBe(original.id)
    expect(launcher).toHaveBeenCalledTimes(1)
    expect(service.listRuns()).toHaveLength(1)
  })

  it('persists notification dedupe across restart and duplicate settlement receipts', async () => {
    const { service, store, decision } = setup()
    const task = await service.create(input())
    await service.runNow(task.id)
    await flush()
    const run = service.listRuns()[0]
    await service.settle(run.id, { status: 'completed' })
    await service.settle(run.id, { status: 'completed' })
    expect(decision).toHaveBeenCalledTimes(1)
    const recovered = new ScheduledTaskService({ store, launcher: vi.fn(async () => undefined), callbacks: { onNotification: decision } })
    await recovered.settle(run.id, { status: 'completed' })
    expect(decision).toHaveBeenCalledTimes(1)
  })

  it('requires the owning account and preserves missed confirmation when execution cannot start', async () => {
    let owner = 'account-a'
    let busy = false
    const { service, clock, launcher } = setup(
      vi.fn(async () => undefined), vi.fn(), () => ({ owner }), () => busy,
    )
    await service.create(input(), 'account-a')
    clock.time = new Date('2027-03-02T09:00:00.000Z')
    await service.tick()
    await flush()
    const original = service.listRuns()[0]
    expect(original.resolutionRequired).toBe(true)

    owner = 'account-b'
    await expect(service.resolveMissedOnce(original.id, 'run')).rejects.toThrow('不属于当前 MOI 账号')
    expect(service.listRuns()[0].resolutionRequired).toBe(true)

    owner = 'account-a'
    busy = true
    await expect(service.resolveMissedOnce(original.id, 'run')).rejects.toThrow('Workspace is busy')
    expect(service.listRuns()[0].resolutionRequired).toBe(true)
    expect(service.listTasks()[0].missedOnce?.runId).toBe(original.id)
    expect(launcher).not.toHaveBeenCalled()
  })
})

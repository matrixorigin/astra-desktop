import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const runningInElectron = Boolean(process.versions.electron)
const electron = runningInElectron ? process.execPath : (await import('electron')).default
const root = fileURLToPath(new URL('..', import.meta.url))
const output = await realpath(await mkdir(process.env.ASTRA_UI_CHECK_OUTPUT || path.join(root, 'test-evidence', 'ui-inbox'), { recursive: true })
  .then(() => process.env.ASTRA_UI_CHECK_OUTPUT || path.join(root, 'test-evidence', 'ui-inbox')))
const temporary = await realpath(await mkdtemp(path.join(os.tmpdir(), 'astra-inbox-reminder-')))
const userData = path.join(temporary, 'desktop')
const workspace = path.join(temporary, 'project')
const conversations = path.join(userData, 'conversations', 'astra')
await mkdir(conversations, { recursive: true })
await mkdir(workspace)

const now = new Date().toISOString()
const reminderId = 'result:qa-reminder:qa-reminder-message'
const rows = [
  { id: 'qa-current', title: '当前编辑会话', unread: false, messages: [] },
  {
    id: 'qa-reminder', title: '跨重启提醒验收', unread: true,
    taskInboxResult: { status: 'completed', messageId: 'qa-reminder-message', createdAt: now },
    messages: [{
      id: 'qa-reminder-message', role: 'assistant', status: 'completed', text: '成果仍待验收。',
      tools: [], createdAt: now,
    }],
  },
].map((item) => ({
  workspaceId: 'qa', source: 'astra', model: 'test-model', createdAt: now, updatedAt: now,
  ...item, sourcePath: path.join(conversations, item.id + '.json'),
}))
for (const row of rows) await writeFile(row.sourcePath, JSON.stringify({ ...row, version: 1 }))
await writeFile(path.join(userData, 'workspace.json'), JSON.stringify({
  workspaces: [{ id: 'qa', name: '提醒验收项目', path: workspace }],
  conversations: rows,
  fileAccessGuideCompleted: true,
  settings: {
    activeWorkspaceId: 'qa', activeConversationId: 'qa-current', model: 'test-model',
    permissionMode: 'prompt', completionSound: 'off', notificationsEnabled: true,
    notificationDoNotDisturb: true, themeMode: 'light',
  },
}))

const env = {
  ...process.env,
  ASTRA_LOCAL_STATE_ROOT: path.join(temporary, 'state'),
  MOI_AUTH_DIR: path.join(temporary, 'auth'),
  CODEX_HOME: path.join(temporary, 'codex'),
  ASTRA_DESKTOP_BIN: path.join(root, 'tests/fixtures/fake-notifications-astra.mjs'),
}
delete env.ELECTRON_RUN_AS_NODE

const checks = []
const screenshots = []
let build = 'unconfirmed'
let session
let outputLog = ''

const wait = async (predicate, label, timeout = 12_000) => {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const value = await predicate()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(label)
}

const record = (name, passed, actual) => {
  checks.push({ name, passed, ...(actual === undefined ? {} : { actual: typeof actual === 'string' ? actual : JSON.stringify(actual) }) })
  if (!passed) throw new Error(name + (actual === undefined ? '' : ': ' + JSON.stringify(actual)))
}

async function launch() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  const child = spawn(electron, ['.', '--user-data-dir=' + userData, '--remote-debugging-port=' + port,
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding'], {
    cwd: root, env, stdio: ['ignore', 'ignore', 'pipe'],
  })
  child.stderr.on('data', (data) => { outputLog = (outputLog + data).slice(-6000) })
  const page = await wait(async () => {
    try {
      return (await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(600) }).then((response) => response.json()))
        .find((item) => item.title === 'Astra Desktop')
    } catch { return undefined }
  }, 'Electron renderer unavailable')
  const socket = new WebSocket(page.webSocketDebuggerUrl)
  await once(socket, 'open')
  let id = 0
  const pending = new Map()
  socket.addEventListener('message', ({ data }) => {
    const reply = JSON.parse(String(data))
    const request = pending.get(reply.id)
    if (!request) return
    clearTimeout(request.timer)
    pending.delete(reply.id)
    if (reply.error) request.reject(new Error(reply.error.message))
    else request.resolve(reply.result)
  })
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const request = ++id
    const timer = setTimeout(() => { pending.delete(request); reject(new Error('CDP timed out: ' + method)) }, 10_000)
    pending.set(request, { resolve, reject, timer })
    socket.send(JSON.stringify({ id: request, method, params }))
  })
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || 'Evaluation failed')
    return result.result.value
  }
  const snapshot = await wait(() => evaluate('window.astraDesktop.getSnapshot().then((state) => state.astraVersion && state.auth.state === "not_configured" ? state : null)'), 'isolated CLI not ready')
  build = snapshot.build.appVersion + ' @ ' + snapshot.build.commit
  return { child, socket, send, evaluate, snapshot }
}

async function stop(target) {
  if (!target) return
  target.socket.close()
  if (target.child.exitCode === null && !target.child.signalCode) {
    const stopped = once(target.child, 'exit')
    target.child.kill('SIGTERM')
    const timer = setTimeout(() => target.child.kill('SIGKILL'), 2000)
    await stopped
    clearTimeout(timer)
  }
}

async function persistedDisposition() {
  const data = JSON.parse(await readFile(path.join(userData, 'workspace.json'), 'utf8'))
  return data.taskInboxDispositions.find((item) => item.id === reminderId)
}

try {
  session = await launch()
  const remindAt = new Date(Date.now() + 8_000).toISOString()
  await session.evaluate(`window.astraDesktop.updateTaskInboxDisposition(${JSON.stringify(session.snapshot.authRevision)}, ${JSON.stringify(reminderId)}, { action: 'remind', remindAt: ${JSON.stringify(remindAt)} })`)
  const scheduled = await wait(async () => {
    const disposition = await persistedDisposition().catch(() => undefined)
    return disposition?.remindAt === remindAt ? disposition : undefined
  }, '提醒时间未持久化')
  record('到期前提醒已持久化且尚未发送', !scheduled.remindedAt && Date.parse(scheduled.remindAt) > Date.now(), scheduled)
  await stop(session)
  session = undefined

  const remaining = Date.parse(remindAt) - Date.now() + 150
  if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining))

  session = await launch()
  const delivered = await wait(() => session.evaluate(`window.astraDesktop.getSnapshot().then((state) => {
    const notification = state.notifications.items.find((item) => item.id.startsWith('task-reminder:' + ${JSON.stringify(reminderId)} + ':'))
    const task = state.taskInbox.find((item) => item.id === ${JSON.stringify(reminderId)})
    return notification && task ? { notification, task } : null
  })`), '重启后未收到到期提醒')
  record('跨重启到期提醒进入应用内通知并恢复待办', delivered.notification.conversationId === 'qa-reminder'
    && delivered.notification.body.includes('稍后提醒：成果仍待验收。')
    && delivered.task.conversationId === 'qa-reminder', delivered)
  const reminded = await wait(async () => {
    const disposition = await persistedDisposition().catch(() => undefined)
    return disposition?.remindedAt ? disposition : undefined
  }, '提醒发送状态未持久化')
  const persistedSettings = JSON.parse(await readFile(path.join(userData, 'workspace.json'), 'utf8')).settings
  record('提醒发送时间已持久化且免打扰偏好保留', reminded.remindAt === remindAt && !reminded.handledAt
    && persistedSettings.notificationsEnabled === true && persistedSettings.notificationDoNotDisturb === true,
  { disposition: reminded, notificationsEnabled: persistedSettings.notificationsEnabled, notificationDoNotDisturb: persistedSettings.notificationDoNotDisturb })

  await session.evaluate('document.querySelector(".header-task-inbox-badge button").click()')
  await wait(() => session.evaluate('document.querySelector(".task-inbox-item[data-target=qa-reminder-message]") !== null'), '到期事项未重新显示')
  const shot = await session.send('Page.captureScreenshot', { format: 'png' })
  await writeFile(path.join(output, 'inbox-reminder-after-restart.png'), Buffer.from(shot.data, 'base64'))
  screenshots.push('inbox-reminder-after-restart.png')

  await new Promise((resolve) => setTimeout(resolve, 5_500))
  const sameProcess = await session.evaluate(`window.astraDesktop.getSnapshot().then((state) => ({
    reminders: state.notifications.items.filter((item) => item.id.startsWith('task-reminder:' + ${JSON.stringify(reminderId)} + ':')),
  }))`)
  record('同一进程内到期提醒不重复', sameProcess.reminders.length === 1
    && sameProcess.reminders[0].createdAt === delivered.notification.createdAt, sameProcess)
  await stop(session)
  session = undefined

  session = await launch()
  await new Promise((resolve) => setTimeout(resolve, 5_500))
  const afterSecondRestart = await session.evaluate(`window.astraDesktop.getSnapshot().then((state) => ({
    reminders: state.notifications.items.filter((item) => item.id.startsWith('task-reminder:' + ${JSON.stringify(reminderId)} + ':')),
    pending: state.taskInbox.some((item) => item.id === ${JSON.stringify(reminderId)}),
  }))`)
  const persistedAfterSecondRestart = await persistedDisposition()
  record('再次重启不重复提醒且未解决事项仍保留', afterSecondRestart.reminders.length === 0
    && afterSecondRestart.pending && persistedAfterSecondRestart.remindedAt === reminded.remindedAt,
  { ...afterSecondRestart, disposition: persistedAfterSecondRestart })
} catch (error) {
  checks.push({ name: '跨重启到期提醒验收', passed: false, actual: error.stack || error.message })
  console.error(error, outputLog)
} finally {
  await stop(session).catch(() => undefined)
  await writeFile(path.join(output, 'reminder-result.json'), JSON.stringify({ build, checks, screenshots }, null, 2) + '\n')
  if (!process.env.ASTRA_QA_KEEP) await rm(temporary, { recursive: true, force: true })
  else console.log('Fixture directory: ' + temporary)
}

console.log(JSON.stringify({ build, checks, screenshots }, null, 2))
process.exitCode = checks.length && checks.every((item) => item.passed) ? 0 : 1

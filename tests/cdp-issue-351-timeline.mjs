import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import electron from 'electron'

const appRoot = fileURLToPath(new URL('..', import.meta.url))
const root = await mkdtemp('/tmp/astra-issue-351-')
const userData = path.join(root, 'user-data')
const workspace = path.join(root, 'workspace')
const snapshots = path.join(userData, 'conversations', 'astra')
const evidence = path.join(appRoot, 'test-evidence', 'issue-351-timeline')
const moiState = path.join(root, 'auth.json')
const deployment = 'https://synthetic.example.test'
const owner = JSON.stringify(['test-deployment', 'account-a'])
await Promise.all([mkdir(workspace), mkdir(snapshots, { recursive: true }), mkdir(evidence, { recursive: true })])
await writeFile(moiState, JSON.stringify({ version: 1, state: 'signed_in', environment: 'test-deployment', subject: 'account-a', generation: 'timeline-generation', astra_url: deployment }))

const now = '2027-01-02T00:00:00.000Z'
const answer = { id: 'answer', role: 'assistant', text: '', status: 'completed', createdAt: now, tools: [], steps: [{ id: 'tool-1', kind: 'read', title: '读取了 3 个文件', status: 'completed', startedAt: now }], usage: { input: 120, output: 80 }, timeline: { version: 1, fragments: [] } }
let sequence = 0
const append = (text, final = false) => {
  const start = answer.text.length
  answer.text += text
  answer.timeline.fragments.push({ id: `answer:text:${start}`, sequence: ++sequence, kind: 'text', messageId: 'answer', start, end: answer.text.length })
  if (final) answer.timeline.finalFragmentId = `answer:text:${start}`
}
const user = (id, text) => ({ id, role: 'user', text, status: 'completed', createdAt: now, tools: [], guidance: { turnId: 'turn-1', status: 'applied' } })
const first = user('interjection-a', '先核对第二处，暂不修改')
const second = user('interjection-b', '请附上原始记录')
append('已检查输入，发现两处缺失')
answer.timeline.fragments.push({ id: 'answer:steps:tool-1', sequence: ++sequence, kind: 'steps', stepIds: ['tool-1'] })
answer.timeline.fragments.push({ id: 'answer:interjection:a', sequence: ++sequence, kind: 'interjection', messageId: first.id })
append('第二处已核对，正在整理差异')
answer.timeline.fragments.push({ id: 'answer:interjection:b', sequence: ++sequence, kind: 'interjection', messageId: second.id })
append('结论、验证情况与成果', true)
const conversation = { id: 'timeline-chat', workspaceId: 'workspace', title: '时间线验收（合成数据）', model: 'test-model', createdAt: now, updatedAt: now, source: 'astra', moiOwner: owner, sourcePath: path.join(snapshots, 'timeline-chat.json'), messages: [first, answer, second] }
await writeFile(conversation.sourcePath, JSON.stringify({ ...conversation, version: 1 }))
await writeFile(path.join(userData, 'workspace.json'), JSON.stringify({
  workspaces: [{ id: 'workspace', name: 'Timeline QA', path: workspace }], conversations: [conversation], collaborationTasks: [], works: [], scheduledTasks: [], scheduledRuns: [], fileAccessGuideCompleted: true,
  settings: { activeWorkspaceId: 'workspace', activeConversationId: conversation.id, model: 'test-model', permissionMode: 'prompt', notificationsEnabled: false, themeMode: 'light' },
}))

const server = createServer().listen(0, '127.0.0.1')
await once(server, 'listening')
const port = server.address().port
await new Promise((resolve) => server.close(resolve))
let child, socket, evaluate, send
let output = ''
const waitFor = async (test, label) => {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const value = await test()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`Timeout: ${label}\n${output}`)
}
const launch = async () => {
  child = spawn(electron, ['.', `--remote-debugging-port=${port}`, `--user-data-dir=${userData}`, '--disable-background-timer-throttling', '--disable-renderer-backgrounding'], {
    cwd: appRoot, stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, ASTRA_DESKTOP_BIN: path.join(appRoot, 'tests/fixtures/fake-notifications-astra.mjs'), ASTRA_LOCAL_STATE_ROOT: path.join(root, 'astra'), CODEX_HOME: path.join(root, 'codex'), MOI_AUTH_DIR: path.join(root, 'moi'), ASTRA_FAKE_MOI_STATE: moiState, ASTRA_FAKE_MOI_DEPLOYMENT: deployment },
  })
  child.stderr.on('data', (chunk) => { output = (output + chunk).slice(-5000) })
  const target = await waitFor(async () => {
    try { return (await fetch(`http://127.0.0.1:${port}/json/list`).then((response) => response.json())).find((item) => item.title === 'Astra Desktop') } catch { return false }
  }, 'Electron renderer')
  socket = new WebSocket(target.webSocketDebuggerUrl)
  await once(socket, 'open')
  let id = 0
  const pending = new Map()
  socket.addEventListener('message', (event) => {
    const result = JSON.parse(String(event.data))
    const request = pending.get(result.id)
    if (!request) return
    pending.delete(result.id)
    result.error ? request.reject(new Error(JSON.stringify(result.error))) : request.resolve(result.result)
  })
  send = (method, params = {}) => new Promise((resolve, reject) => {
    pending.set(++id, { resolve, reject })
    socket.send(JSON.stringify({ id, method, params }))
  })
  evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails))
    return result.result.value
  }
  await waitFor(() => evaluate('Boolean(document.querySelector(".turn-timeline"))'), 'timeline rendered')
}
const stop = async () => {
  socket?.close()
  if (child && child.exitCode === null && !child.signalCode) {
    const exited = once(child, 'exit')
    child.kill('SIGTERM')
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3000))])
    if (child.exitCode === null && !child.signalCode) { child.kill('SIGKILL'); await exited }
  }
}
const assertOrder = async () => {
  const result = await evaluate(`(() => {
    const timeline = document.querySelector('.turn-timeline')
    const text = timeline?.innerText || ''
    const labels = ${JSON.stringify(['已检查输入，发现两处缺失', '读取了 3 个文件', first.text, '第二处已核对，正在整理差异', second.text, '结论、验证情况与成果'])}
    return { indices: labels.map((label) => text.indexOf(label)), interjections: document.querySelectorAll('[data-message-id="interjection-a"], [data-message-id="interjection-b"]').length, outcomes: document.querySelectorAll('.message-usage').length, anchors: document.querySelectorAll('[data-message-id="answer"]').length }
  })()`)
  assert(result.indices.every((index) => index >= 0), JSON.stringify(result))
  assert.deepEqual(result.indices, [...result.indices].sort((a, b) => a - b), JSON.stringify(result))
  assert.equal(result.interjections, 2, JSON.stringify(result))
  assert.equal(result.outcomes, 1, JSON.stringify(result))
  assert.equal(result.anchors, 1, JSON.stringify(result))
}
const capture = async (name, width, height) => {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert(await evaluate('document.documentElement.scrollWidth <= innerWidth'))
  const image = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
  await writeFile(path.join(evidence, name), Buffer.from(image.data, 'base64'))
}
try {
  await launch()
  await assertOrder()
  await capture('timeline-1440.png', 1440, 900)
  await capture('timeline-390.png', 390, 844)
  await stop()
  await launch()
  await assertOrder()
  console.log(`PASS: ${evidence}`)
} finally {
  await stop()
  await rm(root, { recursive: true, force: true })
}

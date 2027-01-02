import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import electron from 'electron'

const appRoot = fileURLToPath(new URL('..', import.meta.url))
const evidence = path.join(appRoot, 'test-evidence', 'issues-361-367')
const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'astra-permission-send-')))
const userData = path.join(root, 'user')
const workspace = path.join(root, 'workspace')
const stateRoot = path.join(root, 'astra')
const rpcLog = path.join(root, 'rpc.jsonl')
const astraSnapshots = path.join(userData, 'conversations', 'astra')
const moiState = path.join(root, 'auth.json')
const deployment = 'https://synthetic.example.test'
const owner = JSON.stringify(['test-deployment', 'synthetic-account'])
const now = '2027-01-02T00:00:00.000Z'
await mkdir(evidence, { recursive: true })
await Promise.all([mkdir(workspace), mkdir(astraSnapshots, { recursive: true })])
const git = (...args) => execFileSync('git', ['-C', workspace, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
git('init', '--quiet')
await writeFile(path.join(workspace, 'README.md'), '# Synthetic permission fixture\n')
git('add', 'README.md')
git('-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', 'commit', '--quiet', '-m', 'Fixture')
await writeFile(moiState, JSON.stringify({ version: 1, state: 'signed_in', environment: 'test-deployment', subject: 'synthetic-account', generation: 'permission-generation', astra_url: deployment }))
const chat = (id, title) => ({ moiOwner: owner, id, title, workspaceId: 'workspace', model: 'test-model', createdAt: now, updatedAt: now, messages: [], source: 'astra' })
const chatA = chat('permission-a', 'Synthetic A')
const chatB = { ...chat('permission-b', 'Synthetic B'), sourcePath: path.join(astraSnapshots, 'permission-b.json') }
await writeFile(chatB.sourcePath, JSON.stringify({
  ...chatB,
  version: 1,
  messages: [{ id: 'b-synthetic-history', role: 'assistant', text: 'Synthetic B history', status: 'completed', createdAt: now, tools: [] }],
}))
await writeFile(path.join(userData, 'workspace.json'), JSON.stringify({
  workspaces: [{ id: 'workspace', name: 'Synthetic project', path: workspace }],
  conversations: [chatA, chatB],
  fileAccessGuideCompleted: true,
  settings: { model: 'test-model', permissionMode: 'prompt', activeWorkspaceId: 'workspace', activeConversationId: chatA.id, notificationsEnabled: false },
}))
const listener = createServer()
listener.listen(0, '127.0.0.1')
await once(listener, 'listening')
const { port } = listener.address()
await new Promise((resolve) => listener.close(resolve))
const child = spawn(electron, ['.', '--no-sandbox', '--disable-gpu', `--remote-debugging-port=${port}`, `--user-data-dir=${userData}`], {
  cwd: appRoot,
  env: {
    ...process.env,
    ELECTRON_RUN_AS_NODE: undefined,
    TMPDIR: root,
    ASTRA_DESKTOP_BIN: path.join(appRoot, 'tests', 'fixtures', 'fake-notifications-astra.mjs'),
    ASTRA_LOCAL_STATE_ROOT: stateRoot,
    ASTRA_CLI_CREDENTIALS_DIR: path.join(root, 'credentials'),
    CODEX_HOME: path.join(root, 'codex'),
    MOI_AUTH_DIR: path.join(root, 'moi'),
    ASTRA_FAKE_MOI_STATE: moiState,
    ASTRA_FAKE_MOI_DEPLOYMENT: deployment,
    ASTRA_QA_RPC_LOG: rpcLog,
    ASTRA_QA_LIVE_GUIDANCE: '1',
    ASTRA_QA_UNIQUE_TURN_IDS: '1',
  },
  stdio: ['ignore', 'ignore', 'pipe'],
})
let output = ''
child.stderr.on('data', (chunk) => { output = (output + chunk).slice(-5_000) })
let socket
let closeBrowser
const waitFor = async (read, description) => {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const result = await read()
    if (result) return result
    await delay(100)
  }
  assert.fail(`Timed out waiting for ${description}\n${output}`)
}
const checks = []
try {
  const target = await waitFor(async () => {
    try {
      const pages = await fetch(`http://127.0.0.1:${port}/json/list`).then((response) => response.json())
      return pages.find((page) => page.type === 'page' && page.title === 'Astra Desktop')
    } catch {
      return undefined
    }
  }, 'desktop renderer')
  socket = new WebSocket(target.webSocketDebuggerUrl)
  await once(socket, 'open')
  let sequence = 0
  const pending = new Map()
  socket.addEventListener('message', (event) => {
    const frame = JSON.parse(event.data)
    const resolve = pending.get(frame.id)
    if (!resolve) return
    pending.delete(frame.id)
    resolve(frame)
  })
  const cdp = (method, params = {}) => new Promise((resolve) => {
    const id = ++sequence
    pending.set(id, resolve)
    socket.send(JSON.stringify({ id, method, params }))
  })
  closeBrowser = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child, 'exit')
    await Promise.race([cdp('Browser.close').catch(() => undefined), delay(1_000)])
    await Promise.race([exited, delay(5_000)])
  }
  const evaluate = async (expression) => {
    const frame = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (frame.error || frame.result?.exceptionDetails) throw new Error(JSON.stringify(frame.error || frame.result.exceptionDetails))
    return frame.result.result.value
  }
  const snapshot = () => evaluate('window.astraDesktop.getSnapshot()')
  const call = (method, ...args) => evaluate(`window.astraDesktop.${method}(${args.map((arg) => JSON.stringify(arg)).join(',')})`)
  const scopeA = { workspaceId: 'workspace', conversationId: chatA.id }
  const scopeB = { workspaceId: 'workspace', conversationId: chatB.id }
  const send = async (text, scope, mode, action, turnId, confirmed = false) => {
    const previewTurnId = turnId === undefined ? (await snapshot()).activeTurnIds?.[scope.conversationId] ?? null : turnId
    return evaluate(`window.astraDesktop.sendMessage(${JSON.stringify(text)}, [], ${JSON.stringify(scope)}, ${JSON.stringify(mode)}, undefined, [], undefined, undefined, { conversationId: ${JSON.stringify(scope.conversationId)}, turnId: ${JSON.stringify(previewTurnId)}, action: ${JSON.stringify(action)}, confirmed: ${JSON.stringify(confirmed)} })`)
  }
  const frames = async () => (await readFile(rpcLog, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  const turnFor = async (text) => (await frames()).find((frame) => frame.method === 'turn/start'
    && frame.params.input?.some((item) => item.text?.includes(text)))
  const waitUi = (expression, label) => waitFor(() => evaluate(expression), label)
  const setInput = (value) => evaluate(`(() => {
    const element = document.querySelector('.composer-input');
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value').set.call(element, ${JSON.stringify(value)});
    element.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)
  const attach = () => evaluate(`(() => {
    const data = new DataTransfer();
    data.items.add(new File(['synthetic attachment'], 'synthetic.txt', { type: 'text/plain' }));
    document.querySelector('.composer-input').dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: data }));
  })()`)
  const screenshot = async (name, width = 1440, height = 900) => {
    await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
    await delay(250)
    const capture = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
    await writeFile(path.join(evidence, `${name}.png`), Buffer.from(capture.result.data, 'base64'))
  }
  await waitFor(async () => evaluate('window.astraDesktop?.getSnapshot().then((value) => value.astraVersion && value.auth.state === "signed_in")'), 'ready fixture')
  await call('updateConversationPermission', scopeA, { scope: 'workspace', mode: 'plan' })
  await call('updateConversationPermission', scopeA, { scope: 'session', mode: 'auto' })
  assert.equal((await snapshot()).settings.permissionMode, 'prompt')
  assert.equal((await snapshot()).conversations.find((item) => item.id === chatA.id).permissionMode, 'auto')
  assert.equal((await snapshot()).conversations.find((item) => item.id === chatB.id).permissionMode, undefined)
  checks.push('A session auto and workspace plan did not change the global prompt default or B session override')

  assert.deepEqual(await send('需要审批以保持第一轮运行', scopeA, 'steer', 'send'), { ok: true })
  const firstApproval = await waitFor(async () => (await snapshot()).approvals.find((item) => item.conversationId === chatA.id), 'A approval')
  assert.deepEqual(await send('完成 B 的简短只读任务', scopeB, 'steer', 'send'), { ok: true })
  await waitFor(async () => !(await snapshot()).runningConversationIds.includes(chatB.id), 'B completion')
  assert.equal((await turnFor('需要审批以保持第一轮运行')).params.permissionMode, 'auto')
  assert.equal((await turnFor('完成 B 的简短只读任务')).params.permissionMode, 'plan')
  checks.push('Real fake-CLI turn/start arguments: A=auto, B=workspace plan, global=prompt')

  await call('updateConversationPermission', scopeA, { scope: 'session', mode: 'plan' })
  assert.deepEqual(await send('排队权限不得扩大', scopeA, 'queue', 'queue'), { ok: true, receipt: { action: 'queued', messageId: (await snapshot()).conversations.find((item) => item.id === chatA.id).messages.at(-1).id } })
  const queued = (await snapshot()).conversations.find((item) => item.id === chatA.id).messages.find((item) => item.text === '排队权限不得扩大')
  assert.deepEqual(queued.permission, { mode: 'plan', source: 'session' })
  await call('updateConversationPermission', scopeA, { scope: 'session', mode: 'bypass' })
  await call('respondApproval', firstApproval.id, 'allow_once')
  await waitFor(async () => (await frames()).some((frame) => frame.method === 'turn/start'
    && frame.params.input?.some((item) => item.text?.includes('排队权限不得扩大'))), 'queued turn start')
  assert.equal((await turnFor('排队权限不得扩大')).params.permissionMode, 'plan')
  await waitFor(async () => !(await snapshot()).runningConversationIds.includes(chatA.id), 'queued completion')
  assert.equal((await turnFor('需要审批以保持第一轮运行')).params.permissionMode, 'auto')
  checks.push('Queued plan snapshot stayed plan after the session default expanded to bypass; the already-running turn stayed auto')

  await call('updateConversationPermission', scopeA, { scope: 'session', mode: 'auto' })
  assert.deepEqual(await send('需要审批以验证实时补充', scopeA, 'steer', 'send'), { ok: true })
  const uiApproval = await waitFor(async () => (await snapshot()).approvals.find((item) => item.conversationId === chatA.id), 'UI running turn')
  await waitUi("document.querySelector('.permission-select')?.textContent.includes('自动审批')", 'session permission label')
  await setInput('请补充当前测试')
  await waitUi("document.querySelector('.composer-send-preview')?.textContent.includes('补充到当前任务')", 'ordinary supplement preview')
  await attach()
  await waitUi("document.querySelector('.composer-send-preview')?.textContent.includes('带附件，下一轮发送')", 'attachment queue preview')
  await evaluate("document.querySelector('.attachment-preview button').click()")
  await waitUi("document.querySelector('.composer-send-preview')?.textContent.includes('补充到当前任务')", 'attachment removal updates preview')
  await attach()
  await setInput('换成中文输出，其他步骤保持不变')
  await waitUi("document.querySelector('.composer-send-preview')?.textContent.includes('停止当前轮次并改向')", 'redirect preview')
  await screenshot('permission-send-preview-1440')
  await evaluate("document.querySelector('.composer-send').click()")
  await waitUi("Boolean(document.querySelector('.ant-modal-confirm'))", 'redirect confirmation')
  await screenshot('send-redirect-confirm-1440')
  await evaluate(`[...document.querySelectorAll('.ant-modal-confirm button')].find((button) => button.textContent.replace(/\\s/g, '') === '取消').click()`)
  await delay(150)
  assert.equal(await evaluate("document.querySelector('.composer-input').value"), '换成中文输出，其他步骤保持不变')
  assert.ok(await evaluate("document.querySelector('.attachment-preview')?.textContent.includes('synthetic.txt')"))
  checks.push('Attachment preview updated both ways; canceling redirect confirmation preserved text and attachment')
  await screenshot('permission-send-preview-390', 390, 844)
  assert.ok(await evaluate('document.documentElement.scrollWidth - window.innerWidth') <= 1)
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })

  await evaluate("document.querySelector('.attachment-preview button').click()")
  const beforeGuide = (await frames()).length
  await evaluate("document.querySelector('button[aria-label=\"发送选项\"]').click()")
  await waitUi("[...document.querySelectorAll('.ant-dropdown-menu-item')].some((item) => item.textContent.includes('普通补充'))", 'send options')
  await evaluate(`[...document.querySelectorAll('.ant-dropdown-menu-item')].find((item) => item.textContent.includes('普通补充')).click()`)
  await waitFor(async () => (await snapshot()).conversations.find((item) => item.id === chatA.id)
    .messages.find((item) => item.text === '换成中文输出，其他步骤保持不变')?.guidance?.status === 'applied', 'ordinary supplement applied')
  const guideFrames = (await frames()).slice(beforeGuide)
  assert.deepEqual(guideFrames.map((frame) => frame.method), ['turn/guide'])
  assert.equal(guideFrames[0].params.turnId, uiApproval.turnId)
  checks.push('Explicit ordinary supplement for redirect-like wording emitted one turn/guide and no turn/interrupt')

  const staleTurnId = uiApproval.turnId
  const queuedNext = await send('后续任务需要审批，不得被旧确认停止', scopeA, 'queue', 'queue')
  assert.equal(queuedNext.ok, true)
  await call('respondApproval', uiApproval.id, 'allow_once')
  const nextApproval = await waitFor(async () => (await snapshot()).approvals.find((item) => item.conversationId === chatA.id
    && item.turnId !== staleTurnId), 'next queued turn')
  const nextTurnId = nextApproval.turnId
  const beforeStale = (await frames()).filter((frame) => frame.method === 'turn/interrupt').length
  const stale = await send('换成表格展示', scopeA, 'steer', 'redirect', staleTurnId, true)
  assert.equal(stale.ok, false)
  assert.match(stale.error, /状态已变化|轮次已变化/)
  assert.equal((await frames()).filter((frame) => frame.method === 'turn/interrupt').length, beforeStale)
  assert.equal((await snapshot()).activeTurnIds?.[chatA.id], nextTurnId)
  assert.ok(!(await snapshot()).conversations.find((item) => item.id === chatA.id).messages.some((item) => item.text === '换成表格展示'))

  const redirected = await send('换成表格展示', scopeA, 'steer', 'redirect', nextTurnId, true)
  assert.equal(redirected.ok, true)
  assert.equal(redirected.receipt?.action, 'switch')
  await waitFor(async () => (await frames()).some((frame) => frame.method === 'turn/interrupt'
    && frame.params.turnId === nextTurnId), 'confirmed next-turn interrupt')
  const interrupts = (await frames()).filter((frame) => frame.method === 'turn/interrupt' && frame.params.turnId === nextTurnId)
  assert.equal(interrupts.length, 1)
  await waitFor(async () => !(await snapshot()).runningConversationIds.includes(chatA.id), 'redirected turn completion')
  checks.push('A stale-turn confirmation was rejected without interrupting B; refreshed confirmation interrupted only B once')

  const finalSnapshot = await snapshot()
  const result = {
    issues: [361, 367],
    environment: {
      appVersion: finalSnapshot.build?.appVersion || '0.1.33',
      buildCommit: finalSnapshot.build?.commit || execFileSync('git', ['rev-parse', 'HEAD'], { cwd: appRoot, encoding: 'utf8' }).trim(),
      cliVersion: finalSnapshot.astraVersion,
      cli: 'tests/fixtures/fake-notifications-astra.mjs (synthetic JSON-RPC fixture)',
      runtime: 'Electron with isolated user-data and local-state directories',
      evidence: 'Synthetic account, workspace, prompts, and attachment; no personal data',
    },
    checks,
    screenshots: ['permission-send-preview-1440.png', 'send-redirect-confirm-1440.png', 'permission-send-preview-390.png'],
    notCovered: [
      'Real provider CLI and packaged production build',
      'Application restart persistence and cross-account UI switching',
      'Scheduled/delegated/recovery end-to-end permission runs',
      'Post-persistence stale-turn fault injection and configured shortcut matrix',
    ],
  }
  await writeFile(path.join(evidence, 'result.json'), JSON.stringify(result, null, 2) + '\n')
  console.log(JSON.stringify(result, null, 2))
} finally {
  await closeBrowser?.()
  socket?.close()
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit')
    child.kill()
    await Promise.race([exited, delay(3_000)])
  }
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit')
    child.kill('SIGKILL')
    await Promise.race([exited, delay(3_000)])
  }
  await rm(root, { recursive: true, force: true })
}

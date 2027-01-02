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
const temporary = await realpath(await mkdtemp(path.join(os.tmpdir(), 'astra-inbox-')))
const userData = path.join(temporary, 'desktop')
const workspace = path.join(temporary, 'project')
const conversations = path.join(userData, 'conversations', 'astra')
await mkdir(conversations, { recursive: true })
await mkdir(workspace)
const now = new Date().toISOString()
const attachments = path.join(userData, 'attachments')
const artifactPath = path.join(attachments, 'qa-report.md')
await mkdir(attachments, { recursive: true })
await writeFile(artifactPath, '# 验收报告\n\n验收成果正文。\n')
const rows = [
  { id: 'qa-current', title: '日常会话', unread: false },
  { id: 'qa-inbox', title: '完成界面验收', unread: true },
  { id: 'qa-inbox-failed', title: '失败结果也应已读', unread: true },
  { id: 'qa-other-inbox', title: '跨工作区完成结果', workspaceId: 'qa-other', unread: true },
  { id: 'qa-approval', title: '后台审批验收', unread: false },
  { id: 'qa-rejected', title: '审批拒绝验收', unread: false },
].map((item) => {
  const messageId = item.id + '-message'
  return {
    workspaceId: 'qa', source: 'astra', model: 'test-model', createdAt: now, updatedAt: now,
    ...item, sourcePath: path.join(conversations, item.id + '.json'),
    ...(item.id === 'qa-inbox' ? { taskInboxResult: { status: 'completed', messageId, createdAt: now } } : {}),
    messages: [{
      id: messageId,
      role: item.id === 'qa-inbox-failed' ? 'system' : 'assistant',
      status: item.id === 'qa-inbox-failed' ? 'failed' : 'completed',
      text: item.id === 'qa-inbox-failed' ? 'Intentional acceptance failure: exit code 17' : '任务结果已保存。',
      tools: [], createdAt: now,
      ...(item.id === 'qa-inbox' ? { attachments: [{
        id: 'qa-report', name: '验收报告.md', mimeType: 'text/markdown', size: 40, path: artifactPath, kind: 'text',
      }] } : {}),
    }],
  }
})
for (const row of rows) await writeFile(row.sourcePath, JSON.stringify({ ...row, version: 1 }))
const otherWorkspace = path.join(temporary, 'other-project')
await mkdir(otherWorkspace)
await writeFile(path.join(userData, 'workspace.json'), JSON.stringify({
  workspaces: [
    { id: 'qa', name: '界面验收项目', path: process.argv.includes('--bridge') ? root : workspace },
    { id: 'qa-other', name: '跨工作区验收项目', path: otherWorkspace },
  ],
  conversations: rows, fileAccessGuideCompleted: true,
  settings: { activeWorkspaceId: 'qa', activeConversationId: rows[0].id, model: 'test-model',
    permissionMode: 'prompt', completionSound: 'off', notificationsEnabled: false, themeMode: 'light' },
}))

const server = createServer().listen(0, '127.0.0.1')
await once(server, 'listening')
const port = server.address().port
await new Promise((resolve) => server.close(resolve))
const bridge = process.argv.includes('--bridge')
const bridgeLog = path.join(temporary, 'bridge.json')
const approvalLog = path.join(temporary, 'approvals.jsonl')
const env = { ...process.env, ASTRA_LOCAL_STATE_ROOT: path.join(temporary, 'state'), MOI_AUTH_DIR: path.join(temporary, 'auth'),
  CODEX_HOME: path.join(temporary, 'codex'), ASTRA_DESKTOP_BIN: path.join(root, 'tests/fixtures/fake-notifications-astra.mjs'),
  ASTRA_QA_APPROVAL_LOG: approvalLog }
delete env.ELECTRON_RUN_AS_NODE
if (bridge) env.ASTRA_QA_UI_FLOW = bridgeLog
const child = spawn(electron, ['.', '--user-data-dir=' + userData, '--remote-debugging-port=' + port,
  '--disable-background-timer-throttling', '--disable-renderer-backgrounding'], { cwd: root, env, stdio: ['ignore', 'ignore', 'pipe'] })
let outputLog = ''
child.stderr.on('data', (data) => { outputLog = (outputLog + data).slice(-4000) })
let socket
let build = 'unconfirmed'
const checks = []
const screenshots = []
const wait = async (predicate, label) => {
  const end = Date.now() + 10_000
  while (Date.now() < end) {
    const value = await predicate()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(label)
}
try {
  const page = await wait(async () => {
    try {
      return (await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(600) }).then((r) => r.json()))
        .find((item) => item.title === 'Astra Desktop')
    } catch { return undefined }
  }, 'Electron renderer unavailable')
  socket = new WebSocket(page.webSocketDebuggerUrl)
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

  await wait(() => evaluate('Boolean(document.querySelector(".main-header") && window.astraDesktop)'), 'Desktop did not load')
  const snapshot = await wait(() => evaluate('window.astraDesktop.getSnapshot().then((state) => state.astraVersion && state.auth.state === "not_configured" ? state : null)'), 'isolated CLI not ready')
  build = snapshot.build.appVersion + ' @ ' + snapshot.build.commit
  const capture = async (name) => {
    const shot = await send('Page.captureScreenshot', { format: 'png' })
    await writeFile(path.join(output, name), Buffer.from(shot.data, 'base64'))
    screenshots.push(name)
  }

  const record = (name, passed, width, height, actual) => checks.push({ name, passed, width, height, actual })
  if (bridge) {
    const result = await evaluate('window.astraDesktop.sendMessage("使用桌面验收用例检查收件箱", [], {workspaceId:"qa",conversationId:"qa-current"}, "queue")')
    if (!result.ok) throw new Error(JSON.stringify(result))
    const deadline = Date.now() + 95_000
    let projected
    while (Date.now() < deadline) {
      projected = await evaluate('window.astraDesktop.getSnapshot().then((s)=>s.conversations.find((c)=>c.id==="qa-current")?.messages.flatMap((m)=>m.attachments?.map((f)=>f.name) || []))')
      if (projected.includes('ui-verification.md')) break
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    const outcome = await wait(() => readFile(bridgeLog, 'utf8').catch(() => ''), 'bridge did not return a result')
    const decoded = JSON.parse(outcome)
    const expectedFailure = process.argv.includes('--expect-failure')
    const responsiveFailure = decoded.checks.some((check) => check.width === 390 && check.name === '顶部工具栏无横向溢出' && !check.passed)
    const passed = (expectedFailure ? !decoded.passed && responsiveFailure : decoded.passed)
      && projected.includes('ui-verification.md') && projected.includes('header-390.png')
    record('普通会话经工具桥接发布验收结果和截图', passed, 390, 844, JSON.stringify(decoded))
    await evaluate('Array.from(document.querySelectorAll("button")).find((b)=>b.getAttribute("aria-label")==="会话成果").click()')
    await wait(() => evaluate('document.querySelector(".conversation-artifacts-drawer")?.textContent.includes("ui-verification.md")'), 'evidence not visible in artifacts')
    await capture(process.argv.includes('--expect-failure') ? 'published-before.png' : 'published-after.png')
  }

  for (const [width, height] of bridge ? [] : [[390, 844], [1440, 900]]) {
    await evaluate('document.querySelector(".task-inbox-drawer .ant-drawer-close")?.click()')
    await wait(() => evaluate('!document.querySelector(".ant-drawer-open")'), '上一轮收件箱未关闭')
    await evaluate('window.astraDesktop.updateConversationMetadata(["qa-inbox", "qa-inbox-failed", "qa-other-inbox"], {unread:true})')
    await evaluate('window.astraDesktop.selectConversation("qa-current")')
    await evaluate(`(() => {
      const input = document.querySelector('.composer-input')
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      setter.call(input, '保留当前草稿')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      document.querySelector('.chat-scroll').scrollTop = 0
    })()`)
    if (width === 390) {
      const started = await evaluate(`(async () => {
        const first = await window.astraDesktop.sendMessage('审批', [], { workspaceId: 'qa', conversationId: 'qa-approval' }, 'queue')
        const second = await window.astraDesktop.sendMessage('[qa:approval-response-rejected]', [], { workspaceId: 'qa', conversationId: 'qa-rejected' }, 'queue')
        return [first, second]
      })()`)
      record('后台会话创建真实审批', started.every((item) => item.ok), width, height, JSON.stringify(started))
      await new Promise((resolve) => setTimeout(resolve, 1_500))
      const approvalDebug = await evaluate(`window.astraDesktop.getSnapshot().then((s) => ({
        approvals: s.approvals,
        running: s.runningConversationIds,
        conversations: s.conversations.filter((item) => ['qa-approval', 'qa-rejected'].includes(item.id)).map((item) => ({
          id: item.id, unread: item.unread, messages: item.messages.map((message) => ({ status: message.status, text: message.text })),
        })),
      }))`)
      record('后台审批启动诊断', true, width, height, JSON.stringify(approvalDebug))
      await wait(() => evaluate('window.astraDesktop.getSnapshot().then((s) => s.approvals.length === 2)'), '后台审批未到达')
    }
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
    await wait(() => evaluate('innerWidth === ' + width + ' && Boolean(document.querySelector(".header-task-inbox-badge button"))'), 'viewport did not settle')
    await new Promise((resolve) => setTimeout(resolve, 450))
    const dimensions = await evaluate('({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth, toolbarRight: document.querySelector(".header-actions").getBoundingClientRect().right })')
    record('顶部工具栏无横向溢出', dimensions.scrollWidth <= width && dimensions.toolbarRight <= width, width, height, JSON.stringify(dimensions))
    await capture('header-' + width + '.png')
    try {
      const focused = await evaluate(`(() => {
        const button = document.querySelector('.header-task-inbox-badge button')
        button.focus()
        return { focused: document.activeElement === button, label: button.getAttribute('aria-label') }
      })()`)
      record('收件箱按钮获得键盘焦点', focused.focused, width, height, JSON.stringify(focused))
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' })
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
      await wait(() => evaluate('Boolean(document.querySelector(".ant-drawer-open"))'), '键盘无法打开收件箱')
      record('键盘 Enter 打开收件箱', true, width, height)
      const projected = await evaluate(`window.astraDesktop.getSnapshot().then((s) => ({
        tasks: s.taskInbox.length,
        rows: document.querySelectorAll('.task-inbox-item').length,
        badge: document.querySelector('.header-task-inbox-badge .ant-badge-count')?.textContent,
      }))`)
      record('角标抽屉使用同一 projection', projected.tasks === projected.rows && projected.badge === String(projected.tasks), width, height, JSON.stringify(projected))
      await new Promise((resolve) => setTimeout(resolve, 300))
      await capture('inbox-' + width + '.png')

      const closeRect = await evaluate(`(() => {
        const button = document.querySelector('.task-inbox-drawer .ant-drawer-close')
        if (!button) return null
        const rect = button.getBoundingClientRect()
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
      })()`)
      if (!closeRect) throw new Error('未找到收件箱左上角关闭按钮')
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...closeRect, button: 'left', clickCount: 1 })
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...closeRect, button: 'left', clickCount: 1 })
      await wait(() => evaluate('!document.querySelector(".ant-drawer-open")'), '左上角关闭按钮未关闭收件箱')
      record('真实点击左上角关闭按钮', true, width, height)
      await evaluate('document.querySelector(".header-task-inbox-badge button").click()')
      await wait(() => evaluate('Boolean(document.querySelector(".ant-drawer-open"))'), '重开收件箱失败')

      await evaluate('document.querySelector(".task-inbox-item[data-target=qa-inbox-failed-message]").click()')
      await wait(() => evaluate('document.querySelector(".task-inbox-details")?.textContent.includes("exit code 17")'), '失败详情未显示真实错误')
      const failureDetail = await evaluate(`(() => ({
        detail: document.querySelector('.task-inbox-details')?.textContent || '',
        replyBoxes: document.querySelectorAll('.task-inbox-drawer textarea').length,
      }))()`)
      record('失败项显示真实详情且不伪造提问框', failureDetail.detail.includes('exit code 17') && failureDetail.replyBoxes === 0, width, height, JSON.stringify(failureDetail))

      await evaluate('document.querySelector(".task-inbox-item[data-target=qa-inbox-message]").click()')
      await evaluate(`[...document.querySelectorAll('.task-inbox-details button')].find((item) => item.textContent.includes('预览 验收报告.md')).click()`)
      const previewProbe = await evaluate(`window.astraDesktop.previewConversationArtifact(${JSON.stringify(snapshot.authRevision)}, {
        conversationId: 'qa-inbox', messageId: 'qa-inbox-message', attachmentId: 'qa-report', name: '验收报告.md',
        conversationTitle: '完成界面验收', workspaceName: '界面验收项目', createdAt: ${JSON.stringify(now)},
      }).then((result) => ({ ok: true, result }), (error) => ({ ok: false, error: error.message }))`)
      record('成果预览 IPC 诊断', true, width, height, JSON.stringify(previewProbe))
      await wait(() => evaluate('document.querySelector(".artifact-search-preview")?.textContent.includes("验收成果正文")'), '成果预览未显示真实文件')
      record('带成果完成可原地预览', true, width, height)
      await capture('inbox-' + width + '-artifact.png')
      await evaluate('document.querySelector(".artifact-search-preview .ant-modal-close").click()')
      await wait(() => evaluate('!document.querySelector(".artifact-search-preview")'), '成果预览未关闭')
      const preserved = await evaluate(`window.astraDesktop.getSnapshot().then((s) => ({
        conversationId: s.settings.activeConversationId,
        draft: document.querySelector('.composer-input').value,
        scrollTop: document.querySelector('.chat-scroll').scrollTop,
      }))`)
      record('预览保持当前会话草稿与滚动位置', preserved.conversationId === 'qa-current' && preserved.draft === '保留当前草稿' && preserved.scrollTop === 0, width, height, JSON.stringify(preserved))

      if (width === 390) {
        const approvals = await evaluate('window.astraDesktop.getSnapshot().then((s) => s.approvals)')
        const approval = approvals.find((item) => item.conversationId === 'qa-approval')
        const rejected = approvals.find((item) => item.conversationId === 'qa-rejected')
        await evaluate(`document.querySelector('.task-inbox-item[data-target="${approval.id}"]').click()`)
        await evaluate(`(() => {
          const button = [...document.querySelectorAll('.task-inbox-details button')].find((item) => item.textContent.includes('仅允许本次'))
          button.click()
          button.click()
        })()`)
        await wait(() => evaluate(`window.astraDesktop.getSnapshot().then((s) => !s.approvals.some((item) => item.id === ${JSON.stringify(approval.id)}))`), '审批未关闭')
        await wait(() => evaluate('window.astraDesktop.getSnapshot().then((s) => s.taskInbox.some((item) => item.conversationId === "qa-approval" && item.kind === "completed"))'), '批准后的真实结果未到达')
        const duplicate = await evaluate(`window.astraDesktop.respondApproval(${JSON.stringify(approval.id)}, 'allow_once').then(() => 'unexpected-success', (error) => error.message)`)
        const rpcLog = await readFile(approvalLog, 'utf8')
        const count = rpcLog.trim().split('\n').filter(Boolean).map(JSON.parse).filter((item) => item.approvalId === approval.id).length
        record('审批双击单飞且未知审批不伪报成功', count === 1 && duplicate !== 'unexpected-success', width, height, JSON.stringify({ count, duplicate }))

        await evaluate(`document.querySelector('.task-inbox-item[data-target="${rejected.id}"]').click()`)
        await evaluate(`[...document.querySelectorAll('.task-inbox-details button')].find((item) => item.textContent.includes('仅允许本次')).click()`)
        await wait(() => evaluate('document.querySelector(".task-inbox-details .ant-alert")?.textContent.includes("Synthetic server rejection")'), '服务端拒绝未显示错误')
        const stillPending = await evaluate(`window.astraDesktop.getSnapshot().then((s) => s.approvals.some((item) => item.id === ${JSON.stringify(rejected.id)}))`)
        record('服务端拒绝保留审批并显示错误', stillPending, width, height)
        await capture('inbox-390-approval-error.png')
        await evaluate(`window.astraDesktop.interrupt(${JSON.stringify(rejected.conversationId)})`)
        await wait(() => evaluate(`window.astraDesktop.getSnapshot().then((s) => !s.approvals.some((item) => item.id === ${JSON.stringify(rejected.id)}))`), '拒绝场景清理失败')
      }

      const beforeRead = await evaluate('window.astraDesktop.getSnapshot().then((s) => s.taskInbox.map((item) => item.id).sort())')
      const markAllRead = await evaluate(`(() => {
        const button = [...document.querySelectorAll('.task-inbox-drawer button')].find((item) => item.textContent.includes('通知全部已读'))
        if (!button) return false
        button.click()
        return true
      })()`)
      if (!markAllRead) throw new Error('有多条待办时未显示“通知全部已读”')
      await wait(() => evaluate(`window.astraDesktop.getSnapshot().then((s) =>
        ${JSON.stringify(beforeRead)}.every((id) => s.taskInbox.some((item) => item.id === id)) &&
        ['qa-inbox', 'qa-inbox-failed', 'qa-other-inbox'].every((id) => !s.conversations.find((item) => item.id === id)?.unread)
      )`), '已读错误清除了待办 projection')
      record('全部已读保留待办且角标数量一致', true, width, height, JSON.stringify(beforeRead))
      await capture('inbox-' + width + '-all-read.png')

      await evaluate(`(() => {
        const row = document.querySelector('.task-inbox-item[data-target=qa-inbox-message]')
        if (row.getAttribute('aria-expanded') !== 'true') row.click()
      })()`)
      await wait(() => evaluate(`[...document.querySelectorAll('.task-inbox-details button')].some((item) => item.textContent.includes('前往原会话'))`), '原会话按钮未显示')
      await evaluate(`[...document.querySelectorAll('.task-inbox-details button')].find((item) => item.textContent.includes('前往原会话')).click()`)
      await wait(() => evaluate('window.astraDesktop.getSnapshot().then((s) => s.settings.activeConversationId === "qa-inbox")'), '未进入对应任务')
      record('独立按钮进入原会话', true, width, height)
      await evaluate('window.astraDesktop.updateConversationMetadata(["qa-inbox"], {unread:true})')
      await evaluate(`window.astraDesktop.reportDisplayedConversation("qa-inbox", ${JSON.stringify(snapshot.authRevision)})`)
      await wait(() => evaluate(`window.astraDesktop.getSnapshot().then((s) =>
        !s.conversations.find((item) => item.id === 'qa-inbox')?.unread &&
        s.taskInbox.some((item) => item.conversationId === 'qa-inbox')
      )`), '当前窗口自动已读清除了待办')
      record('当前窗口自动已读仍保留待验收', true, width, height)
      await evaluate('window.astraDesktop.selectConversation("qa-current")')
      await evaluate('document.querySelector(".header-task-inbox-badge button").click()')
      await wait(() => evaluate('Boolean(document.querySelector(".ant-drawer-open"))'), '处理场景收件箱未打开')

      if (width === 1440) {
        await evaluate('document.querySelector(".task-inbox-item[data-target=qa-other-inbox-message]").click()')
        await evaluate(`[...document.querySelectorAll('.task-inbox-details button')].find((item) => item.textContent.includes('稍后提醒')).click()`)
        await wait(() => evaluate('[...document.querySelectorAll(".ant-dropdown-menu-item")].some((item) => item.textContent.includes("15 分钟后"))'), '稍后提醒菜单未打开')
        await evaluate(`[...document.querySelectorAll('.ant-dropdown-menu-item')].find((item) => item.textContent.includes('15 分钟后')).click()`)
        await wait(() => evaluate('window.astraDesktop.getSnapshot().then((s) => !s.taskInbox.some((item) => item.conversationId === "qa-other-inbox"))'), '未来提醒未从当前 projection 隐藏')
        const persisted = JSON.parse(await readFile(path.join(userData, 'workspace.json'), 'utf8'))
        const snoozed = persisted.taskInboxDispositions.find((item) => item.id === 'result:qa-other-inbox:qa-other-inbox-message')
        record('稍后提醒持久化且不改变当前会话', Boolean(snoozed?.remindAt) && !snoozed.handledAt, width, height, JSON.stringify(snoozed))

        for (let index = 0; index < 10; index += 1) {
          const next = await evaluate('window.astraDesktop.getSnapshot().then((s) => s.taskInbox.find((item) => item.kind !== "approval"))')
          if (!next) break
          await evaluate(`document.querySelector('.task-inbox-item[data-target="${next.messageId}"]').click()`)
          await evaluate(`[...document.querySelectorAll('.task-inbox-details button')].find((item) => item.textContent.includes('标记已处理')).click()`)
          await wait(() => evaluate(`window.astraDesktop.getSnapshot().then((s) => !s.taskInbox.some((item) => item.id === ${JSON.stringify(next.id)}))`), '标记已处理未移除事项')
        }
        await wait(() => evaluate('document.querySelector(".task-inbox-drawer")?.textContent.includes("没有待处理的任务")'), '处理后未显示空态')
        const finalState = await evaluate(`window.astraDesktop.getSnapshot().then((s) => ({
          count: s.taskInbox.length,
          conversationId: s.settings.activeConversationId,
          draft: document.querySelector('.composer-input').value,
        }))`)
        record('处理后显示空态且保留当前会话草稿', finalState.count === 0 && finalState.conversationId === 'qa-current' && finalState.draft === '保留当前草稿', width, height, JSON.stringify(finalState))
        await capture('inbox-1440-empty.png')
      }
    } catch (error) {
      record('收件箱交互回归', false, width, height, error.stack || error.message)
    }
  }
} catch (error) {
  console.error(error.message, outputLog)
  checks.push({ name: '启动并运行本地 Electron', passed: false, width: 390, height: 844, actual: error.message })
} finally {
  await writeFile(path.join(output, 'result.json'), JSON.stringify({ build, checks, screenshots }, null, 2) + '\n')
  socket?.close()
  if (child.exitCode === null && !child.signalCode) {
    const stopped = once(child, 'exit')
    child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 2000)
    await stopped
    clearTimeout(timer)
  }
  if (!process.env.ASTRA_QA_KEEP) await rm(temporary, { recursive: true, force: true })
  else console.log('Fixture directory: ' + temporary)
}
console.log(JSON.stringify({ build, checks, screenshots }, null, 2))
process.exitCode = checks.length && checks.every((item) => item.passed) ? 0 : 1

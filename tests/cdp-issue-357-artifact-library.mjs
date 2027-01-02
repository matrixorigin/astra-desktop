import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const electron = require('electron')
const appRoot = fileURLToPath(new URL('..', import.meta.url))
const root = await mkdtemp(path.join(os.tmpdir(), 'astra-issue-357-'))
const userData = path.join(root, 'user-data')
const workspace = path.join(root, 'workspace')
const sources = path.join(userData, 'automation', 'screenshots')
const runner = path.join(root, 'runner')
const fakeCli = path.join(root, 'fake-artifact-astra.mjs')
const artifactLog = path.join(root, 'artifacts.jsonl')
const evidence = path.join(appRoot, 'test-evidence', 'issue-357-artifact-library')
await Promise.all([
  mkdir(workspace, { recursive: true }), mkdir(sources, { recursive: true }),
  mkdir(runner, { recursive: true }), mkdir(evidence, { recursive: true }),
])
for (const [directory, contents] of [['v1', '报告 v1\n旧内容\n'], ['v2', '报告 v2\n交付内容\n'], ['v3', '报告 v3\n最新内容\n'], ['other', '独立同名成果\n']]) {
  await mkdir(path.join(sources, directory), { recursive: true })
  await writeFile(path.join(sources, directory, '报告.md'), contents)
}
await Promise.all([
  mkdir(path.join(sources, 'pdf'), { recursive: true }),
  mkdir(path.join(sources, 'ppt'), { recursive: true }),
])
await Promise.all([
  copyFile(path.join(appRoot, 'tests/fixtures/artifact-library.pdf'), path.join(sources, 'pdf', '报告.pdf')),
  copyFile(path.join(appRoot, 'tests/fixtures/artifact-library.pptx'), path.join(sources, 'ppt', '演示.pptx')),
])
await Promise.all([
  copyFile(path.join(appRoot, 'tests/fixtures/fake-artifact-astra.mjs'), fakeCli),
  copyFile(path.join(appRoot, 'tests/fixtures/electron-artifact-loader.mjs'), path.join(runner, 'loader.mjs')),
  writeFile(path.join(runner, 'package.json'), JSON.stringify({ name: 'astra-issue-357-runner', private: true, type: 'module', main: 'loader.mjs' })),
  writeFile(artifactLog, ''),
  writeFile(path.join(userData, 'workspace.json'), JSON.stringify({
    workspaces: [{ id: 'workspace', name: 'Artifact QA', path: workspace, available: true }],
    conversations: [], collaborationTasks: [], subagents: [], works: [], scheduledTasks: [], scheduledRuns: [],
    fileAccessGuideCompleted: true, restrictWorkspaces: false, deletedConversationIds: [],
    settings: { model: 'test-model', permissionMode: 'prompt', activeWorkspaceId: 'workspace', activeConversationId: null, notificationsEnabled: false },
  })),
])
await chmod(fakeCli, 0o755)
const listener = createServer().listen(0, '127.0.0.1')
await once(listener, 'listening')
const { port } = listener.address()
await new Promise((resolve) => listener.close(resolve))
let child, socket, evaluate, send
let output = ''
async function waitFor(test, label, timeout = 30_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = await test()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`Timeout: ${label}\n${output}`)
}
async function launch() {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  child = spawn(electron, [runner, `--remote-debugging-port=${port}`, `--user-data-dir=${userData}`, '--disable-background-timer-throttling', '--disable-renderer-backgrounding'], {
    cwd: appRoot, stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...env, ASTRA_DESKTOP_BIN: fakeCli, ASTRA_DESKTOP_TEST_APP_ROOT: appRoot,
      ASTRA_LOCAL_STATE_ROOT: path.join(root, 'local-state'), CODEX_HOME: path.join(root, 'codex'),
      ASTRA_QA_ARTIFACT_LOG: artifactLog, ASTRA_QA_AUTOMATION_WRAPPER: path.join(userData, 'bin', 'astra-desktop-automate'),
      MOI_AUTH_DIR: path.join(root, 'moi') },
  })
  child.stderr.on('data', (chunk) => { output = (output + chunk).slice(-12_000) })
  const target = await waitFor(async () => {
    try { return (await fetch(`http://127.0.0.1:${port}/json/list`).then((response) => response.json())).find((item) => item.title === 'Astra Desktop') }
    catch { return false }
  }, 'Electron renderer')
  socket = new WebSocket(target.webSocketDebuggerUrl)
  await once(socket, 'open')
  let id = 0
  const pending = new Map()
  socket.addEventListener('message', (event) => {
    const result = JSON.parse(String(event.data))
    if (!pending.has(result.id)) return
    const request = pending.get(result.id)
    pending.delete(result.id)
    result.error ? request.reject(new Error(JSON.stringify(result.error))) : request.resolve(result.result)
  })
  send = (method, params = {}) => new Promise((resolve, reject) => {
    pending.set(++id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params }))
  })
  evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails))
    return result.result.value
  }
  await waitFor(() => evaluate('window.astraDesktop.getSnapshot().then((value) => Boolean(value.astraVersion && value.auth.state === "signed_in" && document.querySelector(".desktop-shell")))'), 'fixture CLI connected')
}
async function stop() {
  socket?.close()
  if (child && child.exitCode === null && !child.signalCode) {
    const exited = once(child, 'exit')
    child.kill('SIGTERM')
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3000))])
    if (child.exitCode === null && !child.signalCode) { child.kill('SIGKILL'); await exited }
  }
}
const call = (method, ...args) => evaluate(`window.astraDesktop.${method}(${args.map((arg) => JSON.stringify(arg)).join(',')})`)
const revision = async () => (await call('getSnapshot')).authRevision
const library = async () => call('listArtifactSeries', await revision(), 'workspace')
const source = (version, fileName = '报告.md') => path.join(sources, version, fileName)
async function publish(version, conversationId = null, fileName = '报告.md') {
  const sourcePath = source(version, fileName)
  const result = await call('sendMessage', `[publish-artifact] ${sourcePath}`, [], { workspaceId: 'workspace', conversationId }, 'queue')
  assert.equal(result.ok, true, JSON.stringify(result))
  await waitFor(async () => (await readFile(artifactLog, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)).find((item) => item.sourcePath === sourcePath && item.ok), `${version} published`)
  const id = conversationId ?? (await call('getSnapshot')).settings.activeConversationId
  await waitFor(async () => (await call('getSnapshot')).conversations.find((conversation) => conversation.id === id)?.messages.some((message) => message.role === 'assistant' && message.status === 'completed' && message.attachments?.some((file) => file.name === fileName)), `${version} attachment`)
  return id
}
async function openLibrary() {
  await evaluate('document.querySelector(\'button[aria-label="工作区成果"]\').click()')
  await waitFor(() => evaluate('Boolean(document.querySelector(".artifact-library-drawer .artifact-library-layout"))'), 'artifact library open')
}
async function closeLibrary() {
  await evaluate('document.querySelector(".artifact-library-drawer .ant-drawer-close")?.click()')
  await waitFor(() => evaluate('!document.querySelector(".artifact-library-drawer")'), 'artifact library closed')
}
async function selectVersion(id) {
  await evaluate(`document.querySelector('[data-version-id="${id}"]').click()`)
}
async function continueVersion(id) {
  await selectVersion(id)
  await clickArtifactButton('基于此版本继续')
  await waitFor(() => evaluate(`Boolean(document.querySelector('[data-artifact-parent-version-id="${id}"]'))`), 'continuation draft tag')
}
const visibleSeriesIds = () => evaluate('[...document.querySelectorAll("[data-series-id]")].map((element) => element.dataset.seriesId)')
async function expectVisibleSeries(expected, label) {
  await waitFor(async () => {
    const actual = await visibleSeriesIds()
    return actual.length === expected.length && expected.every((id) => actual.includes(id))
  }, label)
}
async function clickArtifactButton(text) {
  const expression = `[...document.querySelectorAll('.artifact-library-drawer button')].find((button) => button.textContent.trim() === ${JSON.stringify(text)})`
  await waitFor(() => evaluate(`Boolean(${expression} && !${expression}.disabled)`), `action ${text}`).catch(async (error) => {
    console.error('action diagnostic', text, JSON.stringify(await evaluate(`({
      buttons: [...document.querySelectorAll('.artifact-version-actions button')].map((button) => ({ text: button.textContent.trim(), disabled: button.disabled })),
      selects: [...document.querySelectorAll('.artifact-version-actions .ant-select')].map((select) => select.textContent.trim()),
      alert: document.querySelector('.artifact-library-drawer .ant-alert')?.textContent,
    })`)))
    throw error
  })
  await evaluate(`${expression}.click()`)
}
async function selectFilter(label, text) {
  await evaluate(`(() => {
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    const labelled = document.querySelector('[aria-label=' + ${JSON.stringify(JSON.stringify(label))} + ']');
    const root = labelled?.closest('.ant-select') || labelled;
    const target = root?.querySelector('.ant-select-selector') || root;
    if (!target) throw new Error('Missing select: ' + ${JSON.stringify(label)});
    target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
  })()`)
  await waitFor(() => evaluate(`(() => {
    const options = [...document.querySelectorAll('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option')]
      .filter((item) => item.getClientRects().length > 0 && item.textContent.includes(${JSON.stringify(text)}));
    const option = options.at(-1);
    if (!option) return false;
    option.click();
    return true;
  })()`), `select option ${text}`).catch(async (error) => {
    console.error('select diagnostic', label, text, JSON.stringify(await evaluate(`({
      labelled: document.querySelector('[aria-label=' + ${JSON.stringify(JSON.stringify(label))} + ']')?.outerHTML,
      dropdowns: [...document.querySelectorAll('.ant-select-dropdown')].map((dropdown) => ({ className: dropdown.className, text: dropdown.textContent, rect: dropdown.getBoundingClientRect().toJSON() })),
    })`)))
    throw error
  })
  await waitFor(() => evaluate(`(() => {
    const labelled = document.querySelector('[aria-label=' + ${JSON.stringify(JSON.stringify(label))} + ']');
    const root = labelled?.closest('.ant-select') || labelled;
    return Boolean(root?.textContent.includes(${JSON.stringify(text)}));
  })()`), `selected value ${text}`)
}
async function selectSegment(text) {
  await evaluate(`(() => { [...document.querySelectorAll('.artifact-library-toolbar .ant-segmented-item')].find((item) => item.textContent.trim() === ${JSON.stringify(text)}).click() })()`)
}
async function setArtifactSearch(text) {
  await evaluate(`(() => {
    const input = document.querySelector('input[aria-label="搜索成果名称"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(text)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)
}
const deepText = (selector) => `(() => { const walk = (node) => { if (!node) return ''; let value = node.textContent || ''; for (const element of node.querySelectorAll('*')) if (element.shadowRoot) value += ' ' + walk(element.shadowRoot); return value }; return walk(document.querySelector(${JSON.stringify(selector)})) })()`
async function setComposer(text) {
  await evaluate(`(() => {
    const input = document.querySelector('.composer-input');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, ${JSON.stringify(text)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)
}
async function sendComposer() {
  await evaluate('document.querySelector(".composer-send").click()')
}
async function capture(name, width, height) {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert(await evaluate('document.documentElement.scrollWidth <= innerWidth'), `root overflow at ${width}`)
  const screenshot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
  await writeFile(path.join(evidence, name), Buffer.from(screenshot.data, 'base64'))
}

try {
  await launch()
  const firstConversation = await publish('v1')
  await openLibrary()
  const first = (await library())[0]
  assert.equal(first.versions.length, 1)
  const v1 = first.versions[0]
  await closeLibrary()

  const second = await call('newConversation')
  assert.notEqual(second.id, firstConversation)
  await openLibrary()
  await continueVersion(v1.id)
  await setComposer(`[publish-artifact] ${source('v2')}`)
  await sendComposer()
  const secondConversation = second.id
  await waitFor(async () => (await call('getSnapshot')).conversations.find((item) => item.id === secondConversation)?.messages.some((message) => message.role === 'assistant' && message.status === 'completed' && message.attachments?.some((file) => file.name === '报告.md')), 'v2 published in second conversation')
  const withV2 = (await library()).find((item) => item.id === first.id)
  assert.equal(withV2.versions.length, 2)
  const v2 = withV2.versions.find((item) => item.parentVersionId === v1.id)
  assert(v2, 'v2 retains v1 parent')

  const third = await call('newConversation')
  await openLibrary()
  await continueVersion(v2.id)
  await setComposer(`[publish-artifact] ${source('v3')}`)
  await waitFor(async () => (await call('loadComposerDrafts', await revision())).some((row) => row.draft.artifactParentVersionId === v2.id && row.draft.text.includes(source('v3'))), 'continuation draft persisted')
  await stop()
  await launch()
  await waitFor(() => evaluate(`Boolean(document.querySelector('[data-artifact-parent-version-id="${v2.id}"]'))`), 'continuation restored after restart')
  assert.equal(await evaluate('document.querySelector(".composer-input").value'), `[publish-artifact] ${source('v3')}`)
  await sendComposer()
  const thirdConversation = third.id
  await waitFor(async () => (await call('getSnapshot')).conversations.find((item) => item.id === thirdConversation)?.messages.some((message) => message.role === 'assistant' && message.status === 'completed' && message.attachments?.some((file) => file.name === '报告.md')), 'v3 published in third conversation')
  const withV3 = (await library()).find((item) => item.id === first.id)
  assert.equal(withV3.versions.length, 3)
  const v3 = withV3.versions.find((item) => item.parentVersionId === v2.id)
  assert(v3, 'v3 retains v2 parent')
  assert.equal(new Set([firstConversation, secondConversation, thirdConversation]).size, 3)

  const independent = await call('newConversation')
  const independentConversation = await publish('other', independent.id)
  assert.notEqual(independentConversation, thirdConversation)
  const all = await library()
  assert.equal(all.length, 2, 'same-name independent artifact stays separate')
  assert(all.some((item) => item.versions.length === 1 && item.id !== first.id))

  await openLibrary()
  await evaluate(`document.querySelector('[data-series-id="${first.id}"]').click()`)
  await selectVersion(v2.id)
  await evaluate('(() => { [...document.querySelectorAll(".artifact-series-heading button")].find((button) => button.textContent.includes("将当前版本定稿")).click() })()')
  await waitFor(() => evaluate('Boolean(document.querySelector(".ant-modal-confirm"))'), 'final confirmation')
  await evaluate('document.querySelector(".ant-modal-confirm .ant-btn-primary").click()')
  await waitFor(async () => (await library()).find((item) => item.id === first.id)?.finalizedVersionId === v2.id, 'v2 finalized')
  assert.equal((await library()).find((item) => item.id === first.id)?.versions.at(-1)?.id, v3.id)
  const tags = await evaluate(`(() => ({
    latest: document.querySelector('[data-version-id="${v3.id}"]').textContent.includes('最新'),
    final: document.querySelector('[data-version-id="${v2.id}"]').textContent.includes('定稿'),
  }))()`)
  assert.deepEqual(tags, { latest: true, final: true })

  await evaluate(`(() => {
    const input = document.querySelector('input[aria-label="成果名称"]');
    input.focus();
    input.select();
  })()`)
  await send('Input.insertText', { text: '董事会汇报' })
  await waitFor(() => evaluate('document.querySelector(\'input[aria-label="成果名称"]\')?.value === "董事会汇报"'), 'rename input updated')
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 })
  await waitFor(async () => (await library()).find((item) => item.id === first.id)?.name === '董事会汇报', 'display rename persisted').catch(async (error) => {
    console.error('rename diagnostic', JSON.stringify({ dom: await evaluate(`({ value: document.querySelector('input[aria-label="成果名称"]')?.value, error: document.querySelector('.artifact-library-drawer .ant-alert')?.textContent })`),
      series: (await library()).map((item) => ({ id: item.id, name: item.name })) }))
    throw error
  })
  assert.equal(await readFile(source('v2'), 'utf8'), '报告 v2\n交付内容\n')
  await capture('versions-1440.png', 1440, 900)
  await capture('versions-390.png', 390, 844)

  await writeFile(source('v2'), '项目路径被覆盖，不应改变历史快照')
  const preview = await call('previewArtifactVersion', await revision(), 'workspace', v2.id)
  assert.equal(preview.kind, 'text')
  assert.equal(preview.content, '报告 v2\n交付内容\n')
  const comparison = await call('diffArtifactVersions', await revision(), 'workspace', v1.id, v3.id)
  assert.equal(comparison.kind, 'text')
  assert(comparison.lines.some((line) => line.kind === 'added' && line.text.includes('v3')))

  await continueVersion(v2.id)
  await setComposer('发送失败后恢复父版本草稿')
  await waitFor(() => evaluate('document.querySelector(".composer-input")?.value === "发送失败后恢复父版本草稿" && !document.querySelector(".composer-send")?.disabled'), 'failure draft ready')
  const artifactStore = path.join(userData, 'artifact-library-v1')
  const metadata = JSON.parse(await readFile(path.join(artifactStore, 'library.json'), 'utf8'))
  const storedV2 = metadata.series.flatMap((series) => series.versions).find((version) => version.id === v2.id)
  assert(storedV2?.snapshotFile, 'v2 snapshot metadata exists')
  const snapshotPath = path.join(artifactStore, 'snapshots', storedV2.snapshotFile)
  const snapshot = await readFile(snapshotPath)
  await writeFile(snapshotPath, 'isolated snapshot integrity failure\n')
  try {
    await sendComposer()
    await waitFor(() => evaluate('document.querySelector(".composer-input")?.value === "发送失败后恢复父版本草稿"'), 'failed send restores text')
    await waitFor(() => evaluate(`Boolean(document.querySelector('[data-artifact-parent-version-id="${v2.id}"]'))`), 'failed send restores parent')
  } finally {
    await writeFile(snapshotPath, snapshot)
  }

  await stop()
  await launch()
  const reopened = (await library()).find((item) => item.id === first.id)
  assert.equal(reopened.name, '董事会汇报')
  assert.equal(reopened.finalizedVersionId, v2.id)
  assert.equal(reopened.versions.find((item) => item.id === v3.id).parentVersionId, v2.id)

  const pdfConversation = await call('newConversation')
  await publish('pdf', pdfConversation.id, '报告.pdf')
  const pptConversation = await call('newConversation')
  await publish('ppt', pptConversation.id, '演示.pptx')
  const withDocuments = await library()
  const independentSeries = withDocuments.find((item) => item.id !== first.id && item.versions.some((version) => version.name === '报告.md'))
  const pdfSeries = withDocuments.find((item) => item.versions.some((version) => version.name === '报告.pdf'))
  const pptSeries = withDocuments.find((item) => item.versions.some((version) => version.name === '演示.pptx'))
  assert(independentSeries && pdfSeries && pptSeries, 'document series published')
  const allSeriesIds = [first.id, independentSeries.id, pdfSeries.id, pptSeries.id]
  await openLibrary()
  await expectVisibleSeries(allSeriesIds, 'all series before filtering')

  await evaluate(`document.querySelector('[data-series-id="${first.id}"]').closest('li').querySelector('button[aria-label="收藏成果"]').click()`)
  await waitFor(async () => (await library()).find((item) => item.id === first.id)?.favorite, 'favorite persisted')
  await selectSegment('已收藏')
  await expectVisibleSeries([first.id], 'favorite filter')
  await selectSegment('已定稿')
  await expectVisibleSeries([first.id], 'final filter')
  await selectSegment('全部成果')
  await expectVisibleSeries(allSeriesIds, 'reset series filter')
  await setArtifactSearch('董事会汇报')
  await expectVisibleSeries([first.id], 'name search')
  await setArtifactSearch('')
  await expectVisibleSeries(allSeriesIds, 'clear name search')
  await selectFilter('文件类型', '文档')
  await expectVisibleSeries([pdfSeries.id, pptSeries.id], 'document kind filter')
  await selectFilter('文件类型', '全部类型')
  await expectVisibleSeries(allSeriesIds, 'reset kind filter')
  await selectFilter('最近更新时间', '最近 7 天')
  await expectVisibleSeries(allSeriesIds, 'recent filter')
  await selectFilter('最近更新时间', '全部时间')
  await expectVisibleSeries(allSeriesIds, 'reset recent filter')
  const sourceTitle = withDocuments[0].versions[0].source.conversationTitle
  const matchingSourceIds = [...new Map(withDocuments.flatMap((item) => item.versions.map((version) => [version.source.conversationId, version.source.conversationTitle]))).entries()]
    .filter(([, title]) => title === sourceTitle).map(([id]) => id)
  const expectedSourceIds = withDocuments.filter((item) => item.versions.some((version) => version.source.conversationId === matchingSourceIds.at(-1))).map((item) => item.id)
  await selectFilter('来源会话', sourceTitle)
  await expectVisibleSeries(expectedSourceIds, 'source filter')
  await selectFilter('来源会话', '全部来源')
  await expectVisibleSeries(allSeriesIds, 'reset source filter')

  await evaluate(`document.querySelector('[data-series-id="${pdfSeries.id}"]').click()`)
  await selectVersion(pdfSeries.versions[0].id)
  await clickArtifactButton('准备拖出')
  await waitFor(() => evaluate(`[...document.querySelectorAll('.artifact-version-secondary-actions button')].some((button) => button.textContent.trim() === '拖出成果' && button.draggable)`), 'drag preparation')
  await selectFilter('合并到成果', pptSeries.name)
  await clickArtifactButton('合并系列')
  await waitFor(() => evaluate('Boolean(document.querySelector(".ant-modal-confirm"))'), 'merge confirmation')
  await evaluate('document.querySelector(".ant-modal-confirm .ant-btn-primary").click()')
  await waitFor(async () => !(await library()).some((item) => item.id === pdfSeries.id)
    && (await library()).find((item) => item.id === pptSeries.id)?.versions.length === 2, 'series merged')
  const merged = (await library()).find((item) => item.id === pptSeries.id)
  const pdfVersion = merged.versions.find((version) => version.name === '报告.pdf')
  const pptVersion = merged.versions.find((version) => version.name === '演示.pptx')
  await waitFor(() => evaluate(`Boolean(document.querySelector('[data-version-id="${pdfVersion.id}"]'))`), 'merged versions rendered')
  await selectVersion(pdfVersion.id)
  await selectFilter('对比版本', pptVersion.name)
  await clickArtifactButton('比较版本')
  await waitFor(() => evaluate('document.querySelectorAll(".artifact-version-comparison .document-file-viewer").length === 2'), 'side-by-side document viewers')
  await waitFor(async () => {
    const text = await evaluate(deepText('.artifact-version-comparison'))
    return text.includes('Attachment Preview PDF') && text.includes('Attachment Preview PPT')
  }, 'PDF and PPTX side-by-side content', 120_000)
  await capture('documents-compare-1440.png', 1440, 900)
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
  await waitFor(() => evaluate('[...document.querySelectorAll(".artifact-version-comparison")].every((element) => element.getClientRects().length === 0)'), 'comparison closed')
  await selectVersion(pdfVersion.id)
  await clickArtifactButton('从此版本拆分')
  await waitFor(() => evaluate('Boolean(document.querySelector(".ant-modal-confirm"))'), 'split confirmation')
  await evaluate('document.querySelector(".ant-modal-confirm .ant-btn-primary").click()')
  await waitFor(async () => {
    const items = await library()
    return items.find((item) => item.id === pptSeries.id)?.versions.length === 1
      && items.some((item) => item.id !== pptSeries.id && item.versions.length === 1 && item.versions[0].id === pdfVersion.id)
  }, 'series split')
  console.log('PASS:', evidence)
} finally {
  await stop()
  await rm(root, { recursive: true, force: true })
}

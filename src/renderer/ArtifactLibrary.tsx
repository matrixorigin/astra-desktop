import { useCallback, useEffect, useMemo, useState } from 'react'
import { App as AntApp, Alert, Button, Drawer, Empty, Input, Modal, Segmented, Select, Space, Tag, Tooltip } from 'antd'
import { DiffOutlined, DownloadOutlined, StarFilled, StarOutlined } from '@ant-design/icons'
import FileViewer from '@file-viewer/react'
import officeRenderers from '@file-viewer/preset-office'
import liteRenderers from '@file-viewer/preset-lite'
import type { ArtifactContinuation, ArtifactDiff, ArtifactPreview, ArtifactSeries } from '@shared/artifact-library'
import { formatFileSize } from '@shared/files'
import { productText, ui } from '@shared/ui-language'
import { LegacyPptViewer } from './LegacyPptViewer'

const viewerOptions = {
  renderers: [...officeRenderers.renderers, ...liteRenderers.renderers],
  rendererMode: 'replace' as const,
  theme: 'light' as const,
  styleIsolation: 'shadow' as const,
  toolbar: { position: 'bottom-right' as const },
  search: { enabled: true },
  pdf: { toolbar: true },
}

type PreviewState = { name: string; value: ArtifactPreview }
type ComparisonState = { leftName: string; rightName: string; left: ArtifactPreview; right: ArtifactPreview }

function decodePreview(dataUrl: string): ArrayBuffer | null {
  try {
    const binary = atob(dataUrl.slice(dataUrl.indexOf(',') + 1))
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
    return bytes.buffer
  } catch {
    return null
  }
}

function ArtifactPreviewPane({ preview }: { preview: ArtifactPreview }) {
  const buffer = useMemo(() => preview.kind === 'document' ? decodePreview(preview.dataUrl) : null, [preview])
  const file = useMemo(() => preview.kind === 'document' && buffer
    ? new File([buffer], preview.name, { type: preview.mimeType }) : null, [buffer, preview])
  if (preview.kind === 'image') return <img className="artifact-library-preview" src={preview.url} alt="" />
  if (preview.kind === 'text') return <pre className="artifact-library-preview-text">{preview.content}</pre>
  if (preview.kind === 'document') {
    if (!buffer || !file) return <div role="alert">{ui("附件内容不可用，请下载后查看。")}</div>
    if (/\.ppt$/i.test(preview.name)) return <LegacyPptViewer data={buffer} />
    return <FileViewer className="document-file-viewer" file={file} options={viewerOptions} />
  }
  return <p>{ui("此成果可用系统应用打开。")}</p>
}

export function ArtifactLibrary({ revision, workspaceId, onClose, onReveal, onContinue }: {
  revision: number
  workspaceId: string
  onClose: () => void
  onReveal: (conversationId: string, messageId: string) => void
  onContinue: (continuation: ArtifactContinuation) => void
}) {
  const { modal } = AntApp.useApp()
  const [series, setSeries] = useState<ArtifactSeries[]>([])
  const [selectedSeriesId, setSelectedSeriesId] = useState<string>()
  const [selectedVersionId, setSelectedVersionId] = useState<string>()
  const [filter, setFilter] = useState<'all' | 'favorite' | 'final'>('all')
  const [kindFilter, setKindFilter] = useState<'all' | 'image' | 'text' | 'document' | 'archive'>('all')
  const [sourceFilter, setSourceFilter] = useState('all')
  const [recentFilter, setRecentFilter] = useState<'all' | '7d' | '30d'>('all')
  const [nameDraft, setNameDraft] = useState('')
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(true)
  const [failure, setFailure] = useState('')
  const [preview, setPreview] = useState<PreviewState>()
  const [diff, setDiff] = useState<ArtifactDiff>()
  const [comparison, setComparison] = useState<ComparisonState>()
  const [compareId, setCompareId] = useState<string>()
  const [mergeTarget, setMergeTarget] = useState<string>()
  const [dragPreparation, setDragPreparation] = useState<{ token: string; versionId: string; name: string }>()

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const items = await window.astraDesktop.listArtifactSeries(revision, workspaceId)
      setSeries(items)
      setSelectedSeriesId((current) => items.some((item) => item.id === current) ? current : items[0]?.id)
      setFailure('')
    } catch (cause) {
      setFailure(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoading(false)
    }
  }, [revision, workspaceId])
  useEffect(() => { void load() }, [load])

  const sourceOptions = useMemo(() => {
    const sources = new Map<string, string>()
    for (const item of series) for (const version of item.versions) {
      sources.set(version.source.conversationId, version.source.conversationTitle)
    }
    return [...sources.entries()].map(([value, label]) => ({ value, label }))
  }, [series])
  const visibleSeries = useMemo(() => series.filter((item) => {
    if (filter === 'favorite' && !item.favorite) return false
    if (filter === 'final' && !item.finalizedVersionId) return false
    if (kindFilter !== 'all' && !item.versions.some((version) => version.kind === kindFilter)) return false
    if (sourceFilter !== 'all' && !item.versions.some((version) => version.source.conversationId === sourceFilter)) return false
    if (recentFilter !== 'all') {
      const cutoff = Date.now() - (recentFilter === '7d' ? 7 : 30) * 24 * 60 * 60 * 1000
      if (!Number.isFinite(Date.parse(item.updatedAt)) || Date.parse(item.updatedAt) < cutoff) return false
    }
    const needle = query.trim().toLocaleLowerCase()
    if (!needle) return true
    return [item.name, ...item.versions.flatMap((version) => [version.name, version.source.conversationTitle])]
      .some((value) => value.toLocaleLowerCase().includes(needle))
  }), [filter, kindFilter, query, recentFilter, series, sourceFilter])
  const selected = series.find((item) => item.id === selectedSeriesId)
  const versions = useMemo(() => [...(selected?.versions ?? [])].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)), [selected])
  const selectedVersion = versions.find((item) => item.id === selectedVersionId) ?? versions.at(-1)
  const availableVersion = selectedVersion?.availability === 'available' ? selectedVersion : undefined
  const selectedIsFinal = Boolean(selectedVersion && selectedVersion.id === selected?.finalizedVersionId)

  useEffect(() => { setNameDraft(selected?.name ?? '') }, [selected?.id, selected?.name])
  useEffect(() => {
    setPreview(undefined)
    setDiff(undefined)
    setComparison(undefined)
    setDragPreparation(undefined)
  }, [selectedSeriesId, selectedVersionId])

  const run = useCallback(async (action: () => Promise<void>) => {
    try {
      await action()
      setFailure('')
    } catch (cause) {
      setFailure(cause instanceof Error ? cause.message : String(cause))
    }
  }, [])
  const patch = (patchValue: Parameters<typeof window.astraDesktop.updateArtifactSeries>[3]): Promise<void> => {
    if (!selected) return Promise.resolve()
    return run(async () => {
      await window.astraDesktop.updateArtifactSeries(revision, workspaceId, selected.id, patchValue)
      await load()
    })
  }
  const prepareDrag = () => {
    if (!availableVersion) return
    void run(async () => {
      const prepared = await window.astraDesktop.prepareArtifactVersionDrag(revision, workspaceId, availableVersion.id)
      setDragPreparation({ ...prepared, versionId: availableVersion.id })
    })
  }
  const finalizeSelected = () => {
    if (!selected || !selectedVersion || (!selectedIsFinal && !availableVersion)) return
    modal.confirm({
      title: selectedIsFinal ? ui("取消定稿") : ui("将当前版本定稿"),
      content: selectedIsFinal
        ? ui("撤销定稿会保留全部历史版本。")
        : selected.finalizedVersionId
          ? ui("切换定稿只会改变标记，不会修改或删除其他版本。")
          : ui("定稿只标记版本，不会修改项目文件。"),
      onOk: () => patch({ finalizedVersionId: selectedIsFinal ? null : selectedVersion.id }),
    })
  }
  const selectSeries = (id: string) => {
    setSelectedSeriesId(id)
    setSelectedVersionId(undefined)
    setCompareId(undefined)
    setMergeTarget(undefined)
  }
  const compare = () => {
    if (!selectedVersion || !compareId) return
    const other = versions.find((version) => version.id === compareId)
    if (!other) return
    void run(async () => {
      const result = await window.astraDesktop.diffArtifactVersions(revision, workspaceId, compareId, selectedVersion.id)
      setDiff(result)
      if (result.kind === 'external') {
        const [left, right] = await Promise.all([
          window.astraDesktop.previewArtifactVersion(revision, workspaceId, other.id),
          window.astraDesktop.previewArtifactVersion(revision, workspaceId, selectedVersion.id),
        ])
        setComparison({ leftName: other.name, rightName: selectedVersion.name, left, right })
      } else setComparison(undefined)
    })
  }

  return (
    <Drawer open title={ui("工作区成果")} onClose={onClose} size={1040} className="artifact-library-drawer">
      {failure && <Alert type="error" title={productText(failure)} showIcon closable={{ onClose: () => setFailure('') }} />}
      <div className="artifact-library-toolbar">
        <Input.Search allowClear value={query} onChange={(event) => setQuery(event.target.value)} placeholder={ui("搜索成果名称")} aria-label={ui("搜索成果名称")} />
        <Segmented value={filter} onChange={(value) => setFilter(value as typeof filter)} options={[
          { value: 'all', label: ui("全部成果") },
          { value: 'favorite', label: ui("已收藏") },
          { value: 'final', label: ui("已定稿") },
        ]} />
        <Select aria-label={ui("文件类型")} value={kindFilter} onChange={setKindFilter} options={[
          { value: 'all', label: ui("全部类型") },
          { value: 'text', label: ui("文本") },
          { value: 'image', label: ui("图片") },
          { value: 'document', label: ui("文档") },
          { value: 'archive', label: ui("压缩包") },
        ]} />
        <Select aria-label={ui("来源会话")} value={sourceFilter} onChange={setSourceFilter} options={[
          { value: 'all', label: ui("全部来源") }, ...sourceOptions,
        ]} />
        <Select aria-label={ui("最近更新时间")} value={recentFilter} onChange={setRecentFilter} options={[
          { value: 'all', label: ui("全部时间") },
          { value: '7d', label: ui("最近 7 天") },
          { value: '30d', label: ui("最近 30 天") },
        ]} />
      </div>
      <div className="artifact-library-layout">
        <section className="artifact-series-list" aria-label={ui("成果系列")}>
          {!loading && visibleSeries.length === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={ui("没有符合条件的成果。")} /> : (
            <ul>
              {visibleSeries.map((item) => {
                const latest = item.versions.at(-1)
                return (
                  <li key={item.id} className={item.id === selectedSeriesId ? 'is-selected' : ''}>
                    <button type="button" data-series-id={item.id} onClick={() => selectSeries(item.id)}>
                      <strong>{item.name}</strong>
                      <small>{ui`${item.versions.length} 个版本`} · {latest?.source.conversationTitle || ''}</small>
                      <small>{latest ? new Date(latest.createdAt).toLocaleString() : ''}</small>
                      {item.finalizedVersionId && <Tag color="green">{ui("定稿")}</Tag>}
                    </button>
                    <Tooltip title={item.favorite ? ui("取消收藏") : ui("收藏成果")}>
                      <Button type="text" aria-label={item.favorite ? ui("取消收藏") : ui("收藏成果")} icon={item.favorite ? <StarFilled /> : <StarOutlined />} onClick={() => {
                        void run(async () => {
                          await window.astraDesktop.updateArtifactSeries(revision, workspaceId, item.id, { favorite: !item.favorite })
                          await load()
                        })
                      }} />
                    </Tooltip>
                  </li>
                )
              })}
            </ul>
          )}
        </section>
        <section className="artifact-version-detail" aria-label={ui("成果版本详情")}>
          {!selected ? <Empty description={ui("选择一个成果查看版本。")} /> : (
            <>
              <div className="artifact-series-heading">
                <Input value={nameDraft} aria-label={ui("成果名称")} onChange={(event) => setNameDraft(event.target.value)}
                  onBlur={() => {
                    const name = nameDraft.trim()
                    if (name && name !== selected.name) void patch({ name })
                    else setNameDraft(selected.name)
                  }}
                  onPressEnter={(event) => event.currentTarget.blur()} />
                <Button type={selectedIsFinal ? 'default' : 'primary'} disabled={!selectedVersion || (!selectedIsFinal && !availableVersion)} onClick={finalizeSelected}>
                  {selectedIsFinal ? ui("取消定稿") : ui("将当前版本定稿")}
                </Button>
              </div>
              <ol className="artifact-version-timeline">
                {versions.map((version, index) => (
                  <li key={version.id} className={version.id === selectedVersion?.id ? 'is-selected' : ''}>
                    <button type="button" data-version-id={version.id} onClick={() => setSelectedVersionId(version.id)}>
                      <span className="artifact-version-node" aria-hidden="true" />
                      <span><strong>{ui`版本 ${index + 1}`}</strong><small>{version.source.conversationTitle} · {new Date(version.createdAt).toLocaleString()}</small></span>
                      {index === versions.length - 1 && <Tag color="blue">{ui("最新")}</Tag>}
                      {version.id === selected.finalizedVersionId && <Tag color="green">{ui("定稿")}</Tag>}
                      {version.availability !== 'available' && <Tag color="orange">{productText(version.availability)}</Tag>}
                    </button>
                  </li>
                ))}
              </ol>
              {selectedVersion && (
                <div className="artifact-version-actions">
                  <p>{selectedVersion.name} · {selectedVersion.size === null ? ui("大小未知") : formatFileSize(selectedVersion.size)} · {selectedVersion.mimeType}</p>
                  <Space wrap>
                    <Button disabled={!availableVersion} onClick={() => void run(async () => setPreview({ name: selectedVersion.name, value: await window.astraDesktop.previewArtifactVersion(revision, workspaceId, selectedVersion.id) }))}>{ui("预览")}</Button>
                    <Button disabled={!availableVersion} onClick={() => void run(() => window.astraDesktop.openArtifactVersion(revision, workspaceId, selectedVersion.id))}>{ui("打开附件")}</Button>
                    <Button disabled={!availableVersion} onClick={() => void run(() => window.astraDesktop.revealArtifactVersion(revision, workspaceId, selectedVersion.id))}>{ui("在文件夹中显示")}</Button>
                    <Button disabled={!availableVersion} icon={<DownloadOutlined />} onClick={() => void run(async () => { await window.astraDesktop.saveArtifactVersionAs(revision, workspaceId, selectedVersion.id) })}>{ui("另存为")}</Button>
                    <Button type="link" onClick={() => onReveal(selectedVersion.source.conversationId, selectedVersion.source.messageId)}>{ui("跳到来源消息")}</Button>
                  </Space>
                  <div className="artifact-version-secondary-actions">
                    <Select aria-label={ui("对比版本")} placeholder={ui("对比版本")} value={compareId} onChange={setCompareId}
                      options={versions.filter((item) => item.id !== selectedVersion.id).map((item) => ({ value: item.id, label: `${item.name} · ${new Date(item.createdAt).toLocaleString()}` }))} />
                    <Button icon={<DiffOutlined />} disabled={!compareId || !availableVersion} onClick={compare}>{ui("比较版本")}</Button>
                    <Button type="primary" disabled={!availableVersion} onClick={() => void run(async () => onContinue(await window.astraDesktop.prepareArtifactContinuation(revision, workspaceId, selectedVersion.id)))}>{ui("基于此版本继续")}</Button>
                  </div>
                  <div className="artifact-version-secondary-actions">
                    <Select aria-label={ui("合并到成果")} placeholder={ui("合并到成果")} value={mergeTarget} onChange={setMergeTarget}
                      options={series.filter((item) => item.id !== selected.id).map((item) => ({ value: item.id, label: item.name }))} />
                    <Button disabled={!mergeTarget} onClick={() => modal.confirm({
                      title: ui("合并成果系列"),
                      content: ui("源系列的版本将移入目标系列，此操作会改变版本归属。"),
                      onOk: () => run(async () => {
                        await window.astraDesktop.mergeArtifactSeries(revision, workspaceId, mergeTarget!, selected.id)
                        setSelectedSeriesId(mergeTarget)
                        setMergeTarget(undefined)
                        await load()
                      }),
                    })}>{ui("合并系列")}</Button>
                    <Button onClick={() => modal.confirm({
                      title: ui("拆分成果版本"),
                      content: ui("将此版本及其后续版本拆成新的成果系列？"),
                      onOk: () => run(async () => {
                        const id = await window.astraDesktop.splitArtifactSeries(revision, workspaceId, selectedVersion.id)
                        setSelectedSeriesId(id)
                        await load()
                      }),
                    })}>{ui("从此版本拆分")}</Button>
                    <Tooltip title={dragPreparation?.versionId === selectedVersion.id ? ui("拖到支持文件拖入的应用") : ui("先准备可拖出的文件")}>
                      <Button draggable={dragPreparation?.versionId === selectedVersion.id} disabled={!availableVersion} onClick={prepareDrag}
                        onDragStart={(event) => {
                          if (dragPreparation?.versionId !== selectedVersion.id) { event.preventDefault(); return }
                          event.dataTransfer.setData('text/plain', dragPreparation.name)
                          window.astraDesktop.startArtifactVersionDrag(dragPreparation.token)
                        }}>{dragPreparation?.versionId === selectedVersion.id ? ui("拖出成果") : ui("准备拖出")}</Button>
                    </Tooltip>
                  </div>
                </div>
              )}
            </>
          )}
        </section>
      </div>
      <Modal open={!!preview} title={preview?.name} footer={null} onCancel={() => setPreview(undefined)} width={900}>
        {preview && <ArtifactPreviewPane preview={preview.value} />}
      </Modal>
      <Modal open={!!diff} title={ui("版本比较")} footer={null} onCancel={() => { setDiff(undefined); setComparison(undefined) }} width={1100}>
        {comparison ? (
          <div className="artifact-version-comparison">
            <section><h3>{comparison.leftName}</h3><ArtifactPreviewPane preview={comparison.left} /></section>
            <section><h3>{comparison.rightName}</h3><ArtifactPreviewPane preview={comparison.right} /></section>
          </div>
        ) : diff?.kind === 'text' ? (
          <pre className="artifact-library-diff">{diff.lines.map((line) => `${line.kind === 'added' ? '+' : line.kind === 'removed' ? '-' : ' '}${line.text}`).join('\n')}</pre>
        ) : diff?.kind === 'external' ? (
          <p>{ui("这些版本是二进制成果，请分别打开后比较。")}</p>
        ) : null}
      </Modal>
    </Drawer>
  )
}

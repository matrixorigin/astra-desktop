import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  ARTIFACT_LIBRARY_SCHEMA_VERSION,
  type ArtifactAvailability,
  type ArtifactContinuation,
  type ArtifactDiff,
  type ArtifactDiffLine,
  type ArtifactPreview,
  type ArtifactSeries,
  type ArtifactSeriesPatch,
  type ArtifactSource,
  type ArtifactVersion,
} from '@shared/artifact-library'
import type { FileAttachment } from '@shared/types'

const MAX_TEXT_BYTES = 2_000_000
const MAX_DIFF_LINES = 4_000

type StoredAvailability = 'available' | 'link-only' | 'unknown'
type StoredVersion = Omit<ArtifactVersion, 'seriesId' | 'availability'> & {
  availability: StoredAvailability
  snapshotFile?: string
}
type StoredSeries = Omit<ArtifactSeries, 'versions'> & {
  owner: string
  versions: StoredVersion[]
}
type StoredLibrary = {
  schemaVersion: typeof ARTIFACT_LIBRARY_SCHEMA_VERSION
  series: StoredSeries[]
}

export type ArtifactCapture = {
  owner: string
  workspaceId: string
  source: ArtifactSource
  attachment: FileAttachment
  createdAt: string
  parentVersionId?: string
}

export type HistoricalArtifact = Omit<ArtifactCapture, 'parentVersionId'> & {
  appOwnedSnapshot: boolean
}

function emptyLibrary(): StoredLibrary {
  return { schemaVersion: ARTIFACT_LIBRARY_SCHEMA_VERSION, series: [] }
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function versionId(owner: string, workspaceId: string, source: ArtifactSource): string {
  return `version-${digest([owner, workspaceId, source.conversationId, source.messageId, source.attachmentId]).slice(0, 40)}`
}

function initialSeriesId(owner: string, workspaceId: string, source: ArtifactSource): string {
  return `series-${digest([owner, workspaceId, source.conversationId, source.messageId, source.attachmentId]).slice(0, 40)}`
}

function sha256(contents: Uint8Array): string {
  return createHash('sha256').update(contents).digest('hex')
}

function validName(value: string): string {
  const name = value.trim()
  if (!name) throw new Error('成果名称不能为空。')
  if (name.length > 160) throw new Error('成果名称不能超过 160 个字符。')
  return name
}

function publicVersion(seriesId: string, version: StoredVersion, availability: ArtifactAvailability): ArtifactVersion {
  const { snapshotFile: _snapshotFile, ...rest } = version
  return { ...rest, seriesId, availability }
}

function publicSeries(series: StoredSeries, versions: ArtifactVersion[]): ArtifactSeries {
  const { owner: _owner, ...rest } = series
  return { ...rest, versions }
}

function located(library: StoredLibrary, owner: string, workspaceId: string, id: string) {
  for (const series of library.series) {
    if (series.owner !== owner || series.workspaceId !== workspaceId) continue
    const version = series.versions.find((candidate) => candidate.id === id)
    if (version) return { series, version }
  }
  throw new Error('成果版本不存在，或不属于当前账号和工作区。')
}

function latestTime(versions: StoredVersion[], fallback: string): string {
  return versions.reduce((latest, version) => version.createdAt > latest ? version.createdAt : latest, fallback)
}

/** A conservative line diff: exact common edges and explicit removed/added middle blocks. */
export function artifactTextDiff(leftText: string, rightText: string): { lines: ArtifactDiffLine[]; truncated: boolean } {
  const left = leftText.split('\n')
  const right = rightText.split('\n')
  let prefix = 0
  while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) prefix += 1
  let suffix = 0
  while (suffix < left.length - prefix && suffix < right.length - prefix
    && left[left.length - suffix - 1] === right[right.length - suffix - 1]) suffix += 1
  const lines: ArtifactDiffLine[] = [
    ...left.slice(0, prefix).map((text) => ({ kind: 'same' as const, text })),
    ...left.slice(prefix, left.length - suffix).map((text) => ({ kind: 'removed' as const, text })),
    ...right.slice(prefix, right.length - suffix).map((text) => ({ kind: 'added' as const, text })),
    ...(suffix ? left.slice(left.length - suffix).map((text) => ({ kind: 'same' as const, text })) : []),
  ]
  return { lines: lines.slice(0, MAX_DIFF_LINES), truncated: lines.length > MAX_DIFF_LINES }
}

/**
 * Independent, schema-versioned artifact metadata and immutable snapshots.
 * No project path is ever used as a version's byte source after capture.
 */
export class ArtifactLibraryStore {
  private readonly metadataFile: string
  private readonly snapshotRoot: string
  private data: StoredLibrary | undefined
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(root: string) {
    this.metadataFile = path.join(root, 'library.json')
    this.snapshotRoot = path.join(root, 'snapshots')
  }

  private async load(): Promise<StoredLibrary> {
    if (this.data) return this.data
    let serialized: string
    try {
      serialized = await readFile(this.metadataFile, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.data = emptyLibrary()
        return this.data
      }
      throw new Error('无法读取成果库，请检查磁盘和文件权限。', { cause: error })
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(serialized)
    } catch (error) {
      throw new Error('成果库元数据已损坏，原文件已保留。', { cause: error })
    }
    const candidate = parsed as Partial<StoredLibrary> | null
    if (!candidate || candidate.schemaVersion !== ARTIFACT_LIBRARY_SCHEMA_VERSION || !Array.isArray(candidate.series)) {
      throw new Error('成果库 schema 版本不受支持或格式无效，原文件已保留。')
    }
    for (const series of candidate.series) {
      if (!series || typeof series.id !== 'string' || typeof series.owner !== 'string'
        || typeof series.workspaceId !== 'string' || !Array.isArray(series.versions)) {
        throw new Error('成果库元数据格式无效，原文件已保留。')
      }
    }
    this.data = candidate as StoredLibrary
    return this.data
  }

  private async persist(library: StoredLibrary): Promise<void> {
    await mkdir(path.dirname(this.metadataFile), { recursive: true })
    const temporary = `${this.metadataFile}.${process.pid}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, `${JSON.stringify(library, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      await rename(temporary, this.metadataFile)
    } finally {
      await unlink(temporary).catch(() => undefined)
    }
  }

  private async mutate<T>(change: (library: StoredLibrary) => T | Promise<T>): Promise<T> {
    const operation = this.writeQueue.then(async () => {
      const current = await this.load()
      const draft = structuredClone(current)
      const result = await change(draft)
      await this.persist(draft)
      this.data = draft
      return result
    })
    this.writeQueue = operation.then(() => undefined, () => undefined)
    return operation
  }

  private snapshotPath(version: StoredVersion): string | null {
    if (!version.snapshotFile || !/^version-[\da-f]+\.bin$/.test(version.snapshotFile)) return null
    return path.join(this.snapshotRoot, version.snapshotFile)
  }

  private async availability(version: StoredVersion): Promise<ArtifactAvailability> {
    if (version.availability !== 'available') return version.availability
    const file = this.snapshotPath(version)
    if (!file) return 'missing'
    try {
      const contents = await readFile(file)
      if (!version.sha256 || version.size === null) return 'unknown'
      return contents.length === version.size && sha256(contents) === version.sha256 ? 'available' : 'hash-mismatch'
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
      throw error
    }
  }

  private async writeSnapshot(id: string, contents: Buffer): Promise<string> {
    await mkdir(this.snapshotRoot, { recursive: true })
    const name = `${id}.bin`
    const target = path.join(this.snapshotRoot, name)
    const temporary = path.join(this.snapshotRoot, `.${id}.${randomUUID()}.tmp`)
    try {
      await writeFile(temporary, contents, { flag: 'wx', mode: 0o600 })
      try {
        // link publishes a fully-written inode without replacing an existing immutable version.
        await link(temporary, target)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        const existing = await readFile(target)
        if (sha256(existing) !== sha256(contents)) throw new Error('成果版本 ID 与既有快照冲突，已拒绝覆盖。')
      }
    } finally {
      await unlink(temporary).catch(() => undefined)
    }
    return name
  }

  async capturePublished(input: ArtifactCapture): Promise<ArtifactVersion> {
    // This is the live publication boundary. Historical discovery never calls this method.
    const contents = await readFile(input.attachment.path)
    const id = versionId(input.owner, input.workspaceId, input.source)
    const hash = sha256(contents)
    const snapshotFile = await this.writeSnapshot(id, contents)
    const createdAt = input.createdAt
    return this.mutate((library) => {
      const parent = input.parentVersionId ? located(library, input.owner, input.workspaceId, input.parentVersionId) : undefined
      const seriesId = parent?.series.id ?? initialSeriesId(input.owner, input.workspaceId, input.source)
      const existingSeries = library.series.find((series) => series.id === seriesId && series.owner === input.owner)
      const existing = existingSeries?.versions.find((version) => version.id === id)
      if (existing) {
        if (existing.sha256 !== hash || existing.size !== contents.length) throw new Error('同一成果来源的字节已变化，已拒绝覆盖旧版本。')
        return publicVersion(seriesId, existing, 'available')
      }
      const version: StoredVersion = {
        id,
        name: input.attachment.name,
        mimeType: input.attachment.mimeType,
        kind: input.attachment.kind,
        size: contents.length,
        sha256: hash,
        availability: 'available',
        snapshotFile,
        createdAt,
        ...(input.parentVersionId ? { parentVersionId: input.parentVersionId } : {}),
        source: { ...input.source },
      }
      if (existingSeries) {
        if (existingSeries.workspaceId !== input.workspaceId) throw new Error('成果系列不属于当前工作区。')
        existingSeries.versions.push(version)
        existingSeries.updatedAt = latestTime(existingSeries.versions, existingSeries.updatedAt)
      } else {
        if (parent) throw new Error('父成果系列不属于当前账号和工作区。')
        library.series.push({
          id: seriesId,
          owner: input.owner,
          workspaceId: input.workspaceId,
          name: validName(input.attachment.name),
          favorite: false,
          finalizedVersionId: null,
          createdAt,
          updatedAt: createdAt,
          versions: [version],
        })
      }
      return publicVersion(seriesId, version, 'available')
    })
  }

  async registerHistorical(inputs: HistoricalArtifact[]): Promise<void> {
    if (!inputs.length) return
    await this.mutate((library) => {
      for (const input of inputs) {
        const id = versionId(input.owner, input.workspaceId, input.source)
        const seriesId = initialSeriesId(input.owner, input.workspaceId, input.source)
        if (library.series.some((series) => series.owner === input.owner && series.versions.some((version) => version.id === id))) continue
        const version: StoredVersion = {
          id,
          name: input.attachment.name,
          mimeType: input.attachment.mimeType,
          kind: input.attachment.kind,
          size: Number.isFinite(input.attachment.size) && input.attachment.size >= 0 ? input.attachment.size : null,
          sha256: null,
          availability: input.appOwnedSnapshot ? 'unknown' : 'link-only',
          createdAt: input.createdAt,
          source: { ...input.source },
        }
        const series = library.series.find((candidate) => candidate.id === seriesId && candidate.owner === input.owner)
        if (series) series.versions.push(version)
        else library.series.push({
          id: seriesId,
          owner: input.owner,
          workspaceId: input.workspaceId,
          name: validName(input.attachment.name),
          favorite: false,
          finalizedVersionId: null,
          createdAt: input.createdAt,
          updatedAt: input.createdAt,
          versions: [version],
        })
      }
    })
  }

  async list(owner: string, workspaceId: string): Promise<ArtifactSeries[]> {
    await this.writeQueue
    const library = await this.load()
    const result: ArtifactSeries[] = []
    for (const series of library.series) {
      if (series.owner !== owner || series.workspaceId !== workspaceId) continue
      const versions = await Promise.all(series.versions.map(async (version) => publicVersion(series.id, version, await this.availability(version))))
      versions.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      result.push(publicSeries(series, versions))
    }
    return result.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.name.localeCompare(b.name))
  }

  async updateSeries(owner: string, workspaceId: string, seriesId: string, patch: ArtifactSeriesPatch): Promise<void> {
    await this.mutate((library) => {
      const series = library.series.find((candidate) => candidate.id === seriesId && candidate.owner === owner && candidate.workspaceId === workspaceId)
      if (!series) throw new Error('成果系列不存在，或不属于当前账号和工作区。')
      if (patch.name !== undefined) series.name = validName(patch.name)
      if (patch.favorite !== undefined) series.favorite = patch.favorite
      if (patch.finalizedVersionId !== undefined) {
        if (patch.finalizedVersionId !== null && !series.versions.some((version) => version.id === patch.finalizedVersionId)) {
          throw new Error('定稿版本不属于这个成果系列。')
        }
        series.finalizedVersionId = patch.finalizedVersionId
      }
    })
  }

  async merge(owner: string, workspaceId: string, targetSeriesId: string, sourceSeriesId: string): Promise<void> {
    if (targetSeriesId === sourceSeriesId) throw new Error('请选择两个不同的成果系列。')
    await this.mutate((library) => {
      const target = library.series.find((series) => series.id === targetSeriesId && series.owner === owner && series.workspaceId === workspaceId)
      const source = library.series.find((series) => series.id === sourceSeriesId && series.owner === owner && series.workspaceId === workspaceId)
      if (!target || !source) throw new Error('成果系列不存在，或不属于当前账号和工作区。')
      if (target.finalizedVersionId && source.finalizedVersionId && target.finalizedVersionId !== source.finalizedVersionId) {
        throw new Error('两个系列各自已有定稿。请先撤销其中一个定稿，再手动合并。')
      }
      target.versions.push(...source.versions)
      target.finalizedVersionId ||= source.finalizedVersionId
      target.updatedAt = latestTime(target.versions, target.updatedAt)
      library.series = library.series.filter((series) => series !== source)
    })
  }

  async split(owner: string, workspaceId: string, rootVersionId: string): Promise<string> {
    const newSeriesId = `series-${randomUUID()}`
    await this.mutate((library) => {
      const { series, version } = located(library, owner, workspaceId, rootVersionId)
      if (series.versions.length === 1) throw new Error('单版本成果无需拆分。')
      const moving = new Set<string>([rootVersionId])
      let changed = true
      while (changed) {
        changed = false
        for (const candidate of series.versions) {
          if (candidate.parentVersionId && moving.has(candidate.parentVersionId) && !moving.has(candidate.id)) {
            moving.add(candidate.id)
            changed = true
          }
        }
      }
      const versions = series.versions.filter((candidate) => moving.has(candidate.id))
      series.versions = series.versions.filter((candidate) => !moving.has(candidate.id))
      if (version.parentVersionId && !moving.has(version.parentVersionId)) delete version.parentVersionId
      const finalizedVersionId = series.finalizedVersionId && moving.has(series.finalizedVersionId) ? series.finalizedVersionId : null
      if (finalizedVersionId) series.finalizedVersionId = null
      series.updatedAt = latestTime(series.versions, series.createdAt)
      library.series.push({
        id: newSeriesId,
        owner,
        workspaceId,
        name: `${series.name}（拆分）`,
        favorite: false,
        finalizedVersionId,
        createdAt: version.createdAt,
        updatedAt: latestTime(versions, version.createdAt),
        versions,
      })
    })
    return newSeriesId
  }

  async verifiedFile(owner: string, workspaceId: string, id: string): Promise<{ path: string; contents: Buffer; version: ArtifactVersion }> {
    await this.writeQueue
    const library = await this.load()
    const { series, version } = located(library, owner, workspaceId, id)
    const availability = await this.availability(version)
    if (availability !== 'available') {
      const reasons: Record<Exclude<ArtifactAvailability, 'available'>, string> = {
        missing: '成果快照已缺失，元数据和版本关系仍保留。',
        'link-only': '此历史成果仅保留链接，没有可验证的版本快照。',
        'hash-mismatch': '成果快照的大小或 SHA-256 与记录不匹配，已拒绝读取。',
        unknown: '历史成果缺少原始字节或 SHA-256，无法确认当前内容就是该版本。',
      }
      throw new Error(reasons[availability])
    }
    const file = this.snapshotPath(version)
    if (!file) throw new Error('成果快照已缺失。')
    // Re-read at the operation boundary; list() availability is never used as proof.
    const contents = await readFile(file)
    if (contents.length !== version.size || sha256(contents) !== version.sha256) {
      throw new Error('成果快照在读取时校验失败，已拒绝使用。')
    }
    return { path: file, contents, version: publicVersion(series.id, version, 'available') }
  }

  async preview(owner: string, workspaceId: string, id: string): Promise<ArtifactPreview> {
    const { contents, version } = await this.verifiedFile(owner, workspaceId, id)
    if (version.kind === 'image') return { kind: 'image', url: `data:${version.mimeType};base64,${contents.toString('base64')}` }
    if (['application/pdf', 'application/vnd.ms-powerpoint', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'].includes(version.mimeType)) {
      return { kind: 'document', name: version.name, mimeType: version.mimeType, dataUrl: `data:${version.mimeType};base64,${contents.toString('base64')}` }
    }
    if (version.kind !== 'text') return { kind: 'external' }
    if (contents.length > MAX_TEXT_BYTES) throw new Error('文本成果超过 2 MB，请使用系统应用打开。')
    return { kind: 'text', content: contents.toString('utf8') }
  }

  async prepareContinuation(owner: string, workspaceId: string, id: string): Promise<ArtifactContinuation> {
    const { contents, version } = await this.verifiedFile(owner, workspaceId, id)
    return {
      parentVersionId: id,
      file: {
        name: version.name,
        mimeType: version.mimeType,
        size: contents.length,
        dataUrl: `data:${version.mimeType};base64,${contents.toString('base64')}`,
      },
    }
  }

  async validateContinuation(owner: string, workspaceId: string, parentVersionId: string, files: Array<{ dataUrl: string }>): Promise<void> {
    const parent = await this.verifiedFile(owner, workspaceId, parentVersionId)
    const matches = files.some((file) => {
      const encoded = /^data:[^,]*;base64,([A-Za-z\d+/=]+)$/.exec(file.dataUrl)?.[1]
      return encoded ? sha256(Buffer.from(encoded, 'base64')) === parent.version.sha256 : false
    })
    if (!matches) throw new Error('继续修改必须保留所选版本的原始附件；如已替换文件，请取消父版本关联。')
  }

  async diff(owner: string, workspaceId: string, leftId: string, rightId: string): Promise<ArtifactDiff> {
    const [left, right] = await Promise.all([
      this.verifiedFile(owner, workspaceId, leftId),
      this.verifiedFile(owner, workspaceId, rightId),
    ])
    const leftSummary = { id: left.version.id, name: left.version.name, createdAt: left.version.createdAt }
    const rightSummary = { id: right.version.id, name: right.version.name, createdAt: right.version.createdAt }
    if (left.version.kind !== 'text' || right.version.kind !== 'text') {
      return { kind: 'external', left: { ...leftSummary, size: left.version.size }, right: { ...rightSummary, size: right.version.size } }
    }
    if (left.contents.length > MAX_TEXT_BYTES || right.contents.length > MAX_TEXT_BYTES) {
      throw new Error('超过 2 MB 的文本暂不支持差异预览，请分别打开两个版本。')
    }
    const diff = artifactTextDiff(left.contents.toString('utf8'), right.contents.toString('utf8'))
    return { kind: 'text', left: leftSummary, right: rightSummary, ...diff }
  }
}

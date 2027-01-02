import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import type { FileAttachment } from '@shared/types'
import { artifactTextDiff, ArtifactLibraryStore, type ArtifactCapture } from '../src/main/artifact-library'

const roots: string[] = []
async function root(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'astra-artifact-library-'))
  roots.push(directory)
  return directory
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

function attachment(id: string, filePath: string, name = '报告.md', kind = 'text'): FileAttachment {
  return { id, name, path: filePath, mimeType: kind === 'text' ? 'text/markdown' : 'application/octet-stream', size: 0, kind: kind as FileAttachment['kind'] }
}

async function capture(rootDirectory: string, id: string, contents: string, overrides: Partial<ArtifactCapture> = {}): Promise<ArtifactCapture> {
  const filePath = path.join(rootDirectory, `${id}.source`)
  await writeFile(filePath, contents)
  return {
    owner: 'owner-a',
    workspaceId: 'workspace-a',
    source: { conversationId: `conversation-${id}`, messageId: `message-${id}`, attachmentId: id, conversationTitle: `来源 ${id}` },
    attachment: attachment(id, filePath),
    createdAt: `2027-01-0${id.length}T00:00:00.000Z`,
    ...overrides,
  }
}

describe('ArtifactLibraryStore', () => {
  it('keeps stable IDs, isolates owner/workspace, and never merges by name, path or hash', async () => {
    const directory = await root()
    const store = new ArtifactLibraryStore(path.join(directory, 'library'))
    const first = await capture(directory, 'one', 'same bytes')
    const second = await capture(directory, 'two', 'same bytes', {
      attachment: attachment('two', path.join(directory, 'one.source')),
    })
    const v1 = await store.capturePublished(first)
    const childInput = await capture(directory, 'three', 'child bytes', { parentVersionId: v1.id })
    const child = await store.capturePublished(childInput)
    const independent = await store.capturePublished(second)

    expect(independent.seriesId).not.toBe(v1.seriesId)
    expect(independent.sha256).toBe(v1.sha256)
    expect(child.seriesId).toBe(v1.seriesId)
    expect(child.parentVersionId).toBe(v1.id)
    expect(await store.list('owner-b', 'workspace-a')).toEqual([])
    expect(await store.list('owner-a', 'workspace-b')).toEqual([])

    const reopened = new ArtifactLibraryStore(path.join(directory, 'library'))
    expect(await reopened.list('owner-a', 'workspace-a')).toEqual(await store.list('owner-a', 'workspace-a'))
    expect((await reopened.verifiedFile('owner-a', 'workspace-a', v1.id)).contents.toString()).toBe('same bytes')
    await expect(reopened.verifiedFile('owner-b', 'workspace-a', v1.id)).rejects.toThrow('不属于当前账号和工作区')
    expect((await readdir(path.join(directory, 'library'))).filter((name) => name.includes('.tmp'))).toEqual([])
  })

  it('reads captured bytes instead of an overwritten original and reports missing/tampered snapshots honestly', async () => {
    const directory = await root()
    const store = new ArtifactLibraryStore(path.join(directory, 'library'))
    const input = await capture(directory, 'one', 'version one')
    const version = await store.capturePublished(input)
    const hash = createHash('sha256').update('version one').digest('hex')
    expect(version.sha256).toBe(hash)

    await writeFile(input.attachment.path, 'overwritten project file')
    expect((await store.preview('owner-a', 'workspace-a', version.id))).toEqual({ kind: 'text', content: 'version one' })
    const snapshot = path.join(directory, 'library', 'snapshots', `${version.id}.bin`)
    await writeFile(snapshot, 'tampered')
    expect((await store.list('owner-a', 'workspace-a'))[0].versions[0].availability).toBe('hash-mismatch')
    await expect(store.verifiedFile('owner-a', 'workspace-a', version.id)).rejects.toThrow('SHA-256')

    await unlink(snapshot)
    const missing = (await store.list('owner-a', 'workspace-a'))[0].versions[0]
    expect(missing).toMatchObject({ id: version.id, availability: 'missing' })
    // A new store observes the deletion while preserving all metadata.
    const reopened = new ArtifactLibraryStore(path.join(directory, 'library'))
    expect((await reopened.list('owner-a', 'workspace-a'))[0].versions[0]).toMatchObject({ id: version.id, availability: 'missing' })
    await expect(reopened.verifiedFile('owner-a', 'workspace-a', version.id)).rejects.toThrow('元数据和版本关系仍保留')
  })

  it('registers history without reading its current path or inventing a hash', async () => {
    const directory = await root()
    const store = new ArtifactLibraryStore(path.join(directory, 'library'))
    const historical = await capture(directory, 'legacy', 'current path must not be read')
    await store.registerHistorical([
      { ...historical, appOwnedSnapshot: true },
      { ...historical, source: { ...historical.source, attachmentId: 'external' }, attachment: attachment('external', historical.attachment.path), appOwnedSnapshot: false },
    ])
    await writeFile(historical.attachment.path, 'replacement bytes')

    const series = await store.list('owner-a', 'workspace-a')
    expect(series.flatMap((item) => item.versions).map((version) => [version.availability, version.sha256]).sort()).toEqual([
      ['link-only', null],
      ['unknown', null],
    ])
    expect((await readFile(historical.attachment.path, 'utf8'))).toBe('replacement bytes')
    for (const item of series.flatMap((entry) => entry.versions)) {
      await expect(store.preview('owner-a', 'workspace-a', item.id)).rejects.toThrow(/无法确认|仅保留链接/)
    }
  })

  it('persists rename/favorite/finalize and supports explicit merge and branch split without touching source files', async () => {
    const directory = await root()
    const libraryRoot = path.join(directory, 'library')
    const store = new ArtifactLibraryStore(libraryRoot)
    const v1 = await store.capturePublished(await capture(directory, 'one', 'v1'))
    const v2 = await store.capturePublished(await capture(directory, 'two', 'v2', { parentVersionId: v1.id, source: { conversationId: 'c2', messageId: 'm2', attachmentId: 'two', conversationTitle: '二' } }))
    const v3 = await store.capturePublished(await capture(directory, 'three', 'v3', { parentVersionId: v2.id, source: { conversationId: 'c3', messageId: 'm3', attachmentId: 'three', conversationTitle: '三' } }))
    const other = await store.capturePublished(await capture(directory, 'four', 'other'))

    await store.updateSeries('owner-a', 'workspace-a', v1.seriesId, { name: '董事会汇报', favorite: true, finalizedVersionId: v2.id })
    let current = (await store.list('owner-a', 'workspace-a')).find((series) => series.id === v1.seriesId)!
    expect(current).toMatchObject({ name: '董事会汇报', favorite: true, finalizedVersionId: v2.id })
    expect(current.versions.at(-1)?.id).toBe(v3.id)
    await store.updateSeries('owner-a', 'workspace-a', v1.seriesId, { finalizedVersionId: null })
    await store.merge('owner-a', 'workspace-a', v1.seriesId, other.seriesId)
    expect((await store.list('owner-a', 'workspace-a')).find((series) => series.id === other.seriesId)).toBeUndefined()

    const splitId = await store.split('owner-a', 'workspace-a', v2.id)
    const reopened = new ArtifactLibraryStore(libraryRoot)
    const split = (await reopened.list('owner-a', 'workspace-a')).find((series) => series.id === splitId)!
    expect(split.versions.map((version) => version.id)).toEqual([v2.id, v3.id])
    expect(split.versions[0].parentVersionId).toBeUndefined()
    expect(split.versions[1].parentVersionId).toBe(v2.id)
    const original = (await reopened.list('owner-a', 'workspace-a')).find((series) => series.id === v1.seriesId)!
    expect(original.versions.map((version) => version.id)).toEqual([v1.id, other.id])
    expect((await reopened.verifiedFile('owner-a', 'workspace-a', v2.id)).contents.toString()).toBe('v2')
  })

  it('verifies continuation bytes and diffs the two selected immutable versions', async () => {
    const directory = await root()
    const store = new ArtifactLibraryStore(path.join(directory, 'library'))
    const left = await store.capturePublished(await capture(directory, 'one', 'first\nold\nlast'))
    const right = await store.capturePublished(await capture(directory, 'two', 'first\nnew\nlast', { parentVersionId: left.id }))
    const diff = await store.diff('owner-a', 'workspace-a', left.id, right.id)
    expect(diff).toMatchObject({ kind: 'text' })
    if (diff.kind === 'text') {
      expect(diff.lines).toEqual([
        { kind: 'same', text: 'first' },
        { kind: 'removed', text: 'old' },
        { kind: 'added', text: 'new' },
        { kind: 'same', text: 'last' },
      ])
    }
    const continuation = await store.prepareContinuation('owner-a', 'workspace-a', left.id)
    await expect(store.validateContinuation('owner-a', 'workspace-a', left.id, [continuation.file])).resolves.toBeUndefined()
    const wrong = { ...continuation.file, dataUrl: 'data:text/markdown;base64,' + Buffer.from('wrong').toString('base64') }
    await expect(store.validateContinuation('owner-a', 'workspace-a', left.id, [wrong])).rejects.toThrow('必须保留所选版本')
    expect(artifactTextDiff('a\nb', 'a\nc').truncated).toBe(false)
  })

  it('offers separate-open fallback for non-text formats', async () => {
    const directory = await root()
    const store = new ArtifactLibraryStore(path.join(directory, 'library'))
    const leftInput = await capture(directory, 'one', 'pdf one')
    leftInput.attachment.kind = 'document'
    leftInput.attachment.mimeType = 'application/pdf'
    const rightInput = await capture(directory, 'two', 'pdf two')
    rightInput.attachment.kind = 'document'
    rightInput.attachment.mimeType = 'application/pdf'
    const left = await store.capturePublished(leftInput)
    const right = await store.capturePublished(rightInput)
    expect(await store.diff('owner-a', 'workspace-a', left.id, right.id)).toMatchObject({ kind: 'external' })
    expect(await store.preview('owner-a', 'workspace-a', left.id)).toEqual({
      kind: 'document', name: left.name, mimeType: 'application/pdf',
      dataUrl: 'data:application/pdf;base64,' + Buffer.from('pdf one').toString('base64'),
    })
    const wordInput = await capture(directory, 'word', 'word bytes')
    wordInput.attachment.kind = 'document'
    wordInput.attachment.mimeType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    const word = await store.capturePublished(wordInput)
    expect(await store.preview('owner-a', 'workspace-a', word.id)).toEqual({ kind: 'external' })
  })
})

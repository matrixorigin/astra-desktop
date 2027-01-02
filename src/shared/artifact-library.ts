export const ARTIFACT_LIBRARY_SCHEMA_VERSION = 1

export type ArtifactAvailability = 'available' | 'missing' | 'link-only' | 'hash-mismatch' | 'unknown'

export type ArtifactSource = {
  conversationId: string
  messageId: string
  attachmentId: string
  conversationTitle: string
}

export type ArtifactVersion = {
  id: string
  seriesId: string
  name: string
  mimeType: string
  kind: string
  size: number | null
  sha256: string | null
  availability: ArtifactAvailability
  createdAt: string
  parentVersionId?: string
  source: ArtifactSource
}

export type ArtifactSeries = {
  id: string
  workspaceId: string
  name: string
  favorite: boolean
  finalizedVersionId: string | null
  createdAt: string
  updatedAt: string
  versions: ArtifactVersion[]
}

export type ArtifactSeriesPatch = {
  name?: string
  favorite?: boolean
  finalizedVersionId?: string | null
}

export type ArtifactPreview =
  | { kind: 'image'; url: string }
  | { kind: 'text'; content: string }
  | { kind: 'document'; name: string; mimeType: string; dataUrl: string }
  | { kind: 'external' }

export type ArtifactContinuation = {
  parentVersionId: string
  file: {
    name: string
    mimeType: string
    size: number
    dataUrl: string
  }
}

export type ArtifactDiffLine = {
  kind: 'same' | 'added' | 'removed'
  text: string
}

export type ArtifactDiff =
  | {
      kind: 'text'
      left: Pick<ArtifactVersion, 'id' | 'name' | 'createdAt'>
      right: Pick<ArtifactVersion, 'id' | 'name' | 'createdAt'>
      lines: ArtifactDiffLine[]
      truncated: boolean
    }
  | {
      kind: 'external'
      left: Pick<ArtifactVersion, 'id' | 'name' | 'createdAt' | 'size'>
      right: Pick<ArtifactVersion, 'id' | 'name' | 'createdAt' | 'size'>
    }

export type ArtifactDragPreparation = {
  token: string
  name: string
}

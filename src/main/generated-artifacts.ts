import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'

const MARKDOWN_LINK = /!?\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|([^\s)\n]+))(?:\s+[^)\n]*)?\s*\)/g

function localArtifactPath(value: string): string | null {
  const candidate = value.trim()
  if (!candidate || candidate.startsWith('#')) return null
  try {
    if (/^file:/i.test(candidate)) {
      const url = new URL(candidate)
      return url.protocol === 'file:' ? decodeURIComponent(url.pathname) : null
    }
    // Remote links and non-file schemes must never become automatic downloads.
    if (/^[a-z][a-z\d+.-]*:/i.test(candidate) || candidate.startsWith('//')) return null
    return decodeURIComponent(candidate)
  } catch {
    return null
  }
}

/** Return distinct local file targets explicitly linked by an assistant response. */
export function generatedArtifactPaths(text: string): string[] {
  const paths = new Set<string>()
  for (const match of text.matchAll(MARKDOWN_LINK)) {
    const source = localArtifactPath(match[1] ?? match[2] ?? '')
    if (source) paths.add(source)
  }
  return [...paths]
}

/** Identify the exact source version published during this conversation's runtime. */
export async function generatedArtifactKey(workspacePath: string, sourcePath: string): Promise<string> {
  const resolved = await realpath(path.resolve(workspacePath, sourcePath))
  const info = await stat(resolved)
  return JSON.stringify([resolved, info.size, info.mtimeMs])
}

import { describe, expect, it } from 'vitest'
import { automationInstructions } from '../src/main/automation-instructions'

describe('artifact delivery instructions', () => {
  it('publishes every supported user-facing output as an attachment by default', () => {
    const instructions = automationInstructions()

    expect(instructions).toContain('For every generated file intended for user delivery')
    expect(instructions).toContain('images, documents, spreadsheets, Markdown, HTML, CSV, and other supported text files')
    expect(instructions).toContain('publish each supported file before the final response')
    expect(instructions).toContain('Do not use a file:// URL, bare local path, or download link as a substitute for a successfully published attachment.')
  })

  it('requires independent publishing and an explicit failure fallback', () => {
    const instructions = automationInstructions()

    expect(instructions).toContain('Publish each file independently')
    expect(instructions).toContain('If publishing fails or the file type is unsupported, say so explicitly and provide a usable path or previewable link')
    expect(instructions).toContain('never claim unpublished files were attached')
  })
})

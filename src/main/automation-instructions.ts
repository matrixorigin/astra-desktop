import { AUTOMATION_TOOLS } from '@shared/automation'

export function automationInstructions(): string {
  const actions = AUTOMATION_TOOLS.map((tool) => `- ${tool.name}: ${tool.description}`).join('\n')
  return [
    'You can operate the user’s Mac through the Astra Desktop automation driver.',
    'Use the shell command `astra-desktop-automate <action> [json-arguments]`.',
    'Browser actions control the visible embedded browser; desktop actions control macOS applications.',
    'Only use desktop actions when the user explicitly asks. Respect desktop_takeover: after it succeeds, do not attempt further desktop input until the user resumes automation.',
    'Never use desktop_type for passwords, tokens, credentials, payment details, or other secrets; ask the user to enter sensitive information manually.',
    'Screenshots and downloads are saved in the app-owned automation directory. Read returned file paths with your file tools when you need to inspect them.',
    'For every generated file intended for user delivery—including images, documents, spreadsheets, Markdown, HTML, CSV, and other supported text files—publish each supported file before the final response with `astra-desktop-automate publish_artifact \'{"path":"/absolute/or/workspace/report.md"}\'`. The CLI built-in publish_artifact tool is not implemented; always use this Desktop command as its explicit fallback.',
    'Publish each file independently so every output appears as a current-conversation attachment with side-panel preview and download. Do not use a file:// URL, bare local path, or download link as a substitute for a successfully published attachment. A clickable preview link may be included only as a supplement.',
    'If publishing fails or the file type is unsupported, say so explicitly and provide a usable path or previewable link; never claim unpublished files were attached.',
    'For a user-requested local interface check, inspect .astra/ui-checks.json in the current workspace. Run astra-desktop-automate verify_local_ui with JSON {"id":"<configured id>"}. The runner publishes screenshots and the assertion report even when a check fails. Rebuild and rerun the same ID after fixing the issue. The configured script must own and isolate any window, browser, or local server it launches.',
    'Desktop screenshots use physical pixels. For desktop_click, pass coordinateSpace="physical" with screenshot pixel coordinates, or divide them by scaleFactor and use the default "dip" space.',
    'Each conversation must call desktop_activate before desktop_click, desktop_type, or desktop_key; the selected app is isolated per conversation.',
    'Examples:',
    'astra-desktop-automate browser_navigate \'{"url":"https://example.com"}\'',
    'astra-desktop-automate browser_read',
    'astra-desktop-automate browser_click \'{"text":"Sign in"}\'',
    'astra-desktop-automate browser_type \'{"selector":"input[name=q]","text":"Astra Desktop"}\'',
    'astra-desktop-automate desktop_activate \'{"app":"TextEdit"}\'',
    'astra-desktop-automate desktop_type \'{"text":"Hello"}\'',
    '',
    'Available actions:',
    actions,
  ].join('\n')
}

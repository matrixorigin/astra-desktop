import { describe, expect, it } from 'vitest'
import { generatedArtifactPaths } from '../src/main/generated-artifacts'

describe('generatedArtifactPaths', () => {
  it('extracts and deduplicates local Markdown links and image links', () => {
    const text = [
      '[报告](file:///tmp/%E6%8A%A5%E5%91%8A.md)',
      '[重复报告](file:///tmp/%E6%8A%A5%E5%91%8A.md)',
      '![图表](<file:///tmp/chart%20one.png>)',
      '[数据](<reports/data set.csv>)',
      '[源码](./src/main.ts "查看源码")',
    ].join('\n')

    expect(generatedArtifactPaths(text)).toEqual([
      '/tmp/报告.md',
      '/tmp/chart one.png',
      'reports/data set.csv',
      './src/main.ts',
    ])
  })

  it('ignores remote, non-file, anchor and malformed links', () => {
    const text = [
      '[网页](https://example.com/report.md)',
      '[下载](http://example.com/report.csv)',
      '[协议相对](//example.com/report.pdf)',
      '[邮件](mailto:user@example.com)',
      '[数据](data:text/plain,hello)',
      '[章节](#section)',
      '[文件](file:///tmp/bad%ZZ.md)',
      '[未闭合](file:///tmp/report.md',
    ].join('\n')

    expect(generatedArtifactPaths(text)).toEqual([])
  })
})

import { describe, it, expect } from 'vitest'
import { commentPlainText, toNotionRichText } from '../src/markdown.js'

describe('toNotionRichText', () => {
  it('converts bold, italic, inline code and links into annotations', () => {
    const { segments, plain } = toNotionRichText('Use **bold**, *it*, `code` and [the PR](https://github.com/x/y/pull/1).')
    expect(plain).toBe('Use bold, it, code and the PR.')
    expect(segments).toEqual([
      { text: 'Use ' },
      { text: 'bold', annotations: { bold: true } },
      { text: ', ' },
      { text: 'it', annotations: { italic: true } },
      { text: ', ' },
      { text: 'code', annotations: { code: true } },
      { text: ' and ' },
      { text: 'the PR', link: 'https://github.com/x/y/pull/1' },
      { text: '.' },
    ])
  })

  it('turns headings into bold lines and list items into bullets', () => {
    const { plain, segments } = toNotionRichText('## What changed\n- one\n* two\nend')
    expect(plain).toBe('What changed\n• one\n• two\nend')
    expect(segments[0]).toEqual({ text: 'What changed', annotations: { bold: true } })
  })

  it('unescapes backslash escapes and leaves snake_case and lone asterisks alone', () => {
    expect(toNotionRichText('a \\`x\\` b and my_file_name and 2 * 3').plain).toBe('a `x` b and my_file_name and 2 * 3')
  })

  it('renders fenced code as code lines without the fences', () => {
    const r = toNotionRichText('before\n```\nnpm run build\n```\nafter')
    expect(r.plain).toBe('before\n\nnpm run build\n\nafter')
    expect(r.segments.find((s) => s.text === 'npm run build')?.annotations).toEqual({ code: true })
  })

  it('only links http(s) URLs', () => {
    expect(toNotionRichText('[x](javascript:alert(1))').segments.some((s) => s.link)).toBe(false)
  })

  it('splits long text at 2000 characters and keeps plain text identical', () => {
    const md = 'y'.repeat(4500)
    const r = toNotionRichText(md)
    expect(r.segments.map((s) => s.text.length)).toEqual([2000, 2000, 500])
    expect(r.plain).toBe(md)
  })

  it('commentPlainText is the trimmed plain text (what the poller compares against ownText)', () => {
    expect(commentPlainText('  **Done.** See `x`.  ')).toBe('Done. See x.')
  })

  it('does not treat __x__ as bold', () => {
    const r = toNotionRichText('__init__ and __main__')
    expect(r.plain).toBe('__init__ and __main__')
    expect(r.segments.some((s) => s.annotations)).toBe(false)
  })

  it('uses flanking rules for single-asterisk italic', () => {
    expect(toNotionRichText('2*3*4').segments).toEqual([{ text: '2*3*4' }])
    expect(toNotionRichText('src/*.ts and tests/*.ts').segments).toEqual([{ text: 'src/*.ts and tests/*.ts' }])
    expect(toNotionRichText('*word*').segments).toEqual([{ text: 'word', annotations: { italic: true } }])
    expect(toNotionRichText('a *b c* d').segments).toEqual([
      { text: 'a ' }, { text: 'b c', annotations: { italic: true } }, { text: ' d' },
    ])
  })

  it('only toggles fences on a bare ``` line with an optional language', () => {
    expect(toNotionRichText('```npm test```\nafter').plain).toContain('npm test')
    expect(toNotionRichText('```npm test```\nafter').plain).toContain('after')
    const r = toNotionRichText('```ts\nconst a = 1\n```\nafter')
    expect(r.plain).toBe('\nconst a = 1\n\nafter')
    expect(r.segments.find((s) => s.text === 'const a = 1')?.annotations).toEqual({ code: true })
  })

  it('supports one level of parentheses in link URLs', () => {
    const r = toNotionRichText('[w](https://en.wikipedia.org/wiki/Foo_(bar)) ok')
    expect(r.segments[0]).toEqual({ text: 'w', link: 'https://en.wikipedia.org/wiki/Foo_(bar)' })
    expect(r.plain).toBe('w ok')
  })

  it('keeps Windows paths and unescapes only markdown punctuation', () => {
    expect(toNotionRichText('C:\\Users\\me\\file.txt').plain).toBe('C:\\Users\\me\\file.txt')
    expect(toNotionRichText('a\\_b \\(x\\) \\n').plain).toBe('a_b (x) \\n')
  })

  it('renders horizontal rules as a plain dash line, not bullets', () => {
    for (const hr of ['* * *', '---', '***']) {
      const r = toNotionRichText(`a\n${hr}\nb`)
      expect(r.plain).toBe('a\n———\nb')
      expect(r.segments.some((s) => s.annotations)).toBe(false)
    }
  })

  it('never splits a surrogate pair at the 2000 boundary', () => {
    const md = 'x'.repeat(1999) + '😀' + 'y'
    const r = toNotionRichText(md)
    expect(r.segments.map((s) => s.text)).toEqual(['x'.repeat(1999), '😀y'])
    expect(r.plain).toBe(md)
  })

  it('posts a single dash when a comment has no text', () => {
    const r = toNotionRichText('```')
    expect(r.segments).toEqual([{ text: '—' }])
    expect(commentPlainText('```')).toBe('—')
  })

  it('caps rich_text items at 100, merging the tail into plain text', () => {
    const md = Array.from({ length: 150 }, (_, i) => `**b${i}**`).join(' ')
    const r = toNotionRichText(md)
    expect(r.segments.length).toBeLessThanOrEqual(100)
    expect(r.plain).toBe(Array.from({ length: 150 }, (_, i) => `b${i}`).join(' '))
    expect(toNotionRichText(md, 40).segments.length).toBeLessThanOrEqual(40)
    expect(toNotionRichText(md, 40).plain).toBe(r.plain)
  })

  it('truncates with an ellipsis when even plain chunks exceed the cap, matching commentPlainText', () => {
    const md = 'z'.repeat(250_000)
    const r = toNotionRichText(md)
    expect(r.segments.length).toBeLessThanOrEqual(100)
    expect(r.segments.every((s) => s.text.length <= 2000)).toBe(true)
    expect(r.plain.endsWith('…')).toBe(true)
    expect(r.plain.length).toBeLessThan(md.length)
    expect(commentPlainText(md)).toBe(r.plain.trim())
  })
})

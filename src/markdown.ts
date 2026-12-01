// Converts the simple Markdown Claude writes into Notion rich text for comments. Notion comments
// don't render Markdown, so **bold** etc. would otherwise show literally.
//
// `plain` is exactly the concatenation of the segments' text — what Notion returns as the comment's
// plain_text. Callers fingerprint Claude's own comments with textKey(commentPlainText(md)) (the trimmed
// plain text); pass the same `maxItems` to both if you also pass it when posting.

export interface Annotations { bold?: boolean; italic?: boolean; code?: boolean }
export interface Segment { text: string; link?: string; annotations?: Annotations }
export interface RichTextResult { segments: Segment[]; plain: string }

const MAX_SEGMENT = 2000 // Notion's limit for one rich_text text.content
export const MAX_RICH_TEXT_ITEMS = 100 // Notion rejects a rich_text array with more items than this
/** How many text segments addComment may add after `mentionCount` mentions (plus their spacer text). */
export const commentItemCap = (mentionCount: number): number =>
  Math.max(1, MAX_RICH_TEXT_ITEMS - (mentionCount ? mentionCount + 1 : 0))
const HR_TEXT = '———'

/** Inline Markdown on one line → segments. Supports \escapes, `code`, **bold**, *italic*, [text](https://url). */
function inline(line: string, base: Annotations = {}): Segment[] {
  const out: Segment[] = []
  let buf = ''
  const flush = (): void => {
    if (buf) out.push({ text: buf, ...(Object.keys(base).length ? { annotations: { ...base } } : {}) })
    buf = ''
  }
  let i = 0
  while (i < line.length) {
    const ch = line[i]!
    // Backslash escape of a Markdown character → the character itself.
    // (Not inside a Windows path like C:\_x.)
    if (ch === '\\' && i + 1 < line.length && /[\\`*_[\]()#]/.test(line[i + 1]!) && !/(^|[^A-Za-z0-9])[A-Za-z]:$/.test(buf)) {
      buf += line[i + 1]; i += 2; continue
    }
    if (ch === '`') {
      const end = line.indexOf('`', i + 1)
      if (end > i + 1) {
        flush()
        out.push({ text: line.slice(i + 1, end), annotations: { ...base, code: true } })
        i = end + 1; continue
      }
    }
    if (line.startsWith('**', i)) {
      const end = line.indexOf('**', i + 2)
      if (end > i + 2) {
        flush()
        out.push(...inline(line.slice(i + 2, end), { ...base, bold: true }))
        i = end + 2; continue
      }
    }
    if (ch === '*' && line[i + 1] !== undefined && !/[\s*]/.test(line[i + 1]!) && !(i > 0 && /[\w/]/.test(line[i - 1]!))) {
      // CommonMark-ish flanking: the closer must follow non-space and not be followed by a word char.
      let end = line.indexOf('*', i + 1)
      while (end !== -1 && !(end > i + 1 && !/\s/.test(line[end - 1]!) && !/\w/.test(line[end + 1] ?? ''))) end = line.indexOf('*', end + 1)
      if (end !== -1) {
        flush()
        out.push(...inline(line.slice(i + 1, end), { ...base, italic: true }))
        i = end + 1; continue
      }
    }
    if (ch === '[') {
      const m = /^\[([^\]\n]+)\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)/.exec(line.slice(i))
      if (m) {
        flush()
        for (const s of inline(m[1]!, base)) out.push({ ...s, link: m[2]! })
        i += m[0].length; continue
      }
    }
    buf += ch; i++
  }
  flush()
  return out
}

/** Splits text into ≤2000-unit chunks without cutting a UTF-16 surrogate pair. */
function chunk(text: string): string[] {
  const out: string[] = []
  let i = 0
  while (i < text.length) {
    let end = Math.min(i + MAX_SEGMENT, text.length)
    if (end < text.length) {
      const c = text.charCodeAt(end - 1)
      if (c >= 0xd800 && c <= 0xdbff) end-- // high surrogate would be split from its low half
    }
    out.push(text.slice(i, end)); i = end
  }
  return out
}

/**
 * Line-level Markdown: `# heading` → bold line, `- item`/`* item` → "• item", `---` → "———", fences and the
 * rest kept as text. At most `maxItems` segments are returned (Notion allows 100 rich_text items per comment,
 * mentions included): past that the tail is merged into plain text, and truncated with "…" as a last resort.
 */
export function toNotionRichText(md: string, maxItems = MAX_RICH_TEXT_ITEMS): RichTextResult {
  const lines = md.replace(/\r\n?/g, '\n').split('\n')
  const segs: Segment[] = []
  let inFence = false
  lines.forEach((raw, idx) => {
    if (idx > 0) segs.push({ text: '\n' })
    if (/^\s*```[\w+#.-]*\s*$/.test(raw)) { inFence = !inFence; return } // drop fence markers
    if (inFence) { if (raw) segs.push({ text: raw, annotations: { code: true } }); return }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(raw)) { segs.push({ text: HR_TEXT }); return }
    const h = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(raw)
    if (h) { segs.push(...inline(h[1]!, { bold: true })); return }
    const b = /^(\s*)[-*+]\s+(.*)$/.exec(raw)
    if (b) { segs.push({ text: `${b[1]}• ` }, ...inline(b[2]!)); return }
    segs.push(...inline(raw))
  })
  // Merge adjacent unannotated, unlinked segments.
  const merged: Segment[] = []
  for (const s of segs) {
    if (!s.text) continue
    const prev = merged[merged.length - 1]
    if (prev && !prev.annotations && !prev.link && !s.annotations && !s.link) prev.text += s.text
    else merged.push({ ...s })
  }
  if (merged.length === 0) merged.push({ text: '—' }) // Notion rejects a comment with no text
  const cap = Math.max(1, Math.floor(maxItems))
  // Conservative chunk count (a surrogate shift can cost one unit per chunk).
  const est = (len: number): number => Math.ceil(len / (MAX_SEGMENT - 1))
  const suffixLen: number[] = new Array(merged.length + 1).fill(0)
  for (let k = merged.length - 1; k >= 0; k--) suffixLen[k] = suffixLen[k + 1]! + merged[k]!.text.length
  // Largest k such that keeping the first k segments as-is and merging the rest into plain text fits.
  let headCount = 0
  let best = -1
  for (let k = 0; k <= merged.length; k++) {
    if (headCount + est(suffixLen[k]!) <= cap) best = k
    if (k < merged.length) {
      headCount += est(merged[k]!.text.length)
      if (headCount > cap) break
    }
  }
  let finalSegs: Segment[]
  if (best >= 0) {
    const head = merged.slice(0, best)
    const tailText = merged.slice(best).map((s) => s.text).join('')
    finalSegs = [...head, ...(tailText ? [{ text: tailText }] : [])]
  } else {
    let all = merged.map((s) => s.text).join('').slice(0, cap * (MAX_SEGMENT - 1) - 1)
    const c = all.charCodeAt(all.length - 1)
    if (c >= 0xd800 && c <= 0xdbff) all = all.slice(0, -1)
    finalSegs = [{ text: all + '…' }]
  }
  const segments: Segment[] = []
  for (const s of finalSegs) for (const t of chunk(s.text)) segments.push({ ...s, text: t })
  return { segments, plain: segments.map((s) => s.text).join('') }
}

/** The plain text a Markdown comment becomes in Notion (for fingerprinting Claude's own comments). */
export function commentPlainText(md: string, maxItems = MAX_RICH_TEXT_ITEMS): string {
  return toNotionRichText(md, maxItems).plain.trim()
}

// A line diff of two texts (longest common subsequence), with unchanged runs folded down to a little context.
export type DiffLine = {kind: 'same' | 'del' | 'add'; text: string} | {kind: 'fold'; count: number}

const MAX_CELLS = 400_000 // past this the table gets slow; then everything is shown as removed and added

export function lineDiff(before: string, after: string, context = 2): DiffLine[] {
  const a = before.split('\n')
  const b = after.split('\n')
  // Common head and tail first: edits are usually small, so the table stays small.
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const ma = a.slice(head, a.length - tail)
  const mb = b.slice(head, b.length - tail)

  const mid: DiffLine[] = []
  if (ma.length * mb.length > MAX_CELLS) {
    for (const t of ma) mid.push({kind: 'del', text: t})
    for (const t of mb) mid.push({kind: 'add', text: t})
  } else {
    const n = ma.length
    const m = mb.length
    const L = Array.from({length: n + 1}, () => new Uint32Array(m + 1))
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--) L[i]![j] = ma[i] === mb[j] ? L[i + 1]![j + 1]! + 1 : Math.max(L[i + 1]![j]!, L[i]![j + 1]!)
    let i = 0
    let j = 0
    while (i < n && j < m) {
      if (ma[i] === mb[j]) {
        mid.push({kind: 'same', text: ma[i]!})
        i++
        j++
      } else if (L[i + 1]![j]! >= L[i]![j + 1]!) mid.push({kind: 'del', text: ma[i++]!})
      else mid.push({kind: 'add', text: mb[j++]!})
    }
    while (i < n) mid.push({kind: 'del', text: ma[i++]!})
    while (j < m) mid.push({kind: 'add', text: mb[j++]!})
  }
  const all: DiffLine[] = [
    ...a.slice(0, head).map((text) => ({kind: 'same' as const, text})),
    ...mid,
    ...a.slice(a.length - tail).map((text) => ({kind: 'same' as const, text})),
  ]

  // Fold unchanged runs, keeping `context` lines next to each change.
  const out: DiffLine[] = []
  let run: DiffLine[] = []
  const flush = (atStart: boolean, atEnd: boolean) => {
    const keepHead = atStart ? 0 : context
    const keepTail = atEnd ? 0 : context
    if (run.length > keepHead + keepTail + 1) {
      out.push(...run.slice(0, keepHead), {kind: 'fold', count: run.length - keepHead - keepTail}, ...run.slice(run.length - keepTail))
    } else out.push(...run)
    run = []
  }
  let started = false
  for (const line of all) {
    if (line.kind === 'same') run.push(line)
    else {
      flush(!started, false)
      started = true
      out.push(line)
    }
  }
  flush(!started, true)
  return out
}

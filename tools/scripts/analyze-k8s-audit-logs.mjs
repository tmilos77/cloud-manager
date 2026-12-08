#!/usr/bin/env node
//
// analyze-k8s-audit-logs.mjs — aggregate a GKE (Kubernetes API server) audit log
// export downloaded from GCP Logs Explorer and print where the API call volume
// comes from: kind, operation (verb), read vs write, spec vs status, and resource
// name concentration (are a few objects hot-looping, or is the whole kind busy?).
//
// Export: Logs Explorer -> run query (e.g. protoPayload.authenticationInfo.principalEmail=
// "system:serviceaccount:kcp-system:cloud-manager") -> Download -> JSON.
// Accepts a JSON array or newline-delimited JSON (one entry per line).
// NOTE: Logs Explorer downloads are capped (10k entries), so look at the time window
// and per-minute rates in the summary rather than at absolute counts.
//
// Usage:
//   node tools/scripts/analyze-k8s-audit-logs.mjs <export.json> [--top N] [--kind <plural>] [--json]
//
//   --top N          number of rows in "top" tables (default 10)
//   --kind <plural>  only analyze one kind, e.g. vpcnetworks
//   --json           print the aggregated stats as JSON instead of tables
//
// No dependencies, Node >= 18.

import fs from 'node:fs'

// ---------------------------------------------------------------- args

function usage(msg) {
  if (msg) console.error(`error: ${msg}`)
  console.error('usage: analyze-k8s-audit-logs.mjs <export.json> [--top N] [--kind <plural>] [--json]')
  process.exit(2)
}

const opts = { file: null, top: 10, kind: null, json: false }
{
  const argv = process.argv.slice(2)
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--top') opts.top = parseInt(argv[++i], 10)
    else if (a === '--kind') opts.kind = argv[++i]
    else if (a === '--json') opts.json = true
    else if (a === '-h' || a === '--help') usage()
    else if (a.startsWith('--')) usage(`unknown flag ${a}`)
    else if (!opts.file) opts.file = a
    else usage(`unexpected argument ${a}`)
  }
  if (!opts.file) usage('missing export file')
  if (!Number.isFinite(opts.top) || opts.top <= 0) usage('--top must be a positive integer')
}

// ---------------------------------------------------------------- load

function loadEntries(path) {
  const text = fs.readFileSync(path, 'utf8')
  const trimmed = text.trimStart()
  if (trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed)
    } catch {
      // fall through to NDJSON
    }
  }
  const out = []
  let bad = 0
  for (const line of text.split('\n')) {
    const l = line.trim()
    if (!l || l === '[' || l === ']') continue
    try {
      out.push(JSON.parse(l.replace(/,$/, '')))
    } catch {
      bad++
    }
  }
  if (bad) console.error(`warning: ${bad} unparsable lines skipped`)
  return out
}

// ---------------------------------------------------------------- parse

const READ_VERBS = new Set(['get', 'list', 'watch'])
const VERSION_RE = /^v\d+((alpha|beta)\d+)?$/
const GRPC_CODES = {
  0: 'OK', 1: 'Cancelled', 2: 'Unknown', 3: 'InvalidArgument', 4: 'DeadlineExceeded',
  5: 'NotFound', 6: 'AlreadyExists', 7: 'PermissionDenied', 8: 'ResourceExhausted',
  9: 'FailedPrecondition', 10: 'Conflict/Aborted', 11: 'OutOfRange', 12: 'Unimplemented',
  13: 'Internal', 14: 'Unavailable', 15: 'DataLoss', 16: 'Unauthenticated',
}

// methodName examples:
//   io.kyma-project.cloud-control.v1beta1.vpcnetworks.status.patch
//   io.k8s.coordination.v1.leases.update
//   io.k8s.core.v1.configmaps.get
function parseMethod(method) {
  const parts = method.split('.')
  const vIdx = parts.findIndex((p) => VERSION_RE.test(p))
  if (vIdx < 0 || parts.length < vIdx + 3) {
    return { group: '?', version: '?', kind: parts.slice(0, -1).join('.') || '?', sub: null, verb: parts.at(-1) }
  }
  // reverse-DNS prefix back to API group: io.kyma-project.cloud-control -> cloud-control.kyma-project.io
  const prefix = parts.slice(0, vIdx)
  let group
  if (prefix.join('.') === 'io.k8s.core') group = 'core'
  else {
    const rev = prefix.slice().reverse()
    group = rev.join('.')
    if (prefix[0] === 'io' && prefix[1] === 'k8s') group = `${rev.slice(0, -2).join('.')}.k8s.io`
  }
  const rest = parts.slice(vIdx + 1)
  const verb = rest.pop()
  const kind = rest.shift()
  const sub = rest.length ? rest.join('.') : null
  return { group, version: parts[vIdx], kind, sub, verb }
}

// resourceName examples:
//   cloud-control.kyma-project.io/v1beta1/namespaces/kcp-system/vpcnetworks/<name>/status
//   coordination.k8s.io/v1/namespaces/kcp-system/leases/<name>
//   core/v1/namespaces/<ns>/configmaps   (list)
function parseResourceName(rn, kind) {
  if (!rn) return { namespace: null, name: null, sub: null }
  const segs = rn.split('/')
  let namespace = null
  const nsIdx = segs.indexOf('namespaces')
  if (nsIdx >= 0 && segs[nsIdx + 1] && kind !== 'namespaces') namespace = segs[nsIdx + 1]
  const kIdx = segs.lastIndexOf(kind)
  if (kIdx < 0) return { namespace, name: null, sub: null }
  return { namespace, name: segs[kIdx + 1] || null, sub: segs[kIdx + 2] || null }
}

function toRecord(e) {
  const p = e?.protoPayload
  if (!p?.methodName) return null
  const m = parseMethod(p.methodName)
  const r = parseResourceName(p.resourceName, m.kind)
  const sub = m.sub || r.sub
  const code = p.status?.code ?? 0
  return {
    ts: e.timestamp ? Date.parse(e.timestamp) : NaN,
    group: m.group,
    kind: m.kind,
    verb: m.verb,
    rw: READ_VERBS.has(m.verb) ? 'read' : 'write',
    part: sub ? sub : 'spec', // spec = main resource (not a subresource)
    namespace: r.namespace,
    name: r.name || '<none>',
    code,
    codeLabel: `${code} ${GRPC_CODES[code] ?? ''}`.trim(),
    principal: p.authenticationInfo?.principalEmail ?? '?',
    ua: p.requestMetadata?.callerSuppliedUserAgent ?? '?',
  }
}

// ---------------------------------------------------------------- helpers

function inc(map, key, n = 1) {
  map.set(key, (map.get(key) || 0) + n)
}
function sortedEntries(map) {
  return [...map.entries()].sort((a, b) => b[1] - a[1])
}
function percentile(sortedAsc, p) {
  if (!sortedAsc.length) return 0
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1))
  return sortedAsc[idx]
}
function pct(n, total) {
  return total ? `${((100 * n) / total).toFixed(1)}%` : '-'
}
function num(n, digits = 1) {
  return Number.isInteger(n) ? String(n) : n.toFixed(digits)
}
function fmtDuration(ms) {
  if (!Number.isFinite(ms)) return '?'
  const s = ms / 1000
  if (s < 1) return `${Math.round(ms)}ms`
  if (s < 120) return `${s.toFixed(1)}s`
  return `${(s / 60).toFixed(1)}min`
}
function table(title, columns, rows) {
  console.log(`\n=== ${title} ===`)
  if (!rows.length) {
    console.log('(none)')
    return
  }
  const cells = rows.map((r) => columns.map((c) => String(r[c.key] ?? '')))
  const widths = columns.map((c, i) => Math.max(c.label.length, ...cells.map((r) => r[i].length)))
  const line = (vals) =>
    vals.map((v, i) => (columns[i].right ? v.padStart(widths[i]) : v.padEnd(widths[i]))).join('  ').trimEnd()
  console.log(line(columns.map((c) => c.label)))
  console.log(widths.map((w) => '-'.repeat(w)).join('  '))
  for (const r of cells) console.log(line(r))
}
const opKey = (r) => `${r.kind} ${r.part} ${r.verb}`
const objKey = (r) => `${r.kind}/${r.namespace ? r.namespace + '/' : ''}${r.name}`

// ---------------------------------------------------------------- aggregate

const raw = loadEntries(opts.file)
let skipped = 0
let records = []
for (const e of raw) {
  const r = toRecord(e)
  if (r) records.push(r)
  else skipped++
}
if (opts.kind) records = records.filter((r) => r.kind === opts.kind)

const total = records.length
const tsList = records.map((r) => r.ts).filter(Number.isFinite)
const tMin = tsList.length ? Math.min(...tsList) : NaN
const tMax = tsList.length ? Math.max(...tsList) : NaN
const durMs = tMax - tMin
const minutes = durMs > 0 ? durMs / 60000 : NaN
const perMin = (n) => (Number.isFinite(minutes) ? num(n / minutes) : '-')

const principals = new Map()
const userAgents = new Map()
const rw = new Map()
const codes = new Map()

// kind -> {count, names:Map, rw:Map, part:Map, group}
const kinds = new Map()
// op -> {kind, part, verb, count, names:Map(name->count), codes:Map, ts:Map(name->[])}
const ops = new Map()
// object (kind/ns/name) -> {count, ops:Map, ts:[]}
const objects = new Map()

for (const r of records) {
  inc(principals, r.principal)
  inc(userAgents, r.ua)
  inc(rw, r.rw)
  inc(codes, r.codeLabel)

  let k = kinds.get(r.kind)
  if (!k) kinds.set(r.kind, (k = { group: r.group, count: 0, names: new Map(), rw: new Map(), part: new Map() }))
  k.count++
  inc(k.names, r.name)
  inc(k.rw, r.rw)
  inc(k.part, r.part)

  const ok = opKey(r)
  let o = ops.get(ok)
  if (!o) ops.set(ok, (o = { kind: r.kind, part: r.part, verb: r.verb, rw: r.rw, count: 0, names: new Map(), codes: new Map() }))
  o.count++
  inc(o.names, r.name)
  inc(o.codes, r.codeLabel)

  const bk = objKey(r)
  let b = objects.get(bk)
  if (!b) objects.set(bk, (b = { kind: r.kind, namespace: r.namespace, name: r.name, count: 0, ops: new Map(), ts: [] }))
  b.count++
  inc(b.ops, `${r.part} ${r.verb}`)
  if (Number.isFinite(r.ts)) b.ts.push(r.ts)
}

function concentration(namesMap, count) {
  const vals = [...namesMap.values()].sort((a, b) => b - a)
  const distinct = vals.length
  const asc = vals.slice().reverse()
  const topSum = (n) => vals.slice(0, n).reduce((s, v) => s + v, 0)
  const top10pctN = Math.max(1, Math.ceil(distinct * 0.1))
  const top1 = topSum(1) / count
  const top10pct = topSum(top10pctN) / count
  let verdict
  if (distinct <= 1) verdict = 'SINGLE NAME'
  // hot: the busiest objects are far above the typical (median) object of the same kind+op
  else if (vals[0] >= 5 * percentile(asc, 50)) verdict = 'HOT NAMES'
  else verdict = 'SPREAD (whole kind)'
  return {
    distinct,
    perName: distinct ? count / distinct : 0,
    max: vals[0] || 0,
    p50: percentile(asc, 50),
    p90: percentile(asc, 90),
    min: asc[0] || 0,
    top1Share: top1,
    top5Share: topSum(5) / count,
    top10Share: topSum(10) / count,
    top10pctNames: top10pctN,
    top10pctShare: top10pct,
    verdict,
  }
}

function cadence(ts) {
  if (ts.length < 2) return { meanIntervalMs: NaN, medianIntervalMs: NaN, minIntervalMs: NaN }
  const s = ts.slice().sort((a, b) => a - b)
  const d = []
  for (let i = 1; i < s.length; i++) d.push(s[i] - s[i - 1])
  const dAsc = d.slice().sort((a, b) => a - b)
  return {
    meanIntervalMs: (s.at(-1) - s[0]) / (s.length - 1),
    medianIntervalMs: percentile(dAsc, 50),
    minIntervalMs: dAsc[0],
  }
}

const kindRows = sortedEntries(new Map([...kinds].map(([n, k]) => [n, k.count]))).map(([name]) => {
  const k = kinds.get(name)
  return {
    kind: name,
    group: k.group,
    count: k.count,
    share: k.count / total,
    perMin: Number.isFinite(minutes) ? k.count / minutes : null,
    distinctNames: k.names.size,
    callsPerName: k.count / k.names.size,
    read: k.rw.get('read') || 0,
    write: k.rw.get('write') || 0,
    parts: Object.fromEntries(sortedEntries(k.part)),
  }
})

const opRows = [...ops.entries()]
  .sort((a, b) => b[1].count - a[1].count)
  .map(([key, o]) => ({
    op: key,
    kind: o.kind,
    part: o.part,
    verb: o.verb,
    rw: o.rw,
    count: o.count,
    share: o.count / total,
    perMin: Number.isFinite(minutes) ? o.count / minutes : null,
    codes: Object.fromEntries(sortedEntries(o.codes)),
    concentration: concentration(o.names, o.count),
    topNames: sortedEntries(o.names).slice(0, opts.top).map(([name, c]) => ({ name, count: c, share: c / o.count })),
  }))

const objectRows = [...objects.values()]
  .sort((a, b) => b.count - a.count)
  .map((b) => ({
    object: objKey(b),
    kind: b.kind,
    namespace: b.namespace,
    name: b.name,
    count: b.count,
    share: b.count / total,
    perMin: Number.isFinite(minutes) ? b.count / minutes : null,
    ops: Object.fromEntries(sortedEntries(b.ops)),
    ...cadence(b.ts),
  }))

const stats = {
  file: opts.file,
  kindFilter: opts.kind,
  entries: raw.length,
  skipped,
  analyzed: total,
  window: {
    from: Number.isFinite(tMin) ? new Date(tMin).toISOString() : null,
    to: Number.isFinite(tMax) ? new Date(tMax).toISOString() : null,
    durationMs: Number.isFinite(durMs) ? durMs : null,
    perMin: Number.isFinite(minutes) ? total / minutes : null,
  },
  principals: Object.fromEntries(sortedEntries(principals)),
  userAgents: Object.fromEntries(sortedEntries(userAgents)),
  readWrite: Object.fromEntries(sortedEntries(rw)),
  statusCodes: Object.fromEntries(sortedEntries(codes)),
  kinds: kindRows,
  operations: opRows,
  topObjects: objectRows.slice(0, Math.max(opts.top, 50)),
}

if (opts.json) {
  console.log(JSON.stringify(stats, null, 2))
  process.exit(0)
}

// ---------------------------------------------------------------- print

const ms = (v) => (Number.isFinite(v) ? fmtDuration(v) : '-')

console.log(`File:       ${opts.file}`)
if (opts.kind) console.log(`Kind:       ${opts.kind}`)
console.log(`Entries:    ${raw.length} (skipped ${skipped} without methodName, analyzed ${total})`)
console.log(`Window:     ${stats.window.from} .. ${stats.window.to} (${fmtDuration(durMs)})`)
console.log(`Rate:       ${perMin(total)} calls/min`)
if (raw.length === 10000) console.log('NOTE:       exactly 10000 entries - Logs Explorer download cap likely hit; use rates, not totals')

table('Principals', [{ key: 'k', label: 'principal' }, { key: 'c', label: 'count', right: true }, { key: 'p', label: '%', right: true }],
  sortedEntries(principals).map(([k, c]) => ({ k, c, p: pct(c, total) })))

table('Read vs write', [{ key: 'k', label: 'class' }, { key: 'c', label: 'count', right: true }, { key: 'p', label: '%', right: true }, { key: 'm', label: '/min', right: true }],
  sortedEntries(rw).map(([k, c]) => ({ k, c, p: pct(c, total), m: perMin(c) })))

table('Status codes', [{ key: 'k', label: 'code' }, { key: 'c', label: 'count', right: true }, { key: 'p', label: '%', right: true }],
  sortedEntries(codes).map(([k, c]) => ({ k, c, p: pct(c, total) })))

table('By kind',
  [
    { key: 'kind', label: 'kind' },
    { key: 'count', label: 'count', right: true },
    { key: 'pct', label: '%', right: true },
    { key: 'pm', label: '/min', right: true },
    { key: 'names', label: 'names', right: true },
    { key: 'cpn', label: 'calls/name', right: true },
    { key: 'read', label: 'read', right: true },
    { key: 'write', label: 'write', right: true },
    { key: 'parts', label: 'spec/status/...' },
  ],
  kindRows.map((k) => ({
    kind: k.kind,
    count: k.count,
    pct: pct(k.count, total),
    pm: perMin(k.count),
    names: k.distinctNames,
    cpn: num(k.callsPerName),
    read: k.read,
    write: k.write,
    parts: Object.entries(k.parts).map(([p, c]) => `${p}=${c}`).join(' '),
  })))

table('By kind + operation',
  [
    { key: 'op', label: 'kind part verb' },
    { key: 'rw', label: 'r/w' },
    { key: 'count', label: 'count', right: true },
    { key: 'pct', label: '%', right: true },
    { key: 'pm', label: '/min', right: true },
    { key: 'names', label: 'names', right: true },
    { key: 'cpn', label: 'calls/name', right: true },
    { key: 'codes', label: 'status codes' },
  ],
  opRows.map((o) => ({
    op: o.op,
    rw: o.rw,
    count: o.count,
    pct: pct(o.count, total),
    pm: perMin(o.count),
    names: o.concentration.distinct,
    cpn: num(o.concentration.perName),
    codes: Object.entries(o.codes).map(([c, n]) => `${c}=${n}`).join(', '),
  })))

table('Name concentration per kind + operation (HOT NAMES = max >= 5x median per name, a few objects dominate; SPREAD = load is even across the objects of the kind)',
  [
    { key: 'op', label: 'kind part verb' },
    { key: 'count', label: 'count', right: true },
    { key: 'names', label: 'names', right: true },
    { key: 'min', label: 'min', right: true },
    { key: 'p50', label: 'p50', right: true },
    { key: 'p90', label: 'p90', right: true },
    { key: 'max', label: 'max', right: true },
    { key: 't1', label: 'top1', right: true },
    { key: 't5', label: 'top5', right: true },
    { key: 't10', label: 'top10', right: true },
    { key: 't10p', label: 'top10%names', right: true },
    { key: 'verdict', label: 'verdict' },
  ],
  opRows.map((o) => {
    const c = o.concentration
    return {
      op: o.op,
      count: o.count,
      names: c.distinct,
      min: c.min,
      p50: c.p50,
      p90: c.p90,
      max: c.max,
      t1: pct(c.top1Share, 1),
      t5: pct(c.top5Share, 1),
      t10: pct(c.top10Share, 1),
      t10p: `${pct(c.top10pctShare, 1)} (${c.top10pctNames})`,
      verdict: c.verdict,
    }
  }))

table(`Top ${opts.top} objects overall (all operations)`,
  [
    { key: 'object', label: 'kind/namespace/name' },
    { key: 'count', label: 'count', right: true },
    { key: 'pct', label: '%', right: true },
    { key: 'pm', label: '/min', right: true },
    { key: 'mean', label: 'mean gap', right: true },
    { key: 'med', label: 'median gap', right: true },
    { key: 'mn', label: 'min gap', right: true },
    { key: 'ops', label: 'operations' },
  ],
  objectRows.slice(0, opts.top).map((b) => ({
    object: b.object,
    count: b.count,
    pct: pct(b.count, total),
    pm: perMin(b.count),
    mean: ms(b.meanIntervalMs),
    med: ms(b.medianIntervalMs),
    mn: ms(b.minIntervalMs),
    ops: Object.entries(b.ops).map(([o, c]) => `${o}=${c}`).join(', '),
  })))

for (const o of opRows) {
  if (o.concentration.distinct <= 1 && o.count < 2) continue
  table(`Top ${opts.top} names for "${o.op}" (${o.count} calls, ${o.concentration.distinct} names, ${o.concentration.verdict})`,
    [
      { key: 'name', label: 'name' },
      { key: 'count', label: 'count', right: true },
      { key: 'pct', label: '% of op', right: true },
      { key: 'pm', label: '/min', right: true },
    ],
    o.topNames.map((n) => ({ name: n.name, count: n.count, pct: pct(n.share, 1), pm: perMin(n.count) })))
}

table('User agents', [{ key: 'k', label: 'user agent' }, { key: 'c', label: 'count', right: true }, { key: 'p', label: '%', right: true }],
  sortedEntries(userAgents).map(([k, c]) => ({ k, c, p: pct(c, total) })))

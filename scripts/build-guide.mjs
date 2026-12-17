// Builds the final guide: every matched channel gets the listings of its
// source, under YOUR channel's tvg-id (so every app matches it automatically).
import fs from 'node:fs'
import zlib from 'node:zlib'
import { badExpired, tvgBase, groupChannels, normalizeName, logoCandidates, withEffective } from '../site/shared.js'

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const effective = fs.existsSync('work/effective.json') ? JSON.parse(fs.readFileSync('work/effective.json', 'utf8')) : {}
const mappings = withEffective(JSON.parse(fs.readFileSync('mappings.json', 'utf8')).map || {}, effective)
const channels = JSON.parse(fs.readFileSync('data/channels.json', 'utf8'))
const groups = new Map(groupChannels(channels, mappings).map(g => [g.key, g]))
const grabmap = fs.existsSync('work/grabmap.json') ? JSON.parse(fs.readFileSync('work/grabmap.json', 'utf8')) : {}
const read = f => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '')
const grabbed = read('work/grabbed.xml') + '\n' + read('work/epgshare.xml')

// Index grabbed listings by grab id
const programmes = new Map()
const icons = new Map()
for (const m of grabbed.matchAll(/<channel\b[^>]*\sid="([^"]*)"[^>]*>([\s\S]*?)<\/channel>/g)) {
  const icon = m[2].match(/<icon\b[^>]*src="([^"]*)"/)
  if (icon) icons.set(m[1], icon[1])
}
for (const m of grabbed.matchAll(/<programme\b[^>]*>[\s\S]*?<\/programme>/g)) {
  const id = m[0].match(/\schannel="([^"]*)"/)?.[1]
  if (!id) continue
  if (!programmes.has(id)) programmes.set(id, [])
  programmes.get(id).push(m[0])
}

// ---- Spot useless sources: channel-moved notices and foreign-language listings ----
const NOTICE = /\b(on|to) (channel )?\d{3,4}\b|\bmoved\b|\bnow (on|available)\b|\bno longer\b|\bhas closed\b|\bclos(ing|edown)\b|\boff air\b|\bfrom (jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]* \d/i
const FOREIGN = /\b(der|das|und|mit|für|wird|nicht|ein|eine|les|une|dans|avec|pour|sur|los|las|para|por|una|est[aá]|het|een|och|för|på|della|nella|não|uma|ikke|og)\b/gi
const ENGLISH = /\b(the|and|of|to|with|for|his|her|their|is|are|in|on|from|after|who|this)\b/gi
const ACCENT = /[äöüßéèêëàâçñãõåøæìòùíóúœ]/i
const text = (p, tag) => (p.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\/${tag}>`)) || [])[1] || ''
function verdict(list, englishOnly) {
  if (!list.length) return null
  const titles = list.map(p => text(p, 'title').trim())
  const counts = {}
  for (const t of titles) counts[t] = (counts[t] || 0) + 1
  const [top, n] = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]
  if (n / titles.length >= 0.9 && NOTICE.test(top)) return 'notice'
  if (!englishOnly) return null
  let fo = 0
  let en = 0
  let accents = 0
  for (const p of list) {
    const t = text(p, 'title') + ' ' + text(p, 'desc')
    fo += (t.match(FOREIGN) || []).length
    en += (t.match(ENGLISH) || []).length
    if (ACCENT.test(text(p, 'title'))) accents++
  }
  if (list.length >= 4 && (fo > en * 1.5 + 3 || (accents / list.length > 0.5 && en < list.length))) return 'foreign'
  return null
}
const badPath = 'data/bad-sources.json'
const bad = fs.existsSync(badPath) ? JSON.parse(fs.readFileSync(badPath, 'utf8')) : {}
// retry: empty sources at the next build (they're often only briefly down), notices/foreign after 14 days
for (const [k, v] of Object.entries(bad)) if (badExpired(v)) delete bad[k]
// sources used by UK/Irish channels must be English
const ukKeys = new Set()
for (const [k, m] of Object.entries(mappings)) {
  const g = groups.get(k)
  if (!m?.src || !g) continue
  const cc = normalizeName(g.names[0]).cc || (g.groups[0] ? normalizeName(g.groups[0] + ' x').cc : '')
  if (cc === 'uk' || cc === 'ie') ukKeys.add(m.src)
}
const gidToKey = Object.fromEntries(Object.entries(grabmap).map(([k, g]) => [g, k]))
let newBad = 0
for (const [gid, list] of programmes) {
  const key = gidToKey[gid]
  if (!key || bad[key]) continue
  const v = verdict(list, ukKeys.has(key))
  if (v) {
    bad[key] = { reason: v, since: new Date().toISOString().slice(0, 16) }
    newBad++
  }
}
// sources that returned nothing at all (site down or channel gone)
if (programmes.size) {
  for (const [gid, key] of Object.entries(gidToKey)) {
    if (!programmes.has(gid) && !bad[key]) {
      bad[key] = { reason: 'empty', since: new Date().toISOString().slice(0, 16) }
      newBad++
    }
  }
}
for (const [gid, key] of Object.entries(gidToKey)) if (bad[key]) programmes.delete(gid)
fs.writeFileSync(badPath, JSON.stringify(Object.fromEntries(Object.entries(bad).sort()), null, 1) + '\n')
if (newBad) {
  fs.writeFileSync('work/bad-changed', String(newBad))
  console.log(`${newBad} source(s) had notices or foreign-language listings — they'll be swapped out`)
}

// Shift "YYYYMMDDHHMMSS +ZZZZ" by whole hours, keeping the original zone
function shift(stamp, hours) {
  const m = stamp.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\s*(.*)$/)
  if (!m) return stamp
  const d = new Date(Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]) + hours * 3600000)
  const p = n => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}${m[7] ? ' ' + m[7] : ''}`
}

// ---- Keep the guide light enough for every app ----
// Only the parts apps actually show; drop programmes that have already finished.
const KEEP = ['title', 'sub-title', 'desc', 'category', 'episode-num', 'icon', 'new', 'premiere', 'live', 'previously-shown']
const cutoff = Date.now() - 2 * 3600e3
const stampMs = st => {
  const m = st.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\s*([+-])(\d{2})(\d{2})?/)
  if (!m) return NaN
  const utc = Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6])
  const off = (+m[8] * 60 + +(m[9] || 0)) * 60e3
  return m[7] === '+' ? utc - off : utc + off
}
function slim(p) {
  const open = p.match(/^<programme\b[^>]*>/)
  if (!open) return null
  const stop = stampMs((open[0].match(/\sstop="([^"]*)"/) || [])[1] || '')
  if (stop < cutoff) return null
  const body = p.slice(open[0].length, p.lastIndexOf('</programme>'))
  const out = []
  const seen = {}
  for (const m of body.matchAll(/<([a-z-]+)\b[^>]*?(\/>|>[\s\S]*?<\/\1>)/g)) {
    const tag = m[1]
    if (!KEEP.includes(tag)) continue
    seen[tag] = (seen[tag] || 0) + 1
    if ((tag === 'category' && seen[tag] > 2) || (tag !== 'category' && tag !== 'episode-num' && seen[tag] > 1)) continue
    let el = m[0]
    if (tag === 'desc') {
      el = el.replace(/>([\s\S]*?)<\/desc>$/, (_, t) => '>' + (t.length > 400 ? t.slice(0, 397).replace(/&[a-z#0-9]*$/i, '').replace(/\s+\S*$/, '') + '…' : t) + '</desc>')
    }
    out.push(el)
  }
  return open[0] + out.join('') + '</programme>'
}

const chanXml = []
const progXml = []
const status = {}
const logos = {}
const logoCands = {}
const srcLogos = new Map()
const srcAlt = new Map()
if (fs.existsSync('work/sources-full.json')) for (const c of JSON.parse(fs.readFileSync('work/sources-full.json', 'utf8'))) {
  if (c.logo) srcLogos.set(c.key, c.logo)
  if (c.logos) srcAlt.set(c.key, c.logos)
}
const bySite = {}
const nameOf = {}
let staleBad = 0
let total = 0
for (const [key, m] of Object.entries(mappings).sort()) {
  if (!m || !m.src) continue
  const id = key.startsWith('name:') ? key.slice(5) : key
  const g = groups.get(key)
  const names = g ? g.names : [id]
  nameOf[key] = names[0]
  const gid = grabmap[m.src]
  const cands = logoCandidates(g && g.logo, icons.get(gid), srcLogos.get(m.src), ...(srcAlt.get(m.src) || []))
  const logo = cands[0] || ''
  if (logo) { logos[key] = logo; logoCands[key] = cands }
  chanXml.push(
    `  <channel id="${esc(id)}">\n` +
      names.map(n => `    <display-name>${esc(n)}</display-name>\n`).join('') +
      (logo ? `    <icon src="${esc(logo)}"/>\n` : '') +
      `  </channel>`
  )
  const list = (gid && programmes.get(gid)) || []
  const offset = Number(m.offset) || 0
  let kept = 0
  for (const raw of list) {
    const p = slim(raw)
    if (!p) continue
    kept++
    let out = p.replace(/\schannel="[^"]*"/, ` channel="${esc(id)}"`)
    if (offset) out = out.replace(/\s(start|stop)="([^"]*)"/g, (_, a, v) => ` ${a}="${shift(v, offset)}"`)
    progXml.push('  ' + out.trim())
  }
  status[key] = kept
  // a source that sends nothing current (only old programmes, or nothing at all) counts as empty,
  // so the next pass moves this channel on to its backup / next good match
  if (!kept && programmes.size && !bad[m.src]) {
    bad[m.src] = { reason: 'empty', since: new Date().toISOString().slice(0, 16) }
    staleBad++
  }
  const site = m.src.split('|')[0]
  bySite[site] = bySite[site] || [0, 0]
  bySite[site][kept ? 0 : 1]++
  total += kept
}

const mapped = Object.keys(status).length
if (mapped && total === 0) {
  console.error('No listings were fetched at all — not publishing, the previous guide stays live.')
  process.exit(1)
}

const xml =
  `<?xml version="1.0" encoding="UTF-8"?>\n<tv generator-info-name="tv-guide">\n` +
  chanXml.join('\n') + (chanXml.length ? '\n' : '') +
  progXml.join('\n') + (progXml.length ? '\n' : '') +
  `</tv>\n`

fs.mkdirSync('out', { recursive: true })

fs.writeFileSync('work/logo-candidates.json', JSON.stringify(logoCands))
fs.writeFileSync('out/guide.xml', xml)
fs.writeFileSync('out/guide.xml.gz', zlib.gzipSync(xml, { level: 9 }))
fs.writeFileSync('out/status.json', JSON.stringify({ built: new Date().toISOString(), counts: status, logos, backupInUse: Object.keys(effective).filter(k => effective[k].onBackup && status[k] > 0), usingSrc: Object.fromEntries(Object.entries(effective).filter(([k, e]) => e.onBackup && status[k] > 0).map(([k, e]) => [k, e.src])) }))
const empty = Object.values(status).filter(n => n === 0).length
if (staleBad) {
  fs.writeFileSync(badPath, JSON.stringify(Object.fromEntries(Object.entries(bad).sort()), null, 1) + '\n')
  fs.writeFileSync('work/bad-changed', String((Number(fs.existsSync('work/bad-changed') ? fs.readFileSync('work/bad-changed', 'utf8') : 0) || 0) + staleBad))
  console.log(`${staleBad} source(s) sent nothing current — they'll be swapped out`)
}
// For the problem report (opens/closes GitHub issues): channels with a match but no listings, and sites that returned nothing
// Corrected guide IDs for apps that can use them (Dingus): playlist channels that share a tvg-id
// with a different channel, or that you gave their own ID in the matcher. A split-off channel is
// only listed when its listings really differ from the main one (other source or time shift).
{
  const same = (a, b) => a && b && a.src === b.src && (a.offset || 0) === (b.offset || 0)
  const list = []
  for (const g of groups.values()) {
    if (!g.origTvgId && !g.ownId) continue
    const m = mappings[g.key]
    if (!m?.src || !(status[g.key] > 0)) continue
    if (g.split && same(m, mappings[g.origTvgId])) continue
    for (const name of g.names) list.push({ name, from: g.origTvgId || '', to: g.key.startsWith('name:') ? g.key.slice(5) : g.key })
  }
  list.sort((a, b) => a.name.localeCompare(b.name))
  fs.writeFileSync('out/overrides.json', JSON.stringify({ version: 1, note: 'Playlist channels whose guide ID should be replaced: match on name (and from = the playlist tvg-id), use to.', channels: list }, null, 1) + '\n')
  console.log(`Guide ID corrections: ${list.length} channel(s)`)
}

// How long each channel has had no listings: after 3 days (or if config.closed lists it) it's
// treated as probably closed — reported separately and without emails
const nlPath = 'data/no-listings.json'
const since = fs.existsSync(nlPath) ? JSON.parse(fs.readFileSync(nlPath, 'utf8')) : {}
const nowIso = new Date().toISOString().slice(0, 16)
const emptyKeys = Object.keys(status).filter(k => status[k] === 0 && groups.has(k))
for (const k of Object.keys(since)) if (!emptyKeys.includes(k)) delete since[k]
for (const k of emptyKeys) since[k] = since[k] || nowIso
fs.writeFileSync(nlPath, JSON.stringify(Object.fromEntries(Object.entries(since).sort()), null, 1) + '\n')
const config = JSON.parse(fs.readFileSync('config.json', 'utf8'))
const closedNames = (config.closed || []).map(n => normalizeName(n).key)
// UK/Irish channels only ("US| HGTV" is still on air)
const closedDb = fs.existsSync('work/closed.json') ? JSON.parse(fs.readFileSync('work/closed.json', 'utf8')) : {}
const closedMatch = n => { const x = normalizeName(n); return !['us', 'ca'].includes(x.cc) && (closedNames.includes(x.key) || !!closedDb[x.key]) }
const isClosed = k => Date.now() - Date.parse(since[k]) > 3 * 86400e3 || (groups.get(k)?.names || [nameOf[k] || k]).some(closedMatch) || (!!groups.get(k)?.tvgId && !!closedDb[tvgBase(groups.get(k).tvgId)] && !/\.(us|ca)$/i.test(groups.get(k).tvgId))
const item = k => ({ name: nameOf[k] || k, key: k })
const byName = (a, b) => a.name.localeCompare(b.name)
fs.writeFileSync('data/problems.json', JSON.stringify({
  // only channels still in your playlist (old matches for removed channels aren't a problem)
  noListings: emptyKeys.filter(k => !isClosed(k)).map(k => ({ ...item(k), since: since[k] })).sort(byName),
  probablyClosed: emptyKeys.filter(isClosed).map(k => ({ ...item(k), since: since[k].slice(0, 10) })).sort(byName),
  deadSites: Object.entries(bySite).filter(([, [ok, bad]]) => ok === 0 && bad > 0).map(([site]) => site).sort()
}, null, 1) + '\n')
fs.writeFileSync('data/last-build.json', JSON.stringify({ built: new Date().toISOString().slice(0, 16), channels: mapped, programmes: total, noListings: empty, withLogo: Object.keys(logos).length, xmlMB: +(Buffer.byteLength(xml) / 1048576).toFixed(1), gzMB: +(fs.statSync('out/guide.xml.gz').size / 1048576).toFixed(1), bySite, epgshare: fs.existsSync('work/epgshare-log.json') ? JSON.parse(read('work/epgshare-log.json')) : null }, null, 1) + '\n')
console.log(`Guide: ${mapped} channels, ${total} programmes${empty ? `, ${empty} with no listings` : ''}`)

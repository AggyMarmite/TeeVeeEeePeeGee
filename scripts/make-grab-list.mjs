// Turns mappings.json into a channels.xml for the grabber, fetching each
// matched source only once even if several of your channels use it.
import fs from 'node:fs'
import { badExpired } from '../site/shared.js'

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const mappings = JSON.parse(fs.readFileSync('mappings.json', 'utf8')).map || {}
const full = JSON.parse(fs.readFileSync('work/sources-full.json', 'utf8'))
const byKey = new Map(full.map(c => [c.key, c]))

const bad = new Set(Object.entries(fs.existsSync('data/bad-sources.json') ? JSON.parse(fs.readFileSync('data/bad-sources.json', 'utf8')) : {}).filter(([, v]) => !badExpired(v)).map(([k]) => k))
const usable = k => byKey.has(k) && !bad.has(k)
// Use each channel's main source, or its backup while the main one has no usable listings
const effective = {}
for (const [k, m] of Object.entries(mappings)) {
  if (!m || !m.src) continue
  if (usable(m.src) || !(m.backup || m.fallback)) effective[k] = { src: m.src, offset: m.offset }
  else if (m.backup && usable(m.backup.src)) effective[k] = { src: m.backup.src, offset: m.backup.offset, onBackup: true }
  else if (m.fallback && usable(m.fallback.src)) effective[k] = { src: m.fallback.src, offset: m.fallback.offset, onBackup: true }
  else effective[k] = { src: m.src, offset: m.offset }
}
fs.writeFileSync('work/effective.json', JSON.stringify(effective))
const wanted = [...new Set(Object.values(effective).map(e => e.src))].sort()
const grabmap = {}
const lines = []
let i = 0
for (const key of wanted) {
  const c = byKey.get(key)
  if (!c) {
    console.warn(`! source no longer available: ${key}`)
    continue
  }
  const gid = `g${++i}`
  grabmap[key] = gid
  if (c.site === 'epgshare01.online') continue // fetched directly by fetch-epgshare.mjs
  lines.push(
    `  <channel site="${esc(c.site)}" site_id="${esc(c.site_id)}" lang="${esc(c.lang)}" xmltv_id="${gid}">${esc(c.name)}</channel>`
  )
}

fs.writeFileSync('work/channels.xml', `<?xml version="1.0" encoding="UTF-8"?>\n<channels>\n${lines.join('\n')}\n</channels>\n`)
fs.writeFileSync('work/grabmap.json', JSON.stringify(grabmap))
fs.writeFileSync('work/count', String(lines.length))
console.log(`Grab list: ${lines.length} sources for ${Object.keys(mappings).length} matched channels`)

// Builds the catalogue of guide sources you can match channels to,
// from the open-source iptv-org/epg site lists.
// Usage: node scripts/build-sources.mjs <path-to-iptv-org-epg>
import fs from 'node:fs'
import path from 'node:path'
import { isImgur, normalizeName, tvgBase } from '../site/shared.js'

const epgDir = process.argv[2] || '.epg'
const config = JSON.parse(fs.readFileSync('config.json', 'utf8'))

export function decode(s) {
  return s
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n))
    .replace(/&amp;/g, '&')
}

const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\s${name}="([^"]*)"`))
  return m ? decode(m[1]) : ''
}

// Channel logos from the iptv-org database (downloaded by the grabber's api:load)
const logoDb = new Map()
const logoFile = path.join(epgDir, 'temp', 'data', 'logos.json')

// Closed channels and what replaced them, from the shared channel database, plus your own
// list in config.replacedBy ({ "Old name": "New name" }) for closures the database doesn't cover
{
  const db = path.join(epgDir, 'temp', 'data', 'channels.json')
  const today = new Date().toISOString().slice(0, 10)
  const out = {}
  if (fs.existsSync(db)) {
    const list = JSON.parse(fs.readFileSync(db, 'utf8'))
    const byId = new Map(list.map(c => [c.id, c]))
    for (const c of list) {
      if (!c.closed || c.closed > today) continue
      const to = c.replaced_by ? byId.get(c.replaced_by.split('@')[0]) : null
      out[tvgBase(c.id)] = { name: c.name, closed: c.closed, ...(to ? { to: { id: to.id, name: to.name } } : {}) }
    }
  }
  for (const [from, to] of Object.entries(config.replacedBy || {})) {
    const k = normalizeName(from).key
    out[k] = { ...(out[k] || { name: from }), closed: out[k]?.closed || 'yes', to: { id: '', name: to } }
  }
  fs.mkdirSync('work', { recursive: true })
  fs.writeFileSync('work/closed.json', JSON.stringify(out))
  console.log(`Closed channels known: ${Object.keys(out).length} (${Object.values(out).filter(c => c.to).length} with a replacement)`)
}
if (fs.existsSync(logoFile)) {
  for (const l of JSON.parse(fs.readFileSync(logoFile, 'utf8'))) {
    if (!l.url || !l.channel) continue
    const k = l.feed ? `${l.channel}@${l.feed}` : l.channel
    for (const key of [k, l.channel]) {
      if (!logoDb.has(key)) logoDb.set(key, [])
      if (!logoDb.get(key).includes(l.url)) logoDb.get(key).push(l.url)
    }
  }
}

const full = []
const seen = new Set()
for (const site of config.sites) {
  if (site === 'epgshare01.online') {
    // live channel list from scripts/epgshare.mjs catalogue
    const f = 'work/epgshare-sources.json'
    const list = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : []
    for (const ch of list) {
      const dedupe = `${site}|${ch.feed}|${ch.name}`
      if (seen.has(dedupe)) continue
      seen.add(dedupe)
      ch.key = `${site}|${ch.lang}|${ch.site_id}`
      full.push(ch)
    }
    continue
  }
  const dir = path.join(epgDir, 'sites', site)
  if (!fs.existsSync(dir)) {
    console.warn(`! site not found: ${site}`)
    continue
  }
  for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.channels.xml'))) {
    const xml = fs.readFileSync(path.join(dir, file), 'utf8')
    for (const m of xml.matchAll(/<channel\b([^>]*)>([\s\S]*?)<\/channel>/g)) {
      const tag = m[1]
      const ch = {
        site,
        site_id: attr(tag, 'site_id'),
        lang: attr(tag, 'lang'),
        xmltv_id: attr(tag, 'xmltv_id'),
        logo: attr(tag, 'logo'),
        name: decode(m[2].trim())
      }
      if (!ch.site_id || !ch.name) continue
      let region = (config.siteRegions || {})[site] || ''
      if (site === 'sky.com') {
        region = ch.site_id.split('#')[0]
        if (config.skyRegions && !config.skyRegions.includes(region)) continue
      }
      // Only part of a site's list, e.g. i.mjh.nz's UK streaming services (config.siteFilters: site → regex on site_id)
      const only = (config.siteFilters || {})[site]
      if (only && !new RegExp(only).test(ch.site_id)) continue
      // Sky lists the same channel once per regional bouquet — keep one
      const dedupe = `${site}|${region}|${ch.lang}|${ch.name}|${ch.xmltv_id}`
      if (seen.has(dedupe)) continue
      seen.add(dedupe)
      ch.key = `${site}|${ch.lang}|${ch.site_id}`
      ch.region = region
      full.push(ch)
    }
  }
}

for (const c of full) {
  if (c.xmltv_id) {
    const all = [...(logoDb.get(c.xmltv_id) || []), ...(logoDb.get(c.xmltv_id.split('@')[0]) || [])]
    const alt = [...new Set(all)].filter(u => !isImgur(u))
    if (!c.logo) c.logo = alt[0] || all[0] || ''
    if (alt.length) c.logos = alt.slice(0, 3)
  }
}

fs.mkdirSync('work', { recursive: true })
fs.mkdirSync('out', { recursive: true })
fs.writeFileSync('work/sources-full.json', JSON.stringify(full))
// Compact catalogue for the matcher page
const compact = full.map(c => {
  const o = { k: c.key, n: c.name, s: c.site }
  if (c.xmltv_id) {
    o.x = c.xmltv_id
    const feed = (c.xmltv_id.split('@')[1] || '').replace(/(HD|SD|UHD)$/, '')
    if (feed) o.f = feed
  }
  if (c.site === 'epgshare01.online') o.f = c.feed
  if (c.region && c.region !== 'GB') o.r = c.region
  else if (c.lang && c.lang !== 'en') o.r = c.lang.toUpperCase()
  return o
})
fs.writeFileSync('out/sources.json', JSON.stringify(compact))
console.log(`Catalogue: ${full.length} guide sources from ${config.sites.length} sites`)

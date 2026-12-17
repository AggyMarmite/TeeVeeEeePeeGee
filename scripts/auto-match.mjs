// Automatically matches any channel that isn't matched yet, when the best
// suggestion is confident. Your own picks (and "no guide" choices) are never
// changed. Auto matches are marked so they can be reviewed in the matcher.
import fs from 'node:fs'
import { badExpired, groupChannels, normalizeName, prepareSources, suggest, skipMatcher, tvgBase, AUTO_THRESHOLD } from '../site/shared.js'

const config = JSON.parse(fs.readFileSync('config.json', 'utf8'))
const doc = JSON.parse(fs.readFileSync('mappings.json', 'utf8'))
const map = doc.map || {}
const channels = JSON.parse(fs.readFileSync('data/channels.json', 'utf8'))
const sources = prepareSources(JSON.parse(fs.readFileSync('out/sources.json', 'utf8')))

const bad = new Set(Object.entries(fs.existsSync('data/bad-sources.json') ? JSON.parse(fs.readFileSync('data/bad-sources.json', 'utf8')) : {}).filter(([, v]) => !badExpired(v)).map(([k]) => k))
const known = new Set(sources.map(s => s.k).filter(k => !bad.has(k)))
const skipped = skipMatcher(config.skipGroups)
// Sites to avoid as a main source (config.avoidSites): your picks on them are moved to the best
// other source, keeping the old pick as their backup in case the site comes back
const avoidSites = new Set(config.avoidSites || [])
const siteOf = k => k.split('|')[0]
const avoid = new Set([...bad, ...sources.map(s => s.k).filter(k => avoidSites.has(siteOf(k)))])
let moved = 0

// Channels that closed and what replaced them (from build-sources): a closed channel is matched
// to its replacement's listings, e.g. Sky Showcase → Sky One
const closed = fs.existsSync('work/closed.json') ? JSON.parse(fs.readFileSync('work/closed.json', 'utf8')) : {}
function closedInfo(g) {
  // UK/Irish channels only — "US| HGTV" is a different, still-running channel
  const cc = normalizeName(g.names[0]).cc || (g.groups[0] ? normalizeName(g.groups[0] + ' x').cc : '')
  if (cc && cc !== 'uk' && cc !== 'ie') return null
  const keys = new Set([tvgBase(g.tvgId), ...g.names.map(n => normalizeName(n).key)])
  for (const s of suggest(g, sources, { region: config.region, sitePriority: config.sites, limit: 3 })) if (s.score >= AUTO_THRESHOLD && s.src._x) keys.add(s.src._x)
  for (const k of keys) if (k && closed[k]) return closed[k]
  return null
}
let replaced = 0
function replacementFor(g) {
  const c = closedInfo(g)
  if (!c || !c.to) return null
  const target = { ...g, names: [c.to.name], tvgId: c.to.id }
  const best = suggest(target, sources, { region: config.region, sitePriority: config.sites, limit: 1, exclude: avoid })[0]
  return best && best.score >= AUTO_THRESHOLD ? best : null
}
const noFallbackLog = []
let added = 0
let fixed = 0
let skippedCount = 0
let backups = 0
const groups = groupChannels(channels, map)
for (const g of groups) {
  const cur = map[g.key]
  if (!cur && skipped(g)) { skippedCount++; continue }
  // Your own picks are kept (unless on an avoided site); auto picks are re-checked every run so they improve
  if (cur && !cur.auto) {
    if (cur.src && avoidSites.has(siteOf(cur.src))) {
      const alt = suggest(g, sources, { region: config.region, sitePriority: config.sites, limit: 1, exclude: avoid })[0]
      if (alt && alt.score >= AUTO_THRESHOLD) {
        map[g.key] = { src: alt.src.k, ...(alt.offset ? { offset: alt.offset } : {}), backup: { src: cur.src, ...(cur.offset ? { offset: cur.offset } : {}), manual: true } }
        moved++
        fixed++
      }
    }
    continue
  }
  const best = replacementFor(g) || suggest(g, sources, { region: config.region, sitePriority: config.sites, limit: 1, exclude: avoid })[0]
  if (!best || best.score < AUTO_THRESHOLD) {
    // an old auto pick that no longer passes today's rules (gone, wrong country, bad listings) is dropped
    if (cur && cur.src) {
      const srcObj = known.has(cur.src) && sources.find(s => s.k === cur.src)
      const still = srcObj && suggest(g, [srcObj], { region: config.region, sitePriority: config.sites, limit: 1, exclude: bad })[0]
      if (!still || still.score < AUTO_THRESHOLD) { delete map[g.key]; fixed++ }
    }
    continue
  }
  const next = { src: best.src.k, ...(best.offset ? { offset: best.offset } : {}), auto: true }
  if (cur && cur.src === next.src && (cur.offset || 0) === (next.offset || 0)) continue // unchanged (backup handled below)
  if (cur?.backup?.manual) next.backup = cur.backup
  map[g.key] = next
  cur ? fixed++ : added++
}

// Every matched channel gets a backup source, used whenever its main source has
// no usable listings. A backup you chose yourself (manual) is kept; otherwise the
// next-best match is picked automatically and refreshed each run.
for (const g of groups) {
  const cur = map[g.key]
  if (!cur || !cur.src) continue
  // Last resort: when the main source AND the backup both have no listings, use the next
  // good match (by tvg-id or name) without touching your picks; cleared once either works
  const failing = k => !k || bad.has(k) || !sources.some(s => s.k === k)
  if (failing(cur.src) && failing(cur.backup?.src)) {
    const rep = replacementFor(g)
    if (rep) replaced++
    const next = rep || suggest(g, sources, { region: config.region, sitePriority: config.sites, limit: 12, exclude: avoid })
      .find(s => s.src.k !== cur.src && s.src.k !== cur.backup?.src && s.score >= AUTO_THRESHOLD)
    const fb = next ? { src: next.src.k, ...(next.offset ? { offset: next.offset } : {}) } : undefined
    if (!next && noFallbackLog.length < 25) noFallbackLog.push(`  ${g.names[0]}: ` + (suggest(g, sources, { region: config.region, sitePriority: config.sites, limit: 4 }).map(s => `${s.src.n} @${s.src.s}${avoid.has(s.src.k) ? ' (failing/avoided)' : ''} ${Math.round(s.score)}`).join(' | ') || 'no candidates'))
    if (JSON.stringify(fb) !== JSON.stringify(cur.fallback)) { if (fb) cur.fallback = fb; else delete cur.fallback; backups++ }
  } else if (cur.fallback) { delete cur.fallback; backups++ }
  if (cur.backup?.manual && cur.backup.src !== cur.src) continue
  // prefer a backup on a different site, so one site going down doesn't take out both
  const site = k => k.split('|')[0]
  const cands = suggest(g, sources, { region: config.region, sitePriority: config.sites, limit: 8, exclude: bad })
    .filter(s => s.src.k !== cur.src && s.score >= AUTO_THRESHOLD)
  const best = cands.find(s => site(s.src.k) !== site(cur.src)) || cands[0]
  const backup = best ? { src: best.src.k, ...(best.offset ? { offset: best.offset } : {}) } : undefined
  if (JSON.stringify(backup) === JSON.stringify(cur.backup)) continue
  if (backup) cur.backup = backup
  else delete cur.backup
  backups++
}

if (noFallbackLog.length) console.log('No other good match for:\n' + noFallbackLog.join('\n'))
if (added || fixed || backups) {
  const sorted = Object.fromEntries(Object.entries(map).sort(([a], [b]) => a.localeCompare(b)))
  fs.writeFileSync('mappings.json', JSON.stringify({ version: 1, map: sorted }, null, 1) + '\n')
}
const matched = Object.values(map).filter(m => m && m.src).length
console.log(`Auto-match: ${added} new, ${fixed} re-matched, ${backups} backups updated, ${moved} moved off avoided sites, ${replaced} closed channels on their replacement — ${matched}/${groups.length - skippedCount} channels have a guide (${skippedCount} in 24/7, PPV or VOD groups skipped)`)

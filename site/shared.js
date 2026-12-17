// Shared helpers used by both the matcher page (browser) and the build scripts (Node).

// ---------- M3U parsing ----------

const VOD_URL = /\/(movie|movies|series|vod)\//i
const VOD_EXT = /\.(mp4|mkv|avi|mov|m4v|wmv)(\?|$)/i

function attr(line, name) {
  const m = line.match(new RegExp(name + '="([^"]*)"', 'i'))
  return m ? m[1].trim() : ''
}

// Returns live channels only, WITHOUT stream URLs (they contain login details).
export function parseM3U(text) {
  const lines = text.split(/\r?\n/)
  const out = []
  let pending = null
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    if (line.startsWith('#EXTINF')) {
      const comma = line.lastIndexOf('",') >= 0 ? line.indexOf(',', line.lastIndexOf('"')) : line.indexOf(',')
      const title = comma >= 0 ? line.slice(comma + 1).trim() : ''
      pending = {
        name: title || attr(line, 'tvg-name'),
        tvgId: attr(line, 'tvg-id'),
        group: attr(line, 'group-title'),
        logo: attr(line, 'tvg-logo')
      }
    } else if (line.startsWith('#')) {
      continue
    } else if (pending) {
      if (!VOD_URL.test(line) && !VOD_EXT.test(line) && pending.name) out.push(pending)
      pending = null
    }
  }
  return out
}

// Only keep logos from known public image hosts — provider-hosted logos
// (often bare IP addresses) would reveal where the playlist comes from.
export const DEFAULT_LOGO_HOSTS = [
  'iili.io', 'picons.cmshulk.com', 'i.imgur.com', 'imgur.com', 'raw.githubusercontent.com',
  'upload.wikimedia.org', 'lyngsat.com', 'www.lyngsat.com', 'logo.clearbit.com', 'tvprofil.net'
]

// Imgur blocks UK visitors: order logo candidates with non-Imgur ones first
// (the build then copies the first one that downloads onto the guide's own site)
export const isImgur = url => /^https?:\/\/([a-z0-9-]+\.)*imgur\.com\//i.test(url || '')
export function logoCandidates(...urls) {
  const list = [...new Set(urls.filter(Boolean))]
  return [...list.filter(u => !isImgur(u)), ...list.filter(isImgur)]
}
export function safeLogo(url, hosts = DEFAULT_LOGO_HOSTS) {
  try {
    const u = new URL(url)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return ''
    const h = u.hostname.toLowerCase()
    return hosts.some(a => h === a || h.endsWith('.' + a)) ? url : ''
  } catch {
    return ''
  }
}

// A source marked bad is tried again: empty ones after 2 hours (so the next 3-hourly build
// retries them), ones with moved-channel notices or foreign listings after 14 days
export const badExpired = v => Date.now() - Date.parse(v.since) > (v.reason === 'empty' ? 2 * 3600e3 : 14 * 86400e3)

// The source a build actually uses for each channel (main or backup), decided by make-grab-list
export function withEffective(map, effective) {
  return Object.fromEntries(Object.entries(map).map(([k, m]) => [k, effective && effective[k] ? { ...m, src: effective[k].src, offset: effective[k].offset } : m]))
}

// Group channels by tvg-id (or by name when there is no tvg-id).
export function channelKey(ch) {
  return ch.tvgId ? ch.tvgId : 'name:' + ch.name
}

// Your own guide ID for one playlist channel, kept in mappings.json as map["id:<name>"] = { id }
export const idKey = name => 'id:' + name

// Channels are grouped by tvg-id (or by name when there is none). Two extra steps:
//  1. your own guide IDs (map["id:<name>"]) replace the playlist's tvg-id for that channel
//  2. channels the playlist gives the SAME tvg-id but which are different channels
//     (e.g. Channel 4 and Channel 4seven) are split into their own groups, keyed
//     "<tvg-id>~<name>", so each gets its own guide entry
export function groupChannels(channels, map = {}) {
  const groups = new Map()
  for (const ch of channels) {
    const own = map[idKey(ch.name)]
    const tvgId = own && typeof own.id === 'string' ? own.id : ch.tvgId || ''
    const key = tvgId ? tvgId : 'name:' + ch.name
    let g = groups.get(key)
    if (!g) {
      g = { key, tvgId, names: [], groups: [], logo: ch.logo || '' }
      groups.set(key, g)
    }
    if (own && tvgId !== (ch.tvgId || '')) { g.origTvgId = ch.tvgId || ''; g.ownId = true }
    if (own) (g.pinned ||= new Set()).add(ch.name)
    if (!g.names.includes(ch.name)) g.names.push(ch.name)
    if (ch.group && !g.groups.includes(ch.group)) g.groups.push(ch.group)
    if (!g.logo && ch.logo) g.logo = ch.logo
  }
  const out = []
  for (const g of groups.values()) {
    if (!g.tvgId || g.names.length < 2) { out.push(g); continue }
    const ident = n => { const x = normalizeName(n); return x.key + (x.offset ? 'plus' + x.offset : '') }
    const clusters = new Map()
    for (const n of g.names) {
      const k = g.pinned?.has(n) ? '' : ident(n) // channels you've pinned stay with the main group
      if (!clusters.has(k)) clusters.set(k, [])
      clusters.get(k).push(n)
    }
    const real = [...clusters.keys()].filter(Boolean)
    if (real.length < 2) { out.push(g); continue }
    // the cluster that best fits the tvg-id keeps it (with any channels you pinned to it);
    // the others get their own entry
    const base = tvgBase(g.tvgId)
    const main = real.slice().sort((a, b) => (dice(b, base) - dice(a, base)) || (clusters.get(b).length - clusters.get(a).length))[0]
    if (clusters.has('')) { clusters.get(main).push(...clusters.get('')); clusters.delete('') }
    for (const [k, names] of clusters) {
      const sub = { ...g, names, groups: g.groups, pinned: undefined }
      if (k !== main) Object.assign(sub, { key: `${g.tvgId}~${k}`, tvgId: '', origTvgId: g.tvgId, split: true })
      out.push(sub)
    }
  }
  return out
}

// ---------- Name normalising & matching ----------

const NOISE = new Set([
  'hevc', 'h265', 'h264', 'x265', 'hd', 'fhd', 'uhd', 'sd', 'hq', 'lq', '4k', '8k', 'hdr',
  '1080', '1080p', '1080i', '720', '720p', '576', '50fps', '60fps', 'fps', 'raw', 'vip',
  'backup', 'bk', 'alt', 'multi', 'uk', 'gb', 'en', 'eng'
])
const CC = 'uk|gb|ie|irl|us|usa|ca|au|nz|de|it|es|fr|nl|be|pt|pl|tr|ar|in|za|ch|at|se|no|dk|fi'
const NUM_WORDS = { one: '1', two: '2', three: '3', four: '4', five: '5' }
const REGIONS = [
  'london', 'england', 'scotland', 'wales', 'cymru', 'ni', 'northernireland', 'nireland',
  'east', 'west', 'north', 'south', 'midlands', 'anglia', 'granada', 'tyne', 'tees', 'border',
  'meridian', 'central', 'yorkshire', 'westcountry', 'stv', 'utv', 'channelislands', 'ireland',
  'eastmidlands', 'westmidlands', 'northeast', 'northwest', 'southeast', 'southwest', 'oxford',
  'yorks', 'lincs', 'cambridge', 'hd'
]

const CALL_STOP = new Set(['WEST', 'WILD', 'WIFE', 'KING', 'WINE', 'WORK', 'WIRE', 'WAVE', 'WARS', 'WALL', 'KIDS', 'KISS', 'WOOD', 'WIND', 'WISE', 'WILL', 'WITH', 'WHAT', 'WHEN', 'WEEK', 'WORD', 'WOLF', 'KNOW', 'KICK', 'KILL', 'KART', 'KEEP', 'WEAR', 'WARD', 'WALK'])
export function callSigns(name, strict = false) {
  const up = (name || '').toUpperCase().trim()
  // a bare call sign, e.g. "WAVE-DT", "KQED"
  const bare = up.match(/^([KW][A-Z]{2,3})(?:-(?:TV|DT|LD|CD|CA|HD))?$/)
  if (bare) return [bare[1]]
  const re = strict ? /\(([KW][A-Z]{2,3})(?:-?(?:TV|DT|LD|CD|CA))?\d?\)/g : /\b([KW][A-Z]{2,3})(?:-?(?:TV|DT|LD|CD|CA))?\b/g
  return [...up.matchAll(re)].map(m => m[1]).filter(c => strict || !CALL_STOP.has(c))
}

export function normalizeName(name) {
  let s = (name || '').normalize('NFKD').replace(/[̀-ͯ]/g, '')
  s = s.replace(/[ᴴᴰᵁᶠˢ]+/g, ' ').toLowerCase()
  // +1 / +2 timeshift
  let offset = 0
  const ccm = s.match(new RegExp('^[\\s|\\[(]*(' + CC + ')\\b'))
  const cc = ccm ? ccm[1].replace('gb', 'uk') : ''
  const ts = s.match(/\+\s*(1|2|24)\b/)
  if (ts) {
    offset = Number(ts[1])
    s = s.replace(ts[0], ' ')
  }
  // country/provider-style prefixes: "UK: ", "|UK| ", "[UK] ", "UK - ", "UK ✪ "
  s = s.replace(new RegExp('^[\\s|\\[(]*(' + CC + ')[\\s|\\])]*[:|\\-–✪★•»]+\\s*'), ' ')
  s = s.replace(new RegExp('^\\s*[|\\[(]\\s*(' + CC + ')\\s*[|\\])]\\s*'), ' ')
  // other short "XX-YYY| " style prefixes, e.g. "UK-BBCI| ", "TV| ", "4K| "
  s = s.replace(/^\s*[^|]{1,14}\|\s*/, ' ')
  s = s.replace(/\b(25|30|50|60)\s*fps\b/g, ' ')
  s = s.replace(/&/g, ' and ').replace(/\+/g, ' plus ')
  s = s.replace(/[^a-z0-9]+/g, ' ').trim()
  s = s.replace(/^u and (?=\w)/, '') // UKTV's "U&Dave", "U&Alibi"…
  let tokens = s.split(' ').filter(Boolean).map(t => NUM_WORDS[t] || t)
  const filtered = tokens.filter(t => !NOISE.has(t))
  if (filtered.length) tokens = filtered
  let key = tokens.join('').replace(/([a-z])(fhd|uhd|hd|sd)$/, '$1').replace(/([0-9])(fhd|uhd|hd)$/, '$1') // "SkyAnimationHD", "Eurosport 2HD"
  // Sky's abbreviations: "SkySp F1", "SkySpMainEv", "SkySp PL"
  key = key.replace(/^skysp(?!orts)/, 'skysports').replace(/mainev$/, 'mainevent').replace(/^skysportspl$/, 'skysportspremierleague')
  return { key, tokens, offset, cc }
}

function bigrams(s) {
  const out = new Map()
  for (let i = 0; i < s.length - 1; i++) {
    const b = s.slice(i, i + 2)
    out.set(b, (out.get(b) || 0) + 1)
  }
  return out
}

function dice(a, b) {
  if (!a.length || !b.length) return 0
  if (a === b) return 1
  const A = bigrams(a)
  const B = bigrams(b)
  let inter = 0
  for (const [k, v] of A) inter += Math.min(v, B.get(k) || 0)
  return (2 * inter) / (Math.max(a.length - 1, 1) + Math.max(b.length - 1, 1))
}

export function tvgBase(id) {
  return (id || '').toLowerCase().split('@')[0].replace(/\.(uk|gb|ie)$/, '').replace(/[^a-z0-9]/g, '')
}

// Prepare the source catalogue once: adds normalised keys.
export function prepareSources(sources) {
  return sources.map(src => {
    const n = normalizeName(src.n)
    // Sky drops "Cinema" from its movie channels ("Sky Action HD" = Sky Cinema Action)
    const alt = []
    const xb = (src.x || '').split('@')[0].replace(/\.(uk|ie)$/, '')
    if (/^SkyCinema/.test(xb)) alt.push(normalizeName(xb.replace(/([a-z])([A-Z])/g, '$1 $2')).key)
    const g = n.key.match(/^sky(animation|premiere|action|greats|thriller|family|hits|select|romance|disney|christmas)/)
    if (g) alt.push('skycinema' + n.key.slice(3))
    // The guide ID often spells the name out where the listing abbreviates it ("Crime+Inv HD" =
    // CrimePlusInvestigation) — use it as another spelling when the two look related
    if (xb && !/^SkyCinema/.test(xb)) {
      const xk = normalizeName(xb.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')).key
      if (xk && xk !== n.key && (xk.startsWith(n.key.slice(0, 4)) || dice(xk, n.key) >= 0.5)) alt.push(xk)
    }
    // Regional feeds: "ITV1 HD" with feed Granada = "ITV Granada"
    const feedKey = (src.f || '').toLowerCase().replace(/(hd|sd|plus1)$/, '').replace(/[^a-z0-9]/g, '')
    if (feedKey && !n.key.endsWith(feedKey)) {
      alt.push(n.key + feedKey)
      if (/^itv1/.test(n.key)) alt.push('itv' + n.key.slice(4) + feedKey)
    }
    // "Talk" = "Talk TV": a trailing "TV" is often left off a listing's name
    if (n.key.length >= 4 && !/tv$/.test(n.key) && !/^\d/.test(n.key)) alt.push(n.key + 'tv')
    // "4seven" / "5USA" are often listed as "Channel 4seven" / "Channel 5USA" in playlists
    if (/^[0-9][a-z]/.test(n.key)) alt.push('channel' + n.key)
    // "Crime + Investigation" / "Crime and Investigation" / "Crime Investigation" are the same channel
    for (const k of [n.key, ...alt]) {
      const bare = k.replace(/(plus|and)/g, '')
      if (bare.length >= 4 && bare !== k && !alt.includes(bare)) alt.push(bare)
    }
    return { ...src, _alt: alt, _cinema: /^SkyCinema/.test(xb), _key: n.key, _offset: n.offset, _x: tvgBase(src.x), _feed: (src.f || '').toLowerCase(), _call: callSigns(src.n, true)[0] || '' }
  })
}

const callIndex = new WeakMap()
function byCall(sources) {
  let idx = callIndex.get(sources)
  if (!idx) {
    idx = new Map()
    for (const s of sources) if (s._call) (idx.get(s._call) || idx.set(s._call, []).get(s._call)).push(s)
    callIndex.set(sources, idx)
  }
  return idx
}

// Returns up to `limit` suggestions [{src, score, offset}] for a channel group.
export function suggest(group, sources, opts = {}) {
  const { limit = 5, region = 'london', sitePriority = [], exclude = null } = opts
  const pref = region.toLowerCase().replace(/[^a-z]/g, '')
  const prefRegion = regionFrom(pref) || 'london'
  let names = group.names.map(normalizeName).filter(n => n.key)
  if (!names.length) return []
  // If a tvg-id is shared by a channel and its +1, match the main channel
  const minOff = Math.min(...names.map(n => n.offset))
  names = names.filter(n => n.offset === minOff)
  const groupCc = group.groups.length ? normalizeName(group.groups[0] + ' x').cc : ''
  // UK/Irish channels only ever get UK/Irish (English) listings; US only US/Canada
  const chCc = names[0].cc || groupCc
  const allowed = chCc === 'uk' || chCc === 'ie' ? ['', 'GB', 'IE'] : chCc === 'us' || chCc === 'ca' ? ['US', 'CA'] : null
  const calls = new Set(group.names.flatMap(n => callSigns(n)))
  const callHits = new Set()
  for (const c of calls) for (const s of byCall(sources).get(c) || []) callHits.add(s)
  const idBase = tvgBase(group.tvgId)
  // BBC One / ITV1: the region the channel names (if any) — must match exactly
  const chReg = channelRegion(names)
  const results = new Map()
  for (const src of sources) {
    if (!src._key) continue
    if (allowed && !allowed.includes(src.r || '')) continue
    if (exclude && exclude.has(src.k)) continue
    let best = 0
    let off = 0
    for (const n of names) {
      if (n.offset !== src._offset && src._offset !== 0) continue
      let score = 0
      if (src._key === n.key) score = 100
      else if (src._alt.length && src._alt.includes(n.key)) score = 99
      if (score === 100 && src._cinema && !n.key.includes('cinema')) score = 94 // "Sky Comedy" (TV) ≠ Sky Cinema Comedy
      else if (src._key.startsWith(n.key) && n.key.length >= 3) {
        const rest = src._key.slice(n.key.length)
        if (rest === pref) score = 92
        else if (REGIONS.includes(rest)) score = 82
      } else if (n.key.startsWith(src._key) && src._key.length >= 4) {
        const rest = n.key.slice(src._key.length)
        if (REGIONS.includes(rest)) score = 85
      }
      if (!score && callHits.has(src)) {
        // US local station: same call sign, e.g. "NBC 4 (WNBC)"; prefer same network
        const net = src._key.match(/^(nbc|cbs|abc|fox|cw|pbs|telemundo|univision|my|ion|mytv)/)
        score = net && n.key.includes(net[1]) ? 90 : 84
        if (/hd$/.test(src.n.toLowerCase())) score -= 0.2
        if (group.tvgId && group.tvgId.toUpperCase().includes(src._call)) score += 3 // tvg-id names this station
      }
      if (!score && src._key[0] === n.key[0] && Math.abs(src._key.length - n.key.length) <= n.key.length * 0.5) {
        const d = dice(src._key, n.key)
        if (d >= 0.7) score = Math.round(d * 75)
      }
      if (score && n.offset && src._offset === n.offset) score += 3 // prefer a real +1 listing
      if (score > best) {
        best = score
        off = src._offset ? 0 : n.offset
      }
    }
    if (idBase && src._x && src._x === idBase && src._offset === (names[0].offset || 0)) {
      // Same guide ID — but only trust it if the names look alike too (the shared
      // channel list sometimes files one channel under another's ID, e.g. "TLC" as HGTV)
      const alike = best || names.some(n => dice(src._key, n.key) >= 0.5 || src._key.includes(n.key) || n.key.includes(src._key))
      best = Math.max(best, alike ? 95 : 60)
    }
    // Same BBC One / ITV1 region as the channel names: a match even when the guide abbreviates it ("BBC One EMidHD")
    if (chReg?.region) {
      const sr = sourceRegion(src)
      if (sr && sr.base === chReg.base && sr.region === chReg.region) {
        const want = names[0].offset || 0
        if ((src._offset || 0) === want) { if (best < 96) { best = 96; off = 0 } }
        else if (!src._offset && best < 94) { best = 94; off = want } // +1 channel from the main listing, an hour later
      }
    }
    if (!best) continue
    if (chReg) {
      const sr = sourceRegion(src)
      if (sr && sr.base === chReg.base) {
        if (chReg.region) best = sr.region === chReg.region ? Math.max(best, 96) : Math.min(best, 40)
        else if (sr.region && sr.region !== prefRegion) best = Math.min(best, 79) // no region named: yours (London) only, never another region automatically
      }
    }
    // Prefer UK/English feeds unless the channel itself is e.g. "DE: …"
    const cc = names[0].cc || groupCc
    if (src.r) best -= cc && src.r.toLowerCase() === cc ? -2 : 6
    else if (cc && cc !== 'uk' && cc !== 'ie') best -= 6
    // UK channel: prefer UK-labelled feeds over Irish ones (different ads/schedules), and vice versa
    const xcc = (src.x || '').match(/\.(uk|ie)(@|$)/)?.[1]
    if (xcc && (cc === 'uk' || cc === 'ie')) best += xcc === cc ? 1 : -4
    else if (xcc === 'ie' && !cc) best -= 2
    // Regional feeds: prefer your region, then generic, then other regions
    if (src._feed) {
      if (pref && src._feed.includes(pref)) best += 2
      else if (/ireland|scotland|wales|cymru|northernireland|ni$|anglia|granada|border|meridian|tyne|tees|central|westcountry|yorkshire|midlands/.test(src._feed)) best -= 2
    }
    const pr = sitePriority.indexOf(src.s)
    best -= (pr < 0 ? sitePriority.length : pr) * 0.5
    const prev = results.get(src.k)
    if (!prev || prev.score < best) results.set(src.k, { src, score: best, offset: off })
  }
  return [...results.values()].sort((a, b) => b.score - a.score).slice(0, limit)
}

// ---------- BBC One / ITV1 regions ----------
// A channel that names a region ("BBC One East Midlands", "ITV Granada") must get exactly that region's
// listings — not a near one (East Midlands ≠ East). Short forms used by guides count as the same region.
const UK_REGIONS = [
  ['yorkshirelincolnshire', ['eastyorkshireandlincolnshire', 'eastyorkshirelincolnshire', 'yorkshireandlincolnshire', 'yorkshirelincolnshire', 'yorkshirelincs', 'yorkslincs', 'ykandli', 'ykli', 'yandl', 'yl']],
  ['eastmidlands', ['eastmidlands', 'eastmid', 'emidlands', 'emid']],
  ['westmidlands', ['westmidlands', 'westmid', 'wmidlands', 'wmid', 'wm']],
  ['southeast', ['southeast', 'seast', 'se']],
  ['southwest', ['southwest', 'swest', 'sw']],
  ['northeast', ['northeastandcumbria', 'northeastcumbria', 'northeast', 'neast', 'ne']],
  ['northwest', ['northwest', 'nwest', 'nw']],
  ['northernireland', ['northernireland', 'ni']],
  ['channelislands', ['channelislands', 'channel']],
  ['westcountry', ['westcountry']],
  ['borderscotland', ['borderscotland']],
  ['borderengland', ['borderengland', 'border']],
  ['tynetees', ['tynetees', 'tyne']],
  ['granada', ['granada']], ['meridian', ['meridian']], ['anglia', ['anglia']], ['central', ['central']],
  ['london', ['london', 'lon']], ['scotland', ['scotland', 'scot']], ['wales', ['wales', 'cymru']],
  ['yorkshire', ['yorkshire', 'yorks', 'yks']], ['oxford', ['oxford', 'oxf']], ['cambridge', ['cambridge', 'cambs']],
  ['south', ['south']], ['east', ['east']], ['west', ['west']], ['north', ['north']]
]
const REGION_SYNONYMS = UK_REGIONS.flatMap(([canon, syns]) => syns.map(s => [s, canon])).sort((a, b) => b[0].length - a[0].length)
function regionFrom(rest, exact = false) {
  rest = (rest || '').toLowerCase().replace(/[^a-z0-9]/g, '').replace(/(plus1|hd|sd)+$/, '')
  if (!rest) return null
  for (const [syn, canon] of REGION_SYNONYMS) {
    if (rest === syn) return canon
    // longer forms may be followed by a sub-region ("Meridian West", "West Country West"); short ones must be exact
    if (!exact && syn.length >= 4 && rest.startsWith(syn)) return canon
  }
  return null
}
function regionalBase(key) {
  const m = key.match(/^(bbcone|bbc1|itv1|itv)(.*)$/)
  if (!m || /^(2|3|4|be|quiz|plus|x)/.test(m[2]) && !regionFrom(m[2])) return null
  return { base: m[1].startsWith('bbc') ? 'bbcone' : 'itv1', rest: m[2] }
}
export function channelRegion(names) {
  for (const n of names) {
    const r = regionalBase(n.key)
    if (r) return { base: r.base, region: regionFrom(r.rest) }
  }
  return null
}
function sourceRegion(src) {
  const xb = src._x || ''
  const base = xb === 'bbcone' ? 'bbcone' : xb === 'itv1' ? 'itv1' : regionalBase(src._key)?.base
  if (!base) return null
  const feed = (src.f || '').replace(/^\d+/, '')
  const region = feed ? regionFrom(feed, true) || regionFrom(feed) : regionFrom(regionalBase(src._key)?.rest || '')
  return { base, region }
}

export const AUTO_THRESHOLD = 80

// Groups that never have a real guide (24/7 loops, PPV events, VOD)
const HEADER = /^\s*([#=*~\-_]{3,}|[-#=*~_★•]+\s[^|]*\s[-#=*~_★•]+(\s|\||$))/ // "#####", "- NO EVENT STREAMING -"
export function skipMatcher(patterns = []) {
  const res = patterns.map(p => new RegExp(p, 'i'))
  return g =>
    g.names.every(n => HEADER.test(n)) ||
    (g.groups.length > 0 && g.groups.every(name => res.some(r => r.test(name))))
}

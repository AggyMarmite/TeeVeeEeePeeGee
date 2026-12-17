// Opens, updates and closes GitHub issues for guide problems, so GitHub
// emails / notifies you. One issue per kind of problem:
//  - a new issue (or a comment naming the new items) sends a notification
//  - items that clear are removed quietly; when none are left the issue closes
// Usage: node scripts/report-problems.mjs <problems.json>   (or: --failed <run url>)
import fs from 'node:fs'

const token = process.env.GITHUB_TOKEN
const repo = process.env.GITHUB_REPOSITORY
if (!token || !repo) { console.log('No GitHub token — skipping problem report'); process.exit(0) }
const API = `${process.env.GITHUB_API_URL || 'https://api.github.com'}/repos/${repo}`
const LABEL = 'guide-problem'
// @mention the repo owner so GitHub always emails them (bot activity alone only reaches watchers)
const owner = process.env.GITHUB_REPOSITORY_OWNER || repo.split('/')[0]
const ping = `@${owner}`
const PINGED = '<!-- pinged -->'
// Link each channel straight to it in the matcher
const [o, r] = repo.split('/')
const matcher = r.toLowerCase() === `${o.toLowerCase()}.github.io` ? `https://${o.toLowerCase()}.github.io/` : `https://${o.toLowerCase()}.github.io/${r}/`
const linkTo = c => (typeof c === 'string' ? c : `[${c.name.replace(/[[\]]/g, '')}](${matcher}?ch=${encodeURIComponent(c.key)})`)

async function gh(method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  })
  if (!res.ok && !(method === 'POST' && path === '/labels' && res.status === 422)) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`)
  return res.status === 204 ? null : res.json()
}

const MARK = /<!-- items:(.*?) -->/s
const bodyFor = (intro, items, extra = '', quiet = false) =>
  `${quiet ? '' : ping + ' '}${intro}\n\n${items.map(i => `- ${i}`).join('\n')}\n${extra}\n<!-- items:${JSON.stringify(items)} -->\n${PINGED}\n\n_This issue updates itself after each build and closes when everything is fixed._`

// Only email about items that are worth it: `ready` (if given) says which items have lasted long enough.
// Each item is emailed once (tracked in the issue), so an item that comes and goes doesn't email again.
const NOTIFIED = /<!-- notified:(.*?) -->/s
async function sync(title, intro, items, extra, quiet = false, ready = null) {
  const open = (await gh('GET', `/issues?state=open&labels=${LABEL}&per_page=100`)).filter(i => i.title === title)
  const issue = open[0]
  if (!items.length) {
    if (issue) {
      if (!quiet) await gh('POST', `/issues/${issue.number}/comments`, { body: `${ping} All fixed ✅` })
      await gh('PATCH', `/issues/${issue.number}`, { state: 'closed', state_reason: 'completed' })
      console.log(`Closed: ${title}`)
    }
    return
  }
  const body = bodyFor(intro, items, extra, quiet)
  if (!issue) {
    if (!quiet && ready && !items.some(i => ready.has(i))) return // nothing has lasted long enough yet
    const first = Object.fromEntries((quiet ? [] : ready ? items.filter(i => ready.has(i)) : items).map(i => [i, Date.now()]))
    await gh('POST', '/issues', { title, body: body + `\n<!-- notified:${JSON.stringify(first)} -->`, labels: [LABEL] })
    console.log(`Opened: ${title} (${items.length})`)
    return
  }
  // item → when it was last emailed or last seen; remembered for a day after it goes away
  let notified = {}
  try {
    const raw = JSON.parse((issue.body.match(NOTIFIED) || issue.body.match(MARK))?.[1] || '{}')
    notified = Array.isArray(raw) ? Object.fromEntries(raw.map(i => [i, Date.now()])) : raw
  } catch {}
  const added = items.filter(i => !(i in notified) && (!ready || ready.has(i)))
  if (quiet) {} // no notifications for this one
  else if (added.length) await gh('POST', `/issues/${issue.number}/comments`, { body: `${ping} New:\n\n${added.map(i => `- ${i}`).join('\n')}` })
  // issues opened before mentions were added: send one comment with the full list so the owner is told
  else if (!issue.body.includes(PINGED)) await gh('POST', `/issues/${issue.number}/comments`, { body: `${ping} Current list:\n\n${items.map(i => `- ${i}`).join('\n')}` })
  const keep = {}
  for (const [i, t] of Object.entries(notified)) if (items.includes(i) || Date.now() - t < 24 * 3600e3) keep[i] = items.includes(i) ? Date.now() : t
  if (!quiet) for (const i of added) keep[i] = Date.now()
  const full = body + `\n<!-- notified:${JSON.stringify(keep)} -->`
  if (issue.body !== full) await gh('PATCH', `/issues/${issue.number}`, { body: full })
  console.log(`Updated: ${title} (${items.length}, ${added.length} new)`)
}

await gh('POST', '/labels', { name: LABEL, color: 'd93f0b', description: 'Opened automatically by the guide build' })

const FAILED = 'Guide build failed'
if (process.argv[2] === '--failed') {
  await sync(FAILED, 'The latest guide build failed, so the guide was not updated. The previous guide is still live.', [`[Build log](${process.argv[3]})`])
  process.exit(0)
}

const p = JSON.parse(fs.readFileSync(process.argv[2] || 'data/problems.json', 'utf8'))
await sync(FAILED, '', []) // a successful build clears this
// a channel is only emailed about once it has had no listings for two builds in a row (over 2.5 hours)
const lasting = new Set((p.noListings || []).filter(c => typeof c === 'string' || !c.since || Date.now() - Date.parse(c.since) > 2.5 * 3600e3).map(linkTo))
await sync('Channels with no listings',
  'These channels are matched to a guide source, but that source (and its backup) returned no listings. Tap a channel to open it in the matcher, then pick another source or "No guide".',
  (p.noListings || []).map(linkTo), '', false, lasting)
await sync('Channels that may have closed',
  'These channels have had no listings from any guide source for 3 days or more (or are known to have closed), so they have probably closed or been renamed. Nothing to do unless one is still showing a real channel — tap it to pick a source. This issue does not send emails.',
  (p.probablyClosed || []).map(c => linkTo(c) + ` — no listings since ${c.since}`), '', true)
await sync('Guide sources not working',
  'These sites returned no listings for any of their channels in the latest build. It is often temporary, and channels move to other sources automatically. This issue does not send emails — if a channel is left without listings, you get an email about the channel.',
  p.deadSites || [], '', true) // no emails: failing sources are worked around automatically

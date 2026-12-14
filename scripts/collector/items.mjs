import { createHash } from 'node:crypto'
import { parseFragment } from 'parse5'

const seoulDate = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
})
const agency = /구로구?\s*시설\s*관리\s*공단|구로\s*시설공단/
const localAgency = /시설\s*관리\s*공단/
const business = [
  ['sindorim', /신도림\s*(생활체육관|수영장|테니스장)|구로\s*G\s*밸리\s*체육관/i],
  ['cheonwang', /천왕\s*생활체육|천왕산?\s*(가족)?\s*캠핑장|50\s*플러스\s*수영장/],
  ['guro-sports', /구로\s*구민체육(센터|관)|계남\s*근린공원\s*테니스장|개웅산\s*생활체육관|체육시설|수영장|생활체육/],
  ['parking', /공영\s*주차장|거주자\s*우선\s*주차|주차\s*사업|견인\s*보관소|킥보드\s*견인/],
  ['social', /사회서비스|사회복지시설|온수\s*어르신|정글아이|우리동네\s*키움센터/],
  ['safety', /안전\s*점검|시설\s*안전|중대\s*재해|상가\s*임대|현수막\s*사업/],
  ['planning', /경영\s*평가|경영\s*혁신|예산\s*편성|지방공기업/],
]
const national = /지방\s*(?:공기업|공공기관|공사채|공사\s*신규\s*투자)|공공기관\s*경영평가|지방\s*출자\s*[·ㆍ]?\s*출연\s*기관/
const categories = new Set(['언론보도','구로구청','구로구의회','정책동향'])
const tracking = /^(?:utm_.+|fbclid|gclid|igshid|ref|referrer|_ga|pageIndex|pageUnit)$/i

export const cleanText = value => String(value ?? '').replace(/\s+/g,' ').trim()
export function textIn(node) {
  if (['script','style','template','noscript'].includes(node.nodeName)) return ''
  if (node.nodeName === '#text') return node.value
  const parts = (node.childNodes ?? []).map(textIn)
  return parts.join(['br','p','div','li','tr','td'].includes(node.nodeName) ? ' ' : '')
}
export const plainText = value => cleanText(textIn(parseFragment(String(value ?? ''))))
export const hashKey = value => createHash('sha256').update(value).digest('hex')

export function cleanUrl(value) {
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null
    parsed.hash = ''
    for (const key of [...parsed.searchParams.keys()]) {
      if (tracking.test(key)) parsed.searchParams.delete(key)
    }
    parsed.searchParams.sort()
    return parsed.href.length <= 2048 ? parsed.href : null
  } catch { return null }
}

export function articleDate(value) {
  const raw = cleanText(value)
  const dateParts = raw.match(/^(\d{4})[.\/-]\s*(\d{1,2})[.\/-]\s*(\d{1,2})(?!\d)/)
  if (dateParts) {
    const [,year,month,day] = dateParts
    const formatted = [year,month.padStart(2,'0'),day.padStart(2,'0')].join('-')
    const date = new Date(formatted + 'T00:00:00Z')
    return Number.isNaN(date.valueOf()) || date.toISOString().slice(0,10) !== formatted ? null : formatted
  }
  const date = new Date(raw.replace(/\(?KST\)?$/i,'+0900'))
  return Number.isNaN(date.valueOf()) ? null : seoulDate.format(date)
}

export function itemKeys(item) {
  const title = item.title.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,'')
  const canonical = new URL(item.url)
  canonical.hostname = canonical.hostname.replace(/^www\./,'')
  return [...new Set([
    hashKey('url:' + canonical.href + (item.sourceKey ? ':' + item.sourceKey : '')),
    ...(title.length >= 10 && item.dateKind !== 'schedule' ? [hashKey('title:' + item.date + ':' + title)] : []),
  ])]
}

export function issueRelevance(corpus, category) {
  const related = business.find(([,pattern]) => pattern.test(corpus))
  const local = /구로|신도림|천왕/.test(corpus) || ['구로구청','구로구의회'].includes(category)
  const direct = agency.test(corpus) || local && localAgency.test(corpus)
  const policy = category === '정책동향' && national.test(corpus)
  return { direct, policy, related:local ? related : undefined }
}

export function councilExcerpt(value, limit = 260) {
  const body = cleanText(value)
  const { direct, related } = issueRelevance(body,'구로구의회')
  const focus = body.search(direct ? localAgency : related?.[1] ?? national)
  const from = Math.max(0,focus - 42)
  return (from ? '…' : '') + body.slice(from,from + limit).trim() + (from + limit < body.length ? '…' : '')
}

export function normalizeItem(candidate, now = Date.now()) {
  const title = plainText(candidate.title).slice(0,160)
  const body = plainText(candidate.body)
  const source = cleanText(candidate.source).slice(0,120)
  const date = articleDate(candidate.date)
  const schedule = candidate.category === '구로구의회' && candidate.dateKind === 'schedule'
  const endDate = schedule && candidate.endDate ? articleDate(candidate.endDate) : null
  const postedDate = candidate.postedDate ? articleDate(candidate.postedDate) : null
  const url = cleanUrl(candidate.url)
  const cutoff = seoulDate.format(new Date(now - 29 * 86400000))
  const today = seoulDate.format(new Date(now))
  const latest = schedule ? seoulDate.format(new Date(now + 31 * 86400000)) : today
  if (!categories.has(candidate.category) || !date || (endDate || date) < cutoff || date > latest || !url || !title || !source) return null

  const corpus = title + ' ' + body
  const { direct, policy, related } = issueRelevance(corpus,candidate.category)
  if (!direct && !policy && !related && !schedule) return null

  const department = related?.[0] ?? 'all'
  const focus = body.search(direct ? localAgency : related?.[1] ?? national)
  const from = Math.max(0, focus - 42)
  const excerpt = body.slice(from,from + 140).trim()
  const content = excerpt ? (from ? '…' : '') + excerpt + (from + 140 < body.length ? '…' : '') : ''
  const priority = schedule ? Number(direct) * 2 : candidate.category === '구로구의회' && (direct || candidate.subtype === 'question' || candidate.subtype === 'speech')
    ? 3 : direct || policy ? 2 : 1
  return { title, content, source, url, date, department, category: candidate.category, priority, direct,
    ...(candidate.council ? {dateKind:'meeting',council:candidate.council} : {}),
    ...(schedule ? {dateKind:'schedule',...(endDate && endDate >= date ? {endDate} : {}),
      ...(candidate.sourceKey ? {sourceKey:candidate.sourceKey} : {})} : {}),
    ...(postedDate ? {postedDate} : {}),
    ...(candidate.dateKind === 'provided' ? {dateKind:'provided'} : {}) }
}

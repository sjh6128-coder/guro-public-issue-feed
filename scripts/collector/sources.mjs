import { parse } from 'parse5'
import { XMLParser } from 'fast-xml-parser'
import { articleDate, cleanText, cleanUrl, councilExcerpt, hashKey, issueRelevance, normalizeItem, textIn } from './items.mjs'

const cityOrigin = 'https://www.guro.go.kr'
const councilOrigin = 'https://guroc.go.kr'
const councilPublic = 'https://www.guroc.go.kr'
const ercOrigin = 'https://www.erc.re.kr'
const rss = 'https://www.mois.go.kr/gpms/view/jsp/rss/rss.jsp?ctxCd=1012'
const maxBytes = 3 * 1024 * 1024
const sourceTimeout = 8000
const councilLimit = 6
const cityLimit = 5
const councilHint = /시설\s*관리\s*공단|공영\s*주차|거주자\s*우선\s*주차|구민\s*체육|수영장|생활\s*체육|캠핑장|온수\s*어르신/
const minuteTypes = [
  ['1','0','본회의'],
  ['2','1','상임위원회'],['2','2','상임위원회'],['2','3','상임위원회'],
  ['3','2','예산결산특별위원회'],
  ['4','1','행정사무감사'],['4','2','행정사무감사'],['4','3','행정사무감사'],['4','4','행정사무감사'],
]

const attr = (node, name) => node.attrs?.find(value => value.name === name)?.value ?? ''
const hasClass = (node, name) => attr(node,'class').split(/\s+/).includes(name)
const text = node => node ? cleanText(textIn(node)) : ''
function findAll(node, predicate) {
  return [
    ...(predicate(node) ? [node] : []),
    ...(node.childNodes ?? []).flatMap(child => findAll(child,predicate)),
  ]
}
const findTag = (node, tag) => findAll(node, item => item.tagName === tag)
const knownDate = value => /^\d{4}[-./]/.test(value) ? articleDate(value) : null

function tableField(table, label) {
  for (const row of findTag(table,'tr')) {
    const cells = (row.childNodes ?? []).filter(node => node.tagName === 'th' || node.tagName === 'td')
    const index = cells.findIndex(node => node.tagName === 'th' && text(node) === label)
    if (index >= 0) return text(cells[index + 1]).slice(0,120)
  }
  return ''
}

function councilBoardFields(page, question, content) {
  const tables = findTag(page,'table')
  const detail = tables.find(table => findTag(table,'td').includes(content[0]))
  const reply = question ? tables.find(table => /답변\s*상세보기/.test(text(findTag(table,'caption')[0]))) : undefined
  const meeting = detail ? tableField(detail,'회의') : ''
  const speaker = detail ? tableField(detail,question ? '질문의원' : '발언의원') : ''
  const statement = councilExcerpt(text(content[0]))
  return {
    session:meeting.match(/제\s*\d+\s*회/)?.[0] ?? '',
    meeting, speaker,
    ...(question ? {question:statement} : {statement}),
    ...(reply ? {
      answer:councilExcerpt(text(findTag(reply,'td').find(node => hasClass(node,'comment')))),
      respondent:tableField(reply,'답변자'),
    } : {}),
  }
}

async function request(fetcher, url, cache = {}, extraHeaders = {}) {
  const headers = { 'user-agent': 'Guro-Management-Report/1.7', ...extraHeaders }
  if (cache.etag) headers['if-none-match'] = cache.etag
  if (cache.lastModified) headers['if-modified-since'] = cache.lastModified
  const response = await fetcher(url, {headers, redirect:'error', signal:AbortSignal.timeout(sourceTimeout)})
  if (response.status === 304 && cache.digest) return null
  if (!response.ok) throw new Error('HTTP ' + response.status)
  const chunks = []
  let length = 0
  for await (const chunk of response.body ?? []) {
    length += chunk.byteLength
    if (length > maxBytes) throw new Error('응답 크기 초과')
    chunks.push(chunk)
  }
  return {
    body: Buffer.concat(chunks).toString('utf8'),
    etag: response.headers.get('etag') ?? '',
    lastModified: response.headers.get('last-modified') ?? '',
  }
}

function result(response, digest, candidates = [], failedDetails = 0, parsed = candidates.length) {
  return {
    candidates, failedDetails, parsed,
    cache: { etag:response.etag, lastModified:response.lastModified, digest },
  }
}

function cityBoard(fetcher, bbs, menu, category, source) {
  return async cache => {
    const list = new URL('/www/selectBbsNttList.do',cityOrigin)
    list.search = new URLSearchParams({bbsNo:bbs,key:menu,pageIndex:'1',pageUnit:'10'}).toString()
    const response = await request(fetcher,list,cache)
    if (!response) return {candidates:[],cache}
    const tree = parse(response.body)
    const rows = findTag(tree,'tr').flatMap(row => {
      const link = findTag(row,'a').find(node => {
        try {
          const href = new URL(attr(node,'href'),list)
          return href.origin === cityOrigin && href.pathname === '/www/selectBbsNttView.do'
            && href.searchParams.get('bbsNo') === bbs && /^\d+$/.test(href.searchParams.get('nttNo') ?? '')
        } catch { return false }
      })
      if (!link) return []
      const href = new URL(attr(link,'href'),list)
      const date = findTag(row,'td').map(cell => knownDate(text(cell))).find(Boolean)
      const title = text(link).replace(/NEW$/u,'').trim()
      return date && title ? [{date,title,url:cleanUrl(href.href)}] : []
    })
    if (!rows.length && !/등록된 게시물이 없습니다|게시물이 없습니다/.test(text(tree))) throw new Error('목록 형식 변경')
    const digest = hashKey(JSON.stringify(rows))
    if (digest === cache.digest) return result(response,digest)
    const ordered = [...rows].sort((a,b) => Number(councilHint.test(b.title)) - Number(councilHint.test(a.title))).slice(0,cityLimit)
    const candidates = []
    let failures = 0
    for (const row of ordered) {
      try {
        const detail = await request(fetcher,row.url)
        const article = findAll(parse(detail.body), node => hasClass(node,'p-table__content'))[0]
        if (!article) throw new Error('본문 형식 변경')
        const original = category === '언론보도' ? findTag(article,'a')
          .map(node => cleanUrl(attr(node,'href'))).find(url => url && new URL(url).origin !== cityOrigin) : null
        const body = text(article).replace(/https?:\/\/[^\s]+/g,'').trim()
        candidates.push({ ...row, url:original ?? row.url, publicSourceUrl:row.url, category, source, body })
      } catch { failures++ }
    }
    return result(response,digest,candidates,failures)
  }
}

function councilBoard(fetcher, subtype) {
  return async cache => {
    const question = subtype === 'question'
    const list = new URL(question ? '/meeting/confer/qna.do' : '/meeting/confer/freetalk.do',councilOrigin)
    const response = await request(fetcher,list,cache)
    if (!response) return {candidates:[],cache}
    const tree = parse(response.body)
    const rows = findTag(tree,'tr').flatMap(row => {
      const link = findTag(row,'a').find(node => attr(node,'onclick').startsWith('fn_view_page('))
      if (!link) return []
      const args = [...attr(link,'onclick').matchAll(/'([^']*)'/g)].map(match => match[1])
      const [meeting, number, code, fourth, fifth] = args
      if (args.length !== (question ? 4 : 5) || !/^\d+$/.test(meeting) || !/^\d+$/.test(number)
        || !/^[A-Za-z0-9_]+$/.test(code)) return []
      const url = new URL(question ? '/meeting/confer/qnaview.do' : '/meeting/confer/freetalkview.do',councilOrigin)
      url.search = new URLSearchParams(question
        ? { ntimedtl:meeting,num:number,qtag:code,typestr:fourth }
        : { ntimedtl:meeting,ntime:meeting,num:number,scode:code,sname:fourth,typestr:fifth }).toString()
      return [{url:url.href,title:text(link),hint:text(row)}]
    })
    if (!rows.length && !/등록된 정보가 없습니다|등록된 게시물이 없습니다|검색된 자료가 없습니다|검색 결과가 없습니다/.test(text(tree))) throw new Error('의회 목록 형식 변경')
    const digest = hashKey('council-v2:' + JSON.stringify(rows))
    if (digest === cache.digest) return result(response,digest)
    const sorted = [...rows].sort((a,b) => Number(councilHint.test(b.hint)) - Number(councilHint.test(a.hint))).slice(0,councilLimit)
    const candidates = []
    let failures = 0
    for (const row of sorted) {
      try {
        const response = await request(fetcher,row.url)
        const page = parse(response.body)
        const content = findAll(page,node => node.tagName === 'td' && hasClass(node,'comment'))
        const date = findTag(page,'td').filter(node => hasClass(node,'con')).map(node => knownDate(text(node))).find(Boolean)
        if (!content.length || !date) throw new Error('의회 본문 형식 변경')
        candidates.push({title:row.title,body:row.hint + ' ' + content.map(text).join(' '),date,url:row.url,
          source:question ? '구로구의회 구정질문' : '구로구의회 자유발언',category:'구로구의회',subtype,
          council:councilBoardFields(page,question,content)})
      } catch { failures++ }
    }
    return result(response,digest,candidates,failures)
  }
}

function parseMinuteRows(tree, type, subtype) {
  const table = findTag(tree,'table').find(node => hasClass(node,'stable'))
  if (!table || !text(table).includes('회의명')) throw new Error('회의록 목록 형식 변경')
  return findTag(table,'tr').flatMap(row => {
    for (const link of findTag(row,'a')) {
      const call = attr(link,'onclick')
      if (!/^fn_popup_page\(.*?,\s*1\);?$/.test(call)) continue
      const [ntime,contype,group,num,,,istemp] = [...call.matchAll(/'([^']*)'/g)].map(match => match[1])
      if (contype !== type || group !== subtype || istemp !== '0'
        || !/^\d+$/.test(ntime ?? '') || !/^\d+$/.test(num ?? '')) continue
      const cells = findTag(row,'td')
      const date = knownDate(text(cells[3]))
      const session = text(cells[0]).slice(0,80)
      const meeting = (text(link) + ' ' + text(cells[2])).trim().slice(0,100)
      if (!date || !session || !meeting) continue
      const url = new URL('/meeting/confer/popup.do',councilOrigin)
      url.search = new URLSearchParams({ntime,contype,subtype:group,num,istemp}).toString()
      return [{ date,session,meeting,url:url.href }]
    }
    return []
  }).sort((a,b) => b.date.localeCompare(a.date))
}

function minuteCandidate(html, row, label) {
  const turns = findTag(parse(html),'spk').map(turn => {
    const heading = turn.childNodes?.find(node => node.tagName === 'b')
    return {
      speaker:text(heading).replace(/^○\s*/,'').slice(0,100),
      body:cleanText((turn.childNodes ?? []).filter(node => node !== heading).map(textIn).join(' ')),
    }
  })
  if (!turns.length) throw new Error('회의록 발언 형식 변경')
  const matches = turns.filter(turn => turn.speaker && councilHint.test(turn.body))
  const focus = matches.find(turn => issueRelevance(turn.body,'구로구의회').direct) ?? matches[0]
  if (!focus) return null
  const index = turns.indexOf(focus)
  const isQuestion = turn => /^\s*(?:\[질의\]|질의\s*[:：]|질문\s*[:：])/.test(turn?.body ?? '')
  const isAnswer = turn => /^\s*(?:\[답변\]|답변\s*[:：])/.test(turn?.body ?? '')
  const question = isQuestion(focus) ? focus : isAnswer(focus) && isQuestion(turns[index - 1]) ? turns[index - 1] : null
  const statement = councilExcerpt(focus.body)
  const answer = isAnswer(focus) ? focus : question && isAnswer(turns[index + 1]) ? turns[index + 1] : null
  return {
    title:row.session + ' ' + row.meeting, date:row.date, url:row.url, body:statement,
    source:'구로구의회 ' + label, category:'구로구의회',subtype:'minutes',
    council:{ session:row.session, meeting:row.meeting, speaker:question?.speaker || focus.speaker, statement,
      ...(question ? {question:councilExcerpt(question.body)} : {}),
      ...(answer ? {answer:councilExcerpt(answer.body),respondent:answer.speaker} : {}) },
  }
}

function councilMinutes(fetcher, sampleArchived) {
  return async cache => {
    const base = new URL('/meeting/confer/kind.do',councilOrigin)
    const catalog = await request(fetcher,base)
    const seriesSelect = findTag(parse(catalog.body),'select').find(node => attr(node,'name') === 'series')
    if (!seriesSelect) throw new Error('회의록 대수 목록 형식 변경')
    const series = Math.max(0,...findTag(seriesSelect,'option').map(option => Number(attr(option,'value')) || 0))
    if (!series) throw new Error('회의록 대수 확인 실패')
    const now = Date.now()
    const earliest = articleDate(new Date(now - 29 * 86400000).toUTCString())
    const latest = articleDate(new Date(now).toUTCString())
    const selected = []
    let failures = 0
    for (const [type,subtype,label] of minuteTypes) {
      const url = new URL(base)
      url.search = new URLSearchParams({series:String(series),commitSch:series + type + subtype,contype:type,subtype}).toString()
      try {
        const response = await request(fetcher,url)
        const rows = parseMinuteRows(parse(response.body),type,subtype)
        const match = rows.find(row => sampleArchived || row.date >= earliest && row.date <= latest)
        if (match) selected.push({ ...match,label })
      } catch { failures++ }
    }
    const digest = hashKey(JSON.stringify(selected))
    if (!failures && digest === cache.digest) return result(catalog,digest)
    const candidates = []
    for (const row of selected) {
      try {
        const detail = await request(fetcher,row.url)
        const candidate = minuteCandidate(detail.body,row,row.label)
        if (candidate) candidates.push(candidate)
      } catch { failures++ }
    }
    return result(catalog,digest,candidates,failures,selected.length)
  }
}

function councilSchedule(fetcher, annual) {
  return async cache => {
    const url = new URL(annual ? '/kr/yearSessionCnts.do' : '/kr/scheduleBBS.do?list_style=list',councilPublic)
    const response = await request(fetcher,url)
    const table = findTag(parse(response.body),'table').find(node =>
      hasClass(node,annual ? 'normal_list' : 'board_list')
      && (annual ? /회기운영/ : /의사일정/).test(text(findTag(node,'caption')[0])))
    if (!table) throw new Error('의사일정 목록 형식 변경')
    const year = text(findTag(table,'caption')[0]).match(/(\d{4})년도/)?.[1]
    const rows = findTag(table,'tr').flatMap(row => {
      const cells = findTag(row,'td')
      const title = text(cells[1])
      if (annual) {
        const session = title.match(/제\s*(\d+)\s*회/)
        const dates = [...text(cells[2]).matchAll(/(\d{1,2})\.\s*(\d{1,2})\./g)]
        if (!year || !session || !dates.length) return []
        const [date,endDate] = dates.map(([,month,day]) => knownDate(year + '.' + month + '.' + day))
        return date ? [{title,date,endDate,body:text(cells[3]),url:url.href,sourceKey:'session-' + session[1]}] : []
      }
      const href = attr(findTag(row,'a')[0] ?? {},'href')
      const uid = href.match(/^\/kr\/scheduleBBSview\.do\?uid=([\dA-F]+)(?:&|$)/i)?.[1]
      const date = knownDate(text(cells[2]))
      return uid && title && date ? [{title,date,url:councilPublic + '/kr/scheduleBBSview.do?uid=' + uid}] : []
    })
    const source = annual ? '구로구의회 연간 회기' : '구로구의회 의사일정'
    const inWindow = rows.filter(row=>normalizeItem({...row,category:'구로구의회',dateKind:'schedule',source}))
    const digest = hashKey(JSON.stringify(inWindow))
    if (digest === cache.digest) return result(response,digest)
    const records = []
    let failures = 0
    for (const row of inWindow) {
      const session = row.title.match(/제\s*\d+\s*회/)?.[0] ?? ''
      const record = {...row,category:'구로구의회',dateKind:'schedule',source,
        council:{session,meeting:row.title}}
      if (!annual) {
        try {
          const detail = await request(fetcher,row.url)
          const view = findTag(parse(detail.body),'table').find(node => hasClass(node,'board_view'))
          const body = view && findAll(view,node => hasClass(node,'board_contents'))[0]
          if (!body) throw new Error('의사일정 본문 형식 변경')
          record.body = [...new Set([tableField(view,'일시'),text(body)].filter(Boolean))].join(' · ')
          record.postedDate = knownDate(tableField(view,'작성일'))
        } catch { failures++; continue }
      }
      records.push(record)
    }
    return result(response,digest,records,failures,rows.length)
  }
}

function ercBoard(fetcher, assessment) {
  return async cache => {
    const params = {bbsId:assessment ? 'BBSMSTR_000000000387' : 'BBSMSTR_000000000251',
      menuNo:assessment ? '5000000' : '3000',...(assessment ? {upperMenuId:'5000'} : {})}
    const url = new URL('/usr/com/prm/BBSList.do',ercOrigin)
    url.search = new URLSearchParams(params)
    const response = await request(fetcher,url,cache)
    if (!response) return {candidates:[],cache}
    const tree = parse(response.body)
    const rows = findTag(tree,'tr').flatMap(row => {
      const link = findTag(row,'a').find(node => /^fn_detail\('\d+'\)/.test(attr(node,'onclick')))
      if (!link) return []
      const date = findTag(row,'td').map(cell => knownDate(text(cell))).find(Boolean)
      const nttId = attr(link,'onclick').match(/'([0-9]+)'/)[1]
      return date ? [{nttId,date,title:text(link)}] : []
    })
    if (!rows.length && !/등록된 게시물이 없습니다|등록된 글이 없습니다/.test(text(tree))) throw new Error('평가원 목록 형식 변경')
    const digest = hashKey(JSON.stringify(rows))
    if (digest === cache.digest) return result(response,digest)
    const candidates = []
    let failures = 0
    const source = assessment ? '지방공기업평가원 경영평가 결과' : '지방공기업평가원 공지사항'
    for (const row of rows.filter(row => /지방\s*공기업|경영\s*평가|지방\s*공공기관/.test(row.title)).slice(0,4)) {
      const detail = new URL('/usr/com/prm/BBSDetail.do',ercOrigin)
      detail.search = new URLSearchParams({...params,nttId:row.nttId})
      const record = {title:row.title,date:row.date,url:detail.href,category:'정책동향',source}
      if (!normalizeItem({...record,body:source})) continue
      try {
        const article = await request(fetcher,detail)
        const content = findAll(parse(article.body),node => hasClass(node,'write'))[0]
        if (!content) throw new Error('평가원 본문 형식 변경')
        candidates.push({...record,body:text(content) || source})
      } catch { failures++ }
    }
    return result(response,digest,candidates,failures,rows.length)
  }
}

function localEnterprisePolicy(fetcher) {
  return async cache => {
    const root = 'https://www.mois.go.kr/frt/bbs/type001/'
    const bbsId = 'BBSMSTR_000000000062'
    const response = await request(fetcher,root + 'commonSelectBoardList.do?bbsId=' + bbsId,cache)
    if (!response) return {candidates:[],cache}
    const rows = findTag(parse(response.body),'tr').flatMap(row => {
      const link = findTag(row,'a').find(node => attr(node,'href').includes('bbsId=' + bbsId + '&nttId='))
      const id = link && attr(link,'href').match(/[?&]nttId=(\d+)/)?.[1]
      const date = findTag(row,'td').map(cell => knownDate(text(cell))).find(Boolean)
      return id && date ? [{title:text(link),date,url:root + 'commonSelectBoardArticle.do?bbsId=' + bbsId + '&nttId=' + id}] : []
    })
    if (!rows.length) throw new Error('지방공기업 정책 목록 형식 변경')
    const digest = hashKey(JSON.stringify(rows))
    if (digest === cache.digest) return result(response,digest)
    const candidates = []
    let failures = 0
    for (const row of rows.slice(0,10)) {
      const record = {...row,category:'정책동향',source:'행정안전부 지방공기업제도·운영'}
      if (!normalizeItem(record)) continue
      try {
        const article = await request(fetcher,row.url)
        const body = findAll(parse(article.body),node => attr(node,'id') === 'desc_pc')[0]
        if (!body) throw new Error('지방공기업 정책 본문 형식 변경')
        candidates.push({...record,body:text(body)})
      } catch { failures++ }
    }
    return result(response,digest,candidates,failures,rows.length)
  }
}

function policies(fetcher) {
  return async cache => {
    const response = await request(fetcher,rss,cache)
    if (!response) return {candidates:[],cache}
    const xml = new XMLParser({processEntities:false,parseTagValue:false}).parse(response.body)
    if (!xml.rss?.channel) throw new Error('RSS 형식 변경')
    const items = [xml.rss.channel.item ?? []].flat().slice(0,30)
    const digest = hashKey(JSON.stringify(items))
    const candidates = digest === cache.digest ? [] : items.map(item => ({
      title:item.title,body:item.description,url:item.link,date:item.pubDate,source:'행정안전부 보도자료',category:'정책동향',
    }))
    return result(response,digest,candidates)
  }
}

function naverNews(fetcher, id, secret, provider) {
  const hub = provider === 'hub'
  const endpoint = hub ? 'https://naverapihub.apigw.ntruss.com/search/v1/news' : 'https://openapi.naver.com/v1/search/news.json'
  const headers = hub ? {'X-NCP-APIGW-API-KEY-ID':id,'X-NCP-APIGW-API-KEY':secret}
    : {'X-Naver-Client-Id':id,'X-Naver-Client-Secret':secret}
  return async cache => {
    const candidates = []
    for (const query of ['구로구시설관리공단','구로 공영주차장','구로 신도림 생활체육 수영장 천왕 캠핑장']) {
      const url = new URL(endpoint)
      url.search = new URLSearchParams({query,display:'20',sort:'date'}).toString()
      const response = await request(fetcher,url,{},headers)
      const data = JSON.parse(response.body)
      if (!Array.isArray(data.items)) throw new Error('뉴스 API 응답 형식 변경')
      for (const item of data.items) {
        const link = cleanUrl(item.originallink) ?? cleanUrl(item.link)
        if (!link) continue
        candidates.push({title:item.title,body:item.description,url:link,date:item.pubDate,
          source:new URL(link).hostname,category:'언론보도',dateKind:'provided'})
      }
    }
    const digest = hashKey(JSON.stringify(candidates))
    return { candidates:digest === cache.digest ? [] : candidates, cache:{digest} }
  }
}

export function officialSources({fetcher = fetch, newsId, newsSecret, newsProvider = 'legacy', sampleArchived = false} = {}) {
  if (Boolean(newsId) !== Boolean(newsSecret)) throw new Error('네이버 뉴스 API 설정 두 항목이 모두 필요합니다.')
  if (newsId && !['legacy','hub'].includes(newsProvider)) throw new Error('네이버 뉴스 API 공급자는 legacy 또는 hub입니다.')
  return [
    {id:'guroMedia',label:'구로구청 언론보도', collect:cityBoard(fetcher,'666','1794','언론보도','구로구청 언론보도')},
    {id:'guroCity',label:'구로구청 보도자료', collect:cityBoard(fetcher,'665','1793','구로구청','구로구청 보도자료')},
    {id:'councilQuestions',label:'구로구의회 구정질문',collect:councilBoard(fetcher,'question')},
    {id:'councilSpeeches',label:'구로구의회 자유발언',collect:councilBoard(fetcher,'speech')},
    {id:'councilMinutes',label:'구로구의회 확정 회의록',collect:councilMinutes(fetcher,sampleArchived)},
    {id:'councilAgenda',label:'구로구의회 의사일정',collect:councilSchedule(fetcher,false)},
    {id:'councilSessions',label:'구로구의회 연간 회기',collect:councilSchedule(fetcher,true)},
    {id:'policy',label:'행정안전부 보도자료',collect:policies(fetcher)},
    {id:'localEnterprisePolicy',label:'행정안전부 지방공기업제도·운영',collect:localEnterprisePolicy(fetcher)},
    {id:'ercNotices',label:'지방공기업평가원 공지사항',collect:ercBoard(fetcher,false)},
    {id:'ercAssessments',label:'지방공기업평가원 경영평가 결과',collect:ercBoard(fetcher,true)},
    ...(newsId ? [{id:'naverNews',label:'네이버 뉴스 검색',collect:naverNews(fetcher,newsId,newsSecret,newsProvider)}] : []),
  ]
}

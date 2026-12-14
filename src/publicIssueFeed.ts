export const feedLimit = 160
export const feedByteLimit = 256 * 1024
const titleContact = /[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b(?:01[016789]|02|0[3-6]\d)[- .]\d{3,4}[- .]\d{4}\b|\b\d{6}[- ]?[1-4]\d{6}\b/i
const lists = {
  guroMedia:['구로구청 언론보도','언론보도'],
  guroCity:['구로구청 보도자료','구로구청'],
  councilQuestions:['구로구의회 구정질문','구로구의회'],
  councilSpeeches:['구로구의회 자유발언','구로구의회'],
  councilMinutes:['구로구의회 확정 회의록','구로구의회'],
  councilAgenda:['구로구의회 의사일정','구로구의회'],
  councilSessions:['구로구의회 연간 회기','구로구의회'],
  policy:['행정안전부 보도자료','정책동향'],
  localEnterprisePolicy:['행정안전부 지방공기업제도·운영','정책동향'],
  ercNotices:['지방공기업평가원 공지사항','정책동향'],
  ercAssessments:['지방공기업평가원 경영평가 결과','정책동향'],
} as const
type SourceId = keyof typeof lists
type Category = typeof lists[SourceId][1]
type Department = 'all'|'planning'|'support'|'safety'|'parking'|'guro-sports'|'sindorim'|'cheonwang'|'social'
type State = 'success'|'partial'|'failed'
export type FeedItem = { id:string; aliases:string[]; sourceId:SourceId; title:string; url:string; date:string;
  department:Department; priority:number; direct:boolean; firstSeenAt:string; dateKind?:'meeting'|'schedule'; postedDate?:string; endDate?:string }
export type FeedSource = {id:SourceId; state:State; parsed:number; eligible:number; added:number; duplicate:number; failedDetails:number; withheld?:number}
export type PublicIssueFeed = {schemaVersion:1; lastAttemptAt:string; lastFinishedAt:string; lastSuccessAt:string|null;
  state:State; sources:FeedSource[]; items:FeedItem[]}

export function sourceLabel(id:SourceId){return lists[id][0]}
export function sourceCategory(id:SourceId):Category{return lists[id][1]}
export function isPublicFeedOverdue(lastAttemptAt:string,now=Date.now()) {
  const deadline=now-2*60*60*1000
  const scheduled=[4,22].map(hour=>{
    const time=new Date(deadline)
    time.setUTCHours(hour,0,0,0)
    if(time.getTime()>deadline)time.setUTCDate(time.getUTCDate()-1)
    return time.getTime()
  })
  return Date.parse(lastAttemptAt)<Math.max(...scheduled)
}
const officialPaths = new Map<string, RegExp>([
  ['guro.go.kr', /^\/www\/selectBbsNttView\.do$/i],
  ['guroc.go.kr', /^\/(meeting\/confer\/(qnaview|freetalkview|popup)|kr\/(yearSessionCnts|scheduleBBSview))\.do$/i],
  ['mois.go.kr', /^\/frt\/bbs\/(type\d{3}\/)?commonSelectBoardArticle\.do$/i],
  ['erc.re.kr', /^\/usr\/com\/prm\/BBSDetail\.do$/i],
])
const publicParams = /^(bbsNo|nttNo|key|ntimedtl|num|qtag|typestr|ntime|scode|sname|contype|subtype|istemp|uid|bbsId|nttId|menuNo|upperMenuId|category|op|siteTp)$/i
export function feedPublicUrl(value: unknown) {
  if(typeof value!=='string'||value.length>2048)return null
  try {
    const url=new URL(value)
    const path=officialPaths.get(url.hostname.replace(/^www\./,''))
    if(url.protocol!=='https:'||url.username||url.password||url.port||!path?.test(url.pathname))return null
    url.hash=''
    for(const key of [...url.searchParams.keys()]){
      if(!publicParams.test(key)||url.searchParams.getAll(key).some(val=>!/^[\p{L}\p{N}_ .-]{0,64}$/u.test(val)))url.searchParams.delete(key)
    }
    url.searchParams.sort()
    return url.href.length<=700?url.href:null
  }catch{return null}
}

const obj=(v:unknown):v is Record<string,unknown>=>typeof v==='object'&&v!==null&&!Array.isArray(v)
const only=(row:Record<string,unknown>, keys:string)=>Object.keys(row).every(key=>keys.split(' ').includes(key))
const count=(v:unknown)=>Number.isSafeInteger(v)&&Number(v)>=0&&Number(v)<=10000
const isState=(v:unknown)=>v==='success'||v==='partial'||v==='failed'
const source=(id:unknown):id is SourceId=>typeof id==='string'&&Object.hasOwn(lists,id)
const hash=(id:unknown)=>typeof id==='string'&&/^[a-f0-9]{64}$/.test(id)
const instant=(value:unknown)=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
  &&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value
const date=(value:unknown)=>typeof value==='string'&&instant(value+'T00:00:00.000Z')
const departments=['all','planning','support','safety','parking','guro-sports','sindorim','cheonwang','social']
export const isPublicIssueTitle=(text:unknown):text is string=>typeof text==='string'&&text.trim().length>0&&text.length<=160&&!titleContact.test(text)

function isIssue(row:unknown):row is FeedItem {
  return obj(row)&&only(row,'id aliases sourceId title url date department priority direct firstSeenAt dateKind postedDate endDate')
    &&hash(row.id)&&Array.isArray(row.aliases)&&row.aliases.length>=1&&row.aliases.length<=2&&row.aliases.every(hash)&&row.aliases.includes(row.id)
    &&source(row.sourceId)&&isPublicIssueTitle(row.title)&&Boolean(feedPublicUrl(row.url))&&feedPublicUrl(row.url)===row.url
    &&date(row.date)&&typeof row.department==='string'&&departments.includes(row.department)
    &&count(row.priority)&&Number(row.priority)<=3&&typeof row.direct==='boolean'&&instant(row.firstSeenAt)
    &&(row.dateKind===undefined||row.dateKind==='meeting'||row.dateKind==='schedule')
    &&(row.postedDate===undefined||date(row.postedDate))&&(row.endDate===undefined||date(row.endDate))
}
function isSource(row:unknown):row is FeedSource {
  return obj(row)&&only(row,'id state parsed eligible added duplicate failedDetails withheld')&&source(row.id)&&isState(row.state)
    &&[row.parsed,row.eligible,row.added,row.duplicate,row.failedDetails,row.withheld??0].every(count)
}
export function parsePublicIssueFeed(text:string):PublicIssueFeed {
  if(new TextEncoder().encode(text).byteLength>feedByteLimit)throw new Error('Public feed size exceeded')
  const value:unknown=JSON.parse(text)
  if(!obj(value)||!only(value,'schemaVersion lastAttemptAt lastFinishedAt lastSuccessAt state sources items')||value.schemaVersion!==1||!isState(value.state)
    ||!instant(value.lastAttemptAt)||!instant(value.lastFinishedAt)||!(value.lastSuccessAt===null||instant(value.lastSuccessAt))
    ||!Array.isArray(value.sources)||value.sources.length>Object.keys(lists).length||!value.sources.every(isSource)
    ||!Array.isArray(value.items)||value.items.length>feedLimit||!value.items.every(isIssue)
    ||new Set(value.sources.map(row=>row.id)).size!==value.sources.length
    ||new Set(value.items.map(row=>row.id)).size!==value.items.length)throw new Error('Invalid public feed')
  return value as PublicIssueFeed
}

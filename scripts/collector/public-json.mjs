import { readFile, rename, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { hashKey, itemKeys, normalizeItem } from './items.mjs'
import { officialSources } from './sources.mjs'
import { feedLimit, feedPublicUrl, isPublicIssueTitle, parsePublicIssueFeed } from '../../src/publicIssueFeed.ts'

const dateInSeoul=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Seoul',year:'numeric',month:'2-digit',day:'2-digit'})

export const publicationKey=(sourceId,item)=>hashKey(JSON.stringify([sourceId,item.url,item.date,item.title]))

export async function collectPublicFeed(previous,sources,approved,clock=Date.now){
  const now=clock()
  const lastAttemptAt=new Date(now).toISOString()
  const results=await Promise.allSettled(sources.map(source=>source.collect({})))
  const known=new Set()
  const addedIds=new Set()
  const previousItems=(previous?.items??[]).filter(item=>approved.has(publicationKey(item.sourceId,item)))
  const cutoff=dateInSeoul.format(new Date(now-29*86400000))
  const allSuccess=results.every(result=>result.status==='fulfilled'&&!result.value.failedDetails)
  const items=allSuccess?previousItems.filter(item=>(item.endDate??item.date)>=cutoff):[...previousItems]
  for(const row of items)for(const key of row.aliases)known.add(key)
  const summaries=[]

  for(const [index,source] of sources.entries()){
    const result=results[index]
    const summary={id:source.id,state:'failed',parsed:0,eligible:0,added:0,duplicate:0,failedDetails:0,withheld:0}
    summaries.push(summary)
    if(result.status==='rejected')continue
    const {candidates,parsed=candidates.length,failedDetails=0}=result.value
    summary.parsed=parsed
    summary.failedDetails=failedDetails
    summary.state=failedDetails?(parsed?'partial':'failed'):'success'
    for(const candidate of candidates){
      const original=feedPublicUrl(candidate.publicSourceUrl??candidate.url)
      const item=original&&normalizeItem({...candidate,url:original},now)
      if(!item||!isPublicIssueTitle(item.title))continue
      summary.eligible++
      if(!approved.has(publicationKey(source.id,item))){
        summary.withheld++
        continue
      }
      const keys=itemKeys(item)
      if(keys.some(key=>known.has(key))){
        summary.duplicate++
        continue
      }
      for(const key of keys)known.add(key)
      addedIds.add(keys[0])
      const dateKind=item.dateKind==='meeting'||item.dateKind==='schedule'?item.dateKind:undefined
      items.push({id:keys[0],aliases:keys,sourceId:source.id,title:item.title,url:original,date:item.date,
        priority:item.priority,direct:item.direct,department:item.department,firstSeenAt:lastAttemptAt,
        ...(dateKind?{dateKind}:{}),...(item.postedDate?{postedDate:item.postedDate}:{}),...(item.endDate?{endDate:item.endDate}:{})})
    }
  }

  const anySuccess=summaries.some(row=>row.state!=='failed')
  const state=anySuccess?(allSuccess?'success':'partial'):'failed'
  const newest=(a,b)=>b.date.localeCompare(a.date)||b.priority-a.priority||a.id.localeCompare(b.id)
  const published=!anySuccess?previousItems:allSuccess?items.sort(newest).slice(0,feedLimit):
    [...previousItems,...items.filter(row=>addedIds.has(row.id)).sort(newest).slice(0,feedLimit-previousItems.length)]
  for(const item of published){
    if(addedIds.has(item.id))summaries.find(row=>row.id===item.sourceId).added++
  }
  const lastFinishedAt=new Date(clock()).toISOString()
  return {schemaVersion:1,lastAttemptAt,lastFinishedAt,lastSuccessAt:anySuccess?lastFinishedAt:previous?.lastSuccessAt??null,state,sources:summaries,items:published}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const path=process.argv[2]
  const approvalsPath=process.argv[3]
  if(!path||!approvalsPath)throw new Error('Usage: node --experimental-strip-types scripts/collector/public-json.mjs FEED_FILE APPROVALS_FILE')
  const checks=JSON.parse(await readFile(approvalsPath,'utf8'))
  if(!Array.isArray(checks)||!checks.every(key=>typeof key==='string'&&/^[a-f0-9]{64}$/.test(key)))throw new Error('Invalid publication approvals')
  const existing=await readFile(path,'utf8').catch(error=>{
    if(error.code==='ENOENT')return null
    throw error
  })
  const feed=await collectPublicFeed(existing===null?null:parsePublicIssueFeed(existing),officialSources(),new Set(checks))
  const next=JSON.stringify(feed)+'\n'
  parsePublicIssueFeed(next)
  const temporary=path+'.next'
  await writeFile(temporary,next,{flag:'wx'})
  await rename(temporary,path)
  console.log(JSON.stringify({state:feed.state,items:feed.items.length,sources:feed.sources}))
}

// Only visible text from the exact native request surface, with immutable paged rows.
// Exclude source/replay, hidden reasoning, developer/system and old raw tool results.
export const MAX_HISTORY_JSON=2*1024*1024
export const MAX_HISTORY_ROWS=4096
export const PAGE_BYTES=32000
export const PAGE_ROWS=16
const PART_BYTES=12000
export const cleanText=s=>s.replace(/(?:sk-[A-Za-z0-9_-]{20,}|whsec_[A-Za-z0-9+/_=-]{20,}|Bearer\s+[A-Za-z0-9._~+\\/=-]{20,})/g,'[redacted]')
export function visibleText(m){return (m.content??[]).filter(b=>b?.type==='text'&&typeof b.text==='string').map(b=>cleanText(b.text)).join('\n')}
function splitText(text){
 const b=Buffer.from(text,'utf8'),out=[]
 for(let i=0;i<b.length;){
  let end=Math.min(b.length,i+PART_BYTES)
  if(end<b.length)while(end>i&&(b[end]&0xc0)===0x80)end--
  if(end===i)throw Error('Unsafe history boundary')
  out.push(b.subarray(i,end).toString('utf8'));i=end
 }
 return out
}
export function snapshotHistory(messages){
 const rows=[];let checkpoint=-1
 for(let i=0;i<messages.length;i++){
  const m=messages[i],summary=m.role==='user'&&m.source?.kind==='compact-checkpoint'
  if(m.role!=='assistant'&&!(m.role==='user'&&['user','compact-checkpoint'].includes(m.source?.kind)))continue
  const text=visibleText(m);if(!text)continue
  if(summary)checkpoint=i
  const parts=splitText(text)
  for(let j=0;j<parts.length;j++)rows.push({role:summary?'summary':m.role,text:parts[j],messageIndex:i,part:j+1,parts:parts.length})
 }
 const weights=rows.map(x=>Buffer.byteLength(JSON.stringify(x))+1)
 const chosen=[];let bytes=2
 for(let i=rows.length-1;i>=0;i--){
  if(chosen.length>=MAX_HISTORY_ROWS||bytes+weights[i]>MAX_HISTORY_JSON)break
  chosen.push(i);bytes+=weights[i]
 }
 chosen.reverse();const set=new Set(chosen)
 // Preserve latest visible compaction summary separately if it does not fit in the tail;
 // prefer all its parts when feasible, never silently truncate a row.
 if(checkpoint>=0){
  const missing=[]
  for(let i=0;i<rows.length;i++)if(rows[i].messageIndex===checkpoint&&!set.has(i))missing.push(i)
  const need=missing.reduce((a,i)=>a+weights[i],0)
  if(missing.length&&need<=MAX_HISTORY_JSON/2&&missing.length<=MAX_HISTORY_ROWS/2){
   while(chosen.length&&(bytes+need>MAX_HISTORY_JSON||chosen.length+missing.length>MAX_HISTORY_ROWS)){
    const old=chosen.shift();set.delete(old);bytes-=weights[old]
   }
   for(const i of missing)if(!set.has(i)&&bytes+weights[i]<=MAX_HISTORY_JSON&&chosen.length<MAX_HISTORY_ROWS){chosen.push(i);bytes+=weights[i];set.add(i)}
   chosen.sort((a,b)=>a-b)
  }
 }
 const history=chosen.map(i=>rows[i]),summaryOffsets=[]
 for(let i=0;i<history.length;i++)if(history[i].role==='summary'&&(i===0||history[i-1].messageIndex!==history[i].messageIndex))summaryOffsets.push(i)
 return {history,historyTruncated:history.length!==rows.length,historyMessageCount:new Set(history.map(r=>r.messageIndex)).size,historyVisibleRowCount:rows.length,historySummaryOffsets:summaryOffsets.slice(-8),historyRecentOffset:Math.max(0,history.length-16)}
}
export function chunkHistory(rows){
 if(!Array.isArray(rows)||rows.length>MAX_HISTORY_ROWS||Buffer.byteLength(JSON.stringify(rows))>MAX_HISTORY_JSON)throw Error('Oversized visible history')
 const pages=[];let page=[],start=0,bytes=2
 for(const row of rows){
  const n=Buffer.byteLength(JSON.stringify(row))+1
  if(n>PAGE_BYTES)throw Error('History row exceeds safe page size')
  if(page.length&&(page.length>=PAGE_ROWS||bytes+n>PAGE_BYTES)){pages.push({start,entries:page});start+=page.length;page=[];bytes=2}
  page.push(row);bytes+=n
 }
 if(page.length)pages.push({start,entries:page})
 return pages
}

// Restore the original visible transcript for Dot after our local checkpoint.
// Use append-origin messages only; never replay tool outputs, developer/system,
// private metadata, or hidden reasoning. Preserve all existing page/size limits.
export async function snapshotDirectHistory(session,messages){
 const local=messages.filter(m=>m.role==='user'&&m.source?.kind==='compact-checkpoint'&&visibleText(m).startsWith('[Dot Chat local archive checkpoint v1]'))
 if(local.length===0||typeof session?.readEvents!=='function')return snapshotHistory(messages)
 const end=session.seq
 if(!Number.isSafeInteger(end)||end<0)return snapshotHistory(messages)
 const history=[],ids=new Set()
 let bytes=0,begin=end,more=false
 // Scan append-origin messages backwards in bounded chunks. Stop at the
 // existing transport cap; snapshotHistory splits a single oversized message.
 scan: while(begin>0){
  const from=Math.max(0,begin-256)
  const events=await session.readEvents(from,begin)
  for(let i=events.length-1;i>=0;i--){
   const e=events[i]
   if(e.surfaceOp!=='append')continue
   const m=e.type==='user/message'?e.data:e.type==='assistant/message'?e.data.message:null
   if(!m||!(m.role==='assistant'||m.role==='user'&&m.source?.kind==='user'))continue
   const text=visibleText(m)
   if(!text)continue
   history.push({...m,content:[{type:'text',text}]});if(m.id)ids.add(m.id)
   bytes+=Buffer.byteLength(text)
   if(bytes>MAX_HISTORY_JSON||history.length>MAX_HISTORY_ROWS){more=true;break scan}
  }
  begin=from
 }
 history.reverse()
 // Some live native messages need not yet have an append-origin archive entry.
 const supplement=messages.filter(m=>m.role!=='system'&&m.role!=='developer'&&m.role!=='tool'&&m.source?.kind!=='compact-checkpoint'&&!ids.has(m.id))
 const result=snapshotHistory([local.at(-1),...history,...supplement])
 if(more||begin>0)result.historyTruncated=true
 return result
}

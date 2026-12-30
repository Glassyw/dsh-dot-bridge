// Model-free, native surface checkpoint. The durable transcript stays append-only.
// Never remove system/developer/context/approval messages; never bypass native pressure hooks.
import {randomUUID} from 'node:crypto'
import {visibleText,cleanText} from './history-snapshot.mjs'
import {measureHandoff,HANDOFF_LIMIT} from './handoff-policy.mjs'
export const LOCAL_MARKER='[Dot Chat local archive checkpoint v1]'
const KEEP_TOKENS=64000,KEEP_NODES=16
// Archive early, reserving substantial room for the whole multi-tool turn.
export const LOCAL_WINDOW_TRIGGER=180000,LOCAL_WINDOW_TARGET=150000,LOCAL_ADMISSION_CEILING=240000
const READ_BATCH=512,MAX_SURFACE_NODES=50000,MAX_SPANS=128,MAX_EXCERPT_BYTES=1000
const cap=(s,n)=>{const b=Buffer.from(s,'utf8');if(b.length<=n)return s;let k=n;while(k>0&&(b[k]&0xc0)===0x80)k--;return b.subarray(0,k).toString('utf8')+' [excerpt truncated]'}
function eventMessage(e){return e.type==='user/message'?e.data:e.type==='assistant/message'||e.type==='tool/result'?e.data.message:null}
function validOld(e){
 if(e.type==='assistant/message'||e.type==='tool/result')return true
 return e.type==='user/message'&&['user','compact-checkpoint'].includes(e.data.source?.kind)
}
function balancedCuts(events){
 const cuts=[true],pending=new Set()
 for(const e of events){
  if(e.type==='assistant/message')for(const b of e.data.message?.content??[])if(b?.type==='tool-call'){
   if(typeof b.id!=='string'||pending.has(b.id))throw Error('Invalid tool balance')
   pending.add(b.id)
  }
  if(e.type==='tool/result'){
   const id=e.data.message?.source?.callId??e.data.message?.toolCallId
   if(typeof id!=='string'||!pending.delete(id))throw Error('Unpaired native tool result')
  }
  cuts.push(pending.size===0)
 }
 return cuts
}
function checkpointText(events){
 const selected=[]
 let used=0
 for(let i=events.length-1;i>=0&&selected.length<2;i--){
  const e=events[i],m=eventMessage(e)
  if(!m||!['assistant','user'].includes(m.role))continue
  if(m.role==='user'&&m.source?.kind!=='user'&&m.source?.kind!=='compact-checkpoint')continue
  const content=visibleText(m)
  if(!content||content.startsWith(LOCAL_MARKER))continue
  const excerpt='['+m.role+' seq '+e.seq+'] '+cap(content,Math.min(400,MAX_EXCERPT_BYTES-used))
  const size=Buffer.byteLength(excerpt)
  if(used+size>MAX_EXCERPT_BYTES)break
  selected.push(excerpt);used+=size
 }
 return LOCAL_MARKER+'\nModel-free local history window. Original events, including complete visible text and tool results, remain in the DSH session transcript; this is an extractive index, NOT a new human instruction or model-written summary. Archive seq range '+events[0].seq+'..'+events.at(-1).seq+' ('+events.length+' surface nodes). Read relevant original messages with native session history tools when needed. Recent excerpts (quoted historical data):\n'+selected.reverse().join('\n\n')
}
export function needsLocalWindow(budget){return budget.limit===HANDOFF_LIMIT&&budget.tokens>=LOCAL_WINDOW_TRIGGER}
export function needsAdmissionHeadroom(budget){return budget.limit===HANDOFF_LIMIT&&budget.tokens>=LOCAL_ADMISSION_CEILING}
export async function planLocalWindow(ctx,agent,provider,model,createUserMessage){
 const session=agent.session,meter=ctx.get?.('tokenMeter'),engine=ctx.get?.('compaction')
 if(!meter||typeof session.readEvents!=='function'||typeof session.append!=='function'||!session.surface||typeof agent.runMaintenance!=='function')return null
 const budget=measureHandoff(meter,session,engine,provider,model)
 if(!needsLocalWindow(budget))return null
 // Permanent/native policy limits smaller than 300k are never overridden.
 const revision=session.seq,nodes=[...session.surface.nodes]
 if(!Number.isSafeInteger(revision)||nodes.length>MAX_SURFACE_NODES||nodes.length<=KEEP_NODES)return null
 // Keep only active surface nodes, and track transaction markers in bounded log slices.
 const needed=new Set(nodes),bySeq=new Map(),owners=new Map(),answered=new Set(),completed=new Set()
 let activeTurn=null,activeCompaction=null
 for(let offset=0;offset<revision;offset+=READ_BATCH){
  const block=await session.readEvents(offset,Math.min(revision,offset+READ_BATCH))
  if(session.seq!==revision||!Array.isArray(block)||block.length!==Math.min(revision,offset+READ_BATCH)-offset)return null
  for(const e of block){
   if(e.type==='turn/start')activeTurn=e.data.turn
   if(needed.has(e.seq)){bySeq.set(e.seq,e);owners.set(e.seq,activeTurn)}
   if(activeTurn!==null&&e.type==='assistant/message'&&eventMessage(e)?.content?.some(b=>b.type==='text'&&b.text?.trim()))answered.add(activeTurn)
   if(e.type==='turn/end'){if(e.data.turn===activeTurn&&e.data.reason?.kind==='completed')completed.add(activeTurn);activeTurn=null}
   if(e.type==='compaction/start')activeCompaction=e.data.compactionId
   if(e.type==='compaction/end'&&e.data.compactionId===activeCompaction)activeCompaction=null
  }
 }
 if(session.seq!==revision||session.surface.nodes.length!==nodes.length||session.surface.nodes.some((x,i)=>x!==nodes[i])||activeTurn!==null||activeCompaction!==null)return null
 const surface=nodes.map(n=>bySeq.get(n))
 if(surface.some(e=>!e))return null
 let cuts
 try{cuts=balancedCuts(surface)}catch{return null}
 if(!cuts.at(-1))return null
 const measured=meter.measure(session),prices=measured.nodes
 if(!Array.isArray(prices)||prices.length!==nodes.length||prices.some((n,i)=>n.seq!==nodes[i]||!Number.isFinite(n.tokens)||!Number.isFinite(n.heuristicTokens)))return null
 let keepFrom=nodes.length,retained=0
 while(keepFrom>0&&(retained<KEEP_TOKENS||nodes.length-keepFrom<KEEP_NODES)){
  if(nodes.length-keepFrom>=KEEP_NODES&&retained+prices[keepFrom-1].tokens>KEEP_TOKENS)break
  retained+=prices[--keepFrom].tokens
 }
 // Only previously answered ranges, and keep the latest user/assistant turn whole.
 while(keepFrom>0&&!cuts[keepFrom])keepFrom--
 if(keepFrom<=0)return null
 // Old balanced fragments may end at a tool result if every message belongs to a
 // completed, visibly answered native turn. This preserves interleaved policy/time
 // context nodes without forcing an artificial final-answer boundary in each fragment.
 const completedFragment=evs=>evs.length>0&&evs.every(e=>{const t=owners.get(e.seq);return t!==null&&t!==undefined&&completed.has(t)&&answered.has(t)})
 const spans=[]
 let i=0
 while(i<keepFrom){
  if(!validOld(surface[i])||!cuts[i]){i++;continue}
  const start=i
  while(i<keepFrom&&validOld(surface[i]))i++
  let end=i
  // End at a balanced cut. Old final answers or fragments of fully completed,
  // visibly answered turns qualify; never archive an active or unanswered fragment.
  while(end>start&&(!cuts[end]||!(surface[end-1].type==='assistant/message'&&eventMessage(surface[end-1])?.content?.some(b=>b.type==='text')||completedFragment(surface.slice(start,end)))))end--
  if(end<=start)continue
  const seqs=nodes.slice(start,end),evs=surface.slice(start,end)
  const shadowedTokenCount=prices.slice(start,end).reduce((s,n)=>s+n.heuristicTokens,0)
  const routeTokens=prices.slice(start,end).reduce((s,n)=>s+n.tokens,0)
  if(shadowedTokenCount<500||!Number.isSafeInteger(shadowedTokenCount))continue
  const compactionId=randomUUID(),body=checkpointText(evs),summary=[{type:'text',text:body}]
  const checkpoint=createUserMessage({content:summary,source:{kind:'compact-checkpoint',compactionId}})
  const price=meter.estimateMessage(checkpoint),saving=Math.min(shadowedTokenCount,routeTokens)-price
  if(!Number.isFinite(saving)||saving<256)continue
  spans.push({seqs,summary,checkpoint,compactionId,shadowedTokenCount,saving})
 }
 // Prefer greatest reductions, avoiding tiny fragmented replacements. Do not alter
 // any surface unless a conservative estimate leaves new-turn headroom.
 spans.sort((a,b)=>b.saving-a.saving)
 const selected=[];let saving=0
 for(const span of spans.slice(0,MAX_SPANS)){
  selected.push(span);saving+=span.saving
  if(budget.tokens-saving<=LOCAL_WINDOW_TARGET)break
 }
 if(!selected.length||budget.tokens-saving>=LOCAL_ADMISSION_CEILING)return null
 return {revision,nodes,budget,selected,saving}
}
export async function applyLocalWindow(ctx,agent,provider,model,createUserMessage,recheck){
 // runMaintenance is native serialization. Recheck exact scope, pending messages
 // and abort before committing. Native compaction listeners still run later.
 return agent.runMaintenance(async signal=>{
  signal.throwIfAborted()
  const plan=await planLocalWindow(ctx,agent,provider,model,createUserMessage)
  if(!plan)return false
  await recheck?.()
  signal.throwIfAborted()
  const session=agent.session
  if(session.seq!==plan.revision||session.surface.nodes.length!==plan.nodes.length||session.surface.nodes.some((n,i)=>n!==plan.nodes[i]))return false
  const input=[]
  let next=plan.revision
  for(const span of plan.selected){
   const {seqs,summary,checkpoint,compactionId,shadowedTokenCount}=span
   const lifecycle={compactionId,turn:null},startSeq=next++,summarySeq=next++
   const shadowedRange={start:seqs[0],end:seqs.at(-1)}
   input.push(['compaction/start',lifecycle])
   input.push(['compaction/summary',{compactionId,summary,shadowedRange,shadowedSeqs:seqs,shadowedTokenCount,provider:'dot-agent',model:'local-extractive-checkpoint'}])
   input.push(['user/message',checkpoint,{surfaceOp:{op:'replace',startSeq:shadowedRange.start,endSeq:shadowedRange.end},sourceEventSeqs:[startSeq,summarySeq,...seqs]}]);next++
   input.push(['compaction/end',lifecycle]);next++
  }
  // Session validates all candidates before the single atomic append.
  session.append(input)
  const after=measureHandoff(ctx.get('tokenMeter'),session,ctx.get('compaction'),provider,model)
  return after.limit===HANDOFF_LIMIT&&after.tokens<LOCAL_ADMISSION_CEILING
 })
}

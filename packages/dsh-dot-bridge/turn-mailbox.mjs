// Claim-bound transport between a DSH host turn and the existing Dot MCP service.
// No provider API, no credentials, no execution of tool definitions in this process.
import * as fs from 'node:fs/promises'
import path from 'node:path'
import {randomUUID,createHash} from 'node:crypto'
import {setTimeout as sleep} from 'node:timers/promises'
import {canonicalWorkspace} from './project-queue.mjs'
import {DirectChatMailbox} from './direct-chat.mjs'
import {chunkHistory,MAX_HISTORY_ROWS,MAX_HISTORY_JSON,PAGE_BYTES,PAGE_ROWS} from './history-snapshot.mjs'

export const TURN_KIND='agent-turn-v1'
export const MAX_STEPS=64
const MAX_RECORD=1024*1024
const str=(s,n)=>typeof s==='string'&&Buffer.byteLength(s,'utf8')<=n
const plain=x=>x!==null&&typeof x==='object'&&!Array.isArray(x)
const blocked=name=>/^(?:dot_|subagent_dot$|subagent(?:_|$)|agent_team|team(?:_|$))/.test(name)
export const isTurnTool=name=>typeof name==='string'&&name.length>0&&!blocked(name)
const num=(x,min,max)=>Number.isInteger(x)&&x>=min&&x<=max
const stepFile=i=>'turn-step-'+String(i).padStart(2,'0')+'.json'
const actionFile=i=>'turn-action-'+String(i).padStart(2,'0')+'.json'
const hashRows=rows=>createHash('sha256').update(JSON.stringify(rows)).digest('hex')
const historyFile=sha=>'turn-history-page-'+sha+'.json'
const SHA=/^[0-9a-f]{64}$/
async function writeHistory(s,rows){
  const index=[]
  for(const {start,entries} of chunkHistory(rows)){
    const sha=hashRows(entries),name=historyFile(sha)
    const prior=await read(s,name,true)
    if(prior){
      if(!Array.isArray(prior.entries)||hashRows(prior.entries)!==sha||prior.sha!==sha)throw Error('Stored history page mismatch')
    }else{
      try{await write(s,name,{sha,entries})}
      catch(e){
        if(e.code!=='EEXIST')throw e
        const race=await read(s,name);if(race.sha!==sha||hashRows(race.entries)!==sha)throw Error('History page race mismatch')
      }
    }
    index.push({start,count:entries.length,sha})
  }
  return {index,count:rows.length,bytes:Buffer.byteLength(JSON.stringify(rows))}
}
function historyIndex(step){
  const h=step.historyRef
  if(!h||!Array.isArray(h.index)||!num(h.count,0,MAX_HISTORY_ROWS)||!num(h.bytes,2,MAX_HISTORY_JSON))throw Error('Invalid history index')
  let start=0
  for(const item of h.index){
    if(!item||item.start!==start||!num(item.count,1,PAGE_ROWS)||!SHA.test(item.sha))throw Error('Invalid history page reference')
    start+=item.count
  }
  if(start!==h.count)throw Error('History index count mismatch')
  return h
}

async function read(s,name,optional=false){
  const file=path.join(s.folder,name)
  try{
    const stat=await fs.lstat(file)
    if(!stat.isFile()||stat.isSymbolicLink()||stat.size>MAX_RECORD||await fs.realpath(file)!==file)throw Error('Invalid turn record')
    const raw=await fs.readFile(file,'utf8')
    if(Buffer.byteLength(raw)>MAX_RECORD)throw Error('Oversized turn record')
    const v=JSON.parse(raw)
    if(v.id!==s.request.id||v.digest!==s.digest||v.version!==1)throw Error('Turn record identity mismatch')
    return v
  }catch(e){if(optional&&e.code==='ENOENT')return undefined;throw e}
}
async function write(s,name,value){
  const raw=JSON.stringify({version:1,id:s.request.id,digest:s.digest,...value})
  if(Buffer.byteLength(raw)>MAX_RECORD)throw Error('Turn record too large')
  const tmp=path.join(s.folder,'.turn-'+randomUUID())
  await fs.writeFile(tmp,raw,{flag:'wx',mode:0o600})
  try{await fs.link(tmp,path.join(s.folder,name))}finally{await fs.unlink(tmp)}
}
function turn(s){
  if(s.policy.taskKind!==TURN_KIND||s.policy.authorization!=='standing-local-v1')throw Error('Not an authorized Dot Chat turn')
  return s
}
async function check(queue,id,worker){
  const s=turn(await queue.inspect(id))
  if(s.state!=='claimed'||s.claim.worker!==worker||await canonicalWorkspace(s.policy.workspace)!==s.policy.workspace)throw Error('No active scoped turn claim')
  if(s.policy.directChat){const b=await new DirectChatMailbox(queue).binding(s.policy.directChat.bindingId);if(b.sessionId!==s.request.sessionId||b.workspace!==s.policy.workspace||b.mode!==s.policy.mode)throw Error('Direct binding changed')}
  return s
}
async function latest(s){
  const nums=(await fs.readdir(s.folder)).map(n=>/^turn-step-(\d{2})\.json$/.exec(n)).filter(Boolean).map(m=>Number(m[1])).filter(i=>num(i,1,MAX_STEPS))
  if(nums.length)return read(s,stepFile(Math.max(...nums)))
  throw Error('Turn is not initialized')
}
async function current(queue,id,worker){
  const s=await check(queue,id,worker),step=await latest(s)
  if(step.expiresAt<Date.now())throw Error('Turn lease expired')
  return {s,step}
}
export class TurnMailbox {
  constructor(queue){this.queue=queue}
  async hostStep(id,scope,step,view){
    const s=turn(await this.queue.inspect(id,scope))
    if(!['draft','approved','claimed'].includes(s.state)||!num(step,1,MAX_STEPS))throw Error('Inactive turn step')
    if(step>1&&!(await read(s,actionFile(step-1),true)))throw Error('Missing previous action')
    const {history,...other}=view
    // Content-addressed pages are private to this immutable job/digest. Later native
    // steps re-use identical pages, avoiding a copy of the long history per step.
    const historyRef=await writeHistory(s,history)
    await write(s,stepFile(step),{step,...other,historyRef})
  }
  async hostAction(id,scope,step){
    const s=turn(await this.queue.inspect(id,scope))
    if(s.state!=='claimed')return undefined
    const v=await read(s,actionFile(step),true)
    if(v&&v.worker!==s.claim.worker)throw Error('Action claim mismatch')
    return v
  }
  async readStep(id,worker,want,waitMs){
    if(!num(want,1,MAX_STEPS)||!num(waitMs,0,12000))throw Error('Invalid step request')
    const deadline=Date.now()+waitMs
    for(;;){
      const {s,step}=await current(this.queue,id,worker)
      if(step.step>=want){
        if(step.step!==want)throw Error('Stale requested step')
        const pending=!!(await read(s,actionFile(want),true))
        const {history,historyRef,tools,...other}=step
        // Never expose case paths or claim identity. Results are actual native text data.
        const {id:_id,digest:_digest,version:_version,...visible}=other
        const ref=historyRef?historyIndex(step):null
        return {state:'ready',...visible,pending,historyCount:ref?ref.count:history.length,historyBytes:ref?ref.bytes:Buffer.byteLength(JSON.stringify(history)),toolCount:tools.length}
      }
      if(Date.now()>=deadline)return {state:'waiting',step:step.step}
      await sleep(Math.min(250,Math.max(1,deadline-Date.now())))
    }
  }
  async page(id,worker,want,kind,offset){
    if(!num(want,1,MAX_STEPS)||!['history','tools'].includes(kind)||!num(offset,0,10000))throw Error('Invalid page')
    const {s,step}=await current(this.queue,id,worker)
    if(step.step!==want)throw Error('Stale requested step')
    if(kind==='history'&&step.historyRef){
      const h=historyIndex(step)
      if(offset>h.count)throw Error('Page cursor out of range')
      if(offset===h.count)return {step:want,kind,count:h.count,entries:[],next:null}
      const part=h.index.find(p=>p.start<=offset&&offset<p.start+p.count)
      if(!part)throw Error('Missing history page')
      const page=await read(s,historyFile(part.sha))
      if(page.sha!==part.sha||!Array.isArray(page.entries)||page.entries.length!==part.count||hashRows(page.entries)!==part.sha||Buffer.byteLength(JSON.stringify(page.entries))>PAGE_BYTES)throw Error('History page digest mismatch')
      const entries=page.entries.slice(offset-part.start)
      const next=offset+entries.length
      return {step:want,kind,count:h.count,entries,next:next<h.count?next:null}
    }
    const rows=step[kind]
    if(offset>rows.length)throw Error('Page cursor out of range')
    const entries=[];let bytes=0
    for(let i=offset;i<rows.length&&entries.length<16;i++){
      const n=Buffer.byteLength(JSON.stringify(rows[i]))
      if(n>32000)throw Error('Item exceeds safe page size')
      if(entries.length&&bytes+n>32000)break
      entries.push(rows[i]);bytes+=n
    }
    const next=offset+entries.length
    return {step:want,kind,count:rows.length,entries,next:next<rows.length?next:null}
  }
  async action(id,worker,want,calls,message){
    if(!num(want,1,MAX_STEPS-1)||!Array.isArray(calls)||calls.length<1||calls.length>4||!str(message,4000))throw Error('Invalid turn action')
    const {s,step}=await current(this.queue,id,worker)
    if(step.step!==want)throw Error('Stale turn action')
    const allowed=new Set(step.tools.map(t=>t.name))
    const normalized=calls.map(c=>{
      if(!plain(c)||Object.keys(c).sort().join(',')!=='arguments,name'||!isTurnTool(c.name)||!allowed.has(c.name)||!plain(c.arguments))throw Error('Tool not declared for this session step')
      const args=JSON.stringify(c.arguments)
      if(!str(args,16000))throw Error('Tool arguments too large')
      return {name:c.name,arguments:args}
    })
    const already=async()=>{
      const v=await read(s,actionFile(want),true)
      if(!v)return false
      if(v.worker!==worker||v.message!==message||JSON.stringify(v.calls.map(({name,arguments:a})=>({name,arguments:a})))!==JSON.stringify(normalized))throw Error('Different action already admitted')
      return true
    }
    if(!(await already())){
      try{await write(s,actionFile(want),{step:want,worker,message,calls:normalized.map(c=>({...c,id:randomUUID(),type:'tool-call'}))})}
      catch(e){if(e.code!=='EEXIST'||!(await already()))throw e}
    }
    await check(this.queue,id,worker)
    return {accepted:true,step:want,nextStep:want+1}
  }
  async assertCanFinish(id,worker){
    const {s,step}=await current(this.queue,id,worker)
    if(await read(s,actionFile(step.step),true))throw Error('Native tool action still pending; wait for the next step')
  }
}

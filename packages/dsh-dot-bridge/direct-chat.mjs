import * as fs from 'node:fs/promises'
import path from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
import {setTimeout as sleep} from 'node:timers/promises'
import {HANDOFF_LIMIT,measureHandoff} from './handoff-policy.mjs'
import {needsLocalWindow,needsAdmissionHeadroom,planLocalWindow,applyLocalWindow} from './local-history-window.mjs'
import {bindingDuration,bindingLease,bindingExpired} from './binding-duration.mjs'
import {canonicalWorkspace,sessionScope} from './project-queue.mjs'
export const DOT_DIRECT_ROUTE='dot-chat-turn'
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const isId=x=>typeof x==='string'&&UUID.test(x)
const validText=x=>typeof x==='string'&&x.trim().length>0&&x.length<=16000&&Buffer.byteLength(x)<=48000
const sha=x=>createHash('sha256').update(x).digest('hex')
const limit=96*1024
const LIVE_MS=30000, HEARTBEAT_MS=5000, HEARTBEAT_RETENTION_MS=90000
const LIVE_NAME=/^live-(\d{13})-([a-f0-9-]{36})\.json$/
const REVOKE_REASONS=new Set(['manual','plugin-disposed','binding-create-failed','heartbeat-create-failed','heartbeat-timeout','heartbeat-revoked','session-changed','expired','scope-changed','model-changed','session-unavailable','subagent-session','local-scope','full-access','additional-roots','sandbox-unavailable','sandbox-scope','configured-mode','unavailable'])
function revocationReason(value){return REVOKE_REASONS.has(value)?value:'unavailable'}
function liveNames(names){return names.map(name=>({name,match:LIVE_NAME.exec(name)})).filter(v=>v.match&&isId(v.match[2])).map(v=>({name:v.name,at:Number(v.match[1])})).sort((a,b)=>b.at-a.at||b.name.localeCompare(a.name))}
async function latestHeartbeat(dir,id){
  const now=Date.now(),names=liveNames(await fs.readdir(dir))
  // Concurrent reader/cleanup of an older generation must not invalidate a
  // live binding. The most recent readable, identity-bound immutable record wins.
  for(const item of names.slice(0,12)){
    if(item.at>now+1000||now-item.at>LIVE_MS)continue
    try{
      const v=await read(path.join(dir,item.name))
      if(v.version===1&&v.bindingId===id&&v.at===item.at)return v
    }catch{}
  }
  throw Error('Bound local host is no longer live')
}
const BLOCK_REASONS=new Set(['session-unavailable','subagent-session','local-scope','full-access','additional-roots','sandbox-unavailable','sandbox-scope','configured-mode','pending-inbox','context-limit','context-unavailable','busy','other-bound','not-bound','session-changed','unavailable'])
function blocked(reason,message,contextTokens,contextLimit){const e=new Error(message);e.bindingReason=reason;if(Number.isSafeInteger(contextTokens)&&contextTokens>=0)e.contextTokens=contextTokens;if(Number.isSafeInteger(contextLimit)&&contextLimit>=0)e.contextLimit=contextLimit;return e}
export function safeBindingFailure(e){
  const reason=BLOCK_REASONS.has(e?.bindingReason)?e.bindingReason:'unavailable'
  return {reason,...(reason==='context-limit'&&Number.isSafeInteger(e.contextTokens)?{contextTokens:e.contextTokens,contextLimit:e.contextLimit??HANDOFF_LIMIT}:{})}
}
export function directRef(v){
  if(!v||Object.keys(v).sort().join(',')!=='bindingId,requestId'||!isId(v.bindingId)||!isId(v.requestId))throw Error('Invalid direct-chat reference')
  return {bindingId:v.bindingId,requestId:v.requestId}
}
async function folder(p){
  await fs.mkdir(p,{recursive:true,mode:0o700})
  const st=await fs.lstat(p)
  if(!st.isDirectory()||st.isSymbolicLink()||await fs.realpath(p)!==p)throw Error('Invalid direct-chat folder')
  return p
}
async function read(p,optional=false){
  try{
    const st=await fs.lstat(p)
    if(!st.isFile()||st.isSymbolicLink()||st.size>limit||await fs.realpath(p)!==p)throw Error('Invalid direct-chat record')
    const raw=await fs.readFile(p,'utf8')
    if(Buffer.byteLength(raw)>limit)throw Error('Direct-chat record too large')
    return JSON.parse(raw)
  }catch(e){if(optional&&e.code==='ENOENT')return undefined;throw e}
}
async function create(p,v){
  const raw=JSON.stringify(v)
  if(Buffer.byteLength(raw)>limit)throw Error('Direct-chat record too large')
  const tmp=path.join(path.dirname(p),'.tmp-'+randomUUID())
  await fs.writeFile(tmp,raw,{flag:'wx',mode:0o600})
  try{await fs.link(tmp,p)}finally{await fs.unlink(tmp)}
}
export class DirectChatMailbox{
  constructor(queue){this.queue=queue;this.root=path.join(queue.root,'direct-chat')}
  async directory(id){
    if(!isId(id))throw Error('Invalid binding ID')
    const root=await folder(this.root),dir=path.join(root,id)
    const st=await fs.lstat(dir)
    if(!st.isDirectory()||st.isSymbolicLink()||await fs.realpath(dir)!==dir)throw Error('Invalid binding directory')
    return dir
  }
  async createBinding(scope,mode,duration='continuous'){
    if(!['read-only','workspace-write'].includes(mode))throw Error('Invalid binding mode')
    const leaseMs=bindingLease(duration)
    const root=await folder(this.root),bindingId=randomUUID(),dir=path.join(root,bindingId)
    await fs.mkdir(dir,{mode:0o700})
    const b={version:1,bindingId,sessionId:scope.sessionId,workspace:await canonicalWorkspace(scope.workspace),mode,expiresAt:leaseMs===null?null:Date.now()+leaseMs}
    await create(path.join(dir,'binding.json'),b)
    try{await this.heartbeat(b)}catch(e){await this.revoke(bindingId,'heartbeat-create-failed').catch(()=>{});throw e}
    return b
  }
  async binding(id){
    const dir=await this.directory(id),b=await read(path.join(dir,'binding.json'))
    if(b.version!==1||b.bindingId!==id||typeof b.sessionId!=='string'||!['read-only','workspace-write'].includes(b.mode)||!(b.expiresAt===null||Number.isFinite(b.expiresAt)))throw Error('Invalid binding')
    if(await read(path.join(dir,'revoked.json'),true)||bindingExpired(b))throw Error('Binding expired or revoked')
    await latestHeartbeat(dir,id)
    if(await read(path.join(dir,'revoked.json'),true))throw Error('Binding expired or revoked')
    if(await canonicalWorkspace(b.workspace)!==b.workspace)throw Error('Binding workspace moved')
    return {...b,dir}
  }
  async heartbeat(b){
    const dir=await this.directory(b.bindingId)
    if(bindingExpired(b)||await read(path.join(dir,'revoked.json'),true)){const e=Error('Binding expired or revoked');e.bindingRevoked=true;throw e}
    const at=Date.now(),name='live-'+String(at)+'-'+randomUUID()+'.json'
    // Never replace a live file. On Windows a concurrent read handle that
    // disallows FILE_SHARE_DELETE makes replacement fail with EPERM.
    await create(path.join(dir,name),{version:1,bindingId:b.bindingId,at})
    // Retain a 90-second overlap. Best-effort cleanup only of our exact old regular files.
    // A reader racing cleanup can always use a newer fresh generation.
    try{
      for(const old of liveNames(await fs.readdir(dir))){
        if(old.at>=at-HEARTBEAT_RETENTION_MS)continue
        const file=path.join(dir,old.name)
        if(path.dirname(file)!==dir)continue
        try{
          const st=await fs.lstat(file)
          if(!st.isFile()||st.isSymbolicLink()||await fs.realpath(file)!==file)continue
          const record=await read(file)
          if(record.bindingId===b.bindingId&&record.at===old.at&&record.version===1)await fs.unlink(file)
        }catch{}
      }
    }catch{}
    return at
  }
  async revoke(id,reason='manual'){
    const dir=await this.directory(id)
    try{await create(path.join(dir,'revoked.json'),{bindingId:id,at:Date.now(),reason:revocationReason(reason)})}catch(e){if(e.code!=='EEXIST')throw e}
  }
  async request(id,rid){
    if(!isId(rid))throw Error('Invalid direct request ID')
    const b=await this.binding(id),r=await read(path.join(b.dir,rid+'.request.json'))
    if(r.version!==1||r.bindingId!==id||r.requestId!==rid||!validText(r.text)||!Number.isFinite(r.createdAt)||r.digest!==sha(r.text))throw Error('Invalid direct request')
    return {b,r}
  }
  async submit(id,rid,text){
    if(!isId(rid)||!validText(text))throw Error('Invalid direct-chat request')
    const b=await this.binding(id),p=path.join(b.dir,rid+'.request.json')
    const r={version:1,bindingId:id,requestId:rid,text,digest:sha(text),createdAt:Date.now()}
    // Bounded journal per explicit binding; no unlimited dashboard or background requests.
    if((await fs.readdir(b.dir)).filter(x=>x.endsWith('.request.json')).length>=256&&!await read(p,true))throw Error('Binding request limit reached; bind again locally')
    try{await create(p,r)}catch(e){if(e.code!=='EEXIST')throw e;const existing=(await this.request(id,rid)).r;if(existing.digest!==r.digest||existing.text!==text)throw Error('Request ID reused with different input')}
    return this.status(id,rid,8000)
  }
  async status(id,rid,waitMs=0){
    if(!Number.isInteger(waitMs)||waitMs<0||waitMs>10000)throw Error('Invalid wait')
    const deadline=Date.now()+waitMs
    for(;;){
      const {b,r}=await this.request(id,rid)
      const v=await read(path.join(b.dir,rid+'.response.json'),true)
      if(v){
        if(v.version!==1||v.bindingId!==id||v.requestId!==rid||v.digest!==r.digest)throw Error('Direct response mismatch')
        if(v.state==='ready'){
          const s=await this.queue.inspect(v.job_id,{sessionId:b.sessionId,workspace:b.workspace})
          if(s.digest!==v.requestSha256||s.policy.directChat?.bindingId!==id||s.policy.directChat?.requestId!==rid||s.request.objective!==r.text||s.policy.mode!==b.mode||!s.approval)throw Error('Direct job mismatch')
          return {state:'ready',binding_id:id,request_id:rid,job_id:v.job_id,request_sha256:v.requestSha256,session_id:b.sessionId,mode:b.mode}
        }
        if(v.state==='rejected')return {state:'rejected',binding_id:id,request_id:rid,reason:v.reason,...(Number.isSafeInteger(v.contextTokens)&&Number.isSafeInteger(v.contextLimit)?{contextTokens:v.contextTokens,contextLimit:v.contextLimit}:{})}
        throw Error('Invalid direct response state')
      }
      if(Date.now()-r.createdAt>20000)return {state:'expired',binding_id:id,request_id:rid}
      if(Date.now()>=deadline)return {state:'pending',binding_id:id,request_id:rid}
      await sleep(150)
    }
  }
  async respond(b,r,data){
    const dir=await this.directory(b.bindingId)
    await create(path.join(dir,r.requestId+'.response.json'),{version:1,bindingId:b.bindingId,requestId:r.requestId,digest:r.digest,...data})
  }
  async pending(id){
    const b=await this.binding(id)
    const entries=new Set(await fs.readdir(b.dir))
    const names=[...entries].filter(n=>/^[a-f0-9-]{36}\.request\.json$/.test(n)).sort()
    const out=[]
    for(const n of names){
      const rid=n.slice(0,36)
      if(!isId(rid)||entries.has(rid+'.response.json'))continue
      out.push((await this.request(id,rid)).r)
    }
    return out.sort((a,b)=>a.createdAt-b.createdAt)
  }
}
// DSH UserApprovalService.setPolicy() injects exactly one passive context notice
// into next-step when the owner changes approval mode. It is not a queued task.
// Preserve it for native AgentLoop admission; never use notice text as authority.
const APPROVAL_NOTICES=new Set([
  'The user changed the approval policy from "never ask the user for approval" to "ask the user for approval".',
  'The user changed the approval policy from "ask the user for approval" to "never ask the user for approval".'
])
export function isPassiveApprovalNotice(message){
  return message?.role==='user'&&message.source?.kind==='user-approval'&&Array.isArray(message.content)&&message.content.length===1&&message.content[0]?.type==='text'&&APPROVAL_NOTICES.has(message.content[0].text)
}
export function hasBlockingInbox(agent){
  const inbox=agent?.inbox
  if(!inbox?.hasPending)return false
  // Unknown/incomplete native queue data is fail closed. A next-turn item always
  // blocks: only native policy notices in the next-step lane are passive.
  return !Array.isArray(inbox.nextTurn)||!Array.isArray(inbox.nextStep)||inbox.nextTurn.length!==0||inbox.nextStep.length===0||!inbox.nextStep.every(isPassiveApprovalNotice)
}
export class DirectChatHost{
  constructor(ctx,queue,createUserMessage,provider,getBindingDuration=()=> 'continuous',nativeMode='inherit'){this.ctx=ctx;this.box=new DirectChatMailbox(queue);this.queue=queue;this.createUserMessage=createUserMessage;this.provider=provider;this.getBindingDuration=getBindingDuration;this.nativeMode=nativeMode;this.bound=null;this.active=null;this.running=false;this.disposed=false}
  async verify(agent){
    if(!agent||agent.lifetimeSignal?.aborted||this.ctx.get?.('agents')?.get(agent.session?.id)!==agent)throw blocked('session-unavailable','Select a live top-level local DSH conversation')
    if(agent.session?.header?.origin==='subagent')throw blocked('subagent-session','Select a top-level DSH conversation')
    let scope
    try{scope=await sessionScope(agent)}catch{throw blocked('local-scope','Direct chat requires a canonical local project')}
    const p=agent.ctx?.get?.('sandboxPolicy')?.resolve({session:agent.session})
    if(p?.mode==='danger-full-access')throw blocked('full-access','Use exact local read-only or workspace-write sandbox; full access not supported')
    if(!p||!['read-only','workspace-write'].includes(p.mode))throw blocked('sandbox-unavailable','Use exact local read-only or workspace-write sandbox')
    if((p.additionalWritableRoots??[]).length)throw blocked('additional-roots','Additional writable roots not supported')
    let workspace
    try{workspace=await canonicalWorkspace(p.workspaceRoot)}catch{throw blocked('sandbox-scope','Native sandbox workspace unavailable')}
    if(workspace!==scope.workspace)throw blocked('sandbox-scope','Native sandbox workspace differs')
    if(this.nativeMode!=='inherit'&&this.nativeMode!==p.mode)throw blocked('configured-mode','Native mode does not match the plugin configured mode')
    return {scope,mode:p.mode}
  }
  async preflight(agent,allowWindow=false){
    if(hasBlockingInbox(agent))throw blocked('pending-inbox','The native DSH inbox has pending messages; resolve them before binding or sending another direct turn')
    if(allowWindow){
      let budget
      try{budget=measureHandoff(this.ctx.get?.('tokenMeter'),agent.session,this.ctx.get?.('compaction'),this.provider,DOT_DIRECT_ROUTE)}catch{return this.guardContext(agent)}
      if(needsLocalWindow(budget)){
        const plan=await planLocalWindow(this.ctx,agent,this.provider,DOT_DIRECT_ROUTE,this.createUserMessage).catch(()=>null)
        if(plan)return {...budget,archiveRequired:true}
        if(needsAdmissionHeadroom(budget))throw blocked('context-limit','No safe local checkpoint leaves enough room for a multi-tool direct turn; original history preserved',budget.tokens,budget.limit)
      }
    }
    return this.guardContext(agent)
  }
  async ensureIdleWindow(agent,b){
    const budget=await this.preflight(agent,true)
    if(!budget.archiveRequired)return budget
    const ok=await applyLocalWindow(this.ctx,agent,this.provider,DOT_DIRECT_ROUTE,this.createUserMessage,async()=>{
      const {scope,mode}=await this.verify(agent)
      if(this.bound!==b||this.disposed||this.active||hasBlockingInbox(agent)||scope.sessionId!==b.sessionId||scope.workspace!==b.workspace||mode!==b.mode||agent.model.current()?.provider!==this.provider||agent.model.current()?.model!==DOT_DIRECT_ROUTE)throw blocked('session-changed','Bound session changed during local history checkpoint')
    })
    if(!ok)throw blocked('context-limit','No safe local checkpoint can reduce native history',budget.tokens,budget.limit)
    return this.guardContext(agent)
  }
  guardContext(agent){
    // Native transport admission is not the model's inference window.
    // The pre-step guard uses the same destination envelope as BasicCompactionEngine.
    let budget
    try{budget=measureHandoff(this.ctx.get?.('tokenMeter'),agent.session,this.ctx.get?.('compaction'),this.provider,DOT_DIRECT_ROUTE)}
    catch{throw blocked('context-unavailable','Native context measurement unavailable; do not risk automatic compaction')}
    if(budget.tokens>budget.limit||budget.limit<=0)throw blocked('context-limit','Direct chat history exceeds the safe local transport budget; no automatic model compaction',budget.tokens,budget.limit)
    return budget
  }
  async guardStep(agent,messages,step){
    const a=await this.validate(this.active,agent)
    const human=messages.filter(m=>m.source?.kind==='user')
    if(step===1){
      if(a.job||human.length!==1||human[0].id!==a.messageId||messages.some(m=>m.id!==a.messageId&&!isPassiveApprovalNotice(m)))throw blocked('session-changed','No matching fresh direct user message before model-switch pressure')
    }else if(!a.job||messages.some(m=>!isPassiveApprovalNotice(m)))throw blocked('session-changed','Unexpected native input during direct continuation')
    this.guardContext(agent)
    return a
  }
  async rejectStep(agent,messages,error){
    const a=this.active
    // Only consume the single exact bridge-owned input if it is the entire claimed batch.
    // Never remove an unrelated queued human message or inject a substitute.
    if(!a||a.b.agent!==agent||a.job||messages.length!==1||messages[0].id!==a.messageId)return false
    const why=safeBindingFailure(error)
    await this.box.respond(a.b,a.r,{state:'rejected',reason:why.reason,...(why.contextTokens===undefined?{}:{contextTokens:why.contextTokens,contextLimit:why.contextLimit})}).catch(()=>{})
    this.active=null
    return true
  }
  async bind(agent){
    if(this.disposed||this.active||this.running||this.bindingInProgress)throw blocked('busy','Direct chat is busy')
    if(this.bound)throw blocked('other-bound','Unbind the existing Dot Chat session first')
    this.bindingInProgress=true
    let b
    try{
      const {scope,mode}=await this.verify(agent)
      if(agent.status!=='idle')throw blocked('busy','Wait for the current DSH turn to finish')
      await this.preflight(agent,true)
      const previous=agent.model.current()
      b=await this.box.createBinding(scope,mode,bindingDuration(await this.getBindingDuration()))
      if(this.disposed||agent.status!=='idle')throw blocked('busy','Session became busy')
      await this.preflight(agent,true)
      const now=await this.verify(agent)
      if(now.scope.sessionId!==scope.sessionId||now.scope.workspace!==scope.workspace||now.mode!==mode||agent.status!=='idle'||hasBlockingInbox(agent)||agent.model.current()?.provider!==previous?.provider||agent.model.current()?.model!==previous?.model)throw blocked('session-changed','Session changed')
      agent.model.select({provider:this.provider,model:DOT_DIRECT_ROUTE})
      this.bound={...b,agent,previous,lastHeartbeat:Date.now()}
      this.timer=setInterval(()=>{void this.tick().catch(()=>{})},350);this.timer.unref?.()
      return this.info(agent)
    }catch(e){if(b)await this.box.revoke(b.bindingId,'binding-create-failed').catch(()=>{});throw e}
    finally{this.bindingInProgress=false}
  }
  info(agent){
    const b=this.bound
    if(!b||b.agent!==agent||bindingExpired(b)){
      const otherBound=!!b&&!bindingExpired(b)&&b.agent!==agent
      return {bound:false,otherBound,canBind:!otherBound&&!this.disposed&&!this.bindingInProgress&&!this.active&&agent?.status==='idle'&&!hasBlockingInbox(agent)}
    }
    return {bound:true,binding_id:b.bindingId,session_id:b.sessionId,mode:b.mode,expiresAt:b.expiresAt,busy:!!this.active||agent.status!=='idle'}
  }
  async status(agent){
    // Preflight is read-only: no binding record, no model change, no compaction,
    // no native tool call. Menu actions still recheck atomically on click.
    const v=this.info(agent)
    if(v.bound)return v
    if(v.otherBound)return {...v,canBind:false,reason:'other-bound'}
    if(this.disposed||this.bindingInProgress||this.active||agent?.status!=='idle')return {...v,canBind:false,reason:'busy'}
    try{
      await this.verify(agent)
      const estimate=await this.preflight(agent,true)
      return {...v,canBind:true,contextTokens:estimate.tokens,contextLimit:estimate.limit,...(estimate.archiveRequired?{archiveRequired:true}:{})}
    }catch(e){return {...v,canBind:false,...safeBindingFailure(e)}}
  }
  async revokeBinding(b,restore=true,reason='manual'){
    if(this.bound!==b)return
    this.bound=null;clearInterval(this.timer)
    let revokeError
    try{await this.box.revoke(b.bindingId,reason)}catch(e){revokeError=e}
    if(this.active?.b===b){
      const a=this.active
      if(a.job)await this.queue.cancel(a.job,{sessionId:b.sessionId,workspace:b.workspace}).catch(()=>{})
      await this.release(a)
    }
    if(restore&&this.ctx.get?.('agents')?.get(b.sessionId)===b.agent&&!b.agent.lifetimeSignal?.aborted){
      const selection=b.agent.model.current()
      if(selection?.provider===this.provider&&selection?.model===DOT_DIRECT_ROUTE&&b.previous&&b.previous.provider!==this.provider&&b.agent.status==='idle')b.agent.model.select(b.previous)
    }
    if(revokeError)throw revokeError
  }
  async unbind(agent){
    const b=this.bound
    if(!b||b.agent!==agent)throw blocked('not-bound','This session is not bound')
    if(this.active||this.running||agent.status!=='idle')throw blocked('busy','Stop the ongoing DSH turn first')
    await this.revokeBinding(b)
    return {bound:false}
  }
  async validate(a,agent){
    if(this.disposed||!a||this.active!==a||this.bound!==a.b||agent!==a.b.agent)throw Error('No active direct chat request')
    const {scope,mode}=await this.verify(agent),b=await this.box.binding(a.b.bindingId)
    if(scope.sessionId!==b.sessionId||scope.workspace!==b.workspace||mode!==b.mode||agent.model.current()?.provider!==this.provider||agent.model.current()?.model!==DOT_DIRECT_ROUTE)throw Error('Bound native session changed')
    return a
  }
  async admit(agent,user,objective){
    const a=await this.validate(this.active,agent)
    if(a.messageId!==user.id||a.r.text!==objective||Date.now()-a.r.createdAt>20000)throw Error('No matching fresh direct user message')
    return a
  }
  async tick(){
    if(this.running||!this.bound||this.disposed)return
    this.running=true
    const b=this.bound
    try{
      // The binding is never durable authority after host shutdown or a changed model/scope.
      let authorized=false,reason='session-changed'
      try{
        const {scope,mode}=await this.verify(b.agent)
        const selection=b.agent.model.current()
        if(bindingExpired(b))reason='expired'
        else if(scope.sessionId!==b.sessionId||scope.workspace!==b.workspace||mode!==b.mode)reason='scope-changed'
        else if(selection?.provider!==this.provider||selection?.model!==DOT_DIRECT_ROUTE)reason='model-changed'
        else authorized=true
      }catch(e){reason=safeBindingFailure(e).reason}
      if(!authorized){await this.revokeBinding(b,true,reason);return}
      if(Date.now()-b.lastHeartbeat>=HEARTBEAT_MS){
        try{b.lastHeartbeat=await this.box.heartbeat(b)}
        catch(e){
          if(e.bindingRevoked||Date.now()-b.lastHeartbeat>=LIVE_MS){await this.revokeBinding(b,true,e.bindingRevoked?'heartbeat-revoked':'heartbeat-timeout');return}
          // A transient disk share violation is not loss of owner authorization.
          // Retry on the next bounded host poll while the last record is fresh.
          return
        }
      }
      if(this.active&&!this.active.job&&b.agent.status==='idle'&&Date.now()-this.active.r.createdAt>3000)await this.release(this.active)
      for(const r of await this.box.pending(b.bindingId)){
        if(this.bound!==b||this.disposed)return
        if(Date.now()-r.createdAt>20000){await this.box.respond(b,r,{state:'rejected',reason:'expired'});continue}
        if(this.active?.r.requestId===r.requestId)continue
        if(this.active||b.agent.status!=='idle'){await this.box.respond(b,r,{state:'rejected',reason:'session busy'});continue}
        try{
          const {scope,mode}=await this.verify(b.agent)
          await this.ensureIdleWindow(b.agent,b)
          if(this.bound!==b||this.disposed||b.agent.status!=='idle'||hasBlockingInbox(b.agent)||scope.sessionId!==b.sessionId||scope.workspace!==b.workspace||mode!==b.mode||b.agent.model.current()?.provider!==this.provider||b.agent.model.current()?.model!==DOT_DIRECT_ROUTE)throw blocked('session-changed','Session changed')
          const msg=this.createUserMessage({content:[{type:'text',text:r.text}],source:{kind:'user'}})
          if(typeof msg.id!=='string')throw Error('Native user identity missing')
          this.active={b,r,messageId:msg.id,job:null}
          b.agent.followup(msg)
        }catch(e){if(this.active?.r===r)this.active=null;await this.box.respond(b,r,{state:'rejected',...safeBindingFailure(e)})}
      }
    }finally{this.running=false}
  }
  async ready(a,job){
    await this.validate(a,a.b.agent)
    a.job=job.id
    await this.box.respond(a.b,a.r,{state:'ready',job_id:job.id,requestSha256:job.requestSha256})
  }
  async release(a){
    if(this.active!==a)return
    if(!a.job)await this.box.respond(a.b,a.r,{state:'rejected',reason:'native turn not admitted'}).catch(()=>{})
    this.active=null
  }
  async dispose(){
    this.disposed=true;clearInterval(this.timer)
    const b=this.bound
    if(b)await this.revokeBinding(b,false,'plugin-disposed').catch(()=>{})
  }
}

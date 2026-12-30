import * as fs from 'node:fs/promises'
import path from 'node:path'
import {DotQueue} from './queue.mjs'
import {CONTROL_SESSION,CONTROL_DIRECTORY,CONTROL_CONSTRAINTS,CONTROL_OBJECTIVES,parsePreference} from './model-protocol.mjs'
import {publishContext,readContext,refCheck} from './context.mjs'
export const MODES=['read-only','workspace-write']
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
function checkDirect(v){if(!v||Object.keys(v).sort().join(',')!=='bindingId,requestId'||typeof v.bindingId!=='string'||typeof v.requestId!=='string'||!uuid.test(v.bindingId)||!uuid.test(v.requestId))throw Error('Invalid direct-chat reference');return v}
export function defaultRoot(){return path.join(process.env.LOCALAPPDATA || path.join(process.env.HOME||process.cwd(),'.local','share'),'DSHDotBridge')}
export async function canonicalWorkspace(cwd){
  if(typeof cwd!=='string'||!path.isAbsolute(cwd))throw new Error('Current DSH session must have a local absolute workspace')
  const real=await fs.realpath(cwd)
  if(!(await fs.stat(real)).isDirectory()||real===path.parse(real).root)throw new Error('Choose a project directory, not an entire drive')
  return real
}
export async function sessionScope(agent){
  const session=agent?.session,id=session?.id
  if(typeof id!=='string'||!id)throw new Error('A live DSH session is required')
  const working=agent?.ctx?.get?.('workingDirectory')
  if(working?.host(session))throw new Error('Dot delegation supports local DSH workspaces only')
  const cwd=working?.get(session)??session.header?.cwd
  return {sessionId:id,workspace:await canonicalWorkspace(cwd)}
}
function assertSpecial(scope,policy,objective,root){
 if(policy.nativeSubagent!==undefined){
  if(policy.nativeSubagent!==true||policy.authorization!=='standing-local-v1'||policy.taskKind||policy.controlKind||scope.sessionId===CONTROL_SESSION)throw Error('Invalid native subagent marker')
  parsePreference(policy.workerPreference)
 }
 if(policy.controlKind!==undefined){
  if(!Object.hasOwn(CONTROL_OBJECTIVES,policy.controlKind)||scope.sessionId!==CONTROL_SESSION||policy.workspace!==path.join(root,CONTROL_DIRECTORY)||policy.authorization!=='standing-local-v1'||policy.mode!=='read-only'||policy.maxAgents!==1||policy.contextRef||policy.taskKind||policy.directChat||policy.nativeSubagent||objective!==CONTROL_OBJECTIVES[policy.controlKind]||policy.additionalConstraints!==CONTROL_CONSTRAINTS)throw Error('Invalid model control job')
  parsePreference(policy.workerPreference)
 }else if(scope.sessionId===CONTROL_SESSION)throw Error('Reserved model control session')
}
export class ProjectQueue{
  constructor(root){if(!path.isAbsolute(root))throw new Error('Bridge root must be absolute');this.root=path.resolve(root);this.base=new DotQueue(path.join(this.root,'jobs'))}
  async publishContext(scope,content){
    await this.base.open()
    return publishContext(this.root,{sessionId:scope.sessionId,workspace:await canonicalWorkspace(scope.workspace)},content)
  }
  async readClaimContext(id,worker){
    const s=await this.inspect(id)
    if(s.state!=='claimed'||s.claim.worker!==worker||!s.policy.contextRef)throw new Error('No active context-bound claim by this worker')
    if(await canonicalWorkspace(s.policy.workspace)!==s.policy.workspace)throw new Error('Approved workspace moved')
    const result=await readContext(this.root,{sessionId:s.request.sessionId,workspace:s.policy.workspace},s.policy.contextRef)
    const again=await this.inspect(id)
    if(again.state!=='claimed'||again.claim.worker!==worker||again.digest!==s.digest)throw new Error('Context claim no longer active')
    return result
  }
  async prepare(scope,{objective,constraints,mode='read-only',maxAgents=1,workerPreference='gpt-6.2-astra/high',contextRef,taskKind,directChat,nativeSubagent,controlKind},authorization='manual'){
    if(!MODES.includes(mode))throw new Error('Choose read-only or workspace-write')
    if(!Number.isInteger(maxAgents)||maxAgents<1||maxAgents>4)throw new Error('maxAgents must be 1-4')
    if(typeof constraints!=='string'||constraints.length>4000)throw new Error('constraints must be at most 4000 chars')
    if(typeof workerPreference!=='string'||workerPreference.length>100)throw new Error('Invalid worker preference')
    const workspace=await canonicalWorkspace(scope.workspace)
    if(!['manual','standing-local-v1'].includes(authorization))throw new Error('Invalid authorization')
    if(taskKind!==undefined&&(taskKind!=='agent-turn-v1'||authorization!=='standing-local-v1'||!directChat))throw new Error('A new conversation turn requires an explicit direct binding')
    if(directChat!==undefined&&(taskKind!=='agent-turn-v1'||authorization!=='standing-local-v1'||!checkDirect(directChat)))throw Error('Direct chat requires local turn authorization')
    if(contextRef){
      if(authorization!=='standing-local-v1')throw new Error('Context reference requires native authorized delegation')
      await readContext(this.root,{sessionId:scope.sessionId,workspace},contextRef,{fresh:true})
    }
    const policy={version:1,workspace,mode,maxAgents,workerPreference,additionalConstraints:constraints,...(authorization==='standing-local-v1'?{authorization}:{}),...(contextRef?{contextRef:refCheck(contextRef)}:{}),...(taskKind?{taskKind}:{}),...(directChat?{directChat:checkDirect(directChat)}:{}),...(nativeSubagent!==undefined?{nativeSubagent}:{}),...(controlKind!==undefined?{controlKind}:{}),
      boundary:'No work outside this canonical project root. No credential access, external communication, purchases, destructive changes, commits/pushes, or long-running jobs without separate authorization. Respect user and product approvals. A requested model is a preference, not a guarantee.'}
    assertSpecial(scope,policy,objective,this.root)
    const draft=await this.base.create(scope.sessionId,objective,JSON.stringify(policy))
    const s=await this.inspect(draft.id,scope)
    return {id:draft.id,state:'draft',request:s.request,policy:s.policy,requestSha256:s.digest,reviewCommand:'/dot-review '+draft.id,approvalCommand:'/dot-approve '+draft.id+' '+s.digest.slice(0,16)}
  }
  // Register notification before transitioning the immutable request to approved.
  // This is invoked only by the owner-enabled local DSH plugin, never over MCP.
  async delegate(scope,args,watch,signal){
    signal?.throwIfAborted()
    const draft=await this.prepare(scope,args,'standing-local-v1')
    try{await watch(draft.id,scope);signal?.throwIfAborted()}catch(e){await this.base.cancel(draft.id,scope.sessionId);throw e}
    const s=await this.inspect(draft.id,scope)
    if(s.policy.authorization!=='standing-local-v1'||s.digest!==draft.requestSha256)throw new Error('Delegation identity mismatch')
    await this.base.approve(draft.id,scope.sessionId,'standing-local-v1')
    return {id:draft.id,state:'approved',requestSha256:s.digest,policy:s.policy,notification:'automatic',message:'Submitted to Dot in background. Continue independent work; completion will notify this session.'}
  }
  async inspect(id,scope){
    const s=await this.base.inspect(id,scope?.sessionId)
    let policy
    try{policy=JSON.parse(s.request.constraints)}catch{throw new Error('Invalid project approval policy')}
    if(policy.version!==1||!MODES.includes(policy.mode)||!path.isAbsolute(policy.workspace)||!Number.isInteger(policy.maxAgents)||policy.maxAgents<1||policy.maxAgents>4)throw new Error('Invalid project approval policy')
    if(policy.authorization!==undefined&&policy.authorization!=='standing-local-v1')throw new Error('Invalid authorization marker')
    if(policy.taskKind!==undefined&&(policy.taskKind!=='agent-turn-v1'||policy.authorization!=='standing-local-v1'))throw new Error('Invalid turn kind')
    if(policy.directChat!==undefined&&(policy.taskKind!=='agent-turn-v1'||policy.authorization!=='standing-local-v1'||!checkDirect(policy.directChat)))throw Error('Invalid direct-chat policy')
    if(policy.contextRef!==undefined){refCheck(policy.contextRef);if(policy.authorization!=='standing-local-v1')throw new Error('Context requires standing local authorization')}
    if(policy.authorization==='standing-local-v1'&&s.approval&&s.approval.source!=='standing-local-v1')throw new Error('Standing authorization receipt mismatch')
    assertSpecial({sessionId:s.request.sessionId},policy,s.request.objective,this.root)
    if(scope&&await canonicalWorkspace(scope.workspace)!==policy.workspace)throw new Error('Task belongs to another workspace')
    return {...s,policy}
  }
  async review(id,scope){const s=await this.inspect(id,scope);return {id,state:s.state,objective:s.request.objective,policy:s.policy,requestSha256:s.digest,approvalCommand:'/dot-approve '+id+' '+s.digest.slice(0,16)}}
  async approve(id,scope,confirmation){
    const s=await this.inspect(id,scope)
    if(s.policy.authorization==='standing-local-v1')throw new Error('Automatic delegation cannot be manually approved; cancel and resubmit')
    if(confirmation!==s.digest.slice(0,16))throw new Error('Approval digest mismatch; review the exact current request')
    await this.base.approve(id,scope.sessionId);return this.status(id,scope)
  }
  async cancel(id,scope){await this.inspect(id,scope);return this.base.cancel(id,scope.sessionId)}
  async claim(id,worker){
    const s=await this.inspect(id)
    if(await canonicalWorkspace(s.policy.workspace)!==s.policy.workspace)throw new Error('Approved workspace moved')
    return this.base.claim(id,worker)
  }
  async finish(id,worker,outcome,summary){await this.inspect(id);return this.base.finish(id,worker,outcome,summary)}
  async status(id,scope){await this.inspect(id,scope);return this.base.status(id,scope?.sessionId)}
  async reportProgress(id,worker,seq,phase,summary){await this.inspect(id);return this.base.reportProgress(id,worker,seq,phase,summary)}
  async progressList(scope){
    const root=await this.base.open(),workspace=await canonicalWorkspace(scope.workspace),candidates=[]
    for(const e of await fs.readdir(root,{withFileTypes:true})){
      if(!e.isDirectory()||!(/^[a-f0-9-]{36}$/.test(e.name)))continue
      try{
        const s=await this.inspect(e.name,{sessionId:scope.sessionId,workspace})
        if(!s.approval||s.state==='draft')continue
        const changedAt=s.cancel?.cancelledAt??s.result?.finishedAt??s.claim?.claimedAt??s.approval.approvedAt
        candidates.push({s,changedAt})
      }catch{}
    }
    const active=x=>['approved','claimed'].includes(x.s.state)
    candidates.sort((a,b)=>Number(active(b))-Number(active(a))||b.changedAt.localeCompare(a.changedAt))
    return Promise.all(candidates.slice(0,30).map(async({s,changedAt})=>{
      const events=[{phase:'queued',text:'DSH submitted an approved task',at:s.approval.approvedAt}]
      if(s.claim)events.push({phase:'claimed',text:'Dot worker accepted the task',at:s.claim.claimedAt},...await this.base.progressEvents(s))
      if(['succeeded','failed','cancelled'].includes(s.state))events.push({phase:s.state,text:s.state==='succeeded'?'Result returned to DSH':s.state==='failed'?'Worker reported failure':'Task cancelled',at:changedAt})
      // Only the scoped task title and intentionally shared summaries. No context, token, worker id or raw result.
      return {id:s.request.id,state:s.state,title:s.request.objective.replace(/\s+/g,' ').slice(0,100),changedAt,events}
    }))
  }
  async approvedIds(){
    const root=await this.base.open(),out=[]
    for(const e of await fs.readdir(root,{withFileTypes:true})){
      if(e.isDirectory()&&/^[a-f0-9-]{36}$/.test(e.name)){
        try{const s=await this.inspect(e.name);if(s.state==='approved'&&!s.policy.directChat)out.push(e.name)}catch{}
      }
    }
    return out
  }
}

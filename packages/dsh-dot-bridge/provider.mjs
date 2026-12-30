// Native one-shot DSH provider over the existing owner-authorized local Dot queue.
// No MCP calls, credential reads, new tunnel, model proxy, or completion injection.
import {setTimeout as sleep} from 'node:timers/promises'
import {ProjectQueue,defaultRoot,sessionScope,canonicalWorkspace} from './project-queue.mjs'
import {splitContextDirective} from './context.mjs'
import {DEFAULT_PREFERENCE,parsePreference} from './model-protocol.mjs'
export const WORKER_PREFERENCE=DEFAULT_PREFERENCE
const TERMINAL=new Set(['succeeded','failed','cancelled'])
const REASON={aborted:'Dot delegation was cancelled; already performed side effects cannot be undone.',timeout:'Dot delegation timed out and was cancelled.',failed:'Dot worker reported a failure. See the worker result.',queue:'Dot queue observation failed; cancellation was attempted.',cancel:'Dot cancellation could not be verified. Inspect the original job before retrying.'}
const textOutput=t=>typeof t==='string'&&t.trim()?[{type:'text',text:t}]:[]
function outcome(stopReason,diagnostic,output=[]){return {stopReason,output,...(diagnostic?{diagnostic}:{})}}
function objectiveOf(prompt){
  if(!Array.isArray(prompt)||!prompt.length||prompt.some(b=>b?.type!=='text'||typeof b.text!=='string'))throw new Error('Dot native subagent accepts standalone text tasks only.')
  const task=prompt.map(b=>b.text).join('\n\n')
  if(!task.trim()||task.length>48000)throw new Error('Dot subagent prompt must contain 1-48000 characters; standalone objective max 16000.')
  return task
}
async function resolveScope(req,mode){
  const scope=await sessionScope(req.parent)
  // Native tool is a current-workspace delegation, not arbitrary cwd selection.
  if(await canonicalWorkspace(req.cwd)!==scope.workspace)throw new Error('Dot delegation must use the current local DSH workspace.')
  const native=req.parent.ctx?.get?.('sandboxPolicy')?.resolve({session:req.parent.session})
  if(!native||!['read-only','workspace-write','danger-full-access'].includes(native.mode))throw new Error('Native DSH sandbox policy unavailable; cannot delegate.')
  if(await canonicalWorkspace(native.workspaceRoot)!==scope.workspace)throw new Error('Native DSH sandbox workspace differs from delegation workspace.')
  if(mode==='workspace-write'&&native.mode==='read-only')throw new Error('Native DSH sandbox does not permit workspace-write.')
  // Never transfer full access or additional writable roots.
  const effective=mode==='read-only'||native.mode==='read-only'?'read-only':'workspace-write'
  return {scope,mode:effective}
}
async function cancelVerified(queue,id,scope){
  const s=await queue.status(id,scope)
  if(TERMINAL.has(s.state))return s
  try {await queue.cancel(id,scope)}
  catch {const r=await queue.status(id,scope);if(!TERMINAL.has(r.state))throw new Error('Cancellation failed');return r}
  const done=await queue.status(id,scope)
  if(!TERMINAL.has(done.state))throw new Error('Cancellation not terminal')
  return done
}
export function createDotProvider({queue=new ProjectQueue(defaultRoot()),mode='inherit',timeoutSeconds=3600,pollMs=1200,getWorkerPreference=async()=>WORKER_PREFERENCE}={}){
  if(!['inherit','read-only','workspace-write'].includes(mode))throw new Error('Invalid Dot subagent mode.')
  if(!Number.isFinite(timeoutSeconds)||timeoutSeconds<1||timeoutSeconds>86400||!Number.isFinite(pollMs)||pollMs<10||pollMs>30000)throw new Error('Invalid native Dot timing settings.')
  return {
    name:'dot',
    inheritsParentContext:false,
    capabilities:Object.freeze({agentOptions:false,agentPreset:false,depthLimit:false}),
    async start(req){
      req.signal.throwIfAborted()
      let {objective,contextRef,inlineContext}=splitContextDirective(objectiveOf(req.prompt))
      const resolved=await resolveScope(req,mode),scope=resolved.scope
      req.signal.throwIfAborted()
      const workerPreference=await getWorkerPreference();parsePreference(workerPreference)
      req.signal.throwIfAborted()
      let id,digest
      try{
        // One-call explicit context: select the data in the parent prompt; never copy session history.
        // Scope and sandbox were resolved before any local snapshot is written.
        if(inlineContext){
          const snapshot=await queue.publishContext(scope,inlineContext)
          contextRef={id:snapshot.id,sha256:snapshot.sha256}
          req.signal.throwIfAborted()
        }
        // No legacy completion marker: DSH's activation manager owns delivery exactly once.
        // The watch callback executes before approval and captures the immutable queue identity.
        const submitted=await queue.delegate(scope,{objective,constraints:'Native DSH subagent; use only the user-authorized standalone task and canonical workspace. Do not launch extra agents or long training without authorization. Return concise verified results.',mode:resolved.mode,maxAgents:1,workerPreference,contextRef,nativeSubagent:true},
          async jobId=>{id=jobId;req.signal.throwIfAborted()},req.signal)
        id=submitted.id;digest=submitted.requestSha256
        req.signal.throwIfAborted()
      }catch(err){
        if(id){try{await cancelVerified(queue,id,scope)}catch{throw new Error('Dot startup failed; cancellation could not be verified.')}}
        throw err
      }
      const controller=new AbortController()
      const onAbort=()=>controller.abort()
      req.signal.addEventListener('abort',onAbort,{once:true})
      if(req.signal.aborted)onAbort()
      let settled=false,cancelError=false,disposePromise
      const deadline=Date.now()+timeoutSeconds*1000
      const cancel=async reason=>{
        try{await cancelVerified(queue,id,scope);return outcome(reason==='aborted'?'aborted':'error',REASON[reason])}
        catch{cancelError=true;return outcome('error',REASON.cancel)}
      }
      const result=(async()=>{
        try{
          for(;;){
            if(controller.signal.aborted)return await cancel('aborted')
            const s=await queue.status(id,scope)
            if(s.id!==id||s.requestSha256!==digest||s.sessionId!==scope.sessionId)throw new Error('Dot result identity mismatch')
            if(controller.signal.aborted)return await cancel('aborted')
            if(s.state==='succeeded'){
              const out=textOutput(s.result?.summary)
              if(!out.length)return outcome('error','Dot returned no usable result.')
              return outcome('completed',undefined,out)
            }
            if(s.state==='failed')return outcome('error',REASON.failed,textOutput(s.result?.summary))
            if(s.state==='cancelled')return outcome('aborted',REASON.aborted)
            if(Date.now()>=deadline)return await cancel('timeout')
            await sleep(Math.min(pollMs,Math.max(1,deadline-Date.now())),undefined,{signal:controller.signal})
          }
        }catch{
          if(controller.signal.aborted)return await cancel('aborted')
          await cancel('queue')
          return outcome('error',cancelError?REASON.cancel:REASON.queue)
        }finally{settled=true;req.signal.removeEventListener('abort',onAbort)}
      })()
      return {id,result,dispose(){
        if(!disposePromise)disposePromise=(async()=>{
          if(!settled)controller.abort()
          await result
          if(cancelError)throw new Error(REASON.cancel)
        })()
        return disposePromise
      }}
    }
  }
}

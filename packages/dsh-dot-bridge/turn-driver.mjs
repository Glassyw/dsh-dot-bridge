// A bounded external-agent turn driver, selectable in the DSH model catalog.
// It is not an OpenAI inference endpoint; the Dot remains the actual task owner.
import {setTimeout as sleep} from 'node:timers/promises'
import {LlmAdapter,createUserMessage} from '@deepseek-ai/dsh-llm'
import {canonicalWorkspace,sessionScope} from './project-queue.mjs'
import {TurnMailbox,TURN_KIND,MAX_STEPS,isTurnTool} from './turn-mailbox.mjs'
import {DirectChatHost,DOT_DIRECT_ROUTE} from './direct-chat.mjs'
import {TRANSPORT_WINDOW} from './handoff-policy.mjs'
import {snapshotDirectHistory,visibleText,cleanText} from './history-snapshot.mjs'
import {registerDirectChatTransport} from './direct-host.mjs'
export {DOT_DIRECT_ROUTE}
export const DOT_PROVIDER='dot-agent'
const directModelInfo={provider:DOT_PROVIDER,id:DOT_DIRECT_ROUTE,name:'Dot Chat (direct conversation)',description:'Locally bound direct human Dot chat; paged DSH transport capacity only, not a Dot inference model window.',inputModalities:['text']}
const byteLimit=(s,n)=>Buffer.byteLength(s)<=n?s:Buffer.from(s).subarray(0,n).toString('utf8')+' [truncated]'
const clean=cleanText
const visible=visibleText
function userMessages(messages){
  return messages.filter(m=>m.role==='user'&&m.source?.kind==='user')
}
function toolView(options,ctx,agent){
  // Native executor still checks the exact ToolStep and approval pipeline.
  const current=ctx.tools.getAll(agent)
  const names=new Set(current.map(t=>t.name))
  const declarations=new Map((options.toolHistory?.tools??[]).map(t=>[t.name,t]))
  for(const update of options.toolHistory?.updates??[])for(const t of update.additions)declarations.set(t.name,t)
  for(const m of options.messages)if(m.role==='developer')for(const b of m.content??[])if(b.type==='tool-removal')declarations.delete(b.toolName)
  for(const t of options.tools??[])declarations.set(t.name,t)
  // Do not include provider-private information, executable functions, or
  // recursive Dot/subagent tools. Unsupported large definitions fail closed.
  return [...declarations.values()].filter(t=>names.has(t.name)&&isTurnTool(t.name)).map(t=>{
    const v={name:t.name,description:typeof t.description==='string'?byteLimit(clean(t.description),4000):'',parameters:t.parameters??{}}
    if(Buffer.byteLength(JSON.stringify(v))>32000)throw Error('A declared tool schema is too large for Dot Chat preview')
    return v
  })
}
function resultView(messages,ids){
  const expected=new Set(ids),result=[]
  for(const m of messages){
    if(m.role!=='tool'||!expected.has(m.toolCallId))continue
    const content=visible(m)
    result.push({callId:m.toolCallId,isError:m.isError===true,text:byteLimit(content,16000),nonText:(m.content??[]).some(b=>b.type!=='text')})
    expected.delete(m.toolCallId)
  }
  if(expected.size)throw Error('Native tool result missing; do not replay an uncertain action')
  return result
}
function* textChunks(text,index=0){
  const block={type:'text',text}
  yield {type:'block-start',index,blockType:'text'}
  yield {type:'text-delta',index,text}
  yield {type:'block-end',index,block}
}
function* actionChunks(action){
  let index=0
  if(action.message.trim())yield* textChunks(action.message,index++)
  for(const c of action.calls){
    yield {type:'block-start',index,blockType:'tool-call'}
    yield {type:'tool-call-delta',index,id:c.id,name:c.name,argumentsDelta:c.arguments}
    yield {type:'block-end',index,block:{type:'tool-call',id:c.id,name:c.name,arguments:c.arguments}}
    index++
  }
  yield {type:'finish',reason:{kind:'tool-calls'}}
}
export function createTurnDriver(ctx,queue,{timeoutSeconds=1800,pollMs=350,nativeMode='inherit',directHost}={}){
  if(!directHost)throw Error('Direct host required')
  const box=new TurnMailbox(queue),active=new Map(),revoked=new Set()
  const settle=async (run)=>{
    if(active.get(run.scope.sessionId)!==run)return
    active.delete(run.scope.sessionId)
    for(const id of run.priorCalls)revoked.add(id)
    while(revoked.size>4096)revoked.delete(revoked.values().next().value)
    run.signal?.removeEventListener('abort',run.abort)
    try{
      if(run.id){
        const s=await queue.status(run.id,run.scope)
        if(['draft','approved','claimed'].includes(s.state))await queue.cancel(run.id,run.scope)
      }
    }finally{await directHost.release(run.direct)}
  }
  const cancelSession=id=>{const run=active.get(id);if(run)void settle(run).catch(()=>{})}
  const driver={
    providerInfo:()=>({id:DOT_PROVIDER,name:'Dot Chat'}),
    listModels:async()=>[directModelInfo],
    providerRetryPolicy:()=>({mode:'normal',maxRetries:0,retryableCodes:[],initialDelayMs:500,maxDelayMs:1000,jitterRatio:0}),
    resolveModel:async(provider,model)=>{
      if(provider!==DOT_PROVIDER||model!==DOT_DIRECT_ROUTE)throw Error('Unknown Dot Chat execution mode')
      // DSH-side bounded handoff context budget, not a claim about the underlying Dot model window. Native model-switch pressure requires explicit positive capacity.
      return {provider,...directModelInfo,context:{contextWindow:TRANSPORT_WINDOW}}
    },
    prepareCall:async(provider,model)=>({model:await driver.resolveModel(provider,model),stream:options=>driver.stream(options)}),
    async *stream(options){
      if(options.provider!==DOT_PROVIDER||options.model!==DOT_DIRECT_ROUTE||options.purpose!==undefined||!options.sessionId)throw Error('Dot Chat only accepts a user-initiated DSH conversation turn')
      const agent=ctx.get('agents')?.get(options.sessionId)
      if(agent?.session?.header?.origin==='subagent')throw Error('Dot Chat preview is only a top-level conversation mode')
      const scope=await sessionScope(agent)
      if(scope.sessionId!==options.sessionId)throw Error('Wrong DSH session')
      const policy=agent.ctx?.get?.('sandboxPolicy')?.resolve({session:agent.session})
      if(!policy||!['read-only','workspace-write'].includes(policy.mode)||await canonicalWorkspace(policy.workspaceRoot)!==scope.workspace)
        throw Error('Dot Chat requires exact local read-only or workspace-write sandbox (not full access)')
      if((policy.additionalWritableRoots??[]).length)throw Error('Dot Chat preview does not transfer additional writable roots')
      if(nativeMode==='read-only'&&policy.mode!=='read-only')throw Error('Set the native session to read-only before using this Dot Chat mode')
      if(nativeMode==='workspace-write'&&policy.mode!=='workspace-write')throw Error('Native sandbox does not permit workspace-write')
      if(typeof directHost.guardContext==='function')directHost.guardContext(agent)
      const signal=options.signal
      if(!signal)throw Error('Turn must be cancellable')
      signal.throwIfAborted()
      let run=active.get(scope.sessionId),keep=false
      try{
        let results=[]
        if(!run){
          const users=userMessages(options.messages),user=users.at(-1)
          if(!user||options.messages.slice(options.messages.lastIndexOf(user)+1).some(m=>m.role==='assistant'))throw Error('No new direct user input for a Dot Chat turn')
          if((user.content??[]).some(b=>b.type!=='text'))throw Error('Dot Chat preview accepts text input only')
          const objective=visible(user)
          if(!objective.trim()||objective.length>16000)throw Error('Dot Chat input must contain 1-16000 characters')
          const direct=await directHost.admit(agent,user,objective)
          run={scope,mode:policy.mode,signal,step:1,expiresAt:Math.min(Date.now()+timeoutSeconds*1000,direct.b.expiresAt??Infinity),priorCalls:[],lastUser:user.id,direct}
          active.set(scope.sessionId,run)
          run.abort=()=>{void settle(run).catch(()=>{})}
          signal.addEventListener('abort',run.abort,{once:true})
          const view={...await snapshotDirectHistory(agent.session,options.messages),tools:toolView(options,ctx,agent),results:[],expiresAt:run.expiresAt}
          const submitted=await queue.delegate(scope,{objective,constraints:'Owner-selected Dot Chat turn. Use claim-bound turn tools and actual DSH native results; do not execute unrelated work. For research use astra-research when available. Respect all native and Dot permissions.',mode:policy.mode,maxAgents:1,workerPreference:'direct-dot-root',taskKind:TURN_KIND,directChat:{bindingId:direct.b.bindingId,requestId:direct.r.requestId}},
            async id=>{run.id=id;signal.throwIfAborted();await box.hostStep(id,scope,1,view);signal.throwIfAborted()},signal)
          await directHost.ready(direct,submitted)
        }else{
          await directHost.validate(run.direct,agent)
          if(!run.priorCalls.length||run.scope.workspace!==scope.workspace||run.mode!==policy.mode||run.expiresAt<=Date.now())throw Error('Uncertain or expired Dot Chat continuation')
          if(run.signal.aborted)throw Error('Prior turn was cancelled')
          results=resultView(options.messages,run.priorCalls)
          run.priorCalls=[]
          if(++run.step>MAX_STEPS)throw Error('Dot Chat turn reached its step limit')
          const view={...await snapshotDirectHistory(agent.session,options.messages),tools:toolView(options,ctx,agent),results,expiresAt:run.expiresAt}
          await box.hostStep(run.id,scope,run.step,view)
        }
        for(;;){
          signal.throwIfAborted()
          if(Date.now()>=run.expiresAt)throw Error('Dot Chat turn timed out; no automatic retry')
          const s=await queue.inspect(run.id,scope)
          if(s.state==='cancelled')throw Error('Dot Chat turn cancelled')
          await directHost.validate(run.direct,agent)
          if(s.state==='failed')throw Error('Dot Chat reported a blocked/failed turn: '+byteLimit(clean(s.result.summary),1000))
          if(s.state==='succeeded'){
            yield* textChunks(byteLimit(clean(s.result.summary),28000))
            yield {type:'finish',reason:{kind:'stop'}}
            return
          }
          const action=await box.hostAction(run.id,scope,run.step)
          if(action){
            const again=await queue.inspect(run.id,scope)
            if(again.state!=='claimed'||again.claim.worker!==action.worker)throw Error('Turn action no longer authorized')
            const nowPolicy=agent.ctx?.get?.('sandboxPolicy')?.resolve({session:agent.session})
            if(!nowPolicy||nowPolicy.mode!==run.mode||(nowPolicy.additionalWritableRoots??[]).length||await canonicalWorkspace(nowPolicy.workspaceRoot)!==scope.workspace)throw Error('Native sandbox changed; refusing pending action')
            signal.throwIfAborted()
            run.priorCalls=action.calls.map(c=>c.id)
            yield* actionChunks(action)
            keep=true
            return
          }
          await sleep(pollMs,undefined,{signal})
        }
      }finally{
        if(run&&!keep)await settle(run)
      }
    },
    async authorizeExecution(exec){
      const id=exec.agent?.session?.id,run=active.get(id)
      if(!run){
        if(revoked.has(exec.callId)||exec.agent?.model?.current()?.provider===DOT_PROVIDER)throw Error('No active Dot Chat tool claim')
        return
      }
      if(!run.priorCalls.includes(exec.callId)||run.expiresAt<=Date.now()||run.signal.aborted)throw Error('Tool call not admitted by active Dot Chat step')
      const s=await queue.inspect(run.id,run.scope)
      if(s.state!=='claimed')throw Error('Dot Chat claim ended before tool dispatch')
      await directHost.validate(run.direct,exec.agent)
      const p=exec.agent.ctx?.get?.('sandboxPolicy')?.resolve({session:exec.agent.session})
      if(!p||p.mode!==run.mode||(p.additionalWritableRoots??[]).length||await canonicalWorkspace(p.workspaceRoot)!==run.scope.workspace)throw Error('Native sandbox changed before dispatch')
      exec.signal.throwIfAborted()
    },
    cancelSession,
    async dispose(){await Promise.allSettled([...active.values()].map(settle))}
  }
  return driver
}
export function mountTurnDriver(ctx,queue,config,getBindingDuration){
  if(config.dotChatPreview===false||config.autoDelegate===false)return
  const directHost=new DirectChatHost(ctx,queue,createUserMessage,DOT_PROVIDER,getBindingDuration,config.nativeMode??'inherit')
  const driver=createTurnDriver(ctx,queue,{timeoutSeconds:config.nativeTimeoutSeconds??1800,nativeMode:config.nativeMode??'inherit',directHost})
  driver.directChatHost=directHost
  const registration=ctx.llm.registerAdapter([DOT_PROVIDER],Object.assign(new class extends LlmAdapter {},driver))
  // Run before normal compaction listeners. Do not bypass any admitted hook:
  // only a valid direct request beneath the real destination pressure may proceed.
  ctx.on('agent/pre-step',async({agent,modelSelection,messages,step,signal},next)=>{
    if(modelSelection.provider!==DOT_PROVIDER||modelSelection.model!==DOT_DIRECT_ROUTE)return next()
    signal.throwIfAborted()
    try{await directHost.guardStep(agent,messages,step);signal.throwIfAborted()}
    catch(e){
      if(await directHost.rejectStep(agent,messages,e))return {kind:'reject'}
      throw e
    }
    return next()
  },{prepend:true})
  ctx.on('session/event',(session,event)=>{if(event.type==='turn/end')driver.cancelSession(session.id)})
  // Recheck claim and sandbox after native approval, directly before dispatch.
  ctx.on('tools/execute',async(exec,next)=>{await driver.authorizeExecution(exec);return next()})
  if(directHost){
    if(ctx.get('commands')){
      for(const [name,description,fn] of [['dot-chat-bind','Bind this idle local session to direct Dot Chat using the configured duration',agent=>directHost.bind(agent)],['dot-chat-unbind','Unbind direct Dot chat from this session',agent=>directHost.unbind(agent)]])ctx.commands.register({name,description,async handler({agent,rawInput,signal}){try{signal.throwIfAborted();if(rawInput?.trim())throw Error('No arguments');return {kind:'success',text:JSON.stringify(await fn(agent))}}catch(e){return {kind:'error',text:String(e.message)}}}})
    }
    ctx.inject(['connection'],scope=>{scope.effect(()=>registerDirectChatTransport(scope.connection,directHost,id=>ctx.get('agents')?.get(id)),'Local explicit Dot Chat binding')})
  }
  ctx.effect(()=>()=>{registration();void driver.dispose().finally(()=>directHost?.dispose())},'Dispose Dot Chat turn driver')
  return driver
}

// Cordis considers a returned object from an injection callback its lifecycle
// resource. Returning the driver (which has dispose()) can unload its route
// immediately. Register inside the injected scope; do not return the driver.
export function mountTurnDriverWhenAvailable(ctx,queue,config,getBindingDuration){
  if(config.dotChatPreview!==false&&config.autoDelegate!==false){
    ctx.inject(['llm'],scope=>{mountTurnDriver(scope,queue,config,getBindingDuration)})
  }
}

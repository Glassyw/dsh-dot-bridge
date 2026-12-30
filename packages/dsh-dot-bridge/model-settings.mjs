import * as fs from 'node:fs/promises'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {CONTROL_SESSION,CONTROL_DIRECTORY,CONTROL_CONSTRAINTS,CONTROL_OBJECTIVES,DEFAULT_PREFERENCE,INITIAL_CATALOG,parsePreference,allowedPreference,catalog} from './model-protocol.mjs'
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const DIGEST=/^[0-9a-f]{64}$/
const TERMINAL=new Set(['succeeded','failed','cancelled'])
const initial=()=>({version:1,models:INITIAL_CATALOG,source:'bundled',observedAt:'2026-12-29T08:58:00.000Z',preference:DEFAULT_PREFERENCE,job:null,lastTest:null,lastRefresh:null})
function checkedRef(ref){
 if(!ref||!UUID.test(ref.id)||!DIGEST.test(ref.digest)||!Object.hasOwn(CONTROL_OBJECTIVES,ref.kind)||!Number.isFinite(ref.submittedAt))throw Error('Invalid control reference')
 parsePreference(ref.preference)
 return ref
}
async function jsonRead(file){
 try{const s=await fs.lstat(file);if(!s.isFile()||s.isSymbolicLink()||s.size>64000)throw Error('Invalid model settings file');return JSON.parse(await fs.readFile(file,'utf8'))}
 catch(e){if(e.code==='ENOENT')return initial();throw e}
}
async function save(file,obj){
 const temp=file+'.'+randomUUID()+'.tmp'
 await fs.writeFile(temp,JSON.stringify(obj),{flag:'wx',mode:0o600})
 try{await fs.rename(temp,file)}finally{await fs.unlink(temp).catch(()=>{})}
}
function selectionResult(v,ref){
 const {model,effort}=parsePreference(ref.preference)
 if(!v||Object.keys(v).sort().join(',')!=='answer,effort,kind,model'||v.kind!=='model-test-v1'||v.model!==model||v.effort!==effort||v.answer!=='42')throw Error('Invalid model test result')
 return {preference:ref.preference,state:'passed',at:new Date().toISOString()}
}
export function createModelSettings({queue,connectionStatus=async()=>({state:'running'}),enabled=true}){
 const file=path.join(queue.root,'model-settings.json'),scope={sessionId:CONTROL_SESSION,workspace:path.join(queue.root,CONTROL_DIRECTORY)}
 let chain=Promise.resolve()
 const serial=fn=>{const result=chain.then(fn,fn);chain=result.catch(()=>{});return result}
 async function load(){
  await fs.mkdir(queue.root,{recursive:true,mode:0o700})
  if(await fs.realpath(queue.root)!==queue.root)throw Error('Invalid bridge root')
  const s=await jsonRead(file)
  if(s.version!==1||!['bundled','dot'].includes(s.source)||!Number.isFinite(Date.parse(s.observedAt)))throw Error('Invalid model settings')
  s.models=catalog(s.models);parsePreference(s.preference)
  if(s.job)checkedRef(s.job)
  return s
 }
 async function sync(s){
  if(!s.job)return null
  const ref=checkedRef(s.job)
  const q=await queue.inspect(ref.id,scope)
  if(q.digest!==ref.digest||q.policy.controlKind!==ref.kind||q.policy.workerPreference!==ref.preference||q.request.objective!==CONTROL_OBJECTIVES[ref.kind])throw Error('Control job identity mismatch')
  if(!TERMINAL.has(q.state))return {kind:ref.kind,state:q.state,submittedAt:ref.submittedAt,preference:ref.preference}
  const at=q.result?.finishedAt??new Date().toISOString()
  if(q.state==='succeeded'){
   try{
    const v=JSON.parse(q.result.summary)
    if(ref.kind==='model-catalog-v1'){
     if(!v||Object.keys(v).sort().join(',')!=='kind,models'||v.kind!==ref.kind)throw Error('Invalid catalog response')
     s.models=catalog(v.models);s.source='dot';s.observedAt=at;s.lastRefresh={state:'passed',at}
    }else{s.lastTest={...selectionResult(v,ref),at}}
   }catch{
    if(ref.kind==='model-catalog-v1')s.lastRefresh={state:'invalid-result',at}
    else s.lastTest={state:'invalid-result',at,preference:ref.preference}
   }
  }else{
   let reason=q.state
   if(q.state==='failed')try{
    const v=JSON.parse(q.result.summary)
    if(v?.kind===ref.kind&&['unavailable','failed','wrong-answer','cancelled'].includes(v.reason))reason=v.reason
   }catch{}
   if(ref.kind==='model-catalog-v1')s.lastRefresh={state:reason,at}
   else s.lastTest={state:reason,at,preference:ref.preference}
  }
  s.job=null;await save(file,s)
  return null
 }
 const view=(s,pending)=>({models:s.models,source:s.source,observedAt:s.observedAt,preference:s.preference,selectionAvailable:s.models.some(m=>m.id===parsePreference(s.preference).model&&m.efforts.includes(parsePreference(s.preference).effort)),pending,lastTest:s.lastTest,lastRefresh:s.lastRefresh,enabled})
 async function status(){const s=await load();return view(s,await sync(s))}
 async function submit(kind,preference){
  if(!enabled)throw Error('Native Dot delegation disabled')
  const s=await load(),pending=await sync(s)
  if(pending)throw Error('A model control request is already pending')
  const connection=await connectionStatus()
  if(!['running','external'].includes(connection.state))throw Error('Bridge connection is not running')
  const worker=kind==='model-test-v1'?allowedPreference(preference,s.models):DEFAULT_PREFERENCE
  await fs.mkdir(scope.workspace,{recursive:true,mode:0o700})
  if(await fs.realpath(scope.workspace)!==scope.workspace)throw Error('Invalid model control directory')
  let ref
  const job=await queue.delegate(scope,{objective:CONTROL_OBJECTIVES[kind],constraints:CONTROL_CONSTRAINTS,mode:'read-only',maxAgents:1,workerPreference:worker,controlKind:kind},async id=>{
   const draft=await queue.inspect(id,scope)
   ref={id,digest:draft.digest,kind,preference:worker,submittedAt:Date.now()}
   s.job=ref;await save(file,s)
  })
  if(job.id!==ref.id||job.requestSha256!==ref.digest)throw Error('Control job identity mismatch')
  return view(s,{kind,state:'approved',submittedAt:ref.submittedAt,preference:worker})
 }
 return {
  status:()=>serial(status),
  getPreference:()=>serial(async()=>{const s=await load();await sync(s);return allowedPreference(s.preference,s.models)}),
  savePreference:preference=>serial(async()=>{const s=await load(),pending=await sync(s);s.preference=allowedPreference(preference,s.models);await save(file,s);return view(s,pending)}),
  refresh:()=>serial(()=>submit('model-catalog-v1',DEFAULT_PREFERENCE)),
  test:preference=>serial(()=>submit('model-test-v1',preference)),
  cancel:()=>serial(async()=>{const s=await load();if(!s.job)return view(s,null);const pending=await sync(s);if(!pending)return view(s,null);await queue.cancel(s.job.id,scope);return view(s,await sync(s))})
 }
}

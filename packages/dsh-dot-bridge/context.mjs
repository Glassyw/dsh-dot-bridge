import * as fs from 'node:fs/promises'
import path from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[a-f0-9]{12}$/
const SHA=/^[a-f0-9]{64}$/
const LIMIT=24000, AGE=24*3600*1000
const hash=raw=>createHash('sha256').update(raw).digest('hex')
function refCheck(ref){
  if(!ref||typeof ref!=='object'||Array.isArray(ref)||Object.keys(ref).sort().join(',')!=='id,sha256'||typeof ref.id!=='string'||typeof ref.sha256!=='string'||!UUID.test(ref.id)||!SHA.test(ref.sha256))throw new Error('Invalid context reference')
  return ref
}
async function directory(root){
  // Queue root is owner configured; context storage is not a workspace file reader.
  const parent=await fs.realpath(root)
  const dir=path.join(parent,'context-v1')
  await fs.mkdir(dir,{mode:0o700})
    .catch(e=>{if(e.code!=='EEXIST')throw e})
  const stat=await fs.lstat(dir)
  if(!stat.isDirectory()||stat.isSymbolicLink()||await fs.realpath(dir)!==dir)throw new Error('Invalid context store')
  return dir
}
export async function publishContext(root,scope,{title,text}){
  if(typeof title!=='string'||!title.trim()||title.length>160||typeof text!=='string'||!text.trim()||Buffer.byteLength(text)>LIMIT)throw new Error('Select a title and at most 24000 UTF-8 bytes of relevant non-secret context')
  if(typeof scope.sessionId!=='string'||!scope.sessionId||scope.sessionId.length>512||!path.isAbsolute(scope.workspace))throw new Error('Invalid context scope')
  const id=randomUUID(),dir=await directory(root)
  const value={version:1,id,sessionId:scope.sessionId,workspace:scope.workspace,title,text,createdAt:new Date().toISOString()}
  const raw=JSON.stringify(value)+'\n',tmp=path.join(dir,'.tmp-'+randomUUID()),dest=path.join(dir,id+'.json')
  await fs.writeFile(tmp,raw,{flag:'wx',mode:0o600})
  try{await fs.link(tmp,dest)}finally{await fs.unlink(tmp)}
  return {id,sha256:hash(raw),title,bytes:Buffer.byteLength(text),directive:'DOT_CONTEXT '+id+' '+hash(raw)}
}
export async function readContext(root,scope,ref,{fresh=false}={}){
  refCheck(ref)
  const dir=await directory(root),file=path.join(dir,ref.id+'.json')
  const stat=await fs.lstat(file)
  if(!stat.isFile()||stat.isSymbolicLink()||stat.size>160000||await fs.realpath(file)!==file)throw new Error('Invalid context record')
  const raw=await fs.readFile(file,'utf8')
  if(Buffer.byteLength(raw)>160000||hash(raw)!==ref.sha256)throw new Error('Context digest mismatch')
  const v=JSON.parse(raw)
  if(v.version!==1||v.id!==ref.id||v.sessionId!==scope.sessionId||v.workspace!==scope.workspace)throw new Error('Context belongs to another session or workspace')
  const created=Date.parse(v.createdAt)
  if(!Number.isFinite(created)||created>Date.now()+60000||(fresh&&Date.now()-created>AGE))throw new Error('Context snapshot expired or invalid')
  if(typeof v.title!=='string'||!v.title.trim()||v.title.length>160||typeof v.text!=='string'||!v.text.trim()||Buffer.byteLength(v.text)>LIMIT)throw new Error('Invalid context content')
  return {id:v.id,sha256:ref.sha256,title:v.title,text:v.text,createdAt:v.createdAt}
}
const objectiveCheck=objective=>{
  if(typeof objective!=='string'||!objective.trim()||objective.length>16000)throw new Error('Dot subagent objective must contain 1-16000 characters.')
  return objective
}
const ownKeys=(v,keys)=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).sort().join(',')===keys
export function splitContextDirective(task){
  if(typeof task!=='string'||!task.trim()||task.length>48000)throw new Error('Invalid or oversized Dot subagent prompt')
  const firstNewline=task.indexOf('\n')
  const first=(firstNewline<0?task:task.slice(0,firstNewline)).replace(/\r$/,'')
  if(first==='DOT_TASK_V1'){
    let value
    try{value=JSON.parse(task.slice(firstNewline+1))}catch{throw new Error('DOT_TASK_V1 requires a JSON object with objective and context')}
    if(!ownKeys(value,'context,objective')||!ownKeys(value.context,'text,title'))throw new Error('DOT_TASK_V1 requires exactly objective and context {title,text}')
    const objective=objectiveCheck(value.objective),{title,text}=value.context
    if(typeof title!=='string'||!title.trim()||title.length>160||typeof text!=='string'||!text.trim()||Buffer.byteLength(text)>LIMIT)throw new Error('Select a title and at most 24000 UTF-8 bytes of relevant non-secret context')
    return {objective,inlineContext:{title,text}}
  }
  if(first.startsWith('DOT_TASK_V1'))throw new Error('Use DOT_TASK_V1 alone on the first line')
  const lines=task.split(/\r?\n/)
  if(!lines[0].startsWith('DOT_CONTEXT'))return {objective:objectiveCheck(task)}
  const m=/^DOT_CONTEXT ([a-f0-9-]{36}) ([a-f0-9]{64})$/.exec(lines[0])
  if(!m||!lines.slice(1).join('\n').trim())throw new Error('Use the exact context directive followed by a standalone task')
  const contextRef=refCheck({id:m[1],sha256:m[2]})
  return {objective:objectiveCheck(lines.slice(1).join('\n')),contextRef}
}
export {refCheck}

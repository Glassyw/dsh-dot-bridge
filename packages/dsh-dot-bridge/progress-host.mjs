// Read-only owner-local progress transport, scoped to exact live session and workspace.
import {localSettingsRequest} from './settings-host.mjs'
import {sessionScope,canonicalWorkspace} from './project-queue.mjs'
const method='dsh-dot-bridge/progress'
export function registerProgressTransport(connection,queue,agentFor,headerFor=async()=>undefined){
 return connection.fetch.register({path:'/api/'+method,methods:['POST'],requestBody:'buffered',async fetch(req){
   if(!localSettingsRequest(req))return new Response('Local owner only',{status:403})
   if(req.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json')return new Response('JSON required',{status:415})
   let p;try{const raw=await req.text();if(raw.length>4096)throw Error();p=JSON.parse(raw)}catch{return new Response('Invalid request',{status:400})}
   if(!p||Object.keys(p).sort().join(',')!=='method,payload,rpcId,type'||p.type!=='client-request'||p.method!==method||typeof p.rpcId!=='string'||p.rpcId.length>256||!p.payload||Object.keys(p.payload).join(',')!=='sessionId'||typeof p.payload.sessionId!=='string'||p.payload.sessionId.length>512)return new Response('Invalid envelope',{status:400})
   let result
   try{
     req.signal.throwIfAborted()
     const id=p.payload.sessionId
     const agent=agentFor(id)
     let scope
     if(agent){
       if(agent.session?.id!==id)throw Error()
       scope=await sessionScope(agent)
     }else{
       // Viewing old conversations must not start a model or resume a session.
       // A durable owner-local header can only show records in its original canonical workspace.
       const header=await headerFor(id,req.signal)
       if(header?.id!==id||typeof header.cwd!=='string')throw Error()
       scope={sessionId:id,workspace:await canonicalWorkspace(header.cwd)}
     }
     result={ok:true,value:await queue.progressList(scope)}
   }catch{result={ok:false,error:{code:'dsh-dot-bridge/progress',message:'Current local session unavailable',details:{}}}}
   return Response.json({type:'server-response',rpcId:p.rpcId,result},{headers:{'Cache-Control':'no-store'}})
 }})
}

import {safeBindingFailure} from './direct-chat.mjs'
import {localSettingsRequest} from './settings-host.mjs'
const prefix='dsh-dot-bridge/chat-'
export function registerDirectChatTransport(connection,host,agentFor){
  const disposers=[]
  try{
    for(const action of ['status','bind','unbind']){
      const method=prefix+action
      disposers.push(connection.fetch.register({path:'/api/'+method,methods:['POST'],requestBody:'buffered',async fetch(req){
        if(!localSettingsRequest(req))return new Response('Local owner only',{status:403})
        if(req.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json')return new Response('JSON required',{status:415})
        let p;try{const raw=await req.text();if(raw.length>4096)throw Error();p=JSON.parse(raw)}catch{return new Response('Invalid request',{status:400})}
        if(!p||Object.keys(p).sort().join(',')!=='method,payload,rpcId,type'||p.type!=='client-request'||p.method!==method||typeof p.rpcId!=='string'||p.rpcId.length>256||!p.payload||Object.keys(p.payload).join(',')!=='sessionId'||typeof p.payload.sessionId!=='string'||p.payload.sessionId.length>512)return new Response('Invalid envelope',{status:400})
        let result
        try{
          req.signal.throwIfAborted()
          const agent=agentFor(p.payload.sessionId)
          if(!agent||agent.session?.id!==p.payload.sessionId){
            if(action==='status')result={ok:true,value:{bound:false,canBind:false,reason:'session-unavailable'}}
            else result={ok:false,error:{code:'dsh-dot-bridge/chat',message:'Current live session required',details:{reason:'session-unavailable'}}}
          }else result={ok:true,value:await host[action](agent)}
        }catch(e){result={ok:false,error:{code:'dsh-dot-bridge/chat',message:'Dot Chat binding preflight failed.',details:safeBindingFailure(e)}}}
        return Response.json({type:'server-response',rpcId:p.rpcId,result},{headers:{'Cache-Control':'no-store'}})
      }}))
    }
  }catch(e){for(const d of disposers.reverse())void d();throw e}
  return async()=>{for(const d of disposers.reverse())await d()}
}

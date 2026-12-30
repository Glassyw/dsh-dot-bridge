import { createServer } from 'node:http'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import { createBridgeContract } from './rpc.mjs'
import {ProjectQueue} from './project-queue.mjs'
import {EncryptedSubscriptionStore} from './subscription-store.mjs'
import {timingSafeEqual} from 'node:crypto'
const QUEUE_ID='dsh', OWNER='private-personal-tunnel'
function safeEqual(a,b){if(typeof a!=='string'||typeof b!=='string')return false;const A=Buffer.from(a),B=Buffer.from(b);return A.length===B.length&&timingSafeEqual(A,B)}
import { OfficialOrigins,sendVerified } from './egress.mjs'
export async function createService({root,key,accessToken,port=0,transport=sendVerified,origins=new OfficialOrigins(),poll=false}){
  if(!path.isAbsolute(root))throw new Error('An absolute isolated demo runtime folder is required')
  if(typeof accessToken!=='string'||accessToken.length<32)throw new Error('Local tunnel authentication token required')
  const queue=new ProjectQueue(root)
  await queue.base.open()
  const store=await new EncryptedSubscriptionStore(path.join(root,'subscriptions'),key).open()
  const bridge=createBridgeContract({queue,queueId:QUEUE_ID,ownerPrincipal:OWNER,allowedOrigins:origins,sendVerified:transport,subscriptionStore:store})
  const server=createServer(async(req,res)=>{
    const send=(status,payload)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(payload===undefined?'':JSON.stringify(payload))}
    // Only loopback peers and fixed loopback host; no browser-originated cross-site calls.
    const actual=server.address().port
    if(req.socket.remoteAddress!=='127.0.0.1'||!['127.0.0.1:'+actual,'localhost:'+actual].includes(req.headers.host)||req.headers.origin&&!['http://127.0.0.1:'+actual,'http://localhost:'+actual].includes(req.headers.origin)){return send(403,{error:'Local endpoint only'})}
    if(req.url==='/healthz'&&req.method==='GET')return send(200,{ready:true,subscriptions:store.activeCount()})
    if(req.url!=='/mcp')return send(404,{error:'Not found'})
    if(!safeEqual(req.headers['x-dsh-bridge-key'],accessToken))return send(401,{error:'Local tunnel authentication required'})
    if(req.method!=='POST')return send(405,{error:'POST only'})
    if(!String(req.headers['content-type']||'').includes('application/json'))return send(415,{error:'JSON required'})
    try{
      const chunks=[];let n=0
      for await(const chunk of req){n+=chunk.length;if(n>128*1024){send(413,{error:'Request too large'});return}chunks.push(chunk)}
      const m=JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if(m?.jsonrpc==='2.0'&&typeof m.method==='string'&&m.id===undefined){res.writeHead(202);return res.end()}
      if(m?.method==='server/discover')return send(200,{jsonrpc:'2.0',id:m.id,result:{resultType:'complete',supportedVersions:['2026-07-28'],capabilities:{tools:{},events:{}}}})
      if(m?.method==='ping')return send(200,{jsonrpc:'2.0',id:m.id,result:{}})
      const a=await bridge.handle(m,OWNER)
      if(m?.method==='initialize'&&a.result&&['2025-03-26','2025-06-18','2025-11-25'].includes(m.params?.protocolVersion))a.result.protocolVersion=m.params.protocolVersion
      return send(200,a)
    }catch{return send(400,{error:'Invalid MCP request'})}
  })
  server.requestTimeout=15000;server.headersTimeout=5000
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve)})
  const base='http://127.0.0.1:'+server.address().port
  let timer,running=false
  // Bounded at-least-once delivery. Stop once accepted or a permanent error; stable event IDs across retries.
  const retries=new Map()
  async function tick(){
    if(running)return;running=true
    try{
      if(!store.activeCount())return
      for(const id of await queue.approvedIds()){
        const previous=retries.get(id)||{attempts:0,last:0,done:false}
        if(previous.done||previous.attempts>=8||Date.now()-previous.last<Math.min(60000,1000*2**previous.attempts))continue
        const r=await bridge.publishApproved(id)
        if(!r.length)continue
        const permanent=r.every(x=>x.accepted||x.status===410||x.status===413)
        retries.set(id,{attempts:previous.attempts+1,last:Date.now(),done:permanent})
        console.log('Approved event delivery',id,r.map(x=>({status:x.status,accepted:x.accepted})))
      }
    }finally{running=false}
  }
  if(poll){timer=setInterval(()=>{tick().catch(()=>console.error('Bridge event delivery failed closed'))},2000);timer.unref()}
  return {base,queue,store,bridge,tick,close:async()=>{if(timer)clearInterval(timer);await new Promise(resolve=>server.close(resolve))}}
}
if(process.argv[1]&&path.resolve(process.argv[1])===path.resolve(import.meta.filename)){
  const root=process.argv[2],key=Buffer.from(process.env.DOT_BRIDGE_STORAGE_KEY||'','base64'),accessToken=process.env.DOT_BRIDGE_LOCAL_TOKEN
  const port=Number(process.argv[3]||0)
  if(key.length!==32||!root){console.error('Local bridge requires isolated root and DPAPI-protected storage key');process.exit(1)}
  const s=await createService({root,key,accessToken,port,poll:true})
  await fs.writeFile(path.join(root,'service.url'),s.base)
  console.log('Authenticated local private MCP task queue listening:',s.base+'/mcp')
  process.on('SIGINT',async()=>{await s.close();process.exit(0)})
  process.on('SIGTERM',async()=>{await s.close();process.exit(0)})
}

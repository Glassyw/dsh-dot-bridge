import * as dns from 'node:dns/promises'
import {request as httpsRequest} from 'node:https'
import {BlockList,isIP} from 'node:net'
const blocked=new BlockList()
for(const [addr,bits] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.88.99.0',24],['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4]])blocked.addSubnet(addr,bits,'ipv4')
export function allowedOrigin(value){
  try{const u=new URL(value);return u.protocol==='https:'&&(!u.port||u.port==='443')&&!u.username&&!u.password&&!isIP(u.hostname)&&/^(?:[a-z0-9-]+\.)*(?:openai\.com|chatgpt\.com)$/i.test(u.hostname)}catch{return false}
}
export function publicIPv4(addr){return isIP(addr)===4&&!blocked.check(addr,'ipv4')}
export class OfficialOrigins extends Set { has(value){return allowedOrigin(value)} }
// Only known OpenAI/ChatGPT TLS origins, pinned IPv4 after DNS resolution, no proxy/redirect.
export async function sendVerified(url,req){
  const u=new URL(url)
  if(!allowedOrigin(u.origin)||u.hash||u.username||u.password)throw new Error('Callback origin not permitted')
  const entries=await Promise.race([dns.lookup(u.hostname,{family:4,all:true}),new Promise((_,rej)=>{const t=setTimeout(()=>rej(new Error('DNS timeout')),4000);t.unref()})])
  if(!entries.length||entries.some(e=>!publicIPv4(e.address)))throw new Error('Callback address not public')
  const address=entries[0].address
  return new Promise((resolve,reject)=>{
    const r=httpsRequest(u,{method:'POST',agent:false,family:4,servername:u.hostname,rejectUnauthorized:true,headers:{...req.headers,'content-length':Buffer.byteLength(req.body)},lookup:(host,opts,cb)=>{
      if(host!==u.hostname)return cb(new Error('Unexpected hostname'))
      if(opts.all)return cb(null,[{address,family:4}])
      cb(null,address,4)
    }},res=>{
      const status=res.statusCode
      if(status>=300&&status<400){res.resume();return reject(new Error('Redirect refused'))}
      let body='';res.setEncoding('utf8')
      res.on('data',data=>{body+=data;if(body.length>8192)r.destroy(new Error('Oversized callback response'))})
      res.on('end',()=>{let json;try{json=JSON.parse(body)}catch{};resolve({status,json})})
      res.on('error',reject)
    })
    const timer=setTimeout(()=>r.destroy(new Error('Callback timeout')),10000)
    timer.unref();r.on('close',()=>clearTimeout(timer));r.on('error',reject);r.end(req.body)
  })
}

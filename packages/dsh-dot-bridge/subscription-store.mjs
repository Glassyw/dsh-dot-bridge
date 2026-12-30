import * as fs from 'node:fs/promises'
import path from 'node:path'
import {randomBytes,createCipheriv,createDecipheriv} from 'node:crypto'
const SUBID=/^sub_[a-f0-9]{64}$/
// Subscriptions encrypted with an independent stable 32-byte storage key.
// The launcher retrieves this key from Windows DPAPI, never writes it plaintext.
export class EncryptedSubscriptionStore {
  constructor(root,key){
    if(!Buffer.isBuffer(key)||key.length!==32)throw new Error('32-byte storage key required')
    this.root=root;this.key=key;this.map=new Map()
  }
  async open(){
    await fs.mkdir(this.root,{recursive:true})
    const st=await fs.lstat(this.root);if(!st.isDirectory()||st.isSymbolicLink())throw new Error('Invalid subscription directory')
    for(const e of await fs.readdir(this.root,{withFileTypes:true})){
      if(!e.isFile()||!SUBID.test(e.name.replace(/\.enc$/,''))||!e.name.endsWith('.enc'))continue
      const id=e.name.slice(0,-4)
      const data=await fs.readFile(path.join(this.root,e.name))
      if(data.length>16384||data.length<28)throw new Error('Invalid encrypted record')
      const d=createDecipheriv('aes-256-gcm',this.key,data.subarray(0,12));d.setAAD(Buffer.from(id));d.setAuthTag(data.subarray(12,28))
      const v=JSON.parse(Buffer.concat([d.update(data.subarray(28)),d.final()]).toString('utf8'))
      if(v.id!==id)throw new Error('Invalid encrypted identity')
      this.map.set(id,v)
    }
    return this
  }
  async set(id,value){
    if(!SUBID.test(id)||value.id!==id)throw new Error('Invalid subscription id')
    const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',this.key,nonce);cipher.setAAD(Buffer.from(id))
    const encrypted=Buffer.concat([cipher.update(JSON.stringify(value)),cipher.final()])
    const tmp=path.join(this.root,'.tmp-'+randomBytes(16).toString('hex'))
    const target=path.join(this.root,id+'.enc')
    await fs.writeFile(tmp,Buffer.concat([nonce,cipher.getAuthTag(),encrypted]),{flag:'wx',mode:0o600})
    try { await fs.rename(tmp,target) } catch(e){await fs.unlink(tmp).catch(()=>{});throw e}
    this.map.set(id,value)
  }
  async delete(id){
    if(!SUBID.test(id))throw new Error('Invalid subscription id')
    await fs.unlink(path.join(this.root,id+'.enc')).catch(e=>{if(e.code!=='ENOENT')throw e})
    this.map.delete(id)
  }
  values(){return this.map.values()}
  activeCount(){return [...this.map.values()].filter(s=>s.expires>Date.now()).length}
}

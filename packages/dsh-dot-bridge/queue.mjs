import * as fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const MAX_BYTES = 64 * 1024
const sha = (s) => createHash('sha256').update(s).digest('hex')
const now = () => new Date().toISOString()
function bounded(value, name, max = 16000) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`${name} must have 1–${max} characters`)
  return value
}
function idOf(id) {
  if (typeof id !== 'string' || !UUID.test(id)) throw new Error('Invalid job UUID')
  return id
}
async function readJSON(file, optional = false) {
  try {
    const stat = await fs.lstat(file)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_BYTES) throw new Error('Invalid queue record')
    const raw = await fs.readFile(file, 'utf8')
    if (Buffer.byteLength(raw) > MAX_BYTES) throw new Error('Queue record too large')
    return { raw, value: JSON.parse(raw) }
  } catch (err) {
    if (optional && err.code === 'ENOENT') return null
    throw err
  }
}
async function writeNew(file, value) {
  const raw = JSON.stringify(value, null, 2) + '\n'
  if (Buffer.byteLength(raw) > MAX_BYTES) throw new Error('Queue record too large')
  const temp = path.join(path.dirname(file), '.tmp-' + randomUUID())
  await fs.writeFile(temp, raw, { flag: 'wx', mode: 0o600 })
  try {
    // Atomic create without replacing an existing immutable record.
    await fs.link(temp, file)
  } finally {
    await fs.unlink(temp)
  }
}
export class DotQueue {
  constructor(root) {
    if (!path.isAbsolute(root)) throw new Error('queueDir must be an absolute path')
    this.root = path.resolve(root)
  }
  async open() {
    await fs.mkdir(this.root, { recursive: true, mode: 0o700 })
    const stat = await fs.lstat(this.root)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Queue directory cannot be a symlink')
    return fs.realpath(this.root)
  }
  async dir(id) {
    const root = await this.open()
    const folder = path.join(root, idOf(id))
    const stat = await fs.lstat(folder)
    if (!stat.isDirectory() || stat.isSymbolicLink() || path.dirname(await fs.realpath(folder)) !== root) throw new Error('Invalid job folder')
    return folder
  }
  async create(sessionId, objective, constraints) {
    bounded(sessionId, 'sessionId', 512); bounded(objective, 'objective'); bounded(constraints, 'constraints', 8000)
    const root = await this.open()
    const id = randomUUID()
    const folder = path.join(root, id)
    await fs.mkdir(folder, { mode: 0o700 })
    const request = { version: 1, id, sessionId, objective, constraints, createdAt: now() }
    await writeNew(path.join(folder, 'request.json'), request)
    return { id, state: 'draft', request, approvalCommand: '/dot-approve ' + id }
  }
  async inspect(id, sessionId) {
    const folder = await this.dir(id)
    const req = await readJSON(path.join(folder, 'request.json'))
    const request = req.value
    if (request.version !== 1 || request.id !== id || typeof request.sessionId !== 'string') throw new Error('Invalid request envelope')
    if (sessionId !== undefined && request.sessionId !== sessionId) throw new Error('Job belongs to a different DSH session')
    bounded(request.objective,'objective'); bounded(request.constraints,'constraints',8000)
    const digest = sha(req.raw)
    const [approval, claim, cancel, result] = await Promise.all(['approval','claim','cancel','result'].map((s)=>readJSON(path.join(folder,s+'.json'), true)))
    for (const record of [approval,claim,cancel,result]) {
      if (record && (record.value.id !== id || record.value.requestSha256 !== digest)) throw new Error('Queue record digest mismatch')
    }
    if ((claim && !approval) || (result && !claim)) throw new Error('Invalid state transition')
    if (result && !['succeeded','failed'].includes(result.value.outcome)) throw new Error('Invalid result outcome')
    return { folder, request, digest, approval: approval?.value, claim: claim?.value, cancel: cancel?.value, result: result?.value,
      state: cancel ? 'cancelled' : result ? result.value.outcome : claim ? 'claimed' : approval ? 'approved' : 'draft' }
  }
  async status(id, sessionId) {
    const {request,digest,state,result} = await this.inspect(id,sessionId)
    return { id, requestSha256:digest, state, ...(state === 'succeeded' || state === 'failed' ? { result: { outcome:result.outcome, summary:result.summary }} : {}), sessionId:request.sessionId }
  }
  async approve(id, sessionId, source='manual') {
    if(!['manual','standing-local-v1'].includes(source))throw new Error('Invalid approval source')
    const s = await this.inspect(id, sessionId)
    if(s.state === 'approved') return this.status(id,sessionId)
    if(s.state !== 'draft') throw new Error('Only a draft may be approved')
    await writeNew(path.join(s.folder, 'approval.json'), { version: 1, id, requestSha256:s.digest, sessionId, approvedAt:now(), source })
    return this.status(id,sessionId)
  }
  async cancel(id, sessionId) {
    const s = await this.inspect(id,sessionId)
    if(s.state === 'cancelled') return this.status(id,sessionId)
    if(s.state === 'succeeded'||s.state === 'failed') throw new Error('Completed tasks cannot be cancelled')
    await writeNew(path.join(s.folder,'cancel.json'),{version:1,id,requestSha256:s.digest,cancelledAt:now()})
    return this.status(id,sessionId)
  }
  async claim(id, worker) {
    bounded(worker,'worker',128)
    const s = await this.inspect(id)
    if(s.state !== 'approved') throw new Error('Job is not approved or already claimed')
    await writeNew(path.join(s.folder,'claim.json'),{version:1,id,requestSha256:s.digest,worker,claimedAt:now()})
    const confirmed = await this.inspect(id)
    if(confirmed.state !== 'claimed') throw new Error('Job was cancelled before claim settled')
    return { id, requestSha256:s.digest, request:s.request, worker }
  }
  // Small immutable, claim-bound user-visible status summaries. No raw tool payloads or internal reasoning.
  async reportProgress(id,worker,seq,phase,summary) {
    bounded(worker,'worker',128);bounded(summary,'progress summary',600)
    if(Buffer.byteLength(summary,'utf8')>1200||/[\u0000-\u0008\u000b-\u001f\u007f]/.test(summary)||!['plan','read','implement','test','verify','blocked','summary'].includes(phase)||!Number.isInteger(seq)||seq<1||seq>64)throw Error('Invalid progress')
    const s=await this.inspect(id)
    if(s.state!=='claimed'||s.claim.worker!==worker)throw Error('No active claim by this worker')
    const file=path.join(s.folder,'progress-'+String(seq).padStart(2,'0')+'.json')
    const existing=await readJSON(file,true)
    if(existing){
      const p=existing.value
      if(p.id!==id||p.requestSha256!==s.digest||p.worker!==worker||p.seq!==seq||p.phase!==phase||p.text!==summary)throw Error('Progress sequence already used')
      return {id,seq,accepted:true}
    }
    await writeNew(file,{version:1,id,requestSha256:s.digest,worker,seq,phase,text:summary,at:now()})
    const again=await this.inspect(id)
    if(again.state!=='claimed'||again.claim.worker!==worker)throw Error('Claim ended during progress report')
    return {id,seq,accepted:true}
  }
  async progressEvents(s) {
    if(!s.claim)return []
    const names=(await fs.readdir(s.folder)).filter(n=>/^progress-\d\d\.json$/.test(n)).sort()
    const out=[]
    const cutoff=s.cancel?.cancelledAt??s.result?.finishedAt
    for(const name of names){
      try{
        const {value:p}=await readJSON(path.join(s.folder,name))
        if(p.version!==1||p.id!==s.request.id||p.requestSha256!==s.digest||p.worker!==s.claim.worker||!Number.isInteger(p.seq)||p.seq<1||p.seq>64||name!=='progress-'+String(p.seq).padStart(2,'0')+'.json'||!['plan','read','implement','test','verify','blocked','summary'].includes(p.phase)||typeof p.text!=='string'||!p.text.trim()||Buffer.byteLength(p.text)>1200||!Number.isFinite(Date.parse(p.at))||p.at<s.claim.claimedAt||(cutoff&&p.at>cutoff))continue
        out.push({seq:p.seq,phase:p.phase,text:p.text,at:p.at})
      }catch{}
    }
    return out.sort((a,b)=>a.at.localeCompare(b.at)||a.seq-b.seq).slice(-24)
  }
  async finish(id, worker, outcome, summary) {
    bounded(worker,'worker',128); bounded(summary,'summary',28000)
    if(!['succeeded','failed'].includes(outcome)) throw new Error('Invalid outcome')
    const s = await this.inspect(id)
    if(s.state !== 'claimed' || s.claim.worker !== worker) throw new Error('No active claim by this worker')
    await writeNew(path.join(s.folder,'result.json'),{version:1,id,requestSha256:s.digest,worker,outcome,summary,finishedAt:now()})
    return this.status(id)
  }
}

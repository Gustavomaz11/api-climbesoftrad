import { randomUUID,createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { statfs,rename,unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable,Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
export const receiverRequest=async(config,path)=>{
  const response=await fetch(config.orthancUrl+path,{headers:{Authorization:'Basic '+Buffer.from(config.orthancUsername+':'+config.orthancPassword).toString('base64')},redirect:'error',signal:AbortSignal.timeout(120000)})
  if(!response.ok)throw new Error('RECEIVER_UNAVAILABLE')
  return response
}
export const pollReceiver=async(config,queue)=>{
  const result=await(await receiverRequest(config,`/changes?since=${queue.sequence}&limit=100`)).json()
  if(!Array.isArray(result.Changes)||!Number.isInteger(result.Last))throw new Error('RECEIVER_RESPONSE_INVALID')
  const jobs=result.Changes.filter(change=>change.ChangeType==='NewInstance').map(change=>({id:randomUUID(),orthancId:change.ID}))
  queue.checkpoint(result.Last,jobs)
}
export const spoolInstance=async(config,job,queue)=>{
  if(job.path)return
  const space=await statfs(config.dataDirectory)
  if(space.bavail*space.bsize<config.minFreeBytes)throw new Error('DISK_SPACE_LOW')
  const path=join(config.dataDirectory,job.id+'.dcm'),temporary=path+'.partial'
  const hash=createHash('sha256');let size=0
  const response=await receiverRequest(config,`/instances/${encodeURIComponent(job.orthanc_id)}/file`)
  const limiter=new Transform({transform(chunk,encoding,callback){size+=chunk.length;if(size>1024**3||space.bavail*space.bsize-size<config.minFreeBytes){callback(new Error('DISK_SPACE_LOW'));return}hash.update(chunk);callback(null,chunk)}})
  try{
    if(!response.body)throw new Error('RECEIVER_FILE_MISSING')
    await pipeline(Readable.fromWeb(response.body),limiter,createWriteStream(temporary,{flags:'w',mode:0o600}))
    await rename(temporary,path)
    queue.update(job.id,{path,size_bytes:size,sha256:hash.digest('hex')})
  }catch(error){await unlink(temporary).catch(()=>{});throw error}
}

import { open,stat } from 'node:fs/promises'
export const agentRequest=async(config,path,body)=>{
  const response=await fetch(config.apiUrl+'/dicom-agent'+path,{method:body===undefined?'GET':'POST',headers:{Authorization:'Bearer '+config.token,'Content-Type':'application/json'},...body===undefined?{}:{body:JSON.stringify(body)},redirect:'error',signal:AbortSignal.timeout(120000)})
  if(!response.ok)throw new Error(response.status===401?'AGENT_CREDENTIAL_REVOKED':`API_HTTP_${response.status}`)
  return response.json()
}
export const deliverJob=async(config,job,queue)=>{
  if(!job.path)throw new Error('SPOOL_REQUIRED')
  if((await stat(job.path)).size!==job.size_bytes)throw new Error('SPOOL_INTEGRITY_CHANGED')
  let session
  if(job.upload_id){try{session=await agentRequest(config,`/uploads/${job.upload_id}`)}catch(error){if(error.message!=='API_HTTP_404')throw error}}
  if(!session||['CANCELLED','EXPIRED'].includes(session.status)) {
    session=await agentRequest(config,'/uploads',{kind:'DICOM',unitId:config.unitId,hospitalIntake:config.source==='FOLDER',...(job.delivery_id?{deliveryId:job.delivery_id,deliveryFileId:job.id,deliveryTotal:job.delivery_total}:{}),name:job.id+'.dcm',contentType:'application/dicom',sizeBytes:job.size_bytes,sha256:job.sha256})
    queue.update(job.id,{upload_id:session.id,state:'UPLOADING'})
  }
  if(['PUBLISHED','AWAITING_REVIEW','FORWARDED'].includes(session.status)){queue.update(job.id,{state:'DELIVERED',delivered_at:Date.now(),error_code:null});return}
  if(['REJECTED','QUARANTINED'].includes(session.status)){queue.update(job.id,{state:'FAILED',error_code:'CLOUD_REVIEW_REQUIRED'});return}
  if(session.status!=='UPLOADING'){queue.update(job.id,{state:'VALIDATING',next_attempt_at:Date.now()+2000});return}
  const file=await open(job.path,'r')
  try{
    for(let number=1;number<=Math.ceil(job.size_bytes/session.partSize);number++){
      if(session.parts.some(part=>part.number===number))continue
      const offset=(number-1)*session.partSize,size=Math.min(session.partSize,job.size_bytes-offset),bytes=Buffer.alloc(size)
      if((await file.read(bytes,0,size,offset)).bytesRead!==size)throw new Error('SPOOL_INTEGRITY_CHANGED')
      const signed=await agentRequest(config,`/uploads/${session.id}/parts/${number}`,{})
      if(config.requireTls===true&&new URL(signed.url).protocol!=='https:')throw new Error('PART_HTTPS_REQUIRED')
      const response=await fetch(signed.url,{method:'PUT',body:bytes,redirect:'error',signal:AbortSignal.timeout(120000)})
      if(!response.ok)throw new Error('PART_UPLOAD_FAILED')
    }
    await agentRequest(config,`/uploads/${session.id}/complete`,{})
    queue.update(job.id,{state:'VALIDATING',next_attempt_at:Date.now()+2000,error_code:null})
  }finally{await file.close()}
}

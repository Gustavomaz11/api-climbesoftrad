import { mkdir,statfs,writeFile,rename } from 'node:fs/promises'
import { join } from 'node:path'
import { readConfig } from './config.mjs'
import { PersistentQueue } from './queue.mjs'
import { pollReceiver,receiverRequest } from './receiver.mjs'
import { agentRequest } from './upload-client.mjs'
import { pollFolder, releaseDeliveredCopies } from './folder.mjs'
import { TransferScheduler } from './transfer-scheduler.mjs'
import { access,unlink } from 'node:fs/promises'
const version='0.4.0'
const config=await readConfig()
await mkdir(config.dataDirectory,{recursive:true,mode:0o700})
const queue=new PersistentQueue(join(config.dataDirectory,'queue.sqlite'))
let stopping=false,errorCode,unsettled=0
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{stopping=true})
const heartbeat=async(diagnosticOnly=false)=>{
  const space=await statfs(config.dataDirectory),counts=queue.diagnostics()
  const diagnostic={version,pending:Number(counts.pending??0)+unsettled,failed:Number(counts.failed??0),freeBytes:Math.floor(space.bavail*space.bsize),...(errorCode?{errorCode}:{})}
  let fault
  try { await agentRequest(config,'/heartbeat',{...diagnostic,...diagnosticOnly?{diagnosticOnly:true}:{}}) }
  catch(error) { fault=error }
  if(!diagnosticOnly && (config.desktop || (config.routerInstallationId && !fault))){
    const temporary=join(config.dataDirectory,'status.json.tmp'),target=join(config.dataDirectory,'status.json')
    const status={...diagnostic,connectedAt:fault?null:new Date().toISOString()}
    if(config.desktop){
      status.online=!fault
      status.delivered=queue.deliveredCount()
      Object.assign(status,queue.desktopFailures())
      if(fault)status.errorCode=fault.message==='AGENT_CREDENTIAL_REVOKED'?fault.message:'API_UNAVAILABLE'
    }
    await writeFile(temporary,JSON.stringify(status),{mode:0o600});await rename(temporary,target)
  }
  if(fault)throw fault
  return diagnostic
}
if(process.argv.includes('--retry-failed'))queue.retryFailed(config.desktop)
if(process.argv.includes('--diagnose')){
  try{if(config.source==='FOLDER')await access(config.watchDirectory);else await receiverRequest(config,'/system');await heartbeat(true);process.stdout.write(JSON.stringify({version,source:config.source,...queue.diagnostics(),connected:true})+'\n')}
  finally{queue.close()}
}else{
  const transfers=new TransferScheduler(config,queue,{onError:code=>{errorCode=code}})
  let nextDiscovery=0,nextHeartbeat=0
  while(!stopping){
    try{
      if(Date.now()>=nextDiscovery){
        if(config.desktop){
          try { await unlink(join(config.dataDirectory,'retry.request')); queue.retryFailed(true) }
          catch(error){ if(error.code!=='ENOENT')throw error }
        }
        try{
          if(config.source==='FOLDER')unsettled=(await pollFolder(config,queue)).unsettled
          else await pollReceiver(config,queue)
        }catch{errorCode='SOURCE_UNAVAILABLE';if(config.source==='FOLDER')unsettled=Math.max(unsettled,1)}
        if(config.source==='FOLDER')queue.prepareDeliveries()
        if(config.desktop)await releaseDeliveredCopies(config.dataDirectory, queue)
        nextDiscovery=Date.now()+config.pollSeconds*1000
        nextHeartbeat=0
      }
      // Declare the full backlog before starting newly discovered files, then refresh while uploads run.
      if(Date.now()>=nextHeartbeat){await heartbeat();errorCode=undefined;nextHeartbeat=Date.now()+5000}
      transfers.startReady()
      await transfers.wait(Math.max(1,Math.min(1000,nextDiscovery-Date.now(),nextHeartbeat-Date.now())))
    }catch{process.stderr.write('INTEGRATION_UNAVAILABLE\n');await new Promise(resolve=>setTimeout(resolve,config.pollSeconds*1000))}
  }
  await transfers.settle()
  queue.close()
}

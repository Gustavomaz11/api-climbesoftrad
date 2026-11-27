import { readFile } from 'node:fs/promises'
import { resolve, relative, isAbsolute } from 'node:path'
import { readFileSync } from 'node:fs'
const allowedUrl=(value,allowLoopback=false)=>{
  const url=new URL(value)
  if(url.username||url.password||url.search||url.hash)throw new Error('INVALID_URL')
  if(url.protocol!=='https:' && !(url.protocol==='http:' && (allowLoopback||['localhost','127.0.0.1','[::1]'].includes(url.hostname))))throw new Error('HTTPS_REQUIRED')
  return url.toString().replace(/\/$/,'')
}
export const validateConfig=(config)=>{
  if(!/^[0-9a-f-]{36}$/i.test(config.unitId)||!config.dataDirectory)throw new Error('UNIT_CONFIG_REQUIRED')
  if(!/^[A-Za-z0-9_-]{43}$/.test(config.token))throw new Error('AGENT_TOKEN_REQUIRED')
  const source=config.source??'ORTHANC'
  if(!['FOLDER','ORTHANC'].includes(source))throw new Error('INVALID_SOURCE')
  const pollSeconds=config.pollSeconds??10,stableSeconds=config.stableSeconds??5
  const uploadConcurrency=config.uploadConcurrency??4
  if(!Number.isInteger(uploadConcurrency)||uploadConcurrency<1||uploadConcurrency>8)throw new Error('INVALID_UPLOAD_CONCURRENCY')
  config={...config,uploadConcurrency}
  if(!Number.isFinite(pollSeconds)||pollSeconds<1||pollSeconds>3600)throw new Error('INVALID_POLL_INTERVAL')
  if(!Number.isFinite(stableSeconds)||stableSeconds<1||stableSeconds>3600)throw new Error('INVALID_STABILITY_INTERVAL')
  const apiUrl=allowedUrl(config.apiUrl,config.localDevelopment===true)
  if(config.requireTls===true&&new URL(apiUrl).protocol!=='https:')throw new Error('HTTPS_REQUIRED')
  if(source==='FOLDER'){
    if(!config.watchDirectory)throw new Error('WATCH_DIRECTORY_REQUIRED')
    const watchDirectory=resolve(config.watchDirectory),dataDirectory=resolve(config.dataDirectory)
    const inside=relative(watchDirectory,dataDirectory)
    if(!inside||(!inside.startsWith('..')&&!isAbsolute(inside)))throw new Error('SPOOL_INSIDE_WATCH_DIRECTORY')
    return {...config,source,apiUrl,watchDirectory,dataDirectory,maxAttempts:config.maxAttempts??8,minFreeBytes:config.minFreeBytes??2*1024**3,pollSeconds,stableSeconds}
  }
  if(!config.orthancUsername||!config.orthancPassword)throw new Error('RECEIVER_CREDENTIALS_REQUIRED')
  const orthancUrl=allowedUrl(config.orthancUrl,true)
  if(config.localDevelopment!==true&&new URL(orthancUrl).protocol==='http:'&&!['localhost','127.0.0.1','receiver'].includes(new URL(orthancUrl).hostname))throw new Error('RECEIVER_TLS_REQUIRED')
  return {...config,source,apiUrl,orthancUrl,dataDirectory:resolve(config.dataDirectory),maxAttempts:config.maxAttempts??8,minFreeBytes:config.minFreeBytes??2*1024**3,pollSeconds,stableSeconds}
}
export const readConfig=async()=>validateConfig(JSON.parse(process.env.SOURAD_AGENT_CONFIG_STDIN==='1'?readFileSync(0,'utf8'):await readFile(process.env.SOURAD_AGENT_CONFIG??'config.json','utf8')))

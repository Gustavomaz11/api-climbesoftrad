import { spoolInstance } from './receiver.mjs'
import { deliverJob } from './upload-client.mjs'

// The launcher owns the queue mutex; in-flight IDs prevent duplicate work within this process.
export class TransferScheduler {
  constructor(config, queue, { spool = spoolInstance, deliver = deliverJob, onError = () => {} } = {}) {
    this.config = config
    this.queue = queue
    this.spool = spool
    this.deliver = deliver
    this.onError = onError
    this.active = new Map()
  }
  startReady() {
    while (this.active.size < this.config.uploadConcurrency) {
      const job = this.queue.next([...this.active.keys()], this.config.desktop)
      if (!job) return
      const task = Promise.resolve().then(async () => {
        if (job.state !== 'FAILED' && job.state !== 'CLOUD_PROCESSING') await this.spool(this.config, job, this.queue)
        await this.deliver(this.config, this.queue.get(job.id), this.queue)
      }).catch(error => {
        const code = /^[A-Z_0-9]+$/.test(error.message) ? error.message : 'DELIVERY_FAILED'
        const transient = ['DELIVERY_FAILED','PART_UPLOAD_FAILED'].includes(code) || /^API_HTTP_(408|429|5\d\d)$/.test(code)
        this.queue.failed(this.queue.get(job.id), this.config.desktop && transient ? Infinity : this.config.maxAttempts, code)
        this.onError(code)
      }).finally(() => this.active.delete(job.id))
      this.active.set(job.id, task)
    }
  }
  async wait(milliseconds) {
    let timer
    try {
      await Promise.race([...this.active.values(), new Promise(resolve => { timer = setTimeout(resolve, milliseconds) })])
    } finally { clearTimeout(timer) }
  }
  async settle() { await Promise.all(this.active.values()) }
}

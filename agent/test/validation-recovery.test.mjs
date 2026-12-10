import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PersistentQueue } from '../src/queue.mjs'
import { TransferScheduler } from '../src/transfer-scheduler.mjs'

test('desktop reconciles 1.0.1 failures using their original sessions and never resends rejected bytes', async t => {
  const queue = new PersistentQueue(':memory:')
  t.after(() => queue.close())
  const validationReason = 'Validação ou publicação indisponível. Reprocessamento necessário.'
  const replies = {
    held: { status: 'QUARANTINED', validationReason },
    corrupt: { status: 'REJECTED', validationReason: 'Integridade ou tamanho divergente.' },
    review: { status: 'QUARANTINED', validationReason: 'unmapped private text' },
  }
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.method, 'GET')
    assert.equal(options.body, undefined)
    const id = url.split('/').pop()
    calls.push(id)
    return Response.json(replies[id] ?? {}, { status: replies[id] ? 200 : 404 })
  })
  const scheduler = new TransferScheduler({ desktop: true, apiUrl: 'https://api.test', token: 'fixture', uploadConcurrency: 4 }, queue,
    { spool: async () => assert.fail('A cloud status check must never read a local image') })
  for (const id of [...Object.keys(replies), 'missing']) {
    queue.checkpoint(1, [{ id, orthancId: id }])
    queue.update(id, { state: 'FAILED', upload_id: id, error_code: 'CLOUD_REVIEW_REQUIRED' })
  }
  scheduler.startReady(); await scheduler.settle()
  assert.equal(queue.get('missing').error_code, 'CLOUD_SESSION_UNAVAILABLE')
  assert.equal(queue.get('corrupt').error_code, 'CLOUD_REJECTED_INTEGRITY')
  assert.equal(queue.get('review').error_code, 'CLOUD_QUARANTINED')
  assert.equal(queue.get('held').error_code, 'CLOUD_QUARANTINED_VALIDATION')
  assert.deepEqual(queue.desktopFailures().reprocessIds, ['held'])
  assert.ok(!JSON.stringify(queue.desktopFailures()).includes('private text'))
  assert.equal(queue.deliveredCount(), 0)
  assert.equal(queue.next([], true), undefined)
  queue.failed(queue.get('held'), 1, 'API_HTTP_503')
  assert.equal(queue.get('held').state, 'FAILED')
  assert.equal(queue.get('held').error_code, 'CLOUD_QUARANTINED_VALIDATION')
  replies.held = { status: 'RECEIVED' }
  queue.retryFailed(true)
  scheduler.startReady(); await scheduler.settle()
  assert.equal(queue.get('held').state, 'CLOUD_PROCESSING')
  assert.equal(queue.get('held').upload_id, 'held')
  assert.equal(queue.deliveredCount(), 0)
  replies.held = { status: 'AWAITING_REVIEW' }
  queue.update('held', { next_attempt_at: 0 })
  scheduler.startReady(); await scheduler.settle()
  assert.equal(queue.deliveredCount(), 1)
  assert.deepEqual(queue.desktopFailures().reprocessIds, [])
  assert.equal(calls.filter(id => id === 'corrupt').length, 1)
  assert.equal(calls.filter(id => id === 'missing').length, 1)
})

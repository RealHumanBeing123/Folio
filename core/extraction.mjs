import { Worker } from 'node:worker_threads';
export function extractInWorker(file, signal) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./extract-worker.mjs', import.meta.url), { workerData: file, resourceLimits: { maxOldGenerationSizeMb: 512 } });
    const finish = (error, result) => { clearTimeout(timer); signal?.removeEventListener('abort', abort); void worker.terminate(); error ? reject(error) : resolve(result); };
    const abort = () => finish(new Error('Cancelled.'));
    const timer = setTimeout(() => finish(new Error('Document extraction timed out. Try a smaller file.')), 120000);
    worker.once('message', data => finish(data.error ? new Error(data.error) : null, data.result));
    worker.once('error', error => finish(error));
    worker.once('exit', code => { if (code !== 0) finish(new Error('Document reader stopped. The file may be damaged or too complex.')); });
    signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort();
  });
}

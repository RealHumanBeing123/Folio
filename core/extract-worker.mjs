import { parentPort, workerData } from 'node:worker_threads';
import { extract } from './extract.mjs';
try { parentPort.postMessage({ result: await extract(workerData) }); }
catch (error) { parentPort.postMessage({ error: error.message }); }

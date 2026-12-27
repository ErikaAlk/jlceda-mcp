import { parentPort, workerData } from 'node:worker_threads';
import { suggestStock } from './stock-candidates.js';

const args: Parameters<typeof suggestStock> = workerData;
parentPort!.postMessage(suggestStock(...args));

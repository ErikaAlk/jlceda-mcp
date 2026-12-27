import { parentPort, workerData } from 'node:worker_threads';
import { filterNominal, suggestStock, type StockJob } from './stock-candidates.js';

const job: StockJob = workerData;
parentPort!.postMessage(job.action === 'nominal' ? filterNominal(...job.args) : suggestStock(...job.args));

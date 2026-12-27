import { parentPort, workerData } from 'node:worker_threads';
import { checkCodes, filterNominal, modelCandidates, suggestStock, type StockJob } from './stock-candidates.js';

const job: StockJob = workerData;
switch (job.action) {
  case 'codes': parentPort!.postMessage(checkCodes(...job.args)); break;
  case 'nominal': parentPort!.postMessage(filterNominal(...job.args)); break;
  case 'models': parentPort!.postMessage(modelCandidates(...job.args)); break;
  case 'suggest': parentPort!.postMessage(suggestStock(...job.args)); break;
}

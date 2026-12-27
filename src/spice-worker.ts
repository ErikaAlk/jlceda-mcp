import { Simulation } from 'eecircuit-engine';
import { parentPort, workerData } from 'node:worker_threads';

// 每次分析使用独立的 ngspice 实例。网表只由服务端的结构化参数生成。
const engine = new Simulation();
await engine.start();
engine.setNetList(workerData);
const result = await engine.runSim();
const info = engine.getInfo();
if (engine.getError().length || /singular matrix|timestep too small|aborted|fatal error|no convergence|failed to converge/i.test(info)) {
  throw new Error('ngspice 计算失败：' + [...engine.getError(), info.slice(-1200)].join('\n'));
}
if (!result?.numPoints || !result.data.length) throw new Error('ngspice 未生成数据');
parentPort!.postMessage({result, info: info.slice(-2000)});

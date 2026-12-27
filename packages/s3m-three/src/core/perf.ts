/**
 * 渲染热路径计数器（常开，开销只有几次加法）。
 *
 * 目的是**先量再改**：哪一段占主线程时间，用数字说话，不靠猜。
 * 读法（浏览器控制台，smart-city 里已经挂到 window 上）：
 *
 *   __s3mPerf()        // 打印快照
 *   __s3mPerfReset()   // 清零，然后推一遍镜头再看
 *
 * 各项含义：
 *   uploadBytes/uploadMs  图集分带上传搬了多少字节 / 花了多少毫秒（只统计我们自己搬的）
 *   decodeMainMs          主线程纹理解码耗时（Worker 可用时大部分应落在 decodeWorkerMs）
 *   composeMs             leaf 图集合成（逐行拼画布）—— 注释里实测整场 2.7s 的那一段
 *   packMs                拼图（packTexturePackage）+ 重建 rect/纹理表
 *   commitMs              瓦片进场景（纹理上传 + 首次编译 + 棱线）的总耗时
 *   programCompiles       program 首次编译次数（每次都会掉帧）
 *   frameMsAvg/Max        渲染帧间隔（仅 renderFrame 之间）
 */

export interface PerfSnapshot {
  frames: number;
  frameMsAvg: number;
  frameMsMax: number;
  uploadBytes: number;
  uploadMs: number;
  uploadBands: number;
  decodeMainMs: number;
  decodeMainCount: number;
  decodeWorkerMs: number;
  decodeWorkerCount: number;
  composeMs: number;
  composeCount: number;
  packMs: number;
  packCount: number;
  commitMs: number;
  commitCount: number;
  programCompiles: number;
  /** renderFrame 自身主线程 CPU 平均耗时（ms，不含等待浏览器 VSync） */
  renderCostMsAvg: number;
  /** renderFrame 自身主线程 CPU 峰值耗时（ms） */
  renderCostMsMax: number;
  /** 单帧 CPU 耗时超过 16.6ms（掉帧阈值）的次数 */
  slowFrames: number;
  /** 相机运动 / 缩放期间通过帧预算软提交上屏的瓦片数 */
  softMotionCommits: number;
  /** CPU 保护熔断触发次数（触发后自动回退严格静默） */
  cpuBackoffCount: number;
  /** 交互期中心凹预取跳过的边缘瓦片判定次数 */
  foveatedSkipped: number;
}

interface MutablePerf extends PerfSnapshot {
  frameMsSum: number;
  renderCostFrames: number;
  renderCostMsSum: number;
}

const p: MutablePerf = {
  frames: 0,
  frameMsAvg: 0,
  frameMsMax: 0,
  frameMsSum: 0,
  uploadBytes: 0,
  uploadMs: 0,
  uploadBands: 0,
  decodeMainMs: 0,
  decodeMainCount: 0,
  decodeWorkerMs: 0,
  decodeWorkerCount: 0,
  composeMs: 0,
  composeCount: 0,
  packMs: 0,
  packCount: 0,
  commitMs: 0,
  commitCount: 0,
  programCompiles: 0,
  renderCostMsAvg: 0,
  renderCostMsMax: 0,
  renderCostFrames: 0,
  renderCostMsSum: 0,
  slowFrames: 0,
  softMotionCommits: 0,
  cpuBackoffCount: 0,
  foveatedSkipped: 0,
};

const now = (): number =>
  typeof performance !== 'undefined' ? performance.now() : Date.now();

export const perf = {
  noteUpload(bytes: number, ms: number, bands: number): void {
    p.uploadBytes += bytes;
    p.uploadMs += ms;
    p.uploadBands += bands;
  },
  noteDecode(ms: number, viaWorker: boolean): void {
    if (viaWorker) {
      p.decodeWorkerMs += ms;
      p.decodeWorkerCount++;
    } else {
      p.decodeMainMs += ms;
      p.decodeMainCount++;
    }
  },
  noteCompose(ms: number): void {
    p.composeMs += ms;
    p.composeCount++;
  },
  notePack(ms: number): void {
    p.packMs += ms;
    p.packCount++;
  },
  noteCommit(ms: number): void {
    p.commitMs += ms;
    p.commitCount++;
  },
  noteProgramCompiles(n: number): void {
    if (n > 0) p.programCompiles += n;
  },
  noteFrame(ms: number): void {
    if (!(ms > 0) || ms > 10_000) return; // 标签页切后台会给出巨大间隔，丢掉
    p.frames++;
    p.frameMsSum += ms;
    if (ms > p.frameMsMax) p.frameMsMax = ms;
  },
  noteRenderCost(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0 || ms > 10_000) return;
    p.renderCostFrames++;
    p.renderCostMsSum += ms;
    if (ms > p.renderCostMsMax) p.renderCostMsMax = ms;
    if (ms > 16.6) p.slowFrames++;
  },
  noteSoftCommit(n = 1): void {
    if (n > 0) p.softMotionCommits += n;
  },
  noteCpuBackoff(): void {
    p.cpuBackoffCount++;
  },
  noteFoveatedSkip(n = 1): void {
    if (n > 0) p.foveatedSkipped += n;
  },
  t0: now,
};

export function perfSnapshot(): PerfSnapshot {
  return {
    ...p,
    frameMsAvg: p.frames ? p.frameMsSum / p.frames : 0,
    renderCostMsAvg: p.renderCostFrames ? p.renderCostMsSum / p.renderCostFrames : 0,
  };
}

export function resetPerf(): void {
  for (const k of Object.keys(p) as (keyof MutablePerf)[]) {
    (p as unknown as Record<string, number>)[k] = 0;
  }
}

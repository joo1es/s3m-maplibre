/**
 * 模块收敛与打包分发单测（先写失败测试 → 再写实现）：
 * 1. CommitScheduler：独立接管手势静默、运动切片预算切换、提交闸门放闸与 compileAsync 节流预编译
 * 2. setDracoDecoderLoader / setCrunchDecoderLoader：支持按需注入外部 CDN / 自定义解码器，传 null 恢复默认内联懒加载
 * 3. s3m-three package.json exports：提供无 three 依赖的 ./analysis 与 ./anim 子路径导出，且不打入巨型 worker/browser .map
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as THREE from 'three';
import { CommitScheduler } from '../../packages/s3m-three/src/render/viewer/CommitScheduler';
import { loadDracoDecoder, setDracoDecoderLoader } from '../../packages/s3m-three/src/core/Draco';
import { setCrunchDecoderLoader } from '../../packages/s3m-three/src/core/CRNDecode';

describe('1. CommitScheduler 提交闸门与异步预编译调度器', () => {
  test('相机运动切换切片预算，停稳 80ms 且上帧耗时 <=16ms 时逐帧放闸 1 块并触发 compileAsync', () => {
    let repaints = 0;
    let notifyHits = 0;
    let sliceBudgetSet = -1;
    let held = 2;
    let flushedTotal = 0;
    let compileCalls = 0;

    const fakeTileset = {
      get heldCommits() {
        return held;
      },
      setCommitGate: (_fn: (() => boolean) | null) => {},
      setLoadSliceBudget: (ms: number) => {
        sliceBudgetSet = ms;
      },
      flushHeldCommits: (max = 1) => {
        const n = Math.min(max, held);
        held -= n;
        flushedTotal += n;
        return n;
      },
    };
    const datasets = new Map<string, any>([['d', { tileset: fakeTileset }]]);
    const scene = new THREE.Scene();
    const cam = new THREE.Camera();
    const renderer = {
      compileAsync: async () => {
        compileCalls++;
      },
    } as unknown as THREE.WebGLRenderer;

    const sched = new CommitScheduler(
      {
        datasets,
        renderer: () => renderer,
        scene: () => scene,
        camera: () => cam,
        meshCount: () => 5,
        notifyInteraction: () => {
          notifyHits++;
        },
        requestRepaint: () => {
          repaints++;
        },
      },
      {
        calmWhileInteracting: true,
        sliceBudget: 8,
        movingSliceBudget: 2,
      }
    );

    // 手势与相机运动：切换到低切片预算 2ms，闸门开启（阻止立即进场景）
    sched.setInteracting(true);
    expect(notifyHits).toBe(1);
    sched.setCameraMoving(true);
    expect(sliceBudgetSet).toBe(2);
    expect(sched.shouldHoldCommit()).toBe(true);

    // 松手 + 相机停下：切片预算恢复 8ms，因存在 heldCommits 主动请求重绘
    sched.setInteracting(false);
    const repaintsBeforeStop = repaints;
    sched.setCameraMoving(false);
    expect(sliceBudgetSet).toBe(8);
    expect(repaints).toBeGreaterThan(repaintsBeforeStop);

    // 停稳 100ms、上帧耗时 4ms：放闸 1 块，并因剩余 1 块继续请求下一帧
    sched.lastMovingAt = performance.now() - 100;
    sched.frameCostMs = 4;
    sched.flushHeldCommits();
    expect(flushedTotal).toBe(1);
    expect(held).toBe(1);

    // 标记待预编译后推进一帧：触发一次 compileAsync，且 400ms 内节流不重复触发
    sched.markCompilePending();
    const now = performance.now();
    sched.pumpPrecompile(now);
    expect(compileCalls).toBe(1);
    sched.markCompilePending();
    sched.pumpPrecompile(now + 100);
    expect(compileCalls).toBe(1);
  });
});

describe('2. Wasm 解码器外部注入钩子（Draco / Crunch）', () => {
  test('setDracoDecoderLoader 可注入自定义解码器加载函数，传 null 恢复默认内联加载器', async () => {
    const fakeMod = { Decoder: class {} } as any;
    let customCalls = 0;
    setDracoDecoderLoader(async () => {
      customCalls++;
      return fakeMod;
    });
    try {
      const loaded = await loadDracoDecoder();
      expect(loaded).toBe(fakeMod);
      expect(customCalls).toBe(1);
    } finally {
      setDracoDecoderLoader(null);
    }
    expect(typeof setCrunchDecoderLoader).toBe('function');
  });
});

describe('3. s3m-three 子路径导出与产物瘦身契约', () => {
  test('package.json 暴露 ./analysis 与 ./anim 无 three 子路径，且排除 worker/browser sourcemap', () => {
    const root = join(import.meta.dir, '../..');
    const pkg = JSON.parse(readFileSync(join(root, 'packages/s3m-three/package.json'), 'utf8'));
    expect(pkg.exports['./analysis']).toEqual({
      types: './dist/analysis/index.d.ts',
      import: './dist/analysis/index.js',
      default: './dist/analysis/index.js',
    });
    expect(pkg.exports['./anim']).toEqual({
      types: './dist/anim/index.d.ts',
      import: './dist/anim/index.js',
      default: './dist/anim/index.js',
    });
    expect(pkg.files).toContain('!dist/worker/*.map');

    const workerVite = readFileSync(join(root, 'packages/s3m-three/vite.worker.config.ts'), 'utf8');
    expect(workerVite).toContain('sourcemap: false');
  });
});

describe('4. CI 门禁、Pages 产物净化与 AGENTS.md 体积预算', () => {
  const root = join(import.meta.dir, '../..');

  test('AGENTS.md 控制在 24KB 以内并保留全部核心章节与 CommitScheduler 边界', () => {
    const agentsRaw = readFileSync(join(root, 'AGENTS.md'));
    expect(agentsRaw.byteLength).toBeLessThan(24_000);

    const text = agentsRaw.toString('utf8');
    for (const marker of [
      'render/viewer/',
      'CommitScheduler',
      'tileset/',
      '三条不变式',
      '先写测试',
      '本地开发',
      '部署',
      '文档同步',
      '代码约定',
      '常见坑',
    ]) {
      expect(text).toContain(marker);
    }
    expect(existsSync(join(root, 'packages/s3m-three/docs/ARCHITECTURE-NOTES.md'))).toBe(true);
  });

  test('ci.yml 接入性能回归基准与本地静态服务 E2E，deploy.yml 不再整目录暴露 packages 源码', () => {
    const ci = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');
    expect(ci).toContain('bun test ./tests/unit');
    expect(ci).toContain('bench:render:check');
    expect(ci).toContain('bench:analysis:check');
    expect(ci).toContain('S3M_E2E_BASE');

    const publish = readFileSync(join(root, '.github/workflows/publish.yml'), 'utf8');
    expect(publish).toContain('bun test ./tests/unit');

    const deploy = readFileSync(join(root, '.github/workflows/deploy.yml'), 'utf8');
    expect(deploy).not.toContain('cp -r packages _site/packages');
    expect(deploy).toContain('packages/s3m-three/dist');
  });
});

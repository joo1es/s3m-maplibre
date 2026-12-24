/**
 * 回归测试：系统性排查确认的 P2 缺陷集合
 */
import { describe, expect, test } from 'bun:test';
import * as THREE from 'three';

import { S3MViewer } from '../../packages/s3m-three/src/render/S3MViewer';
import { STYLE } from '../../packages/s3m-three/src/render/StyleMaterial';
import { GPUPathManager } from '../../packages/s3m-three/src/render/GPUPathManager';
import { FeatureStyleManager } from '../../packages/s3m-three/src/render/FeatureStyleManager';
import { TileSource } from '../../packages/s3m-three/src/tileset/TileSource';
import { SplatLayer } from '../../packages/s3m-three/src/render/viewer/SplatLayer';
import { getSharedS3MWorkerPool } from '../../packages/s3m-three/src/worker/S3MWorkerClient';
import { MotionBlurPass } from '../../packages/s3m-three/src/render/MotionBlurPass';
import { GpuEdgePass } from '../../packages/s3m-three/src/render/GpuEdgePass';
import { IndexedDBTileCache } from '../../packages/s3m-three/src/core/TileCache';
import { createStyledMaterial } from '../../packages/s3m-three/src/render/StyleMaterial';
import { enableMapLibreOrtho } from '../../packages/s3m-maplibre/src/maplibreOrtho';
import { S3MLayer } from '../../packages/s3m-maplibre/src/S3MLayer';
import type { GeoAdapter } from '../../packages/s3m-three/src/render/GeoAdapter';
import type { S3MBlockGroupSet } from '../../packages/s3m-three/src/core/S3MBlockParser';

describe('P2-1: S3MViewer.unmount() 复位 CommitScheduler 交互/运动状态', () => {
  test('interacting / cameraMoving 为 true 时 unmount 后，状态归零不锁死提交闸门', () => {
    const viewer = new S3MViewer({ calmWhileInteracting: true });
    viewer.setInteracting(true);
    viewer.setCameraMoving(true);
    expect(viewer.isIdle()).toBe(false);

    viewer.unmount();

    const commits = (viewer as unknown as { _commits: { interacting: boolean; cameraMoving: boolean; commitGateFn: () => boolean } })._commits;
    expect(commits.interacting).toBe(false);
    expect(commits.cameraMoving).toBe(false);
    expect(commits.commitGateFn()).toBe(false);
  });
});

describe('P2-2: 数据集显式 materialQuality 不被图层 setMaterialQuality() 覆盖', () => {
  test('数据集显式配置 lambert 时，调用 viewer.setMaterialQuality("pbr") 仍保持 lambert', () => {
    const viewer = new S3MViewer({ materialQuality: 'lambert' });
    const mat = createStyledMaterial({ materialQuality: 'lambert' });
    const mesh = new THREE.Mesh(new THREE.BufferGeometry(), mat);

    const dsMap = viewer.datasets as Map<string, unknown>;
    dsMap.set('ds-lambert', {
      id: 'ds-lambert',
      root: new THREE.Group(),
      options: { materialQuality: 'lambert' },
      uniforms: viewer.uniforms,
    });
    const picks = (viewer as unknown as { _picks: { pickables: Map<number, unknown> } })._picks;
    picks.pickables.set(1, { datasetId: 'ds-lambert', mesh, tile: {}, skeletonName: 's0' });

    viewer.setMaterialQuality('pbr');
    expect((mesh.material as THREE.Material).type).toBe('MeshLambertMaterial');
    viewer.dispose();
  });
});

describe('P2-4: TileSource.groupCache 命中刷新 LRU 热度', () => {
  test('反复命中的热点块文件不会因 FIFO 被最早逐出', async () => {
    const groupCache = new Map<string, S3MBlockGroupSet>();
    const source = new TileSource({
      groupCache,
      useWorker: () => false,
      vertexAttributeDescript: () => undefined,
      classicParser: async () => ({ tile: {} as never }),
      blockParser: async () => ({ tiles: [{} as never], names: ['g0'] }),
    });

    const mkSet = (name: string): S3MBlockGroupSet => ({ tiles: [{ version: 2 } as never], names: [name] });
    groupCache.set('https://example.com/a.s3mblock', mkSet('a'));
    groupCache.set('https://example.com/b.s3mblock', mkSet('b'));

    // 命中 a，期望 a 被刷新到 Map 尾部（最新热度）
    await source.load('https://example.com/a.s3mblock#0');
    const keys = [...groupCache.keys()];
    expect(keys[keys.length - 1]).toBe('https://example.com/a.s3mblock');
  });
});

describe('P2-9: IndexedDBTileCache.put 根据真实写结果统计 writes / errors', () => {
  test('底层 Worker 写返回 false 时计入 errors 而不误计 writes', async () => {
    const cache = new IndexedDBTileCache({ useWorker: true });
    (cache as unknown as { _worker: () => unknown })._worker = () => ({
      cachePut: async () => false,
    });

    cache.put('https://example.com/tile.s3mb', new Uint8Array([1, 2, 3, 4]).buffer, 0);
    await new Promise((r) => setTimeout(r, 15));

    const stats = cache.getStats();
    expect(stats.writes).toBe(0);
    expect(stats.errors).toBe(1);
  });
});

describe('P2-10: SplatLayer.sort() 已销毁瓦片的 reject 不永久禁用 Worker 排序', () => {
  test('瓦片在途排序期间被 disposeMesh 后 reject，不置 _workerDisabled = true', async () => {
    const pool = getSharedS3MWorkerPool();
    if (!pool) return;
    let rejectSort: ((err: Error) => void) | null = null;
    const fakeWorker = {
      dead: false,
      sortSplats: () => new Promise<Float32Array>((_res, rej) => { rejectSort = rej; }),
      unregisterSplats: async () => {},
    };
    const origAcquire = pool.acquirePinned.bind(pool);
    (pool as unknown as { acquirePinned: () => unknown }).acquirePinned = () => fakeWorker;

    try {
      const splatLayer = new SplatLayer(() => {});
      const geo = new THREE.InstancedBufferGeometry();
      const count = 4;
      geo.instanceCount = count;
      geo.setAttribute('iCenter', new THREE.InstancedBufferAttribute(new Float32Array(count * 3), 3));
      geo.setAttribute('iOrder', new THREE.InstancedBufferAttribute(new Float32Array(count), 1));
      const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial());
      mesh.userData.isGaussianSplat = true;
      (splatLayer as unknown as { _sortedOnce: WeakSet<THREE.Object3D> })._sortedOnce.add(mesh);

      const meshes = new Set<THREE.Object3D>([mesh]);
      splatLayer.markDirty();
      const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 1000);
      cam.position.set(10, 0, 0);
      cam.lookAt(0, 0, 0);
      cam.updateMatrixWorld(true);
      splatLayer.sort(cam, [meshes]);

      expect(rejectSort).not.toBeNull();
      splatLayer.disposeMesh(mesh);
      rejectSort!(new Error('mesh evicted'));
      await new Promise((r) => setTimeout(r, 10));

      expect((splatLayer as unknown as { _workerDisabled: boolean })._workerDisabled).toBe(false);
    } finally {
      (pool as unknown as { acquirePinned: unknown }).acquirePinned = origAcquire;
    }
  });
});

describe('P2-11: STYLE.SOLID 下修改 colorA 同步更新点云颜色', () => {
  test('setStyle({ colorA }) 在 SOLID 模式下刷新点云 PointsMaterial 颜色', () => {
    const viewer = new S3MViewer({ style: { mode: STYLE.SOLID, colorA: '#ff0000' } });
    const pcMat = new THREE.PointsMaterial({ color: new THREE.Color('#ff0000') });
    pcMat.userData.s3mOwnedPointCloud = true;
    const pc = new THREE.Points(new THREE.BufferGeometry(), pcMat);
    (viewer as unknown as { _pointClouds: Set<THREE.Points> })._pointClouds.add(pc);

    viewer.setStyle({ colorA: '#00ff00' });
    const curMat = pc.material as THREE.PointsMaterial;
    expect(curMat.color.getHexString()).toBe('00ff00');
    viewer.dispose();
  });
});

describe('P2-12: MotionBlurPass / GpuEdgePass 异常退出时还原 renderTarget', () => {
  test('MotionBlurPass.render 抛错时 finally 还原原始 renderTarget', () => {
    const pass = new MotionBlurPass();
    const origTarget = { tag: 'host-rt' } as unknown as THREE.WebGLRenderTarget;
    let currentTarget: THREE.WebGLRenderTarget | null = origTarget;
    const fakeRenderer = {
      getRenderTarget: () => currentTarget,
      setRenderTarget: (rt: THREE.WebGLRenderTarget | null) => { currentTarget = rt; },
      getClearColor: (c: THREE.Color) => c.set(0x000000),
      getClearAlpha: () => 1,
      setClearColor: () => {},
      setViewport: () => {},
      clear: () => {},
      render: () => { throw new Error('simulated WebGL render failure'); },
    } as unknown as THREE.WebGLRenderer;

    expect(() =>
      pass.render(fakeRenderer, new THREE.Scene(), new THREE.PerspectiveCamera(), 64, 64, {
        mode: 'velocity',
        maxOffset: 0.02,
        damp: 0.5,
        mvp: new THREE.Matrix4(),
        mvpInverse: new THREE.Matrix4(),
      })
    ).toThrow('simulated WebGL render failure');
    expect(currentTarget).toBe(origTarget);
    pass.dispose();
  });

  test('GpuEdgePass.render 抛错时 finally 还原原始 renderTarget', () => {
    const pass = new GpuEdgePass();
    const origTarget = { tag: 'host-rt' } as unknown as THREE.WebGLRenderTarget;
    let currentTarget: THREE.WebGLRenderTarget | null = origTarget;
    const fakeRenderer = {
      capabilities: { isWebGL2: true },
      extensions: { get: () => ({}) },
      getRenderTarget: () => currentTarget,
      setRenderTarget: (rt: THREE.WebGLRenderTarget | null) => { currentTarget = rt; },
      getClearColor: (c: THREE.Color) => c.set(0x000000),
      getClearAlpha: () => 1,
      setClearColor: () => {},
      clear: () => {},
      render: () => { throw new Error('simulated normal pass failure'); },
    } as unknown as THREE.WebGLRenderer;

    expect(() =>
      pass.render(fakeRenderer, new THREE.Scene(), new THREE.PerspectiveCamera(), 64, 64, {
        color: '#000000',
        opacity: 1,
        width: 1,
        threshold: 25,
      })
    ).toThrow('simulated normal pass failure');
    expect(currentTarget).toBe(origTarget);
    pass.dispose();
  });
});

describe('P2-14: FeatureStyleManager.colorByField 非法 stops 边界归一', () => {
  test('stops 为 NaN 或小数时不抛 TypeError 且正常生成色带', async () => {
    const mgr = new FeatureStyleManager(() => {}, () => {});
    const fakeQuery = {
      queryBySmids: async () =>
        new Map([
          [1, { smid: 1, height: 10 }],
          [2, { smid: 2, height: 50 }],
          [3, { smid: 3, height: 100 }],
        ]),
    };
    const rNaN = await mgr.colorByField({ field: 'height', stops: Number.NaN }, fakeQuery as never, [1, 2, 3]);
    expect(rNaN.legend.length).toBe(5);
    const rFrac = await mgr.colorByField({ field: 'height', stops: 3.5 }, fakeQuery as never, [1, 2, 3]);
    expect(rFrac.legend.length).toBe(3);
  });
});

describe('P2-15: GPUPathManager / enableMapLibreOrtho / S3MLayer 构造同步', () => {
  test('GPUPathManager.DUMMY_PATH_TEX 默认使用 NearestFilter', () => {
    expect(GPUPathManager.DUMMY_PATH_TEX.minFilter).toBe(THREE.NearestFilter);
    expect(GPUPathManager.DUMMY_PATH_TEX.magFilter).toBe(THREE.NearestFilter);
  });

  test('enableMapLibreOrtho 多实例独立维护 enabled 且 dispose/reinstall 正确还原旧 transform', () => {
    const transform = {
      worldSize: 512,
      width: 800,
      height: 600,
      _calcMatrices() {},
    };
    const origCalc = transform._calcMatrices;
    const map = {
      transform,
      triggerRepaint() {},
    };

    const h1 = enableMapLibreOrtho(map, { enabled: true });
    // 第二个实例以 enabled: false 初始化，不应关掉实例 1 的正交状态
    const h2 = enableMapLibreOrtho(map, { enabled: false });
    const state = (transform as unknown as { __s3mOrtho?: { enabled: boolean } }).__s3mOrtho;
    expect(state?.enabled).toBe(true);

    h2.dispose();
    expect((transform as unknown as { __s3mOrtho?: { enabled: boolean } }).__s3mOrtho?.enabled).toBe(true);

    // setProjection 换掉 map.transform 后再 dispose，旧 transform 仍被完整还原
    map.transform = { worldSize: 512, width: 800, height: 600, _calcMatrices() {} };
    h1.dispose();
    expect((transform as unknown as { __s3mOrtho?: unknown }).__s3mOrtho).toBeUndefined();
    expect(transform._calcMatrices).toBe(origCalc);
  });

  test('new S3MLayer({ geo }) 在 onAdd 之前即同步 this.viewer.geo', () => {
    const customGeo: GeoAdapter = {
      name: 'custom-test-crs',
      worldFromLngLat: (lon, lat, alt = 0) => ({
        x: lon,
        y: lat,
        z: alt,
        meterInMercator: 1,
      }),
    };
    const layer = new S3MLayer({ geo: customGeo });
    expect(layer.viewer.geo).toBe(customGeo);
  });
});

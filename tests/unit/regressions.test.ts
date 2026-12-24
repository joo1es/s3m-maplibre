/**
 * 回归测试：几条「看起来没事、实际上会串/会卡死」的路径
 *
 * 1. 材质不能跨 mesh 共享 —— 单体状态（隐藏 / 改色 / 抬高 / 选中）挂在材质自己的
 *    uniform 上，一旦共享就是「多个 mesh 抢一份 uBatchTex」，只有最后写的生效。
 * 2. 瓦片数到上限要淘汰，而不是拒绝加载（原来会永久停止出图）。
 * 3. 单块瓦片失败要退避重试，不能一次网络抖动就永久留洞。
 * 4. 拾取 ID 只有 2 字节，必须回收复用。
 * 5. 批量改单体样式要合并成一次状态纹理重写。
 * 6. uHeightMin/Max 增量维护。
 * 7. 拾取只渲染 1 个像素。
 * 8. 多 SMID 共用 batchId 不互相覆盖。
 * 9. CRN 解码器魔数先行拦截。
 * 10. 没有「叶子」可淘汰时不能永久卡死。
 * 11. 瓦片层级可见性互斥（HLOD）。
 * 12. `setClipping()` 对高斯泼溅静默无效 —— 见文末的 3DGS 裁剪回归。
 *
 * 注意：bun test 默认所有测试文件跑在同一个进程、共享同一个 global，
 * 所以这里对 fetch / performance.now / console.warn 的替换都在每个用例内成对还原。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import * as THREE from 'three';
import { buildTileObjects } from '../../packages/s3m-three/src/render/GeometryBuilder';
import { S3MTileset, classifyDatasetKind, parseConfigText } from '../../packages/s3m-three/src/tileset/S3MTileset';
import { TileSource } from '../../packages/s3m-three/src/tileset/TileSource';
import { parseInstanceInfo, parsePickInfoEntries, parseVertex, parseVertexAttrExtension } from '../../packages/s3m-three/src/core/S3MBParser';
import { authFetch } from '../../packages/s3m-three/src/core/AuthFetch';
import { sanitizeFastjson } from '../../packages/s3m-three/src/core/AttributeQuery';
import { planDegradations } from '../../packages/s3m-three/src/core/degradations';
import { createOutlineMaterial } from '../../packages/s3m-three/src/render/StyleMaterial';
import { BinaryReader } from '../../packages/s3m-three/src/core/BinaryReader';
import { deinterleave, dropCoincidentTriangles } from '../../packages/s3m-three/src/core/TileGeometry';
import { decodeColorRgba8 } from '../../packages/s3m-three/src/core/Draco';
import { decodeTextureData } from '../../packages/s3m-three/src/core/TextureDecode';
import { PixelFormat } from '../../packages/s3m-three/src/core/TextureFormat';
import { parseMeshOptIndexPackages } from '../../packages/s3m-three/src/core/MeshOpt';
import { makeCubeDistanceSampler } from '../../packages/s3m-three/src/analysis/viewshed';
import { packRGBADepth } from '../../packages/s3m-three/src/analysis/depth';
import { createDatasetUniforms } from '../../packages/s3m-three/src/render/DatasetStyle';
import { isSharedMaterial } from '../../packages/s3m-three/src/render/viewer/materialHelpers';
import { S3MLayer } from '../../packages/s3m-maplibre/src/index';
import { TileRegistry } from '../../packages/s3m-three/src/render/viewer/TileRegistry';
import {
  composeLeafAtlas,
  rebuildBlockTextureState,
  unpackBlockTextures,
} from '../../packages/s3m-three/src/core/S3MBlockParser';
import { createSharedUniforms, createStyledMaterial, FEATURE_HIDDEN_SENTINEL } from '../../packages/s3m-three/src/render/StyleMaterial';
import { Picker, PICK_FRAG, PICK_VERT, createPickMaterial } from '../../packages/s3m-three/src/render/Picker';
import { transcodeCRN } from '../../packages/s3m-three/src/core/CRNDecode';
import { S3MViewer } from '../../packages/s3m-three/src/render/S3MViewer';
import { EdgeDecorator } from '../../packages/s3m-three/src/render/viewer/EdgeDecorator';
import { SelectionDecorator } from '../../packages/s3m-three/src/render/viewer/SelectionDecorator';
import { createSplatMaterial, createSplatPickMaterial } from '../../packages/s3m-three/src/render/SplatMaterial';
import { buildClipPlanes, isPointKept } from '../../packages/s3m-three/src/analysis/clipping';

let realFetch: typeof globalThis.fetch;
let realNow: typeof performance.now;

beforeEach(() => {
  realFetch = globalThis.fetch;
  realNow = performance.now;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  performance.now = realNow;
});

/** 永不 resolve 的 fetch：避免用例真的发请求 */
const stallFetch = () => {
  globalThis.fetch = (() => new Promise<void>(() => {})) as unknown as typeof fetch;
};

const f32 = (arr: number[]) => new Uint8Array(new Float32Array(arr).buffer);

const quad = () => ({
  vertexPackage: {
    verticesCount: 3,
    vertexAttributes: [
      { semantic: 'position', byteOffset: 0, comp: 3, dtype: 'f32', data: f32([0, 0, 0, 1, 0, 0, 0, 1, 0]) },
      { semantic: 'uv', byteOffset: 0, comp: 2, dtype: 'f32', data: f32([0, 0, 1, 0, 0, 1]) },
    ],
    instanceIndex: -1,
  },
  indexPackages: [{ primitiveType: 4, indexCount: 3, indices: new Uint16Array([0, 1, 2]), passNames: ['Mtr_Shared'] }],
});

const mkNode = (url: string, childUrl: string | null, lastSeen: number, distance: number) => ({
  url,
  tile: {},
  group: new THREE.Group(),
  sphere: null,
  rangeValue: 100,
  rangeMode: 1,
  childUrl,
  state: 'done',
  lastSeen,
  distance,
});

const mkTileset = (opts: Record<string, unknown> = {}) =>
  new S3MTileset({
    configUrl: 'http://example.com/a.scp',
    buildTile: async () => ({ group: new THREE.Group(), stats: {} }),
    ...opts,
  });

describe('1. 同材质码的多个 mesh 必须各持一份材质', () => {
  test('3 个 mesh 各持独立材质与 uBatchTex，写状态互不影响', async () => {
    const tile = {
      groupNode: {
        pageLods: [
          {
            geodes: [
              { matrix: null, skeletonNames: ['skelA'] },
              { matrix: null, skeletonNames: ['skelB'] },
              { matrix: null, skeletonNames: ['skelC'] },
            ],
          },
        ],
      },
      geoPackage: { skelA: quad(), skelB: quad(), skelC: quad() },
      textures: {},
      materials: { materials: [{ material: { id: 'Mtr_Shared' } }] },
    };

    // batching:false 才会保留「多个 mesh + 同一个材质码」的形态，正是白模瓦片的实际情形
    const res = await buildTileObjects(tile as never, { batching: false });
    expect(res.stats.meshes).toBe(3);

    const mats = res.objects.filter((o: any) => o.isMesh).map((m: any) => m.material);
    expect(new Set(mats).size).toBe(mats.length); // 不能共用同一个材质实例

    const texUniforms = mats.map((m: any) => m.userData.uBatchTex);
    expect(new Set(texUniforms).size).toBe(texUniforms.length);

    // 往其中一个材质写状态，不能影响其他材质
    mats[0].userData.uBatchTexActive.value = 1;
    expect(mats[1].userData.uBatchTexActive.value).toBe(0);
  });
});

describe('2. 预算满时不停止加载，但绝不踢「正在显示且没人接手」的瓦片', () => {
  test('入队不淘汰（make-before-break）；超额部分等子瓦接手显示后由 update() 裁', () => {
    const removed: string[] = [];
    const ts = mkTileset({ maxTiles: 2, onTileRemoved: (node: any) => removed.push(node.url) });

    ts.nodes.set('old', mkNode('old', null, 1, 900) as never);
    ts.nodes.set('recent', mkNode('recent', null, 9, 50) as never);

    stallFetch();
    (ts as any)._enqueue('http://example.com/new.s3mb');

    // 旧策略在这里就会为了塞新瓦片删掉 lastSeen 最旧的「old」—— 而它正在显示、
    // 位置没有任何子瓦接手，删掉立刻是一个洞，下一帧还得回补 → 反复就是闪烁。
    expect(removed).toEqual([]);
    expect(ts.nodes.has('old')).toBe(true);
    // 新瓦片照常进入加载队列，预算不再靠「先删后加」来腾地方
    expect(ts.pending.size + (ts as any)._queue.length).toBeGreaterThan(0);
  });

  test('子瓦接手显示后，父瓦才是安全候选（由 _trimBudget 裁掉）', () => {
    const removed: string[] = [];
    const ts = mkTileset({ maxTiles: 1, onTileRemoved: (node: any) => removed.push(node.url) });
    const parent = mkNode('p', 'c', 1, 10) as any;
    const child = mkNode('c', null, 9, 5) as any;
    ts.nodes.set('p', parent);
    ts.nodes.set('c', child);
    // 现状：子瓦在显示、父瓦已交棒（不可见）→ 父瓦没人依赖，可以裁
    parent.group.visible = false;
    child.group.visible = true;

    (ts as any)._trimBudget();
    expect(removed).toEqual(['p']);
    expect(ts.nodes.has('c')).toBe(true); // 正在显示的绝不动
  });
});

describe('3. 瓦片失败退避重试，超次数才进 failed', () => {
  test('失败 3 次（2 次重试）后才进 failed，retryFailed() 可手动恢复', async () => {
    const ts = mkTileset({ maxRetries: 2, onError: () => {} });

    let fakeNow = 1000;
    performance.now = () => fakeNow;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      throw new Error('network down');
    }) as never;

    await (ts as any)._load('http://example.com/t.s3mb');
    expect(ts.failed.size).toBe(0); // 第一次失败不应直接进 failed
    expect(calls).toBe(1);

    // 退避期内再入队应被拒绝
    (ts as any)._enqueue('http://example.com/t.s3mb');
    expect(calls).toBe(1);

    // 退避结束后还能再试
    fakeNow += 10000;
    await (ts as any)._load('http://example.com/t.s3mb');
    expect(calls).toBe(2);

    fakeNow += 10000;
    await (ts as any)._load('http://example.com/t.s3mb');
    expect(calls).toBe(3);
    expect(ts.failed.has('http://example.com/t.s3mb')).toBe(true); // 超次数后才永久标记

    expect(ts.retryFailed()).toBe(1);
    expect(ts.failed.size).toBe(0);
  });
});

describe('3b. HTTP 404 / 410 是确定性答案，不做退避重试', () => {
  /**
   * 数据集里 pageLOD 引用了导出时根本不存在的子块（CBD 样例就是），
   * 旧逻辑把它当瞬时故障：404 → 等 800ms → 再 404 → 再等 1600ms → 才进 failed。
   * 一次 404 换不来 2.4 秒的「加载中」，只会让状态栏一直挂着、首屏永远到不了「就绪」。
   */
  test('404 只请求一次，当场进 failed，不再退避重试', async () => {
    const ts = mkTileset({ maxRetries: 2, onError: () => {} });

    let fakeNow = 1000;
    performance.now = () => fakeNow;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response('not found', { status: 404 });
    }) as never;

    const url = 'http://example.com/gone.s3mb';
    await (ts as any)._load(url);

    expect(calls).toBe(1);
    expect(ts.failed.has(url)).toBe(true);
    expect((ts as any).stats.failed).toBe(1);

    // 时间过去多久都不该再请求：404 不会因为等一会儿变成 200
    fakeNow += 60000;
    (ts as any)._enqueue(url);
    await (ts as any)._load(url);
    expect(calls).toBe(1);
  });

  test('410 同样按永久错误处理；普通 5xx 仍然重试', async () => {
    const ts = mkTileset({ maxRetries: 2, onError: () => {} });
    let fakeNow = 1000;
    performance.now = () => fakeNow;

    let gone = 0;
    globalThis.fetch = (async () => {
      gone++;
      return new Response('gone', { status: 410 });
    }) as never;
    await (ts as any)._load('http://example.com/410.s3mb');
    expect(gone).toBe(1);
    expect(ts.failed.has('http://example.com/410.s3mb')).toBe(true);

    const ts2 = mkTileset({ maxRetries: 2, onError: () => {} });
    let flaky = 0;
    globalThis.fetch = (async () => {
      flaky++;
      return new Response('boom', { status: 503 });
    }) as never;
    await (ts2 as any)._load('http://example.com/503.s3mb');
    expect(flaky).toBe(1);
    expect(ts2.failed.size).toBe(0); // 5xx 是瞬时故障，还要重试
  });
});

describe('4. 拾取 ID 回收复用（2 字节上限）', () => {
  test('释放的 ID 会被下一个网格复用，不会无限增长', () => {
    const layer = new S3MLayer({ configUrl: 'http://example.com/a.scp' });
    const a = (layer.viewer as any)._allocPickId();
    const b = (layer.viewer as any)._allocPickId();
    expect([a, b]).toEqual([0, 1]);

    (layer.viewer as any)._releasePickId(a);
    expect((layer.viewer as any)._allocPickId()).toBe(a);
  });
});

describe('5. 批量改单体样式只重写一次状态纹理', () => {
  test('300 次 setFeatureStyle 合并成 1 次重算；单改一个单体只碰它所在的网格', async () => {
    /** 造一块装了 n 个单体的网格 */
    const makeMesh = (smids: number[]) => {
      const pos: number[] = [];
      const batch: number[] = [];
      smids.forEach((_, i) => {
        const x = i * 2;
        pos.push(x, 0, 0, x + 1, 0, 0, x, 0, 1);
        batch.push(i, i, i);
      });
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      geo.setAttribute('aBatchId', new THREE.Float32BufferAttribute(batch, 1));
      geo.computeBoundingBox();
      const mesh = new THREE.Mesh(geo, createStyledMaterial({ uniforms: createSharedUniforms() }));
      const pickInfo: Record<string, unknown> = {};
      smids.forEach((smid, i) => {
        pickInfo[smid] = { batchId: i };
      });
      mesh.userData.geoRef = { pickInfo, entities: [] };
      return mesh;
    };

    const layer = new S3MLayer({});
    const smids = Array.from({ length: 300 }, (_, i) => i + 1);
    const mesh = makeMesh(smids);
    (layer.viewer as any)._pickables.set(1, { datasetId: 'd', mesh, tile: {}, skeletonName: '' } as never);
    (layer.viewer as any)._indexMeshSmids(mesh);

    let calls = 0;
    const original = (layer.viewer as any)._applyOverridesToMesh.bind(layer.viewer);
    (layer.viewer as any)._applyOverridesToMesh = (m: any) => {
      calls++;
      original(m);
    };

    for (const smid of smids) layer.setFeatureStyle(smid, { color: '#ff0000' });
    expect(calls).toBe(0); // 同步块内不该立刻重算
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toBe(1); // 300 次调用应合并成 1 次

    const data = mesh.material.userData.uBatchTex.value.image.data;
    expect(mesh.material.userData.uBatchTexActive.value).toBe(1); // 有样式时要打开状态纹理
    expect(data[0]).toBeGreaterThan(0.9);
    expect(data[1]).toBeLessThan(0.05); // 第一个单体写成红色

    // 只改其中一个单体时，不该碰不含它的网格
    const other = makeMesh([9001, 9002]);
    (layer.viewer as any)._pickables.set(2, { datasetId: 'd', mesh: other, tile: {}, skeletonName: '' } as never);
    (layer.viewer as any)._indexMeshSmids(other);
    calls = 0;
    layer.setFeatureStyle(9001, { color: '#00ff00' });
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toBe(1);
  });
});

describe('6. uHeightMin / uHeightMax 增量维护', () => {
  test('进出网格只做 O(1) 滚动，淘汰边界值时才 O(n) 重算', () => {
    const layer = new S3MLayer({});
    const boxAt = (z0: number, z1: number) => {
      const geo = new THREE.BoxGeometry(1, 1, z1 - z0);
      geo.translate(0, 0, (z0 + z1) / 2);
      geo.computeBoundingBox();
      return new THREE.Mesh(geo, new THREE.MeshBasicMaterial());
    };

    const a = boxAt(0, 10);
    const b = boxAt(5, 80);
    const c = boxAt(-2, 30);
    for (const m of [a, b, c]) (layer.viewer as any)._addMeshHeight(m);

    const near = (x: number, y: number) => Math.abs(x - y) < 1e-6;
    expect(near(layer.uniforms.uHeightMin.value, -2)).toBe(true);
    expect(near(layer.uniforms.uHeightMax.value, 80)).toBe(true);

    // 淘汰非边界网格：不动全局值
    (layer.viewer as any)._removeMeshHeight(a);
    expect(near(layer.uniforms.uHeightMin.value, -2)).toBe(true);
    expect(near(layer.uniforms.uHeightMax.value, 80)).toBe(true);

    // 淘汰顶到边界的网格：必须回退到次大值，不能留着 80
    (layer.viewer as any)._removeMeshHeight(b);
    expect(near(layer.uniforms.uHeightMax.value, 30)).toBe(true);

    // 清空后回到兜底范围
    (layer.viewer as any)._removeMeshHeight(c);
    expect([layer.uniforms.uHeightMin.value, layer.uniforms.uHeightMax.value]).toEqual([0, 100]);
  });
});

describe('7. 拾取渲染目标缩到 1×1，靠平移 viewport 定位', () => {
  test('1×1 渲染目标 + 平移 viewport，读回单像素；命中解析不变', () => {
    const captured: { target?: any; reads: number[][] } = { reads: [] };
    const fakeRenderer = {
      domElement: { width: 200, height: 100, clientWidth: 200, clientHeight: 100 },
      toneMapping: 1,
      outputColorSpace: 'srgb',
      autoClear: false,
      getRenderTarget: () => null,
      setRenderTarget: (t: any) => {
        // finally 里会切成 null 还原，只记真正的离屏目标
        if (t) captured.target = t;
      },
      getViewport: (v: any) => v.set(0, 0, 200, 100),
      setViewport: () => {},
      getClearColor: (c: any) => c,
      getClearAlpha: () => 1,
      setClearColor: () => {},
      resetState: () => {},
      clear: () => {},
      render: () => {},
      readRenderTargetPixels: (_t: any, x: number, y: number, w: number, h: number, buf: any) => {
        captured.reads.push([x, y, w, h]);
        // 编码：objectId 0 → R=1, G=0；batchId 0 → B=1, A=0
        buf[0] = 1;
        buf[1] = 0;
        buf[2] = 1;
        buf[3] = 0;
      },
    };

    const scene = new THREE.Scene();
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
    geo.setAttribute('aBatchId', new THREE.Float32BufferAttribute([0, 0, 0], 1));
    const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial());
    mesh.userData.pickId = 3;
    scene.add(mesh);

    const picker = new Picker(fakeRenderer as never);
    const hit = picker.pick(scene, new THREE.Camera(), 50, 30);

    expect(captured.target.width).toBe(1);
    expect(captured.target.height).toBe(1);
    // 点击点 (50, 30) → WebGL 行 100-1-30 = 69 → viewport 原点平移成 (-50, -69)
    const vp = captured.target.viewport;
    expect([vp.x, vp.y, vp.z, vp.w]).toEqual([-50, -69, 200, 100]);
    expect(captured.reads[0]).toEqual([0, 0, 1, 1]); // 只读目标里的 1 个像素
    expect(hit).toEqual({ objectId: 0, batchId: 0 });
  });
});

describe('8. 多个 SMID 共用 batchId 时不互相覆盖', () => {
  test('冲突取值确定（首个）、任一隐藏整批隐藏、auditBatches 能列出来', () => {
    const layer = new S3MLayer({});
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 0, 1], 3));
    geo.setAttribute('aBatchId', new THREE.Float32BufferAttribute([0, 0, 0], 1));
    geo.computeBoundingBox();
    const mesh = new THREE.Mesh(geo, createStyledMaterial({ uniforms: createSharedUniforms() }));
    // SMID 1 与 2 共用一个 batch（实测「邻店共 batchId」），3 独立
    mesh.userData.geoRef = {
      pickInfo: { 1: { batchId: 0 }, 2: { batchId: 0 }, 3: { batchId: 1 } },
      entities: [],
    };
    (layer.viewer as any)._pickables.set(1, { datasetId: 'd', mesh, tile: {}, skeletonName: '' } as never);
    (layer.viewer as any)._indexMeshSmids(mesh);

    const data = () => mesh.material.userData.uBatchTex.value.image.data;

    // 两个 SMID 给同一个 batch 上不同颜色：不能出现「后写的说了算」
    const realWarn = console.warn;
    let warned = 0;
    console.warn = () => {
      warned++;
    };
    try {
      layer.setFeatureStyle(1, { color: '#ff0000' });
      layer.setFeatureStyle(2, { color: '#00ff00' });
      layer.flushOverrides();
    } finally {
      console.warn = realWarn;
    }

    expect(data()[0]).toBeGreaterThan(0.9);
    expect(data()[1]).toBeLessThan(0.05); // 取首个 SMID 的红，而不是被后写的绿覆盖
    expect(warned).toBe(1); // 冲突只告警一次，不刷屏

    // 任一隐藏则整批隐藏（batch 粒度没法定点藏其中一间）
    layer.setFilter({ include: [3] });
    layer.flushOverrides();
    expect(data()[0 * 4 + 3]).toBe(FEATURE_HIDDEN_SENTINEL); // SMID 1 被过滤 → batch 0 整批隐藏
    expect(data()[1 * 4 + 3]).toBe(0); // batch 1 不受影响

    // 同一个 batch 既要隐藏又要抬高时，抬高不能把隐藏标记写回去
    layer.setFeatureStyle(1, { color: '#ff0000', elevation: 30 });
    layer.setThematicElevation(new Map([[1, 30]]));
    layer.setFilter({ include: [3] });
    layer.flushOverrides();
    expect(data()[0 * 4 + 3]).toBe(FEATURE_HIDDEN_SENTINEL); // 隐藏必须压过抬高

    const audit = layer.auditBatches();
    expect(audit.conflicts.length).toBe(1);
    expect(audit.conflicts[0].smids).toEqual([1, 2]);
    expect(audit.batches).toBe(2);
    expect(audit.conflictingSmids).toBe(2);
  });
});

describe('9. CRN 解码器：魔数先拦、非法数据能明确拒绝', () => {
  test('空数据 / 非 CRN / 全零被魔数挡住；坏 Hx 头进 wasm 后抛明确错误', async () => {
    // 前三种在进 wasm 之前就该被拦掉（省一次 76KB wasm 的实例化）
    await expect(transcodeCRN(new Uint8Array(0))).rejects.toThrow(/为空/);
    await expect(transcodeCRN(new Uint8Array([1, 2, 3, 4]))).rejects.toThrow(/CRN 头/);
    await expect(transcodeCRN(new Uint8Array(64))).rejects.toThrow(/CRN 头/);

    // 带 Hx 头但内容非法：这条路才真正进 wasm，必须抛错而不是崩掉或挂住。
    // 传 expected（生产调用一定会传）：头里读出来的尺寸不可能刚好等于 4×4，
    // 判定于是与 wasm 堆的历史无关 —— 不传 expected 时「头里的宽高」会读到堆残留，
    // 同一个坏输入冷启动被拒、热身后却可能「解」出一个合理尺寸。
    const fake = new Uint8Array(64);
    fake.set([0x48, 0x78, 0x00, 0x6e]);
    await expect(transcodeCRN(fake, { width: 4, height: 4 })).rejects.toThrow(/CRN|crunch|尺寸/);
  });
});

describe('10. 淘汰选择：只裁「已交棒的父瓦」；脏数据（childTile 指回自己）不得永久卡住', () => {
  test('父瓦已把显示交给子瓦 → 裁父瓦；正在显示的叶子不动', () => {
    const makeSet = (removed: string[]) => mkTileset({ maxTiles: 1, onTileRemoved: (n: any) => removed.push(n.url) });
    stallFetch();

    const removedA: string[] = [];
    const tsA = makeSet(removedA);
    const parent = mkNode('parent', 'child', 1, 900) as any;
    const child = mkNode('child', null, 9, 10) as any;
    parent.group.visible = false; // 已交棒
    child.group.visible = true;
    tsA.nodes.set('parent', parent);
    tsA.nodes.set('child', child);

    (tsA as any)._trimBudget();
    expect(removedA).toEqual(['parent']); // 裁掉没人依赖的父瓦
    expect(tsA.nodes.has('child')).toBe(true); // 正在显示的叶子保留

    // 脏数据：childTile 指回自己，历史上会在这里永久拒绝加载
    const removedB: string[] = [];
    const tsB = makeSet(removedB);
    tsB.nodes.set('self', mkNode('self', 'self', 1, 900) as never);
    tsB.nodes.set('other', mkNode('other', 'other', 5, 500) as never);
    (tsB as any)._trimBudget();
    expect(removedB.length).toBe(1); // 至少能裁一块，不会卡死
  });

  test('入队不再靠「先删旧的」腾位置', () => {
    const removed: string[] = [];
    const ts = mkTileset({ maxTiles: 2, onTileRemoved: (n: any) => removed.push(n.url) });
    stallFetch();
    ts.nodes.set('a', mkNode('a', null, 1, 900) as never);
    ts.nodes.set('b', mkNode('b', null, 5, 500) as never);
    (ts as any)._enqueue('http://example.com/new2.s3mb');
    expect(removed).toEqual([]);
    expect(ts.pending.size + (ts as any)._queue.length).toBe(1); // 新瓦片正常进队列
  });
});

describe('11. 瓦片层级可见性切换（HLOD 互斥，防止父子重叠 Z-fighting）', () => {
  test('父子瓦片按 LOD 正确互斥显示，同区域只保留一层网格', () => {
    stallFetch();

    const ts = mkTileset({ maxTiles: 10 });
    const mkNodeWithSphere = (url: string, childUrl: string | null, radius: number, rangeValue: number) => {
      const group = new THREE.Group();
      group.visible = true;
      return {
        url,
        tile: {},
        group,
        sphere: { center: { x: 0, y: 0, z: 0 }, radius },
        rangeValue,
        rangeMode: 1, // pixelSizeOnScreen
        childUrl,
        childUrls: childUrl ? [childUrl] : [],
        state: 'ready',
      };
    };

    const parent = mkNodeWithSphere('http://example.com/parent.s3mb', 'http://example.com/child.s3mb', 50, 20);
    const child = mkNodeWithSphere('http://example.com/child.s3mb', null, 50, 0);
    ts.nodes.set(parent.url, parent as never);
    ts.rootUrls.push(parent.url);

    // 1. 视距较远（视深 20000m，屏幕像素 ≈ 4.3 < rangeValue 20）：父瓦片可见
    //    像素公式与官方一致：pix = ((H/2)/tan(22.5°)) * (r/d) * 2
    ts.update([0, 0, 20000], Math.PI / 3, 1000);
    expect(parent.group.visible).toBe(true);

    // 2. 靠近（视深 100m，像素放大 > 20）但子瓦片尚未载入：父瓦片必须保持显示以防破洞
    ts.update([0, 0, 100], Math.PI / 3, 1000);
    expect(parent.group.visible).toBe(true);

    // 3. 子瓦片就绪后：父隐藏、子显示，彻底杜绝 Z-fighting
    ts.nodes.set(child.url, child as never);
    ts.update([0, 0, 100], Math.PI / 3, 1000);
    expect(parent.group.visible).toBe(false);
    expect(child.group.visible).toBe(true);

    // 4. 再次拉远（dist 20000m，metric ≈ 4.3 < 20）：父瓦片恢复、子瓦片隐藏
    ts.update([0, 0, 20000], Math.PI / 3, 1000);
    expect(parent.group.visible).toBe(true);
    expect(child.group.visible).toBe(false);
  });
});

describe('12. EdgeDecorator 的 host 绑定必须跟 mount 后的活实例走（GPU 描边静默失效）', () => {
  /**
   * 0048a99 拆分 S3MViewer 时，EdgeHost 的 scene / renderer / camera 被写成构造期的
   * **值快照** —— 而 mount() 与 restoreContext() 都会换掉这三个对象，于是
   * `renderGpuEdges` 读到的 renderer 恒为 null、静默 return：`edges: 'gpu'` 完全不画。
   * 这里锁定：mount 之后（renderer / scene / camera 已替换成新实例）GPU 描边
   * 必须真的跑两遍渲染（法线 RT + 全屏 quad）。
   */
  test('edges: gpu 在 mount 后仍然后处理（host 不能拿构造期的 null renderer）', () => {
    stallFetch();
    const v = new S3MViewer({ style: { edges: 'gpu' } });
    v.sceneAnchor = { x: 0, y: 0, z: 0, meterInMercator: 1 };
    // 模拟 mount：scene / renderer / camera 全部换成新实例（值快照会全部失联）
    let renders = 0;
    (v as unknown as { canvas: unknown }).canvas = { width: 200, height: 100 };
    (v as unknown as { camera: unknown }).camera = new THREE.PerspectiveCamera();
    (v as unknown as { renderer: unknown }).renderer = {
      getContext: () => ({ isContextLost: () => false }),
      capabilities: { isWebGL2: true },
      setViewport: () => {},
      resetState: () => {},
      setRenderTarget: () => {},
      getClearColor: (c: THREE.Color) => c,
      setClearColor: () => {},
      getClearAlpha: () => 1,
      setClearAlpha: () => {},
      clear: () => {},
      render: () => {
        renders++;
      },
      dispose: () => {},
    };

    v.renderFrame({
      mvp: new THREE.Matrix4().identity().toArray(),
      cameraEnu: [0, 0, 1000],
      fovRad: 0.6,
      canvasHeight: 100,
    });

    // 直渲 1 次 + GPU 描边 2 次（法线 RT + 全屏 quad）= 3。host 绑定失效时只有 1 次。
    expect(renders).toBe(3);
    v.dispose();
  });
});

describe('13. 地形/影像缓存（Terrainz / Type=Image）不能伪装成「缺少 root tile」（issue #7）', () => {
  /**
   * 混合服务（模型 + 地形 + 影像共存）里，地形/影像数据集的 config 是按
   * Level0Width/Level0Height + Levels 金字塔寻址的栅格缓存 XML，**没有瓦片清单**。
   * 修复前它们一路走到 `if (!roots.length) throw new Error('配置中缺少 root tile')`，
   * 把「不支持的数据类型」伪装成「配置缺字段」，排查会被带偏。
   *
   * 夹具是真实服务（supermapol 3D-OlympicGreen_Plan）的两个 config，抓取于 2026-10-30：
   *   beijingdem → SuperMapCache XML，FileExtentName = Terrainz（地形，无瓦片清单）
   *   beijingimg → SuperMapCache_Unicode XML，FileExtentName = jpg_png + Type = Image（影像）
   * 注意 issue 里的猜测（影像 = Imagez/Image）与实测不符：影像的 FileExtentName 是
   * 文件扩展名样式（jpg_png），可靠判别字段是 <sml:Type>Image</sml:Type>。
   */
  const TERRAIN_XML = readFileSync(join(import.meta.dir, '../fixtures/osgb/SuperMapCache-Terrainz.xml'), 'utf8');
  const IMAGE_XML = readFileSync(join(import.meta.dir, '../fixtures/osgb/SuperMapCache-Image.xml'), 'utf8');
  const MODEL_XML = readFileSync(join(import.meta.dir, '../fixtures/osgb/SuperMapCache-OSGB.xml'), 'utf8');
  const DEM_CONFIG =
    'https://www.supermapol.com/realspace/services/3D-OlympicGreen_Plan/rest/realspace/datas/beijingdem/config';

  const mockConfigFetch = (body: string) => {
    globalThis.fetch = (async () =>
      new Response(body, { status: 200, headers: { 'Content-Type': 'application/xml' } })) as unknown as typeof fetch;
  };

  test('parseConfigText 带出 fileExtentName / cacheType：两种栅格缓存都认得出，且都没有瓦片清单', () => {
    const dem = parseConfigText(TERRAIN_XML);
    expect(dem.fileExtentName).toBe('Terrainz');
    expect(dem.cacheType).toBeUndefined();
    expect((dem.rootTiles as unknown[]).length).toBe(0);

    const img = parseConfigText(IMAGE_XML);
    expect(img.fileExtentName).toBe('jpg_png');
    expect(img.cacheType).toBe('Image');
    expect((img.rootTiles as unknown[]).length).toBe(0);
  });

  test('classifyDatasetKind：Terrainz → terrain、Type=Image → imagery、模型 / 无标记 → model', () => {
    expect(classifyDatasetKind(parseConfigText(TERRAIN_XML))).toBe('terrain');
    expect(classifyDatasetKind(parseConfigText(IMAGE_XML))).toBe('imagery');
    // 模型类（OSGB 倾斜摄影 XML、JSON 的 dataType）与没有任何标记的一律按模型走，
    // 保证「不传 / 认不出」时行为与旧版逐字一致（不变式 ①）
    expect(classifyDatasetKind(parseConfigText(MODEL_XML))).toBe('model');
    expect(classifyDatasetKind({ dataType: 'BIM' })).toBe('model');
    expect(classifyDatasetKind({})).toBe('model');
  });

  test('init 拿到地形 config：报「是地形缓存」而不是「缺少 root tile」，也不再先吐锚点 warning', async () => {
    mockConfigFetch(TERRAIN_XML);
    const warns: unknown[][] = [];
    const realWarn = console.warn;
    console.warn = (...args: unknown[]) => warns.push(args);
    try {
      const ts = mkTileset({ configUrl: DEM_CONFIG });
      let err: unknown;
      try {
        await ts.init();
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(Error);
      const msg = String((err as Error).message);
      expect(msg).toContain('beijingdem'); // 数据集名来自 configUrl，一眼能对上服务里的哪个数据集
      expect(msg).toContain('地形');
      expect(msg).toContain('Terrainz');
      expect(msg).toContain('仅支持模型类');
      expect(msg).not.toContain('缺少 root tile'); // 病因说清楚了，别再留误导文案
      expect((err as { datasetKind?: string }).datasetKind).toBe('terrain'); // 程序化判别用
      // 修复前：先吐「position 与 geoBounds 不一致」再抛误导性错误；前置识别后 warning 不该出现
      expect(
        warns.map((w) => String(w[0])).some((s) => s.includes('position 与 geoBounds 不一致'))
      ).toBe(false);
    } finally {
      console.warn = realWarn;
    }
  });

  test('init 拿到影像 config（Type=Image）：同样前置拒绝', async () => {
    mockConfigFetch(IMAGE_XML);
    const ts = mkTileset({
      configUrl:
        'https://www.supermapol.com/realspace/services/3D-OlympicGreen_Plan/rest/realspace/datas/beijingimg/config',
    });
    let err: unknown;
    try {
      await ts.init();
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    const msg = String((err as Error).message);
    expect(msg).toContain('beijingimg');
    expect(msg).toContain('影像');
    expect(msg).toContain('Image');
    expect(msg).toContain('仅支持模型类');
    expect(msg).not.toContain('缺少 root tile');
  });

  test('「缺少 root tile」带上类型上下文：能一眼看出 config 是哪种形态', async () => {
    // API.md 记载过的另一个触发面：configUrl 误指向 …/datas 清单 / 桌面导出漏瓦片清单。
    // 病因不同，文案必须能把两种情况区分开。
    mockConfigFetch(JSON.stringify({ dataType: 'BIM' }));
    const ts = mkTileset({ configUrl: 'https://h/iserver/services/3D-x/rest/realspace/datas/Building/config' });
    let err: unknown;
    try {
      await ts.init();
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    const msg = String((err as Error).message);
    expect(msg).toContain('缺少 root tile');
    expect(msg).toContain('dataType=BIM'); // 有什么类型标记就带什么，没有就明说「无类型标记」
  });

  test('模型 XML（OSGBFile）不受影响：init 照常走到根瓦加载', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (/\/config(\?|$)/.test(url)) return new Response(MODEL_XML, { status: 200 });
      return new Response('not found', { status: 404 }); // 根瓦 404：_load 内部吞掉，不影响断言
    }) as unknown as typeof fetch;
    const ts = mkTileset({ configUrl: 'https://h/realspace/datas/Config/config' });
    await ts.init(); // 不抛「仅支持模型类」才算通过 —— 前置识别不能误伤模型缓存
    expect(ts.isS3MV1).toBe(true);
  });
});

describe('14. 父级 CSS transform 缩放时，点击拾取不能被缩放带偏', () => {
  /**
   * `pickFromEvent` 用 `getBoundingClientRect()` 减出偏移量 —— 那是**缩放后的视觉像素**；
   * 而 `Picker.pick` 拿 `canvas.clientWidth/Height`（布局像素，不受 transform 影响）当分母。
   * 两边口径不一致的后果：父级 `scale(s)` 时拾取点等于真实坐标 × s，
   * 实测 `scale(0.5)` 下点中 CCTV 楼会拾到空（偏移后那片是空的）。
   */
  const mkLayer = (rect: { left: number; top: number; width: number; height: number }) => {
    const layer = new S3MLayer({ configUrl: 'http://example.com/a.scp' });
    const canvas = {
      // 口径与 MapLibre 的 DOM.getScale() 一致：rect.width / offsetWidth
      clientWidth: 1000,
      clientHeight: 500,
      offsetWidth: 1000,
      offsetHeight: 500,
      getBoundingClientRect: () => ({ ...rect, right: rect.left + rect.width, bottom: rect.top + rect.height }),
    };
    (layer as unknown as { _map: unknown })._map = { getCanvas: () => canvas };
    const calls: Array<[number, number]> = [];
    (layer.viewer as unknown as { pick: (x: number, y: number) => null }).pick = (x, y) => {
      calls.push([x, y]);
      return null;
    };
    return { layer, calls };
  };

  test('scale(0.5)：视觉像素要先还原成布局像素再拾取', () => {
    const { layer, calls } = mkLayer({ left: 10, top: 20, width: 500, height: 250 });
    // 视觉上 (260, 145) = 布局上 (10 + 500, 20 + 250)
    layer.pickFromEvent({ clientX: 260, clientY: 145 } as MouseEvent);
    expect(calls[0]).toEqual([500, 250]);
  });

  test('没有 transform 时换算严格为 1，坐标与改动前逐像素相同', () => {
    const { layer, calls } = mkLayer({ left: 10, top: 20, width: 1000, height: 500 });
    layer.pickFromEvent({ clientX: 260, clientY: 145 } as MouseEvent);
    expect(calls[0]).toEqual([250, 125]);
  });

  test('取不到 rect（宽高为 0）时不能除零，退回不做缩放补偿', () => {
    const { layer, calls } = mkLayer({ left: 0, top: 0, width: 0, height: 0 });
    layer.pickFromEvent({ clientX: 100, clientY: 50 } as MouseEvent);
    expect(calls[0]).toEqual([100, 50]);
  });
});

/**
 * 12. `setClipping()` 对高斯泼溅静默无效。
 *
 * 平面挂在 `renderer.clippingPlanes` 上，three 只会把它注入内置材质 / 带 clipping
 * chunk 的 shader；泼溅用的是纯 ShaderMaterial，既没有 `clipping: true`（three 的
 * WebGLRenderer 对 ShaderMaterial 要求显式打开），也没有那四段 include，于是
 * `setClipping()` 切掉了网格却切不掉泼溅，画面上两种几何互相穿模。
 *
 * 修法不是自己维护一份平面 uniform（模块级单例会在多个 S3MLayer 之间串味），
 * 而是让显示与拾取两套泼溅材质都走 three 的标准裁剪通道：图层级由各自的 renderer
 * 保证，GPU 拾取用同一个 renderer，也就自动跟着裁，不会点中被切掉的高斯。
 */
describe('回归：3DGS 材质必须响应 renderer.clippingPlanes', () => {
  const vertexChunks = ['clipping_planes_pars_vertex', 'clipping_planes_vertex'];
  const fragmentChunks = ['clipping_planes_pars_fragment', 'clipping_planes_fragment'];
  const allChunks = [...vertexChunks, ...fragmentChunks];

  const cases: Array<[string, THREE.ShaderMaterial]> = [
    ['显示材质', createSplatMaterial()],
    ['拾取材质', createSplatPickMaterial(1)],
  ];

  const chunk = (name: string): string =>
    (THREE.ShaderChunk as unknown as Record<string, string>)[name] ?? '';

  test('three 的四个 clipping chunk 名仍然存在（改名会让 include 静默失效）', () => {
    for (const name of allChunks) {
      expect(chunk(name).length).toBeGreaterThan(0);
    }
  });

  test('未设裁剪时四段 chunk 展开为空，默认渲染路径逐字不变', () => {
    for (const name of allChunks) {
      expect(chunk(name)).toContain('#if NUM_CLIPPING_PLANES > 0');
    }
  });

  test.each(cases)('%s 开启 clipping 并注入四段 chunk', (_label, mat) => {
    expect(mat.clipping).toBe(true);
    for (const name of vertexChunks) {
      expect(mat.vertexShader).toContain(`#include <${name}>`);
    }
    for (const name of fragmentChunks) {
      expect(mat.fragmentShader).toContain(`#include <${name}>`);
    }
  });

  test.each(cases)('%s 的顶点着色器提供 mvPosition', (_label, mat) => {
    // clipping_planes_vertex 展开后是 `vClipPosition = - mvPosition.xyz`
    expect(chunk('clipping_planes_vertex')).toContain('mvPosition');
    expect(mat.vertexShader).toContain('mvPosition');
  });

  test.each(cases)('%s 在最前面执行裁剪', (_label, mat) => {
    const frag = mat.fragmentShader;
    const clipAt = frag.indexOf('#include <clipping_planes_fragment>');
    expect(clipAt).toBeGreaterThanOrEqual(0);
    // 高斯核 / 颜色编码之前就得 discard，否则被裁掉的高斯仍可能写进拾取 RT
    const ownDiscard = frag.replace('#include <clipping_planes_fragment>', '').indexOf('discard');
    expect(clipAt).toBeLessThan(ownDiscard === -1 ? frag.length : ownDiscard);
  });

  test('buildClipPlanes 的保留侧与 THREE.Plane.distanceToPoint 同号', () => {
    const planes = buildClipPlanes({ type: 'box', a: [-2, -2, -2], b: [2, 2, 2] });
    expect(planes.length).toBe(6);
    const inside: [number, number, number] = [0, 0, 0];
    const outside: [number, number, number] = [9, 0, 0];
    for (const p of planes) {
      const three = new THREE.Plane(new THREE.Vector3(...p.normal), p.constant);
      expect(three.distanceToPoint(new THREE.Vector3(...inside)) >= 0)
        .toBe(isPointKept([p], inside));
      expect(three.distanceToPoint(new THREE.Vector3(...outside)) >= 0)
        .toBe(isPointKept([p], outside));
    }
  });
});

/* ---------------------------------------------------------------- 13. 淘汰回调不能依赖 entry */

/**
 * `TileBudget.evictTileNode` 只给 `onTileRemoved(node)` 一个参数，`S3MViewer` 那边
 * 转成 `_unregisterTile(node, entry)` 时 `entry` 就是 `undefined`。
 *
 * 原来的 `unregisterTile` 末尾写死 `entry.root.remove(node.group)`，于是**每一次**
 * 预算淘汰 / 距离回收都在这里抛 TypeError。异常发生在 pickId 清理之后，所以画面
 * 看着没事，实际后果是：纹理引用不减（材质永不回收）、`_reclaimFarSubtiles` 的
 * 循环中断（后面的波次不执行）、当帧收尾被吞。
 *
 * 用户看到的是「路面有条状空洞 + 贴图错乱 + 点建筑显示成桥梁」。
 */
describe('淘汰回调不依赖 entry', () => {
  function buildRegistry() {
    const pickables = new Map<number, unknown>();
    const released: number[] = [];
    const host: Record<string, unknown> = {
      picks: { pickables },
      releasePickId: (id: number) => released.push(id),
      edges: { unregisterNativeLine: () => {} },
      pointClouds: new Map(),
      animator: { unregister: () => {} },
      sel: { selectedMeshes: [], selection: null, replayOnto: () => {} },
      select: () => {},
      smidMeshes: new Map(),
      unindexMeshSmids: () => {},
      heights: { remove: () => {} },
      featureStyles: { disposeMesh: () => {} },
    };
    return { host: host as never, pickables, released };
  }

  test('entry 缺失时不抛错，且 pickId 与场景节点都被摘干净', () => {
    const { host, pickables, released } = buildRegistry();
    const reg = new TileRegistry(host);

    const group = new THREE.Group();
    const mesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
    (mesh.userData as Record<string, unknown>).pickId = 7;
    group.add(mesh);
    pickables.set(7, { mesh, datasetId: 'Building@CBD' });

    const parent = new THREE.Group();
    parent.add(group);
    const node = { url: 'http://example.com/a.s3mblock', group };

    // 关键：不传 entry（和 TileBudget 的真实调用一致）
    expect(() => reg.unregisterTile(node as never)).not.toThrow();

    expect(pickables.has(7)).toBe(false);
    expect(released).toEqual([7]);
    expect((mesh.userData as Record<string, unknown>).pickId).toBeUndefined();
    expect(group.parent).toBeNull();
  });
});

/* ---------------------------------------------------------------- 14. leaf 图集不能越界写 */

/**
 * `composeLeafAtlas` 曾按精灵**自身**宽高整行拷贝，起点是 `subTexInfos` 的 offset。
 * 图集里存在 `img.width > sub.width` 的精灵（历史重排版过的旧图集），多出来的部分
 * 会盖住隔壁精灵 —— 视觉上就是贴图串位、同一块图案重复出现。
 *
 * 构造：格子 B 在右（x=2..3），格子 A 在左（x=0..1）但它的精灵宽 4。遍历顺序
 * 让 A 后画，于是越界的部分会覆盖 B —— 旧实现里 x=2/3 变成 A 的颜色。
 */
describe('leaf 图集按声明格子裁剪', () => {
  test('精灵比格子宽时，多出来的部分不能写进邻居格子', () => {
    const solid = (w: number, h: number, v: number) => {
      const data = new Uint8Array(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        data[i * 4] = v;
        data[i * 4 + 1] = v;
        data[i * 4 + 2] = v;
        data[i * 4 + 3] = 255;
      }
      return { id: v, width: w, height: h, compressType: 0, pixelFormat: 28, data };
    };

    const tex = {
      width: 4,
      height: 2,
      subTexInfos: [
        { subName: 'b', offsetX: 2, offsetY: 0, width: 2, height: 2 },
        // A 声明只有 2 宽，但精灵是 4 宽
        { subName: 'a', offsetX: 0, offsetY: 0, width: 2, height: 2 },
      ],
    };
    const sprites = new Map([
      ['b', { source: 'B', image: solid(2, 2, 10) }],
      ['a', { source: 'A', image: solid(4, 2, 200) }],
    ]);

    const out = composeLeafAtlas(tex as never, sprites as never)!;
    expect(out).not.toBeNull();
    const at = (x: number, y: number) => out.data[(y * out.width + x) * 4]!;
    // 左格子是 A
    expect(at(0, 0)).toBe(200);
    // 右格子必须是 B，不能被 A 越界覆盖
    expect(at(2, 0)).toBe(10);
    expect(at(3, 0)).toBe(10);
  });
});

/* ==================================================================
 * 15~22：第二次审计（边界条件与逻辑漏洞）确认过的真 bug
 * ================================================================== */

/* ---------------------------------------------------------------- 15. 提交闸门 */

/**
 * `_flushHeldCommits()` 用 `_lastFrameMs > 16` 判「上一帧是不是卡了」，但
 * `_lastFrameMs` 记的是**相邻两帧起点的墙钟间隔**（60Hz 恒 ≥ 16.67ms），
 * 而不是 `renderFrame()` 自己的执行耗时。
 *
 * 后果：60Hz 屏幕上，交互期暂缓的瓦片被永久拒收（每次进来都 `_requestRepaint()`
 * 自我续命，于是不停重绘又永远不放闸）。真正要防的是「渲染本身已经超预算」，
 * 那必须看耗时，不能看间隔。
 */
describe('15. 提交闸门看「渲染耗时」，不看「帧间隔」', () => {
  function viewerWithHeldTile() {
    const v = new S3MViewer({ canvas: null, container: null } as never);
    const box = { flushed: 0, repaints: 0 };
    const tileset = {
      heldCommits: 1,
      flushHeldCommits: () => {
        box.flushed++;
        return 1;
      },
      dispose: () => {},
    };
    (v as unknown as { _datasetManager: { datasets: Map<string, unknown> } })._datasetManager.datasets.set('d', {
      id: 'd',
      root: new THREE.Group(),
      options: {},
      visible: true,
      error: null,
      tileset,
    });
    const internals = v as unknown as Record<string, unknown>;
    internals._onRequestRepaint = () => {
      box.repaints++;
    };
    // 相机早就停手了，只剩闸门这一条判据
    internals._lastMovingAt = performance.now() - 5000;
    return { v, box, internals };
  }

  test('60Hz（帧间隔 16.8ms）下暂缓的瓦片必须放行', () => {
    const { v, box, internals } = viewerWithHeldTile();
    internals._lastFrameMs = 16.8; // 60Hz 的正常帧间隔
    (internals._flushHeldCommits as () => void).call(v);
    expect(box.flushed).toBe(1);
    v.dispose();
  });

  test('渲染真的超预算（耗时 > 16ms）时仍然拒收', () => {
    const { v, box, internals } = viewerWithHeldTile();
    internals._lastFrameMs = 5; // 间隔很短，但上一帧渲染很慢
    internals._frameCostMs = 30;
    (internals._flushHeldCommits as () => void).call(v);
    expect(box.flushed).toBe(0);
    expect(box.repaints).toBeGreaterThan(0);
    v.dispose();
  });
});

/* ------------------------------------------------------------ 16. 共享 Worker */

/**
 * `TileSource._worker()` 取的是**进程级单例**，而 `dispose()` 直接对它调用
 * `dispose()` → `_die('dispose')`：终止 Worker、拒绝所有数据集的在途请求，
 * 并把 `sharedClient.dead` 置 true；`getSharedS3MWorker()` 见到 dead 之后
 * **永久返回 null**，整个页面（含后续新加的数据集）全部退回主线程解析。
 */
describe('16. 数据集 dispose 不能殃及进程级共享 Worker', () => {
  test('TileSource.dispose() 只解除本数据集的引用，不 terminate 单例', () => {
    const src = new TileSource(
      {
        authenticate: undefined,
        groupCache: new Map(),
        groupCacheLimit: () => 24,
        useWorker: () => true,
        vertexAttributeDescript: () => undefined,
        classicParser: async () => ({ tile: {} }),
        blockParser: async () => ({ groups: [] }),
      } as never,
      null
    );
    let terminated = 0;
    (src as unknown as { _workerClient: unknown })._workerClient = {
      dead: false,
      dispose: () => {
        terminated++;
      },
    };
    src.dispose();
    expect(terminated).toBe(0);
  });
});

/* -------------------------------------------------------- 17. 共享单例材质 */

/**
 * `unregisterTile()` / `S3MTileset.dispose()` 无条件 `obj.material.dispose()`。
 * 但泼溅材质、点云材质、选中外扩材质都是**跨瓦片共用的单例**：淘汰任意一块
 * 瓦片就会把同场景（甚至同页面其他图层）的材质一起销毁 —— program、uniform
 * 全部作废，其他瓦片直接不画或画错。
 *
 * 共享的单例打 `userData.s3mShared` 标记，卸载时跳过。
 */
describe('17. 卸载瓦片不能 dispose 跨瓦片共用的单例材质', () => {
  function buildRegistry() {
    const host: Record<string, unknown> = {
      picks: { pickables: new Map() },
      releasePickId: () => {},
      edges: { unregisterNativeLine: () => {} },
      pointClouds: new Set(),
      animator: { unregister: () => {} },
      sel: { selectedMeshes: [], selection: null, replayOnto: () => {} },
      select: () => {},
      smidMeshes: new Map(),
      unindexMeshSmids: () => {},
      heights: { remove: () => {} },
      featureStyles: { disposeMesh: () => {} },
    };
    return new TileRegistry(host as never);
  }

  test('标了 s3mShared 的材质不释放，普通逐瓦材质照旧释放', () => {
    const reg = buildRegistry();
    const shared = new THREE.MeshBasicMaterial();
    (shared.userData as Record<string, unknown>).s3mShared = true;
    let sharedDisposed = 0;
    shared.addEventListener('dispose', () => sharedDisposed++);

    const own = new THREE.MeshBasicMaterial();
    let ownDisposed = 0;
    own.addEventListener('dispose', () => ownDisposed++);

    const group = new THREE.Group();
    group.add(new THREE.Mesh(new THREE.BufferGeometry(), shared));
    group.add(new THREE.Mesh(new THREE.BufferGeometry(), own));

    reg.unregisterTile({ url: 'http://example.com/a.s3mb', group } as never);

    expect(sharedDisposed).toBe(0);
    expect(ownDisposed).toBe(1);
  });

  test('viewer 级外扩材质带共享标记（选中装饰复用它）', () => {
    const v = new S3MViewer({ canvas: null, container: null } as never);
    expect(isSharedMaterial(v.outlineMaterial as never)).toBe(true);
    v.dispose();
  });
});

/* ------------------------------------------------------ 18. worldpos_vertex */

/**
 * `StyleMaterial` 用 `VERT_WORLD` **整体替换** `#include <worldpos_vertex>`，
 * 于是 three 自己的 `worldPosition` 声明没了，而 `shadowmap_vertex` /
 * `envmap_vertex` 还在引用它 —— 一旦启用阴影或环境贴图（`setEnvironment`），
 * GLSL 直接编译失败，整层黑屏。
 */
describe('18. 换掉 worldpos_vertex 时必须保留 three 的 worldPosition', () => {
  test('注入后的顶点着色器仍含 #include <worldpos_vertex>', () => {
    // 先钉住前提：three 的模板里确实有这个名字。改名后 `replace` 会静默 no-op，
    // 这条断言就是「注入点还在」的哨兵。
    expect(THREE.ShaderLib.physical.vertexShader).toContain('#include <worldpos_vertex>');
    const mat = createStyledMaterial({ uniforms: createSharedUniforms() } as never);
    const shader = {
      uniforms: {} as Record<string, unknown>,
      vertexShader: THREE.ShaderLib.physical.vertexShader,
      fragmentShader: THREE.ShaderLib.physical.fragmentShader,
    };
    (mat as unknown as { onBeforeCompile: (s: unknown, r: unknown) => void }).onBeforeCompile(shader, null);
    expect(shader.vertexShader).toContain('#include <worldpos_vertex>');
  });
});

/* ------------------------------------------------------- 19. 逐数据集 shading */

/**
 * `createDatasetUniforms()` 用 `{ ...base }` 浅拷贝，`uFlatShading` 的 `{ value }`
 * 对象被所有数据集共用。而 `TileRegistry` 是**逐瓦片**写 `uFlatShading.value` 的，
 * 于是任一数据集配了 `shading` 就会改掉图层那份，连带污染所有没写 shading 的数据集，
 * `StyleController.applyShading()` 里的 `s3mDatasetShading` 跳过判断也一起失效。
 */
describe('19. 逐数据集 shading 必须各持一份 uniform', () => {
  test('两个数据集各写 shading 互不影响，图层那份也不动', () => {
    const base = createSharedUniforms();
    const flat = createDatasetUniforms(base, { shading: 'flat' });
    const smooth = createDatasetUniforms(base, { shading: 'smooth' });

    expect(flat.uFlatShading).not.toBe(base.uFlatShading);
    expect(smooth.uFlatShading).not.toBe(base.uFlatShading);
    expect(flat.uFlatShading).not.toBe(smooth.uFlatShading);
    expect(flat.uFlatShading.value).toBe(1);
    expect(smooth.uFlatShading.value).toBe(0);
    // 图层那份不受影响：默认 flat
    expect(base.uFlatShading.value).toBe(1);
  });

  test('没写 shading 的数据集继续共享图层那份（图层切换照样自动跟随）', () => {
    const base = createSharedUniforms();
    const ds = createDatasetUniforms(base, { colorA: '#8fa3b8' });
    expect(ds.uFlatShading).toBe(base.uFlatShading);
  });
});

/* ------------------------------------------------ 20. 回收不能挖掉可见瓦片 */

/**
 * `_reclaimFarSubtiles()` 的第二个循环按 `parentUrl` 链向上找「有祖先被判远端」，
 * 命中就整棵摘掉。但 `far` 集合是**隐藏节点**的距离判据算出来的：父瓦因为
 * 「子瓦已接手显示」而被隐藏、同时又被判远端，是很正常的状态 —— 这时它下面
 * **正在屏幕上画**的子瓦会被一起淘汰，画面当场开洞，下一帧又重拉，形成抖动。
 */
describe('20. 回收远端子瓦时不能连带淘汰正在显示的瓦片', () => {
  function tree() {
    const ts = mkTileset() as any;
    const node = (url: string, parentUrl: string | null, rangeValue: number, radius: number, visible: boolean) => ({
      url,
      tile: {},
      group: Object.assign(new THREE.Group(), { visible }),
      sphere: { center: { x: 0, y: 0, z: 0 }, radius },
      rangeValue,
      rangeMode: 1,
      childUrls: [],
      childUrl: null,
      parentUrl,
      state: 'ready',
      stats: { meshes: 1, vertices: 3, triangles: 1, memory: 1 },
    });
    const root = node('root', null, 50, 100, false);
    const parent = node('p', 'root', 586, 100, false); // 已交棒给子瓦 → 隐藏
    const child = node('c', 'p', 586, 100, true); // 正在显示
    root.childUrls = ['p'];
    parent.childUrls = ['c'];
    ts.nodes.set('root', root);
    ts.nodes.set('p', parent);
    ts.nodes.set('c', child);
    ts.rootUrls.push('root');
    // `_rootUrlSet` 平时在 init() 里由 config 的 roots 填，这里直接补上
    ts._rootUrlSet.add('root');
    return ts;
  }

  test('父瓦被判远端时，可见的子瓦必须留下', () => {
    const ts = tree();
    // 相机挪到 10km 外：两个节点的 pix 都远小于 rangeValue
    ts._reclaimFarSubtiles([10000, 0, 0], 1000, 1);
    expect(ts.nodes.has('p')).toBe(false); // 隐藏的父瓦可以回收
    expect(ts.nodes.has('c')).toBe(true); // 正在显示的绝不能动
  });

  test('rangeMode === 0 时 rangeValue 是米，不能拿去和像素比', () => {
    const mk = (url: string, parentUrl: string | null, rangeValue: number, at: number) => ({
      url,
      tile: {},
      group: Object.assign(new THREE.Group(), { visible: false }),
      sphere: { center: { x: at, y: 0, z: 0 }, radius: 100 },
      rangeValue,
      rangeMode: 0, // Distance_From_EyePoint：rangeValue 单位是米
      childUrls: [],
      childUrl: null,
      parentUrl,
      state: 'ready',
      stats: { meshes: 1, vertices: 3, triangles: 1, memory: 1 },
    });

    // 相机在原点。近处这块离 100 m、声明有效范围 4000 m —— 必须留下；
    // 另一块离 6 km，超出 4000 m / 0.8 = 5000 m → 可以回收。
    const ts = mkTileset() as any;
    ts.nodes.set('root', mk('root', null, 4000, 0));
    ts.nodes.set('near', mk('near', 'root', 4000, 100));
    ts.nodes.set('far', mk('far', 'root', 4000, 6000));
    ts.rootUrls.push('root');
    ts._rootUrlSet.add('root');

    ts._reclaimFarSubtiles([0, 0, 0], 1000, 1);
    expect(ts.nodes.has('near')).toBe(true);
    expect(ts.nodes.has('far')).toBe(false);
  });
});

/* ------------------------------------------------------ 21. 退避残留不空转 */

/**
 * `_retryAt` / `_retryCount` 在成功加载或移出视口后从不清理。
 * `pendingWork` 把它们算成「还有活要干」，于是按需渲染的宿主会永远
 * `triggerRepaint()` —— 60fps 空转，白耗 GPU 与电。
 */
describe('21. 重试成功后必须清掉 _retryAt / _retryCount 残留', () => {
  test('失败一次 + 重试成功：不留退避残留，pendingWork 归零', async () => {
    const ts = mkTileset({ useWorker: false, maxRetries: 3, onError: () => {} }) as any;
    let fakeNow = 1000;
    performance.now = () => fakeNow;

    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1) throw new Error('瞬时抖动');
      return { ok: true, status: 200, headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(4) };
    }) as never;
    ts._parseClassicTile = async () => ({
      tile: {
        version: 1,
        compressedType: 0,
        options: 0,
        groupNode: { pageLods: [] },
        geoPackage: {},
        textures: {},
        materials: { materials: [] },
        pickInfo: {},
        bytesRead: 0,
        bytesTotal: 0,
      },
    });

    const url = 'http://example.com/retry.s3mb';
    await ts._load(url);
    expect(ts._retryAt.has(url)).toBe(true); // 第一次失败 → 进入退避

    fakeNow += 10000;
    await ts._load(url);
    expect(ts.nodes.has(url)).toBe(true); // 第二次成功
    expect(ts._retryAt.has(url)).toBe(false);
    expect(ts._retryCount.has(url)).toBe(false);

    // 瓦片日后被淘汰（不在 nodes 里）也不能再被 pendingWork 统计
    ts.nodes.delete(url);
    expect(ts.pendingWork).toBe(0);
  });
});

/* -------------------------------------------------------- 23. 相对导入后缀 */

/**
 * `dispose()` 没有 `_disposed` 标记，也不终止在途请求与队列：`_load()` 跨多个
 * `await` 恢复后照样建几何、建纹理、写 `nodes` 并触发 `_onTile()`，
 * `.finally()` 还会继续 `_pump()` 拉新瓦片 —— 已销毁的数据集继续发请求、
 * 泄漏新建的 GPU 资源，甚至把瓦片插回场景。
 */
describe('22. dispose 之后在途的加载不能把瓦片插回场景', () => {
  test('dispose 时还没回来的瓦片，回来后必须丢弃', async () => {
    const ts = mkTileset({ useWorker: false }) as any;
    let release: ((v: unknown) => void) | null = null;
    globalThis.fetch = (() =>
      new Promise((res) => {
        release = res;
      })) as never;
    ts._parseClassicTile = async () => ({
      tile: {
        version: 1,
        compressedType: 0,
        options: 0,
        groupNode: { pageLods: [] },
        geoPackage: {},
        textures: {},
        materials: { materials: [] },
        pickInfo: {},
        bytesRead: 0,
        bytesTotal: 0,
      },
    });
    const committed: string[] = [];
    ts._onTile = (n: { url: string }) => committed.push(n.url);

    const url = 'http://example.com/late.s3mb';
    const loading = ts._load(url);
    // 等调度切片让出去、真正走到 fetch（`_slicer.breathe()` 是异步的）
    await new Promise((r) => setTimeout(r, 30));
    expect(typeof release).toBe('function');
    ts.dispose();
    release!({ ok: true, status: 200, headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(4) });
    await loading;

    expect(ts.nodes.has(url)).toBe(false);
    expect(committed).toEqual([]);
    expect(ts.pendingWork).toBe(0);
  });
});

/**
 * 包内所有相对导入都必须带 `.js` 后缀（ESM 规范要求）。
 * bun / vite 会自动补后缀，所以少写一个在本地永远看不出来；但 Node 原生 ESM /
 * Deno / 浏览器 Import Map 下加载即 `ERR_MODULE_NOT_FOUND`，整包起不来。
 */
describe('23. 源码里的相对导入必须带 .js 后缀', () => {
  test('两个包的 src 下没有无后缀的相对导入', () => {
    const roots = ['packages/s3m-three/src', 'packages/s3m-maplibre/src'];
    const bad: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.name.endsWith('.ts')) {
          const text = readFileSync(full, 'utf8');
          for (const m of text.matchAll(/from\s+'(\.\.?\/[^']+)'/g)) {
            const spec = m[1]!;
            if (!/\.(js|json|css)$/.test(spec)) bad.push(`${full}: ${spec}`);
          }
        }
      }
    };
    for (const r of roots) walk(r);
    expect(bad).toEqual([]);
  });
});

/* ==================================================================
 * 24~27：第二轮审计里剩下的四条 P0
 * ================================================================== */

/* ------------------------------------------------ 24. 根瓦片淘汰后回池 */

/**
 * `TileBudget.evictOne` / `_trimBudget` 的淘汰链路是
 * `TileBudget.evictTileNode` → `host.onTileRemoved`，**不经过**
 * `S3MTileset._evictTileNode`。而「根瓦片被淘汰后放回 `_rootCandidates`」原来只在
 * `_evictTileNode` 里 —— 于是懒根被预算淘汰后，既不在 `nodes` 也不在池里：
 * 镜头拉远被淘汰、再拉近时它永远回不来，那块地方就是永久空洞。
 */
describe('24. 预算淘汰的根瓦片必须回到候选池', () => {
  test('TileBudget.evictTileNode 之后，_rootCandidates 里要重新出现它', () => {
    const ts = mkTileset() as any;
    const node = {
      url: 'rootA',
      tile: {},
      group: new THREE.Group(),
      sphere: { center: { x: 1, y: 2, z: 3 }, radius: 50 },
      rangeValue: 50,
      rangeMode: 1,
      childUrls: [],
      childUrl: null,
      parentUrl: null,
      state: 'ready',
      stats: { meshes: 0, vertices: 0, triangles: 0, memory: 0 },
    };
    ts.nodes.set('rootA', node);
    ts.rootUrls.push('rootA');
    ts._rootUrlSet.add('rootA');
    expect(ts._rootCandidates).toHaveLength(0);

    // 就是预算淘汰走的那条路：TileBudget → host.onTileRemoved
    ts._budget.evictTileNode(node);

    expect(ts.nodes.has('rootA')).toBe(false);
    const pooled = [...ts._rootCandidates].map((c: { url: string }) => c.url);
    expect(pooled).toContain('rootA');
    // 池里的包围球要能直接用来判视锥，不能塞个空壳
    const back = [...ts._rootCandidates].find((c: { url: string }) => c.url === 'rootA');
    expect(back.radius).toBe(50);
    expect(back.center).toEqual({ x: 1, y: 2, z: 3 });
  });
});

/* ------------------------------------------------------ 25. 泼溅进排序集合 */

/**
 * 3DGS 瓦片是 `InstancedMesh`（`isPoints === false`），所以
 * `isPointCloudObject()` 判定为假 —— 它既不进 `_pointClouds`、也不
 * `splats.markDirty()`，`SplatLayer.sort()` 遍历的集合永远是空的：
 * 泼溅一次都没排过序，移动中 alpha 混合顺序错，画面是彩色噪点。
 */
describe('25. 泼溅网格必须进入排序集合', () => {
  function splatMesh(): THREE.InstancedMesh {
    const mesh = new THREE.InstancedMesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial(), 1);
    (mesh.userData as Record<string, unknown>).isPointCloud = true;
    (mesh.userData as Record<string, unknown>).isGaussianSplat = true;
    return mesh;
  }

  test('注册后进入 splatMeshes 并标记待排序；注销后摘除', () => {
    const v = new S3MViewer({ canvas: null, container: null } as never);
    const group = new THREE.Group();
    const mesh = splatMesh();
    group.add(mesh);
    const entry = { id: 'd', root: new THREE.Group(), options: {} };
    const internals = v as unknown as {
      _registerTile: (n: unknown, e: unknown) => void;
      _unregisterTile: (n: unknown) => void;
      _splatMeshes: Set<THREE.Object3D>;
      _pointClouds: Set<THREE.Points>;
      _splats: { _sorted: boolean };
    };
    // 先假装已经排过：注册必须把它重新置脏
    internals._splats._sorted = true;

    internals._registerTile({ group, tile: null }, entry);

    expect(internals._splatMeshes.has(mesh)).toBe(true);
    // 泼溅不是 THREE.Points，不能混进点云集合
    expect(internals._pointClouds.has(mesh as never)).toBe(false);
    expect(internals._splats._sorted).toBe(false);

    internals._unregisterTile({ group, tile: null });
    expect(internals._splatMeshes.has(mesh)).toBe(false);
    v.dispose();
  });
});

/* ------------------------------------------- 26. 立方体采样 V 与回读对齐 */

/**
 * `DepthPass.readFlipped()` 把回读的像素翻成「行 0 = 画面顶部」，
 * 而 `makeCubeDistanceSampler` 仍按「行 0 = 底部」取 `py` → V 方向镜像：
 * 上半边读下半边的深度。对可视域 / 通视来说就是「远处的墙看着不挡」。
 */
describe('26. 立方体距离采样器的 V 要和 readFlipped 对齐', () => {
  const SIZE = 4;
  /** 每行不同的深度，行号 = 顶部起算（与 readFlipped 的口径一致） */
  const rowDepth = (row: number) => (row + 1) / (SIZE + 1);

  function face(): Uint8Array {
    const bytes = new Uint8Array(SIZE * SIZE * 4);
    for (let row = 0; row < SIZE; row++) {
      const px = packRGBADepth(rowDepth(row));
      for (let col = 0; col < SIZE; col++) bytes.set(px, (row * SIZE + col) * 4);
    }
    return bytes;
  }

  const sample = (dir: [number, number, number]) =>
    makeCubeDistanceSampler([face(), face(), face(), face(), face(), face()], SIZE, 100)(dir);

  test('v = +0.75 落在画面顶部那行', () => {
    // +X 面：v = -y/d，取 y = -0.75d 让 v = +0.75
    const d = sample([1, -0.75, 0]);
    expect(d).toBeCloseTo(rowDepth(0) * 100, 1);
  });

  test('v = -0.75 落在画面底部那行', () => {
    const d = sample([1, 0.75, 0]);
    expect(d).toBeCloseTo(rowDepth(SIZE - 1) * 100, 1);
  });
});

/**
 * 单体信息按「几何体名 → 若干条 selectCount 记录」排列。某个几何体名字在本瓦片的
 * `geoPackage` 里找不到（跨块引用 / 导出缺件）时，旧实现读完 `selectCount` 就
 * `continue`，那 `selectCount` 条记录却留在流里 → 指针停在半条记录上，
 * **后面所有几何体**的 SMID → 批次号全部串位（点 A 楼选中 B 楼）。
 */
describe('27. pickInfo 缺几何体时不能把后面的数据读串', () => {
  function buffer(): ArrayBuffer {
    const parts: number[] = [];
    const u32 = (v: number) => parts.push(v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff);
    const str = (s: string) => {
      const b = new TextEncoder().encode(s);
      u32(b.length);
      parts.push(...b);
    };
    u32(2); // 条目数
    // ① 缺失的几何体：1 个单体，2 段顶点区间
    str('Missing');
    u32(1);
    u32(7); // smid
    u32(2); // 段数
    u32(0); u32(3);
    u32(3); u32(3);
    // ② 存在的几何体：1 个单体，1 段
    str('Present');
    u32(1);
    u32(9); // smid
    u32(1); // 段数
    u32(0); u32(6);
    return new Uint8Array(parts).buffer;
  }

  test('跳过缺失条目后，后面的几何体仍按正确边界解析', () => {
    const r = new BinaryReader(buffer());
    const vp = { verticesCount: 6, instanceIndex: -1, vertexAttributes: [] as unknown[], attrLocation: {} };
    const result = parsePickInfoEntries(r, { Present: { vertexPackage: vp } } as never, 3);

    expect(Object.keys(result)).toEqual(['Present']);
    const info = (result.Present as Record<number, { batchId: number; segments: unknown[] }>)[9];
    expect(info.segments).toEqual([{ vertexOffset: 0, vertexCount: 6 }]);
    // 整段刚好读完：没有多读也没有少读
    expect(r.offset).toBe(r.view.byteLength);
  });
});


/**
 * `.s3mblock` 里可以同时有「内嵌图集」（`data` 有像素）和「外部图集」
 * （`data == null`，像素在独立 `.texblock` 里，由 `_fillExternalAtlases` 补）。
 *
 * `packAtlases` 只拼有像素的条目，但 `packTexturePackage` 原来遍历**所有**条目，
 * 把外部条目的 width/height/data 也覆写成拼图数据并设 `packed = true`、
 * `origin.data = undefined`。于是：
 *   - `unpackBlockTextures` 因为 `!origin.data` 跳过它 → 永远退不回原始状态；
 *   - 二次拼图因为 `entries.some(t => t.packed)` 直接返回 null → 换完高清图不能重拼；
 *   - 渲染侧拿到的是别张图集的像素 + 错的 flipY → 整块贴图错乱。
 */
describe('28. 混合内嵌 + 外部图集：拼图不能把外部条目一起覆写', () => {
  const rgba = (v: number, w = 4, h = 4) => {
    const data = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      data[i * 4] = v;
      data[i * 4 + 1] = v;
      data[i * 4 + 2] = v;
      data[i * 4 + 3] = 255;
    }
    return data;
  };

  function blockTile() {
    const sub = (name: string, size: number) => [
      { subName: name, offsetX: 0, offsetY: 0, width: size, height: size, bindings: [] },
    ];
    return {
      texturePackage: {
        A: { id: 'A', width: 4, height: 4, compressType: 0, pixelFormat: 28, data: rgba(10), subTexInfos: sub('A', 4) },
        B: { id: 'B', width: 4, height: 4, compressType: 0, pixelFormat: 28, data: rgba(20), subTexInfos: sub('B', 4) },
        // 外部图集：像素在 .texblock 里，这里只有尺寸和格式
        C: { id: 'C', width: 8, height: 8, compressType: 0, pixelFormat: 28, data: undefined, subTexInfos: sub('C', 8) },
      },
      geoPackage: {},
    } as never;
  }

  test('外部条目保持原样：不被标 packed、尺寸不变、能原样退回', () => {
    const tile = blockTile();
    const tp = (tile as { texturePackage: Record<string, Record<string, unknown>> }).texturePackage;

    rebuildBlockTextureState(tile);
    // 两张内嵌图集拼成一张
    expect(tp.A!.packed).toBe(true);
    expect(tp.B!.packed).toBe(true);
    expect(tp.A!.width).toBeGreaterThan(4);
    // 外部图集没参与拼图，必须原样留着
    expect(tp.C!.packed).not.toBe(true);
    expect(tp.C!.width).toBe(8);
    expect(tp.C!.height).toBe(8);

    // 退回原始图集：内嵌的能回去，外部的不受影响
    expect(unpackBlockTextures(tile)).toBe(true);
    expect(tp.A!.width).toBe(4);
    expect(tp.A!.packed).toBe(false);
    expect(tp.C!.width).toBe(8);
  });
});

/* ==================================================================
 * 29~34：P1（高危）第一批
 * ================================================================== */

/* -------------------------------------------------- 29. authFetch 请求头 */

/**
 * `{ ...hookHeaders, ...init?.headers }` 展开会把调用方传进来的 `Headers` 实例
 * 变成 `{}` —— 静默丢掉**全部**调用方请求头（Range / If-None-Match / 自定义
 * token 一起消失）；传元组数组则展开成数字键，`fetch` 直接报 illegal header。
 */
describe('29. authFetch 合并 headers 不能丢掉调用方的头', () => {
  const auth = (async () => ({ headers: { 'X-Hook': '1' } })) as never;

  async function call(init?: RequestInit) {
    let seen: RequestInit | undefined;
    const fake = (async (_url: string, i?: RequestInit) => {
      seen = i;
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    await authFetch('http://example.com/a.s3mb', auth, 'tile', init, fake);
    return new Headers(seen?.headers as HeadersInit);
  }

  test('Headers 实例：调用方的头必须保留', async () => {
    const headers = await call({ headers: new Headers({ 'X-Own': '2' }) });
    expect(headers.get('X-Own')).toBe('2');
    expect(headers.get('X-Hook')).toBe('1');
  });

  test('元组数组：合法写入，且同名头由调用方覆盖（大小写不敏感）', async () => {
    const headers = await call({ headers: [['x-hook', 'override']] });
    expect(headers.get('x-hook')).toBe('override');
  });
});

/* ------------------------------------------ 30. unsupported: 'throw' 策略 */

/**
 * `planDegradations` 的 `known` 是**跨瓦片累积**的（挂在 `stats.degradations`），
 * 判据写成 `fresh.length > 0` 就变成「只拒绝第一块降级瓦片」：第二块同类瓦片的
 * `fresh` 必然为空 → 不抛错 → 静默画出来。去重只服务于日志，不服务于策略。
 */
describe('30. unsupported 为 throw 时必须拒绝每一块降级瓦片', () => {
  test('同一类降级出现第二块时仍然报错', () => {
    const first = planDegradations(['gaussian-splatting-points'], [], 'throw');
    expect(first.error).toBeDefined();
    const second = planDegradations(['gaussian-splatting-points'], first.known, 'throw');
    expect(second.error).toBeDefined();
    // 已知集合不会因此膨胀
    expect(second.known).toEqual(['gaussian-splatting-points']);
  });
});

/* --------------------------------------------- 31. 未绑单体顶点的 batchId */

/**
 * `new Float32Array(n)` 零初始化会把「没有绑到任何单体」的顶点算成 0 号单体 ——
 * 选中 / 改色 / 隐藏 0 号单体时这些顶点一起跟着变。实例化路径与 `TileGeometry`
 * 都填 -1，着色器里也是 `batchVar >= 0.0` 才算「有单体」。
 */
describe('31. 没被单体覆盖的顶点 batchId 必须是 -1', () => {
  test('只覆盖前 3 个顶点时，后 3 个是 -1', () => {
    const parts: number[] = [];
    const u32 = (v: number) => parts.push(v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff);
    const str = (s: string) => {
      const b = new TextEncoder().encode(s);
      u32(b.length);
      parts.push(...b);
    };
    u32(1); // 条目数
    str('G');
    u32(1); // selectCount
    u32(5); // smid
    u32(1); // 段数
    u32(0); // vertexOffset
    u32(3); // vertexCount —— 只盖住 0..2

    const r = new BinaryReader(new Uint8Array(parts).buffer);
    const vp = {
      verticesCount: 6,
      instanceIndex: -1,
      vertexAttributes: [] as unknown[],
      attrLocation: {} as Record<string, number>,
    };
    parsePickInfoEntries(r, { G: { vertexPackage: vp } } as never, 3);

    const attr = (vp.vertexAttributes as { semantic: string; data: Uint8Array }[]).find(
      (a) => a.semantic === 'batchId'
    )!;
    const batchIds = new Float32Array(attr.data.buffer, attr.data.byteOffset, 6);
    expect([...batchIds]).toEqual([0, 0, 0, -1, -1, -1]);
  });
});

/* ------------------------------------------------------ 32. rectScale 不能丢 */

/**
 * 高清升级后 `tex.width` 是 2×、`rectScale = 2`，而 `subTexInfos` 仍是缩略图坐标。
 * `origin` 不存 `rectScale`、`unpackBlockTextures` 又无条件写 1 —— 从 `_groupCache`
 * 重载的瓦片会用缩略图坐标除以 2× 宽度：整块 UV 缩进图集左上角。
 */
describe('32. 拼图退回要还原 rectScale', () => {
  const rgba = (v: number, w = 4, h = 4) => {
    const n = w * h;
    const d = new Uint8Array(n * 4);
    for (let i = 0; i < n; i++) {
      d[i * 4] = v;
      d[i * 4 + 3] = 255;
    }
    return d;
  };

  test('升级过的图集退回后 rectScale 仍是 2', () => {
    const sub = [{ subName: 'A', offsetX: 0, offsetY: 0, width: 4, height: 4, bindings: [] }];
    const tile = {
      texturePackage: {
        // 高清图：8×8，subTexInfos 还是缩略图坐标（4×4）→ rectScale = 2
        A: {
          id: 'A',
          width: 8,
          height: 8,
          compressType: 0,
          pixelFormat: 28,
          data: rgba(10, 8, 8),
          subTexInfos: sub,
          rectScale: 2,
        },
        B: { id: 'B', width: 4, height: 4, compressType: 0, pixelFormat: 28, data: rgba(20), subTexInfos: sub },
      },
      geoPackage: {},
    } as never;

    rebuildBlockTextureState(tile);
    unpackBlockTextures(tile);

    const tp = (tile as { texturePackage: Record<string, { rectScale?: number; width: number }> }).texturePackage;
    expect(tp.A!.width).toBe(8);
    expect(tp.A!.rectScale).toBe(2);
    // 没升级过的仍是 1
    expect(tp.B!.rectScale).toBe(1);
  });
});

/* ------------------------------------- 33. 纹理引用计数登记时序 */

/**
 * `registerTileTextures()` 会把 keys 同时挂到 `node.textureKeys`，而 `_load()`
 * 原来在 `nodes.set()` **之前**就登记：节点拿不到 keys（`_tileTextureKeys` 成了
 * 唯一记录），且登记与建节点之间一旦抛异常，已递增的 `_textureRefs` 永不递减。
 */
describe('33. 纹理引用计数要在节点登记之后记', () => {
  test('加载完成后 node.textureKeys 与引用计数都到位', async () => {
    const ts = mkTileset({
      useWorker: false,
      onError: () => {},
      buildTile: async () => ({ group: new THREE.Group(), stats: { meshes: 1 }, textureKeys: ['T1', 'T2'] }),
    }) as any;
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      arrayBuffer: async () => new ArrayBuffer(4),
    })) as never;
    ts._parseClassicTile = async () => ({
      tile: {
        version: 1,
        compressedType: 0,
        options: 0,
        groupNode: { pageLods: [] },
        geoPackage: {},
        textures: {},
        materials: { materials: [] },
        pickInfo: {},
        bytesRead: 0,
        bytesTotal: 0,
      },
    });

    const url = 'http://example.com/tex.s3mb';
    await ts._load(url);

    const node = ts.nodes.get(url);
    expect(node.textureKeys).toEqual(['T1', 'T2']);
    const refs = ts._budget._textureRefs as Map<string, number>;
    expect(refs.get('T1')).toBe(1);
    expect(refs.get('T2')).toBe(1);
  });
});

/* ------------------------------------------ 34. 外扩法线不能被转两次 */

/**
 * `OUTLINE_VERT` 先把法线乘 `s3mRot` 再当外扩方向，紧接着又把整个 `p` 绕 pivot
 * 转一次 —— 法线实际转了 2θ，旋转过的单体轮廓会扭/内陷。
 * 外扩量必须在**未旋转的局部空间**里加，交给后面那一次旋转统一处理。
 */
describe('34. 外扩轮廓的法线只能旋转一次', () => {
  test('外扩项用的是原始 normal，不是 s3mRot * normal', () => {
    const mat = createOutlineMaterial(createSharedUniforms());
    expect(mat.vertexShader).not.toContain('( s3mRot * normal ) * uWidth');
    expect(mat.vertexShader).toContain('normal * uWidth');
    // 整个 p 仍然要绕 pivot 旋转一次
    expect(mat.vertexShader).toContain('p = s3mRot * ( p - s3mPivot ) + s3mPivot');
  });
});

/* ------------------------------------------------ 35. v3.01 的实例化前缀 */

/**
 * `version` 是 `Number(f32().toFixed(2))`，真实 v3 瓦片多为 **3.01 / 3.02**。
 * `version === 3` 判等在这些瓦片上不成立 → 前缀取 4 字节（应为 2）→ 每个实例
 * 多读 2 字节，`instanceBuffer` 整体错位、后续流也跟着偏 `2 * instanceCount`。
 */
describe('35. v3.01 的实例化前缀必须是 2 字节', () => {
  function buffer(): ArrayBuffer {
    // 布局：u16 段数、2 字节跳过、u32 instanceCount、u16 dim、64 字节矩阵
    const bytes = new Uint8Array(2 + 2 + 4 + 2 + 64);
    const dv = new DataView(bytes.buffer);
    dv.setUint16(0, 1, true); // 段数
    dv.setUint32(4, 1, true); // 第一段：instanceCount
    dv.setUint16(8, 16, true); // dim = 16（4x4 矩阵）
    // dim 之后就是 64 字节矩阵；v3 的前缀恰好是 dim 那 2 字节本身
    bytes.fill(0x11, 10, 10 + 64);
    return bytes.buffer;
  }

  function parse(version: number) {
    const vp = {
      verticesCount: 0,
      instanceIndex: -1,
      vertexAttributes: [] as unknown[],
      attrLocation: {} as Record<string, number>,
    };
    parseInstanceInfo(new BinaryReader(buffer()), vp as never, version);
    return vp;
  }

  test('3.01：矩阵逐字节对齐，不吞掉两个字节', () => {
    const vp = parse(3.01);
    expect(vp.instanceCount).toBe(1);
    const buf = vp.instanceBuffer as Uint8Array;
    expect(buf.length).toBe(64);
    expect([...buf].every((b) => b === 0x11)).toBe(true);
  });
});

/* ---------------------------------------- 36. removeDataset 的清理与重摆 */

/**
 * `removeDataset()` 移除数据集会重算场景锚点（剩余数据集整体位移），但原来
 * 既不 `reapply()` 也不 `refreshAll()`：剩下的数据集停在旧锚点上，整块错位。
 * 同时遍历清理只做了 pickId / 高度 / 几何，漏了 `_pointClouds`、泼溅集合、
 * 原生棱线与淡入通道；兜底那圈 `pickables.delete()` 还只删不还池。
 */
describe('36. removeDataset 要还池、摘集合、并重摆剩余数据集', () => {
  const ANCHOR = { lon: 116, lat: 40, height: 0 };

  function setup() {
    const v = new S3MViewer({ canvas: null, container: null } as never);
    v.scene = new THREE.Scene();
    const internals = v as unknown as {
      _datasetManager: { registerDataset: (o: { id: string }) => any; datasets: Map<string, any> };
      _picks: { pickables: Map<number, unknown>; _freePickIds?: number[] };
      _pointClouds: Set<THREE.Points>;
      _registerTile: (n: unknown, e: unknown) => void;
      _placement: { reapply: () => void };
      _heights: { refreshAll: () => void };
    };

    const entry = internals._datasetManager.registerDataset({ id: 'a' });
    entry.anchor = ANCHOR;
    entry.offset = [0, 0, 0];
    entry.tileset = { dispose: () => {} };
    internals._datasetManager.datasets.set('b', {
      id: 'b',
      root: new THREE.Group(),
      anchor: ANCHOR,
      offset: [0, 0, 0],
      options: {},
      visible: true,
      error: null,
      tileset: { dispose: () => {} },
    });

    const group = new THREE.Group();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
    group.add(mesh);
    const points = new THREE.Points(new THREE.BufferGeometry(), new THREE.PointsMaterial());
    (points.userData as Record<string, unknown>).isPointCloud = true;
    (points.userData as Record<string, unknown>).isGaussianSplat = true;
    group.add(points);
    // `removeDataset` 的遍历清理是从 `entry.root` 往下走，测试里要真的挂上去
    entry.root.add(group);
    internals._registerTile({ group, tile: null }, entry);

    return { v, internals, entry, mesh, points };
  }

  test('点云 / 泼溅集合摘干净，pickId 还池，剩余数据集重摆', () => {
    // `removeDataset` 依赖场景锚点；直接用真实常量
    const { v, internals, mesh, points } = setup();
    // 点云进了 `_pointClouds`（`isPoints` 判定），泼溅集合手动补上（注册流程的结果）
    expect(internals._pointClouds.has(points as never)).toBe(true);
    (v as unknown as { _splatMeshes: Set<THREE.Object3D> })._splatMeshes.add(points);
    const pickId = (mesh.userData as { pickId?: number }).pickId;
    expect(pickId).not.toBeUndefined();

    let reapplied = 0;
    let refreshed = 0;
    internals._placement.reapply = () => void reapplied++;
    internals._heights.refreshAll = () => void refreshed++;

    v.removeDataset('a');

    expect((v as unknown as { _splatMeshes: Set<THREE.Object3D> })._splatMeshes.has(points)).toBe(false);
    expect(internals._picks.pickables.has(pickId!)).toBe(false);
    // 还池：两块网格（mesh + 点云）的 pickId 都回到池里，重新分配只拿得到这两个
    const alloc = () => (v as unknown as { _allocPickId: () => number })._allocPickId();
    expect([alloc(), alloc()].sort()).toEqual([0, 1]);
    expect(reapplied).toBeGreaterThan(0);
    expect(refreshed).toBeGreaterThan(0);
    v.dispose();
  });
});

/* ==================================================================
 * 37~45：P1（高危）第三批
 * ================================================================== */

/* ------------------------------------- 37. 上下文恢复要重建环境贴图 */

/**
 * PMREM 的结果只活在 GPU 上（RT 纹理没有 CPU 副本）。`restoreContext` 换了 renderer
 * 之后，`scene.environment` 指向的内容已经随旧上下文一起消失，three 在新 renderer 上
 * 只能分配一张**空**纹理 —— 表现为「上下文恢复后金属材质整片发黑」。
 */
describe('37. restoreContext 要用留存的来源重建环境贴图', () => {
  test('重建时带着原来的来源与强度，并先丢掉旧的 RT', () => {
    const v = new S3MViewer() as any;
    const lights = v._lights;
    lights._envSource = 'http://example.com/env.hdr';
    lights._envIntensity = 0.6;

    const seen: unknown[] = [];
    lights.envRT = { dispose: () => seen.push('rt') };
    lights.setEnvironment = async (s: unknown, i: number) => {
      seen.push([s, i]);
    };

    lights.restoreContext();

    expect(seen[0]).toBe('rt'); // 旧 RT（旧上下文）先释放
    expect(seen[1]).toEqual(['http://example.com/env.hdr', 0.6]);
  });

  test('没设过环境图就什么都不重建', () => {
    const v = new S3MViewer() as any;
    let called = 0;
    v._lights.setEnvironment = async () => {
      called++;
    };
    v._lights.restoreContext();
    expect(called).toBe(0);
  });

  test('viewer.restoreContext 会把它接上', () => {
    const v = new S3MViewer() as any;
    v.canvas = {};
    v._createRenderer = () => ({
      dispose() {},
      capabilities: { getMaxAnisotropy: () => 1 },
      resetState() {},
    });
    v._syncTextureCapabilities = () => {};
    v._analysis.applyClipping = () => {};
    let restored = 0;
    v._lights.restoreContext = () => {
      restored++;
    };
    v.restoreContext({} as never);
    expect(restored).toBe(1);
  });
});

/* -------------------------- 38. setEnvironment 等待期间上下文换了 */

/**
 * `TextureLoader.loadAsync` 是异步的。等待期间上下文可能已经恢复（renderer 换了实例）
 * 或图层被卸载 —— 回来时若照样 `new PMREMGenerator(旧 renderer)`，就是对着已作废的
 * 实例跑 GPU 指令；即便不抛错，也会把旧请求的纹理盖到当前场景上。
 */
describe('38. setEnvironment 异步回来时要确认实例没被换掉', () => {
  test('renderer 换了就丢弃结果，不改 scene.environment', async () => {
    const v = new S3MViewer() as any;
    const scene = new THREE.Scene();
    v.scene = scene;
    v.renderer = {};

    const orig = THREE.TextureLoader.prototype.loadAsync;
    let release!: (t: THREE.Texture) => void;
    (THREE.TextureLoader.prototype as any).loadAsync = () => new Promise<THREE.Texture>((r) => (release = r));
    try {
      const p = v._lights.setEnvironment('http://example.com/a.hdr', 0.5);
      // 上下文恢复：换了一个 renderer 实例
      v.renderer = {};
      release(new THREE.Texture());
      // 旧实现会在这里抛（假 renderer 没有 compile / WebGL 状态）
      await p;
      expect(scene.environment).toBeNull();
    } finally {
      (THREE.TextureLoader.prototype as any).loadAsync = orig;
    }
  });
});

/* ------------------------ 39. 选中棱线材质必须跟着装饰一起释放 */

/**
 * 选中棱线的材质是**逐网格一份**（每次新建，绑各自的单体状态纹理）。
 * `clearDecoration` 只 dispose 几何不 dispose 材质 —— 每切换一次选中就白扔一份
 * program / uniform，反复点选几十次后 SD 崩溃前先是一堆孤儿材质。
 */
describe('39. clearDecoration 要释放逐网格的选中棱线材质', () => {
  test('几何与材质都释放', () => {
    const host = {
      uniforms: { uSelMix: { value: 0 }, uDim: { value: 0 } },
      style: {},
      outlineMaterial: { uniforms: {} },
      selectionEdgeMaterial: { uniforms: {} },
      featureStyleManager: { featureStyles: new Map(), thematicElevation: new Map() },
      smidMeshes: new Map(),
      pointClouds: new Set(),
      applyPointCloudStyle() {},
      onPick() {},
      requestRepaint() {},
      createSelectionEdgeMaterial: () => new THREE.MeshBasicMaterial(),
    } as never;

    const sel = new SelectionDecorator(host);
    const geo = new THREE.BufferGeometry();
    const mat = new THREE.MeshBasicMaterial();
    let geoDisposed = false;
    let matDisposed = false;
    geo.addEventListener('dispose', () => (geoDisposed = true));
    mat.addEventListener('dispose', () => (matDisposed = true));

    (sel as unknown as { _selectionEdgeMeshes: THREE.Mesh[] })._selectionEdgeMeshes = [
      new THREE.Mesh(geo, mat),
    ];

    sel.clearDecoration();

    expect(geoDisposed).toBe(true);
    expect(matDisposed).toBe(true);
  });
});

/* --------------------- 40. 淡出途中重开棱线，旧收尾不能拆新棱线 */

/**
 * 关棱线是 1→0 补间，淡完才 dispose 几何。但这条补间的 `onComplete` 照样会在
 * 「淡出途中又打开棱线」之后到来 —— 它会把**刚建好的**新棱线整批拆掉，
 * 表现为「打开棱线后闪一下就没了」。
 */
describe('40. 淡出收尾发现棱线已重开就停手', () => {
  function makeDecorator() {
    const transitions: Array<{ onComplete?: () => void }> = [];
    const host = {
      uniforms: { uEdgeFade: { value: 1 } },
      style: { edges: true, edgeColor: '#ffffff', edgeWidth: 1.5, edgeOpacity: 0.6, opacity: 1 },
      styleTarget: { edges: true },
      animator: {
        to: (_key: string, _v: number, opts: { onComplete?: () => void }) => transitions.push(opts),
        unregister() {},
        unregisterPrefix() {},
      },
      pickables: new Map<number, { mesh: THREE.Mesh }>(),
      scene: null,
      renderer: null,
      camera: null,
      authenticate: undefined,
      requestRepaint() {},
    } as never;
    return { ed: new EdgeDecorator(host), transitions };
  }

  test('过期的淡出收尾不会 dispose 几何', () => {
    const { ed, transitions } = makeDecorator();
    let disposed = 0;
    (ed as unknown as { disposeEdgeGeometry: () => void }).disposeEdgeGeometry = () => {
      disposed++;
    };

    ed.setEdges(false, { duration: 120 });
    const fadeOut = transitions.find((t) => typeof t.onComplete === 'function');
    expect(fadeOut).toBeDefined();

    ed.setEdges(true); // 淡出还没走完就重新打开
    const before = disposed;
    fadeOut!.onComplete!();
    expect(disposed).toBe(before);
  });
});

/* -------------------------- 41. 分帧建棱线的过期代数必须停手 */

/**
 * 一次 `setEdges(true)` 会排出几十个 setTimeout。中途瓦片被淘汰（几何已释放）或用户
 * 关掉棱线时，旧的那一趟若不认代数，会继续给死网格挂棱线 —— 漏显存且画在空处。
 */
describe('41. 分帧建棱线：代数过期就不再动手', () => {
  function makeDecorator() {
    const host = {
      uniforms: { uEdgeFade: { value: 1 } },
      style: { edges: true, edgeColor: '#ffffff', edgeWidth: 1.5, edgeOpacity: 0.6, opacity: 1 },
      styleTarget: { edges: true },
      animator: { to() {}, unregister() {}, unregisterPrefix() {} },
      pickables: new Map<number, { mesh: THREE.Mesh }>(),
      scene: null,
      renderer: null,
      camera: null,
      authenticate: undefined,
      requestRepaint() {},
    } as never;
    return new EdgeDecorator(host);
  }

  test('旧代数直接返回，当前代数照建', () => {
    const ed = makeDecorator();
    ed.setEdges(true); // 先进入「已开启」，否则 current-epoch 那趟也会被 enabled 拦掉

    const built: THREE.Mesh[] = [];
    (ed as unknown as { _ensureEdgeDecoration: (m: THREE.Mesh) => void })._ensureEdgeDecoration = (m) => {
      built.push(m);
    };
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());

    ed._scheduleEdgeBuild([mesh], -1); // 过期代数
    expect(built.length).toBe(0);
    ed._scheduleEdgeBuild([mesh]);
    expect(built.length).toBe(1);
  });
});

/* ------------------------ 42. 0 顶点几何不能被顺手 dispose 掉 */

/**
 * `mergeVerticesByPosition` 对「没有 position / 0 个顶点」的几何**原样返回入参**，
 * 而 `ensureEdges` 后面无条件 `welded.dispose()` —— 那一下删的是 mesh 自己的几何。
 */
describe('42. ensureEdges 不能 dispose 退化几何本身', () => {
  test('0 个顶点的几何不被释放', () => {
    const host = {
      uniforms: {},
      style: { edges: true, edgeColor: '#ffffff', edgeWidth: 1.5, edgeOpacity: 0.6, opacity: 1 },
      styleTarget: { edges: true },
      animator: { to() {}, unregister() {}, unregisterPrefix() {} },
      pickables: new Map<number, { mesh: THREE.Mesh }>(),
      scene: null,
      renderer: null,
      camera: null,
      authenticate: undefined,
      requestRepaint() {},
    } as never;
    const ed = new EdgeDecorator(host);

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute([], 3));
    let disposed = false;
    geo.addEventListener('dispose', () => (disposed = true));
    const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial());

    ed.ensureEdges(mesh);

    expect(disposed).toBe(false);
  });
});

/* --------------------------- 43. GPU 拾取材质：剖切 / 取整 / 释放 */

/**
 * 三件事：
 *  - 拾取那趟渲染也用同一个 renderer，剖切面挂在它上面；拾取材质没接 clipping 通道，
 *    被剖掉的几何照样能点中（点出画面里不存在的单体）；
 *  - `vBatch` 是 varying，插值不是精确整数，`+1.0` 后 256*k 会解成 256*k-1；
 *  - 拾取材质按需创建、缓存进 `mesh.userData`，没人释放。
 */
describe('43. GPU 拾取材质要跟剖切、要取整、要能被释放', () => {
  test('材质打开 clipping，shader 接上 four-part include', () => {
    const mat = createPickMaterial(7);
    expect(mat.clipping).toBe(true);
    expect(PICK_VERT).toContain('#include <clipping_planes_pars_vertex>');
    expect(PICK_VERT).toContain('#include <clipping_planes_vertex>');
    expect(PICK_FRAG).toContain('#include <clipping_planes_pars_fragment>');
    expect(PICK_FRAG).toContain('#include <clipping_planes_fragment>');
    // clipping_planes_vertex 读的是 mvPosition，必须真的存在
    expect(PICK_VERT).toContain('vec4 mvPosition');
  });

  test('vBatch 编码前先取整', () => {
    expect(PICK_FRAG).toContain('floor( vBatch + 0.5 )');
    // 不能再直接用插值后的 vBatch 参与编码
    expect(PICK_FRAG).not.toContain('float b = vBatch + 1.0;');
  });

  test('Picker.dispose 释放缓存的拾取材质并清掉 mesh 上的引用', () => {
    const picker = new Picker({} as never);
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
    const mat = createPickMaterial(1);
    let disposed = false;
    mat.addEventListener('dispose', () => (disposed = true));
    (mesh.userData as { pickMaterial?: THREE.Material }).pickMaterial = mat;
    (picker as unknown as { _owned: Map<THREE.Material, unknown> })._owned.set(mat, mesh.userData);

    picker.dispose();

    expect(disposed).toBe(true);
    expect((mesh.userData as { pickMaterial?: THREE.Material }).pickMaterial).toBeUndefined();
  });

  test('单块网格释放走 releasePickMaterial', () => {
    const picker = new Picker({} as never);
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
    const mat = createPickMaterial(2);
    let disposed = false;
    mat.addEventListener('dispose', () => (disposed = true));
    (mesh.userData as { pickMaterial?: THREE.Material }).pickMaterial = mat;

    picker.releasePickMaterial(mesh);

    expect(disposed).toBe(true);
    expect((mesh.userData as { pickMaterial?: THREE.Material }).pickMaterial).toBeUndefined();
  });
});

/* -------------------- 44. 瓦片注销要把拾取材质一起带走 */

/**
 * 拾取材质挂在 `mesh.userData.pickMaterial` 上，瓦片淘汰只清 `pickId` 的话，
 * 那份 program / uniform 会跟着瓦片一起变成孤儿（显存只涨不落）。
 */
describe('44. unregisterTile 释放拾取材质', () => {
  test('淘汰瓦片时调用宿主钩子', () => {
    const v = new S3MViewer() as any;
    v.picker = new Picker({} as never);

    const group = new THREE.Group();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
    const mat = createPickMaterial(3);
    let disposed = false;
    mat.addEventListener('dispose', () => (disposed = true));
    (mesh.userData as { pickMaterial?: THREE.Material }).pickMaterial = mat;
    group.add(mesh);

    v._unregisterTile({ group, tile: null });

    expect(disposed).toBe(true);
    expect((mesh.userData as { pickMaterial?: THREE.Material }).pickMaterial).toBeUndefined();
  });
});

/* ---------------- 45. addDataset 等待期间数据集被移除后不能复活 */

/**
 * `tileset.init()` 是异步的。等它回来时数据集可能已经被 `removeDataset` /
 * 图层卸载拿走了（entry 从表里摘掉、root 从场景移除、tileset 已 dispose）。
 * 旧实现照样往下写锚点、算 align、回调 `onReady` —— 表现是「删掉的数据集又 ready 了一次」。
 */
describe('45. addDataset 异步回来要确认数据集还在', () => {
  test('等待期间被移除：不回调 onReady，不留状态', async () => {
    const v = new S3MViewer() as any;
    v.scene = new THREE.Scene();

    const origInit = S3MTileset.prototype.init;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    (S3MTileset.prototype as unknown as { init: () => Promise<void> }).init = async function () {
      await gate;
    };
    try {
      let ready = 0;
      v.onReady = () => {
        ready++;
      };
      const adding = v.addDataset({
        id: 'd',
        name: 'd',
        configUrl: 'http://example.com/d.scp',
      } as never);
      expect(v.datasets.has('d')).toBe(true);

      v.removeDataset('d');
      expect(v.datasets.has('d')).toBe(false);

      release();
      const entry = await adding;

      // 旧实现会在这里回调 onReady（viewer 的 onReady 再往下走重摆 / autoFit / 用户回调）
      expect(ready).toBe(0);
      expect(entry.error).toBeNull();
      expect(v.datasets.has('d')).toBe(false);
    } finally {
      (S3MTileset.prototype as unknown as { init: () => Promise<void> }).init = origInit;
    }
  });
});

/* ==================================================================
 * 46~50：P1 收尾（第一批：解析/颜色的边界）
 * ================================================================== */

/* ------------------------------------ 46. BinaryReader 不能跨段读 */

/**
 * `bytes()` / `string()` / `subReader()` 原来都按 `buffer.byteLength` 切片，而
 * `view` 常常只是 buffer 的一段（`subReader` 切出来的段）。畸形长度字段一旦越过
 * 段尾，就会**静默**读进相邻段的字节 —— 解析不报错，结果全错，而且越读越偏。
 * `skip()` 更是完全不判界。
 */
describe('46. BinaryReader: 任何读取都不能越过段尾', () => {
  const bytes = (...v: number[]) => new Uint8Array(v);

  test('子视图越界要当场抛，而不是读进相邻段', () => {
    const r = new BinaryReader(bytes(1, 2, 3, 4, 5, 6, 7, 8).buffer);
    const sub = r.subReader(4);
    expect(sub.remaining).toBe(4);
    // 越界读取：旧实现会拿到第 5 个字节起的内容
    expect(() => sub.bytesCopy(5)).toThrow(RangeError);
    expect(() => sub.bytes(5)).toThrow(RangeError);
    expect(() => sub.skip(5)).toThrow(RangeError);
    // 越界之后偏移不能已经被推进（失败就是不变量：什么都不改）
    expect(sub.offset).toBe(0);
  });

  test('string() 的长度字段越过段尾也抛', () => {
    // len = 100，但段里只有 2 个字节
    const r = new BinaryReader(bytes(100, 0, 0, 0, 65, 66).buffer);
    const sub = r.subReader(6);
    expect(() => sub.string()).toThrow(RangeError);
  });

  test('subReader 自己也不能超界', () => {
    const r = new BinaryReader(bytes(1, 2, 3, 4).buffer);
    expect(() => r.subReader(5)).toThrow(RangeError);
    expect(r.offset).toBe(0);
  });

  test('段尾 4 字节对齐夹住，不越界（合法尾部的补齐不算错）', () => {
    const r = new BinaryReader(bytes(1, 2, 3).buffer);
    r.skip(3);
    r.align4();
    expect(r.remaining).toBe(0);
    expect(r.offset).toBe(3);
  });
});

/* ------------------------------- 47. 属性扩展的 dtype 分派 */

/**
 * 属性扩展里 `type` 决定元素宽度：0/1 = 4 字节、2 = 8 字节(double)、3 = 2 字节(u16)。
 * 旧实现一律按 f32 解（`pushAttr` 省略 dtype）：
 *   - type=2：按 4 字节读 double，值全错；
 *   - type=3：`stride = dim*2` 而 `deinterleave` 按 4 字节读，尾顶点直接 RangeError。
 */
describe('47. 属性扩展必须按 type 选 dtype', () => {
  function build(type: number, dim: number, count: number, payload: Uint8Array): ArrayBuffer {
    const head = new Uint8Array(12);
    const dv = new DataView(head.buffer);
    dv.setUint32(0, 1, true); // 属性条数
    dv.setUint32(4, count, true);
    dv.setUint16(8, dim, true);
    dv.setUint16(10, type, true);
    const all = new Uint8Array(head.length + payload.length);
    all.set(head);
    all.set(payload, head.length);
    return all.buffer;
  }
  const vp = () => ({ verticesCount: 2, instanceIndex: -1, vertexAttributes: [] as unknown[], attrLocation: {} });

  test('type=2(double)：按 8 字节步长解，值精确', () => {
    const payload = new Uint8Array(2 * 3 * 8);
    const dv = new DataView(payload.buffer);
    [1.5, 2.5, 3.5, 4.5, 5.5, 6.5].forEach((v, i) => dv.setFloat64(i * 8, v, true));

    const p = vp();
    const [attr] = parseVertexAttrExtension(new BinaryReader(build(2, 3, 2, payload)), p as never);
    expect(attr.dtype).toBe('f64');
    expect(attr.stride).toBe(24);
    expect([...deinterleave(attr).array]).toEqual([1.5, 2.5, 3.5, 4.5, 5.5, 6.5]);
  });

  test('type=3(u16)：步长 2 字节/分量，尾顶点不越界', () => {
    const payload = new Uint8Array(2 * 2 * 2);
    const dv = new DataView(payload.buffer);
    [7, 8, 9, 10].forEach((v, i) => dv.setUint16(i * 2, v, true));

    const p = vp();
    const [attr] = parseVertexAttrExtension(new BinaryReader(build(3, 2, 2, payload)), p as never);
    expect(attr.dtype).toBe('u16');
    expect(attr.stride).toBe(4);
    expect(() => deinterleave(attr)).not.toThrow();
    expect([...deinterleave(attr).array]).toEqual([7, 8, 9, 10]);
  });
});

/* ------------------------------------ 48. Draco 颜色归一化 */

/**
 * `decodeColorRgba8` 两处：
 *  - 整数色可能是 u16 / u32，直接写进 `Uint8Array` 等于 mod 256（颜色整片乱）；
 *  - 浮点色（0..1）的 alpha 被写死 255，半透明点云全变实心。
 */
describe('48. Draco 颜色必须按 dtype 归一化', () => {
  test('u16 按量程归一化，不是 mod 256', () => {
    const out = decodeColorRgba8(new Uint16Array([0, 32768, 65535, 65535]), 1, 4);
    expect([...out]).toEqual([0, 128, 255, 255]);
  });

  test('u32 同理（取中间值才区分得出「归一化」和「mod 256」）', () => {
    const out = decodeColorRgba8(new Uint32Array([0, 0x80000000, 0xffffffff]), 1, 3);
    // mod 256 会把 0x80000000 变成 0，归一化才是 128
    expect([...out]).toEqual([0, 128, 255, 255]);
  });

  test('浮点颜色的 alpha 要真的取过来', () => {
    const out = decodeColorRgba8(new Float32Array([1, 0.5, 0, 0.25]), 1, 4);
    expect([...out]).toEqual([255, 128, 0, 64]);
  });

  test('u8 三通道保持原值，alpha 补满', () => {
    const out = decodeColorRgba8(new Uint8Array([10, 20, 30]), 1, 3);
    expect([...out]).toEqual([10, 20, 30, 255]);
  });
});

/* ==================================================================
 * 49~51：P1 收尾第二批（几何合批 / fastjson）
 * ================================================================== */

/* -------------------------------- 49. 合批时缺失法线的块要补算 */

/**
 * 单候选路径会 `computeVertexNormals()` 补法线，合批路径（默认 `batching: true`）
 * 以前完全不补：某个 skeleton 没带 normal，合并后那段顶点的法线恒 0，
 * `dot(N, L) = 0` → 整块全黑。数据里「一部分骨架带法线、一部分不带」很常见。
 */
describe('49. 合批不能把缺法线的那块留成全黑', () => {
  const f32 = (arr: number[]) => new Uint8Array(new Float32Array(arr).buffer);

  function tile(skelBHasNormal: boolean) {
    const vpA = {
      verticesCount: 3,
      instanceIndex: -1,
      vertexAttributes: [
        { semantic: 'position', byteOffset: 0, comp: 3, dtype: 'f32', data: f32([0, 0, 0, 10, 0, 0, 0, 10, 0]) },
        { semantic: 'normal', byteOffset: 0, comp: 3, dtype: 'f32', data: f32([0, 0, 1, 0, 0, 1, 0, 0, 1]) },
      ],
    };
    const vpB = {
      verticesCount: 3,
      instanceIndex: -1,
      vertexAttributes: [
        { semantic: 'position', byteOffset: 0, comp: 3, dtype: 'f32', data: f32([100, 0, 0, 110, 0, 0, 100, 10, 0]) },
        ...(skelBHasNormal
          ? [{ semantic: 'normal', byteOffset: 0, comp: 3, dtype: 'f32', data: f32([0, 0, 1, 0, 0, 1, 0, 0, 1]) }]
          : []),
      ],
    };
    return {
      groupNode: {
        pageLods: [
          {
            geodes: [
              { matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], skeletonNames: ['skelA'] },
              { matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], skeletonNames: ['skelB'] },
            ],
          },
        ],
      },
      geoPackage: {
        skelA: {
          vertexPackage: vpA,
          indexPackages: [
            { primitiveType: 4, indexCount: 3, indices: new Uint16Array([0, 1, 2]), passNames: ['Mtr_Batch'] },
          ],
        },
        skelB: {
          vertexPackage: vpB,
          indexPackages: [
            { primitiveType: 4, indexCount: 3, indices: new Uint16Array([0, 1, 2]), passNames: ['Mtr_Batch'] },
          ],
        },
      },
      textures: {},
      materials: { materials: [{ material: { id: 'Mtr_Batch', textureStates: [] } }] },
    } as never;
  }

  test('第二块没有 normal：合批后那 3 个顶点的法线必须是算出来的非零值', async () => {
    const res = await buildTileObjects(tile(false));
    expect(res.stats.meshes).toBe(1);
    const geo = (res.objects[0] as THREE.Mesh).geometry;
    const nrm = geo.getAttribute('normal') as THREE.BufferAttribute;
    expect(nrm).toBeTruthy();
    expect(nrm.count).toBe(6);

    for (let v = 0; v < 6; v++) {
      const len = Math.hypot(nrm.getX(v), nrm.getY(v), nrm.getZ(v));
      // 旧实现在 v=3..5 上是 (0,0,0)
      expect(len).toBeCloseTo(1, 3);
    }
  });
});

/* ---------------------------- 50. 重合三角面去重的键不能拼串 */

/**
 * 顶点键直接拼起来会碰撞：`("1,0,1","23,0,1","5,0,0")` 与 `("1,0,12","3,0,1","5,0,0")`
 * 拼出来一模一样，后者被当成重复面删掉 —— 静默少一个三角面。
 * `quantum <= 0` 时所有顶点量化成 Infinity，整块被删光。
 */
describe('50. dropCoincidentTriangles 的键与阈值', () => {
  test('不同三角面不能因为拼串而相撞', () => {
    // 两个三角形，顶点坐标故意设计成「拼串后相同」（1,0,1 / 23,0,1 / 5,0,0
    //   vs 1,0,12 / 3,0,1 / 5,0,0）
    const pos = [
      1, 0, 1, 23, 0, 1, 5, 0, 0,
      1, 0, 12, 3, 0, 1, 5, 0, 0,
    ];
    const index = new Uint16Array([0, 1, 2, 3, 4, 5]);
    // quantum = 1 时坐标量化就是原值，正好复现审计给的碰撞对
    const out = dropCoincidentTriangles(index, pos, null, 1);
    expect(out.dropped).toBe(0);
    expect(out.index.length).toBe(6);
  });

  test('真正的重复面仍然要删（同一绕向）', () => {
    const pos = [0, 0, 0, 10, 0, 0, 0, 10, 0];
    // 两个三角形用同样的三个顶点、同样绕向
    const index = new Uint16Array([0, 1, 2, 0, 1, 2]);
    const out = dropCoincidentTriangles(index, pos, null, 1e-3);
    expect(out.dropped).toBe(1);
    expect(out.index.length).toBe(3);
  });

  test('quantum <= 0 不能把几何删空', () => {
    // 两个**不同**的三角面：quantum 非法时所有键都变成 "Infinity,…"，
    // 旧实现会把第二个当成重复面删掉（整块几何被删空）
    const pos = [0, 0, 0, 10, 0, 0, 0, 10, 0, 100, 0, 0, 110, 0, 0, 100, 10, 0];
    const index = new Uint16Array([0, 1, 2, 3, 4, 5]);
    for (const q of [0, -1, NaN]) {
      const out = dropCoincidentTriangles(index, pos, null, q);
      expect(out.dropped).toBe(0);
      expect(out.index.length).toBe(6);
    }
  });
});

/* ----------------------------------- 51. fastjson 净化 */

/**
 * 正则扫整段文本会把字符串里的字段值一起改掉：
 * `"Room 101F, Building A"` → `"Room 101, Building A"`（F 被当 Java float 后缀吃掉），
 * `"Block 3D, Floor 2"` → `"Block 3, Floor 2"`，`"Tank [500L]"` → `"Tank [500]"`。
 * 而且只在名字里带这类字母的数据集上出现，极难定位。
 */
describe('51. sanitizeFastjson 只改字面量，不碰字符串值', () => {
  test('字符串里的 F / D / L 原样保留', () => {
    const src =
      '{"name":"Room 101F, Building A","note":"Block 3D, Floor 2","tag":"Tank [500L]","v":0.5F,"n":423L}';
    const out = sanitizeFastjson(src);
    expect(JSON.parse(out)).toEqual({
      name: 'Room 101F, Building A',
      note: 'Block 3D, Floor 2',
      tag: 'Tank [500L]',
      v: 0.5,
      n: 423,
    });
  });

  test('byte[] 字面量仍被抹成 null，且字符串里的同形文本不动', () => {
    const src = '{"model":x\'D7A34040\',"desc":"x\'D7A3\'"}';
    const parsed = JSON.parse(sanitizeFastjson(src));
    expect(parsed.model).toBeNull();
    expect(parsed.desc).toBe("x'D7A3'");
  });

  test('只有 0.5F 这种后缀也要触发净化（判据不能漏 f/F）', () => {
    // 直接走净化器本身即可：判据在 _parse 里，这里钉住「净化后能解析」
    expect(JSON.parse(sanitizeFastjson('{"v":0.5F}'))).toEqual({ v: 0.5 });
  });
});

/* ==================================================================
 * 52~54：P1 收尾第三批（畸形输入兜底 / 纹理格式）
 * ================================================================== */

/* ------------------------ 52. 畸形顶点数不能变成 GB 级分配 */

/**
 * `count = 0x3FFFFFFF` + `dim = 0` 时 `count * dim * 4 === 0`，字节检查完全合法，
 * 但 `verticesCount` 已被记成 43 亿 —— 随后 `parseVertexColor`（count=0 分支）
 * 直接 `new Uint8Array(verticesCount * 4)`，一次性 4.29 GB，页面 OOM 而不是报错。
 */
describe('52. 顶点数据包的畸形长度字段必须早拒', () => {
  function buildVertexHeader(count: number, dim: number): ArrayBuffer {
    const buf = new Uint8Array(4 + 2 + 2);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, count, true);
    dv.setUint16(4, dim, true);
    dv.setUint16(6, 0, true);
    return buf.buffer;
  }

  test('dim = 0 + 巨大 count：抛错而不是记下 43 亿顶点', () => {
    const r = new BinaryReader(buildVertexHeader(0x3fffffff, 0));
    const vp = { verticesCount: 0, instanceIndex: -1, vertexAttributes: [], attrLocation: {} };
    expect(() => parseVertex(r, vp as never)).toThrow(/顶点数据包异常/);
  });

  test('count 超上限：抛错', () => {
    const r = new BinaryReader(buildVertexHeader(0x3fffffff, 3));
    const vp = { verticesCount: 0, instanceIndex: -1, vertexAttributes: [], attrLocation: {} };
    expect(() => parseVertex(r, vp as never)).toThrow(/顶点数据包异常/);
  });
});

/* ---------------------- 53. MeshOpt 索引包：上限 + 不失步 */

/**
 * `indexCount === 0` 的包以前在读完 indexCount 就 `continue`：包头剩下的字段、
 * payload、passNames 全留在流里，下一个包从头读就是错位的字节，整条流从此崩。
 */
describe('53. MeshOpt 索引包：空包也要把字节读完', () => {
  test('indexCount = 0 的包被跳过，但它后面的包仍能正确解析', async () => {
    // 直接构造「两个包，第一个 indexCount = 0」的流。解码器在零索引时不该被调用，
    // 所以这里用未压缩索引（primitiveType = 13）就能跑通。
    const parts: number[] = [];
    const u8 = (v: number) => parts.push(v & 0xff);
    const u32 = (v: number) => {
      parts.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
    };
    const i32 = (v: number) => u32(v >>> 0);
    const str = (s: string) => {
      const b = new TextEncoder().encode(s);
      u32(b.length);
      parts.push(...b);
    };

    i32(2); // 包数

    // 包 1：indexCount = 0，但带 1 个 passName
    i32(0);
    u8(3); u8(1); u8(13); u8(0);
    i32(0); // size
    i32(1); str('Mtr_Empty'); // passNames
    // 包 1 结尾的 align4 由调用方按 4 字节对齐补
    while (parts.length % 4 !== 0) u8(0);

    // 包 2：indexCount = 3，未压缩 uint32
    i32(3);
    u8(3); u8(1); u8(13); u8(0);
    i32(3);
    u32(0); u32(1); u32(2);
    while (parts.length % 4 !== 0) u8(0);
    i32(1); str('Mtr_Ok');
    while (parts.length % 4 !== 0) u8(0);

    const r = new BinaryReader(new Uint8Array(parts).buffer);
    const packs = await parseMeshOptIndexPackages(r);
    expect(packs).toHaveLength(1);
    expect(packs[0]!.indexCount).toBe(3);
    expect(packs[0]!.passNames).toEqual(['Mtr_Ok']);
  });
});

/* ------------------------------ 54. 纹理字节序 / CRN 输出尺寸 */

/**
 * `rawRGBA` 的 `swapRB` 只认 BGR / BGRA。ABGR 是「alpha 在首字节 + R/B 反序」，
 * 只按 alphaFirst 取会让 B 当 R 写出去 —— 整张图红蓝互换。
 */
describe('54. ABGR 纹理要同时处理 alpha 前缀与 R/B 反序', () => {
  test('ABGR 四个通道落到 RGBA 的正确位置', async () => {
    // 2 个像素：像素 0 = (A=10, B=20, G=30, R=40)，像素 1 = (A=50, B=60, G=70, R=80)
    const data = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80]);
    const out = await decodeTextureData({
      code: 't',
      level: 0,
      width: 2,
      height: 1,
      compressType: 0,
      pixelFormat: PixelFormat.ABGR,
      data,
    } as never);
    expect(out.rgba).not.toBeNull();
    expect([...out.rgba!.slice(0, 8)]).toEqual([40, 30, 20, 10, 80, 70, 60, 50]);
  });
});

/* -------- 55. 实例化叶子瓦片剔除球纠偏与父级细化期子瓦防抖回收（comModel） */

describe('55. 实例化叶子瓦片剔除球纠偏与细化期防抖回收（comModel）', () => {
  test('默认不生效与边界归一：单 pageLod 包围球已覆盖实际几何或空组时不挂 cullSphere', async () => {
    const singleOkTile = {
      version: 1,
      compressedType: 0,
      options: 0,
      groupNode: {
        pageLods: [
          {
            rangeMode: 1,
            rangeValue: 50,
            boundingSphere: { center: { x: 10, y: 20, z: 5 }, radius: 15 },
            childTile: '',
            geodes: [],
          },
        ],
      },
      geoPackage: {},
      textures: {},
      materials: { materials: [] },
      pickInfo: null,
      bytesRead: 0,
      bytesTotal: 0,
    };

    const g1 = new THREE.Group();
    const geo = new THREE.BoxGeometry(4, 4, 4);
    geo.computeBoundingBox();
    const m1 = new THREE.Mesh(geo, new THREE.MeshBasicMaterial());
    m1.position.set(10, 20, 5);
    g1.add(m1);

    const ts1 = new S3MTileset({
      configUrl: 'http://example.com/config',
      useWorker: false,
      buildTile: async () => ({ group: g1, stats: { meshes: 1, vertices: 24, triangles: 12, textures: 0, instanced: 0, edgeLines: 0, skipped: [] }, objects: [m1] }),
    }) as any;
    ts1._source = {
      load: async () => ({ tile: singleOkTile, groupNames: [], baseUrl: 'http://example.com/ok.s3mb', isBlock: false }),
      builder: async () => ts1._options?.buildTile ?? (async () => ({ group: g1, stats: {} })),
      dispose: () => {},
    };
    await ts1._load('http://example.com/ok.s3mb');
    expect(ts1.nodes.get('http://example.com/ok.s3mb')?.cullSphere).toBeUndefined();
    ts1.dispose();

    // 空 group / 0 实例退化对象不产生 NaN/Infinity cullSphere
    const emptyGroup = new THREE.Group();
    const zeroInst = new THREE.InstancedMesh(geo, new THREE.MeshBasicMaterial(), 0);
    emptyGroup.add(zeroInst);
    const ts2 = new S3MTileset({
      configUrl: 'http://example.com/config',
      useWorker: false,
    }) as any;
    ts2._source = {
      load: async () => ({ tile: singleOkTile, groupNames: [], baseUrl: 'http://example.com/empty.s3mb', isBlock: false }),
      builder: async () => async () => ({ group: emptyGroup, stats: {} }),
      dispose: () => {},
    };
    await ts2._load('http://example.com/empty.s3mb');
    expect(ts2.nodes.get('http://example.com/empty.s3mb')?.cullSphere).toBeUndefined();
    ts2.dispose();
  });

  test('comModel 真实样例近景（20~30m 对准构件群）：实例化叶子瓦片不被原点 1m 假包围球误裁导致整场空屏', async () => {
    const demoDir = join(import.meta.dir, '../../demo');
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const rel = String(input).replace(/^https?:\/\/[^/]+\//, '');
      const p = join(demoDir, rel);
      try {
        const buf = readFileSync(p);
        return new Response(buf, {
          status: 200,
          headers: { 'content-type': p.endsWith('.scp') ? 'application/json' : 'application/octet-stream' },
        });
      } catch {
        return new Response('not found', { status: 404 });
      }
    }) as typeof fetch;

    const viewer = new S3MViewer({ maxTiles: 128, maxConcurrent: 6, useWorker: false });
    viewer.scene = new THREE.Scene();
    viewer.camera = new THREE.Camera();
    viewer.camera.matrixAutoUpdate = false;
    viewer.canvas = { width: 1440, height: 900, clientWidth: 1440, clientHeight: 900 } as unknown as HTMLCanvasElement;
    viewer.renderer = {
      getContext: () => ({ isContextLost: () => false }),
      setViewport: () => {},
      resetState: () => {},
      render: () => {},
    } as unknown as THREE.WebGLRenderer;

    const entry = await viewer.addDataset({
      id: 'comModel',
      configUrl: 'http://localhost/data/comModel/comModel.scp',
    });
    const anchor = viewer.sceneAnchor!;
    const s = anchor.meterInMercator;
    const enuMat = new THREE.Matrix4().set(s, 0, 0, anchor.x, 0, -s, 0, anchor.y, 0, 0, s, anchor.z, 0, 0, 0, 1);

    // 模拟官方 instance.html 同款近景（距西南角构件群 (-31, -20, 4) 28m）
    const target: [number, number, number] = [-31, -20, 4];
    const distM = 28;
    const pitch = (58 * Math.PI) / 180;
    const bearing = (-25 * Math.PI) / 180;
    const camEnu: [number, number, number] = [
      target[0] - Math.sin(bearing) * Math.sin(pitch) * distM,
      target[1] - Math.cos(bearing) * Math.sin(pitch) * distM,
      target[2] + Math.cos(pitch) * distM,
    ];
    const persp = new THREE.PerspectiveCamera(36.87, 1440 / 900, 0.5, 500);
    persp.up.set(0, 0, 1);
    persp.position.set(camEnu[0], camEnu[1], camEnu[2]);
    persp.lookAt(target[0], target[1], target[2]);
    persp.updateMatrixWorld(true);
    persp.updateProjectionMatrix();
    const mvpEnu = new THREE.Matrix4().multiplyMatrices(persp.projectionMatrix, persp.matrixWorldInverse);
    const mvp = new THREE.Matrix4().multiplyMatrices(mvpEnu, enuMat.clone().invert());

    for (let i = 0; i < 8; i++) {
      viewer.renderFrame({ mvp: mvp.elements, cameraEnu: camEnu, fovRad: (36.87 * Math.PI) / 180, canvasHeight: 900 });
      await new Promise((r) => setTimeout(r, 15));
    }

    const ts = entry.tileset!;
    const leaf = [...ts.nodes.values()].find((n) => n.url.endsWith('_0000_0000.s3mb'));
    expect(leaf).toBeDefined();
    expect(leaf!.cullSphere).toBeDefined();
    expect(leaf!.cullSphere!.radius).toBeGreaterThan(12);
    expect(leaf!.group.visible).toBe(true);
    viewer.dispose();
  });

  test('_reclaimFarSubtiles 在父节点 needRefine === true 时不驱逐子瓦（杜绝运动暂缓期每帧重下死循环）', () => {
    const ts = new S3MTileset({ configUrl: 'http://example.com/config.json', lodRangeScale: 1 });
    const rootUrl = 'http://example.com/root.s3mb';
    const midUrl = 'http://example.com/mid.s3mb';
    const childUrl = 'http://example.com/child.s3mb';

    const root = {
      url: rootUrl,
      tile: {} as never,
      group: Object.assign(new THREE.Group(), { visible: false }),
      sphere: { center: { x: 0, y: 0, z: 0 }, radius: 13.5 },
      rangeMode: 1,
      rangeValue: 13.5,
      childUrl: midUrl,
      childUrls: [midUrl],
      state: 'ready' as const,
      stats: { meshes: 1, vertices: 3, triangles: 1, memory: 1 },
    };
    const mid = {
      url: midUrl,
      parentUrl: rootUrl,
      tile: {} as never,
      group: Object.assign(new THREE.Group(), { visible: true }),
      sphere: { center: { x: 0, y: 0, z: 0 }, radius: 9.8 },
      rangeMode: 1,
      rangeValue: 39.0,
      childUrl: childUrl,
      childUrls: [childUrl],
      state: 'ready' as const,
      stats: { meshes: 1, vertices: 3, triangles: 1, memory: 1 },
    };
    // child 刚下载完暂留在 _heldCommits（committed = false, group.visible = false），
    // 其自身 rangeValue = 108.5（是继续细化下一层的阈值，比 mid 加载它的阈值 39 大近 3 倍）
    const child = {
      url: childUrl,
      parentUrl: midUrl,
      committed: false,
      tile: {} as never,
      group: Object.assign(new THREE.Group(), { visible: false }),
      sphere: { center: { x: 0, y: 0, z: 0 }, radius: 13.6 },
      rangeMode: 1,
      rangeValue: 108.5,
      childUrl: null,
      childUrls: [] as string[],
      state: 'ready' as const,
      stats: { meshes: 1, vertices: 3, triangles: 1, memory: 1 },
    };

    ts.rootUrls.push(rootUrl);
    (ts as any)._rootUrlSet.add(rootUrl);
    ts.nodes.set(rootUrl, root as never);
    ts.nodes.set(midUrl, mid as never);
    ts.nodes.set(childUrl, child as never);
    (ts as any)._parentOf.set(midUrl, rootUrl);
    (ts as any)._parentOf.set(childUrl, midUrl);

    // 距离 360m（screenHeight=800 → screenFactor≈1931）：
    //   mid:   pix = 1931 * 9.8 / 360 ≈ 52.6 > 39.0 → mid.needRefine === true（父节点明确需要 child）
    //   child: pix = 1931 * 13.6 / 360 ≈ 72.9 <= 108.5 * 0.8 = 86.8（旧逻辑误判 tooFar 立刻踢掉 child）
    ts.update([0, 0, 360], Math.PI / 4, 800);
    expect((mid as any).needRefine).toBe(true);
    expect(ts.nodes.has(childUrl)).toBe(true);

    // 拉远到 2000m：mid.needRefine 归 false → child 立刻回收；root 因 8% 迟滞仍 needRefine=true → mid 保留不抖动
    ts.update([0, 0, 2000], Math.PI / 4, 800);
    expect(ts.nodes.has(childUrl)).toBe(false);
    expect((root as any).needRefine).toBe(true);
    expect(ts.nodes.has(midUrl)).toBe(true);

    // 继续拉远到 2500m 越过 root 迟滞带：root.needRefine 归 false 后 mid 一并正常回收
    ts.update([0, 0, 2500], Math.PI / 4, 800);
    expect((root as any).needRefine).toBe(false);
    expect(ts.nodes.has(midUrl)).toBe(false);
    expect(ts.nodes.has(rootUrl)).toBe(true);
    ts.dispose();
  });
});


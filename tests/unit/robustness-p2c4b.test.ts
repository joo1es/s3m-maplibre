/**
 * P2-C4b 回归：样式 / 纹理管理边界加固
 *
 * 覆盖审计 302–304 行：
 *   - FeatureStyleManager：扩容/ crossFade 的 DataTexture 泄漏、微任务冲刷抢 blend、
 *     crossFade 快照与状态恢复、onMissing 语义、Math.min 爆栈、空 ramp/colors
 *   - TextureFactory / GeometryBuilder / AtlasUpload：非图集 DXT5 的 s3mHasAlpha、
 *     ImageBitmap.close、clone 纹理随材质释放、高分替换、预算与 colorPipeline 竞态
 *   - StyleController / S3MViewer：立即 setStyle 取消在途动画、depthWrite、metalness NaN、
 *     setMode / setColorPipeline 的过渡取消与 Promise 结清
 */
import { describe, expect, test } from 'bun:test';
import * as THREE from 'three';
import { FeatureStyleManager } from '../../packages/s3m-three/src/render/FeatureStyleManager.js';
import { createStyledMaterial } from '../../packages/s3m-three/src/render/StyleMaterial.js';
import { StyleController } from '../../packages/s3m-three/src/render/viewer/StyleController.js';
import { S3MViewer } from '../../packages/s3m-three/src/render/S3MViewer.js';
import { Animator } from '../../packages/s3m-three/src/anim/Animator.js';
import { buildTileObjects } from '../../packages/s3m-three/src/render/GeometryBuilder.js';
import {
  abandonBandedUploads,
  isBandedUploadPending,
  queueBandedUpload,
} from '../../packages/s3m-three/src/render/AtlasUpload.js';
import type { ParsedTile, S3MTexture } from '../../packages/s3m-three/src/core/types.js';

const flush = () => new Promise<void>((r) => queueMicrotask(r));

function makeManager(getAll: () => Iterable<THREE.Mesh> = () => [], trigger = () => {}): FeatureStyleManager {
  return new FeatureStyleManager(
    () => 0,
    trigger,
    () => {},
    getAll
  );
}

function styledMeshWithPick(batchIds: number[]): THREE.Mesh {
  const geo = new THREE.BoxGeometry(1, 1, 1);
  geo.setAttribute('aBatchId', new THREE.Float32BufferAttribute(new Float32Array(geo.attributes.position.count), 1));
  const mat = createStyledMaterial({});
  const mesh = new THREE.Mesh(geo, mat);
  const pickInfo: Record<string, { batchId: number }> = {};
  batchIds.forEach((b, i) => {
    pickInfo[String(i + 1)] = { batchId: b };
  });
  mesh.userData = { geoRef: { pickInfo } };
  return mesh;
}

function fakeQuery(rows: Map<number, Record<string, unknown>>) {
  return { queryBySmids: async () => rows } as never;
}

/* ---------------------------------------------------------------- 样式管理器 */

describe('FeatureStyleManager', () => {
  test('Math.min(...vals) 不会在 10 万+ SMID 上爆栈', async () => {
    const m = makeManager();
    const rows = new Map<number, Record<string, unknown>>();
    const smids: number[] = [];
    for (let i = 1; i <= 1_100_000; i++) {
      rows.set(i, { v: i });
      smids.push(i);
    }
    const res = await m.colorByField({ field: 'v' }, fakeQuery(rows), smids);
    expect(res.type).toBe('continuous');
    expect(res.matched).toBe(1_100_000);
    expect(res.legend[0].min).toBe(1);
    expect(res.legend[res.legend.length - 1].max).toBe(1_100_000);
  });

  test('空 ramp 不崩，回落到默认色带', async () => {
    const m = makeManager();
    const rows = new Map([
      [1, { v: 1 }],
      [2, { v: 2 }],
    ]);
    const res = await m.colorByField({ field: 'v', ramp: [] }, fakeQuery(rows), [1, 2]);
    expect(res.legend.length).toBeGreaterThan(0);
    for (const e of res.legend) expect(e.color).toMatch(/^#[0-9a-f]{6}$/i);
  });

  test('空 colors 不崩，回落到默认调色板', async () => {
    const m = makeManager();
    const rows = new Map([
      [1, { v: 'a' }],
      [2, { v: 'b' }],
    ]);
    const res = await m.colorByField({ field: 'v', colors: [] }, fakeQuery(rows), [1, 2]);
    expect(res.type).toBe('discrete');
    for (const e of res.legend) expect(e.color).toMatch(/^#[0-9a-f]{6}$/i);
  });

  test('hide 模式 + onMissing=hide：缺属性的单体被隐藏，不是被保留', async () => {
    const m = makeManager();
    const rows = new Map([[1, { v: 'x' }]]); // 2 缺失
    const res = await m.filterByField(
      { field: 'v', mode: 'hide', values: ['x'], onMissing: 'hide' },
      fakeQuery(rows),
      [1, 2]
    );
    // smid=1 命中 values → hide；smid=2 缺属性且 onMissing='hide' → 也 hide
    expect(res.hidden).toEqual([1, 2]);
  });

  test('hide 模式 + onMissing=keep：缺属性的单体被保留', async () => {
    const m = makeManager();
    const rows = new Map([[1, { v: 'x' }]]);
    const res = await m.filterByField(
      { field: 'v', mode: 'hide', values: ['x'], onMissing: 'keep' },
      fakeQuery(rows),
      [1, 2]
    );
    expect(res.hidden).toEqual([1]);
  });

  test('扩容时旧 DataTexture 被 dispose，材质指向新纹理', () => {
    const m = makeManager();
    const mesh = styledMeshWithPick([0, 1]);
    const mat = mesh.material as ReturnType<typeof createStyledMaterial>;
    m.setFeatureStyle(1, { color: '#ff0000' }, [mesh]);
    m.flushOverrides();
    const old = mat.userData.uBatchTex.value as THREE.DataTexture;
    let disposed = 0;
    old.addEventListener('dispose', () => disposed++);

    // 新 mesh 需要更宽的 batchId
    mesh.userData.geoRef.pickInfo[3] = { batchId: 2 };
    m.setFeatureStyle(3, { color: '#00ff00' }, [mesh]);
    m.flushOverrides();

    expect(disposed).toBe(1);
    expect(mat.userData.uBatchTex.value).not.toBe(old);
    m.disposeMesh(mesh);
  });

  test('微任务冲刷不把淡入中的瓦片切回不透明', async () => {
    const m = makeManager();
    const mesh = styledMeshWithPick([0]);
    const mat = mesh.material as ReturnType<typeof createStyledMaterial>;
    (mat.userData.uTileFade as { value: number }).value = 0.3;
    mat.transparent = true;
    m.setFeatureStyle(1, { color: '#ff0000' }, [mesh]);
    await flush(); // setFeatureStyle 自己排的 microtask
    expect(mat.transparent).toBe(true);
    m.disposeMesh(mesh);
  });

  test('crossFade 提交后 uBatchTexActive 按目标态归零、transparent 还原', () => {
    const m = makeManager();
    const mesh = styledMeshWithPick([0]);
    const mat = mesh.material as ReturnType<typeof createStyledMaterial>;
    m.setFeatureStyle(1, { color: '#ff0000' }, [mesh]);
    m.flushOverrides();
    expect((mat.userData.uBatchTexActive as { value: number }).value).toBe(1);

    // 目标态清空 → commit 后应归零
    const empty = new Map<number, { color: string }>();
    m.prepareCrossFade(empty as never, [mesh]);
    m.commitCrossFade(empty as never, [mesh]);
    expect((mat.userData.uBatchTexActive as { value: number }).value).toBe(0);
    expect(mat.transparent).toBe(false);
    expect(mat.userData.uBatchTex2.value).toBe(mat.userData.uBatchTex.value);
    m.disposeMesh(mesh);
  });

  test('crossFade 取消后回到起始态', () => {
    const m = makeManager();
    const mesh = styledMeshWithPick([0]);
    const mat = mesh.material as ReturnType<typeof createStyledMaterial>;
    m.setFeatureStyle(1, { color: '#ff0000' }, [mesh]);
    m.flushOverrides();
    m.prepareCrossFade(new Map() as never, [mesh]);
    m.cancelCrossFade([mesh]);
    expect((mat.userData.uBatchTexActive as { value: number }).value).toBe(1);
    m.disposeMesh(mesh);
  });

  test('elevateByField 的 10 万+ 值不爆栈', async () => {
    const m = makeManager();
    const rows = new Map<number, Record<string, unknown>>();
    const smids: number[] = [];
    for (let i = 1; i <= 1_100_000; i++) {
      rows.set(i, { h: i * 0.01 });
      smids.push(i);
    }
    const res = await m.elevateByField({ field: 'h' }, fakeQuery(rows), smids);
    expect(res.matched).toBe(1_100_000);
    expect(res.min).toBeCloseTo(0.01, 6);
    expect(res.max).toBeCloseTo(11000, 3);
  });
});

/* ---------------------------------------------------------------- 纹理 */

describe('纹理管理', () => {
  test('非图集 DXT5 直传保留 s3mHasAlpha（镂空不变黑底）', async () => {
    const { createTexture, setCompressedTexturesSupported } = await import(
      '../../packages/s3m-three/src/render/TextureFactory.js'
    );
    setCompressedTexturesSupported(true);
    // 16 字节一块的全透明 alpha DXT5：alpha0=alpha1=0 → 全透明
    const blocks = new Uint8Array(16);
    const tex = {
      code: 'T', level: 0, width: 4, height: 4,
      compressType: 0, pixelFormat: 21, flipY: false, // pf=21 = DXT5
      data: blocks,
    } as unknown as S3MTexture;
    const { texture } = await createTexture(tex);
    expect(texture?.isCompressedTexture).toBe(true);
    expect((texture?.userData as { s3mHasAlpha?: boolean }).s3mHasAlpha).toBe(true);
    setCompressedTexturesSupported(false);
  });

  test('ImageBitmap 纹理 dispose 时 close bitmap', async () => {
    // 用 off-thread decode 钩子注入 bitmap，避免改全局 createImageBitmap
    // （全量并发时会被别的测试同时 mock，互相覆盖）
    const { createTexture, setTextureOffThreadDecode } = await import(
      '../../packages/s3m-three/src/render/TextureFactory.js'
    );
    let closed = 0;
    const bitmap = { width: 2, height: 2, close: () => closed++ } as unknown as ImageBitmap;
    setTextureOffThreadDecode(async () => ({
      kind: 'webp',
      width: 2,
      height: 2,
      rgba: null,
      bitmap,
      hasAlpha: true,
    }));
    try {
      const tex = {
        code: 'W', level: 0, width: 2, height: 2,
        compressType: 0, pixelFormat: 25, flipY: false,
        data: new Uint8Array([1, 2, 3, 4]),
      } as unknown as S3MTexture;
      const { texture } = await createTexture(tex);
      expect(texture).not.toBeNull();
      texture!.dispose();
      expect(closed).toBe(1);
    } finally {
      setTextureOffThreadDecode(null);
    }
  });

  test('texmodmatrix clone 出的纹理随材质 dispose 一起释放', async () => {
    const mat4: number[] = [];
    for (let i = 0; i < 16; i++) mat4.push(i === 0 || i === 5 || i === 10 || i === 15 ? 1 : 0);
    mat4[12] = 0.5;
    const tex = {
      code: 'T', level: 0, width: 2, height: 2,
      compressType: 0, pixelFormat: 28, data: new Uint8Array(16).fill(255),
    } as unknown as S3MTexture;
    const f32 = (a: number[]) => new Uint8Array(new Float32Array(a).buffer);
    const tile = {
      version: 3,
      compressedType: 0,
      options: 0,
      groupNode: { pageLods: [{ geodes: [{ matrix: null, skeletonNames: ['skel0'] }] }] },
      geoPackage: {
        skel0: {
          vertexPackage: {
            verticesCount: 3,
            vertexAttributes: [
              { semantic: 'position', byteOffset: 0, comp: 3, dtype: 'f32', data: f32([0, 0, 0, 1, 0, 0, 0, 1, 0]) },
              { semantic: 'uv', byteOffset: 0, comp: 2, dtype: 'f32', data: f32([0, 0, 1, 0, 0, 1]) },
            ],
            instanceIndex: -1,
          },
          indexPackages: [{ primitiveType: 4, indexCount: 3, indices: new Uint16Array([0, 1, 2]), passNames: ['M'] }],
        },
      },
      textures: { T: tex },
      materials: { materials: [{ material: {
        id: 'M',
        textureStates: [{ name: 'T', texmodmatrix: mat4 }],
        diffuse: { r: 1, g: 1, b: 1, a: 1 },
      } }] },
      pickInfo: {},
      bytesRead: 0,
      bytesTotal: 0,
    } as unknown as ParsedTile;
    const cache = new Map<string, THREE.Texture>();
    const { objects } = await buildTileObjects(tile, { textureCache: cache } as never);
    const mesh = objects.find((o) => (o as THREE.Mesh).isMesh) as THREE.Mesh;
    expect(mesh).toBeDefined();
    const clone = (mesh.material as THREE.MeshStandardMaterial).map!;
    expect(clone).not.toBe(cache.get('T'));
    let disposed = 0;
    clone.addEventListener('dispose', () => disposed++);
    (mesh.material as THREE.Material).dispose();
    expect(disposed).toBe(1);
  });

  test('abandonBandedUploads 摘掉待上传记录并 needsUpdate', () => {
    const data = new Uint8Array(1024 * 1024 * 4);
    const tex = new THREE.DataTexture(data, 512, 512, THREE.RGBAFormat, THREE.UnsignedByteType);
    queueBandedUpload(tex);
    expect(isBandedUploadPending(tex)).toBe(true);
    const before = tex.version;
    abandonBandedUploads([tex]);
    expect(isBandedUploadPending(tex)).toBe(false);
    expect(tex.version).toBeGreaterThan(before);
    tex.dispose();
  });
});

/* ---------------------------------------------------------------- 样式控制 / 过渡 */

function makeStyleHost(): {
  host: Record<string, unknown>;
  ctrl: StyleController;
  animator: Animator;
  style: Record<string, unknown>;
} {
  const animator = new Animator(() => 0);
  const style: Record<string, unknown> = { opacity: 1, metalness: 0, roughness: 0.95 };
  const uniforms = {
    uMode: { value: 0 }, uColorA: { value: new THREE.Color() },
    uColorB: { value: new THREE.Color() }, uColorC: { value: new THREE.Color() },
    uSelColor: { value: new THREE.Color() }, uFloorHeight: { value: 0 },
    uMetalness: { value: 0 }, uRoughness: { value: 0.95 }, uOpacity: { value: 1 },
  };
  const host = {
    styleTarget: { ...style },
    style,
    animator,
    uniforms,
    picks: { pickables: new Map() },
    pointClouds: [],
    edges: { syncStyle: () => {}, refreshLines: () => {} },
    sel: { selection: null },
    edgeMaterial: { uniforms: { uColor: { value: new THREE.Color() } } },
    outlineMaterial: null,
    opacityTransparent: () => false,
    setOpacityTransparent: () => {},
    requestRepaint: () => {},
    colorPipeline: () => 'linear',
    setColorPipeline: () => {},
    options: {},
    datasets: new Map(),
    materialQuality: () => 'high',
    renderer: () => null,
    scene: () => null,
    camera: () => null,
    shadingPrewarmed: () => false,
    prewarming: () => false,
    setShadingPrewarmed: () => {},
    applyStyleEffects: () => {},
    datasetManager: { setRenderProfile: () => {} },
  };
  const ctrl = new StyleController(host as never);
  return { host, ctrl, animator, style };
}

describe('StyleController', () => {
  test('立即 setStyle 取消在途动画，值不被下一帧覆盖', () => {
    const { ctrl, animator, style } = makeStyleHost();
    const ch = { dim: 1, read: (out: Float32Array) => { out[0] = Number(style.opacity); }, write: (v: Float32Array) => { style.opacity = v[0]; } };
    animator.register('style.opacity', ch as never);
    ctrl.registerAnimChannels();
    ctrl.setStyle({ opacity: 0.2 }, { duration: 100 });
    expect(animator.isActive('style.opacity')).toBe(true);
    ctrl.setStyle({ opacity: 0.8 });
    expect(animator.isActive('style.opacity')).toBe(false);
    animator.tick(50);
    expect(style.opacity).toBe(0.8);
  });

  test('metalness: undefined 不会把 NaN 写进样式', () => {
    const { ctrl, style } = makeStyleHost();
    const target = ctrl.animTargetOf('metalness', { metalness: undefined });
    expect(Number.isFinite(target)).toBe(true);
    style.metalness = undefined;
    const target2 = ctrl.animTargetOf('metalness', { metalness: undefined });
    expect(Number.isFinite(target2)).toBe(true);
  });

  test('已透明时单独改 depthWrite 仍刷新材质', () => {
    const mesh = styledMeshWithPick([0]);
    const mat = mesh.material as ReturnType<typeof createStyledMaterial>;
    const { host, ctrl } = makeStyleHost();
    let repaints = 0;
    let transparentSet = 0;
    (host as Record<string, unknown>).opacityTransparent = () => true;
    (host as Record<string, unknown>).requestRepaint = () => repaints++;
    (host as Record<string, unknown>).setOpacityTransparent = () => transparentSet++;
    (host as Record<string, unknown>).picks = { pickables: new Map([[0, { mesh }]]) };
    (host as Record<string, unknown>).style = { ...host.style, depthWrite: false, opacity: 0.5 };
    ctrl.applyOpacity();
    expect(transparentSet).toBeGreaterThan(0);
    expect(repaints).toBeGreaterThan(0);
    mesh.geometry.dispose();
    mat.dispose();
  });
});

/* ---------------------------------------------------------------- 过渡 Promise */

function makeViewerWithClock(): { v: S3MViewer; step: (t: number) => void } {
  let t = 0;
  const v = new S3MViewer({ canvas: null as never, container: null as never } as ConstructorParameters<typeof S3MViewer>[0]);
  (v.animator as unknown as { _now: () => number })._now = () => t;
  return { v, step: (n: number) => { t = n; v.animator.tick(n); } };
}

describe('S3MViewer 过渡竞态', () => {
  test('setColorPipeline: 中途切回原管线，旧 Promise resolve 且最终管线不变', async () => {
    const { v, step } = makeViewerWithClock();
    const p = v.setColorPipeline('direct', { duration: 20 });
    step(5);
    await v.setColorPipeline('linear', { duration: 0 }); // 切回
    let settled = false;
    p.then(() => { settled = true; });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(true);
    expect(v.colorPipeline).toBe('linear');
    step(40);
    expect(v.colorPipeline).toBe('linear');
    v.dispose();
  });

  test('unmount 结清在途的 setMode Promise', async () => {
    const { v, step } = makeViewerWithClock();
    const p = v.setMode(1 as never, { duration: 20 });
    step(5);
    v.unmount();
    let settled = false;
    p.then(() => { settled = true; });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(true);
  });
});

/**
 * 回归测试：P1 分组 B — Tileset / Core / Worker 7 项 P1 缺陷（P1-6 ~ P1-12）
 */
import { describe, expect, test } from 'bun:test';
import * as THREE from 'three';

import { TileVisibility } from '../../packages/s3m-three/src/tileset/TileVisibility';
import { TileBudget } from '../../packages/s3m-three/src/tileset/TileBudget';
import { S3MTileset } from '../../packages/s3m-three/src/tileset/S3MTileset';
import { S3MWorkerPool, WorkerDeadError, type S3MWorkerClient } from '../../packages/s3m-three/src/worker/S3MWorkerClient';
import { decodeAtlasImage } from '../../packages/s3m-three/src/core/AtlasPack';
import { dropCoincidentTriangles } from '../../packages/s3m-three/src/core/TileGeometry';
import { PixelFormat, TextureCompress } from '../../packages/s3m-three/src/core/TextureFormat';
import type { TileNode } from '../../packages/s3m-three/src/tileset/types';

function makeNode(url: string, opts: { parentUrl?: string; childUrls?: string[]; rangeValue?: number; fade?: number } = {}): TileNode {
  const group = new THREE.Group();
  const mat = new THREE.MeshBasicMaterial();
  mat.userData.uTileFade = { value: opts.fade ?? 1 };
  const mesh = new THREE.Mesh(new THREE.BufferGeometry(), mat);
  group.add(mesh);
  return {
    url,
    tile: {} as never,
    group,
    sphere: { center: { x: 0, y: 0, z: 0 }, radius: 50 },
    rangeValue: opts.rangeValue ?? 100,
    rangeMode: 1,
    childUrl: opts.childUrls?.[0] ?? null,
    childUrls: opts.childUrls ?? [],
    declaredChildUrls: [...(opts.childUrls ?? [])],
    parentUrl: opts.parentUrl,
    state: 'ready',
    committed: true,
    stats: { meshes: 1, vertices: 3, triangles: 1, memory: 100 },
  };
}

describe('P1-6: TileVisibility crossFade 游离节点 uTileFade 必须还原为 1', () => {
  test('R -> P -> C 淡入中途拉远使 R.needRefine=false，游离的 P 的负值 uTileFade 被还原为 1', () => {
    const ts = new S3MTileset({
      configUrl: 'https://example.com/ds/config.scp',
      useWorker: false,
      lodTransition: 'incremental',
    });
    const r = makeNode('r', { childUrls: ['p'], rangeValue: 100 });
    const p = makeNode('p', { parentUrl: 'r', childUrls: ['c'], rangeValue: 200 });
    const c = makeNode('c', { parentUrl: 'p', rangeValue: 400, fade: 0.4 });
    ts.nodes.set('r', r);
    ts.nodes.set('p', p);
    ts.nodes.set('c', c);

    // 第 1 帧：近景，R 和 P 细化，C 正在淡入 (0.4)，P 进入 crossFade 被设为 -(1 + 0.4)
    ts.update([0, 0, 10], Math.PI / 4, 800);
    const pMat = (p.group.children[0] as THREE.Mesh).material as THREE.MeshBasicMaterial;
    expect(pMat.userData.uTileFade.value).toBeLessThan(0);

    // 第 2 帧：镜头拉远，R 不再细化，P 变为游离节点，其 uTileFade 必须还原为 1
    ts.update([0, 0, 50000], Math.PI / 4, 800);
    expect(pMat.userData.uTileFade.value).toBe(1);
    ts.dispose();
  });
});

describe('P1-8: TileBudget.evictAndRelink 同步更新未加载兄弟的 parentOf', () => {
  test('中间层 M 淘汰时，未加载子瓦 C2 的 parentOf 更新为祖父 P', () => {
    const p = makeNode('P', { childUrls: ['M'] });
    const m = makeNode('M', { parentUrl: 'P', childUrls: ['C1', 'C2'] });
    const c1 = makeNode('C1', { parentUrl: 'M' });
    const nodes = new Map<string, TileNode>([
      ['P', p],
      ['M', m],
      ['C1', c1],
    ]);
    const parentOf = new Map<string, string>([
      ['M', 'P'],
      ['C1', 'M'],
      ['C2', 'M'],
    ]);
    const budget = new TileBudget({
      nodes,
      parentOf,
      rootOf: new Map(),
      textureCache: new Map(),
      primaryNodes: new Set(),
      fallbackNodes: new Set(),
      stats: { tiles: 3, meshes: 3, vertices: 9, triangles: 3, loading: 0, failed: 0, ready: 0, required: 0 },
      maxTiles: 10,
      maxTriangles: Infinity,
      maxMemory: Infinity,
      onTileRemoved: () => {},
    });

    budget.evictAndRelink(m);
    expect(parentOf.get('C1')).toBe('P');
    expect(parentOf.get('C2')).toBe('P');
  });
});

describe('P1-9: S3MTileset.retryFailed 恢复已失败根瓦片与被摘除的子瓦片', () => {
  test('retryFailed 将失败根瓦片放回候选池，并恢复父节点 childUrls 中被摘除的子瓦片', () => {
    const ts = new S3MTileset({ configUrl: 'https://example.com/ds/config.scp', useWorker: false, lazyRoots: true });
    const rootUrl = 'https://example.com/ds/r1.s3mb';
    const childUrl = 'https://example.com/ds/c1.s3mb';
    const pNode = makeNode('https://example.com/ds/p1.s3mb', { childUrls: [] });
    pNode.declaredChildUrls = [childUrl];
    ts.nodes.set(pNode.url, pNode);

    (ts as unknown as { _rootUrlSet: Set<string> })._rootUrlSet.add(rootUrl);
    (ts as unknown as { _rootVolumeMap: Map<string, unknown> })._rootVolumeMap.set(rootUrl, {
      url: rootUrl,
      center: { x: 0, y: 0, z: 0 },
      radius: 10,
      rangeValue: 10,
    });
    ts.failed.add(rootUrl);
    ts.failed.add(childUrl);

    ts.retryFailed();

    expect(ts.failed.size).toBe(0);
    const cands = (ts as unknown as { _rootCandidates: Array<{ url: string }> })._rootCandidates;
    expect(cands.some((c) => c.url === rootUrl)).toBe(true);
    expect(pNode.childUrls).toContain(childUrl);
    ts.dispose();
  });
});

describe('P1-10: S3MWorkerPool 异步加载失败熔断与 acquirePinned 定长槽位', () => {
  test('未 verified Worker 连续加载失败后 pool.dead 置为 true，避免无限重建循环', async () => {
    let created = 0;
    const pool = new S3MWorkerPool(3, () => {
      created++;
      const fake = {
        dead: false,
        verified: false,
        pendingCount: 0,
        async parseBlock() {
          fake.dead = true;
          throw new WorkerDeadError('worker script 404');
        },
        dispose() { fake.dead = true; },
      };
      return fake as unknown as S3MWorkerClient;
    });

    await expect(pool.parseBlock(new ArrayBuffer(4))).rejects.toBeInstanceOf(WorkerDeadError);
    expect(pool.dead).toBe(true);
    expect(created).toBe(1);
  });

  test('acquirePinned 低编号槽位死亡后就地替换，不偏移高编号槽位 Worker 实例', () => {
    let seq = 0;
    const pool = new S3MWorkerPool(3, () => {
      const id = ++seq;
      return {
        id,
        dead: false,
        verified: true,
        pendingCount: 0,
        dispose() {},
      } as unknown as S3MWorkerClient;
    });

    const w0 = pool.acquirePinned(0)!;
    const w1 = pool.acquirePinned(1)!;
    const w2 = pool.acquirePinned(2)!;
    expect(w0).not.toBe(w1);
    expect(w1).not.toBe(w2);

    // 槽位 0 崩溃，槽位 1 和 2 必须仍返回原实例（不因 splice 错移）
    (w0 as { dead: boolean }).dead = true;
    expect(pool.acquirePinned(1)).toBe(w1);
    expect(pool.acquirePinned(2)).toBe(w2);
    expect(pool.acquirePinned(0)).not.toBe(w0);
  });
});

describe('P1-11: AtlasPack.decodeAtlasImage 正确识别 S3M 3.01 DXT1 并拒绝 CRN/WebP', () => {
  test('S3M 3.01 DXT1 (ct=33776, pf=32856) 正常按 8B/块解码，残留 CRN/WebP 返回 null', () => {
    // 4x4 DXT1 仅 8 字节，若误当 DXT5 (16 字节/块) 解码会越界/产出错误数据
    const dxt1 = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0]);
    const res = decodeAtlasImage({
      width: 4,
      height: 4,
      compressType: TextureCompress.DXT1_RGB,
      pixelFormat: 32856,
      data: dxt1,
    });
    expect(res).not.toBeNull();
    // 白色 DXT1 块解出 RGB=255
    expect(res!.rgba[0]).toBe(255);
    expect(res!.rgba[1]).toBe(255);
    expect(res!.rgba[2]).toBe(255);

    // 残留 CRN 或 WebP 必须返回 null，绝不能当 DXT5 强解成彩色噪点
    const crnRes = decodeAtlasImage({
      width: 4,
      height: 4,
      compressType: TextureCompress.CRN_DXT5,
      pixelFormat: 32856,
      data: new Uint8Array(16),
    });
    expect(crnRes).toBeNull();

    const webpRes = decodeAtlasImage({
      width: 4,
      height: 4,
      compressType: TextureCompress.WEBP,
      pixelFormat: PixelFormat.WEBP,
      data: new Uint8Array(16),
    });
    expect(webpRes).toBeNull();
  });
});

describe('P1-12: dropCoincidentTriangles 支持 4 分量位置 stride=4', () => {
  test('stride=4 时按 (x,y,z) 而非错位 (w,x,y) 去重，不误删不同三角形', () => {
    // 两个不同的三角形，但第 1、2 顶点的 xyz 不同，若按 stride=3 会读错位
    const pos4 = new Float32Array([
      0, 0, 0, 1,
      1, 0, 0, 1,
      0, 1, 0, 1,
      10, 0, 0, 1,
      11, 0, 0, 1,
      10, 1, 0, 1,
    ]);
    const idx = new Uint16Array([0, 1, 2, 3, 4, 5, 0, 1, 2]);
    const res = dropCoincidentTriangles(idx, pos4, null, 1e-3, 4);
    // 只有第 3 个三角形是第 1 个的精确重复，应删 1 个保留 2 个（6 个索引）
    expect(res.dropped).toBe(1);
    expect(res.index.length).toBe(6);
  });
});

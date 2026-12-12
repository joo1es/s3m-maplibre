/**
 * 性能管线深挖单测（先写失败测试 → 再写实现）：
 * 1. S3MWorkerClient.assembleTile & Worker 池并发负载均衡 + 零拷贝 transfer
 * 2. S3MTileset 在 .s3mblock 路径下通过 Worker 组装纯数据几何（脱离主线程）
 * 3. AttributeQuery.queryBySmids 多分片并发请求（消除串行 RTT）与 sanitizeFastjson 区间切片
 * 4. EdgeDecorator：大合批网格（>120k 索引）正常提取折边 + 突发多瓦片注册超 8ms 自动分帧切片
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as THREE from 'three';
import { parseS3MBlockGroups } from '../../packages/s3m-three/src/core/S3MBlockParser';
import { assembleTileGeometry } from '../../packages/s3m-three/src/core/TileGeometry';
import { AttributeQuery, sanitizeFastjson } from '../../packages/s3m-three/src/core/AttributeQuery';
import {
  S3MWorkerClient,
  S3MWorkerPool,
} from '../../packages/s3m-three/src/worker/S3MWorkerClient';
import { S3MTileset } from '../../packages/s3m-three/src/tileset/S3MTileset';
import { S3MViewer } from '../../packages/s3m-three/src/render/S3MViewer';
import { toArrayBuffer } from '../helpers/sample';

describe('1. Worker 几何组装（.s3mblock 二阶段）与 WorkerPool 并发池', () => {
  test('S3MWorkerClient.assembleTile 在 Worker 内完成 .s3mblock 几何组装，产物与主线程逐项一致', async () => {
    const client = S3MWorkerClient.create();
    if (!client) return;
    try {
      const buf = toArrayBuffer(readFileSync(join(import.meta.dir, '../fixtures/s3mblock/0.s3mblock')));
      const set = await parseS3MBlockGroups(buf);
      const tile = set.tiles[0]!;

      const expected = assembleTileGeometry(tile, { batching: true });
      const actual = await client.assembleTile(tile, { batching: true });

      expect(actual.primitives.length).toBe(expected.primitives.length);
      expect(actual.stats.vertices).toBe(expected.stats.vertices);
      expect(actual.stats.edgeLines).toBe(expected.stats.edgeLines);
      // 主线程原 tile.geoPackage 缓冲不能被 detach（GeometryBuilder 仍需读 geoRef/pickInfo）
      const firstGeo = Object.values(tile.geoPackage)[0];
      if (firstGeo?.vertexPackage.vertexAttributes[0]) {
        expect(firstGeo.vertexPackage.vertexAttributes[0].data.byteLength).toBeGreaterThan(0);
      }
      if (expected.primitives[0] && actual.primitives[0]) {
        expect(new Float32Array(actual.primitives[0].attributes.position.array as Float32Array)).toEqual(
          new Float32Array(expected.primitives[0].attributes.position.array as Float32Array)
        );
      }
    } finally {
      client.dispose();
    }
  });

  test('parseBlock 支持可选零拷贝 transfer（开启后传入 ArrayBuffer 被转移）', async () => {
    const client = S3MWorkerClient.create();
    if (!client) return;
    try {
      const raw = readFileSync(join(import.meta.dir, '../fixtures/s3mblock/0.s3mblock'));
      const copyKeep = toArrayBuffer(raw);
      await client.parseBlock(copyKeep); // 默认不 transfer，兼容既有调用方
      expect(copyKeep.byteLength).toBeGreaterThan(0);

      const copyTransfer = toArrayBuffer(raw);
      const set = await client.parseBlock(copyTransfer, true);
      expect(set.tiles.length).toBeGreaterThan(0);
      expect(copyTransfer.byteLength).toBe(0);
    } finally {
      client.dispose();
    }
  });

  test('S3MWorkerPool 按最小在途队列把并发任务分发到多个 Worker 实例', async () => {
    const dispatched: number[] = [];
    const resolvers: Array<() => void> = [];
    const makeFakeClient = (idx: number) => ({
      dead: false,
      get pendingCount() {
        return pendingCounts[idx]!;
      },
      parseBlock: () => {
        dispatched.push(idx);
        pendingCounts[idx]!++;
        return new Promise<any>((resolve) => {
          resolvers.push(() => {
            pendingCounts[idx]!--;
            resolve({ tiles: [], names: [`w${idx}`] });
          });
        });
      },
      dispose() {
        this.dead = true;
      },
    });
    const pendingCounts = [0, 0, 0];
    let created = 0;
    const pool = new S3MWorkerPool(3, () => makeFakeClient(created++) as unknown as S3MWorkerClient);

    const p1 = pool.parseBlock(new ArrayBuffer(4));
    const p2 = pool.parseBlock(new ArrayBuffer(4));
    const p3 = pool.parseBlock(new ArrayBuffer(4));
    // 3 个并发任务应分别落到 0, 1, 2 三个不同 worker，而不是挤在单线程队列里
    expect(dispatched).toEqual([0, 1, 2]);

    resolvers.splice(0).forEach((fn) => fn());
    await Promise.all([p1, p2, p3]);
    pool.dispose();
  });

  test('S3MTileset 加载 .s3mblock 时通过 TileSource 在 Worker 侧预组装几何并交给 buildTile', async () => {
    const raw = toArrayBuffer(readFileSync(join(import.meta.dir, '../fixtures/s3mblock/0.s3mblock')));
    const realFetch = globalThis.fetch;
    let receivedAssembled: unknown = undefined;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('.scp')) {
        return new Response(
          JSON.stringify({
            version: '2.0',
            position: { x: 116.4, y: 39.9, z: 0 },
            tiles: [{ url: '0.s3mblock', boundingbox: { center: { x: 0, y: 0, z: 0 }, xExtent: { x: 50, y: 0, z: 0 }, yExtent: { x: 0, y: 50, z: 0 }, zExtent: { x: 0, y: 0, z: 50 } } }],
          }),
          { status: 200 }
        );
      }
      if (url.endsWith('0.s3mblock')) {
        return new Response(raw.slice(0), {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    try {
      const ts = new S3MTileset({
        configUrl: 'https://example.com/cbd/cfg.scp',
        atlasLod: false,
        useWorker: true,
        buildTile: async (_tile, opts) => {
          receivedAssembled = (opts as any)?.assembled;
          return { group: new THREE.Group(), stats: { meshes: 1, vertices: 10, triangles: 2, textures: 0, instanced: 0, edgeLines: 0, skipped: [] }, objects: [] };
        },
      });
      await ts.init();
      expect(receivedAssembled).toBeTruthy();
      expect(Array.isArray((receivedAssembled as any).primitives)).toBe(true);
      ts.dispose();
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe('2. AttributeQuery 分片并发与 fastjson 区间切片净化', () => {
  test('queryBySmids 多分片并发请求（不再串行逐片苦等 RTT）', async () => {
    let inflight = 0;
    let maxInflight = 0;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('fields.json')) {
        return new Response(JSON.stringify({ fieldNames: ['SmID', 'Name'] }), { status: 200 });
      }
      if (url.includes('featureResults.json')) {
        inflight++;
        if (inflight > maxInflight) maxInflight = inflight;
        await new Promise((r) => setTimeout(r, 25));
        inflight--;
        const body = JSON.parse(String(init?.body ?? '{}'));
        const match = body.queryParameter?.attributeFilter?.match(/\(([^)]+)\)/);
        const ids = match ? match[1].split(',').map(Number) : [];
        return new Response(
          JSON.stringify({
            features: ids.map((id: number) => ({
              fieldNames: ['SmID', 'Name'],
              fieldValues: [id, `B_${id}`],
            })),
          }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    const aq = new AttributeQuery({
      dataServiceUrl: 'https://example.com/rest/data',
      datasetName: 'DS:Bldg',
      chunkSize: 2,
      format: 'json',
      fetchImpl,
    });

    const res = await aq.queryBySmids([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(res.size).toBe(8);
    // 4 个分片应当并发发出（最大在途数 >= 2），而不是恒等于 1 的串行
    expect(maxInflight).toBeGreaterThanOrEqual(3);
  });

  test('sanitizeFastjson 正确清洗大块 hex 与 Java 数值后缀，且完整保留字符串字面量内的伪后缀', () => {
    const bigHex = 'AB'.repeat(20_000);
    const src = `{"features":[{"ID":42L,"name":"Room 101F, Block 3D, Tank [500L], \\"x'99'\\"","h":38.5D,"r":0.25f,"model":x'${bigHex}'}]}`;
    const cleaned = sanitizeFastjson(src);
    const parsed = JSON.parse(cleaned);
    expect(parsed.features[0].ID).toBe(42);
    expect(parsed.features[0].name).toBe('Room 101F, Block 3D, Tank [500L], "x\'99\'"');
    expect(parsed.features[0].h).toBeCloseTo(38.5);
    expect(parsed.features[0].r).toBeCloseTo(0.25);
    expect(parsed.features[0].model).toBeNull();
  });
});

describe('3. EdgeDecorator 无字符串哈希折边提取与高密合批网格支持', () => {
  test('超过 120,000 索引的大合批瓦片网格不再被静默丢弃棱线', () => {
    // 构造 45,000 个三角形（135,000 索引 > 旧上限 120,000）：由 3750 个独立小立方体组成
    const box = new THREE.BoxGeometry(1, 1, 1);
    const boxPos = box.getAttribute('position');
    const boxIdx = box.getIndex()!;
    const copies = 3750; // 3750 * 36 = 135,000 indices
    const positions = new Float32Array(copies * boxPos.count * 3);
    const indices = new Uint32Array(copies * boxIdx.count);
    for (let c = 0; c < copies; c++) {
      const vOff = c * boxPos.count;
      const ox = (c % 50) * 3;
      const oy = Math.floor(c / 50) * 3;
      for (let i = 0; i < boxPos.count; i++) {
        positions[(vOff + i) * 3] = boxPos.getX(i) + ox;
        positions[(vOff + i) * 3 + 1] = boxPos.getY(i) + oy;
        positions[(vOff + i) * 3 + 2] = boxPos.getZ(i);
      }
      const iOff = c * boxIdx.count;
      for (let i = 0; i < boxIdx.count; i++) {
        indices[iOff + i] = boxIdx.getX(i) + vOff;
      }
    }
    const bigGeo = new THREE.BufferGeometry();
    bigGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    bigGeo.setIndex(new THREE.BufferAttribute(indices, 1));

    const viewer = new S3MViewer({ style: { edges: true } });
    const group = new THREE.Group();
    const mesh = new THREE.Mesh(bigGeo, new THREE.MeshStandardMaterial());
    group.add(mesh);
    (viewer as any)._registerTile({ group, tile: null }, { id: 'd', root: new THREE.Group() });

    expect((mesh.userData as any).edges).toBeTruthy();
    viewer.dispose();
  });
});

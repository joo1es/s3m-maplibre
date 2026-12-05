/**
 * P3-B 回归测试：瓦片调度 / URL / XML / 切片的低危边界加固（审计 335 行）。
 *
 * 覆盖：
 * 1. S3MTileset：root URL 全部无效时给出明确错误，而不是 fetch("undefined")
 * 2. dirOf：query / hash 里的 '/' 与 Windows 反斜杠不再把路径切错
 * 3. parseWaterEffect：XML 注释里的伪闭合标签不吞兄弟节点；'toString' 等原型链键
 *    不再命中 `in` 检查
 * 4. LoadSlicer：长时间空闲后不拿陈旧的切片起点白白让出
 * 5. TileVisibility：相机坐标混进 NaN 时按「极远」处理，不触发全量细化
 */
import { describe, expect, test } from 'bun:test';
import * as THREE from 'three';
import { S3MTileset } from '../../packages/s3m-three/src/tileset/S3MTileset.js';
import { dirOf } from '../../packages/s3m-three/src/tileset/url.js';
import { parseWaterEffect } from '../../packages/s3m-three/src/tileset/water.js';
import { LoadSlicer } from '../../packages/s3m-three/src/tileset/slicing.js';

describe('P3-B url 卫生', () => {
  test('dirOf：query 里的 / 不再被当目录分隔符', () => {
    expect(dirOf('http://h/a/b/T.s3m?next=/x/y')).toBe('http://h/a/b/');
    expect(dirOf('http://h/a/b/T.s3m#/route/to')).toBe('http://h/a/b/');
    // 没有 query 的普通路径行为不变
    expect(dirOf('http://h/a/b/T.s3m')).toBe('http://h/a/b/');
    expect(dirOf('T.s3m')).toBe('');
  });

  test('dirOf：Windows 反斜杠分隔符按目录处理', () => {
    expect(dirOf('C:\\data\\tile\\T.s3m')).toBe('C:/data/tile/');
  });
});

describe('P3-B water XML 卫生', () => {
  const water = (body: string): string =>
    `<Config><FileType>WaterEffect</FileType><WaterEffect>${body}</WaterEffect></Config>`;

  test('注释里的伪闭合标签不吞兄弟节点', () => {
    // 注释里放一份 fresnelPower=999 的伪配置，放在真实块**之后**：不剥离注释的话，
    // 块体正则会把注释里的标签也当真，后匹配到的 999 会覆盖真实值 1.25
    const xml = water(`
      <GpuConstantDefinition><Name>fresnelPower</Name><ConstType>1</ConstType><Float>1.25</Float></GpuConstantDefinition>
      <!-- 旧配置 <GpuConstantDefinition><Name>fresnelPower</Name><ConstType>1</ConstType><Float>999</Float></GpuConstantDefinition> -->
    `);
    const eff = parseWaterEffect(xml)!;
    expect((eff as unknown as Record<string, number>).fresnelPower).toBe(1.25);
  });

  test('原型链键不再命中 in 检查', () => {
    const xml = water(`
      <GpuConstantDefinition><Name>toString</Name><ConstType>1</ConstType><Float>9</Float></GpuConstantDefinition>
      <GpuConstantDefinition><Name>constructor</Name><ConstType>1</ConstType><Float>9</Float></GpuConstantDefinition>
      <GpuConstantDefinition><Name>fresnelPower</Name><ConstType>1</ConstType><Float>1.25</Float></GpuConstantDefinition>
    `);
    const eff = parseWaterEffect(xml)!;
    expect(typeof (eff as unknown as Record<string, unknown>).toString).not.toBe('number');
    expect(typeof (eff as unknown as Record<string, unknown>).constructor).not.toBe('number');
    expect((eff as unknown as Record<string, number>).fresnelPower).toBe(1.25);
  });

  test('自闭合标签不再吞兄弟节点', () => {
    const xml = water(`
      <GpuConstantDefinition><Name>WaterFlat</Name><ConstType>11</ConstType><Float>1</Float></GpuConstantDefinition>
      <GpuConstantDefinition><Name>fresnelPower</Name><ConstType>1</ConstType><Float>1.25</Float></GpuConstantDefinition>
    `);
    const eff = parseWaterEffect(xml)!;
    expect((eff as unknown as Record<string, number>).fresnelPower).toBe(1.25);
  });
});

describe('P3-B S3MTileset root URL', () => {
  test('root url 全部无效时给出明确错误，不 fetch "undefined"', async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ rootTiles: [{ url: null }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch;
    try {
      const ts = new S3MTileset({
        configUrl: 'http://example.com/a.scp',
        buildTile: async () => ({ group: new THREE.Group(), stats: {} }),
      } as never);
      let err: unknown;
      try {
        await ts.init();
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(Error);
      expect(String((err as Error).message)).toContain('root tile URL 全部无效');
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe('P3-B TileVisibility NaN 距离', () => {
  test('相机坐标混进 NaN 时按极远处理，不触发全量细化', () => {
    const ts = new S3MTileset({
      configUrl: 'https://example.com/ds/config',
    } as never) as unknown as {
      update: (cam: number[], fov: number, h: number) => unknown;
      nodes: Map<string, { sphere: { center: { x: number; y: number; z: number }; radius: number }; distance: number; needRefine: boolean; lastSeen?: number }>;
    };
    // 不走 _load，直接造节点（字段对齐 lod-visibility-perf 的 createMockNode）
    const node = {
      url: 'a',
      tile: { geoPackage: {} },
      group: new THREE.Group(),
      sphere: { center: { x: 0, y: 0, z: 0 }, radius: 100 },
      rangeValue: 100,
      rangeMode: 1,
      childUrls: [] as string[],
      childUrl: null,
      parentUrl: null,
      state: 'ready',
      needRefine: true,
      distance: 100,
      stats: { meshes: 1, vertices: 3, triangles: 1 },
      lastSeen: undefined,
    };
    // host 在构造时捕获了 nodes 的引用，必须 set 而不是替换 Map
    (ts as unknown as { nodes: Map<string, unknown> }).nodes.set('a', node);
    // 可见性递归从 rootUrls 集合出发，把节点登记成根
    (ts as unknown as { _rootUrlSet: Set<string> })._rootUrlSet.add('a');
    const update = (ts as unknown as { update: (c: number[], f: number, h: number) => void }).update.bind(ts);
    update([NaN, 0, 100], Math.PI / 4, 1080);
    // NaN 距离必须按「极远」而不是 1e-6（1e-6 会让所有瓦片瞬间全量细化）
    expect(node.distance).toBeGreaterThan(1e30);
    expect(node.needRefine).toBe(false);
  });
});

describe('P3-B MessageChannel port 卫生', () => {
  test('yieldToBrowser 让出后 port1 / port2 都关闭', async () => {
    const RealMessageChannel = globalThis.MessageChannel;
    let p1Closed = 0;
    let p2Closed = 0;
    class TrackedChannel {
      port1: MessagePort;
      port2: MessagePort;
      constructor() {
        const real = new RealMessageChannel();
        const wrap = (p: MessagePort, track: () => void): MessagePort =>
          new Proxy(p, {
            get(t, prop) {
              if (prop === 'close') return () => {
                track();
                (t as MessagePort).close();
              };
              const v = Reflect.get(t, prop);
              return typeof v === 'function' ? v.bind(t) : v;
            },
            set(t, prop, v) {
              return Reflect.set(t, prop, v, t);
            },
          });
        this.port1 = wrap(real.port1, () => p1Closed++);
        this.port2 = wrap(real.port2, () => p2Closed++);
      }
    }
    (globalThis as unknown as { MessageChannel: unknown }).MessageChannel = TrackedChannel;
    try {
      const { yieldToBrowser } = await import('../../packages/s3m-three/src/tileset/slicing.js');
      await yieldToBrowser();
      expect(p1Closed).toBe(1);
      expect(p2Closed).toBe(1);
    } finally {
      (globalThis as unknown as { MessageChannel: unknown }).MessageChannel = RealMessageChannel;
    }
  });
});

describe('P3-B LoadSlicer 空闲重置', () => {
  test('长时间空闲后 breathe 不拿陈旧起点白白让出', async () => {
    const slicer = new LoadSlicer(4);
    // 烧掉整个预算
    slicer.begin();
    await new Promise((r) => setTimeout(r, 8));
    await slicer.breathe();
    // 然后闲置远超预算的 10 倍 —— 再进来 breathe 应该当新切片，不让出
    await new Promise((r) => setTimeout(r, 60));
    const yieldsBefore = slicer.yields;
    await slicer.breathe();
    expect(slicer.yields).toBe(yieldsBefore);
  });
});

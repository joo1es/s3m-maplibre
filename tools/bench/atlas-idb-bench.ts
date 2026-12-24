/**
 * 基线 / 优化前后对比基准（三项优化专用）：
 *   1. composeLeafAtlas：DXT5 / DXT1 高清多精灵图集（2048×2048、1024×1024）耗时与输出显存体积
 *   2. idbCacheTrim：2,000 条缓存记录下未超限巡检 / 超限淘汰的耗时、IPC 步数与 tiles 锁竞争
 *   3. evaluateAtlasUpgrade：512→2048 / 256→1024 的 DXT5 与纯 RGBA 下采样校验耗时
 */
import { composeLeafAtlas, type LeafSprite, type S3MBlockAtlasImage } from '../../packages/s3m-three/src/core/S3MBlockParser.js';
import { evaluateAtlasUpgrade, type AtlasPixels } from '../../packages/s3m-three/src/core/AtlasUpgrade.js';
import { idbCachePut } from '../../packages/s3m-three/src/core/idbTileStore.js';

function benchSync(name: string, fn: () => void, rounds = 11, warmups = 2): number {
  for (let i = 0; i < warmups; i++) fn();
  const times: number[] = [];
  for (let i = 0; i < rounds; i++) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const med = times[rounds >> 1]!;
  console.log(`  ${name.padEnd(54)} ${med.toFixed(2).padStart(8)} ms`);
  return med;
}

async function benchAsync(name: string, fn: () => Promise<void>, rounds = 7, warmups = 1): Promise<number> {
  for (let i = 0; i < warmups; i++) await fn();
  const times: number[] = [];
  for (let i = 0; i < rounds; i++) {
    const t0 = performance.now();
    await fn();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const med = times[rounds >> 1]!;
  console.log(`  ${name.padEnd(54)} ${med.toFixed(2).padStart(8)} ms`);
  return med;
}

/* ------------------------------------------------------------------ 1. composeLeafAtlas */

function makeDxtSpriteData(w: number, h: number, kind: 'dxt1' | 'dxt5', seed: number): Uint8Array {
  const blockBytes = kind === 'dxt1' ? 8 : 16;
  const blocks = (w >> 2) * (h >> 2);
  const buf = new Uint8Array(blocks * blockBytes);
  for (let b = 0; b < blocks; b++) {
    const o = b * blockBytes;
    if (kind === 'dxt5') {
      buf[o] = 255;
      buf[o + 1] = 255;
      buf[o + 8] = (seed + b) & 0xff;
      buf[o + 9] = 0xf8;
      buf[o + 10] = 0x1f;
      buf[o + 11] = 0x00;
      buf[o + 12] = 0x00;
      buf[o + 13] = 0x55;
      buf[o + 14] = 0xaa;
      buf[o + 15] = 0xff;
    } else {
      buf[o] = (seed + b) & 0xff;
      buf[o + 1] = 0xf8;
      buf[o + 2] = 0x1f;
      buf[o + 3] = 0x00;
      buf[o + 4] = 0x00;
      buf[o + 5] = 0x55;
      buf[o + 6] = 0xaa;
      buf[o + 7] = 0xff;
    }
  }
  return buf;
}

function buildLeafFixture(atlasSize: number, spriteSize: number, kind: 'dxt1' | 'dxt5') {
  const grid = atlasSize / spriteSize;
  const compressType = kind === 'dxt1' ? 12 : 14;
  const pixelFormat = kind === 'dxt1' ? 17 : 21;
  const subTexInfos: Array<{ subName: string; offsetX: number; offsetY: number; width: number; height: number; bindings: never[] }> = [];
  const sprites = new Map<string, LeafSprite>();
  let idx = 0;
  for (let gy = 0; gy < grid; gy++) {
    for (let gx = 0; gx < grid; gx++) {
      const subName = `sp_${idx++}`;
      subTexInfos.push({
        subName,
        offsetX: gx * spriteSize,
        offsetY: gy * spriteSize,
        width: spriteSize,
        height: spriteSize,
        bindings: [],
      });
      const img: S3MBlockAtlasImage = {
        id: subName,
        width: spriteSize,
        height: spriteSize,
        compressType,
        pixelFormat,
        data: makeDxtSpriteData(spriteSize, spriteSize, kind, idx),
      };
      sprites.set(subName, { source: 'Tex_0_000', image: img });
    }
  }
  return { tex: { width: atlasSize, height: atlasSize, subTexInfos }, sprites };
}

console.log('\n=== 1. composeLeafAtlas（多精灵高清图集合成） ===');
for (const [label, atlasSize, spriteSize, kind] of [
  ['2048×2048 DXT5 (64 × 256² 精灵)', 2048, 256, 'dxt5'],
  ['2048×2048 DXT1 (64 × 256² 精灵)', 2048, 256, 'dxt1'],
  ['1024×1024 DXT5 (16 × 256² 精灵)', 1024, 256, 'dxt5'],
] as const) {
  const fx = buildLeafFixture(atlasSize, spriteSize, kind);
  let lastBytes = 0;
  let lastCompressed = false;
  benchSync(label, () => {
    const out = composeLeafAtlas(fx.tex, fx.sprites)!;
    lastBytes = out.data.byteLength;
    lastCompressed = Boolean((out as { compressed?: boolean }).compressed);
  }, 9, 2);
  console.log(
    `    → 输出缓冲: ${(lastBytes / (1024 * 1024)).toFixed(2)} MB | compressed=${lastCompressed}`
  );
}

/* ------------------------------------------------------------------ 2. evaluateAtlasUpgrade */

function makeRgbaPattern(w: number, h: number): AtlasPixels {
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      data[o] = (x * 7 + y * 3) & 0xff;
      data[o + 1] = (x * 5 + y * 11) & 0xff;
      data[o + 2] = ((x ^ y) * 3) & 0xff;
      data[o + 3] = 255;
    }
  }
  return { width: w, height: h, data, compressType: 0, pixelFormat: 28 };
}

function upscaleRgba(lo: AtlasPixels, scale: number): AtlasPixels {
  const w = lo.width * scale;
  const h = lo.height * scale;
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const sy = (y / scale) | 0;
    for (let x = 0; x < w; x++) {
      const sx = (x / scale) | 0;
      const so = (sy * lo.width + sx) * 4;
      const doff = (y * w + x) * 4;
      data[doff] = lo.data[so]!;
      data[doff + 1] = lo.data[so + 1]!;
      data[doff + 2] = lo.data[so + 2]!;
      data[doff + 3] = lo.data[so + 3]!;
    }
  }
  return { width: w, height: h, data, compressType: 0, pixelFormat: 28 };
}

console.log('\n=== 2. evaluateAtlasUpgrade（整图高清替换校验） ===');
{
  const lo512Rgba = makeRgbaPattern(512, 512);
  const hi2048Rgba = upscaleRgba(lo512Rgba, 4);
  let verdictErr = NaN;
  benchSync('RGBA 512×512 → 2048×2048（纯下采样+色差）', () => {
    verdictErr = evaluateAtlasUpgrade(lo512Rgba, hi2048Rgba).meanAbsError;
  }, 7, 1);
  console.log(`    → meanAbsError=${verdictErr.toFixed(2)}`);

  const lo256Rgba = makeRgbaPattern(256, 256);
  const hi1024Rgba = upscaleRgba(lo256Rgba, 4);
  benchSync('RGBA 256×256 → 1024×1024（纯下采样+色差）', () => {
    verdictErr = evaluateAtlasUpgrade(lo256Rgba, hi1024Rgba).meanAbsError;
  }, 9, 2);
  console.log(`    → meanAbsError=${verdictErr.toFixed(2)}`);

  const lo512Dxt: AtlasPixels = {
    width: 512,
    height: 512,
    compressType: 14,
    pixelFormat: 21,
    data: makeDxtSpriteData(512, 512, 'dxt5', 7),
  };
  const hi2048Dxt: AtlasPixels = {
    width: 2048,
    height: 2048,
    compressType: 14,
    pixelFormat: 21,
    data: makeDxtSpriteData(2048, 2048, 'dxt5', 7),
  };
  benchSync('DXT5 512×512 → 2048×2048（含 DXT 解码+翻行+下采样）', () => {
    evaluateAtlasUpgrade(lo512Dxt, hi2048Dxt);
  }, 5, 1);
}

/* ------------------------------------------------------------------ 3. idbCacheTrim */

function createBenchIDB(recordCount: number, recordSize: number) {
  const tiles = new Map<string, { key: string; bytes: ArrayBuffer }>();
  const meta = new Map<string, { key: string; size: number; tier: number; atime: number }>();
  for (let i = 0; i < recordCount; i++) {
    const key = `v1::tile_${i}`;
    tiles.set(key, { key, bytes: new ArrayBuffer(8) }); // 仅占位，不占 256MB 测试内存
    meta.set(key, { key, size: recordSize, tier: i < 10 ? 2 : 0, atime: 1000 + i });
  }

  const stats = {
    cursorSteps: 0,
    getAllCalls: 0,
    tilesRwLocks: 0,
    metaRoTx: 0,
    metaRwTx: 0,
  };

  const factory = {
    open(_name: string, _ver: number) {
      const req: any = { result: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      queueMicrotask(() => {
        const db = {
          objectStoreNames: { contains: () => true, length: 2 },
          close() {},
          transaction(storeNames: string | string[], mode: 'readonly' | 'readwrite' = 'readonly') {
            const names = Array.isArray(storeNames) ? storeNames : [storeNames];
            if (mode === 'readwrite' && names.includes('tiles')) stats.tilesRwLocks++;
            if (names.includes('meta')) {
              if (mode === 'readonly') stats.metaRoTx++;
              else stats.metaRwTx++;
            }
            const tx: any = {
              oncomplete: null,
              onerror: null,
              onabort: null,
              _pending: 0,
              _done: false,
              _check() {
                if (tx._pending === 0 && !tx._done) {
                  tx._done = true;
                  queueMicrotask(() => tx.oncomplete?.());
                }
              },
              objectStore(name: string) {
                const map = name === 'tiles' ? tiles : meta;
                const wrap = (fn: () => any) => {
                  const r: any = { result: undefined, onsuccess: null, onerror: null };
                  tx._pending++;
                  queueMicrotask(() => {
                    tx._pending--;
                    r.result = fn();
                    r.onsuccess?.();
                    tx._check();
                  });
                  return r;
                };
                return {
                  put: (v: any) => wrap(() => { map.set(v.key, v); return v.key; }),
                  delete: (k: string) => wrap(() => { map.delete(k); }),
                  index(_idx: string) {
                    const sorted = () =>
                      Array.from(meta.values()).sort((a, b) => (a.tier !== b.tier ? a.tier - b.tier : a.atime - b.atime));
                    return {
                      getAll() {
                        stats.getAllCalls++;
                        return wrap(sorted);
                      },
                      openCursor() {
                        const arr = sorted();
                        const r: any = { result: null, onsuccess: null, onerror: null };
                        let i = 0;
                        const step = () => {
                          tx._pending++;
                          queueMicrotask(() => {
                            tx._pending--;
                            if (i < arr.length) {
                              stats.cursorSteps++;
                              const val = arr[i++];
                              r.result = { value: val, key: val.key, primaryKey: val.key, continue: step };
                            } else {
                              r.result = null;
                            }
                            r.onsuccess?.();
                            if (r.result === null) tx._check();
                          });
                        };
                        step();
                        return r;
                      },
                    };
                  },
                };
              },
            };
            return tx;
          },
        };
        req.result = db;
        req.onsuccess?.();
      });
      return req;
    },
  };

  return { factory, stats, meta, tiles };
}

console.log('\n=== 3. idbCacheTrim（2,000 条记录第 16 次写入巡检） ===');
{
  const prevIdb = (globalThis as any).indexedDB;
  try {
    // 场景 A：未超限（2,000 × 100KB = 200MB < 256MB）
    let mockA = createBenchIDB(2000, 100 * 1024);
    (globalThis as any).indexedDB = mockA.factory;
    const dbA = `bench-idb-under-${Date.now()}`;
    const smallBuf = new ArrayBuffer(1024);
    // 先写 15 次，让下一次成为第 16 次（触发 trim）
    for (let i = 0; i < 15; i++) await idbCachePut(dbA, `v1::warm_${i}`, smallBuf, 256 * 1024 * 1024, 0);
    mockA.stats.cursorSteps = 0;
    mockA.stats.getAllCalls = 0;
    mockA.stats.tilesRwLocks = 0;
    mockA.stats.metaRoTx = 0;
    mockA.stats.metaRwTx = 0;

    await benchAsync('2,000 条记录 · 未超限巡检（含 16 次触发）', async () => {
      for (let i = 0; i < 16; i++) {
        await idbCachePut(dbA, `v1::probe_${i}`, smallBuf, 256 * 1024 * 1024, 0);
      }
    }, 5, 1);
    console.log(
      `    → 累计 cursorSteps=${mockA.stats.cursorSteps}, getAllCalls=${mockA.stats.getAllCalls}, ` +
        `tilesRwLocks=${mockA.stats.tilesRwLocks}, metaRoTx=${mockA.stats.metaRoTx}, metaRwTx=${mockA.stats.metaRwTx}`
    );
  } finally {
    if (prevIdb === undefined) delete (globalThis as any).indexedDB;
    else (globalThis as any).indexedDB = prevIdb;
  }
}

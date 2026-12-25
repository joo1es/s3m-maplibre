/**
 * 端到端链路验证（静态服务 + 仓库内置 demo/data 真实瓦片 + docs 产物可访问性）。
 *
 * 与 tileset-url.test.ts 相同，依赖本地静态服务并通过 S3M_E2E_BASE 开启：
 *
 *   bun run serve
 *   S3M_E2E_BASE=http://127.0.0.1:8123/s3m-maplibre/demo/index.html bun test ./tests/e2e
 */
import { describe, expect, test } from 'bun:test';
import { inflateSync } from 'node:zlib';
import { parseS3MB } from '../../packages/s3m-three/src/core/S3MBParser';
import { assembleTileGeometry, type PlainAttribute } from '../../packages/s3m-three/src/core/TileGeometry';
import { parseConfigText } from '../../packages/s3m-three/src/tileset/config';

const BASE = process.env.S3M_E2E_BASE;

if (!BASE) {
  test.skip('跳过端到端链路校验：未设置 S3M_E2E_BASE', () => {});
} else {
  describe(`端到端产物与本地真实瓦片链路（${BASE}）`, () => {
    test('demo 入口页与 docs 核心页面、search-index.json 均返回 200', async () => {
      const checks = [
        new URL('./index.html', BASE),
        new URL('../docs/index.html', BASE),
        new URL('../docs/api-maplibre.html', BASE),
        new URL('../docs/three.html', BASE),
        new URL('../docs/search-index.json', BASE),
      ];
      for (const u of checks) {
        const res = await fetch(u);
        expect(res.status).toBe(200);
        const text = await res.text();
        expect(text.length).toBeGreaterThan(100);
      }
    });

    test('本地内置 CBD 样例：fetch .scp → 首块 .s3mb → parseS3MB → compressAttributes 显存显著缩减', async () => {
      const scpUrl = new URL('./data/CBD/cbd.scp', BASE);
      const scpRes = await fetch(scpUrl);
      expect(scpRes.status).toBe(200);
      const cfg = parseConfigText(await scpRes.text()) as {
        rootTiles?: Array<{ url: string }>;
        tiles?: Array<{ url: string }>;
      };
      const roots = cfg.rootTiles ?? cfg.tiles ?? [];
      expect(roots.length).toBeGreaterThan(0);

      const tileUrl = new URL(roots[0]!.url, scpUrl);
      const tileRes = await fetch(tileUrl);
      expect(tileRes.status).toBe(200);
      const buf = await tileRes.arrayBuffer();

      const tile = await parseS3MB(buf, { inflate: inflateSync });
      expect(tile.version).toBeGreaterThan(0);
      expect(Object.keys(tile.geoPackage).length).toBeGreaterThan(0);
      expect(tile.bytesRead).toBe(tile.bytesTotal);

      const base = assembleTileGeometry(tile, { compressAttributes: false });
      const comp = assembleTileGeometry(tile, { compressAttributes: true });
      expect(comp.primitives.length).toBe(base.primitives.length);
      expect(comp.primitives.length).toBeGreaterThan(0);

      const sumAttrBytes = (prims: typeof base.primitives) =>
        prims.reduce(
          (acc, p) =>
            acc +
            Object.values(p.attributes as unknown as Record<string, PlainAttribute | undefined>).reduce(
              (s, a) => s + (a?.array.byteLength ?? 0),
              0
            ),
          0
        );
      expect(sumAttrBytes(comp.primitives)).toBeLessThan(sumAttrBytes(base.primitives) * 0.75);
    });
  });
}

/**
 * 瓦片优先级队列与在途请求取消（AbortController）单测：
 * 1. 按屏幕空间误差（SSE）优先级出队：近处大误差瓦片插队优先下载，不按入队先后傻排 FIFO
 * 2. 出队前惰性剔除过时项：镜头移开导致父节点 needRefine 变 false 的排队子瓦直接丢弃，零无效请求
 * 3. dispose() 与远端回收触发 AbortSignal：立即中止在途 HTTP 下载且不误记 failed / onError
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as THREE from 'three';
import { S3MTileset } from '../../packages/s3m-three/src/tileset/S3MTileset';
import type { TileNode } from '../../packages/s3m-three/src/tileset/types';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function makeNode(
  url: string,
  center: [number, number, number],
  radius: number,
  rangeValue: number,
  childUrls: string[]
): TileNode {
  return {
    url,
    tile: {} as any,
    group: new THREE.Group(),
    sphere: { center: { x: center[0], y: center[1], z: center[2] }, radius },
    rangeValue,
    rangeMode: 1, // Pixel_Size_OnScreen
    childUrl: childUrls[0] ?? null,
    childUrls,
    declaredChildUrls: [...childUrls],
    state: 'ready',
  };
}

describe('1. 瓦片加载队列 SSE 优先级调度与过时剔除', () => {
  test('近处高屏幕误差子瓦优先于远处低误差子瓦出队下载', async () => {
    const requested: string[] = [];
    const gates: Array<() => void> = [];

    globalThis.fetch = ((input: RequestInfo | URL) => {
      const u = String(input);
      requested.push(u);
      return new Promise<Response>((resolve) => {
        gates.push(() => resolve(new Response('not found', { status: 404 })));
      });
    }) as typeof fetch;

    const ts = new S3MTileset({
      configUrl: 'https://example.com/ds/cfg.scp',
      maxConcurrent: 1,
      lodRangeScale: 1,
      onError: () => {},
    });

    // 先挂入远节点（dist=400，但仍满足细化），再挂入近节点（dist=40，误差大 10 倍）
    const blocker = makeNode('https://example.com/ds/root0.s3mb', [0, 300, 0], 100, 50, [
      'https://example.com/ds/c_blocker.s3mb',
    ]);
    const farParent = makeNode('https://example.com/ds/far.s3mb', [0, 400, 0], 100, 50, [
      'https://example.com/ds/c_far.s3mb',
    ]);
    const nearParent = makeNode('https://example.com/ds/near.s3mb', [0, 40, 0], 100, 50, [
      'https://example.com/ds/c_near.s3mb',
    ]);
    ts.rootUrls.push(blocker.url, farParent.url, nearParent.url);
    ts.nodes.set(blocker.url, blocker);
    ts.nodes.set(farParent.url, farParent);
    ts.nodes.set(nearParent.url, nearParent);

    // 第一次 update：maxConcurrent=1，c_blocker 立即占住唯一并发槽，c_far 与 c_near 先后入队等待
    ts.update([0, 0, 0], Math.PI / 4, 800);
    await Promise.resolve();
    expect(requested).toEqual(['https://example.com/ds/c_blocker.s3mb']);

    // 放行第一个请求后，下一个出队的必须是误差更大的 c_near（而不是先入队的 c_far）
    gates.shift()!();
    await new Promise((r) => setTimeout(r, 10));
    expect(requested[1]).toBe('https://example.com/ds/c_near.s3mb');

    ts.dispose();
  });

  test('镜头拉远后父节点不再 needRefine 时，队列里的过时子瓦在出队时直接丢弃（不发 HTTP 请求）', async () => {
    const requested: string[] = [];
    const gates: Array<() => void> = [];

    globalThis.fetch = ((input: RequestInfo | URL) => {
      const u = String(input);
      requested.push(u);
      return new Promise<Response>((resolve) => {
        gates.push(() => resolve(new Response('not found', { status: 404 })));
      });
    }) as typeof fetch;

    const ts = new S3MTileset({
      configUrl: 'https://example.com/ds/cfg.scp',
      maxConcurrent: 1,
      lodRangeScale: 1,
      onError: () => {},
    });

    const p1 = makeNode('https://example.com/ds/p1.s3mb', [0, 50, 0], 50, 100, [
      'https://example.com/ds/c1.s3mb',
    ]);
    const p2 = makeNode('https://example.com/ds/p2.s3mb', [0, 60, 0], 50, 100, [
      'https://example.com/ds/c2.s3mb',
    ]);
    ts.rootUrls.push(p1.url, p2.url);
    ts.nodes.set(p1.url, p1);
    ts.nodes.set(p2.url, p2);

    // 近距：c1 立即发请求，c2 进等待队列
    ts.update([0, 0, 0], Math.PI / 4, 800);
    await Promise.resolve();
    expect(requested).toEqual(['https://example.com/ds/c1.s3mb']);

    // 镜头瞬间拉远到 10km 外：p2.needRefine 变为 false
    ts.update([0, 10_000, 0], Math.PI / 4, 800);
    expect(p2.needRefine).toBe(false);

    // c1 结束后 _pump 续拉时，应发现 c2 已过时并直接丢弃，不再请求 c2
    gates.shift()!();
    await new Promise((r) => setTimeout(r, 10));
    expect(requested).toEqual(['https://example.com/ds/c1.s3mb']);
    expect(ts.pendingWork).toBe(0);

    ts.dispose();
  });
});

describe('2. AbortController 取消在途瓦片请求', () => {
  test('tileset.dispose() 立即触发在途 fetch 的 AbortSignal.aborted', async () => {
    const signals: AbortSignal[] = [];

    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('The operation was aborted.');
          err.name = 'AbortError';
          reject(err);
        });
      });
    }) as typeof fetch;

    let errors = 0;
    const ts = new S3MTileset({
      configUrl: 'https://example.com/ds/cfg.scp',
      maxConcurrent: 2,
      onError: () => {
        errors++;
      },
    });
    const p1 = makeNode('https://example.com/ds/p1.s3mb', [0, 50, 0], 50, 100, [
      'https://example.com/ds/c1.s3mb',
    ]);
    ts.rootUrls.push(p1.url);
    ts.nodes.set(p1.url, p1);

    ts.update([0, 0, 0], Math.PI / 4, 800);
    await Promise.resolve();
    expect(signals.length).toBe(1);
    expect(signals[0]!.aborted).toBe(false);

    ts.dispose();
    expect(signals[0]!.aborted).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(errors).toBe(0);
    expect(ts.failed.size).toBe(0);
  });
});

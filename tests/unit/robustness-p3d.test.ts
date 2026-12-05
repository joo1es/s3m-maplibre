/**
 * P3-D 回归测试：Viewer / MapLibre 杂项的低危边界加固（审计 337 行）。
 */
import { describe, expect, test } from 'bun:test';
import * as THREE from 'three';
import { clampOpacity } from '../../packages/s3m-three/src/render/viewer/materialHelpers.js';
import { mergeVerticesByPosition } from '../../packages/s3m-three/src/render/MergeVertices.js';
import { DatasetManager } from '../../packages/s3m-three/src/render/DatasetManager.js';
import { splatDepthOrder } from '../../packages/s3m-three/src/core/SplatSort.js';
import { canvasPointFromClient } from '../../packages/s3m-maplibre/src/pickPoint.js';
import { decodeScale, decodeRotation } from '../../packages/s3m-three/src/core/GaussianSplat.js';

describe('P3-D materialHelpers / MergeVertices / LightRig 数值卫生', () => {
  test('clampOpacity：NaN 回落 1，不再穿透写进材质', () => {
    expect(clampOpacity(NaN)).toBe(1);
    expect(clampOpacity(Infinity)).toBe(1);
    expect(clampOpacity(-Infinity)).toBe(1);
    expect(clampOpacity(0)).toBe(0);
    expect(clampOpacity(0.5)).toBe(0.5);
    expect(clampOpacity(2)).toBe(1);
  });

  test('mergeVerticesByPosition：NaN 容差不把所有顶点塌成一个点', () => {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute(
      'position',
      new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 2, 0, 0], 3)
    );
    const out = mergeVerticesByPosition(geo, NaN);
    const pos = out.getAttribute('position') as THREE.BufferAttribute;
    // NaN 容差应回落到极小网格：3 个不同位置保留 3 个顶点
    expect(pos.count).toBe(3);
  });
});

describe('P3-D DatasetManager registerDataset 占坑', () => {
  test('registerDataset 占坑后同 ID addDataset 仍能真正加载', async () => {
    const dm = new DatasetManager();
    // 先占坑（tileset = null 的空壳）
    const hole = dm.registerDataset({ id: 'ds1', configUrl: 'http://x/config' } as never);
    expect(hole.tileset).toBeNull();
    // 同 ID addDataset：空壳必须先让位（同步段删除），不能直接返回导致永不加载
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response('x', { status: 500 })) as unknown as typeof fetch;
    try {
      const p = dm.addDataset(
        { id: 'ds1', configUrl: 'http://x/config' } as never,
        new THREE.Scene(),
        null,
        {},
        1,
        undefined,
        16,
        4,
        {} as never
      );
      // 同步段：占坑的空壳已被摘掉（新条目同步建好并登记，但绝不是 hole）
      expect(dm.datasets.get('ds1')).not.toBe(hole);
      await p.catch(() => {});
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe('P3-D SplatSort 输入卫生', () => {
  test('count 与 positions 长度不一致时安全', () => {
    const positions = new Float32Array([0, 0, 0, 1, 1, 1]);
    const view = new THREE.Matrix4();
    const idx = splatDepthOrder(positions, 5, view); // 超长 → 钳到 2
    expect(idx.length).toBe(2);
    expect(splatDepthOrder(positions, 0, view).length).toBe(0);
  });
});

describe('P3-D pickPoint DOM 卫生', () => {
  test('非有限坐标不触发 DOM 探测', () => {
    if (typeof document === 'undefined') return; // 无 DOM 环境（bun 默认）跳过
    const canvas = document.createElement('canvas');
    canvas.width = 100;
    canvas.height = 100;
    document.body.appendChild(canvas);
    const p = canvasPointFromClient(canvas, NaN, NaN);
    // 结果本身不合法，但调用不能抛错也不能走探针路径（这里只验证不抛）
    expect(Number.isFinite(p.x)).toBe(false);
    canvas.remove();
  });
});

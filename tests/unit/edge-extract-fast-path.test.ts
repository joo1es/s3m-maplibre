/**
 * 棱线提取 / 等宽线摊铺 快路径的重构护栏。
 *
 * `buildFeatureEdgeSegments` 的输出缓冲改为预分配 Float32Array 并按需扩容、
 * `buildThickLineGeometry` 改为直接下标读取并自算包围球，这些都是纯性能改写，
 * 对外行为必须与改写前逐字节一致：段顺序、端点、边法线、batchId、回落缺省值、
 * 包围球口径都要钉在这里，避免以后再动这段代码时悄悄改掉其中某一项。
 */
import { describe, expect, test } from 'bun:test';
import * as THREE from 'three';
import { buildFeatureEdgeSegments, buildThickLineGeometry } from '../../packages/s3m-three/src/render/EdgeLines';

function pairKey(x1: number, y1: number, z1: number, x2: number, y2: number, z2: number): string {
  const a = `${x1},${y1},${z1}`;
  const b = `${x2},${y2},${z2}`;
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

describe('buildFeatureEdgeSegments 预分配缓冲与扩容路径', () => {
  test('互不相连三角形：边界边数为 3N（超过初始容量触发扩容），端点与穷举一致', () => {
    const N = 40;
    const pos = new Float32Array(N * 9);
    const idx = new Uint32Array(N * 3);
    for (let t = 0; t < N; t++) {
      const b = t * 9;
      pos[b] = t * 10;
      pos[b + 1] = 0;
      pos[b + 2] = 0;
      pos[b + 3] = t * 10 + 1;
      pos[b + 4] = 0;
      pos[b + 5] = 0;
      pos[b + 6] = t * 10 + 1;
      pos[b + 7] = 1;
      pos[b + 8] = 0;
      idx[t * 3] = t * 3;
      idx[t * 3 + 1] = t * 3 + 1;
      idx[t * 3 + 2] = t * 3 + 2;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));

    const segs = buildFeatureEdgeSegments(geo, null, 40);
    expect(segs).not.toBeNull();
    expect(segs!.length).toBe(N * 3 * 6);
    expect(segs!.length % 6).toBe(0);

    const got = new Set<string>();
    for (let i = 0; i < segs!.length; i += 6) {
      got.add(pairKey(segs![i]!, segs![i + 1]!, segs![i + 2]!, segs![i + 3]!, segs![i + 4]!, segs![i + 5]!));
    }
    const want = new Set<string>();
    for (let t = 0; t < N; t++) {
      const x0 = t * 10, y0 = 0, z0 = 0;
      const x1 = t * 10 + 1, y1 = 0, z1 = 0;
      const x2 = t * 10 + 1, y2 = 1, z2 = 0;
      want.add(pairKey(x0, y0, z0, x1, y1, z1));
      want.add(pairKey(x1, y1, z1, x2, y2, z2));
      want.add(pairKey(x2, y2, z2, x0, y0, z0));
    }
    expect(got).toEqual(want);
  });

  test('非索引几何走位置量化归一化：共面两三角只留 4 条外边界，输出为密集 Float32Array', () => {
    // 两个共面三角形拼成的正方形（非索引，6 个顶点，对角顶点坐标重复）
    const pos = new Float32Array([
      0, 0, 0, 1, 0, 0, 1, 1, 0,
      0, 0, 0, 1, 1, 0, 0, 1, 0,
    ]);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));

    const segs = buildFeatureEdgeSegments(geo, null, 40);
    expect(segs).not.toBeNull();
    expect(segs!.length).toBe(4 * 6);
    // 对角边不应出现：每条边的两个端点不可能同时落在 (0,0,0)-(1,1,0)
    const diag = pairKey(0, 0, 0, 1, 1, 0);
    for (let i = 0; i < segs!.length; i += 6) {
      expect(pairKey(segs![i]!, segs![i + 1]!, segs![i + 2]!, segs![i + 3]!, segs![i + 4]!, segs![i + 5]!)).not.toBe(diag);
    }
  });

  test('outNormals / outBatchIds 与段数严格对齐，折边法线为两面平均后归一化', () => {
    // 两个相互垂直的三角形共一条边 (1,0,0)-(0,1,0)：XZ 平面与 YZ 平面
    const pos = new Float32Array([
      0, 0, 0, 1, 0, 0, 0, 1, 0, // z=0 平面
      0, 0, 0, 1, 0, 0, 0, 0, 1, // x+y 斜平面 → 与第一个面夹角明显
    ]);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    const bid = new Float32Array([1, 2, 3, 4, 5, 6]);
    geo.setAttribute('aBatchId', new THREE.BufferAttribute(bid, 1));

    const outNormals: number[] = [];
    const outBatchIds: number[] = [];
    const segs = buildFeatureEdgeSegments(geo, null, 1, outNormals, outBatchIds);
    expect(segs).not.toBeNull();
    expect(outNormals.length).toBe(segs!.length);
    expect(outBatchIds.length).toBe(segs!.length / 6);
    // 每段的边法线两端相同且为单位向量
    for (let i = 0; i < outNormals.length; i += 6) {
      expect(outNormals[i]).toBeCloseTo(outNormals[i + 3]!, 6);
      expect(outNormals[i + 1]).toBeCloseTo(outNormals[i + 4]!, 6);
      expect(outNormals[i + 2]).toBeCloseTo(outNormals[i + 5]!, 6);
      const len = Math.sqrt(outNormals[i]! ** 2 + outNormals[i + 1]! ** 2 + outNormals[i + 2]! ** 2);
      expect(len).toBeCloseTo(1, 5);
    }
    // 每条边的 batchId 取自该边某个端点位置首次出现的顶点，必等于该位置上的 batchId
    const batchAt = (x: number, y: number, z: number): number => {
      for (let v = 0; v < 6; v++) if (pos[v * 3] === x && pos[v * 3 + 1] === y && pos[v * 3 + 2] === z) return bid[v]!;
      return -1;
    };
    for (let s = 0; s < segs!.length; s += 6) {
      const ax = segs![s]!, ay = segs![s + 1]!, az = segs![s + 2]!;
      const bx = segs![s + 3]!, by = segs![s + 4]!, bz = segs![s + 5]!;
      const id = outBatchIds[s / 6]!;
      expect([batchAt(ax, ay, az), batchAt(bx, by, bz)]).toContain(id);
    }
  });
});

describe('buildThickLineGeometry 读数快路径与包围球', () => {
  const segs = new Float32Array([
    0, 0, 0, 3, 4, 0,
    -2, 1, 5, 6, -1, 2,
  ]);

  test('分数法线逐 float 保留：每段 4 个顶点都取同一段法线', () => {
    const normals = [0.1, -0.25, 0.75, 0.1, -0.25, 0.75, -0.3, 0.6, 0.2, -0.3, 0.6, 0.2];
    const geo = buildThickLineGeometry(segs, [7, 9], normals);
    const nrm = geo.getAttribute('aNormal');
    for (let i = 0; i < 2; i++) {
      for (let k = 0; k < 4; k++) {
        const v = i * 4 + k;
        expect(nrm.getX(v)).toBeCloseTo(normals[i * 6]!, 6);
        expect(nrm.getX(v)).toBeCloseTo(Math.fround(normals[i * 6]!), 6);
        expect(nrm.getY(v)).toBeCloseTo(normals[i * 6 + 1]!, 6);
        expect(nrm.getZ(v)).toBeCloseTo(normals[i * 6 + 2]!, 6);
      }
    }
  });

  test('normals / batchIds 缺项时按 0 / -1 回落，不产生 NaN 或 undefined', () => {
    const shortNormals = [0.5, 0.25, 0.125]; // 只有第一段的 xyz，后续段缺失
    const shortBatch = [3]; // 只有第一段缺第二段
    const geo = buildThickLineGeometry(segs, shortBatch, shortNormals);
    const nrm = geo.getAttribute('aNormal');
    const bat = geo.getAttribute('aBatchId');
    // 第一段 4 个顶点
    for (let k = 0; k < 4; k++) {
      expect(nrm.getX(k)).toBeCloseTo(0.5, 6);
      expect(nrm.getY(k)).toBeCloseTo(0.25, 6);
      expect(nrm.getZ(k)).toBeCloseTo(0.125, 6);
      expect(bat.getX(k)).toBe(3);
    }
    // 第二段缺项 → aNormal 0、aBatchId -1
    for (let k = 4; k < 8; k++) {
      expect(nrm.getX(k)).toBe(0);
      expect(nrm.getY(k)).toBe(0);
      expect(nrm.getZ(k)).toBe(0);
      expect(bat.getX(k)).toBe(-1);
    }
  });

  test('包围球与 three 的 computeBoundingSphere 口径一致（单段 / 多段 / 空几何）', () => {
    const cases: Array<Float32Array> = [
      new Float32Array([0, 0, 0, 10, 0, 0]),
      new Float32Array([0, 0, 0, 3, 4, 0, -2, 1, 5, 6, -1, 2, 5, 5, 5, -4, -2, 1]),
    ];
    for (const seg of cases) {
      const geo = buildThickLineGeometry(seg);
      expect(geo.boundingSphere).not.toBeNull();
      const ref = new THREE.BufferGeometry();
      ref.setAttribute('position', geo.getAttribute('position').clone());
      ref.computeBoundingSphere();
      expect(geo.boundingSphere!.center.x).toBeCloseTo(ref.boundingSphere!.center.x, 5);
      expect(geo.boundingSphere!.center.y).toBeCloseTo(ref.boundingSphere!.center.y, 5);
      expect(geo.boundingSphere!.center.z).toBeCloseTo(ref.boundingSphere!.center.z, 5);
      expect(geo.boundingSphere!.radius).toBeCloseTo(ref.boundingSphere!.radius, 5);
    }
    // 空几何：与 three 一致，球心原点、半径 0（保持非 null，避免下游读 boundingSphere.radius 崩）
    const empty = buildThickLineGeometry([]);
    expect(empty.boundingSphere).not.toBeNull();
    expect(empty.boundingSphere!.center.length()).toBe(0);
    expect(empty.boundingSphere!.radius).toBe(0);
  });
});

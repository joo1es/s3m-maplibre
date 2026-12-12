/**
 * 3DGS 右键旋转卡顿修复单测（先写失败测试 → 确认失败 → 再写实现）：
 * 1. GPU 静态数据纹理间接寻址（uSplatTex + 单通道 DynamicDrawUsage iOrder）：
 *    旋转重排只更新 4B/splat 的 iOrder 下标缓冲，不再在主线程随机搬运/重传 56B/splat 的四条属性流
 * 2. Worker 池离线并行基数排序 + 在途合并（coalescing）：
 *    首次显露即时排好首帧，后续右键连续旋转走后台 Worker 异步重排，主线程零阻塞，排完自动 triggerRepaint
 * 3. 瓦片淘汰 / 数据集卸载时同步释放 uSplatTex 显存与 Worker 端缓存的中心坐标
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import * as THREE from 'three';
import { parseS3MB } from '../../packages/s3m-three/src/core/S3MBParser';
import { splatDepthOrderAxis } from '../../packages/s3m-three/src/core/SplatSort';
import { buildTileObjects } from '../../packages/s3m-three/src/render/GeometryBuilder';
import { sortSplatMesh } from '../../packages/s3m-three/src/render/SplatSorter';
import { SplatLayer } from '../../packages/s3m-three/src/render/viewer/SplatLayer';
import { S3MWorkerClient } from '../../packages/s3m-three/src/worker/S3MWorkerClient';

const FIX = join(import.meta.dir, '../fixtures');

function makeHostMvpCamera(eye: [number, number, number], target: [number, number, number]): THREE.Camera {
  const persp = new THREE.PerspectiveCamera(45, 1, 1, 5000);
  persp.up.set(0, 0, 1);
  persp.position.set(eye[0], eye[1], eye[2]);
  persp.lookAt(target[0], target[1], target[2]);
  persp.updateMatrixWorld(true);
  persp.updateProjectionMatrix();

  const hostCam = new THREE.Camera();
  hostCam.projectionMatrix.multiplyMatrices(persp.projectionMatrix, persp.matrixWorldInverse);
  hostCam.position.set(eye[0], eye[1], eye[2]);
  hostCam.matrixWorld.identity();
  hostCam.matrixWorldInverse.identity();
  return hostCam;
}

describe('1. 3DGS uSplatTex 静态纹理 + iOrder 单属性动态重排（消除 56B/点搬运与上传）', () => {
  test('buildTileObjects 为 3DGS 网格生成 uSplatTex 与 DynamicDrawUsage iOrder，重排不触碰 iCenter/iScale/iQuat/iColor', async () => {
    const raw = readFileSync(join(FIX, 'gaussian-splatting/Tile_0020_262145_524289_0003.s3mb'));
    const tile = await parseS3MB(
      raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer,
      { inflate: (x) => inflateSync(x) }
    );
    const res = await buildTileObjects(tile);

    const splats: THREE.Mesh[] = [];
    res.group.traverse((o) => {
      if ((o as THREE.Mesh).userData?.isGaussianSplat) splats.push(o as THREE.Mesh);
    });
    expect(splats.length).toBeGreaterThan(0);

    const mesh = splats[0]!;
    const geo = mesh.geometry as THREE.InstancedBufferGeometry;
    const iOrder = geo.getAttribute('iOrder') as THREE.InstancedBufferAttribute;
    expect(iOrder).toBeTruthy();
    expect(iOrder.itemSize).toBe(1);
    expect(iOrder.usage).toBe(THREE.DynamicDrawUsage);

    const mat = mesh.material as THREE.ShaderMaterial;
    expect(mat.defines?.USE_SPLAT_TEX).toBeDefined();
    expect(mesh.userData.splatTexture).toBeInstanceOf(THREE.DataTexture);

    const vCenter = geo.getAttribute('iCenter').version;
    const vScale = geo.getAttribute('iScale').version;
    const vQuat = geo.getAttribute('iQuat').version;
    const vColor = geo.getAttribute('iColor').version;
    const vOrder = iOrder.version;

    // 换一个反向视角触发重排：只有 iOrder 更新，四条静态流 version 完全不动
    const view = new THREE.Matrix4().makeRotationY(Math.PI * 0.73);
    const changed = sortSplatMesh(mesh, view);
    expect(changed).toBe(true);
    expect(iOrder.version).toBeGreaterThan(vOrder);
    expect(geo.getAttribute('iCenter').version).toBe(vCenter);
    expect(geo.getAttribute('iScale').version).toBe(vScale);
    expect(geo.getAttribute('iQuat').version).toBe(vQuat);
    expect(geo.getAttribute('iColor').version).toBe(vColor);
  });
});

describe('2. Worker 离线基数排序与 SplatLayer 右键旋转非阻塞调度', () => {
  test('S3MWorkerClient.sortSplats 首轮缓存中心坐标，后续仅传视线轴即可零拷贝返回 Float32 排序下标', async () => {
    const client = S3MWorkerClient.create();
    expect(client).not.toBeNull();
    try {
      const count = 5000;
      const centers = new Float32Array(count * 3);
      for (let i = 0; i < count; i++) {
        centers[i * 3] = Math.sin(i * 1.7) * 50;
        centers[i * 3 + 1] = Math.cos(i * 2.3) * 50;
        centers[i * 3 + 2] = ((i % 97) - 48) * 0.5;
      }

      // 首次：携带 positions 注册并排序
      const order1 = await client!.sortSplats(101, centers, count, 0.6, -0.8, 0.0);
      const expected1 = splatDepthOrderAxis(centers, count, 0.6, -0.8, 0.0, 0);
      expect(order1).toBeInstanceOf(Float32Array);
      expect(order1.length).toBe(count);
      expect(order1[0]).toBe(expected1[0]);
      expect(order1[count - 1]).toBe(expected1[count - 1]);

      // 第二次旋转：不传 positions（仅 64B 消息），直接命中 Worker 内缓存完成反向排序
      const order2 = await client!.sortSplats(101, undefined, count, -0.6, 0.8, 0.0);
      const expected2 = splatDepthOrderAxis(centers, count, -0.6, 0.8, 0.0, 0);
      expect(order2[0]).toBe(expected2[0]);
      expect(order2[count - 1]).toBe(expected2[count - 1]);

      await client!.unregisterSplats(101);
    } finally {
      client!.dispose();
    }
  });

  test('SplatLayer 带重绘回调时：首帧同步排好，右键旋转走后台异步重排不卡当前帧，完成后更新 iOrder 并触发重绘', async () => {
    let repaints = 0;
    const splatLayer = new SplatLayer(() => {
      repaints++;
    });

    const count = 1024;
    const geo = new THREE.InstancedBufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, -1, 1, 0]), 3));
    geo.instanceCount = count;
    const centers = new Float32Array(count * 3);
    const iOrderArr = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      centers[i * 3] = i - count / 2; // 沿 X 轴单调递增
      iOrderArr[i] = i;
    }
    geo.setAttribute('iCenter', new THREE.InstancedBufferAttribute(centers, 3));
    const iOrder = new THREE.InstancedBufferAttribute(iOrderArr, 1).setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('iOrder', iOrder);
    const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial());
    mesh.userData.isGaussianSplat = true;
    mesh.updateMatrixWorld(true);

    // 1. 首帧从西侧 (-X) 看向原点：最远是 +X (count-1)，首帧同步排好避免闪烁
    const camWest = makeHostMvpCamera([-200, 0, 0], [0, 0, 0]);
    splatLayer.sort(camWest, [[mesh]]);
    expect(iOrder.getX(0)).toBe(count - 1);
    expect(iOrder.getX(count - 1)).toBe(0);

    // 2. 右键旋转 180° 到东侧 (+X)：当前同步帧立即返回（仍保留旧 iOrder，不阻塞渲染帧），后台排完后回写并触发重绘
    const camEast = makeHostMvpCamera([200, 0, 0], [0, 0, 0]);
    splatLayer.sort(camEast, [[mesh]]);
    // 同步调用点立即返回，尚未阻塞主线程改写 iOrder
    expect(iOrder.getX(0)).toBe(count - 1);

    // 等待后台 Worker 完成回调
    for (let t = 0; t < 50 && repaints === 0; t++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(repaints).toBeGreaterThan(0);
    expect(iOrder.getX(0)).toBe(0);
    expect(iOrder.getX(count - 1)).toBe(count - 1);

    splatLayer.disposeMesh(mesh);
  });
});

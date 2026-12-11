import { describe, expect, it } from 'bun:test';
import * as THREE from 'three';
import { getOrBuildMeshBVH } from '../../packages/s3m-three/src/render/MeshBVH';
import { Int32SpatialMap } from '../../packages/s3m-three/src/render/SpatialHash';
import { PickService } from '../../packages/s3m-three/src/render/viewer/PickService';
import { FeatureStyleManager } from '../../packages/s3m-three/src/render/FeatureStyleManager';
import { canvasPointFromClient } from '../../packages/s3m-maplibre/src/pickPoint';

describe('深度性能优化专项验证', () => {
  describe('MeshBVH 与 THREE.Raycaster 逐射线精确等价', () => {
    function makeDeterministicRays(count: number) {
      let s = 1234567;
      const rand = () => {
        s = (s * 1664525 + 1013904223) >>> 0;
        return s / 4294967296;
      };
      const rays: THREE.Ray[] = [];
      for (let i = 0; i < count; i++) {
        const origin = new THREE.Vector3((rand() - 0.5) * 40, (rand() - 0.5) * 40, (rand() - 0.5) * 40);
        const target = new THREE.Vector3((rand() - 0.5) * 12, (rand() - 0.5) * 12, (rand() - 0.5) * 12);
        rays.push(new THREE.Ray(origin, target.sub(origin).normalize()));
      }
      return rays;
    }

    it('索引网格 + FrontSide/BackSide/DoubleSide 与 THREE.Raycaster 80 条射线完全一致', () => {
      // SphereGeometry(6, 24, 16) ≈ 768 个三角形 (> BVH_MIN_TRIANGLES)
      const geo = new THREE.SphereGeometry(6, 24, 16);
      const bvh = getOrBuildMeshBVH(geo);
      expect(bvh).not.toBeNull();

      const rays = makeDeterministicRays(80);
      for (const side of [THREE.FrontSide, THREE.BackSide, THREE.DoubleSide]) {
        const mat = new THREE.MeshBasicMaterial({ side });
        const mesh = new THREE.Mesh(geo, mat);
        mesh.position.set(3, -2, 1);
        mesh.rotation.set(0.4, 0.7, 0.2);
        mesh.scale.set(1.2, 0.8, 1.5);
        mesh.updateMatrixWorld(true);

        const inv = mesh.matrixWorld.clone().invert();
        const rc = new THREE.Raycaster();
        let hitCount = 0;

        for (const ray of rays) {
          rc.ray.copy(ray);
          rc.near = 0;
          rc.far = 100;
          const threeHits = rc.intersectObject(mesh, false);

          const localRay = ray.clone().applyMatrix4(inv);
          const localDirLen = localRay.direction.length();
          // 注意：Ray.applyMatrix4 会把 direction 单位化，但局部 t 与世界距离的比例是世界向量长度/局部向量长度
          // 按 Three.js 相同换算：把局部交点变回世界坐标再算到 ray.origin 的距离
          const localEnd = ray.origin.clone().addScaledVector(ray.direction, 100).applyMatrix4(inv);
          const maxLocalT = localEnd.distanceTo(localRay.origin);
          const bvhHit = bvh!.raycastFirst(
            localRay.origin.x, localRay.origin.y, localRay.origin.z,
            localRay.direction.x, localRay.direction.y, localRay.direction.z,
            maxLocalT,
            side
          );
          void localDirLen;

          if (threeHits.length === 0) {
            expect(bvhHit).toBeNull();
          } else {
            expect(bvhHit).not.toBeNull();
            hitCount++;
            const wp = new THREE.Vector3(bvhHit!.x, bvhHit!.y, bvhHit!.z).applyMatrix4(mesh.matrixWorld);
            const dist = wp.distanceTo(ray.origin);
            expect(Math.abs(dist - threeHits[0]!.distance)).toBeLessThan(1e-3);
            expect(wp.distanceTo(threeHits[0]!.point)).toBeLessThan(1e-3);
          }
        }
        expect(hitCount).toBeGreaterThan(20);
      }
    });

    it('非索引网格与 position.version 变更后自动重建', () => {
      const geo = new THREE.TorusKnotGeometry(4, 1.2, 32, 8).toNonIndexed();
      const bvh1 = getOrBuildMeshBVH(geo);
      expect(bvh1).not.toBeNull();
      expect(getOrBuildMeshBVH(geo)).toBe(bvh1);

      // 模拟几何顶点被就地修改
      const pos = geo.getAttribute('position') as THREE.BufferAttribute;
      pos.needsUpdate = true;
      const bvh2 = getOrBuildMeshBVH(geo);
      expect(bvh2).not.toBeNull();
      expect(bvh2).not.toBe(bvh1);
    });
  });

  describe('PickService.raycastDistance 与暴力 Raycaster 结果一致', () => {
    it('多网格遮挡 + 隐藏父组 + maxDistance 截断结果一致', () => {
      const scene = new THREE.Scene();
      const fsm = new FeatureStyleManager(() => 3.2, () => {}, () => {});
      const picks = new PickService({
        picker: null,
        camera: null,
        scene,
        canvas: null,
        style: { floorHeight: 3.2 },
        sceneAnchor: null,
        datasets: new Map(),
        featureStyleManager: fsm,
        smidMeshes: new Map(),
        lngLatFromWorld: () => [0, 0],
        toCanonicalScene: (p) => p,
        gpuPathPoseAt: () => null,
        isFeatureHidden: () => false,
      });

      const geo = new THREE.SphereGeometry(5, 16, 12); // ~384 tris -> 走 BVH
      const mat = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
      const visibleMeshes: THREE.Mesh[] = [];

      for (let i = 0; i < 60; i++) {
        const g = new THREE.Group();
        // 每 5 个隐藏一个父组
        g.visible = i % 5 !== 0;
        const m = new THREE.Mesh(geo, mat);
        m.position.set((i % 10) * 18 - 80, Math.floor(i / 10) * 18 - 40, (i % 3) * 4);
        g.add(m);
        scene.add(g);
        g.updateMatrixWorld(true);
        picks.pickables.set(i, { datasetId: 'ds', mesh: m, tile: 't', skeletonName: 's' });
        if (g.visible) visibleMeshes.push(m);
      }

      const rc = new THREE.Raycaster();
      const origin: [number, number, number] = [-120, -20, 4];
      const dir: [number, number, number] = [1, 0.25, -0.02];
      const maxDist = 250;

      const got = picks.raycastDistance(origin, dir, maxDist);
      rc.set(new THREE.Vector3(...origin), new THREE.Vector3(...dir).normalize());
      rc.near = 0;
      rc.far = maxDist;
      const expected = rc.intersectObjects(visibleMeshes, false)[0] ?? null;

      expect(got).not.toBeNull();
      expect(expected).not.toBeNull();
      expect(Math.abs(got!.distance - expected!.distance)).toBeLessThan(1e-3);
      expect(Math.abs(got!.point[0] - expected!.point.x)).toBeLessThan(1e-3);
      expect(Math.abs(got!.point[1] - expected!.point.y)).toBeLessThan(1e-3);
      expect(Math.abs(got!.point[2] - expected!.point.z)).toBeLessThan(1e-3);

      // maxDistance 小于最近交点时返回 null
      expect(picks.raycastDistance(origin, dir, got!.distance * 0.5)).toBeNull();
    });
  });

  describe('Int32SpatialMap 正常坐标与超大坐标回退', () => {
    it('setIfAbsent / getOrSet / get 语义与 Map<string, number> 一致', () => {
      const m = new Int32SpatialMap(100, 16);
      expect(m.setIfAbsent(1.234, -5.678, 0.001, 42)).toBe(true);
      expect(m.setIfAbsent(1.231, -5.679, 0.002, 99)).toBe(false); // 落入同一量化格，保持原值
      expect(m.get(1.233, -5.677, 0.000)).toBe(42);
      expect(m.get(9, 9, 9)).toBeUndefined();

      // 超出 int32 范围坐标自动走 fallback
      expect(m.setIfAbsent(5e7, 0, 0, 77)).toBe(true);
      expect(m.setIfAbsent(5e7, 0, 0, 88)).toBe(false);
      expect(m.get(5e7, 0, 0)).toBe(77);
      expect(m.size).toBe(2);
    });
  });

  describe('pickPoint.canvasPointFromClient 在 CSS transform 下缓存探针并感知样式变化', () => {
    it('相同 rect 与 transform 签名下连续调用只探一次 DOM，transform 变化后立即失效重探', () => {
      let createCount = 0;
      let currentTransform = 'scale(2)';
      const makeProbe = () => {
        createCount++;
        const el: any = {
          style: { cssText: '' },
          setAttribute() {},
          remove() {},
          getBoundingClientRect() {
            const mL = /left:([-\d.]+)px/.exec(this.style.cssText);
            const mT = /top:([-\d.]+)px/.exec(this.style.cssText);
            const lx = mL ? Number(mL[1]) : 0;
            const ly = mT ? Number(mT[1]) : 0;
            const scale = currentTransform === 'scale(2)' ? 2 : 1;
            return { left: 100 + lx * scale, top: 50 + ly * scale };
          },
        };
        return el;
      };
      const parent: any = {
        parentElement: null,
        ownerDocument: null,
        appendChild() {},
        getRootNode() { return doc; },
      };
      const win: any = {
        getComputedStyle(el: any) {
          return el === parent
            ? { transform: currentTransform, perspective: 'none', rotate: 'none', scale: 'none', translate: 'none' }
            : { transform: 'none', perspective: 'none', rotate: 'none', scale: 'none', translate: 'none' };
        },
      };
      const doc: any = {
        defaultView: win,
        createElement: makeProbe,
      };
      parent.ownerDocument = doc;
      const canvas: any = {
        ownerDocument: doc,
        parentElement: parent,
        offsetParent: parent,
        offsetWidth: 400,
        offsetHeight: 300,
        clientWidth: 400,
        clientHeight: 300,
        offsetLeft: 0,
        offsetTop: 0,
        getRootNode() { return doc; },
        getBoundingClientRect() {
          const scale = currentTransform === 'scale(2)' ? 2 : 1;
          return { left: 100, top: 50, width: 400 * scale, height: 300 * scale };
        },
      };

      // 第 1 次调用：创建 4 个探针
      const p1 = canvasPointFromClient(canvas, 300, 150);
      expect(p1.x).toBeCloseTo(100, 4);
      expect(p1.y).toBeCloseTo(50, 4);
      expect(createCount).toBe(4);

      // 连续 20 次 hover 调用：命中缓存，0 次新增 DOM 探针
      for (let i = 0; i < 20; i++) {
        const p = canvasPointFromClient(canvas, 300 + i * 2, 150 + i * 2);
        expect(p.x).toBeCloseTo(100 + i, 4);
        expect(p.y).toBeCloseTo(50 + i, 4);
      }
      expect(createCount).toBe(4);

      // transform 改变：缓存失效并重新计算
      currentTransform = 'scale(1)';
      const p2 = canvasPointFromClient(canvas, 300, 150);
      expect(p2.x).toBeCloseTo(200, 4);
      expect(p2.y).toBeCloseTo(100, 4);
      expect(createCount).toBe(8);
    });
  });
});

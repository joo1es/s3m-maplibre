/**
 * 回归测试：P1 分组 A — MapLibre 适配层 5 项 P1 缺陷
 */
import { describe, expect, test } from 'bun:test';
import { Matrix4 } from 'three';

import { S3MLayer } from '../../packages/s3m-maplibre/src/S3MLayer';
import { applyOrthoMatrices } from '../../packages/s3m-maplibre/src/maplibreOrtho';
import { resolveCameraEnu } from '../../packages/s3m-maplibre/src/cameraEnu';
import { S3MViewer } from '../../packages/s3m-three/src/render/S3MViewer';
import type { GeoAdapter } from '../../packages/s3m-three/src/render/GeoAdapter';

describe('P1-1: S3MLayer WebGL 上下文恢复监听 style.load 且 onRemove 正确摘除', () => {
  test('style 未就绪时监听 style.load 而非 load，且 onRemove 后不再复活图层', () => {
    const listeners = new Map<string, Set<() => void>>();
    let addedCount = 0;
    const map = {
      isStyleLoaded: () => false,
      getLayer: () => undefined,
      addLayer: () => { addedCount++; },
      triggerRepaint: () => {},
      on(ev: string, fn: () => void) {
        let s = listeners.get(ev);
        if (!s) listeners.set(ev, (s = new Set()));
        s.add(fn);
      },
      off(ev: string, fn: () => void) {
        listeners.get(ev)?.delete(fn);
      },
      once(ev: string, fn: () => void) {
        const wrap = () => {
          listeners.get(ev)?.delete(wrap);
          fn();
        };
        this.on(ev, wrap);
      },
      getCanvas: () => ({
        addEventListener: () => {},
        removeEventListener: () => {},
        getContext: () => null,
      }),
    };

    const layer = new S3MLayer({ id: 'ctx-test' });
    (layer as unknown as { _map: unknown })._map = map;

    // 模拟 webglcontextrestored
    (layer as unknown as { _onContextRestored: () => void })._onContextRestored();

    // 应监听 style.load 而非 load
    expect(listeners.get('load')?.size ?? 0).toBe(0);
    expect(listeners.get('style.load')?.size ?? 0).toBe(1);

    // 触发 style.load 应成功重加图层
    for (const fn of [...(listeners.get('style.load') ?? [])]) fn();
    expect(addedCount).toBe(1);

    // 再次模拟恢复，但在 style.load 触发前调用 onRemove → 不应复活图层
    (layer as unknown as { _onContextRestored: () => void })._onContextRestored();
    expect(listeners.get('style.load')?.size ?? 0).toBe(1);
    layer.onRemove(map as never, null as never);
    expect(listeners.get('style.load')?.size ?? 0).toBe(0);
    for (const fn of [...(listeners.get('style.load') ?? [])]) fn();
    expect(addedCount).toBe(1);
  });
});

describe('P1-2: applyOrthoMatrices 的 viewProj 保留 scale(1, 1, ppm) 垂直米制缩放', () => {
  test('elevation !== 0 且 ppm !== 1 时，viewProj 正确包含 ppm 垂直缩放', () => {
    const ppm = 2.5;
    const elevation = 20;
    const t: Record<string, unknown> = {
      width: 800,
      height: 600,
      worldSize: 512 * 65536,
      center: { lng: 116.4, lat: 39.9 },
      pitchInRadians: 0.5,
      bearingInRadians: 0,
      rollInRadians: 0,
      elevation,
      cameraToCenterDistance: 700,
      pixelsPerMeter: ppm,
      nearZ: 0.1,
      farZ: 5000,
      clipSpaceToPixelsMatrix: new Matrix4().elements,
      _cameraState: {
        width: 800,
        height: 600,
        cameraToCenterDistance: 700,
        pixelsPerMeter: ppm,
      },
      _helper: {
        pixelsPerMeter: ppm,
        cameraToCenterDistance: 700,
      },
    };

    const ok = applyOrthoMatrices(t as never);
    expect(ok).toBe(true);
    const vp = new Matrix4().fromArray(t._viewProjMatrix as number[]);
    const pm = new Matrix4().fromArray(t._pixelMatrix as number[]);
    // pixelMatrix = clipToPixels(I) * pixelView = pixelView
    // viewProj 必须等于 pixelView * translate(0, 0, -elevation)，即列 2（Z 轴基底）与 pixelView 完全一致
    for (let i = 8; i <= 11; i++) {
      expect(vp.elements[i]).toBeCloseTo(pm.elements[i]!, 8);
    }
  });
});

describe('P1-3: S3MLayer.pickFromEvent 优先走 canvasPointFromClient 处理 CSS transform', () => {
  test('含 CSS 旋转/缩放且同时存在 ev.point 与 originalEvent.clientX/Y 时，优先走 client 坐标反解', () => {
    const picked: Array<[number, number]> = [];
    const fakeViewer = {
      pick: (x: number, y: number) => {
        picked.push([x, y]);
        return null;
      },
      geo: null,
    };
    const layer = new S3MLayer({ id: 'pick-css', viewer: fakeViewer as never });
    const fakeCanvas = {
      width: 400,
      height: 400,
      clientWidth: 400,
      clientHeight: 400,
      getBoundingClientRect: () => ({ left: 100, top: 50, width: 400, height: 400 }),
    };
    (layer as unknown as { _map: unknown })._map = {
      getCanvas: () => fakeCanvas,
    };

    // MapLibre 给了一个偏差的 ev.point (999, 999)，而 originalEvent.clientX/Y 落在画布中心 (300, 250) -> canvas (200, 200)
    layer.pickFromEvent({
      point: { x: 999, y: 999 },
      originalEvent: { clientX: 300, clientY: 250 } as MouseEvent,
    });
    expect(picked).toHaveLength(1);
    expect(picked[0]![0]).toBeCloseTo(200, 3);
    expect(picked[0]![1]).toBeCloseTo(200, 3);
  });
});

describe('P1-4: resolveCameraEnu 在平面/米制 GeoAdapter 下不对 dxWorld 做模 1 折叠', () => {
  test('sEast = 1 的米制 CRS 下，相机偏移 100 米时 camEnu[0] 保持 100 而非被折叠进 [-0.5, 0.5]', () => {
    const res = resolveCameraEnu({
      transform: {
        center: { lng: 100, lat: 0 },
        cameraToCenterDistance: 500,
        worldSize: 512,
        pitch: 0,
        bearing: 0,
      },
      anchor: { x: 0, y: 0, z: 0, altitude: 0 },
      sEast: 1,
      sNorth: 1,
      worldFromLngLat: (lng, lat) => ({ x: lng, y: lat }),
    });
    expect(res).not.toBeNull();
    expect(res![0]).toBeCloseTo(100, 3);
  });
});

describe('P1-5: 共享 S3MViewer 移除其中一个 S3MLayer 不清空共用 viewer.geo', () => {
  test('layerA 与 layerB 共用 viewer，移除 layerB 时保留 viewer.geo', () => {
    const customGeo: GeoAdapter = {
      name: 'shared-crs',
      worldFromLngLat: (lon, lat, alt = 0) => ({ x: lon, y: lat, z: alt, meterInMercator: 1 }),
    };
    const sharedViewer = new S3MViewer();
    sharedViewer.geo = customGeo;
    // 模拟已挂载到宿主渲染器
    (sharedViewer as unknown as { renderer: unknown }).renderer = { dispose: () => {} };

    const layerA = new S3MLayer({ id: 'a', viewer: sharedViewer, geo: customGeo });
    const layerB = new S3MLayer({ id: 'b', viewer: sharedViewer });
    const fakeMap = {
      off: () => {},
      getCanvas: () => ({ removeEventListener: () => {} }),
    };
    (layerA as unknown as { _map: unknown })._map = fakeMap;
    (layerB as unknown as { _map: unknown })._map = fakeMap;
    // 模拟共享挂载计数 > 1（unmountViewer 不会销毁 sharedViewer.renderer）
    (layerB as unknown as { unmountViewer: () => void }).unmountViewer = () => {};

    layerB.onRemove(fakeMap as never, null as never);
    expect(sharedViewer.geo).toBe(customGeo);
  });
});

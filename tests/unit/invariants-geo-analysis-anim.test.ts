import { describe, expect, it } from 'bun:test';
import { computeTilePlacement } from '../../packages/s3m-three/src/render/tilePlacement.js';
import { enuToLngLat, mercatorFromLngLat } from '../../packages/s3m-three/src/render/GeoAdapter.js';
import { S3MViewer } from '../../packages/s3m-three/src/render/S3MViewer.js';
import { resolveCameraEnu } from '../../packages/s3m-maplibre/src/cameraEnu.js';
import { enableMapLibreOrtho } from '../../packages/s3m-maplibre/src/maplibreOrtho.js';
import { boxClipping, isPointKept } from '../../packages/s3m-three/src/analysis/clipping.js';
import { lineOfSight } from '../../packages/s3m-three/src/analysis/lineOfSight.js';
import { skylineFromDepth } from '../../packages/s3m-three/src/analysis/skyline.js';
import { unprojectNdc } from '../../packages/s3m-three/src/analysis/depth.js';
import { computeViewshed } from '../../packages/s3m-three/src/analysis/viewshed.js';
import { Animator } from '../../packages/s3m-three/src/anim/Animator.js';
import { cubicBezier, steps } from '../../packages/s3m-three/src/anim/easing.js';

describe('Geo, Ortho, Analysis & Animation implicit invariants (Batch 4)', () => {
  it('INV-G1: computeTilePlacement and lngLatToPoint preserve shortest-arc continuity across ±180° antimeridian', () => {
    const anchor = mercatorFromLngLat(179.99, 0, 0);
    const placed = computeTilePlacement({
      center: { x: 2000, y: 0, z: 0 },
      datasetAnchor: { lon: 179.99, lat: 0, height: 0 },
      sceneAnchor: anchor,
      datasetOffset: [0, 0, 0],
      geo: null,
    });
    expect(placed).not.toBeNull();
    // Must be ~+2000m, NOT -40,073,016m!
    expect(Math.abs(placed!.position[0] - 2000)).toBeLessThan(10);

    const viewer = new S3MViewer();
    viewer.sceneAnchor = anchor;
    const pt = viewer.lngLatToPoint({ lng: -179.99, lat: 0, altitude: 0 });
    expect(pt[0]).toBeGreaterThan(2000);
    expect(pt[0]).toBeLessThan(2500);
  });

  it('INV-G2: enuToLngLat clamps latitude to [-90, 90] and never flips east sign past the pole', () => {
    const [lon, lat] = enuToLngLat(0, 89.5, 1000, 100_000);
    expect(lat).toBeLessThanOrEqual(90);
    expect(lat).toBeGreaterThanOrEqual(-90);
    expect(lon).toBeGreaterThanOrEqual(0);
  });

  it('INV-G4: resolveCameraEnu returns null instead of NaN when lat/pitch/bearing are NaN', () => {
    const res1 = resolveCameraEnu({
      transform: {
        center: { lng: 0, lat: NaN },
        cameraToCenterDistance: 500,
        worldSize: 512,
        pitch: 0,
        bearing: 0,
      },
      anchor: { x: 0.5, y: 0.5 },
      sEast: 1e-7,
      sNorth: 1e-7,
    });
    expect(res1).toBeNull();

    const res2 = resolveCameraEnu({
      transform: {
        center: { lng: 0, lat: 39 },
        cameraToCenterDistance: 500,
        worldSize: 512,
        pitch: NaN,
        bearing: 0,
      },
      anchor: { x: 0.5, y: 0.5 },
      sEast: 1e-7,
      sNorth: 1e-7,
    });
    expect(res2).toBeNull();
  });

  it('INV-G6: enableMapLibreOrtho refcounts multiple handles so disposing h1 does not break h2', () => {
    let origCalled = 0;
    const transform: any = {
      _calcMatrices() { origCalled++; },
    };
    const map: any = { transform, triggerRepaint() {} };
    const h1 = enableMapLibreOrtho(map);
    const h2 = enableMapLibreOrtho(map);

    h1.dispose();
    // h2 is still active so patch must remain installed
    expect(transform.__s3mOrtho).toBeDefined();
    h2.dispose();
    // After both dispose, patch is cleanly removed
    expect(transform.__s3mOrtho).toBeUndefined();
    expect(origCalled).toBeGreaterThan(0);
  });

  it('INV-AN1: boxClipping / isPointKept reject NaN planes and NaN points', () => {
    const badPlanes = boxClipping({ a: [NaN, 0, 0], b: [10, 10, 10] });
    expect(badPlanes.length).toBe(0);

    const goodPlanes = boxClipping({ a: [0, 0, 0], b: [10, 10, 10] });
    expect(isPointKept(goodPlanes, [NaN, 5, 5])).toBe(false);
  });

  it('INV-AN2: lineOfSight does not silently report visible:true on NaN endpoints or offsets', () => {
    const wallCast = () => ({ distance: 50 });
    const r1 = lineOfSight([0, 0, 0], [100, 0, 0], wallCast, { originOffset: NaN });
    expect(r1.visible).toBe(false);

    const r2 = lineOfSight([NaN, 0, 0], [10, 0, 0], wallCast);
    expect(r2.visible).toBe(false);
  });

  it('INV-AN3: skylineFromDepth handles NaN skyDepth and unprojectNdc returns NaN when w === 0', () => {
    const rgba = new Uint8Array(4 * 4 * 4).fill(255); // all sky (depth = 1.0)
    const id = new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]);
    const sky = skylineFromDepth({
      rgba,
      width: 4,
      height: 4,
      inverseViewProj: id,
      cameraEnu: [0, 0, 0],
      skyDepth: NaN,
    });
    expect(sky.openRatio).toBe(1);

    const zeroW = new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,0]);
    const pt = unprojectNdc(0, 0, 0.5, zeroW);
    expect(Number.isNaN(pt[0])).toBe(true);
  });

  it('INV-AN4: computeViewshed marks cells -1 when origin contains NaN', () => {
    const res = computeViewshed([NaN, 0, 0], () => Infinity, { radius: 50, grid: 4 });
    expect(Array.from(res.raster).every((v) => v === -1)).toBe(true);
  });

  it('INV-A1: Animator.to copies target before firing onActive() so nested to() cannot corrupt _buf', () => {
    const anim = new Animator();
    let valA = 0;
    let valB = 0;
    anim.register('a', { dim: 1, read: (o) => { o[0] = valA; }, write: (v) => { valA = v[0]; } });
    anim.register('b', { dim: 1, read: (o) => { o[0] = valB; }, write: (v) => { valB = v[0]; } });

    let nested = false;
    anim.onActive = () => {
      if (!nested) {
        nested = true;
        anim.to('b', 0, { duration: 100 });
      }
    };

    anim.to('a', 100, { duration: 100 });
    anim.tick(performance.now() + 200);
    expect(valA).toBeCloseTo(100, 4);
  });

  it('INV-A3: cubicBezier clamps linear fast-path and handles NaN safely', () => {
    expect(cubicBezier(0, 0, 1, 1)(-0.5)).toBe(0);
    expect(cubicBezier(0, 0, 1, 1)(1.5)).toBe(1);
    expect(Number.isFinite(cubicBezier(0.25, 0.1, 0.25, 1)(NaN))).toBe(true);
    expect(Number.isFinite(steps(4)(NaN))).toBe(true);
  });
});

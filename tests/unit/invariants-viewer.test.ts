import { describe, expect, it } from 'bun:test';
import * as THREE from 'three';
import { HeightIndex } from '../../packages/s3m-three/src/render/viewer/HeightIndex.js';
import { PickService } from '../../packages/s3m-three/src/render/viewer/PickService.js';
import { S3MViewer } from '../../packages/s3m-three/src/render/S3MViewer.js';
import { createStyledMaterial, createSharedUniforms } from '../../packages/s3m-three/src/render/StyleMaterial.js';
import { PICK_VERT } from '../../packages/s3m-three/src/render/Picker.js';
import { createOutlineMaterial } from '../../packages/s3m-three/src/render/material/outlineMaterial.js';
import { createThickLineMaterial } from '../../packages/s3m-three/src/render/EdgeLines.js';

function makeBoxMesh(minZ: number, maxZ: number): THREE.Mesh {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, minZ, 1, 0, minZ, 0, 1, maxZ], 3));
  geo.computeBoundingBox();
  const mat = createStyledMaterial({ uniforms: createSharedUniforms(), color: 0xffffff });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.updateMatrixWorld(true);
  return mesh;
}

describe('Viewer & Rendering implicit invariants (Batch 2)', () => {
  it('INV-V1.1: PickService.releasePickId rejects out-of-range / unallocated IDs', () => {
    const picks = new PickService({} as any);
    // Overflow id (> 65534) must be rejected
    picks.releasePickId(70000);
    expect(picks.allocPickId()).toBe(0);

    // Unallocated id (>= _pickSeq) must be rejected so allocPickId never returns duplicates
    const picks2 = new PickService({} as any);
    picks2.releasePickId(1);
    const a = picks2.allocPickId();
    const b = picks2.allocPickId();
    const c = picks2.allocPickId();
    expect(new Set([a, b, c]).size).toBe(3);
  });

  it('INV-V2.1: HeightIndex.add updating an existing boundary mesh keeps min/max exact after removal', () => {
    const u = createSharedUniforms();
    const hi = new HeightIndex(u);
    const mA = makeBoxMesh(0, 100);
    const mB = makeBoxMesh(10, 50);

    hi.add(mA);
    hi.add(mB);
    expect(hi.range).toEqual({ min: 0, max: 100 });

    // Move mA's geometry to [20, 40] and re-add
    mA.geometry.boundingBox!.min.z = 20;
    mA.geometry.boundingBox!.max.z = 40;
    hi.add(mA);
    expect(hi.range).toEqual({ min: 10, max: 50 });

    hi.remove(mA);
    hi.remove(mB);
    expect(hi.size).toBe(0);
    expect(hi.range).toEqual({ min: Infinity, max: -Infinity });
  });

  it('INV-V3.1 & INV-V3.2: global edgeHull binds batch uniforms by reference and is NOT marked s3mShared', () => {
    const viewer = new S3MViewer();
    viewer.setEdges('hull');
    const mesh = makeBoxMesh(0, 10);
    const styled = mesh.material as any;
    (viewer as any)._edges.autoDecorate(mesh, '');
    const hull = (mesh.userData as any).edgeHull as THREE.Mesh;
    expect(hull).toBeDefined();

    // Must NOT be marked s3mShared so tile eviction disposes per-mesh hull material
    expect((hull.material as THREE.Material).userData.s3mShared).toBeFalsy();
    // Must share uBatchTex / uBatchTexActive by reference with styled material
    expect((hull.material as THREE.ShaderMaterial).uniforms.uBatchTex).toBe(styled.userData.uBatchTex);
    expect((hull.material as THREE.ShaderMaterial).uniforms.uBatchTexActive).toBe(styled.userData.uBatchTexActive);
  });

  it('INV-V3.1: rebuildStyledMaterials preserves uTilePivot/uInvTileScale, layer transparency, and rebinds edge uniforms', () => {
    const viewer = new S3MViewer({ edges: 'line', opacity: 0.5 });
    const mesh = makeBoxMesh(0, 10);
    const oldMat = mesh.material as any;
    oldMat.userData.uTilePivot = { value: new THREE.Vector3(10, 20, 30) };
    oldMat.userData.uInvTileScale = { value: new THREE.Vector3(2, 3, 4) };
    oldMat.transparent = true;

    const pickId = (viewer as any)._picks.allocPickId();
    mesh.userData.pickId = pickId;
    (viewer as any)._picks.pickables.set(pickId, { mesh, datasetId: 'ds1' });
    (viewer as any)._edges.autoDecorate(mesh, '');

    viewer.setMaterialQuality('lambert');
    const fresh = mesh.material as any;
    expect(fresh).not.toBe(oldMat);
    expect(fresh.transparent).toBe(true);
    expect(fresh.userData.uTilePivot.value.x).toBe(10);
    expect(fresh.userData.uTilePivot.value.y).toBe(20);
    expect(fresh.userData.uInvTileScale.value.x).toBe(2);

    const edgeMesh = (mesh.userData as any).edges as THREE.Mesh | undefined;
    if (edgeMesh) {
      expect((edgeMesh.material as THREE.ShaderMaterial).uniforms.uBatchTex).toBe(fresh.userData.uBatchTex);
    }
  });

  it('INV-V4.1: applyOpacity(0.5) sets mat.transparent = true even when uBatchTexActive is 1', () => {
    const viewer = new S3MViewer();
    const mesh = makeBoxMesh(0, 10);
    const mat = mesh.material as any;
    mat.userData.uBatchTexActive.value = 1;
    mat.transparent = false;

    const pickId = (viewer as any)._picks.allocPickId();
    mesh.userData.pickId = pickId;
    (viewer as any)._picks.pickables.set(pickId, { mesh, datasetId: 'ds1' });

    viewer.setOpacity(0.5);
    expect(mat.transparent).toBe(true);
  });

  it('INV-V4.2: setMode() Promise settles when interrupted by unmount() or same-mode setMode()', async () => {
    const viewer = new S3MViewer();
    // Set up an in-flight setMode transition
    const p1 = viewer.setMode('white' as any, { duration: 500 });
    viewer.unmount();
    let settled1 = false;
    await Promise.race([
      p1.then(() => { settled1 = true; }),
      new Promise((r) => setTimeout(r, 30)),
    ]);
    expect(settled1).toBe(true);

    const viewer2 = new S3MViewer();
    const p2 = viewer2.setMode('white' as any, { duration: 500 });
    // Calling setMode with current mode must also settle p2
    await viewer2.setMode(viewer2.style.mode);
    let settled2 = false;
    await Promise.race([
      p2.then(() => { settled2 = true; }),
      new Promise((r) => setTimeout(r, 30)),
    ]);
    expect(settled2).toBe(true);
  });

  it('INV-V3.4: _scheduleEdgeBuild skips meshes that were evicted before slice ran', () => {
    const viewer = new S3MViewer({ edges: 'line' });
    const mesh = makeBoxMesh(0, 10);
    // Mesh was registered with pickId 99 then evicted from pickables
    mesh.userData.pickId = 99;
    (viewer as any)._edges._scheduleEdgeBuild([mesh]);
    expect((mesh.userData as any).edges).toBeFalsy();
  });

  it('INV-T3.3: isIdle() returns false for visible pre-registered dataset with tileset === null', () => {
    const viewer = new S3MViewer();
    (viewer as any)._datasetManager.registerDataset('ds-pending', { visible: true });
    expect(viewer.isIdle()).toBe(false);
  });

  it('INV-V6.2: Picker, OutlineMaterial, and ThickLineMaterial use s3mSampleBatchRow0 for hidden sentinel', () => {
    expect(PICK_VERT).toContain('s3mSampleBatchRow0(');
    const outline = createOutlineMaterial(createSharedUniforms());
    expect(outline.vertexShader).toContain('s3mSampleBatchRow0(');
    outline.dispose();
    const thick = createThickLineMaterial({
      uResolution: { value: new THREE.Vector2(800, 600) },
      uDpr: { value: 1 },
    });
    expect(thick.vertexShader).toContain('s3mSampleBatchRow0(');
    thick.dispose();
  });
});

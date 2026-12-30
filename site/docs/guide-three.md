# 纯 Three.js 无地图接入

如果你在做数字孪生展厅、室内 BIM、工业模型预览或不依赖 GIS 底图的独立 3D 页面，无需引入 MapLibre 或 Mapbox——直接安装内核包 `s3m-three` 即可驱动瓦片树、LOD 调度与拾取管线。

---

## 1. 安装依赖

::: code-group

```bash [bun]
bun add s3m-three three
```

```bash [npm]
npm install s3m-three three
```

```bash [pnpm]
pnpm add s3m-three three
```

:::

---

## 2. 实时运行演示

下面内嵌了零地图依赖的实时示例：可拖动旋转（`OrbitControls`）、切换测试数据集（北京 CBD / comModel / 地铁站 CRN）与着色模式（原色 / 白模 / 单体），右上角支持独立全屏打开。

::: demo three [纯 Three.js 无地图调用演示] | 零地图引擎依赖，直接使用 s3m-three 驱动瓦片树与 OrbitControls；支持实时切换数据集与材质模式

---

## 3. 最小接入代码与坐标约定

与地图宿主相比，纯 Three.js 接入的核心差异只有两步：

1. **相机 `up` 轴设为 ENU 的 Z 轴朝上**：`camera.up.set(0, 0, 1)`，与 S3M 局部米制坐标系保持一致。
2. **自行计算 ENU 视图投影矩阵 `mvp`**：通过 `viewer.sceneAnchor` 中的 `meterInMercatorEast / North / Up` 缩放比例把 Mercator 锚点换算到局部米空间，再每帧喂给 `viewer.renderFrame(...)`。

```ts [three-app.ts]
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { S3MViewer, STYLE } from 's3m-three';

const canvas = document.createElement('canvas');
canvas.width = window.innerWidth;
canvas.height = window.innerHeight;
document.body.appendChild(canvas);

const gl = canvas.getContext('webgl2', { antialias: true })!;
const camera = new THREE.PerspectiveCamera(45, canvas.width / canvas.height, 1, 50000);
camera.position.set(0, -400, 300);
camera.up.set(0, 0, 1); // S3M 局部坐标系为 ENU（Z 轴朝上）
const controls = new OrbitControls(camera, canvas);

const viewer = new S3MViewer({
  style: { mode: STYLE.TEXTURE, shading: 'flat' },
});
viewer.mount(canvas, gl);

await viewer.addDataset({
  id: 'cbd',
  configUrl:
    'https://www.supermapol.com/realspace/services/3D-CBD-2/rest/realspace/datas/Building@CBD/config',
});

const mvp = new THREE.Matrix4();
const invEnu = new THREE.Matrix4();

function tick() {
  requestAnimationFrame(tick);
  controls.update();
  const anchor = viewer.sceneAnchor;
  if (!anchor) return;
  // 纯 Three.js 宿主把 ENU 视图投影矩阵转成宿主 world→clip 矩阵喂给内核
  const sE = anchor.meterInMercatorEast ?? anchor.meterInMercator;
  const sN = anchor.meterInMercatorNorth ?? anchor.meterInMercator;
  const sU = anchor.meterInMercatorUp ?? sE;
  invEnu.makeScale(1 / sE, -1 / sN, 1 / sU).multiply(
    new THREE.Matrix4().makeTranslation(-anchor.x, -anchor.y, -anchor.z),
  );
  mvp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(invEnu);
  viewer.renderFrame({
    mvp: mvp.elements,
    cameraEnu: [camera.position.x, camera.position.y, camera.position.z],
    fovRad: THREE.MathUtils.degToRad(camera.fov),
    canvasHeight: canvas.height,
  });
}
tick();
```

> [!TIP]
> 单独使用浏览器直引包 `s3m-three.iife.js` 时，全局命名空间为 `window.S3M`。若需要完整渲染内核选项与底层解析函数，继续查阅 **[s3m-three 内核 API 参考](./three.md)**。

---

## 4. 直接驱动 `S3MTileset` 时：同步纹理能力

上面的最小示例走 `S3MViewer`，它在 `mount(canvas, gl)` 内部已经自动探测并同步 GPU 纹理能力；但如果你像本节实时演示一样，用 `S3MTileset` 自己接管 `THREE.Scene` / `WebGLRenderer`，这些能力**不会自动打开**，需要在 renderer 创建后调用一次便捷函数：

```ts [sync-texture-caps.ts]
import { syncRendererTextureCapabilities } from 's3m-three';

// 内部与 S3MViewer 同一口径：同时检测 s3tc + s3tc_srgb（缺 srgb 会颜色失配）、astc 与 GPU 各向异性
syncRendererTextureCapabilities(renderer);
```

需要封顶各向异性时传 `{ anisotropyCap: 8 }`；宿主已经缓存了 GL 上下文也可以直接传 `{ gl }`，避免重复 `getContext()`。函数返回 `{ s3tcSupported, astcSupported, maxAnisotropy }`，方便打日志确认当前路径；传 `null` 或上下文缺失时安全回退为「不支持 + 各向异性 1」，不会抛错。

不调用会怎样：

- 支持 S3TC 的桌面浏览器也会把 DXT 纹理全部退回 **CPU 软解 → RGBA 上传**，显存占用与上传带宽约为压缩直传的 4~8 倍，CPU 还要承担解块开销；
- 各向异性停留在 1，斜视角看立面会明显发糊；
- 经典 `.s3mb`（v3.0）的 DXT 纹理**没有 `flipY` 标记**。早期版本的 CPU 回退路径少翻一次行，导致 `TextureCoordMatrix` 子图集取错图集行（草地被 `alphaTest` 镂空成棋盘、立面贴图上下颠倒）—— **0.4.74 已修复该回退方向 bug**，现在直传与 CPU 回退逐像素同向；但在不支持 S3TC 的设备上仍建议接受回退，支持 S3TC 的设备则优先直传。

开启后 DXT 纹理由 GPU 按压缩格式直接上传，画面与 MapLibre 宿主（同样走 `S3MViewer` 路径）保持一致。

> [!NOTE]
> 若显示器 / 浏览器只有 1x 像素比且纯 Three 画布高度很小，CBD 这类 `geometricError` 模式的瓦片树可能因屏幕误差不足而停在粗模 LOD，看起来“缺墙”。这是 LOD 阈值问题，与纹理无关，可通过 `lodRangeScale` 调低阈值（如 `0.25`）解决，详见 **[瓦片调度、LOD 与性能调优](./guide-lod-budget.md)**。

---

## 下一步

想在 MapLibre GL 或 Mapbox GL 中对照同一份 CBD 模型的渲染与相机矩阵差异？前往 **[多宿主引擎对照](./guide-hosts.md)**。

# 5 分钟快速开始

本节带你在 5 分钟内跑通第一个真实三维场景，覆盖 **MapLibre 图层**、**纯 Three.js** 以及 **无打包器一行 `<script>` 引入** 三种方式。所有示例代码均与当前正式 API 严格一致，可直接复制运行。

---

## 1. 安装依赖

::: code-group

```bash [bun]
bun add s3m-maplibre maplibre-gl three
```

```bash [npm]
npm install s3m-maplibre maplibre-gl three
```

```bash [pnpm]
pnpm add s3m-maplibre maplibre-gl three
```

:::

> [!NOTE]
> 如果你只需要纯 Three.js 渲染（不引入任何地图库），只安装内核即可：`bun add s3m-three three`。

---

## 2. 第一个 MapLibre S3M 图层

下面的完整示例会加载北京 CBD 的公开 S3M 服务，并自动将镜头对准模型范围：

```ts [main.ts]
import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { S3MLayer, STYLE } from 's3m-maplibre';

const map = new maplibregl.Map({
  container: 'map',
  style: {
    version: 8,
    sources: {},
    layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#eef2f6' } }],
  },
  center: [116.458, 39.912],
  zoom: 15,
  pitch: 58,
  bearing: -25,
});

map.on('load', async () => {
  // 1. 创建 S3M 图层并加入地图
  const layer = new S3MLayer({
    id: 's3m-cbd',
    maxTiles: 256,
    style: { mode: STYLE.TEXTURE, shading: 'flat' },
  });
  map.addLayer(layer);

  // 2. 添加一个 S3M 数据集（开启 nonBlockingInit 让镜头秒飞）
  await layer.addDataset({
    id: 'building',
    name: 'CBD 建筑',
    configUrl:
      'https://www.supermapol.com/realspace/services/3D-CBD-2/rest/realspace/datas/Building@CBD/config',
    nonBlockingInit: true,
  });

  // 3. 飞到数据集包围盒
  const bounds = layer.getBounds();
  if (bounds) {
    map.fitBounds(bounds, { padding: 80, pitch: 58, bearing: -25, duration: 800 });
  }
});
```

> [!TIP]
> **`addDataset` 必须在 `map.addLayer(layer)` 之后调用**（即图层完成 `onAdd`、拿到 WebGL 上下文之后）。如果想更简洁，也可以直接在 `new S3MLayer({ configUrl })` 或 `datasets: [...]` 中声明，图层会在挂载后自动加载。

---

## 3. 叠加多个数据集与点选交互

一个 `S3MLayer` 内可以同时管理多个数据集（例如建筑 + 湖面 + 树木 + 地面），它们共享同一套场景锚点、光照、拾取管线和深度缓冲：

```ts [multi-dataset.ts]
import { STYLE } from 's3m-maplibre';

// 在同一图层里再叠加水面
await layer.addDataset({
  id: 'lake',
  configUrl:
    'https://www.supermapol.com/realspace/services/3D-CBD-2/rest/realspace/datas/Lake@CBD/config',
  waterEffect: true,
  nonBlockingInit: true,
});

// 切换着色模式（如按高度渐变 + 叠加 GPU 棱线）
layer.setStyle({ mode: STYLE.HEIGHT, edges: 'gpu' });

// 绑定点击拾取单体（pickFromEvent 自动兼容容器 CSS 缩放/旋转）
map.on('click', (e) => {
  const hit = layer.pickFromEvent(e);
  if (hit) {
    layer.select(hit);
    console.log('选中单体:', hit.datasetId, 'SMID =', hit.smid, hit.lngLat);
  } else {
    layer.select(null);
  }
});
```

---

## 4. 纯 Three.js 使用（无地图）

如果你在做数字孪生展厅、室内 BIM 或不依赖底图的 3D 页面，直接使用 `s3m-three` 的 `S3MViewer`（完整可运行示例见 **[纯 Three.js 演示](../demo/three.html)**）：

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

---

## 5. 无打包器：浏览器直接引入

在传统 HTML 页面或低代码环境中，可以通过 CDN（unpkg / jsDelivr）一行 `<script>` 直接挂出全局命名空间 **`window.S3MMapLibre`**（注意大写 `L`；内含 `three` 与解码器，零配置）：

::: code-group

```html [一行 IIFE（自带 three）]
<script src="https://unpkg.com/maplibre-gl@5/dist/maplibre-gl.js"></script>
<script src="https://unpkg.com/s3m-maplibre/dist/browser/s3m-maplibre.iife.js"></script>
<script>
  const { S3MLayer, STYLE } = window.S3MMapLibre;
  // 与 ESM 用法完全一致
</script>
```

```html [复用页面已有 THREE]
<script src="https://unpkg.com/three@0.169.0/build/three.min.js"></script>
<script src="https://unpkg.com/s3m-maplibre/dist/browser/s3m-maplibre.iife.ext-three.js"></script>
<script>
  const { S3MLayer, STYLE } = window.S3MMapLibre;
</script>
```

:::

> [!NOTE]
> 单独使用纯内核直引包（`s3m-three.iife.js`）时，挂出的全局命名空间为 `window.S3M`。

---

## 首跑遇到问题？

如果按上面跑完后出现空白、HTTP 406、模型悬空或偏移，直接对照 **[常见问题与排错指南](./guide-troubleshooting.md)** 10 秒排查。一切顺利的话，接着阅读 **[数据源与 S3M 服务形态](./guide-datasources.md)**。

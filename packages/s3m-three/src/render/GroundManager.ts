/**
 * 3D 物理地表面与基坑开挖管理器
 *
 * 解决地下工程无法表达「真实覆盖/遮挡关系」的核心痛点：
 * 1. 在场景 ENU 高程 Z = 0（真实地表面）建立物理 3D 覆盖网格。
 * 2. 参与 WebGL 深度测试：
 *    - 地上部分（出入口站房 Z > 0）：位于地表面前方，无遮挡突出于地表；
 *    - 地下部分（站台/站厅/隧道 Z < 0）：位于地表面后方，被地表物理覆盖并透过半透明地质网格展现；
 *    - 地表相交线（Z = 0）：出入口穿透地表处有清晰物理交线。
 * 3. 支持「基坑开挖模式（Excavate）」与「地下透视模式（Translucent）」，
 *    可开辟虚拟基坑井口或全域透视地表。
 *
 * 关于「遮挡」：地表能不能挡住建筑，只取决于有没有一块**先于建筑绘制、并且写了深度**的
 * 几何进到同一深度缓冲里。半透明覆盖网格 `depthWrite = false` 且排在 transparent 队列末尾，
 * 它只是画在上面的一层色，不参与遮挡；真正的遮挡由独立的**纯深度代理**（`_depthMesh`，
 * `colorWrite = false` + `renderOrder` 负值）负责，可用 `occlude` 开关控制。
 * 与 MapLibre terrain 共用同一深度缓冲，两者是「深度来源」的关系而非替代关系。
 */
import * as THREE from 'three';

export type GroundMode = 'none' | 'translucent' | 'excavate';

export interface GroundOptions {
  mode?: GroundMode;
  /** 地表不透明度 (0~1，默认 0.65) */
  opacity?: number;
  /** 地表基础土层底色 */
  color?: string;
  /** 地表网格线颜色 */
  gridColor?: string;
  /** 网格线间距（米，默认 10） */
  gridSize?: number;
  /** 基坑开挖范围 [minX, minY, maxX, maxY]（ENU 米坐标），留空自动根据模型范围推算 */
  excavationBounds?: [number, number, number, number] | null;
  /** 地表范围大小（米，默认 40000，覆盖高俯仰远景地平线并配外缘淡出） */
  size?: number;
  /**
   * 地表高度是否跟随主数据集的抬升量（`setDatasetHeight`），默认 `true`。
   *
   * `true` 服务贴地工作流：模型整体抬到地面高程时，切割面必须跟着抬到同一高程，
   * 否则整个模型会被齐根切掉。
   * `false` 把地表钉死在当前高度（默认场景 z=0）：高程调整只动模型不动切割面，
   * 滑杆变成直观的「控制埋深 / 切掉多少」。
   */
  trackHeight?: boolean;
  /**
   * 地表是否作为深度遮挡源：开启后，位于地表以下的几何（地下站厅 / 隧道 / 管线）
   * 会被地表真正切掉，而不是透过半透明地表显露。
   *
   * **与 mode 解耦**：`mode: 'none'` 时也可以单独开启 —— 不显示任何地表，
   * 只留一块隐形地面把地面以下切掉。默认值取 `mode === 'excavate'`
   * （开挖模式下坑外的地下部分本就该被土体挡住），`'translucent'` 下默认关闭
   * —— 那一模式的全部意义就是「能看穿地表」。
   *
   * 实现上由一块 `colorWrite = false`、排在 opaque 队列最前的纯深度代理完成，
   * 与 MapLibre terrain 写入的深度共用同一个深度缓冲，互不冲突（谁更近谁赢）。
   */
  occlude?: boolean;
}

export class GroundManager {
  mode: GroundMode;
  opacity: number;
  color: THREE.Color;
  gridColor: THREE.Color;
  gridSize: number;
  excavationBounds: [number, number, number, number] | null = null;
  size: number;
  /** 物理地表网格的高度（米，场景 ENU Z 坐标），默认 0 */
  groundHeight = 0;
  /** 地表是否作为深度遮挡源（见 `GroundOptions.occlude`） */
  occlude: boolean;
  /** 地表高度是否跟随主数据集抬升量（见 `GroundOptions.trackHeight`），默认 true */
  trackHeight: boolean;

  readonly group: THREE.Group;
  private _mesh: THREE.Mesh | null = null;
  private _material: THREE.ShaderMaterial | null = null;
  /** 纯深度代理：只写深度不写颜色，负责真正的遮挡 */
  private _depthMesh: THREE.Mesh | null = null;
  private _depthMaterial: THREE.ShaderMaterial | null = null;
  private _geom: THREE.PlaneGeometry | null = null;
  /** 用户显式指定过 occlude 后，setMode 不再自动改写它 */
  private _occludeExplicit: boolean;
  /** 用户显式指定过 excavationBounds 后，切换数据集或 onReady 不再自动改写它 */
  private _excavationExplicit: boolean;

  constructor(options: GroundOptions = {}) {
    this.mode = options.mode ?? 'none';
    this.opacity = options.opacity ?? 0.62;
    this.color = new THREE.Color(options.color ?? '#0f172a');
    this.gridColor = new THREE.Color(options.gridColor ?? '#38bdf8');
    this.gridSize = options.gridSize ?? 10.0;
    this.excavationBounds = options.excavationBounds ?? null;
    this._excavationExplicit = options.excavationBounds !== undefined && options.excavationBounds !== null;
    this.size = options.size ?? 40000;
    this._occludeExplicit = options.occlude !== undefined;
    this.occlude = options.occlude ?? this.mode === 'excavate';
    this.trackHeight = options.trackHeight ?? true;

    this.group = new THREE.Group();
    this.group.name = 's3m-ground-surface';
    this._initMesh();
    // 构造时就按当前 mode 应用一次：以前 depthWrite / 可见性只在 setMode 里改，
    // 用 `{ mode: 'excavate' }` 建出来的实例会一直停在 depthWrite = false。
    this._applyMode();
  }

  private _initMesh(): void {
    // dispose() 之后允许再次使用：对外的 setter / update 都会先走 _ensureMesh() 重建，
    // 否则「先 dispose 再 setMode」会静默变成空操作（group 里什么都没有，却不报错）
    this._geom?.dispose();
    this._material?.dispose();
    this._depthMaterial?.dispose();
    this.group.clear();
    const geom = new THREE.PlaneGeometry(this.size, this.size, 1, 1);
    this._geom = geom;

    // ENU 坐标系下，Z 为天（Up），PlaneGeometry 默认在 XY 平面上，正常法线正是 (0, 0, 1)！
    const groundVert = /* glsl */ `
      varying vec2 vEnuPos;
      varying vec2 vLocalPos;
      void main() {
        vec4 worldPos = modelMatrix * vec4(position, 1.0);
        vEnuPos = worldPos.xy;
        vLocalPos = position.xy;
        gl_Position = projectionMatrix * viewMatrix * worldPos;
      }
    `;
    const material = new THREE.ShaderMaterial({
      transparent: true,
      depthTest: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      uniforms: {
        uColor: { value: this.color },
        uGridColor: { value: this.gridColor },
        uOpacity: { value: this.opacity },
        uGridSize: { value: this.gridSize },
        uHalfSize: { value: this.size * 0.5 },
        uMode: { value: 0 },
        uHasExcavation: { value: 0 },
        uExcavationMin: { value: new THREE.Vector2(-9999, -9999) },
        uExcavationMax: { value: new THREE.Vector2(9999, 9999) },
      },
      vertexShader: groundVert,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        uniform vec3 uGridColor;
        uniform float uOpacity;
        uniform float uGridSize;
        uniform float uHalfSize;
        uniform int uMode; // 0: none, 1: translucent, 2: excavate
        uniform int uHasExcavation;
        uniform vec2 uExcavationMin;
        uniform vec2 uExcavationMax;
        varying vec2 vEnuPos;
        varying vec2 vLocalPos;

        float gridLine(vec2 c) {
          // fwidth 可能为 0（坐标在该片元上恒定 / 网格退化成一条线）：直接除会得到
          // Inf / NaN，整片网格线闪烁成白块。给个下限把它当成「线宽远大于像素」。
          vec2 w = max(fwidth(c), vec2(1e-6));
          vec2 g = abs(fract(c - 0.5) - 0.5) / w;
          // 单像素跨度接近/超过半格时按 Nyquist 平滑衰减，避免高俯仰远景网格线混叠成整片亮蓝带
          vec2 fade = 1.0 - smoothstep(0.25, 0.75, w);
          vec2 line = (1.0 - min(g, 1.0)) * fade;
          return max(line.x, line.y);
        }

        void main() {
          if (uMode == 0) discard;
          bool insidePit = uHasExcavation == 1 &&
            vEnuPos.x >= uExcavationMin.x && vEnuPos.x <= uExcavationMax.x &&
            vEnuPos.y >= uExcavationMin.y && vEnuPos.y <= uExcavationMax.y;
          if (uMode == 2 && insidePit) discard;

          vec2 coord = vEnuPos / uGridSize;
          float gridFactor = clamp(gridLine(coord) * 0.4 + gridLine(coord / 5.0) * 0.7, 0.0, 1.0);
          vec3 finalColor = mix(uColor, uGridColor, gridFactor);
          float outerAlpha = mix(uOpacity * 0.82, min(1.0, uOpacity + 0.3), gridFactor);
          float finalAlpha = outerAlpha;
          if (uMode == 1 && uHasExcavation == 1) {
            vec2 pitDist = max(max(uExcavationMin - vEnuPos, vEnuPos - uExcavationMax), vec2(0.0));
            float pitBlend = smoothstep(0.0, 8.0, length(pitDist));
            float pitAlpha = mix(0.18, 0.38, gridFactor);
            finalAlpha = mix(pitAlpha, outerAlpha, pitBlend);
          }
          // 远景外缘径向平滑淡出，避免高俯仰视角在平面边界出现硬切白边
          float edgeFade = 1.0 - smoothstep(uHalfSize * 0.65, uHalfSize, length(vLocalPos));
          gl_FragColor = vec4(finalColor, finalAlpha * edgeFade);
        }
      `,
    });

    const mesh = new THREE.Mesh(geom, material);
    mesh.position.set(0, 0, 0); // 锚定在场景高程 Z = 0（地表面）
    mesh.renderOrder = 200; // 在不透明物体之后渲染，以正确实现半透明覆盖
    this.group.add(mesh);

    this._mesh = mesh;
    this._material = material;

    // ---- 纯深度代理 ----
    // 遮挡是「片元绘制那一刻」由深度测试决定的：覆盖网格排在 transparent 队列末尾，
    // 房子早就画完了，它写不写深度都挡不住任何东西。所以单独放一块只写深度、
    // 不写颜色、排进 opaque 队列最前的孪生网格，让后续所有片元在它后面被裁掉。
    const depthMaterial = new THREE.ShaderMaterial({
      // 关掉颜色写入但仍走 depthWrite ⇒ 只留一层「隐形墙」
      colorWrite: false,
      depthWrite: true,
      depthTest: true,
      transparent: false, // 必须是 opaque，才能靠 renderOrder 抢到全场景最前
      // 只挡「从上方看下去」的方向：相机钻到地下时不该被自己这层地表糊住
      side: THREE.FrontSide,
      uniforms: {
        // 基坑开挖时，坑口是「挖开的地方」，地下必须还能看见 ⇒ 代理也要在这里开洞
        uPunchPit: { value: 0 },
        uHasExcavation: { value: 0 },
        uExcavationMin: { value: new THREE.Vector2(-9999, -9999) },
        uExcavationMax: { value: new THREE.Vector2(9999, 9999) },
      },
      vertexShader: groundVert,
      fragmentShader: /* glsl */ `
        uniform int uPunchPit;
        uniform int uHasExcavation;
        uniform vec2 uExcavationMin;
        uniform vec2 uExcavationMax;
        varying vec2 vEnuPos;
        void main() {
          if (uPunchPit == 1 && uHasExcavation == 1 &&
              vEnuPos.x >= uExcavationMin.x && vEnuPos.x <= uExcavationMax.x &&
              vEnuPos.y >= uExcavationMin.y && vEnuPos.y <= uExcavationMax.y) {
            discard;
          }
          gl_FragColor = vec4(1.0);
        }
      `,
    });

    const depthMesh = new THREE.Mesh(geom, depthMaterial);
    // 比覆盖网格低 2cm：避免与它等深度打架（覆盖层 LEQUAL 时仍能画上去）
    depthMesh.position.set(0, 0, -0.02);
    depthMesh.renderOrder = -1000;
    depthMesh.name = 's3m-ground-depth';
    depthMesh.visible = false;
    this.group.add(depthMesh);

    this._depthMesh = depthMesh;
    this._depthMaterial = depthMaterial;

    this._syncUniforms();
  }

  /** dispose() 之后按需重建两块网格（对外入口统一调用） */
  private _ensureMesh(): void {
    if (!this._mesh || !this._depthMesh || !this._geom) {
      this._initMesh();
      this._applyMode();
    }
  }

  /**
   * 把 mode / occlude 的状态一次性刷到材质和可见性上。
   * 构造与 setMode / setOcclude 都走这里，避免出现「构造时漏设」的分叉。
   *
   * 覆盖网格与深度代理**各自独立控制**：
   *   - 覆盖网格（视觉）只跟 mode 走；
   *   - 深度代理（遮挡）只跟 occlude 走 —— mode 'none' 时也可以单独开一块
   *     「隐形地面」把地面以下切掉，不显示任何地表。
   */
  private _applyMode(): void {
    if (this._mesh) this._mesh.visible = this.mode !== 'none';
    if (this._material) {
      this._material.uniforms.uMode.value = this.mode === 'excavate' ? 2 : this.mode === 'translucent' ? 1 : 0;
      // 覆盖网格排在最后，写深度的意义已经由代理接管，这里保留 excavate 的历史行为
      this._material.depthWrite = this.mode === 'excavate';
    }
    if (this._depthMesh) {
      this._depthMesh.visible = this.occlude;
      if (this._depthMaterial) {
        // 只有开挖模式才在坑口开洞；translucent / none + occlude 是「一刀切」语义
        this._depthMaterial.uniforms.uPunchPit.value = this.mode === 'excavate' ? 1 : 0;
      }
    }
  }

  /**
   * 每帧根据相机位置更新地表网格中心，实现地表随相机平移而无限延伸且网格线不漂移。
   * 遮挡代理与地表模式已解耦，所以 mode 'none' 时也要跟着相机走。
   */
  update(camera?: THREE.Camera | null): void {
    if (!camera) return;
    this._ensureMesh();
    this.group.position.set(camera.position.x, camera.position.y, this.groundHeight);
  }

  /**
   * 设置物理地表网格的高度（米，场景 ENU Z 坐标）
   *
   * 数据集被抬到真实地面高程后，地表网格需要同步抬高，
   * 否则「地表覆盖 / 地下透视」的物理关系会与被抬升的模型脱节。
   */
  setGroundHeight(height: number): void {
    this.groundHeight = height;
    this.group.position.z = height;
  }

  setMode(mode: GroundMode): void {
    this._ensureMesh();
    this.mode = mode;
    // 没显式要过 occlude 的，跟着模式走：开挖模式才遮挡
    if (!this._occludeExplicit) this.occlude = mode === 'excavate';
    this._applyMode();
  }

  /**
   * 开关「地表作为深度遮挡源」。
   *
   * 打开后地表以下的几何会被真正切掉（不再透过地表显露）；关闭后回到纯视觉覆盖。
   * 与宿主是否开启 MapLibre terrain 无关：两者都在同一个深度缓冲里比深度，谁更近谁赢。
   */
  setOcclude(enabled: boolean): void {
    this._ensureMesh();
    this.occlude = enabled;
    this._occludeExplicit = true;
    this._applyMode();
  }

  setOpacity(opacity: number): void {
    this._ensureMesh();
    this.opacity = Math.max(0, Math.min(1, opacity));
    if (this._material) this._material.uniforms.uOpacity.value = this.opacity;
  }

  setColors(color: string, gridColor?: string): void {
    this._ensureMesh();
    this.color.set(color);
    if (gridColor) this.gridColor.set(gridColor);
    if (this._material) {
      this._material.uniforms.uColor.value = this.color;
      this._material.uniforms.uGridColor.value = this.gridColor;
    }
  }

  private _applyExcavationBounds(bounds: [number, number, number, number] | null): void {
    this._ensureMesh();
    this.excavationBounds = bounds;
    this._syncUniforms();
  }

  setExcavationBounds(bounds: [number, number, number, number] | null): void {
    this._excavationExplicit = bounds !== null;
    this._applyExcavationBounds(bounds);
  }

  /** 清空自动拟合的基坑范围（切换/移除数据集时调用；用户显式指定过的范围保持不动） */
  resetAutoExcavation(): void {
    if (this._excavationExplicit) return;
    this._applyExcavationBounds(null);
  }

  /** 仅在用户未显式指定基坑范围时，按当前数据集自动重算基坑边界 */
  syncAutoExcavation(datasets: Iterable<{ offset: [number, number, number]; tileset: any }>): void {
    if (this._excavationExplicit) return;
    this.autoFitExcavation(datasets);
  }

  /**
   * 自动根据各数据集的三维包围盒范围计算基坑开挖范围
   *
   * 包围盒可能是 **OBB**（`boundingBox`：`xExtent` / `yExtent` / `zExtent` 三根半轴向量，
   * 如地铁站主站厅 110m 水平长轴落在 `zExtent.x` 里）或 **AABB**（小写 `boundingbox`：`min`/`max`）。
   * 必须把三根半轴在 XY 上的投影绝对值全部相加，避免只看 x/y 两轴时把整条地下站厅截断。
   */
  autoFitExcavation(datasets: Iterable<{ offset: [number, number, number]; tileset: any }>): void {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let found = false;

    for (const d of datasets) {
      const cfg = d.tileset?.config;
      const roots = cfg?.rootTiles ?? cfg?.tiles;
      if (!Array.isArray(roots)) continue;
      const offX = Number.isFinite(d.offset?.[0]) ? d.offset[0] : 0;
      const offY = Number.isFinite(d.offset?.[1]) ? d.offset[1] : 0;
      for (const r of roots) {
        const box = r.boundingBox;
        if (box) {
          const c = box.center ?? { x: 0, y: 0 };
          const cx = Number.isFinite(c.x) ? c.x : 0;
          const cy = Number.isFinite(c.y) ? c.y : 0;
          const xe = box.xExtent;
          const ye = box.yExtent;
          const ze = box.zExtent;
          const hasAxes = !!xe && !!ye && Number.isFinite(xe.x) && Number.isFinite(ye.x);
          const zAbsX = ze && Number.isFinite(ze.x) ? Math.abs(ze.x) : 0;
          const zAbsY = ze && Number.isFinite(ze.y) ? Math.abs(ze.y) : 0;
          const xExt = hasAxes ? Math.abs(xe.x) + Math.abs(ye.x) + zAbsX : 50;
          const yExt = hasAxes ? Math.abs(xe.y) + Math.abs(ye.y) + zAbsY : 50;
          if (!Number.isFinite(xExt) || !Number.isFinite(yExt)) continue;
          const bMinX = cx + offX - xExt;
          const bMaxX = cx + offX + xExt;
          const bMinY = cy + offY - yExt;
          const bMaxY = cy + offY + yExt;
          if (bMinX < minX) minX = bMinX;
          if (bMaxX > maxX) maxX = bMaxX;
          if (bMinY < minY) minY = bMinY;
          if (bMaxY > maxY) maxY = bMaxY;
          found = true;
          continue;
        }
        const aabb = r.boundingbox;
        if (aabb?.min && aabb?.max) {
          const aMinX = aabb.min.x;
          const aMinY = aabb.min.y;
          const aMaxX = aabb.max.x;
          const aMaxY = aabb.max.y;
          if (
            !Number.isFinite(aMinX) ||
            !Number.isFinite(aMinY) ||
            !Number.isFinite(aMaxX) ||
            !Number.isFinite(aMaxY)
          ) {
            continue;
          }
          if (aMinX + offX < minX) minX = aMinX + offX;
          if (aMaxX + offX > maxX) maxX = aMaxX + offX;
          if (aMinY + offY < minY) minY = aMinY + offY;
          if (aMaxY + offY > maxY) maxY = aMaxY + offY;
          found = true;
        }
      }
    }

    if (found && Number.isFinite(minX) && Number.isFinite(maxX) && Number.isFinite(minY) && Number.isFinite(maxY)) {
      // 外扩 5 米形成基坑施工边界
      const pad = 5.0;
      this._applyExcavationBounds([minX - pad, minY - pad, maxX + pad, maxY + pad]);
    } else if (!this._excavationExplicit) {
      this._applyExcavationBounds(null);
    }
  }

  private _syncUniforms(): void {
    const bounds = this.excavationBounds;
    // 覆盖网格与深度代理必须共用同一套基坑参数，否则坑口会出现「看得见色块却挡住地下」
    for (const mat of [this._material, this._depthMaterial]) {
      if (!mat) continue;
      const u = mat.uniforms;
      u.uHasExcavation.value = bounds ? 1 : 0;
      if (bounds) {
        u.uExcavationMin.value.set(bounds[0], bounds[1]);
        u.uExcavationMax.value.set(bounds[2], bounds[3]);
      }
    }
  }

  dispose(): void {
    // 两块网格共用同一份 geometry，只释放一次
    this._geom?.dispose();
    this._geom = null;
    this._material?.dispose();
    this._material = null;
    this._depthMaterial?.dispose();
    this._depthMaterial = null;
    this._mesh = null;
    this._depthMesh = null;
    this.group.clear();
  }
}

/** 着色模式 + 质感与高程 + 地形 + 环境投影 */
export default function StyleSection() {
  return (
    <>
      <section>
        <h2>着色模式</h2>
        <div class="seg" id="modes" />
        <div class="swatches" id="swatches">
          <label id="wrapCA">
            <input type="color" id="cA" value="#dfe6ee" />
            <span id="lblCA">底色</span>
          </label>
          <label id="wrapCB">
            <input type="color" id="cB" value="#1d4ed8" />
            <span id="lblCB">渐变</span>
          </label>
          <label id="wrapCC">
            <input type="color" id="cC" value="#fbbf24" />
            <span id="lblCC">扫描</span>
          </label>
        </div>
        <div id="legend" class="hide" />
      </section>

      <section>
        <h2>质感与高程</h2>
        <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px;">
          <span style="color:#94a3b8; font-size:11.5px;">深度偏移</span>
          <select id="optPolygonOffset" class="form-select" title="给三角面材质加 polygonOffset：解决跨单体完全共面的重复面（如 BIMbuilding 的 SMID 5136）在深度分辨率边缘出的斜向摩尔纹。mesh 粒度，改动后需重新加载">
            <option value="off" selected>关（默认）</option>
            <option value="near">拉近 (-1, -2)</option>
            <option value="far">推远 (1, 2)</option>
          </select>
        </div>
        <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px;">
          <span style="color:#94a3b8; font-size:11.5px;">垂直对齐</span>
          <select id="optAlign" class="form-select">
            <option value="origin" selected>
              原生原点 (Origin)
            </option>
            <option value="top">顶面对齐 (Top·地下工程)</option>
            <option value="bottom">底面对齐 (Bottom·地上建筑)</option>
            <option value="center">中心对齐 (Center)</option>
          </select>
        </div>
        <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px;">
          <span style="color:#94a3b8; font-size:11.5px;">材质模型</span>
          <select
            id="optQuality"
            class="form-select"
            title="运行时切换材质模型：原位重建材质，不重拉瓦片。Lambert 光照更便宜，低端设备 / 白模场景更流畅"
          >
            <option value="pbr" selected>PBR（物理光照，默认）</option>
            <option value="lambert">Lambert（低开销）</option>
          </select>
        </div>
        <label class="rng">
          <span>高程调整</span>
          <input type="range" id="optHeightOffset" min="-50" max="50" step="0.5" value="0" />
          <b id="heightOffsetVal">0m</b>
        </label>
        <label class="rng">
          <span>不透明度</span>
          <input type="range" id="optOpacity" min="20" max="100" step="1" value="100" />
          <b id="opacityVal">100%</b>
        </label>
        <label class="rng">
          <span>瓦片淡入</span>
          <input type="range" id="optFadeIn" min="0" max="1200" step="100" value="200" />
          <b id="fadeInVal">200ms</b>
        </label>
        <label
          class="chk"
          title="切换平面/平滑着色：走共享 uniform，不重编译着色器——看底部「着色程序」数保持不变"
        >
          <input type="checkbox" id="optFlat" checked /> 平面着色（白模更干净）
        </label>
        <label class="chk">
          <input type="checkbox" id="optBlendTex" /> 叠加在模型原色贴图上
        </label>
        <label class="rng" id="wrapTexMix" style="display:none; margin-top: 2px;">
          <span>叠加强度</span>
          <input type="range" id="optTexMix" min="10" max="100" step="5" value="80" />
          <b id="texMixVal">80%</b>
        </label>
      </section>

      <section>
        <h2>光照调节 (Lighting)</h2>
        <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px;">
          <span style="color:#94a3b8; font-size:11.5px;">光照预设</span>
          <select id="optLightPreset" class="form-select" title="supermap：对齐 iClient3D 的观感（暗部压暗、亮部更饱和）。只改光源强度，不动材质与色调映射">
            <option value="default" selected>默认 (PBR)</option>
            <option value="supermap">supermap（对齐官方）</option>
          </select>
        </div>
        <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px;">
          <span style="color:#94a3b8; font-size:11.5px;">光照模式</span>
          <select id="optLightMode" class="form-select">
            <option value="headlamp" selected>头灯跟随 (Headlamp)</option>
            <option value="fixed">太阳方位固定 (Fixed)</option>
          </select>
        </div>
        <label class="rng">
          <span>主光强度</span>
          <input type="range" id="optLightMain" min="0" max="250" step="5" value="90" />
          <b id="lightMainVal">0.9</b>
        </label>
        <label class="rng">
          <span>环境光强度</span>
          <input type="range" id="optLightAmbient" min="0" max="200" step="5" value="80" />
          <b id="lightAmbientVal">0.8</b>
        </label>
        <label class="rng">
          <span>高度角 (仰角)</span>
          <input type="range" id="optLightAltitude" min="10" max="90" step="2" value="46" />
          <b id="lightAltitudeVal">46°</b>
        </label>
        <label class="rng">
          <span>方位角 (方向)</span>
          <input type="range" id="optLightAzimuth" min="0" max="360" step="5" value="29" />
          <b id="lightAzimuthVal">29°</b>
        </label>
        <div style="display: flex; align-items: center; justify-content: space-between; margin-top: 6px;">
          <span style="color:#94a3b8; font-size:11.5px;">光照颜色</span>
          <div style="display: flex; gap: 10px; align-items: center;">
            <label style="display: flex; align-items: center; gap: 4px; font-size: 11px; color: #94a3b8; cursor: pointer;">
              主光
              <input type="color" id="optLightMainColor" value="#ffffff" style="width:20px; height:20px; padding:0; border:none; border-radius:4px; cursor:pointer;" />
            </label>
            <label style="display: flex; align-items: center; gap: 4px; font-size: 11px; color: #94a3b8; cursor: pointer;">
              环境
              <input type="color" id="optLightAmbientColor" value="#ffffff" style="width:20px; height:20px; padding:0; border:none; border-radius:4px; cursor:pointer;" />
            </label>
          </div>
        </div>
        <label
          class="chk"
          title="金属度 / 粗糙度走 PBR 材质的共享 uniform（不改材质、不重编译着色器）。金属几乎没有漫反射，没有环境反射时会发黑——先勾上下面那一项"
        >
          <input type="checkbox" id="optPbrSurface" /> 金属质感（Metalness / Roughness）
        </label>
        <div id="wrapPbrSurface" style="display:none">
          <label class="rng" title="0 = 非金属（默认）。越高漫反射越少，金属感越强，同时越依赖环境反射">
            <span>金属度</span>
            <input type="range" id="optMetalness" min="0" max="100" step="1" value="0" />
            <b id="metalnessVal">0.00</b>
          </label>
          <label class="rng" title="越小越接近镜面（下限 0.04），越大越哑光。S3M 数据自身的值由 shininess 映射，常见 0.95">
            <span>粗糙度</span>
            <input type="range" id="optRoughness" min="4" max="100" step="1" value="95" />
            <b id="roughnessVal">0.95</b>
          </label>
          <label class="chk" title="内置天空渐变当环境反射（离线生成，不拉外部 HDR）。关掉时金属度会退回 0，否则整片会发黑">
            <input type="checkbox" id="optEnv" /> 环境反射（天空渐变）
          </label>
        </div>
      </section>

      <section>
        <h2>地形 (MapLibre Terrain)</h2>
        <label class="chk">
          <input type="checkbox" id="optTerrain" /> 开启真实地形（AWS Terrarium DEM）
        </label>
        <label class="rng">
          <span>垂直夸张</span>
          <input type="range" id="optExagg" min="1" max="5" step="0.5" value="1" />
          <b id="exaggVal">1×</b>
        </label>
        <label class="chk">
          <input type="checkbox" id="optTerrainShade" checked /> 地形阴影 (hillshade)
        </label>
        <label class="chk">
          <input type="checkbox" id="optTerrainSnap" checked /> 建筑贴地（自动对齐 DEM 高程）
        </label>
        <div id="terrainInfo" style="font-size:10.5px;color:#64748b;margin-top:4px;">
          未开启
        </div>
      </section>

      <section>
        <h2>模型遮罩</h2>
        <label
          class="chk"
          title="按数据集包围盒套一个半透明方罩。尺寸取 geoBounds 而不是已加载网格，LOD 变化时不会跟着抖"
        >
          <input type="checkbox" id="optCover" /> 罩住整个模型
        </label>
        <label class="rng">
          <span>罩高</span>
          <input type="range" id="optCoverHeight" min="20" max="600" step="10" value="200" />
          <b id="coverHeightVal">200m</b>
        </label>
        <label class="rng">
          <span>透明度</span>
          <input type="range" id="optCoverOpacity" min="4" max="60" step="2" value="16" />
          <b id="coverOpacityVal">16%</b>
        </label>
        <div id="coverInfo" style="font-size:10.5px;color:#64748b;margin-top:4px;">未开启</div>
      </section>

      <section>
        <h2>发光线框</h2>
        <label
          class="chk"
          title="选择性辉光：多尺度高斯光晕 + 色散 + HDR 白热芯 + 沿线流光，全部在立方体自己的片元里算，不接管上屏、不碰全局 bloom。开着动画时地图会持续重绘"
        >
          <input type="checkbox" id="optGlowCube" /> 发光线框立方体
        </label>
        <label class="chk" title="地面的一圈落光与扩散环。关掉可用来排查画面异常来自哪一层">
          <input type="checkbox" id="optGlowPool" checked /> 地面光池
        </label>
        <label
          class="chk"
          title="四个侧面的淡 fresnel 微光。只有从外部看才出现：相机在包围盒内部时会被 gl_FrontFacing 剔除；几何本身没有顶盖，不会盖住天空"
        >
          <input type="checkbox" id="optGlowShell" checked /> 内壁微光
        </label>
        <label class="rng" title="主色。光晕边缘的色散会围绕它展开">
          <span>主色</span>
          <input
            type="color"
            id="optGlowColor"
            value="#4ad8ff"
            style="width:36px;height:20px;border:none;background:transparent;padding:0;cursor:pointer;"
          />
          <b id="glowColorVal">#4ad8ff</b>
        </label>
        <label class="rng" title="立方体高度（米），只改 scale.z，不重建几何">
          <span>高度</span>
          <input type="range" id="optGlowHeight" min="20" max="600" step="10" value="450" />
          <b id="glowHeightVal">450m</b>
        </label>
        <label class="rng" title="辉光能量。0 时只剩一层很淡的芯线">
          <span>辉光</span>
          <input type="range" id="optGlowStrength" min="0" max="300" step="5" value="45" />
          <b id="glowStrengthVal">0.45</b>
        </label>
        <label class="rng" title="光晕宽度（屏幕像素，不随距离变细）">
          <span>光晕</span>
          <input type="range" id="optGlowHalo" min="8" max="80" step="2" value="14" />
          <b id="glowHaloVal">14px</b>
        </label>
        <label class="rng" title="沿线流光速度。0 = 停在原地，只剩呼吸">
          <span>流光</span>
          <input type="range" id="optGlowSpeed" min="0" max="100" step="2" value="8" />
          <b id="glowSpeedVal">0.08</b>
        </label>
        <label class="rng" title="色散：RGB 三层高斯用不同的 sigma，光晕边缘泛出冷暖色边。0 = 无色散">
          <span>色散</span>
          <input type="range" id="optGlowChroma" min="0" max="200" step="5" value="60" />
          <b id="glowChromaVal">0.60</b>
        </label>
        <div id="glowCubeInfo" style="font-size:10.5px;color:#64748b;margin-top:4px;">
          未开启
        </div>
      </section>

      <section>
        <h2>运动模糊</h2>
        <select
          id="optBlurMode"
          class="form-select"
          title="帧间残影在感知层面填补卡顿。afterimage 每帧只多做两次全屏混合，几乎零成本；velocity 按相机运动方向逐像素采样，贵一点。静止时两者都不产生拖影"
        >
          <option value="off" selected>
            关闭（默认）
          </option>
          <option value="afterimage">帧间残影 (afterimage)</option>
          <option value="velocity">方向模糊 (velocity)</option>
        </select>
        <div id="wrapBlurDamp" style="display:none">
          <label
            class="rng"
            title="上一帧在结果里保留多少。拖这个滑块会自动取消「按帧率自适应」—— 手动拖了就该听手动值"
          >
            <span>拖尾</span>
            <input type="range" id="optBlurDamp" min="0" max="98" step="1" value="60" />
            <b id="blurDampVal">0.60</b>
          </label>
          <label
            class="chk"
            title="damp = 0.55^(fps/60) 封顶 0.92：60fps ≈ 0.55、30fps ≈ 0.74、15fps ≈ 0.86。帧率越低洞越大，才需要更长的拖影去填"
          >
            <input type="checkbox" id="optBlurAuto" checked /> 按帧率自适应
          </label>
        </div>
        <div id="wrapBlurOffset" style="display:none">
          <label class="rng" title="速度向量的最大屏幕偏移，按绘图缓冲宽度的百分比计。调太大整屏拉丝">
            <span>拖影上限</span>
            <input type="range" id="optBlurMaxOffset" min="1" max="20" step="1" value="5" />
            <b id="blurMaxOffsetVal">5%</b>
          </label>
        </div>
        <div id="blurInfo" style="font-size:10.5px;color:#64748b;margin-top:4px;">关闭</div>
      </section>

      <section>
        <h2>后处理（presenter）</h2>
        <select
          id="optPostMode"
          class="form-select"
          title="用 setPresenter 接管「场景→屏幕」：场景先进 RT，再由示例自己合成回屏幕。底图不在 RT 里，所以只有 S3M 的模型被处理，地图和标注保持清晰"
        >
          <option value="off" selected>
            关闭（默认）
          </option>
          <option value="blur">高斯模糊 (blur)</option>
          <option value="glow">辉光 (bloom)</option>
        </select>
        <div id="wrapPostRadius" style="display:none">
          <label class="rng" title="模糊半径（像素）。改完会请求重绘 —— 静态画面不会自己再来一帧">
            <span>半径</span>
            <input type="range" id="optPostRadius" min="0" max="16" step="1" value="6" />
            <b id="postRadiusVal">6px</b>
          </label>
        </div>
        <div id="wrapPostGlow" style="display:none">
          <label class="rng" title="辉光叠加强度：原图 + 提取出的亮部 × 强度。0 = 看不出效果">
            <span>强度</span>
            <input type="range" id="optPostStrength" min="0" max="30" step="1" value="15" />
            <b id="postStrengthVal">1.50</b>
          </label>
          <label
            class="rng"
            title="亮度阈值：低于它的像素不参与发光。比的是线性空间的绝对亮度（不是屏幕观感值），普通立面常在 0.2~0.5，所以默认只要 0.25；调到 0.7 以上经常一粒都不发光"
          >
            <span>阈值</span>
            <input type="range" id="optPostThreshold" min="0" max="150" step="5" value="25" />
            <b id="postThresholdVal">0.25</b>
          </label>
        </div>
        <div id="postInfo" style="font-size:10.5px;color:#64748b;margin-top:4px;">关闭</div>
      </section>

      <section>
        <h2>环境与投影</h2>
        <label class="chk">
          <input type="checkbox" id="optUnderground" /> 地下透视模式（半透明地表）
        </label>
        <label
          class="chk"
          title="把物理地表当深度遮挡源：地面以下的几何被真正切掉。不需要 DEM 地形，与地下透视互相独立"
        >
          <input type="checkbox" id="optGroundOcclude" /> 地表遮挡（切掉地面以下）
        </label>
        <label class="chk">
          <input type="checkbox" id="optHideBasemap" /> 隐藏地图底图
        </label>
        <label
          class="chk"
          title="叠加矢量瓦片并把 building 层画成 fill-extrusion，用来看 3D 建筑与 S3M 精模同屏的效果"
        >
          <input type="checkbox" id="optVector" /> 矢量底图 + 3D 建筑（MVT）
        </label>
        <input
          type="text"
          id="optVectorUrl"
          placeholder="TileJSON 或 {z}/{x}/{y} 模板，留空用 OpenFreeMap"
          title="矢量瓦片源。免费全球源都在境外，慢的话可以填 MapTiler / 自建 PMTiles / iServer 的地址"
          style="width:100%;margin:-2px 0 6px;font-size:11px"
        />
        <label class="chk" title="只把 S3M 层换成正交：底图仍走 MapLibre 的透视投影，两者差 ≈ 楼高/相机距，所以会把底图退出">
          <input type="checkbox" id="optOrtho" /> 正交 · 仅模型
        </label>
        <label
          class="chk"
          title="接管 MapLibre 的投影矩阵，底图 / 地形 / 标记与模型共用同一个正交相机，底图不必退出。beta，视角不自然，适合俯视"
        >
          <input type="checkbox" id="optOrthoGlobal" /> 正交 · 全局（beta）
        </label>
      </section>
    </>
  );
}

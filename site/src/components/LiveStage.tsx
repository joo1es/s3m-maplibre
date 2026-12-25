import { For, Show, createMemo, createSignal, onCleanup, onMount } from 'solid-js';
import { highlightCode } from '../lib/highlightTs';

const isBrowser = typeof window !== 'undefined' && typeof document !== 'undefined';

export type LiveStagePreset = 'hero' | 'styling' | 'picking' | 'animation' | 'analysis' | 'projection';

interface PickInfo {
  smid: number | null;
  height: number | null;
  floors: number | null;
  triangles?: number | null;
}

const STYLE_MODES = [
  { id: 1, key: 'STYLE.TEXTURE', label: '原色' },
  { id: 0, key: 'STYLE.WHITE', label: '白模' },
  { id: 3, key: 'STYLE.HEIGHT', label: '高度' },
  { id: 4, key: 'STYLE.FLOORS', label: '楼层' },
  { id: 5, key: 'STYLE.BATCH', label: '单体' },
  { id: 7, key: 'STYLE.TOP_SIDE', label: '顶/侧' },
  { id: 6, key: 'STYLE.DYNAMIC', label: '扫描' },
] as const;

const EDGE_MODES = [
  { id: false as const, code: 'false', label: '无' },
  { id: 'gpu' as const, code: "'gpu'", label: 'GPU' },
  { id: 'line' as const, code: "'line'", label: '折边' },
  { id: 'hull' as const, code: "'hull'", label: '轮廓' },
] as const;

const ANIM_MODES = [
  { id: 1, key: 'STYLE.TEXTURE', label: '原色' },
  { id: 3, key: 'STYLE.HEIGHT', label: '高度' },
  { id: 4, key: 'STYLE.FLOORS', label: '楼层' },
  { id: 6, key: 'STYLE.DYNAMIC', label: '动态扫描' },
] as const;

/**
 * 嵌入式实时 3D 沙盒（覆盖首页 + 全部 5 篇进阶专题页）：
 * - hero：纯画布 + 右上极简浮钮 + 底部单行切换；
 * - styling / picking / animation / analysis / projection：
 *   304px 左右分栏（左 3D 视口 + 右「调节 / 代码」切换面板），实时双向 postMessage 驱动真实引擎能力。
 */
export default function LiveStage(props: {
  preset: LiveStagePreset;
  demoHref: string;
}) {
  const [heroTab, setHeroTab] = createSignal<'live' | 'code'>('live');
  const [sideTab, setSideTab] = createSignal<'ctrl' | 'code'>('ctrl');
  const [mode, setMode] = createSignal<number>(1);
  const [edges, setEdges] = createSignal<false | 'gpu' | 'line' | 'hull'>(false);
  const [projection, setProjection] = createSignal<'perspective' | 'orthographic'>('perspective');
  const [azimuth, setAzimuth] = createSignal<number>(150);
  // animation states
  const [opacity, setOpacity] = createSignal<number>(1);
  const [springUp, setSpringUp] = createSignal<boolean>(false);
  const [orbitOn, setOrbitOn] = createSignal<boolean>(false);
  // picking states
  const [pickAction, setPickAction] = createSignal<'none' | 'highlight' | 'lift' | 'fade'>('none');
  // analysis / post / overlay states
  const [postMode, setPostMode] = createSignal<'off' | 'bloom' | 'blur'>('off');
  const [coverOn, setCoverOn] = createSignal<boolean>(false);
  const [glowOn, setGlowOn] = createSignal<boolean>(false);
  const [clipOn, setClipOn] = createSignal<boolean>(false);
  const [clipHeight, setClipHeight] = createSignal<number>(120);
  // projection / camera states
  const [depthMode, setDepthMode] = createSignal<'scene' | 'clear'>('scene');
  const [nearScale, setNearScale] = createSignal<number>(1);
  const [closeUp, setCloseUp] = createSignal<boolean>(false);

  const [pick, setPick] = createSignal<PickInfo | null>(null);
  const [copied, setCopied] = createSignal(false);
  let frameRef: HTMLIFrameElement | undefined;

  const isDocSplit = () => props.preset !== 'hero';

  const getTheme = () =>
    isBrowser && document.documentElement.classList.contains('dark') ? 'dark' : 'light';

  const embedSrc = () => {
    const cam = props.preset === 'hero' ? 'zoom=15.55&padTop=136' : 'zoom=15.25&padTop=108';
    return `${props.demoHref}?embed=1&basemap=openmaptiles&compressAttrs=1&pickCache=32&${cam}&theme=${getTheme()}`;
  };

  const sendCmd = (payload: Record<string, unknown>) => {
    try {
      frameRef?.contentWindow?.postMessage({ type: 's3m:cmd', ...payload }, '*');
    } catch {
      /* noop */
    }
  };

  if (isBrowser) {
    onMount(() => {
      const onMsg = (ev: MessageEvent) => {
        if (ev.source !== frameRef?.contentWindow) return;
        const data = ev.data;
        if (!data || typeof data !== 'object') return;
        if (data.type === 's3m:ready') {
          sendCmd({ cmd: 'setTheme', theme: getTheme() });
        } else if (data.type === 's3m:pick') {
          setPick((data.hit as PickInfo | null) ?? null);
        }
      };
      window.addEventListener('message', onMsg);

      const mo = new MutationObserver(() => {
        sendCmd({ cmd: 'setTheme', theme: getTheme() });
      });
      mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });

      onCleanup(() => {
        window.removeEventListener('message', onMsg);
        mo.disconnect();
      });
    });
  }

  const applyMode = (nextMode: number, fade = false) => {
    setMode(nextMode);
    if (fade) {
      sendCmd({ cmd: 'setMode', mode: nextMode, opts: { duration: 420, dim: 0.25 } });
    } else {
      sendCmd({ cmd: 'setStyle', patch: { mode: nextMode } });
    }
  };

  const applyEdges = (nextEdges: false | 'gpu' | 'line' | 'hull') => {
    setEdges(nextEdges);
    sendCmd({ cmd: 'setEdges', edges: nextEdges });
  };

  const applyProjection = (nextProj: 'perspective' | 'orthographic') => {
    setProjection(nextProj);
    sendCmd({ cmd: 'setProjection', projection: nextProj, transition: { duration: 520, easing: 'easeInOutCubic' } });
  };

  const applyAzimuth = (deg: number) => {
    setAzimuth(deg);
    sendCmd({ cmd: 'setLight', light: { mode: 'fixed', azimuth: deg, altitude: 50 } });
  };

  const applyOpacity = (v: number) => {
    setOpacity(v);
    sendCmd({ cmd: 'setStyle', patch: { opacity: v }, transition: { duration: 550, easing: 'easeInOutCubic' } });
  };

  const toggleSpring = () => {
    const next = !springUp();
    setSpringUp(next);
    sendCmd({ cmd: 'animateSampleFeature', smid: pick()?.smid ?? undefined, elevated: next });
  };

  const toggleOrbit = () => {
    const next = !orbitOn();
    setOrbitOn(next);
    sendCmd({ cmd: 'setOrbit', enabled: next });
  };

  const applyPickStyle = (kind: 'none' | 'highlight' | 'lift' | 'fade') => {
    setPickAction(kind);
    if (kind === 'none') {
      sendCmd({ cmd: 'styleFeature', reset: true });
      return;
    }
    const style =
      kind === 'highlight'
        ? { color: '#f97316', elevation: 0, opacity: 1 }
        : kind === 'lift'
          ? { color: '#2563eb', elevation: 30, opacity: 1 }
          : { opacity: 0.28, elevation: 0 };
    sendCmd({ cmd: 'styleFeature', smid: pick()?.smid ?? undefined, style });
  };

  const applyPost = (next: 'off' | 'bloom' | 'blur') => {
    setPostMode(next);
    sendCmd({ cmd: 'setPost', mode: next });
  };

  const toggleCover = () => {
    const next = !coverOn();
    setCoverOn(next);
    sendCmd({ cmd: 'setOverlay', cover: next });
  };

  const toggleGlow = () => {
    const next = !glowOn();
    setGlowOn(next);
    sendCmd({ cmd: 'setOverlay', glow: next });
  };

  const applyClip = (enabled: boolean, h = clipHeight()) => {
    setClipOn(enabled);
    setClipHeight(h);
    sendCmd({ cmd: 'setClip', height: enabled ? h : null });
  };

  const applyDepth = (m: 'scene' | 'clear') => {
    setDepthMode(m);
    sendCmd({ cmd: 'setDepthMode', mode: m });
  };

  const applyNear = (scale: number) => {
    setNearScale(scale);
    sendCmd({ cmd: 'setNearPlaneScale', scale });
  };

  const toggleCloseUp = () => {
    const next = !closeUp();
    setCloseUp(next);
    sendCmd({ cmd: 'flyCloseUp', close: next });
  };

  const generatedCode = createMemo(() => {
    const modeEntry = STYLE_MODES.find((m) => m.id === mode()) ?? STYLE_MODES[0];
    const edgeEntry = EDGE_MODES.find((e) => e.id === edges()) ?? EDGE_MODES[0];

    if (props.preset === 'picking') {
      const smid = pick()?.smid ?? 1042;
      const actionLine =
        pickAction() === 'highlight'
          ? `layer.setFeatureStyle(${smid}, { color: '#f97316' });`
          : pickAction() === 'lift'
            ? `layer.setFeatureStyle(${smid}, { color: '#2563eb', elevation: 30 });`
            : pickAction() === 'fade'
              ? `layer.setFeatureStyle(${smid}, { opacity: 0.28 });`
              : `layer.clearFeatureStyles();`;
      return `layer.setPickCacheSize(32);

map.on('click', (e) => {
  const hit = layer.pickFromEvent(e);
  if (hit) layer.select(hit);
});

${actionLine}`;
    }

    if (props.preset === 'animation') {
      const lines = [
        `import { STYLE } from 's3m-maplibre';`,
        ``,
        `// 着色平滑压暗过渡（fade-through）`,
        `await layer.setMode(${modeEntry.key}, { duration: 420, dim: 0.25 });`,
        `layer.setStyle({ opacity: ${opacity()} }, { duration: 550 });`,
      ];
      if (springUp()) {
        const smid = pick()?.smid ?? 1042;
        lines.push(
          `layer.animateFeature(${smid}, { elevation: 32, color: '#2563eb' }, {`,
          `  spring: { stiffness: 180, damping: 16 },`,
          `});`,
        );
      }
      return lines.join('\n');
    }

    if (props.preset === 'analysis') {
      const lines: string[] = [];
      if (postMode() !== 'off') {
        lines.push(
          `// 后处理接管（只作用于 S3M，底图保持锐利）`,
          `layer.setPresenter(createPostPresenter(layer, { mode: '${postMode()}' }).presenter);`,
        );
      } else {
        lines.push(`layer.setPresenter(null);`);
      }
      if (clipOn()) {
        lines.push(
          `layer.setClipping({`,
          `  type: 'plane',`,
          `  point: [0, 0, ${clipHeight()}],`,
          `  normal: [0, 0, -1],`,
          `});`,
        );
      } else {
        lines.push(`layer.setClipping(null);`);
      }
      if (coverOn() || glowOn()) {
        lines.push(`// 三维覆盖物共享 S3M 深度缓冲与正交投影`);
        lines.push(`const handle = layer.overlay.add({ anchor, object });`);
      }
      return lines.join('\n');
    }

    if (props.preset === 'projection') {
      return `layer.setProjection('${projection()}', {
  duration: 520,
  easing: 'easeInOutCubic',
});
layer.setDepthMode('${depthMode()}');
layer.setNearPlaneScale(${nearScale()});`;
    }

    if (props.preset === 'styling') {
      return `import { STYLE } from 's3m-maplibre';

layer.setStyle({
  mode: ${modeEntry.key},
  shading: 'flat',
});
layer.setEdges(${edgeEntry.code});
layer.setLight({
  mode: 'fixed',
  azimuth: ${azimuth()},
  altitude: 50,
});`;
    }

    const extra: string[] = [];
    if (edges()) extra.push(`  layer.setEdges(${edgeEntry.code});`);
    if (projection() === 'orthographic') {
      extra.push(`  layer.setProjection('orthographic', { duration: 520 });`);
    }
    return `import maplibregl from 'maplibre-gl';
import { S3MLayer, STYLE } from 's3m-maplibre';

const map = new maplibregl.Map({
  container: 'map',
  style: 'https://tiles.openfreemap.org/styles/positron',
  center: [116.458, 39.914],
  zoom: 16,
  pitch: 55,
});

map.on('load', async () => {
  const layer = new S3MLayer({
    id: 'cbd',
    compressAttributes: true,
    pickCacheSize: 32,
    style: { mode: ${modeEntry.key}, shading: 'flat' },
  });
  map.addLayer(layer);
${extra.length ? extra.join('\n') + '\n' : ''}  await layer.addDataset({
    id: 'building',
    configUrl: './data/CBD/cbd.scp',
    nonBlockingInit: true,
  });
});`;
  });

  const highlightedHtml = createMemo(() => highlightCode(generatedCode()));

  const copyCode = async () => {
    try {
      await navigator.clipboard.writeText(generatedCode());
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      /* noop */
    }
  };

  return (
    <div class={`live-stage live-stage-${props.preset}`} classList={{ 'live-stage-split': isDocSplit() }}>
      <div class="live-stage-canvas-col">
        <div class="live-viewport-wrap" classList={{ hidden: props.preset === 'hero' && heroTab() === 'code' }}>
          <iframe
            ref={frameRef}
            class="live-iframe"
            src={embedSrc()}
            title="S3M 实时三维预览"
            loading={props.preset === 'hero' ? 'eager' : 'lazy'}
          />

          <div class="live-float-tools">
            <Show when={props.preset === 'hero'}>
              <button type="button" class="live-float-btn" onClick={() => setHeroTab('code')}>
                代码
              </button>
            </Show>
            <button
              type="button"
              class="live-float-btn"
              onClick={() => {
                setOrbitOn(false);
                setCloseUp(false);
                sendCmd({ cmd: 'resetCamera' });
              }}
              title="重置视角"
            >
              重置
            </button>
            <a class="live-float-btn" href={props.demoHref} target="_blank" rel="noreferrer" title="打开完整演示">
              ↗
            </a>
          </div>

          <Show when={pick()}>
            {(hit) => (
              <div class="live-pick-strip">
                <strong>SMID {hit().smid ?? '—'}</strong>
                <Show when={hit().height != null}>
                  <span>{Number(hit().height).toFixed(1)} m</span>
                </Show>
                <Show when={hit().floors != null}>
                  <span>{hit().floors}F</span>
                </Show>
              </div>
            )}
          </Show>
        </div>

        <Show when={props.preset === 'hero' && heroTab() === 'code'}>
          <div class="live-code-panel">
            <div class="live-code-bar">
              <span>quick-start.ts</span>
              <div class="live-code-bar-actions">
                <button type="button" class="live-copy-btn" onClick={copyCode}>
                  {copied() ? '已复制' : '复制'}
                </button>
                <button type="button" class="live-copy-btn" onClick={() => setHeroTab('live')}>
                  返回 3D
                </button>
              </div>
            </div>
            <pre class="live-code-pre"><code innerHTML={highlightedHtml()} /></pre>
          </div>
        </Show>

        <Show when={props.preset === 'hero'}>
          <div class="live-hero-bar">
            <div class="live-btn-group">
              <button
                type="button"
                class="seg-btn"
                classList={{ active: mode() === 1 && !edges() && projection() === 'perspective' }}
                onClick={() => {
                  applyMode(1);
                  applyEdges(false);
                  applyProjection('perspective');
                }}
              >
                原色
              </button>
              <button type="button" class="seg-btn" classList={{ active: mode() === 0 }} onClick={() => applyMode(0)}>
                白模
              </button>
              <button type="button" class="seg-btn" classList={{ active: mode() === 3 }} onClick={() => applyMode(3)}>
                高度
              </button>
              <button
                type="button"
                class="seg-btn"
                classList={{ active: edges() === 'gpu' }}
                onClick={() => applyEdges(edges() === 'gpu' ? false : 'gpu')}
              >
                描边
              </button>
              <button
                type="button"
                class="seg-btn"
                classList={{ active: projection() === 'orthographic' }}
                onClick={() => applyProjection(projection() === 'orthographic' ? 'perspective' : 'orthographic')}
              >
                正交
              </button>
            </div>
            <span class="live-hero-hint">拖拽旋转 · 点击拾取</span>
          </div>
        </Show>
      </div>

      {/* 专题页右侧紧凑检查器 */}
      <Show when={isDocSplit()}>
        <div class="live-inspector">
          <div class="live-inspector-head">
            <div class="live-tab-switch" role="tablist">
              <button
                type="button"
                class="live-tab-btn"
                classList={{ active: sideTab() === 'ctrl' }}
                onClick={() => setSideTab('ctrl')}
              >
                调节
              </button>
              <button
                type="button"
                class="live-tab-btn"
                classList={{ active: sideTab() === 'code' }}
                onClick={() => setSideTab('code')}
              >
                代码
              </button>
            </div>
            <button type="button" class="live-copy-btn" onClick={copyCode}>
              {copied() ? '已复制' : '复制代码'}
            </button>
          </div>

          <Show
            when={sideTab() === 'ctrl'}
            fallback={<pre class="live-code-pre live-inspector-code"><code innerHTML={highlightedHtml()} /></pre>}
          >
            <div class="live-inspector-body">
              <Show when={props.preset === 'styling'}>
                <div class="live-field">
                  <div class="live-field-label">着色模式</div>
                  <div class="live-btn-group">
                    <For each={STYLE_MODES}>
                      {(m) => (
                        <button type="button" class="seg-btn" classList={{ active: mode() === m.id }} onClick={() => applyMode(m.id)}>
                          {m.label}
                        </button>
                      )}
                    </For>
                  </div>
                </div>
                <div class="live-field">
                  <div class="live-field-label">棱线画法</div>
                  <div class="live-btn-group">
                    <For each={EDGE_MODES}>
                      {(e) => (
                        <button type="button" class="seg-btn" classList={{ active: edges() === e.id }} onClick={() => applyEdges(e.id)}>
                          {e.label}
                        </button>
                      )}
                    </For>
                  </div>
                </div>
                <div class="live-field">
                  <div class="live-field-label">
                    <span>太阳方位</span>
                    <span class="live-field-val">{azimuth()}°</span>
                  </div>
                  <input
                    type="range"
                    class="live-slider"
                    min="0"
                    max="360"
                    value={azimuth()}
                    onInput={(e) => applyAzimuth(Number(e.currentTarget.value))}
                  />
                </div>
              </Show>

              <Show when={props.preset === 'picking'}>
                <div class="live-field">
                  <div class="live-field-label">当前命中单体</div>
                  <div class="live-pick-card">
                    <Show
                      when={pick()}
                      fallback={<span class="live-field-note">点击左侧任意建筑查看 SMID、高度与层数</span>}
                    >
                      {(h) => (
                        <>
                          <code>SMID {h().smid ?? '—'}</code>
                          <span>
                            {h().height != null ? `${Number(h().height).toFixed(1)} m` : '—'} ·{' '}
                            {h().floors != null ? `约 ${h().floors} 层` : '—'}
                          </span>
                        </>
                      )}
                    </Show>
                  </div>
                </div>
                <div class="live-field">
                  <div class="live-field-label">单体样式覆写</div>
                  <div class="live-btn-group">
                    <button type="button" class="seg-btn" classList={{ active: pickAction() === 'highlight' }} onClick={() => applyPickStyle('highlight')}>
                      标橙高亮
                    </button>
                    <button type="button" class="seg-btn" classList={{ active: pickAction() === 'lift' }} onClick={() => applyPickStyle('lift')}>
                      抬升 30m
                    </button>
                    <button type="button" class="seg-btn" classList={{ active: pickAction() === 'fade' }} onClick={() => applyPickStyle('fade')}>
                      半透明
                    </button>
                    <button type="button" class="seg-btn" classList={{ active: pickAction() === 'none' }} onClick={() => applyPickStyle('none')}>
                      重置
                    </button>
                  </div>
                </div>
              </Show>

              <Show when={props.preset === 'animation'}>
                <div class="live-field">
                  <div class="live-field-label">模式平滑过渡（setMode）</div>
                  <div class="live-btn-group">
                    <For each={ANIM_MODES}>
                      {(m) => (
                        <button type="button" class="seg-btn" classList={{ active: mode() === m.id }} onClick={() => applyMode(m.id, true)}>
                          {m.label}
                        </button>
                      )}
                    </For>
                  </div>
                </div>
                <div class="live-field">
                  <div class="live-field-label">标量插值 · 透明度</div>
                  <div class="live-btn-group">
                    <button type="button" class="seg-btn" classList={{ active: opacity() === 1 }} onClick={() => applyOpacity(1)}>
                      100%
                    </button>
                    <button type="button" class="seg-btn" classList={{ active: opacity() === 0.55 }} onClick={() => applyOpacity(0.55)}>
                      55% 渐变
                    </button>
                  </div>
                </div>
                <div class="live-field">
                  <div class="live-field-label">物理弹簧与镜头巡游</div>
                  <div class="live-btn-group">
                    <button type="button" class="seg-btn" classList={{ active: springUp() }} onClick={toggleSpring}>
                      {springUp() ? '弹簧复位' : '单体弹簧弹出'}
                    </button>
                    <button type="button" class="seg-btn" classList={{ active: orbitOn() }} onClick={toggleOrbit}>
                      {orbitOn() ? '停止环绕' : '相机环绕'}
                    </button>
                  </div>
                </div>
              </Show>

              <Show when={props.preset === 'analysis'}>
                <div class="live-field">
                  <div class="live-field-label">后处理（仅作用于 S3M）</div>
                  <div class="live-btn-group">
                    <button type="button" class="seg-btn" classList={{ active: postMode() === 'off' }} onClick={() => applyPost('off')}>
                      关闭
                    </button>
                    <button type="button" class="seg-btn" classList={{ active: postMode() === 'bloom' }} onClick={() => applyPost('bloom')}>
                      辉光 Bloom
                    </button>
                    <button type="button" class="seg-btn" classList={{ active: postMode() === 'blur' }} onClick={() => applyPost('blur')}>
                      高斯模糊
                    </button>
                  </div>
                </div>
                <div class="live-field">
                  <div class="live-field-label">三维覆盖物（Overlay）</div>
                  <div class="live-btn-group">
                    <button type="button" class="seg-btn" classList={{ active: coverOn() }} onClick={toggleCover}>
                      范围罩
                    </button>
                    <button type="button" class="seg-btn" classList={{ active: glowOn() }} onClick={toggleGlow}>
                      发光线框
                    </button>
                  </div>
                </div>
                <div class="live-field">
                  <div class="live-field-label">
                    <span>水平剖切</span>
                    <button
                      type="button"
                      class="live-inline-toggle"
                      onClick={() => applyClip(!clipOn())}
                    >
                      {clipOn() ? `${clipHeight()} m（点击关闭）` : '点击开启'}
                    </button>
                  </div>
                  <input
                    type="range"
                    class="live-slider"
                    min="20"
                    max="240"
                    value={clipHeight()}
                    onInput={(e) => applyClip(true, Number(e.currentTarget.value))}
                  />
                </div>
              </Show>

              <Show when={props.preset === 'projection'}>
                <div class="live-field">
                  <div class="live-field-label">投影模式</div>
                  <div class="live-btn-group">
                    <button type="button" class="seg-btn" classList={{ active: projection() === 'perspective' }} onClick={() => applyProjection('perspective')}>
                      透视 Perspective
                    </button>
                    <button type="button" class="seg-btn" classList={{ active: projection() === 'orthographic' }} onClick={() => applyProjection('orthographic')}>
                      正交 Orthographic
                    </button>
                  </div>
                </div>
                <div class="live-field">
                  <div class="live-field-label">深度缓冲策略</div>
                  <div class="live-btn-group">
                    <button type="button" class="seg-btn" classList={{ active: depthMode() === 'scene' }} onClick={() => applyDepth('scene')}>
                      scene（保留）
                    </button>
                    <button type="button" class="seg-btn" classList={{ active: depthMode() === 'clear' }} onClick={() => applyDepth('clear')}>
                      clear（清空）
                    </button>
                  </div>
                </div>
                <div class="live-field">
                  <div class="live-field-label">近裁剪面（贴脸防裁切）</div>
                  <div class="live-btn-group">
                    <button type="button" class="seg-btn" classList={{ active: nearScale() === 1 }} onClick={() => applyNear(1)}>
                      默认 1.0
                    </button>
                    <button type="button" class="seg-btn" classList={{ active: nearScale() === 0.1 }} onClick={() => applyNear(0.1)}>
                      贴近 0.1
                    </button>
                    <button type="button" class="seg-btn" classList={{ active: closeUp() }} onClick={toggleCloseUp}>
                      {closeUp() ? '退回全景' : '贴近立面'}
                    </button>
                  </div>
                </div>
              </Show>
            </div>
          </Show>
        </div>
      </Show>
    </div>
  );
}

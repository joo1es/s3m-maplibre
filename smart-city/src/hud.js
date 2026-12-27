/**
 * HUD：极简数字孪生工作台界面。
 *
 * 所有按钮都绑定到真实内核能力：
 * - 顶部：4 个精选机位切换、可选自动巡游、3 套光照氛围、面板收起
 * - 右侧：着色模式、限高剖切滑块、覆盖物/后处理开关、7 个数据集图层开关
 * - 左下：实时性能与内存遥测（FPS / 瓦片 / 三角面 / 显存 / JS 堆）
 * - 左上：GPU 单体拾取属性卡
 */
import { VIEWPOINTS, ATMOSPHERES, SHADING_MODES, OVERLAY_TOGGLES, DATASETS, CITY } from './config.js';

const $ = (id) => document.getElementById(id);
const fmtNum = (n) => (n >= 10000 ? `${(n / 10000).toFixed(1)}万` : Math.round(n ?? 0).toLocaleString('zh-CN'));
const fmtMB = (mb) => (mb == null || !Number.isFinite(mb) ? '—' : `${Math.round(mb)}M`);

const ICON_PLAY = '<path d="M5 3.2 L12.5 8 L5 12.8 Z" fill="currentColor" />';
const ICON_PAUSE = '<path d="M4 3.2 H6.8 V12.8 H4 Z M9.2 3.2 H12 V12.8 H9.2 Z" fill="currentColor" />';

export class Hud {
  constructor(handlers) {
    this.h = handlers;
    this.fpsHistory = new Array(56).fill(0);
    this._panelOpen = true;
    this._build();
    this._bind();
  }

  _build() {
    $('viewpoints').innerHTML = VIEWPOINTS.map(
      (v, i) => `<button class="seg-btn${i === 0 ? ' active' : ''}" data-vp="${v.id}" type="button">${v.label}</button>`
    ).join('');

    $('atmospheres').innerHTML = ATMOSPHERES.map(
      (a, i) => `<button class="seg-btn${i === 0 ? ' active' : ''}" data-atm="${a.id}" type="button">${a.label}</button>`
    ).join('');

    $('shadingModes').innerHTML = SHADING_MODES.map(
      (m, i) => `<button class="chip-btn${i === 0 ? ' active' : ''}" data-mode="${m.id}" type="button">${m.label}</button>`
    ).join('');

    $('overlayToggles').innerHTML = OVERLAY_TOGGLES.map(
      (o) => `<button class="chip-btn" data-ov="${o.id}" type="button">${o.label}</button>`
    ).join('');

    $('datasetList').innerHTML = DATASETS.map(
      (d) => `<div class="layer-row" data-ds="${d.id}" role="switch" aria-checked="true" tabindex="0">
        <span class="layer-left"><i class="layer-dot" style="background:${d.accent}"></i><span>${d.label}</span></span>
        <span class="layer-sw"></span>
      </div>`
    ).join('');
  }

  _bind() {
    $('viewpoints').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-vp]');
      if (btn) this.h.onViewpoint?.(btn.dataset.vp);
    });

    $('btnTour').addEventListener('click', () => this.h.onTourToggle?.());

    $('atmospheres').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-atm]');
      if (btn) this.h.onAtmosphere?.(btn.dataset.atm);
    });

    $('btnTogglePanel').addEventListener('click', () => this.togglePanel());

    $('shadingModes').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-mode]');
      if (btn) this.h.onShadingMode?.(btn.dataset.mode);
    });

    const slider = $('heightSlider');
    slider.addEventListener('input', () => {
      const v = Number(slider.value);
      this.setHeightValue(v);
      this.h.onHeightFilter?.(v >= CITY.maxHeight ? null : v);
    });
    $('btnResetHeight').addEventListener('click', () => {
      slider.value = String(CITY.maxHeight);
      this.setHeightValue(CITY.maxHeight);
      this.h.onHeightFilter?.(null);
    });

    $('overlayToggles').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-ov]');
      if (!btn) return;
      const next = !btn.classList.contains('active');
      btn.classList.toggle('active', next);
      this.h.onOverlayToggle?.(btn.dataset.ov, next);
    });

    $('datasetList').addEventListener('click', (e) => {
      const row = e.target.closest('[data-ds]');
      if (!row) return;
      const next = row.classList.contains('off');
      row.classList.toggle('off', !next);
      row.setAttribute('aria-checked', String(next));
      this._updateDatasetCount();
      this.h.onDatasetToggle?.(row.dataset.ds, next);
    });

    $('telemetryToggle').addEventListener('click', () => {
      $('telemetry').classList.toggle('open');
    });

    $('featureCard').addEventListener('click', (e) => {
      if (e.target.dataset.close !== undefined) {
        this.hideFeature();
        this.h.onClearPick?.();
      }
    });

    window.addEventListener('keydown', (e) => {
      if (e.target.tagName === 'INPUT') return;
      if (e.code === 'Space') { e.preventDefault(); this.h.onTourToggle?.(); }
      else if (e.key.toLowerCase() === 'h') this.togglePanel();
      else if (e.key >= '1' && e.key <= '4') {
        const vp = VIEWPOINTS[Number(e.key) - 1];
        if (vp) this.h.onViewpoint?.(vp.id);
      }
    });
  }

  _updateDatasetCount() {
    const off = document.querySelectorAll('.layer-row.off').length;
    $('datasetCount').textContent = `${DATASETS.length - off}/${DATASETS.length}`;
  }

  togglePanel(force) {
    this._panelOpen = typeof force === 'boolean' ? force : !this._panelOpen;
    $('inspector').classList.toggle('collapsed', !this._panelOpen);
    $('btnTogglePanel').classList.toggle('active', this._panelOpen);
  }

  setViewpoint(id) {
    document.querySelectorAll('[data-vp]').forEach((el) => {
      el.classList.toggle('active', el.dataset.vp === id);
    });
    const vp = VIEWPOINTS.find((v) => v.id === id);
    if (vp) {
      $('viewTitle').textContent = vp.label;
      $('viewSub').textContent = vp.subtitle;
    }
  }

  setTouring(on) {
    $('btnTour').classList.toggle('active', on);
    $('tourIcon').innerHTML = on ? ICON_PAUSE : ICON_PLAY;
    $('tourText').textContent = on ? '停止巡游' : '巡游';
  }

  setAtmosphere(id) {
    document.querySelectorAll('[data-atm]').forEach((el) => {
      el.classList.toggle('active', el.dataset.atm === id);
    });
  }

  setShadingMode(id) {
    document.querySelectorAll('[data-mode]').forEach((el) => {
      el.classList.toggle('active', el.dataset.mode === id);
    });
    const m = SHADING_MODES.find((x) => x.id === id);
    if (m) $('modeBadge').textContent = m.label;
  }

  setHeightValue(v) {
    $('heightVal').textContent = v >= CITY.maxHeight ? '全部显示' : `≤ ${Math.round(v)} m`;
  }

  setOverlayState(id, on) {
    const btn = document.querySelector(`[data-ov="${id}"]`);
    if (btn) btn.classList.toggle('active', on);
  }

  setStats(s) {
    $('m-fps').textContent = s.fps ? Math.round(s.fps) : '—';
    const cpuEl = $('m-cpu');
    if (cpuEl) {
      const ms = s.frameCostMs;
      cpuEl.textContent = typeof ms === 'number' && Number.isFinite(ms) ? `${ms.toFixed(1)}ms` : '—';
      cpuEl.style.color = ms > 13 ? '#f87171' : ms > 9 ? '#fbbf24' : '';
    }
    $('m-tiles').textContent = fmtNum(s.tiles);
    $('m-tris').textContent = fmtNum(s.triangles);
    $('m-vram').textContent = fmtMB(s.vramMB);
    $('m-heap').textContent = fmtMB(s.heapMB);
    $('m-draws').textContent = fmtNum(s.drawCalls);
    $('m-textures').textContent = fmtNum(s.textures);
    $('m-programs').textContent = fmtNum(s.programs);
    $('m-meshes').textContent = fmtNum(s.meshes);
    const p95El = $('m-cpu-p95');
    if (p95El) {
      const p95 = s.p95FrameCostMs;
      p95El.textContent = typeof p95 === 'number' && Number.isFinite(p95) ? `${p95.toFixed(1)}ms` : '—';
      p95El.style.color = p95 > 13 ? '#f87171' : p95 > 9 ? '#fbbf24' : '';
    }
    const softEl = $('m-soft-commits');
    if (softEl) softEl.textContent = fmtNum(s.softCommits ?? 0);
    const heldEl = $('m-held');
    if (heldEl) heldEl.textContent = fmtNum(s.heldCommits ?? 0);
    const backoffEl = $('m-backoff');
    if (backoffEl) {
      const cnt = s.backoffCount ?? 0;
      backoffEl.textContent = s.backoffActive ? `降载中 (${cnt})` : cnt > 0 ? `正常 (触发${cnt}次)` : '正常';
      backoffEl.style.color = s.backoffActive ? '#f87171' : '#34d399';
    }
  }

  pushFps(fps) {
    this.fpsHistory.push(fps || 0);
    if (this.fpsHistory.length > 56) this.fpsHistory.shift();
    if ($('telemetry').classList.contains('open')) this._drawSpark();
  }

  _drawSpark() {
    const c = $('fpsSpark');
    const ctx = c.getContext('2d');
    const w = c.width;
    const h = c.height;
    ctx.clearRect(0, 0, w, h);

    const data = this.fpsHistory;
    const max = 70;
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, 'rgba(56, 189, 248, 0.32)');
    grad.addColorStop(1, 'rgba(56, 189, 248, 0)');

    ctx.beginPath();
    data.forEach((v, i) => {
      const x = (i / (data.length - 1)) * w;
      const y = h - (Math.min(v, max) / max) * h;
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    });
    ctx.lineTo(w, h);
    ctx.lineTo(0, h);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.beginPath();
    data.forEach((v, i) => {
      const x = (i / (data.length - 1)) * w;
      const y = h - (Math.min(v, max) / max) * h;
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    });
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 1.4;
    ctx.stroke();
  }

  setStatus(text, kind = '') {
    $('statusText').textContent = text;
    $('statusDot').className = `dot ${kind}`;
  }

  showFeature(f) {
    const rows = [
      ['所属要素', f.datasetName ?? '—'],
      ['单体 SMID', f.smid ?? '—'],
      ['建筑高度', f.height != null ? `${f.height.toFixed(1)} m` : '—'],
      ['估算楼层', f.floors ?? '—'],
      ['基底高程', f.baseElevation != null ? `${f.baseElevation.toFixed(1)} m` : '—'],
      ['底面积', f.bboxArea != null ? `${Math.round(f.bboxArea).toLocaleString('zh-CN')} ㎡` : '—'],
      ['三角面', f.triangles != null ? fmtNum(f.triangles) : '—'],
    ];
    $('featureCard').innerHTML = `
      <div class="fc-hd">
        <span>BUILDING · #${f.smid ?? '—'}</span>
        <button class="fc-close" data-close="1" type="button" aria-label="关闭">×</button>
      </div>
      ${rows.map(([k, v]) => `<div class="fc-row"><span>${k}</span><b>${v}</b></div>`).join('')}
      <div class="fc-note">GPU 单体拾取实时反解 · 点击空白处取消</div>`;
    $('featureCard').classList.add('on');
  }

  hideFeature() {
    $('featureCard').classList.remove('on');
  }

  setLoading(step, pct, err = '') {
    $('loadStep').textContent = step;
    $('loadFill').style.width = `${Math.max(4, Math.min(100, pct))}%`;
    $('loadErr').textContent = err;
  }

  hideLoading() {
    $('loading').classList.add('off');
  }

  toast(msg, ms = 2000) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('on');
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => el.classList.remove('on'), ms);
  }
}

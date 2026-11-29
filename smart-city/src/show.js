/**
 * 机位与巡游控制器（克制、平稳、默认静止）。
 *
 * 告别旧版「45 秒不停甩镜头 + flyTo 猛冲 + 循环跳回 12 级」的乱飞体验：
 * - 开场只做一次 1.5s 的轻缓推进落位到「全景鸟瞰」，随后立刻把控制权交给用户；
 * - 切换精选机位统一走短时平稳 easeTo（1.25s，绝不用 flyTo）；
 * - 「自动巡游」默认关闭；用户主动开启后，每个机位平稳停留 6.5s 让画面和 LOD 充分安顿，
 *   再轻缓过渡到下一个机位；用户一拖拽地图立刻交出控制权。
 */
import { VIEWPOINTS } from './config.js';

const DWELL_MS = 6500;
const GLIDE_MS = 1800;

export class Show {
  constructor({ map, hud }) {
    this.map = map;
    this.hud = hud;
    this.currentId = VIEWPOINTS[0].id;
    this.touring = false;
    this._timer = null;

    // 用户手势操作立刻停止自动巡游，绝不和用户抢镜头
    map.on('movestart', (e) => {
      if (e.originalEvent && this.touring) {
        this.stopTour();
        this.hud.toast('已切换为自由浏览');
      }
    });
  }

  /** 开场轻缓落位到全景鸟瞰，随后静止等待交互 */
  enterOverview() {
    const first = VIEWPOINTS[0];
    this.currentId = first.id;
    this.hud.setViewpoint(first.id);
    this.map.easeTo({
      ...first.camera,
      duration: 1500,
      easing: (t) => 1 - Math.pow(1 - t, 3),
      essential: true,
    });
  }

  /** 平稳切换到指定精选机位 */
  goTo(id, duration = 1250) {
    const vp = VIEWPOINTS.find((v) => v.id === id);
    if (!vp) return;
    if (this.touring) this.stopTour();
    this.currentId = vp.id;
    this.hud.setViewpoint(vp.id);
    this.map.easeTo({
      ...vp.camera,
      duration,
      easing: (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2),
      essential: true,
    });
  }

  startTour() {
    if (this.touring) return;
    this.touring = true;
    this.hud.setTouring(true);
    this.hud.toast('已开启平稳巡游 · 拖拽地图或按空格随时停止');
    this._scheduleNext(1600);
  }

  stopTour() {
    if (!this.touring) return;
    this.touring = false;
    clearTimeout(this._timer);
    this._timer = null;
    this.map.stop();
    this.hud.setTouring(false);
  }

  toggleTour() {
    if (this.touring) this.stopTour();
    else this.startTour();
  }

  _scheduleNext(delay) {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => {
      if (!this.touring) return;
      const idx = VIEWPOINTS.findIndex((v) => v.id === this.currentId);
      const next = VIEWPOINTS[(idx + 1) % VIEWPOINTS.length];
      this.currentId = next.id;
      this.hud.setViewpoint(next.id);
      this.map.easeTo({
        ...next.camera,
        duration: GLIDE_MS,
        easing: (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2),
        essential: true,
      });
      this._scheduleNext(GLIDE_MS + DWELL_MS);
    }, delay);
  }
}

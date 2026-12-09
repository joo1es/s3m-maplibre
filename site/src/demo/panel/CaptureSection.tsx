/** 等待空闲截图（演示 layer.waitForIdle + 拖拽策略） */
export default function CaptureSection() {
  return (
    <section>
      <h2>等待空闲截图</h2>
      <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px;">
        <span style="color:#94a3b8; font-size:11.5px;">拖拽策略</span>
        <select id="optCaptureInteract" class="form-select">
          <option value="reset" selected>
            拖拽后重等 (reset)
          </option>
          <option value="abort">拖拽即中止 (abort)</option>
        </select>
      </div>
      <button id="btnCapture" class="btn btn-primary" style="width: 100%;">
        等待瓦片就绪并截图
      </button>
      <div
        id="captureStatus"
        style="margin-top: 6px; font-size: 11px; color: #94a3b8; line-height: 1.45; min-height: 16px;"
      />
      <a
        id="capturePreviewWrap"
        href="#"
        download="s3m-capture.png"
        title="点击再次下载截图"
        style="display: none; margin-top: 6px;"
      >
        <img
          id="capturePreview"
          alt="截图预览"
          style="width: 100%; border-radius: 6px; border: 1px solid rgba(148,163,184,0.28); display: block;"
        />
      </a>
    </section>
  );
}

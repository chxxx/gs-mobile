import * as SPLAT from "./src/index";
import { perf, GpuFrameTimer } from "./src/utils/PerfDebug";
// [2026-12-03] ⚡ 离屏吞吐基准直接复用 bench 那套仪器（同一份实现 ⇒ 页面按钮与 bench 的数同口径）：
//   `NonBlockingFrameGate` = 驱动/收口（gputimer / batch 两种模式），`OffscreenGpuTimer` = GPU 计时查询。
import { NonBlockingFrameGate, OffscreenGpuTimer } from "./src/renderers/webgl/utils/OffscreenBenchTarget";
// [2026-12-03 校准] **协议内核也直接用 bench 的那一份**（`bench/bench-offscreen.ts`）：
//   它只 import `bench-shared` 的纯逻辑、不 import `src/` 下任何渲染代码（见该文件头部的依赖约束），
//   所以可以安全地被打进演示页。此前 demo 里手抄了一份 `runBenchProtocol`，与内核是**两份代码**
//   ⇒ 预热/批数/帧数/让出频率/口径守卫必然漂移（这正是"①③一样、②更慢"被当成 bug 的一半原因）。
import {
    resolveOffscreenSyncMode,
    resolveTimingWindowFromUrl,
    runOffscreenProtocol,
    syncPolicyLabelWithNote,
} from "./bench/bench-offscreen";
import type { OffscreenGateSample, OffscreenProtocolResult } from "./bench/bench-offscreen";
// 参数解析/缺省值/驱动选择与 bench 共用同一份实现（`bench-shared.ts` 同样不 import `src/`）：
//   `warmup=90 / runs=5 / frames=300 / tickevery=16 / sync=gputimer / fences=3` 全部与论文协议逐字一致
//   （见 `OFFSCREEN_DEFAULTS` 与 `offscreen*()` 的注释）。
import {
    OFFSCREEN_DEFAULTS,
    meanStd,
    offscreenFramesPerRun,
    offscreenMaxFencesInFlight,
    offscreenRunCount,
    offscreenSyncMode,
    offscreenTickEvery,
    offscreenWarmupFrames,
    param as benchParam,
} from "./bench/bench-shared";
import type { ThroughputDriver } from "./bench/bench-shared";

const canvas = document.getElementById("canvas") as HTMLCanvasElement;
const progressDialog = document.getElementById("progress-dialog") as HTMLDialogElement;
const progressIndicator = document.getElementById("progress-indicator") as HTMLProgressElement;
const progressContainer = document.getElementById("progress-container") as HTMLDivElement;
const fpsCounter = document.getElementById("fps-counter") as HTMLDivElement;
// [HUD 2026-12-03] 四指标面板。数值全部实时计算，无硬编码：
//   · Model ← PLYLoader 发布的 `window.__LAST_LOAD_STATS__.sizeBytes`（真实读入字节数）
//   · Prep  ← 同上的 `downloadMs` / `decodeMs`（读取 → 缓冲 → Splat 数据就绪）
//   · VRAM  ← 本仓库 WebGL2 纹理布局 × 实际点数（见 estimateVramBytes）
//   · FPS   ← 30 帧滑动窗口平均（见 updateHUD）
const hudPanel = document.getElementById("hud-panel") as HTMLDivElement;
const hudModelSize = document.getElementById("hud-model-size") as HTMLDivElement;
const hudPrepTime = document.getElementById("hud-prep-time") as HTMLDivElement;
const hudVram = document.getElementById("hud-vram") as HTMLDivElement;
const hudFpsDetail = document.getElementById("hud-fps-detail") as HTMLDivElement;
// [HUD 2026-12-03] 面板上的三档质量按钮 + ⚡ 离屏吞吐按钮（点击逻辑见 setupTierSwitch / runOffscreenBenchmark）
const hudArmLine = document.getElementById("hud-arm") as HTMLDivElement;
const hudBenchLine = document.getElementById("hud-bench") as HTMLDivElement;
const hudBenchBtn = document.getElementById("hud-bench-btn") as HTMLButtonElement;
const hudTierButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>("#hud-controls .tier-btn"),
);
const fileInput = document.getElementById("file-input") as HTMLInputElement;
const dropZone = document.getElementById("drop-zone") as HTMLDivElement;
// [2026-10-13] "默认部署臂"的 URL 注入**已移到 index.html 的 <head> 内联脚本**：加载器/渲染器都在初始化时
// 读 `location.search`，在模块里再 replaceState 已经太晚（loader 读不到 `lr=1` 会报"低秩载荷缺失"并作废本轮数据）。
// 开关：默认 `shcache=frag&lr=1&nocolortx=1`；`?arm=full` 追加 `notx=1`（单对象场景才可用）；`?arm=base` 关闭。

const sceneSelect = document.getElementById("scene-select") as HTMLSelectElement;

// 注意：这里**不再**单独建探测上下文做"WebGL2 能力自检"。
// 手机端每页多建一个"建了不用 / 丢了不还"的上下文会挤占上下文名额（连续冷启动尤其致命：
// 表现为第 2~3 轮建不出上下文）。可读的错误提示已由 WebGLRenderer 构造函数直接抛出。

const renderer = new SPLAT.WebGLRenderer(canvas);
const scene = new SPLAT.Scene();
const camera = new SPLAT.Camera();
const controls = new SPLAT.OrbitControls(camera, canvas);
const gpuTimer = new GpuFrameTimer(renderer.gl);

let lastTime = performance.now();
let frameCount = 0;
let firstFrameStart: number | null = null;
let firstFrameLogged = false;
let lastFrameAt = 0;
let lastSummaryAt = 0;
let windowFrames = 0;
let cameraMovingFrames = 0;
let prevViewProj: Float32Array | null = null;

// ---- [HUD 2026-12-03] 面板状态（全部由 updateModelInfo / updateHUD 实时写入）----
/** 本轮实际读入的 PLY/QPLY 字节数（来自 `window.__LAST_LOAD_STATS__.sizeBytes`）。 */
let modelSizeBytes = 0;
/** 本轮"开始读取 → 数据可渲染"的真实耗时（读取 + 解码）。 */
let prepTimeMs = 0;
/** 当前布局下的显存估算（MB），以及同一份点数的全 SH 对照值。 */
let vramMB = 0;
let vramFullMB = 0;
/** 当前是否走低秩（rank 纹理）路径 ⇒ 决定 VRAM 行显示"vs 全 SH"对照还是"(full SH)"。 */
let vramLowRank = false;
/** 最近 FPS_WINDOW_SIZE 帧的帧间隔（ms）⇒ 平滑后的 FPS，避免瞬时抖动。 */
const fpsWindow: number[] = [];
const FPS_WINDOW_SIZE = 30;
/**
 * HUD 自己用的上一帧时间戳。
 * 【注意】`lastFrameAt` 已被 perf 采样（`perf.sample("frame.interval.ms", …)`）占用，
 * 这里必须另起变量，否则两处互相覆盖、两边数据都会失真。
 */
let hudLastFrameAt = 0;

interface ResolutionScanState {
    scales: number[];
    idx: number;
    stageStart: number;
    stageDur: number;
    fpsSum: number;
    fpsCount: number;
    rows: { scale: number; fps: number }[];
}
let resolutionScan: ResolutionScanState | null = null;
let pendingCaptureLabel: string | null = null;
interface CapProbeState {
    base: number;
    bufA: Uint8Array | null;
    caps: number[];
    idx: number;
}
let capProbe: CapProbeState | null = null;

if (perf.enabled) {
    console.info("[Perf] instrumentation ENABLED (?perf=1). Summary is printed to the console every ~1 s.");
    console.info(
        `[Perf] frustum-culling prototype: ${renderer.renderProgram.cullEnabled ? "ON" : "OFF"} (?cull=1 enables for A/B).`,
    );
    if (!gpuTimer.supported) {
        console.warn("[Perf] EXT_disjoint_timer_query_webgl2 unavailable: real GPU timing will be missing.");
    }
} else {
    console.info(
        "[Perf] disabled. Append ?perf=1 to the URL, or run window.__PERF_DEBUG__ = true to enable at runtime.",
    );
}

/**
 * [HUD 2026-12-03] 逐帧调用。原来只有一个"每秒清零"的 FPS 计数器，现在额外维护 30 帧滑动窗口。
 *
 * @param nowMs rAF 时间戳（与 `frame()` 里 perf 采样同一时基）。
 */
function updateHUD(nowMs: number) {
    const now = nowMs || performance.now();
    frameCount++;

    // 1) 记录本帧间隔（首帧没有"上一帧"，跳过）
    if (hudLastFrameAt > 0) {
        const frameMs = now - hudLastFrameAt;
        if (frameMs > 0) {
            fpsWindow.push(frameMs);
            if (fpsWindow.length > FPS_WINDOW_SIZE) fpsWindow.shift();
        }
    }
    hudLastFrameAt = now;

    // 2) 每秒刷新一次 DOM（沿用原计数器的节奏，避免逐帧写 DOM 影响被测帧率）
    if (now - lastTime >= 1000) {
        fpsCounter.textContent = `FPS: ${frameCount}`;
        frameCount = 0;
        lastTime = now;

        if (fpsWindow.length > 0) {
            const avgFrameMs = fpsWindow.reduce((a, b) => a + b, 0) / fpsWindow.length;
            hudFpsDetail.textContent =
                `FPS: ${(1000 / avgFrameMs).toFixed(1)} ` +
                `(avg ${fpsWindow.length}f, ${avgFrameMs.toFixed(1)} ms/frame)`;
        }
        // 3) 当前生效的臂（`__CH7_ARM__` 由 RenderProgram 在首帧发布，见 refreshArmLine）
        refreshArmLine();
    }
}

/**
 * [HUD 2026-12-03] 逐点 GPU 显存（按**本仓库真实纹理布局**算，不用经验常数）：
 *
 *   · splat 属性纹理 —— `RenderData` 的 `2048 × ⌈2N/2048⌉` RGBA32UI
 *                        ⇒ 每点 2 texel × 16 B = **32 B**
 *   · 逐点下标 ×2    —— `transformIndices` / `colorTransformIndices`（`1024 × ⌈N/1024⌉` R32UI）
 *                        ⇒ 每点 2 × 4 B = **8 B**
 *   · 全 SH 颜色     —— 3 张 `sh.width × sh.height` RGBA32UI（每点每通道 2 texel）
 *                        ⇒ 每点 3 × 32 B = **96 B**
 *                        （`?shfmt=f16` 上传的是 `2w × h` RGBA16F，每点字节数不变）
 *   · 低秩 rank      —— 1 张 `lowRank.width × lowRank.height` RGBA32UI
 *                        ⇒ 每点 2 texel × 16 B = **32 B**（rank + f_dc 共 6 个 uint 有值、2 个补 0）
 *
 * ⇒ 低秩 **72 B/点**，全 SH **136 B/点**（差值就是低秩省下的那部分）。
 * 只统计"模型侧"纹理；`shcache=frag` 的颜色缓存、`prep=1` 的 T0/T1 属于**视图期**缓存，不计入。
 */
function estimateVramBytes(): { totalBytes: number; fullBytes: number; lowRank: boolean } {
    // 与 `RenderData` 构造函数同一口径：所有 Splat 的点数累加进同一张属性纹理；
    // SH 只支持单对象（多对象时渲染器会回退到 base color，见 RenderData 的 warn）。
    let vertexCount = 0;
    let sh: SPLAT.SphericalHarmonicsData | null = null;
    for (const obj of scene.objects) {
        if (obj instanceof SPLAT.Splat && obj.data) {
            vertexCount += obj.data.vertexCount;
            if (!sh && obj.data.sphericalHarmonics) sh = obj.data.sphericalHarmonics;
        }
    }
    if (vertexCount <= 0) return { totalBytes: 0, fullBytes: 0, lowRank: false };

    // 属性纹理：与 `RenderData` 构造函数同一算式（width 固定 2048，每点 2 个 RGBA32UI texel）
    const attributeBytes = 2048 * Math.ceil((2 * vertexCount) / 2048) * 16;
    // 两张逐点下标表：width 固定 1024 的 R32UI
    const indexBytes = 2 * 1024 * Math.ceil(vertexCount / 1024) * 4;

    const lowRank = sh?.lowRank;
    let colorBytes = 0;
    if (lowRank) {
        colorBytes = lowRank.width * lowRank.height * 16;
    } else if (sh) {
        colorBytes = 3 * sh.width * sh.height * 16;
    }

    // 对照项：同一份点数的"全 SH"占用（3 张 RGBA32UI，与 PLYLoader 的 shTextureHeight 同算式）
    const fullColorBytes = 3 * 2048 * Math.ceil((2 * vertexCount) / 2048) * 16;

    return {
        totalBytes: attributeBytes + indexBytes + colorBytes,
        fullBytes: attributeBytes + indexBytes + fullColorBytes,
        lowRank: !!lowRank,
    };
}

/**
 * [HUD 2026-12-03] 渲染 VRAM 行（由 `updateModelInfo` 在加载完成后调用）。
 */
function renderVramLine() {
    let text: string;
    if (vramMB <= 0) {
        text = "VRAM: -- MB";
    } else if (vramLowRank && vramFullMB > 0) {
        const saving = (1 - vramMB / vramFullMB) * 100;
        text = `VRAM: ${vramMB.toFixed(1)} MB (-${saving.toFixed(1)}% vs ${vramFullMB.toFixed(1)} MB full SH)`;
    } else {
        text = `VRAM: ${vramMB.toFixed(1)} MB (full SH)`;
    }
    hudVram.textContent = text;
}

/**
 * [HUD 2026-12-03] 加载完成后刷新面板（Model / Prep / VRAM）。
 * 数据源只有两个：`window.__LAST_LOAD_STATS__`（PLYLoader 解码结束时写入）+ 场景里真实的点数。
 */
function updateModelInfo() {
    const vertexCount = getSplatVertexCount();
    const stats = (window as unknown as { __LAST_LOAD_STATS__?: SPLAT.LoadStats }).__LAST_LOAD_STATS__;

    if (stats) {
        modelSizeBytes = stats.sizeBytes;
        prepTimeMs = stats.prepMs;
        hudModelSize.textContent = `Model: ${(modelSizeBytes / 1e6).toFixed(2)} MB, ${vertexCount.toLocaleString()} splats`;
        hudPrepTime.textContent =
            `Prep: ${prepTimeMs.toFixed(0)} ms ` +
            `(load ${stats.downloadMs.toFixed(0)} + decode ${stats.decodeMs.toFixed(0)})`;
    } else {
        hudModelSize.textContent = `Model: -- MB, ${vertexCount.toLocaleString()} splats`;
        hudPrepTime.textContent = "Prep: -- ms";
    }

    const vram = estimateVramBytes();
    vramMB = vram.totalBytes / 1e6;
    vramFullMB = vram.fullBytes / 1e6;
    vramLowRank = vram.lowRank;
    renderVramLine();

    hudPanel.classList.add("visible");
    console.info(
        `[HUD] size=${(modelSizeBytes / 1e6).toFixed(2)} MB, splats=${vertexCount}, ` +
            `prep=${prepTimeMs.toFixed(0)} ms (load ${stats ? stats.downloadMs.toFixed(0) : "-"} + ` +
            `decode ${stats ? stats.decodeMs.toFixed(0) : "-"}), ` +
            `vram=${vramMB.toFixed(2)} MB (full SH ${vramFullMB.toFixed(2)} MB, lowRank=${vram.lowRank})`,
    );
}

const fmtMs = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? "-" : v.toFixed(2));

function getSplatVertexCount(): number {
    let total = 0;
    for (const obj of scene.objects) {
        if (obj instanceof SPLAT.Splat && obj.data) {
            total += obj.data.vertexCount;
        }
    }
    return total;
}

/**
 * Render-resolution clamp for mobile profiling: renders at scale × the CSS
 * canvas size (scale is meant to be the pixel ratio you want to test, e.g.
 * 4 = current physical DPR on the phone, 2 = half physical resolution).
 */
function setResolutionScale(scale: number) {
    renderer.disableAutoResize();
    const width = Math.max(1, Math.floor(canvas.clientWidth * scale));
    const height = Math.max(1, Math.floor(canvas.clientHeight * scale));
    renderer.setSize(width, height);
    console.log(`[res] scale=${scale.toFixed(2)} -> canvas ${width} x ${height}`);
}

function restoreResolutionAutoScale() {
    renderer.enableAutoResize();
    renderer.resize();
}

/**
 * Automated 3-resolution scan for stable on-device FPS comparison.
 * Keep the camera still while it runs. Example:
 *   __PERF__.scanResolution()            // scales 1, 2, 4, 4s each
 *   __PERF__.scanResolution([1, 2], 3)   // custom
 */
function scanResolution(scales: number[] = [1, 2, 4], secondsPerStage = 4) {
    if (resolutionScan) {
        console.warn("[scan] already running; wait for it to finish.");
        return;
    }
    renderer.disableAutoResize();
    resolutionScan = {
        scales,
        idx: 0,
        stageStart: 0,
        stageDur: secondsPerStage * 1000,
        fpsSum: 0,
        fpsCount: 0,
        rows: [],
    };
    applyResolutionScanStage();
}

function applyResolutionScanStage() {
    if (!resolutionScan) return;
    const scan = resolutionScan;
    const scale = scan.scales[scan.idx];
    const width = Math.max(1, Math.floor(canvas.clientWidth * scale));
    const height = Math.max(1, Math.floor(canvas.clientHeight * scale));
    renderer.setSize(width, height);
    scan.fpsSum = 0;
    scan.fpsCount = 0;
    scan.stageStart = performance.now();
    console.log(
        `[scan] stage ${scan.idx + 1}/${scan.scales.length}: scale=${scale} -> ${width}x${height} ` +
            `(hold the camera still…)`,
    );
}

function tickResolutionScan(nowMs: number, frameMs: number) {
    if (!resolutionScan) return;
    const scan = resolutionScan;

    if (nowMs - scan.stageStart >= scan.stageDur) {
        const fps = scan.fpsCount > 0 ? (scan.fpsCount * 1000) / scan.fpsSum : NaN;
        scan.rows.push({ scale: scan.scales[scan.idx], fps: Math.round(fps) });
        console.log(`[scan] stage ${scan.idx + 1}: scale=${scan.scales[scan.idx]} -> ~${Math.round(fps)} fps`);

        scan.idx++;
        if (scan.idx >= scan.scales.length) {
            console.log("[scan] done:", scan.rows);
            console.table(scan.rows.map((r) => ({ scale: r.scale, "avg fps": r.fps })));
            renderer.enableAutoResize();
            renderer.resize();
            resolutionScan = null;
            return;
        }
        applyResolutionScanStage();
        return;
    }

    if (nowMs >= scan.stageStart) {
        scan.fpsCount++;
        scan.fpsSum += frameMs;
    }
}

/**
 * Apply per-scene render tweaks that come from URL parameters:
 *   ?splatPx=256   caps the maximum on-screen splat footprint (default 1024)
 */
function applySceneTweaks() {
    try {
        const splatPx = parseFloat(new URLSearchParams(location.search).get("splatPx") || "");
        if (Number.isFinite(splatPx) && splatPx > 0) {
            renderer.renderProgram.maxSplatSize = splatPx;
            console.log(`[tweak] maxSplatSize=${splatPx}  (override at runtime with __PERF__.setMaxSplatSize(n))`);
        }
    } catch {
        /* ignore */
    }
}

/**
 * Capture the current frame as a PNG at the end of the next rendered frame
 * (i.e. right after render() in the same rAF callback, before the compositor
 * clears the drawing buffer). Download is triggered automatically.
 */
function captureFrame(label: string) {
    pendingCaptureLabel = label;
    console.log(`[capture] will save "${label}" after the next frame…`);
}

function tickCapture(): void {
    if (!pendingCaptureLabel) return;
    const label = pendingCaptureLabel;
    pendingCaptureLabel = null;
    try {
        const url = renderer.canvas.toDataURL("image/png");
        const a = document.createElement("a");
        a.href = url;
        a.download = `${label}_${Date.now()}.png`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        console.log(`[capture] saved ${a.download}`);
    } catch (e) {
        console.error("[capture] failed:", e);
    }
}

/**
 * In-browser cap A/B probe. Compares the current view rendered at `base`
 * (default 1024) against one or more smaller caps, reading the framebuffer one
 * frame at a time. Keep the camera perfectly still while it runs.
 *
 *   __PERF__.probeCap()                     -> 1024 vs 256
 *   __PERF__.probeCap(384)                  -> 1024 vs 384
 *   __PERF__.probeCapCurve([384, 256, 160]) -> 1024 vs each, one run
 */
function startCapProbe(caps: number[], base = 1024) {
    const clean = caps.filter((c) => Number.isFinite(c) && c > 0 && c !== base);
    if (clean.length === 0) {
        console.warn("[probe] nothing to compare");
        return;
    }
    capProbe = { base, bufA: null, caps: clean, idx: 0 };
    renderer.renderProgram.maxSplatSize = base;
    console.log(`[probe] baseline cap=${base} captured next frame; measuring ${clean.join(" → ")}…`);
}

function tickCapProbe(): void {
    if (!capProbe) return;
    const gl = renderer.gl;
    const w = renderer.canvas.width;
    const h = renderer.canvas.height;
    if (w < 1 || h < 1) return;

    const px = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);

    // First tick: this frame was rendered at `base`; remember it, switch to cap[0].
    if (!capProbe.bufA) {
        capProbe.bufA = px;
        renderer.renderProgram.maxSplatSize = capProbe.caps[0];
        console.log(`[probe] captured baseline cap=${capProbe.base}; switched to cap=${capProbe.caps[0]}…`);
        return;
    }

    const a = capProbe.bufA as Uint8Array;
    const target = capProbe.caps[capProbe.idx];

    let diffPixels = 0;
    let maxDiff = 0;
    let sumDiff = 0;
    const n = w * h * 4;
    for (let i = 0; i < n; i += 4) {
        // compare RGB only; ignore alpha channel
        const dr = Math.abs(a[i] - px[i]);
        const dg = Math.abs(a[i + 1] - px[i + 1]);
        const db = Math.abs(a[i + 2] - px[i + 2]);
        const d = Math.max(dr, dg, db);
        if (d > 0) {
            diffPixels++;
            sumDiff += d;
            if (d > maxDiff) maxDiff = d;
        }
    }
    const total = w * h;
    console.log(
        `[probe] cap${capProbe.base} vs cap${target}: ${diffPixels} / ${total} px differ ` +
            `(${((diffPixels / total) * 100).toFixed(2)}%)  maxΔ=${maxDiff}  meanΔ(over diffs)=` +
            (diffPixels ? (sumDiff / diffPixels).toFixed(2) : "0"),
    );

    capProbe.idx++;
    if (capProbe.idx < capProbe.caps.length) {
        renderer.renderProgram.maxSplatSize = capProbe.caps[capProbe.idx];
        console.log(`[probe] switched to cap=${capProbe.caps[capProbe.idx]}…`);
        return;
    }

    capProbe = null;
    renderer.renderProgram.maxSplatSize = 1024; // back to default (cap disabled)
    console.log("[probe] done (cap restored to default 1024). Capture PNGs now if a view matters.");
}

/** True if the view-projection matrix changed since the previous frame. */
function isCameraMoving(): boolean {
    const vp = camera.data.viewProj.buffer;
    const arr = vp instanceof Float32Array ? vp : new Float32Array(vp);
    if (prevViewProj && arr.length === prevViewProj.length) {
        let same = true;
        for (let i = 0; i < arr.length; i++) {
            if (arr[i] !== prevViewProj[i]) {
                same = false;
                break;
            }
        }
        if (same) return false;
    }
    prevViewProj = new Float32Array(arr);
    return true;
}

function flushPerfSummary() {
    if (!perf.enabled) return;
    const rows = perf.summarize(true);
    if (rows.length === 0) return;

    const tableRows = rows.map((r) => ({
        phase: r.phase,
        "avg ms": fmtMs(r.avgMs),
        "p95 ms": fmtMs(r.p95Ms),
        "max ms": fmtMs(r.maxMs),
        "events/s": r.count,
    }));

    const avgOf = (phase: string) => {
        const row = rows.find((r) => r.phase === phase);
        return row && Number.isFinite(row.avgMs) ? row.avgMs : null;
    };
    const fpsOf = (phase: string) => {
        const avg = avgOf(phase);
        return avg ? (1000 / avg).toFixed(1) : "-";
    };

    const motionLabel = `${cameraMovingFrames}/${windowFrames} frames moving`;
    const stillCpu = avgOf("cpu.render.still.ms");
    const movingCpu = avgOf("cpu.render.moving.ms");

    let header = `[Perf] splats=${getSplatVertexCount()}  res=${renderer.canvas.width}x${renderer.canvas.height}`;
    header += `  |  rAF≈${fpsOf("frame.interval.ms")} fps  (${motionLabel})`;
    header += `  |  CPU: still≈${stillCpu ? stillCpu.toFixed(2) : "-"}ms moving≈${movingCpu ? movingCpu.toFixed(2) : "-"}ms`;
    header += `  |  GPU: still≈${fpsOf("gpu.render.still.ms")} moving≈${fpsOf("gpu.render.moving.ms")}`;
    if (!gpuTimer.supported) header += "  |  GPU timing unsupported";

    const cull = renderer.renderProgram.cullStats;
    if (cull.samples > 0) {
        header += `  |  cull kept≈${(cull.keptRatio * 100).toFixed(0)}% of ${cull.total} (${cull.samples} sorts)`;
        renderer.renderProgram.resetCullStats();
    }

    console.groupCollapsed(`%c${header}`, "color:#7c3aed;font-weight:bold;");
    console.table(tableRows);
    if (gpuTimer.supported) {
        console.info(
            `[Perf] GPU timer: collected=${gpuTimer.collected}, missed=${gpuTimer.misses}` +
                ` (misses mean the GPU had not finished the previous frame's query in time).`,
        );
    }
    console.info(
        "[Perf] Read like this:\n" +
            "  * cpu.render.*  — all JS + GL commands issued on the main thread;\n" +
            "  * gpu.render.*  — real GPU execution (needs EXT_disjoint_timer_query_webgl2);\n" +
            "  * If cpu.render.still.ms ≈ rAF budget (16.7@60 / 8.3@120), CPU/GL submission is the limit;\n" +
            "  * If gpu.render.still.ms is large while cpu is small, the shader/fill-rate is the limit;\n" +
            "  * sort.* and gl.depthIndex* appear only while the camera moves.",
    );
    console.groupEnd();

    cameraMovingFrames = 0;
    windowFrames = 0;
}

function resetScene() {
    // [2026-10-13] 与 `bench-measure.ts:1715` 同款：reset 中途抛错时不要让后续加载踩在半清空的状态上。
    try {
        scene.reset();
    } catch (err) {
        console.warn("[reset] scene.reset() 抛错（已忽略并继续）", err);
    }
    firstFrameStart = null;
    firstFrameLogged = false;
    // [HUD 2026-12-03] 停帧/换场景后，滑动窗口里的旧帧间隔不再代表当前负载 ⇒ 清空（否则切场景后
    //   第一次平均会把"上一轮的最后一帧 → 本轮第一帧"那段空档算进去）。
    fpsWindow.length = 0;
    hudLastFrameAt = 0;
}

function showProgress() {
    progressContainer.hidden = false;
    progressDialog.open = true;
}

function hideProgress() {
    progressDialog.close();
    progressContainer.hidden = true;
}

// [2026-10-02] 原值 500000（flux-gs / MEGS-2 风格的分点数策略）**默认不再使用**：
//   用户明确要求"不要因为点数多就降渲染质量"。现在只有显式 `?nthresh=<count>` 才启用该策略。
//   （常量保留在此仅作记录，避免有人再去别处找不到这个 500k 的出处。）

/** Decide the render pixelRatio (= canvas CSS-size multiplier). */
function resolutionPolicyPixelRatio(vertexCount: number): { pixelRatio: number; reason: string } {
    // 1) Explicit manual override wins: ?dpr=<n>
    try {
        const dprOverride = parseFloat(new URLSearchParams(location.search).get("dpr") || "");
        if (Number.isFinite(dprOverride) && dprOverride > 0) {
            return { pixelRatio: dprOverride, reason: `?dpr=${dprOverride} (manual override)` };
        }
    } catch {
        /* ignore */
    }

    // 2) Splat-count resolution policy, mirroring flux-gs / MEGS-2:
    //      splats > threshold  -> render at 1x CSS resolution (canvas = CSS px)
    //      splats <= threshold -> render at physical (devicePixelRatio) resolution
    //    [2026-10-02 用户要求] **默认关闭**：不再因为"点数多"自动降分辨率（那会让画面明显变糊）。
    //    现在只有显式给 `?nthresh=<count>` 时才启用这条策略（做 flux 对齐测量时再用）。
    //    想强制某个分辨率：`?dpr=<n>`（上一段的手动覆盖，优先级更高）。
    let threshold = Infinity;
    try {
        const t = parseFloat(new URLSearchParams(location.search).get("nthresh") || "");
        if (Number.isFinite(t) && t > 0) threshold = t;
    } catch {
        /* ignore */
    }

    if (vertexCount > threshold) {
        return {
            pixelRatio: 1,
            reason: `splat-count policy (?nthresh=${threshold}): ${vertexCount} > ${threshold} -> 1x CSS`,
        };
    }
    return {
        pixelRatio: window.devicePixelRatio || 1,
        reason:
            threshold === Infinity
                ? "default: physical DPR (splat-count policy OFF)"
                : `splat-count policy: ${vertexCount} <= ${threshold} -> physical DPR`,
    };
}

function adjustPixelRatio() {
    const splat = scene.objects.find((o) => o instanceof SPLAT.Splat) as SPLAT.Splat | undefined;
    const vertexCount = splat?.data?.vertexCount ?? 0;
    const policy = resolutionPolicyPixelRatio(vertexCount);
    renderer.setPixelRatio(policy.pixelRatio);
    console.log(`Vertex count: ${vertexCount}, pixel ratio set to: ${policy.pixelRatio.toFixed(2)} (${policy.reason})`);
    console.log(`Render resolution: ${renderer.canvas.width} x ${renderer.canvas.height}`);
}

/**
 * [2026-10-13] **演示页默认套用 Flux 默认视角**，使线上演示与 Flux-GS 取景一致。
 *   数据源：`bench-flux-camera.json`（随站点一起发布）
 *     · `focal_px` = 1159.588，`cameras[0].position/rotation` = Flux 原代码的 default_view（**13 场景共用**）
 *     · 其 note 明确：position/rotation 与 gsplat.js 的 `CameraData.update` 同构，可直接套用
 *   开关：`?cam=flux`（默认）/ `?cam=fluxcam:N`（它第 N 个硬编码镜头）/ `?cam=auto`（回退旧的自适应取景）
 *   资产缺失或解析失败 ⇒ 静默保持原行为（不 alert，避免打扰演示）。
 */
async function applyFluxCameraDefault(): Promise<void> {
    const q = new URLSearchParams(location.search);
    const mode = (q.get("cam") || "flux").toLowerCase();
    if (mode === "auto" || mode === "off" || mode === "ours") return;
    const want = /^fluxcam:(\d+)$/.exec(mode);
    try {
        const res = await fetch("./bench/data/bench-flux-camera.json");
        if (!res.ok) return;
        const asset = (await res.json()) as {
            focal_px?: number;
            refWidth?: number;
            cameras?: { id?: number; width?: number; position?: number[]; quaternion?: number[] }[];
            default_view?: { position?: number[]; quaternion?: number[]; view_matrix?: number[] };
        };
        const cams = asset.cameras ?? [];
        // 【关键】默认视角要用资产里的 `default_view`（Flux 未交互时的原始视角，13 场景共用）；
        // `cameras[N]` 是"第 N 个硬编码镜头"，**不是**默认视角。
        const entry = want ? cams[Number(want[1])] : (asset.default_view ?? cams[0]);
        if (!entry?.position || entry.position.length < 3) return;

        // 焦距按画布宽等比缩放：资产焦距是在参照分辨率(width=1959)下的像素焦距，
        // 画布更宽时若沿用同一像素值会"变大"（FOV 变小）⇒ 这里保持 fx/width 不变才叫取景一致。
        const refW = asset.refWidth ?? cams.find((c) => typeof c?.width === "number")?.width ?? 1959;
        const canvasW = renderer.canvas.width || refW;
        const focal =
            Number.isFinite(asset.focal_px) && (asset.focal_px as number) > 0
                ? (asset.focal_px as number)
                : camera.data.fx;
        const fx = focal * (canvasW / refW);
        camera.data.fx = fx;
        camera.data.fy = fx;

        const p = entry.position;
        camera.position = new SPLAT.Vector3(p[0], p[1], p[2]);
        // 【关键】资产里的 `rotation` 是 3x3 矩阵（9 个数），**四元数在 `quaternion` 字段**（[x,y,z,w]）。
        const qd = entry.quaternion;
        if (qd && qd.length === 4) {
            camera.rotation = new SPLAT.Quaternion(qd[0], qd[1], qd[2], qd[3]);
        }
        camera.update();

        // 【关键】OrbitControls 每帧都会 `lookAt(target)` ⇒ 不设 target 的话朝向会立刻被改回旧值。
        // Flux 的 default_view 看向**原点**（用它的 view_matrix 反解目标点 ≈ (0,0,0)：p + Rᵗ·t ≈ 0），
        // 所以把 target 放到原点：既保住朝向，也让后续拖拽/阻尼从正确状态开始。
        // `?cam=nolookat` 跳过这一步（只保留纯四元数朝向），用于 A/B 对比。
        if (mode !== "nolookat" && controls) {
            const oc = controls as unknown as { target: SPLAT.Vector3 };
            oc.target = new SPLAT.Vector3(0, 0, 0);
            controls.update();
        }
        console.info(
            `[cam] 已套用 Flux ${want ? `镜头#${want[1]}` : "default_view"}：pos=(${p.map((v) => v.toFixed(3)).join(", ")}) ` +
                `fx=${fx.toFixed(1)}（画布宽 ${canvasW} / 参照 ${refW}）`,
        );
    } catch (e) {
        console.warn("[cam] Flux 默认视角套用失败（保持原行为）", e);
    }
}

async function loadFromUrl(url: string) {
    resetScene();
    stopLoop(); // [2026-10-13] 加载期间停帧（见 startLoop 注释）
    showProgress();
    firstFrameStart = performance.now();
    firstFrameLogged = false;

    // [MEMFIX 2026-12-03] 本轮是否因"内存/显存分配失败"而失败（决定 finally 里要不要起 RAF）
    let oomFailure = false;
    try {
        await SPLAT.PLYLoader.LoadAsync(url, scene, (progress) => {
            progressIndicator.value = progress * 100;
        });
        // [HUD 2026-12-03] 数据已就绪 ⇒ 用 PLYLoader 发布的真实统计刷新面板（Model / Prep / VRAM）
        updateModelInfo();
        adjustPixelRatio();
        applySceneTweaks();
        await applyFluxCameraDefault();
    } catch (err) {
        console.error("Failed to load scene:", err);
        // [2026-10-13] 不再用阻塞式 `alert`：它会把页面留在"停帧 + 黑屏"状态且手机端难取证。
        const detail = err instanceof Error ? err.message : String(err);
        oomFailure = isAllocationFailure(err);
        // [MEMFIX 2026-12-03] 分配失败时把横幅做成"可点重载"，并写清触发路径（反复切低秩开关）。
        flashLoadError(
            oomFailure
                ? `加载失败：显存/内存不足\n${url}\n${detail}\n\n` +
                      "（来回切换低秩开关最容易撞上：每次切换都是整页重载，旧文档的解码数组与纹理若未释放，" +
                      "峰值内存会翻倍。已改为跳转前显式释放；仍失败请点横幅重载或换更小的场景。）"
                : `加载失败：${url}\n${detail}`,
            oomFailure,
        );
    } finally {
        // [2026-10-13] **成败都必须恢复渲染**：循环若停在"加载中"，页面就永久黑屏（切场景失败时最容易踩到）。
        hideProgress();
        dropZone.style.display = "none";
        logLowRankSelfCheck();
        // [MEMFIX 2026-12-03] 唯一的例外是"内存/显存已分配失败"：此时场景为空，起 RAF 只会继续申请/持有
        //   资源，画面依旧是黑的；停在"错误横幅（可点重载）"上更有用。
        if (!oomFailure) startLoop();
        logLoadDiag(url);
    }
}

async function loadFile(file: File) {
    resetScene();
    stopLoop(); // [2026-10-13] 加载期间停帧（见 startLoop 注释）
    showProgress();
    firstFrameStart = performance.now();
    firstFrameLogged = false;

    try {
        await SPLAT.PLYLoader.LoadFromFileAsync(file, scene, (progress) => {
            progressIndicator.value = progress * 100;
        });
        // [HUD 2026-12-03] 本地文件同样用真实统计刷新面板
        updateModelInfo();
    } catch (err) {
        console.error("Failed to load file:", err);
        const detail = err instanceof Error ? err.message : String(err);
        // [MEMFIX 2026-12-03] 与 loadFromUrl 同一条判定：分配失败 ⇒ 横幅可点重载 + 不再空跑 RAF。
        const oomFailure = isAllocationFailure(err);
        flashLoadError(
            oomFailure
                ? `加载失败：显存/内存不足\n${file.name}\n${detail}\n\n` +
                      "（仍失败请点横幅重载，或换更小的文件 / 更少的点数。）"
                : `加载失败：${file.name}\n${detail}`,
            oomFailure,
        );
        hideProgress();
        // [2026-10-13] 失败也别把渲染循环停死（否则表现为永久黑屏）
        // [MEMFIX 2026-12-03] "分配失败"例外：场景为空，起 RAF 只会继续持有资源。
        if (!oomFailure) startLoop();
        return;
    }

    adjustPixelRatio();
    applySceneTweaks();
    await applyFluxCameraDefault();
    logLowRankSelfCheck();
    startLoop(); // [2026-10-13] 数据齐了才开始渲染（否则 ?lr=1 会每帧抛错、全黑）
    logLoadDiag(file.name);
    hideProgress();
    dropZone.style.display = "none";
    sceneSelect.value = "";
}

/**
 * [2026-11-24] 首页默认场景：**不带 `?scene=` 参数时自动加载它**（访问
 * `https://chxxx.github.io/gs-mobile/` 即直接进 Truck，不再停在"请选择场景"）。
 *
 *   · 取值规则与 `?scene=` 完全相同（文件名/显示名子串、1 起序号、相对路径、完整 URL 均可）；
 *   · 想恢复"手动选择"的落地页：`?scene=off`（等价 `?scene=0`，也支持 `?scene=` 空串）；
 *   · 想换别的默认场景，只改这一行（Truck 是 13 个场景里体积最小的，6.3 MB，首屏最快）。
 */
const DEFAULT_SCENE = "truck";

/**
 * 解析 `?scene=` 直达参数；**不带该参数时回退到 `DEFAULT_SCENE`**（首页点开即看）。
 *
 *   ?scene=truck                     按文件名/显示名的子串匹配（大小写不敏感）
 *   ?scene=2                         1 起算的下拉序号
 *   ?scene=scenes/xxx.ply            直接给相对路径
 *   ?scene=https://.../xxx.ply       直接给完整 URL（需目标站允许跨域）
 *   ?scene=0 / ?scene=off            显式关闭预选（回到"手动选择"的落地页）
 *   ?scene=（空串）                   同样视为显式关闭预选
 */
function resolvePresetScene(options: { value: string; text: string }[]): { index: number; directUrl: string } {
    let raw = "";
    try {
        const q = new URLSearchParams(location.search);
        // 【关键】区分"根本没给 scene 参数"（→ 用默认场景）与"?scene="（空串 → 显式关闭）：
        //   用 q.has() 而不是直接取值，否则 `?scene=off` 之外的显式空串也会被当成"没给"。
        raw = q.has("scene") ? (q.get("scene") || "").trim() : DEFAULT_SCENE;
    } catch {
        raw = DEFAULT_SCENE;
    }
    if (!raw || raw === "0" || raw.toLowerCase() === "off") return { index: -1, directUrl: "" };

    const lower = raw.toLowerCase();
    const exact = options.findIndex((o) => o.value.toLowerCase() === lower);
    if (exact >= 0) return { index: exact, directUrl: "" };
    const byText = options.findIndex((o) => o.text.toLowerCase().includes(lower));
    if (byText >= 0) return { index: byText, directUrl: "" };
    const byPath = options.findIndex((o) => o.value.toLowerCase().includes(lower));
    if (byPath >= 0) return { index: byPath, directUrl: "" };
    const asIndex = parseInt(raw, 10);
    if (Number.isFinite(asIndex) && asIndex >= 1 && asIndex <= options.length) {
        return { index: asIndex - 1, directUrl: "" };
    }
    if (/\.ply(\?|$)/i.test(raw) || /^https?:/i.test(raw)) return { index: -1, directUrl: raw };
    return { index: -1, directUrl: "" };
}

async function populateSceneSelector() {
    let scenes: { name: string; file: string }[] = [];
    try {
        const response = await fetch("scenes.json");
        if (!response.ok) {
            console.warn("scenes.json not found");
        } else {
            scenes = await response.json();
        }
    } catch (err) {
        console.warn("Failed to load scenes.json:", err);
    }

    for (const scene of scenes) {
        const option = document.createElement("option");
        option.value = scene.file;
        option.textContent = scene.name;
        sceneSelect.appendChild(option);
    }

    // ?scene= 预选；**缺省无参数时用 DEFAULT_SCENE**（访问首页即自动加载 Truck）。
    //   显式 `?scene=off` / `?scene=0` / `?scene=`（空串）⇒ 不预选，回到"手动选择"。
    const preset = resolvePresetScene(scenes.map((s) => ({ value: s.file, text: s.name })));
    if (preset.index >= 0) {
        const option = sceneSelect.options[preset.index + 1]; // +1: 第 0 项是占位 "-- Select a scene --"
        if (option) {
            sceneSelect.value = option.value;
            console.info(`[scene] ${option.textContent}（默认场景 / ?scene= 预选）`);
            void loadFromUrl(option.value);
        }
    } else if (preset.directUrl) {
        console.info(`[scene] ?scene= 直接加载：${preset.directUrl}`);
        void loadFromUrl(preset.directUrl);
    }
}

sceneSelect.addEventListener("change", (e) => {
    const target = e.target as HTMLSelectElement;
    const url = target.value;
    if (url) {
        // [2026-10-13] 默认**整页重载切场景**：就地切换依赖"旧场景状态被彻底清干净"，一旦有残留就整屏黑
        //   （用户实测：首个场景正常、切到别的场景全黑）。页面本来就支持 `?scene=` 直达，重载后机位、
        //   臂开关、像素比、RAF 门控都会按同一份逻辑重新套一遍 ⇒ 结果与首次进入完全一致、可复现。
        //   `?switch=inline` 保留原来的就地切换（配合 `[diag]` 一行诊断定位残留状态用）。
        if (new URLSearchParams(location.search).get("switch") !== "inline") {
            const u = new URL(location.href);
            u.searchParams.set("scene", url);
            console.info(`[scene] 整页重载切换 ⇒ ${u.toString()}`);
            // [MEMFIX 2026-12-03] 与低秩开关同一条路径：跳转前先释放旧场景的显存/内存，
            //   否则新旧两个文档同时持有完整场景（2× 峰值）⇒ 切几次后分配失败、黑屏。
            navigateWithTeardown(u.toString(), false);
            return;
        }
        void loadFromUrl(url);
    }
});

fileInput.addEventListener("change", (e) => {
    const target = e.target as HTMLInputElement;
    const file = target.files?.[0];
    if (file) {
        void loadFile(file);
    }
});

dropZone.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropZone.classList.add("drag-over");
});

dropZone.addEventListener("dragleave", () => {
    dropZone.classList.remove("drag-over");
});

dropZone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropZone.classList.remove("drag-over");
    const file = e.dataTransfer?.files[0];
    if (file) {
        void loadFile(file);
    }
});

dropZone.addEventListener("click", () => {
    fileInput.click();
});

/**
 * [2026-10-13] RAF 循环开关 —— 与 `bench-view.ts:129-138` 同一修复：
 *   `?shcache/lr/notx/nocolortx` 这些臂开关由**渲染程序自己读页面 URL** 决定，而低秩载荷（lrRank）
 *   与逐点变换表（transformsHeight）是在 PLY **流式解码过程中**才逐步挂到 Splat 上的。
 *   若此时已有 RAF 在 `renderer.render()`：第一帧就会在"数据没齐"的状态下建 RenderData
 *     · `?lr=1` ⇒ `sphericalHarmonics.lowRank` 缺失 ⇒ **每帧抛错、画面持续全黑**；
 *     · `?notx=1` ⇒ 运行期自证 `transformsHeight === 1` 判成 0 ⇒ 永久 `notx-rejected`。
 *   所以：**加载完成后再起循环**；切换场景前先停帧（见 loadFromUrl / loadFile）。
 */
let loopRunning = false;
let frameRef: ((now: number) => void) | null = null;

function startLoop(): void {
    if (loopRunning) return;
    loopRunning = true;
    if (frameRef) requestAnimationFrame(frameRef);
}

function stopLoop(): void {
    loopRunning = false;
}

/**
 * [MEMFIX 2026-12-03] 低秩开关 / 切场景**跳转前**的资源释放。
 *
 * 症状：低秩开关来回切十几次后报 `Array buffer allocation failed`，画面黑屏。
 *
 * 机制：开关点击走的是**整页导航**（`location.href = …`）。整页导航时**旧文档不会立刻消失**——
 *   它持有的东西包括：解码后的 PLY/QPLY 缓冲、`SplatData` 的位置/旋转/缩放数组、
 *   `SphericalHarmonicsData.rgb`（3 × 32 B/点）或低秩 `packed`（32 B/点）、`RenderData._data`（32 B/点），
 *   以及 GPU 侧的 3 张 SH 纹理 / rank 纹理 / 颜色缓存纹理。百万点量级合计 **300–500 MB**。
 *   于是每切一次都是 **2× 峰值**（旧文档 + 新文档同时活着）；来回几次后，下一次
 *   `new Uint32Array(...)`（V8：`RangeError: Array buffer allocation failed`）或
 *   `texImage2D/bufferData`（ANGLE：`Array buffer allocation failed`）就分配不出来 ⇒ 加载失败 ⇒ 黑屏。
 *
 * 这里在跳转前把能立刻归还的都归还：
 *   ① 停 RAF（不再有 draw 引用这些纹理）；
 *   ② `renderer.dispose()` 删 GL 纹理/缓冲/program（含 SH / rank / 颜色缓存 / 索引）；
 *   ③ `scene.reset()` 丢掉 Splat ⇒ 解码数组可被回收；
 *   ④ `WEBGL_lose_context.loseContext()` 让驱动**立刻**回收上下文占用的显存，不等 GC。
 */
function releaseGpuResources(): void {
    stopLoop();
    try {
        renderer.dispose();
    } catch (err) {
        console.warn("[mem] renderer.dispose() 抛错（继续跳转）", err);
    }
    try {
        scene.reset();
    } catch (err) {
        console.warn("[mem] scene.reset() 抛错（继续跳转）", err);
    }
    try {
        const lose = renderer.gl.getExtension("WEBGL_lose_context");
        lose?.loseContext();
    } catch (err) {
        console.warn("[mem] WEBGL_lose_context 不可用（跳过显式释放）", err);
    }
}

/** 已在跳转中：连点/重复触发直接忽略（每次多余导航都会再叠一份峰值内存）。 */
let leavingPage = false;

/**
 * 释放资源后再跳转。
 * `replace = true` ⇒ `location.replace()`：**不新增历史条目**，旧文档不会因为"可后退"而留在
 * BFCache 里（BFCache 会把整个 JS 堆连同大数组一起留住，是"切几次之后更容易崩"的另一半原因）。
 */
function navigateWithTeardown(url: string, replace = false): void {
    if (leavingPage) return;
    leavingPage = true;
    releaseGpuResources();
    if (replace) {
        location.replace(url);
    } else {
        location.href = url;
    }
}

// ============================================================================================
// [2026-12-03] 三级质量档（论文 §5.4.4「管线开关阶梯」）
// ============================================================================================
/**
 * 三档 = 论文臂表里连续的三行（`docs/thesis/ch7_stage2_o1.md` §2），按钮文案与臂名逐字对应：
 *
 *   ① Baseline Vert    level=0  不注入任何臂参数 ⇒ 顶点着色器逐点求 SH（历史基线臂 `base`）
 *   ② Expand Ablation  level=1  `shcache=frag&notx=1&nocolortx=1` ⇒ 片元生产遍 + **全 SH 展开**
 *   ③ Ours (LR-7)      level=2  `shcache=frag&lr=1&notx=1&nocolortx=1` ⇒ 片元生产遍 + 低秩 rank=7
 *
 * [2026-12-03 校准] 参数串与仓库里的**规范臂串逐字一致**（不再自创写法）：
 *   · ② = `docs/thesis/ch7_stage2_o1.md` §2 第 4 行 `frag+notx+nocolortx` = `&shcache=frag&notx=1&nocolortx=1`，
 *     与 `tools/ch7/ch7_color_gate.ps1` 的 `fragboth` 逐字相同；**不带 `lr`**（`lr=0` 与不写在
 *     `RenderProgram.ts:167` 的 `=== "1"` 判据下完全等价，但会让链接无法与规范臂串逐字对拷）。
 *   · ③ = 论文报数臂 FINAL `&shcache=frag&lr=1&notx=1&nocolortx=1`
 *     （`ch7_stage2_o1.md` §2 第 6 行、`ch7_color_gate.ps1` 的 `lrboth`、`ch7_c_links_final.py:23`、
 *     `ch7_offscreen_batch_20261008.md` §7、`ch7_strip_ct_ablation.md` §"部署臂（FINAL）完整口径"）。
 *   · `notx=1` 属于规范臂（不是可选加速），带运行期自证"单对象"：多对象场景会被判
 *     `+notx-rejected` 并作废该轮（`RenderProgram.ts:1774-1784`）。
 * ②→③ 只差 `lr` 一个开关（这正是论文里"低秩展开 vs 全 SH 展开"的消融对，唯一变量）；
 * ①→② 换的是整条 SH 求值路径（顶点着色器逐点 → 片元生产遍一次算完 + `notx` 把 M 提到 uniform）。
 *
 * **为什么点一下必须重载页面**：`LR_ENABLED`（`RenderProgram.ts:165`）、`NOTX_ENABLED`、
 * `NOCTX_ENABLED`、`LOW_RANK_RENDER_ENABLED`（`PLYLoader.ts:29`）全是**模块级 const**，在 import
 * 那一刻就固化；解码路径（低秩是否做 `C@B` 重建、是否产出 3 张全 SH 纹理）也在加载时定死
 * ⇒ 运行期改不了，只能改 URL 后重载。`scene=` 等其余参数原样保留（`new URL(location.href)` 起手）。
 */
const TIER_NAMES = ["Baseline Vert", "Expand Ablation", "Ours (LR-7)"] as const;
const TIER_PREFIX = ["①", "②", "③"] as const;

/** 每一档要写入 / 删除（`null`）的 URL 参数；`level` 本身由调用方统一写。 */
function tierUrlParams(level: number): Record<string, string | null> {
    if (level === 0) {
        // 基线臂：一条臂参数都不注入。`lr` 也一并删掉（留着 `lr=0` 虽等价，但会让
        // `__CH7_ARM__.switches` 出现一个不属于该臂的开关，报告核对时会误导）。
        return { shcache: null, lr: null, notx: null, nocolortx: null, arm: null };
    }
    // ②③ 都以片元生产遍为前提（低秩 rank 纹理与共享基 UBO 只在那一遍里上传/绑定）
    return {
        shcache: "frag",
        // ② 是 `frag+notx+nocolortx`：规范臂串里**没有** `lr`（`lr=0` 与不写等价，见上）
        lr: level === 2 ? "1" : null,
        notx: "1",
        nocolortx: "1",
        arm: null,
    };
}

/**
 * 判定"当前页面实际处在哪一档"。
 * 优先信 `level=`（`index.html` 的 head 脚本会把三档参数写全，见那里的注释）；
 * 手工拼的臂链接（显式 `?shcache=…&lr=…`，head 脚本不覆盖）则按参数反推，
 * 保证按钮高亮与 `__CH7_ARM__.arm` 说的是同一件事。
 * `lr` 的判据与 `RenderProgram.ts:167` 同源（`=== "1"`）⇒ 显式 `lr=0` / 不写 `lr` 都落到 ②。
 */
function detectTierLevel(): 0 | 1 | 2 {
    const q = new URLSearchParams(location.search);
    const lv = parseInt(q.get("level") || "", 10);
    if (lv === 0 || lv === 1 || lv === 2) return lv as 0 | 1 | 2;
    if (q.get("shcache") !== "frag") return 0; // 没有片元生产遍 ⇒ 顶点路径 = 基线档
    return q.get("lr") === "1" ? 2 : 1;
}

/** 当前生效的臂（`__CH7_ARM__` 由 RenderProgram 在首帧发布）+ 档位，写到面板上。 */
function refreshArmLine(): void {
    const arm = (window as unknown as { __CH7_ARM__?: { arm: string; switches: string } }).__CH7_ARM__;
    const level = detectTierLevel();
    const tier = `${TIER_PREFIX[level]} ${TIER_NAMES[level]}`;
    hudArmLine.textContent = arm ? `Arm: ${arm.arm} · level=${level} (${tier})` : `Arm: -- (level=${level})`;
    if (arm) hudArmLine.title = arm.switches;
}

/** 按钮文案 / 高亮 / 可用性：当前档禁用（再点一次只是重载同一份配置）。 */
function refreshTierButtons(): void {
    const active = detectTierLevel();
    for (const btn of hudTierButtons) {
        const lv = parseInt(btn.dataset.level || "", 10);
        const isActive = lv === active;
        btn.classList.toggle("active", isActive);
        btn.disabled = isActive || benchRunning || leavingPage;
        const params = tierUrlParams(lv);
        const spec = Object.entries(params)
            .map(([k, v]) => (v === null ? `删 ${k}` : `${k}=${v}`))
            .join(" ");
        btn.title =
            `level=${lv} · ${TIER_NAMES[lv] ?? "?"}\n${lv === 0 ? "（基线臂：不注入任何臂参数，顶点着色器逐点算 SH）" : spec}` +
            `\n点击 = 释放显存后整页重载（scene 等其余参数原样保留）`;
    }
}

/** 切档：写 URL（保留其余参数）→ 释放资源 → 整页重载。 */
function switchTier(level: number): void {
    if (leavingPage || benchRunning) return;
    if (level === detectTierLevel()) return;
    const u = new URL(location.href);
    u.searchParams.set("level", String(level));
    for (const [k, v] of Object.entries(tierUrlParams(level))) {
        if (v === null) u.searchParams.delete(k);
        else u.searchParams.set(k, v);
    }
    // [MEMFIX 2026-12-03] 先禁用全部按钮：连点会连发多次整页导航，每次都叠一份峰值内存
    //   （旧文档的解码数组 + GL 纹理与新文档同时存活）。详见 navigateWithTeardown 的注释。
    for (const btn of hudTierButtons) btn.disabled = true;
    hudBenchBtn.disabled = true;
    console.info(`[tier] 切到 ${TIER_NAMES[level]}（level=${level}）⇒ ${u.toString()}`);
    navigateWithTeardown(u.toString(), true);
}

/**
 * `__CH7_ARM__` 由 `RenderProgram.publishEffectiveArm()` 在**首帧**才发布（`RenderProgram.ts:1769-1833`），
 * 而 `setupTierSwitch()` 跑在场景加载之前 ⇒ 直接读只会得到 `Arm: --`。
 * 这里轮询到出现为止（最多 `deadlineMs`）：面板上的臂标签必须反映**实际生效**的臂，
 * 它是"链接标 A 实跑 B"的唯一现场证据（仓库纪律见 `docs/thesis/ch7_stage0_report.md`）。
 */
function watchArmPublish(deadlineMs = 20000): void {
    const t0 = performance.now();
    const tick = (): void => {
        if ((window as unknown as { __CH7_ARM__?: unknown }).__CH7_ARM__) {
            refreshArmLine();
            return;
        }
        if (performance.now() - t0 > deadlineMs) return;
        window.setTimeout(tick, 250);
    };
    window.setTimeout(tick, 250);
}

/**
 * 绑定三档按钮 + ⚡ 离屏吞吐按钮。尽早调用（`main()` 里）：加载中 / 加载失败时也能点，
 * 切档本身就是"换个配置重载"，不依赖当前场景是否加载成功。
 */
function setupTierSwitch(): void {
    const active = detectTierLevel();
    for (const btn of hudTierButtons) {
        const lv = parseInt(btn.dataset.level || "", 10);
        btn.textContent = `${TIER_PREFIX[lv] ?? ""} ${TIER_NAMES[lv] ?? `level=${lv}`}`;
        btn.addEventListener("click", () => switchTier(lv));
    }
    hudBenchBtn.addEventListener("click", () => {
        void runOffscreenBenchmark();
    });
    refreshTierButtons();
    refreshArmLine();
    watchArmPublish();
    updateBenchLine(
        `Bench: 未运行（点 ⚡ 跑 ${BENCH_TARGET_W}×${BENCH_TARGET_H} 离屏吞吐：` +
            `${OFFSCREEN_DEFAULTS.warmupFrames} 预热 + ${OFFSCREEN_DEFAULTS.numRuns}×${OFFSCREEN_DEFAULTS.framesPerRun} 帧；` +
            `当前 ${TIER_PREFIX[active]} ${TIER_NAMES[active]}）`,
    );
}

// ============================================================================================
// [2026-12-03] ⚡ 离屏吞吐基准（页面按钮版）
// ============================================================================================
/**
 * 为什么需要这个按钮：面板上的 `FPS` 走 `requestAnimationFrame`，**被显示器的 vsync 封顶**
 * （手机 60/120 Hz、桌面 60/144 Hz）。三档之间的差距在桌面 GPU 上常常小于一帧的刷新预算
 * ⇒ 三档读数会一模一样，看不出"这一档到底值不值得开"。离屏基准把画面画到**不呈现的 FBO** 上，
 * 并用 `MessageChannel` 宏任务链驱动（`setTimeout(0)` 会被 4 ms 钳制、rAF 会被刷新率封顶），
 * 于是读数反映的是**渲染吞吐**而不是屏幕刷新率。
 *
 * ## [2026-12-03 校准] 协议内核改为**直接调用** `bench/bench-offscreen.ts` 的 `runOffscreenProtocol`
 *
 * 此前 demo 里手抄了一份 `runBenchProtocol`，与 bench 是**两份代码**，于是口径必然漂移。核对后
 * 逐项对齐（现在连代码都是同一份）：
 *   ① 批次内提交方式 —— bench 的 `renderFrame` 就是 `this.frameRender()` → `renderer.render(scene, camera)`
 *      （`bench-measure.ts:624-628`），`beforeFrame` / `afterFrame` 与它**在同一次同步迭代里**；
 *      宏任务让出只发生在 `i % tickEvery === 0`（`bench-offscreen.ts:519/548`），缺省 16 帧一次。
 *      ⇒ 不存在"每帧过一次 MessageChannel / 等 Fence Gate"的拆流水线问题；本页与它逐字同构。
 *   ② 预热/批数/帧数 —— 用 `OFFSCREEN_DEFAULTS`（warmup 90 / runs 5 / frames 300，`bench-shared.ts:486`）。
 *      旧的 20/3×20 只有论文协议的 1/15 采样量，桌面同臂漂移（仓库实测 620 vs 368，见
 *      `docs/thesis/ch7_desktop_investigation_status.md` §30）足以把档位差完全抹平。
 *   ③ 同步策略 —— `resolveOffscreenSyncMode(offscreenSyncMode(), timer.supported)`，与
 *      `BenchCase.enableOffscreenTarget()`（`bench-measure.ts:484-500`）同一条回落链；
 *      `timingEndAfterDrain` 只在 `batch` 且 `?twindow=drain`（缺省）时打开，与 `bench-measure.ts:600-612` 一致。
 *   ④ 驱动 —— `throughputDriver()`；本页没有 `benchmode=`，缺省会是 `raf`（在屏口径），
 *      因此这里显式落到 `msgchannel`（离屏协议口径），`?driver=` 可覆盖。
 *
 * ## 相机 / 焦距 / 分辨率：与 `cam=flux&res=1600x1063` **逐字同参**
 * 这是"三档读数不可比"的第二个真因（详见 `runOffscreenBenchmark` 里的长注释）：
 *   bench 的 `cam=flux` 是 `camera.data.fx = asset.focal_px`（**1159.588，不随画布缩放**，
 *   `bench-measure.ts:1539-1540`），而演示页的交互视口把焦距按 `canvasW/1959` 缩放过
 *   （`applyFluxCameraDefault`），若基准期间再按 `1600/savedW` 缩一次，得到 fx=947.2 ⇒ 水平 FOV 80.4°，
 *   而 bench 是 69.2° ⇒ 取景/像素负载都不同。所以基准期间**把 fx/fy 钉成 focal_px**。
 *
 * URL 可覆盖：`?warmup= / ?frames= / ?runs= / ?tickevery= / ?sync= / ?fences= / ?twindow= / ?driver= / ?benchfocal=`。
 */
const BENCH_TARGET_W = 1600;
const BENCH_TARGET_H = 1063;
/**
 * `bench/data/bench-flux-camera.json` 的 `focal_px`（Flux 原代码的像素焦距）。
 * bench 的 `cam=flux` 把它**原样**写进 `camera.data.fx/fy`（`bench-measure.ts:1539`），
 * 不随画布宽缩放 ⇒ 配 `res=1600x1063` 时水平 FOV = 2·atan(800/1159.588) ≈ 69.2°。
 * 演示页要能和表 5.16 并列，必须用同一个像素焦距。
 */
const BENCH_FOCAL_PX = 1159.5880733038064;
/** 物理上限守卫在**内核里**（`bench-offscreen.ts` 的 `OFFSCREEN_MAX_PLAUSIBLE_FPS = 5000`），此处不再重复一份。 */
/** `sessionStorage` 键：记住上一档的基准现场（分辨率/焦距/机位），用于跨档一致性自检。 */
const BENCH_SIGNATURE_KEY = "gsm-demo-bench-signature-v1";

/** 是否正在跑离屏基准（期间：档位按钮禁用、rAF 停帧、切档被忽略）。 */
let benchRunning = false;

function updateBenchLine(text: string): void {
    hudBenchLine.textContent = text;
}

/** 把门的累计诊断快照成 bench 内核要的形状（与 `BenchCase.offscreenGateSample()` 逐字同构）。 */
function benchGateSample(gate: NonBlockingFrameGate): OffscreenGateSample {
    return {
        fenceWaitMs: gate.waitTotalMs,
        fencesMax: gate.maxInFlightSeen,
        fencesLimit: gate.maxInFlight,
        forcedDrains: gate.forcedDrains,
        firstPollSignaled: gate.firstPollSignaled,
    };
}

/**
 * 结果 → 面板文字（**两个口径同时给**，不二选一）。
 *
 * 为什么必须同时显示：`OffscreenGpuTimer.begin()/end()`（`OffscreenBenchTarget.ts:259/291`）由
 * `gate.beginFrame()/afterFrame()`（同文件 783/826）包在 **`renderer.render()` 的前后** ⇒ 它量的是
 * "这一帧在 GPU 上真正执行了多少毫秒"，**含 `shcache=frag` 的生产遍 + FBO 切换 + 主 pass**。
 * 而墙钟口径在 `gputimer` 模式下只量到 CPU 提交速率（本环境 `finish()`/`clientWaitSync` 都不阻塞，
 * 实测会出现 37k–67k FPS 这种物理上不可能的数），在 `batch` 模式下则把 run 末一次排空算进窗口。
 * 两个口径在"双 pass + FBO 切换"的档位（②③）上**必然不同**，只报一个就无法判断差异来自哪一侧。
 */
function formatBenchOutcome(o: OffscreenProtocolResult, syncLabel: string, extra: string): string {
    const level = detectTierLevel();
    const arm = (window as unknown as { __CH7_ARM__?: { arm: string } }).__CH7_ARM__;
    const fps = (v: number | undefined): string => (v !== undefined && Number.isFinite(v) ? v.toFixed(1) : "-");
    const ms = (v: number | undefined): string => (v !== undefined && Number.isFinite(v) ? v.toFixed(2) : "-");
    // 【注意】内核的 `result.fps` 是**主指标**（有 GPU 样本时就是 GPU 口径，见 `bench-offscreen.ts:637-649`），
    // 墙钟口径只在 `runs[].fps` 里 ⇒ 这里自己聚合，才能把两个口径同时列出来。
    const wall = meanStd(o.runs.map((r) => r.fps));
    const wallMs = wall.mean > 0 ? 1000 / wall.mean : undefined;
    const gpuMean = o.gpuFps.n > 0 ? o.gpuFps.mean : undefined;
    const head =
        `Bench: ${TIER_PREFIX[level]} ${TIER_NAMES[level]} · arm=${arm?.arm ?? "?"} · level=${level}` +
        ` · ${o.warmupFrames} 预热 + ${o.runs.length}×${o.framesPerRun} 帧 · ${BENCH_TARGET_W}×${BENCH_TARGET_H} 离屏`;
    const wallLine =
        `\n  Wall FPS ${fps(wall.mean)} ±${fps(wall.std)}  (${ms(wallMs)} ms/帧)` +
        `   每批 ${o.runs.map((r) => r.fps.toFixed(0)).join(" / ")}`;
    const gpuLine =
        `\n  GPU  FPS ${fps(gpuMean)} ±${fps(o.gpuFps.std)}  (${ms(o.gpuMsMedian)} ms/帧)` +
        `   每批 ${o.runs.map((r) => (r.gpuFps !== undefined ? r.gpuFps.toFixed(0) : "-")).join(" / ")}`;
    const ctx =
        `\n  口径=${o.fpsSource} · 同步=${syncLabel}${o.driverCapped ? "(贴驱动地板)" : ""}` +
        ` · GPU 样本 ${o.gpuSamples}/${o.gpuMisses} · 栅栏 ${o.fencesMax}/${o.fencesLimit}` +
        ` · 让出 ${o.tickEvery} 帧/次 (${ms(o.tickMsMedian)} ms)${extra}`;
    return (
        head +
        wallLine +
        gpuLine +
        ctx +
        (o.plausible ? "" : `\n  ⚠ ${o.implausibleReason || o.note}`)
    );
}

/**
 * 跑协议本体 —— **直接调用 bench 的 `runOffscreenProtocol`**（`bench/bench-offscreen.ts`），
 * 钩子接法与 `BenchCase.runOffscreenFrames()`（`bench-measure.ts:588-657`）逐项对齐：
 *
 *   · `beforeFrame` → `gate.beginFrame()`：`gputimer` 模式下 `timer.begin()`，其余模式空实现；
 *   · `renderFrame` → `renderer.render(scene, camera)`：**一次同步提交整帧**（含 `shcache=frag` 的
 *     片元生产遍 + 主 pass；`WebGLRenderer.render()` 在有离屏目标时自己 bind/unbind，见 `WebGLRenderer.ts:126-134`）；
 *   · `afterFrame` → `gate.afterFrame()`：`gputimer` 下 `timer.end()` + `collect()`；`batch` 下**什么都不做**；
 *   · `endRun` → `gate.drainAll()` + `timer.waitForPending()`：只在批末（计时区间之外）排空一次；
 *   · `tickEveryFrames` → `offscreenTickEvery()`（缺省 16）：宏任务让出频率与 bench 同源。
 *
 * 因此"每帧切宏任务 / 每帧等栅栏"这条怀疑不成立：帧内是纯同步提交，`await` 只发生在每 16 帧
 * （`bench-offscreen.ts:519` 预热、`:548` 计帧窗口，两处判据完全一样）。
 */
async function runBenchProtocol(
    gate: NonBlockingFrameGate,
    timer: OffscreenGpuTimer,
    mode: "each" | "fence" | "gputimer" | "batch" | "none",
    driver: ThroughputDriver,
): Promise<OffscreenProtocolResult> {
    const warmup = offscreenWarmupFrames();
    const framesPerRun = offscreenFramesPerRun();
    const runsCount = offscreenRunCount();
    updateBenchLine(
        `Bench: 预热 ${warmup} 帧 → ${runsCount}×${framesPerRun} 帧…（${BENCH_TARGET_W}×${BENCH_TARGET_H} 离屏 · ${mode}）`,
    );
    return await runOffscreenProtocol({
        framesPerRun,
        numRuns: runsCount,
        warmupFrames: warmup,
        // `batch` 策略：计时终点取在 run 末排空**之后**（否则只量到提交速率）；
        // `?twindow=frame` 可把排空移出窗口（诊断用），判据与 bench 逐字一致。
        timingEndAfterDrain: mode === "batch" && resolveTimingWindowFromUrl().afterDrain,
        tickEveryFrames: offscreenTickEvery(),
        driver,
        hooks: {
            beforeFrame: () => gate.beginFrame(),
            renderFrame: () => {
                renderer.render(scene, camera);
            },
            afterFrame: () => {
                gate.afterFrame();
                return benchGateSample(gate);
            },
            endRun: async () => {
                gate.drainAll();
                // 把还在 GPU 队列里的计时查询等回来（发生在计时区间之外，不影响已取的点）
                await timer.waitForPending(3000);
            },
            gpuMsSamples: () => timer.samples,
            gpuMisses: () => timer.misses,
            gpuDiag: () => timer.diagLine(),
            stopped: () => leavingPage,
        },
    });
}

/**
 * 基准现场签名（跨档一致性自检用）。**三档必须完全相同**，否则读数不可横向比较：
 *   · `res` —— 离屏 FBO 与 canvas 后备尺寸（`1600×1063`）；
 *   · `fx`  —— 像素焦距（现在钉成 `focal_px`，与窗口尺寸无关）；
 *   · `pose`—— 机位（默认由 `applyFluxCameraDefault()` 设为 Flux `default_view`，
 *              但用户一旦拖拽/缩放，三档之间就会不同 ⇒ 必须暴露出来）；
 *   · `scene`/`warmup`/`frames`/`runs` —— 场景与协议参数。
 */
interface BenchSignature {
    res: string;
    fx: number;
    pose: [number, number, number];
    scene: string;
    warmup: number;
    frames: number;
    runs: number;
}

/**
 * 记录本次现场并与**上一档**（`sessionStorage` 跨整页重载存活）比对，返回一行提示。
 *
 * 为什么需要它：三档之间是**三次独立的整页重载**，窗口尺寸 / 机位 / URL 上的协议参数都可能被改过；
 * 只要其中一项变了，"①③一样、②更慢"这种比较就没有意义。把差异直接写在 `#hud-bench` 上，
 * 比让人肉眼看 URL 可靠（与仓库的"臂标签自证"同一纪律：`__CH7_ARM__` 不信 URL，这里也不信记忆）。
 */
function checkBenchSignature(cur: BenchSignature): string {
    const r3 = (v: number): number => Number(v.toFixed(3));
    const norm = {
        res: cur.res,
        fx: r3(cur.fx),
        pose: [r3(cur.pose[0]), r3(cur.pose[1]), r3(cur.pose[2])],
        scene: cur.scene,
        warmup: cur.warmup,
        frames: cur.frames,
        runs: cur.runs,
    };
    let prev: typeof norm | null = null;
    try {
        const raw = sessionStorage.getItem(BENCH_SIGNATURE_KEY);
        if (raw) prev = JSON.parse(raw) as typeof norm;
    } catch {
        prev = null;
    }
    try {
        sessionStorage.setItem(BENCH_SIGNATURE_KEY, JSON.stringify(norm));
    } catch {
        /* 隐私模式 / 配额不足：只是失去自检，不影响测量 */
    }
    if (!prev) return " · 现场签名已记录（切到下一档会自动比对）";
    const diffs: string[] = [];
    if (prev.res !== norm.res) diffs.push(`res ${prev.res}→${norm.res}`);
    if (prev.fx !== norm.fx) diffs.push(`fx ${prev.fx}→${norm.fx}`);
    if (prev.scene !== norm.scene) diffs.push(`scene ${prev.scene}→${norm.scene}`);
    if (prev.warmup !== norm.warmup || prev.frames !== norm.frames || prev.runs !== norm.runs) {
        diffs.push(`协议 ${prev.warmup}+${prev.runs}×${prev.frames}→${norm.warmup}+${norm.runs}×${norm.frames}`);
    }
    const dp = Math.max(
        Math.abs((prev.pose[0] ?? 0) - norm.pose[0]),
        Math.abs((prev.pose[1] ?? 0) - norm.pose[1]),
        Math.abs((prev.pose[2] ?? 0) - norm.pose[2]),
    );
    if (dp > 1e-3) diffs.push(`机位差 ${dp.toFixed(3)}（是否拖拽/缩放过相机？）`);
    return diffs.length === 0
        ? " · 现场签名与上一档一致 ✓"
        : `\n  ⚠ 现场与上一档不同（读数不可横向比较）：${diffs.join("；")}`;
}

/**
 * 臂自证（回答"这一轮**真的**走了生产遍吗"）。
 *
 * `__CH7_ARM__` 由 `RenderProgram.publishEffectiveArm()` 按**实际创建成功的 program** 发布
 * （`RenderProgram.ts:1786-1800`：`shCacheActive = this._shCache && this._shCacheProgram !== null`），
 * 因此它能证明"生产遍程序存在且被使用"，而 URL 只能证明"请求了什么"。三档的期望值：
 *   ① `arm=base`；② `arm=frag…`；③ `arm=lr…`；
 * 且都必须 `shfreeze=0` —— 否则生产遍被冻结（`produceNow` 恒 false，`RenderProgram.ts:2950`），
 * ②③ 测到的就变成"主 pass 只读缓存"，与本档定义不符。
 */
function benchArmCheck(): string {
    const arm = (window as unknown as { __CH7_ARM__?: { arm: string; switches?: string } }).__CH7_ARM__;
    const level = detectTierLevel();
    if (!arm) return "\n  ⚠ 未取到 __CH7_ARM__（首帧还没渲染过？）⇒ 无法确认实际生效的臂";
    const sw = arm.switches ?? "";
    const problems: string[] = [];
    if (level === 0 && arm.arm !== "base") problems.push(`期望 arm=base，实际 ${arm.arm}`);
    if (level === 1 && !arm.arm.startsWith("frag")) problems.push(`期望 arm=frag…，实际 ${arm.arm}`);
    if (level === 2 && !arm.arm.startsWith("lr")) problems.push(`期望 arm=lr…，实际 ${arm.arm}`);
    if (level > 0 && /shfreeze=(?!0\b)\d+/.test(sw)) problems.push(`shfreeze≠0 ⇒ 生产遍被冻结（${sw}）`);
    if (level > 0 && arm.arm.includes("+notx-rejected")) {
        problems.push("notx 被运行期否决（多对象场景？）⇒ 与规范臂不同");
    }
    return problems.length > 0
        ? `\n  ⚠ 臂自证不一致：${problems.join("；")}`
        : ` · 臂自证 ✓ ${arm.arm}`;
}

/**
 * ⚡ 按钮入口：**保存现场 → 切基准分辨率/焦距 → 建离屏目标 → 跑协议 → 还原现场**。
 * 还原放在 `finally` 里：即使中途抛错（FBO 不完整、显存不足、上下文丢失），
 * 用户回到交互时分辨率 / DPR / 焦距 / 机位 / RAF 也必须是原来的样子。
 */
async function runOffscreenBenchmark(): Promise<void> {
    if (benchRunning || leavingPage) return;
    if (getSplatVertexCount() <= 0) {
        updateBenchLine("Bench: 场景未就绪（等场景加载完再点）");
        return;
    }
    const gl = renderer.gl;
    const timer = new OffscreenGpuTimer(gl);
    // 同步策略与 bench 走**同一条回落链**（`BenchCase.enableOffscreenTarget()`，`bench-measure.ts:484-500`）：
    //   请求 `sync=gputimer`（缺省）→ 扩展不可用时回落 `batch`（批末排空 + 计时终点在排空之后）。
    const decided = resolveOffscreenSyncMode(offscreenSyncMode(), timer.supported);
    const mode = decided.mode;
    const syncLabel = syncPolicyLabelWithNote(mode, offscreenMaxFencesInFlight(), decided.fallback);
    const gate = new NonBlockingFrameGate(
        gl,
        offscreenMaxFencesInFlight(),
        mode,
        { withTargetBound: <T,>(fn: () => T): T => renderer.withOffscreenTargetBound(fn) },
        timer,
    );
    // 驱动：本页没有 `benchmode=`，`bench-shared.throughputDriver()` 会退回 `raf`（在屏口径），
    // 所以离屏基准这里**显式**落 `msgchannel`（与 `?benchmode=offscreen-paper-match` 同口径）；
    // `?driver=raf|timer|msgchannel` 可覆盖（与 bench 同名参数同义）。
    const explicitDriver = benchParam("driver", "").trim();
    const driver: ThroughputDriver =
        explicitDriver === "raf" || explicitDriver === "timer" || explicitDriver === "msgchannel"
            ? (explicitDriver as ThroughputDriver)
            : "msgchannel";

    benchRunning = true;
    stopLoop(); // 基准期间不再有 rAF 抢帧（与 bench 的 `?noraf=1` 同效）
    hudBenchBtn.disabled = true;
    refreshTierButtons();

    // ---- 保存现场 ----
    const savedFx = camera.data.fx;
    const savedFy = camera.data.fy;
    const savedW = renderer.canvas.width;
    const savedPosition = camera.position;
    const savedRotation = camera.rotation;
    let outcome: OffscreenProtocolResult | null = null;
    let benchFocal = BENCH_FOCAL_PX;
    let signatureNote = "";
    let progressTimer: number | null = null;

    try {
        setBenchmarkResolution(BENCH_TARGET_W, BENCH_TARGET_H);
        // ------------------------------------------------------------------------------------
        // 【关键 3/3】焦距必须与 bench 的 `cam=flux&res=1600x1063` **同参**，不能按画布比例缩。
        //   代码事实：
        //     · `CameraData.setSize()` 只改投影分母、**不动 fx/fy**（`CameraData.ts:55-59`）；
        //       `fx` 的 setter 会重建投影（同文件 66-71）；
        //       `renderer.setSize()` 把 canvas **后备像素**尺寸喂给 `camera.data.setSize()`
        //       （`RenderProgram.ts:1979`）⇒ fx 的单位是后备像素。
        //     · bench 的 `cam=flux` 是 `camera.data.fx = asset.focal_px`（1159.588，**不随画布缩放**，
        //       `bench-measure.ts:1539-1540`）；配合 `res=1600x1063` ⇒ 水平 FOV ≈ 69.2°。
        //     · 演示页的交互视口把焦距按 `canvasW/1959` 缩放过（`applyFluxCameraDefault`）⇒
        //       这里若再按 `1600/savedW` 缩一次会得到 fx≈947.2（FOV 80.4°）⇒ 取景更宽、像素负载更小，
        //       与表 5.16 不可并列；而且它随窗口宽度变化（三档之间窗口一变就漂）。
        //   ⇒ 默认把 fx/fy 钉成 `focal_px`；`?benchfocal=scale` 保留旧的按比例缩放（仅对照用）。
        // ------------------------------------------------------------------------------------
        const focalMode = (benchParam("benchfocal", "flux") || "flux").toLowerCase();
        if (focalMode === "scale") {
            benchFocal = savedFx * (BENCH_TARGET_W / Math.max(1, savedW));
            console.info(
                `[bench] ?benchfocal=scale ⇒ fx=${benchFocal.toFixed(2)}（按 ${BENCH_TARGET_W}/${savedW} 缩放，仅对照用）`,
            );
        }
        camera.data.fx = benchFocal;
        camera.data.fy = benchFocal;
        camera.update();
        if (!renderer.createOffscreenTarget(BENCH_TARGET_W, BENCH_TARGET_H)) {
            throw new Error("离屏渲染目标创建失败（FBO 不完整 / 显存不足），详见 console 的 [WebGLRenderer] 一行");
        }
        // ---- 现场签名自检：三档必须是"同分辨率 + 同焦距 + 同机位 + 同协议参数" ----
        signatureNote = checkBenchSignature({
            res: `${BENCH_TARGET_W}x${BENCH_TARGET_H}`,
            fx: benchFocal,
            pose: [camera.position.x, camera.position.y, camera.position.z],
            scene: benchParam("scene", "default"),
            warmup: offscreenWarmupFrames(),
            frames: offscreenFramesPerRun(),
            runs: offscreenRunCount(),
        });
        console.info(
            `[bench] 现场：res=${BENCH_TARGET_W}x${BENCH_TARGET_H} fx=fy=${benchFocal.toFixed(3)} ` +
                `fovH=${((2 * Math.atan(BENCH_TARGET_W / 2 / benchFocal) * 180) / Math.PI).toFixed(2)}° ` +
                `sync=${syncLabel} driver=${driver} tickevery=${offscreenTickEvery()} ` +
                `${offscreenWarmupFrames()} 预热 + ${offscreenRunCount()}×${offscreenFramesPerRun()} 帧`,
        );
        // ---- 进度回显（协议内核没有逐批回调；用 GPU 计时样本数当"已画帧数"的活体指示）----
        const totalFrames = offscreenWarmupFrames() + offscreenRunCount() * offscreenFramesPerRun();
        progressTimer = window.setInterval(() => {
            updateBenchLine(
                `Bench: 跑协议中… 已出样本 ${timer.samples.length}/${totalFrames}` +
                    `（${offscreenWarmupFrames()} 预热 + ${offscreenRunCount()}×${offscreenFramesPerRun()} 帧 · ${mode}）`,
            );
        }, 500);
        outcome = await runBenchProtocol(gate, timer, mode, driver);
    } catch (err) {
        console.error("[bench] 离屏基准失败", err);
        updateBenchLine(`Bench: 失败 — ${err instanceof Error ? err.message : String(err)}`);
    } finally {
        if (progressTimer !== null) window.clearInterval(progressTimer);
        // ---- 还原现场（顺序：离屏目标 → 焦距/机位 → 自动缩放 → DPR 策略 → RAF）----
        renderer.disposeOffscreenTarget();
        camera.data.fx = savedFx;
        camera.data.fy = savedFy;
        camera.position = savedPosition;
        camera.rotation = savedRotation;
        camera.update();
        renderer.enableAutoResize(); // 内部 resize()：此时 pixelRatio 仍是 1
        adjustPixelRatio(); // 按 DPR 策略恢复（与首次加载同一条路径，会再 resize 一次）
        benchRunning = false;
        hudBenchBtn.disabled = false;
        refreshTierButtons();
        refreshArmLine(); // 首帧后 `__CH7_ARM__` 才有值，这里顺手刷一次臂标签
        startLoop();
    }

    if (outcome) {
        const text = formatBenchOutcome(outcome, syncLabel, signatureNote + benchArmCheck());
        updateBenchLine(text);
        hudBenchLine.title =
            `同步策略：${syncLabel}；口径：${outcome.fpsSource}；驱动：${driver}（每 ${outcome.tickEvery} 帧让出一次）；` +
            `${outcome.warmupFrames} 帧预热 + ${outcome.runs.length} 批 × ${outcome.framesPerRun} 帧；` +
            `目标 ${BENCH_TARGET_W}×${BENCH_TARGET_H} 离屏 FBO；fx=fy=${benchFocal.toFixed(3)}；` +
            `GPU 计时样本 ${outcome.gpuSamples}（丢弃 ${outcome.gpuMisses}）；${outcome.gpuDiag}`;
        console.info(`[bench] ${text.replace(/\n\s*/g, " ")}`);
        console.table(
            outcome.runs.map((r, i) => ({
                batch: i + 1,
                frames: r.frames,
                "wall ms": r.elapsedMs.toFixed(1),
                "wall FPS": r.fps.toFixed(1),
                "GPU ms": r.gpuMsMedian !== undefined ? r.gpuMsMedian.toFixed(3) : "-",
                "GPU FPS": r.gpuFps !== undefined ? r.gpuFps.toFixed(1) : "-",
                "GPU n": r.gpuSamples,
            })),
        );
        console.info(
            `[bench] gpu_diag: ${outcome.gpuDiag}` +
                `\n[bench] 三档对比请分别点 ①②③ 后各跑一次（同机同场景；注意热降频，隔几秒再跑第二档）。` +
                `①③ 相近、② 偏慢在桌面 dGPU 上是**已知结果**（docs/thesis/ch7_desktop_investigation_status.md §30：` +
                `BASE 471.1 vs FRAG_FULL 368.2；移动端才是 base 58.9 → frag 74.2 → +notx/nocolortx 86 → +lr 98.1）。`,
        );
    }
}

/**
 * [2026-10-13] `?lr=1` 载荷自证：加载完成后确认低秩载荷确实挂上了（缺了就会全黑，见 startLoop 注释）。
 * [2026-12-03] 追加"不报错但画面错"的组合告警：`lr=1` 若没有 `shcache=frag`，rank 纹理与共享基 UBO
 *   只在片元生产遍里上传/绑定（`RenderProgram.ts:3207-3259`），主 pass 采不到 `a_j` ⇒ 只剩 DC 项 ⇒ 画面发灰。
 *   `lr=0` 则是正常的全 SH 路径，这里只回显一行 info 便于和部署臂对照。
 */
function logLowRankSelfCheck(): void {
    const q = new URLSearchParams(location.search);
    if (!q.has("lr")) return;
    if (q.get("lr") !== "1") {
        console.info("[lr] lr=0 ⇒ 全 SH 路径（加载期重建 45 维 + 3 张 SH 纹理）");
        return;
    }
    if (q.get("shcache") !== "frag") {
        console.warn(
            "[lr] lr=1 但缺少 shcache=frag ⇒ 低秩 rank 纹理/共享基 UBO 只在片元生产遍里上传绑定" +
                "（RenderProgram.ts:3207-3259），主 pass 采不到 a_j ⇒ 只画 DC 项、画面发灰。" +
                "请改用 ?shcache=frag&lr=1&nocolortx=1（即默认部署臂，或 ?arm=full）",
        );
    }
    const splat = scene.objects.find((o) => o instanceof SPLAT.Splat) as SPLAT.Splat | undefined;
    const lowRank = (splat?.data as unknown as { sphericalHarmonics?: { lowRank?: unknown } } | undefined)
        ?.sphericalHarmonics?.lowRank;
    if (lowRank) {
        console.info("[lr] 载荷自证：sphericalHarmonics.lowRank 存在 ✓");
    } else {
        console.warn(
            "[lr] 载荷自证：sphericalHarmonics.lowRank **缺失** ⇒ 请去掉 lr=1（用 ?arm=base），否则每帧抛错、画面全黑",
        );
    }
}

/** [2026-10-13] 非阻塞错误横幅。替代 `alert`：阻塞弹窗会把页面留在"停帧 + 黑屏"状态，手机端还会吞掉控制台信息。 */
function flashLoadError(msg: string, retry = false): void {
    let el = document.getElementById("load-error-banner");
    if (!el) {
        el = document.createElement("div");
        el.id = "load-error-banner";
        el.style.cssText =
            "position:fixed;left:12px;bottom:12px;max-width:72vw;padding:10px 14px;border-radius:6px;" +
            "background:rgba(127,29,29,.92);color:#fff;font:13px/1.5 ui-monospace,monospace;z-index:20;white-space:pre-wrap";
        document.body.appendChild(el);
    }
    // [MEMFIX 2026-12-03] `retry = true` ⇒ 横幅可点：直接整页重载（显存/内存不足后没有别的恢复手段）。
    if (retry) {
        el.textContent = `${msg}\n\n[ 点击本横幅重新加载页面 ]`;
        el.style.cursor = "pointer";
        el.onclick = () => location.reload();
    } else {
        el.textContent = msg;
        el.style.cursor = "default";
        el.onclick = null;
    }
}

/**
 * [MEMFIX 2026-12-03] 错误文本是否属于"内存/显存分配失败"这一类。
 * V8 抛 `RangeError: Array buffer allocation failed`，ANGLE/GL 侧报 `Array buffer allocation failed`
 * 或 `GL_OUT_OF_MEMORY`，三者都落在这一条判定里。
 */
function isAllocationFailure(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err ?? "");
    return /allocation failed|out of memory|Array buffer|GL_OUT_OF_MEMORY/i.test(msg);
}

/** 渲染期异常只报一次（否则每帧刷屏，手机端控制台直接刷爆）。 */
let renderFailureReported = false;

/**
 * [MEMFIX 2026-12-03] 渲染循环里抛错时的收口：停帧 + 页面可见提示 + 只报一次。
 * 之前的写法没有 try/catch ⇒ 异常每帧抛出，画面黑屏而页面上没有任何说明（只有 console 里能看到）。
 */
function reportRenderFailure(err: unknown): void {
    if (renderFailureReported) return;
    renderFailureReported = true;
    console.error("[render] 渲染循环抛错（已停帧，避免每帧刷屏）", err);
    stopLoop();
    const msg = err instanceof Error ? err.message : String(err);
    if (isAllocationFailure(err)) {
        flashLoadError(
            `渲染中断：显存/内存分配失败\n${msg}\n\n` +
                "（来回切换低秩开关最容易触发：每次切换都是整页重载，旧文档的大数组与纹理若未释放，" +
                "峰值内存会翻倍。已修复为跳转前显式释放；仍失败请刷新页面或换更小的场景。）",
            true,
        );
    } else {
        flashLoadError(`渲染中断：${msg}`, true);
    }
}

/**
 * 累计已渲染帧数（**单调递增**，`logLoadDiag` 用它判断"循环到底有没有在出帧"）。
 * 注意：与上面 FPS 用的 `frameCount`（每秒清零）不是一回事，故另起名字。
 */
let renderedFrameTotal = 0;

/**
 * [2026-10-13] 每次加载结束后打一行**切场景诊断**，并在 1 秒后再判一次，用于定位"首个场景正常、切到别的场景全黑"：
 *   · `objects>1` ⇒ 上一个场景没被清掉（旧 Splat 残留会让渲染器带上旧状态）；
 *   · `lowRank=✗` 且 URL 带 `lr=1` ⇒ 载荷没挂上（渲染器每帧抛错 ⇒ 全黑）；
 *   · 1s 后帧数不增 ⇒ `renderer.render` 里在抛异常；`loop=false` ⇒ 循环根本没恢复。
 */
function logLoadDiag(label: string): void {
    const splats = scene.objects.filter((o) => o instanceof SPLAT.Splat) as SPLAT.Splat[];
    const splat = splats[0];
    const lowRank = (splat?.data as unknown as { sphericalHarmonics?: { lowRank?: unknown } } | undefined)
        ?.sphericalHarmonics?.lowRank;
    const frames0 = renderedFrameTotal;
    // [MEMFIX 2026-12-03] 附带堆占用（Chrome 专有 `performance.memory`；其它内核打印 "-"）。
    //   用途：验证"反复切换低秩开关"是否真的在累积内存 —— 每次加载后看这一行即可。
    const mem = (performance as unknown as { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } }).memory;
    const memText = mem ? `${(mem.usedJSHeapSize / 1e6).toFixed(0)}/${(mem.jsHeapSizeLimit / 1e6).toFixed(0)}MB` : "-";
    console.info(
        `[diag] ${label}: objects=${scene.objects.length}(splat=${splats.length}) vertex=${splat?.data?.vertexCount ?? 0} ` +
            `lowRank=${lowRank ? "✓" : "✗"} loop=${loopRunning} frames=${frames0} heap=${memText}`,
    );
    if (scene.objects.length > 1) {
        console.warn("[diag] scene 里对象数 > 1 ⇒ 上一个场景有残留（切场景的 reset 没清干净）");
    }
    window.setTimeout(() => {
        const delta = renderedFrameTotal - frames0;
        if (!loopRunning) {
            console.warn("[diag] 1s 后：循环仍处于**停止**状态 ⇒ 不会再有新帧（这就是全黑的直接原因）");
        } else if (delta === 0) {
            console.warn(
                "[diag] 1s 后：循环在跑但**没有新帧** ⇒ renderer.render 内抛异常（多半是 lr/notx 开关与载荷不匹配）",
            );
        } else {
            console.info(`[diag] 1s 后：帧数 +${delta}（循环正常）⇒ 若画面仍黑，问题在渲染内容/相机而不在循环`);
        }
    }, 1000);
}

function main() {
    const handleResize = () => {
        renderer.resize();
    };

    const frame = (now: number) => {
        // [2026-10-13] 循环被停（加载中）时直接退出：不在"数据没齐"时建 RenderData（见 startLoop 注释）。
        if (!loopRunning) return;
        renderedFrameTotal++;
        const nowMs = now || performance.now();

        const frameMs = lastFrameAt > 0 ? nowMs - lastFrameAt : 0;
        if (frameMs > 0) {
            perf.sample("frame.interval.ms", frameMs);
            tickResolutionScan(nowMs, frameMs);
        }
        lastFrameAt = nowMs;

        const tControls = performance.now();
        controls.update();
        perf.sample("cpu.controls.update.ms", performance.now() - tControls);

        if (perf.enabled) windowFrames++;
        const moving = perf.enabled && isCameraMoving();
        if (moving) cameraMovingFrames++;
        const renderCpuKey = moving ? "cpu.render.moving.ms" : "cpu.render.still.ms";
        const renderGpuKey = moving ? "gpu.render.moving.ms" : "gpu.render.still.ms";

        if (perf.enabled) {
            gpuTimer.begin(renderGpuKey);
        }
        const tRender = performance.now();
        try {
            renderer.render(scene, camera);
        } catch (err) {
            // [MEMFIX 2026-12-03] 渲染期抛错（典型：显存不足导致的分配失败）不再"每帧刷屏 + 黑屏无提示"：
            //   报一次、停帧、把原因写到页面上（原来只能在 console 里看到）。
            reportRenderFailure(err);
        }
        perf.sample(renderCpuKey, performance.now() - tRender);
        if (perf.enabled) {
            gpuTimer.end();
        }

        tickCapture();
        tickCapProbe();

        if (firstFrameStart !== null && !firstFrameLogged && scene.objects.length > 0) {
            const elapsedSeconds = (performance.now() - firstFrameStart) / 1000;
            console.log(`First Frame: ${elapsedSeconds.toFixed(3)} s`);
            firstFrameLogged = true;
        }
        updateHUD(nowMs);

        if (perf.enabled && nowMs - lastSummaryAt >= 1000) {
            flushPerfSummary();
            lastSummaryAt = nowMs;
        }

        requestAnimationFrame(frame);
    };

    handleResize();
    window.addEventListener("resize", handleResize);
    // [MEMFIX 2026-12-03] 上下文丢失（显存不足 / 驱动重置 / 反复整页导航累积）不再"静默黑屏"：
    //   `preventDefault()` 让浏览器保留恢复的可能；同时停帧并把原因写到页面上。
    canvas.addEventListener("webglcontextlost", (event) => {
        event.preventDefault();
        stopLoop();
        console.error("[gl] webglcontextlost：显存不足或驱动重置（反复切换低秩开关最容易触发）");
        flashLoadError(
            "WebGL 上下文丢失（多半是显存/内存不足）。\n已停止渲染，避免继续分配；点击本横幅重新加载页面。",
            true,
        );
    });
    canvas.addEventListener("webglcontextrestored", () => {
        console.warn("[gl] webglcontextrestored：纹理/缓冲需重建 ⇒ 重新加载场景");
        flashLoadError("WebGL 上下文已恢复，但纹理/缓冲需重建 ⇒ 点击本横幅重新加载", true);
    });
    // [HUD 2026-12-03] 面板上的三档质量按钮 + ⚡ 离屏吞吐按钮：尽早绑定，
    //   加载中 / 加载失败时也能用（切档 = 改 URL + 重载，不依赖当前场景是否加载成功）。
    setupTierSwitch();
    void populateSceneSelector();
    // [2026-10-13] **不再在这里无条件起 RAF**：数据没齐就渲染会让 `?lr=1` 每帧抛错、画面全黑
    //   （与 bench-view.ts 同一修复）。循环改由加载完成后 `startLoop()` 启动；
    //   `?scene=` 直达与拖拽文件两条路径都会在 load* 末尾调用它。
    frameRef = frame;
    if (loopRunning) requestAnimationFrame(frame);
}

function setBenchmarkResolution(width: number, height: number) {
    renderer.disableAutoResize();
    renderer.setPixelRatio(1);
    renderer.setSize(width, height);
    console.log(`Benchmark resolution set to: ${renderer.canvas.width} x ${renderer.canvas.height}`);
}

async function benchmarkFPS(frameCount: number = 300, batchSize: number = 60) {
    if (scene.objects.length === 0) {
        console.warn("No scene loaded");
        return;
    }

    // Warm-up
    for (let i = 0; i < 30; i++) {
        controls.update();
        renderer.render(scene, camera);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));

    const start = performance.now();
    let rendered = 0;
    while (rendered < frameCount) {
        const currentBatch = Math.min(batchSize, frameCount - rendered);
        for (let i = 0; i < currentBatch; i++) {
            const tControls = performance.now();
            controls.update();
            perf.sample("bench.controls.update.ms", performance.now() - tControls);

            const tRender = performance.now();
            renderer.render(scene, camera);
            perf.sample("bench.renderer.render.ms", performance.now() - tRender);
        }
        rendered += currentBatch;
        if (rendered < frameCount) {
            await new Promise((resolve) => setTimeout(resolve, 0));
        }
    }
    const elapsed = (performance.now() - start) / 1000;
    const fps = frameCount / elapsed;
    console.log(`Benchmark FPS: ${fps.toFixed(2)} (${frameCount} frames in ${elapsed.toFixed(3)} s)`);
    console.log(`Render resolution: ${renderer.canvas.width} x ${renderer.canvas.height}`);
    flushPerfSummary();
}

(window as unknown as { benchmarkFPS: typeof benchmarkFPS }).benchmarkFPS = benchmarkFPS;
(window as unknown as { setBenchmarkResolution: typeof setBenchmarkResolution }).setBenchmarkResolution =
    setBenchmarkResolution;
// Console helpers for profiling sessions:
//   __PERF__.flush()                    -> print accumulated samples and reset
//   __PERF__.reset()                    -> discard accumulated samples
//   __PERF__.setResolutionScale(2)      -> clamp render resolution (mobile)
//   __PERF__.restoreResolutionAutoScale()-> back to automatic DPR sizing
//   __PERF__.scanResolution([1,2,4])    -> auto A/B several resolutions (hold still)
//   __PERF__.setMaxSplatSize(512)       -> cap max splat footprint (overdraw A/B)
//   __PERF__.captureFrame("name")       -> save current view as PNG (A/B quality)
//   __PERF__.bench()                    -> 离屏吞吐基准（与 ⚡ 按钮同一个函数；1600×1063 离屏 FBO）
(
    window as unknown as {
        __PERF__: {
            flush: () => void;
            reset: () => void;
            setResolutionScale: (scale: number) => void;
            restoreResolutionAutoScale: () => void;
            scanResolution: (scales?: number[], secondsPerStage?: number) => void;
            setMaxSplatSize: (size: number) => void;
            captureFrame: (label: string) => void;
            probeCap: (cap?: number) => void;
            probeCapCurve: (caps?: number[]) => void;
            bench: () => Promise<void>;
        };
    }
).__PERF__ = {
    flush: flushPerfSummary,
    reset: () => perf.reset(),
    setResolutionScale,
    restoreResolutionAutoScale,
    scanResolution,
    setMaxSplatSize: (size: number) => {
        renderer.renderProgram.maxSplatSize = size;
        console.log(`[tweak] maxSplatSize=${size}`);
    },
    captureFrame,
    probeCap: (cap?: number) => startCapProbe(cap ? [cap] : [256]),
    probeCapCurve: (caps?: number[]) => startCapProbe(caps ?? [384, 256, 160]),
    // [2026-12-03] 与 ⚡ 按钮同一个函数：`await __PERF__.bench()` 即可在 console 里跑离屏吞吐基准
    bench: () => runOffscreenBenchmark(),
};

main();

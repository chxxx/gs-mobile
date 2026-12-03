import * as SPLAT from "./src/index";
import { perf, GpuFrameTimer } from "./src/utils/PerfDebug";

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
// [HUD 2026-12-03] 面板上的低秩开关按钮（点击逻辑见 setupLrToggle）
const hudLrToggle = document.getElementById("hud-lr-toggle") as HTMLButtonElement;
const hudLrHint = document.getElementById("hud-lr-hint") as HTMLSpanElement;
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

/**
 * [HUD 2026-12-03] 面板上的**低秩开关按钮**（页面可见的 UI 开关，不是 URL 参数）。
 *
 * 为什么点一下要重载页面：`LR_ENABLED`（`RenderProgram.ts:165`）和 `LOW_RANK_RENDER_ENABLED`
 * （`PLYLoader.ts:29`）都是**模块级 const**，在 import 那一刻就固化；解码路径（低秩是否做 `C@B`
 * 重建、是否产出 3 张全 SH 纹理）也在加载时定死 ⇒ 运行期改不了。所以按钮只做两件事：
 *   ① 翻转 URL 里的 `lr`（0 ⇄ 1，`scene=` 等其余参数原样保留）；
 *   ② 重载页面，让加载器与渲染器按新值重新初始化。
 *
 * 当前 URL 没有 `shcache=frag`（例如 `?arm=base`）时按钮禁用：低秩的 rank 纹理与共享基 UBO
 * 只在 `shcache=frag` 的片元生产遍里上传/绑定（`RenderProgram.ts:3207-3259`），
 * 此时开 `lr=1` 只会得到"只画 DC 项、画面发灰"。
 */
function setupLrToggle(): void {
    const q = new URLSearchParams(location.search);
    const lrOn = q.get("lr") === "1";
    const fragArm = q.get("shcache") === "frag";

    hudLrToggle.textContent = `低秩 LR: ${lrOn ? "ON" : "OFF"}`;
    hudLrToggle.classList.toggle("on", lrOn);
    hudLrToggle.classList.toggle("off", !lrOn);

    if (!fragArm) {
        hudLrToggle.disabled = true;
        hudLrToggle.title =
            "当前 URL 没有 shcache=frag（非 frag 臂）：低秩 rank 纹理只在片元生产遍里上传绑定，开了会发灰";
        hudLrHint.textContent = "（当前臂无 shcache=frag，开关不可用；去掉 arm=base 即可）";
        return;
    }

    hudLrHint.textContent = lrOn ? "点一下切到全 SH（lr=0，136 B/点）" : "点一下切回低秩（lr=1，72 B/点）";
    hudLrToggle.title = `当前 ${lrOn ? "lr=1（低秩 rank 纹理）" : "lr=0（全 SH）"}；点击后重载页面生效`;
    hudLrToggle.addEventListener("click", () => {
        if (leavingPage) return;
        const next = new URL(location.href);
        next.searchParams.set("lr", lrOn ? "0" : "1");
        // [MEMFIX 2026-12-03] 先禁用按钮：连点会连发多次整页导航，每次都叠一份峰值内存。
        hudLrToggle.disabled = true;
        hudLrHint.textContent = `切换中…（${lrOn ? "lr=1 → lr=0" : "lr=0 → lr=1"}，先释放显存/内存再重载）`;
        console.info(`[lr] 切换 ${lrOn ? "1 → 0" : "0 → 1"}（低秩 ⇄ 全 SH），释放资源后重载页面…`);
        // [MEMFIX 2026-12-03] 不再直接 `location.href = …`：必须先 teardown，否则旧文档的
        //   解码数组 + GL 纹理与新文档同时存活（2× 峰值）⇒ 反复切换后 `Array buffer allocation failed`。
        navigateWithTeardown(next.toString(), true);
    });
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
    // [HUD 2026-12-03] 面板上的低秩开关按钮：尽早绑定，加载中/加载失败时也能点（切换 = 改 URL + 重载）
    setupLrToggle();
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
};

main();

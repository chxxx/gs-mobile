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
// 参数解析/缺省值/驱动选择与 bench 共用同一份实现（`bench-shared.ts` 不 import `src/`）：
//   · `param()` / `offscreenSyncMode()` / `offscreenMaxFencesInFlight()` 直接复用（同步策略与栅栏上限
//     必须与 bench 逐字同源，否则两处读数不可比）；
//   · **预热/批数/帧数不用 `OFFSCREEN_DEFAULTS`**（那是桌面长测的 90 + 5×300 = 1590 帧）：演示页默认走
//     移动端短促协议 20 + 5×20 = 120 帧，见下方 `DEMO_BENCH_DEFAULTS`（手机连续满载十几秒会热降频）。
import { meanStd, offscreenMaxFencesInFlight, offscreenSyncMode, param as benchParam } from "./bench/bench-shared";
import type { ThroughputDriver } from "./bench/bench-shared";

const canvas = document.getElementById("canvas") as HTMLCanvasElement;
const progressDialog = document.getElementById("progress-dialog") as HTMLDialogElement;
const progressIndicator = document.getElementById("progress-indicator") as HTMLProgressElement;
const progressContainer = document.getElementById("progress-container") as HTMLDivElement;
const fpsCounter = document.getElementById("fps-counter") as HTMLDivElement;
// [HUD 2026-12-03] 四指标面板。数值全部实时计算，无硬编码：
//   · Model ← PLYLoader 发布的 `window.__LAST_LOAD_STATS__.sizeBytes`（真实读入字节数）+ 真实点数 N
//   · Prep  ← **本地首帧准备时间**（论文正文口径）= `decodeMs` + 首帧纹理创建/上传（见 primeFirstFrame）；
//            网络下载 `downloadMs` **单列为 Net**，绝不计入 Prep —— 它只反映当时的网速抖动，
//            混进来会把 Ours 与 Baseline 的 decode 差距（87 ms vs 247 ms）淹掉。
//   · VRAM  ← 渲染器**实际分配**的每张纹理 `texWidth × texHeight × 每纹素字节`（见 estimateVram），
//            并同时给出两个口径：「逐点属性纹理 B/pt」（= 属性 + SH/rank，与论文表 4.7/5.5 的
//            64 vs 128 B/点 减半对齐）与「含缓存/索引总计 B/pt」（= 全部常驻纹理，与表 5.6 的 -41% 对齐）。
//   · FPS   ← 30 帧滑动窗口平均（见 updateHUD）
const hudPanel = document.getElementById("hud-panel") as HTMLDivElement;
const hudModelSize = document.getElementById("hud-model-size") as HTMLDivElement;
const hudPrepTime = document.getElementById("hud-prep-time") as HTMLDivElement;
const hudVram = document.getElementById("hud-vram") as HTMLDivElement;
/** VRAM 的对照行（同一份点数换成另一条路径的占用；灰字，避免抢主指标视线）。 */
const hudVramCmp = document.getElementById("hud-vram-cmp") as HTMLDivElement;
const hudFpsDetail = document.getElementById("hud-fps-detail") as HTMLDivElement;
// [HUD 2026-12-03] 面板上的两档模式按钮 + ⚡ 离屏吞吐按钮（点击逻辑见 setupTierSwitch / runOffscreenBenchmark）
const hudArmLine = document.getElementById("hud-arm") as HTMLDivElement;
const hudBenchLine = document.getElementById("hud-bench") as HTMLDivElement;
const hudBenchBtn = document.getElementById("hud-bench-btn") as HTMLButtonElement;
const hudTierButtons = Array.from(document.querySelectorAll<HTMLButtonElement>("#hud-controls .tier-btn"));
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
/** 本轮真实耗时的三段（ms）：**网络/读盘** → 解码（含 45 维展开）→ 首帧纹理创建与上传。 */
let prepLoadMs = 0;
let prepDecodeMs = 0;
/** 首帧（建 RenderData + 创建/上传所有纹理 + 编译 program）耗时；-1 = 还没跑过。 */
let prepUploadMs = -1;
/**
 * 论文口径的 **Prep = decode + upload**（本地首帧准备时间，**不含** load）。
 * `load` 受网速抖动支配（同一份资产 5510 ms 与 900 ms 都可能），把它加进来会让两档对比失真；
 * 所以它单列为 `Net`，只作背景信息。
 */
let prepTimeMs = 0;
/** 显存明细：按渲染器**实际分配**的每张纹理逐项累加（见 estimateVram）。 */
let vramTotalBytes = 0;
let vramPerPoint = 0;
let vramComposition = "";
/** 「逐点属性纹理」口径（= 属性纹理 + SH/rank 纹理），论文表 4.7/5.5 的 64 vs 128 B/点 就是它。 */
let vramAttrPerPoint = 0;
/** 同一份点数换成**另一条**路径时的同口径值（用于算 `[-50%]` 这种逐点属性降幅）。 */
let vramOtherAttrPerPoint = 0;
/** 当前路径是否走低秩（决定 tooltip 里属性纹理是 rank 还是 3 张全 SH）。 */
let vramLowRankActive = false;
/** 当前路径是否带 RGBA16F 颜色缓存（决定总计口径写「含缓存/索引」还是「含索引」）。 */
let vramCacheActive = false;
let vramCounterfactualBytes = 0;
let vramCounterfactualLabel = "";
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
            // 在屏实时帧率（常规交互口径）：30 帧滑动窗口，避免瞬时抖动
            hudFpsDetail.textContent = `FPS: ${(1000 / avgFrameMs).toFixed(1)} (avg ${fpsWindow.length}f · ${avgFrameMs.toFixed(1)} ms/帧)`;
        }
        // 3) 当前生效的臂（`__CH7_ARM__` 由 RenderProgram 在首帧发布，见 refreshArmLine）
        refreshArmLine();
    }
}

/** 当前生效的臂（`__CH7_ARM__` 由 `RenderProgram.publishEffectiveArm()` 在首帧按**实际建成的 program** 发布）。 */
function currentArmInfo(): { arm: string; switches: string } | null {
    return (window as unknown as { __CH7_ARM__?: { arm: string; switches: string } }).__CH7_ARM__ ?? null;
}

/** 场景里第一份 SH 数据（`RenderData` 只支持单对象带 SH，多对象时渲染器会退回基础色）。 */
function firstSphericalHarmonics(): SPLAT.SphericalHarmonicsData | null {
    for (const obj of scene.objects) {
        if (obj instanceof SPLAT.Splat && obj.data?.sphericalHarmonics) return obj.data.sphericalHarmonics;
    }
    return null;
}

/** 是否**真的**在低秩路径上：臂标签优先（它反映实际建成的 program），首帧前退回载荷/URL。 */
function isLowRankActive(): boolean {
    const arm = currentArmInfo();
    if (arm) return arm.arm.startsWith("lr");
    if (firstSphericalHarmonics()?.lowRank) return true;
    try {
        return new URLSearchParams(location.search).get("lr") === "1";
    } catch {
        return false;
    }
}

/** 是否**真的**有 RGBA16F 颜色缓存（`shcache=frag` 的片元生产遍建成了）。 */
function isColorCacheActive(): boolean {
    const arm = currentArmInfo();
    if (arm) return /^(lr|frag|frozen)/.test(arm.arm);
    try {
        return new URLSearchParams(location.search).get("shcache") === "frag";
    } catch {
        return false;
    }
}

interface VramPart {
    name: string;
    bytes: number;
    perPoint: number;
}

interface VramReport {
    vertexCount: number;
    parts: VramPart[];
    totalBytes: number;
    perPoint: number;
    /**
     * **逐点属性纹理**口径 = 属性纹理（位置/缩放/旋转/不透明度）+ SH 或低秩 rank 纹理。
     * 论文表 4.7/5.5 的「64 vs 128 B/点（减半）」报的就是这个数，**不含**下标表与颜色缓存。
     */
    attrBytes: number;
    attrPerPoint: number;
    /** 同一份点数换成**另一条**路径的占用（用于"显存减半"对照；算式与上表同源）。 */
    otherBytes: number;
    otherAttrBytes: number;
    otherAttrPerPoint: number;
    otherLabel: string;
    lowRank: boolean;
    /** 当前路径是否带 RGBA16F 颜色缓存（决定总计口径写「含缓存/索引」还是「含索引」）。 */
    cacheActive: boolean;
}

/**
 * [HUD 2026-12-03] 显存 = **渲染器实际分配的每张纹理** `texWidth × texHeight × 每纹素字节` 之和。
 * 尺寸优先取真值（`renderData.width/height/…`、`sh.width/height`、`lowRank.width/height`），
 * 首帧之前才退回与分配代码**逐字相同**的算式。绝不按"点数 × 经验常数"拍脑袋。
 *
 * 本仓库真实布局（出处逐条标注）：
 *   · 属性纹理   `RenderData.ts:76-78`      `2048 × ⌈2N/2048⌉` RGBA32UI ⇒ 16 B/texel（每点 2 texel = 32 B）
 *   · 变换下标   `RenderData.ts:84-86`      `1024 × ⌈N/1024⌉`  R32UI   ⇒ 4 B/texel（每点 1 texel = 4 B）
 *   · 颜色变换下标 `RenderData.ts:97-101`   同上                            ⇒ 每点 4 B
 *   · 全 SH      `PLYLoader.ts:480-487`     3 张 `2048 × ⌈2N/2048⌉` RGBA32UI ⇒ 3 × 32 B = 96 B/点
 *   · 低秩 rank  `QPLYLoaderUtils.ts:877`   `2048 × ⌈2N/2048⌉` RGBA32UI ⇒ 2 texel = 32 B/点
 *                                          （纹素 0 = rank 系数、纹素 1 = DC 的 3 个 half）
 *   · 颜色缓存   `RenderProgram.ts:2887`    `2048 × ⌈N/2048⌉`  RGBA16F   ⇒ 8 B/texel = 8 B/点（仅 shcache=frag）
 *
 * ⇒ **两个口径，各对各的论文表**（HUD 同时显示，避免"减半"与"-41%"互相打架）：
 *   ① **逐点属性纹理**（表 4.7/5.5：64 vs 128 B/点，减半）
 *        Baseline = 属性 32 + 全 SH 96 = **128 B/点**；Ours = 属性 32 + rank 32 = **64 B/点**。
 *        —— 只数"每点自己那份属性"，不含两张下标表与颜色缓存。
 *   ② **GPU 总常驻纹理**（表 5.6：-41%）
 *        Baseline = 32 + 8(下标) + 96 = **136 B/点**；Ours = 32 + 8 + 32 + 8(缓存) = **80 B/点**。
 *        —— 下标表与颜色缓存都是**真实常驻纹理**，所以一并计入（只报"32+32"会把 Ours 的缓存藏掉）。
 */
function estimateVram(): VramReport {
    const n = getSplatVertexCount();
    const sh = firstSphericalHarmonics();
    const lowRank = sh?.lowRank ?? null;
    const lowRankActive = isLowRankActive() && !!lowRank;
    const cacheActive = isColorCacheActive();
    const rd = renderer.renderProgram.renderData;

    // ---- 真实分配的尺寸（首帧后 `renderData` 就是真值）----
    const attrW = rd?.width ?? 2048;
    const attrH = rd?.height ?? Math.ceil((2 * n) / 2048);
    const idxW = rd?.transformIndicesWidth ?? 1024;
    const idxH = rd?.transformIndicesHeight ?? Math.ceil(n / 1024);
    const cIdxW = rd?.colorTransformIndicesWidth ?? 1024;
    const cIdxH = rd?.colorTransformIndicesHeight ?? Math.ceil(n / 1024);
    // 颜色缓存：`RenderProgram.ts:2887-2888` 固定 2048 宽、高度 ⌈N/2048⌉、RGBA16F(8 B/texel)
    const cacheBytes = 2048 * Math.max(1, Math.ceil(n / 2048)) * 8;

    const parts: VramPart[] = [];
    const push = (name: string, bytes: number): void => {
        parts.push({ name, bytes, perPoint: n > 0 ? bytes / n : 0 });
    };
    const attrTexBytes = attrW * attrH * 16;
    const colorTexBytes =
        lowRankActive && lowRank ? lowRank.width * lowRank.height * 16 : sh ? 3 * sh.width * sh.height * 16 : 0;
    push("attr", attrTexBytes);
    push("idx", idxW * idxH * 4 + cIdxW * cIdxH * 4);
    if (lowRankActive && lowRank) {
        push("rank", colorTexBytes);
    } else if (sh) {
        push("sh", colorTexBytes);
    }
    if (cacheActive) push("cache", cacheBytes);

    const totalBytes = parts.reduce((a, p) => a + p.bytes, 0);
    /** 逐点属性纹理 = 属性 + 颜色系数（SH 或 rank），**不含**下标表与颜色缓存。 */
    const attrBytes = attrTexBytes + colorTexBytes;

    // ---- 对照：同一份点数换成另一条路径（同一套算式 ⇒ 两边口径一致）----
    const baseBytes = attrTexBytes + idxW * idxH * 4 + cIdxW * cIdxH * 4;
    const shTexBytes = 3 * 2048 * Math.ceil((2 * n) / 2048) * 16;
    const rankTexBytes = 2048 * Math.ceil((2 * n) / 2048) * 16;
    const otherBytes = lowRankActive ? baseBytes + shTexBytes : baseBytes + rankTexBytes + cacheBytes;
    /** 对照路径的逐点属性纹理：低秩 ⇒ 全 SH（96）；全 SH ⇒ 低秩 rank（32）。 */
    const otherAttrBytes = attrTexBytes + (lowRankActive ? shTexBytes : rankTexBytes);

    return {
        vertexCount: n,
        parts,
        totalBytes,
        perPoint: n > 0 ? totalBytes / n : 0,
        attrBytes,
        attrPerPoint: n > 0 ? attrBytes / n : 0,
        otherBytes,
        otherAttrBytes,
        otherAttrPerPoint: n > 0 ? otherAttrBytes / n : 0,
        otherLabel: lowRankActive ? "全 SH (Baseline)" : "Ours (LR-7)",
        lowRank: lowRankActive,
        cacheActive,
    };
}

/** 点数的人类可读写法（613000 ⇒ `613k`，1.2e6 ⇒ `1.20M`）。 */
function formatCount(n: number): string {
    if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
    if (n >= 1e3) return `${(n / 1e3).toFixed(0)}k`;
    return String(n);
}

/**
 * [HUD 2026-12-03] 渲染 VRAM 行（由 `updateModelInfo` 调用；臂标签发布后也会再刷一次）。
 *
 * 主行**同时给出两个口径**，各自对齐一张论文表（见 `estimateVram` 的注释）：
 *   `VRAM: 21.9 MB (属性 64 B/pt [-50%] · 含缓存/索引总计 80 B/pt)`
 *      · 「属性」= 逐点属性纹理（属性 + SH/rank）⇒ 表 4.7/5.5 的 64 vs 128 B/点（减半）；
 *      · 「总计」= GPU 总常驻纹理（再含两张下标表与颜色缓存）⇒ 表 5.6 的 -41%。
 * 次行 = 同一份点数换成另一条路径的对照（灰字）。
 */
function renderVramLine(): void {
    if (vramTotalBytes <= 0) {
        hudVram.textContent = "VRAM: -- MB";
        hudVramCmp.textContent = "对照: --";
        return;
    }
    const mb = vramTotalBytes / 1e6;
    // 逐点属性降幅（相对另一条路径）：Ours 64 vs Baseline 128 ⇒ -50%；反过来是 +100%（同一事实的两面）
    const attrRatio = vramOtherAttrPerPoint > 0 ? vramAttrPerPoint / vramOtherAttrPerPoint - 1 : 0;
    const attrDelta =
        vramOtherAttrPerPoint > 0 ? ` [${attrRatio >= 0 ? "+" : ""}${(attrRatio * 100).toFixed(0)}%]` : "";
    // 颜色缓存是 Ours 独有的真实常驻纹理 ⇒ 总计口径按实际构成写，不硬套"含缓存"
    const totalLabel = vramCacheActive ? "含缓存/索引总计" : "含索引总计";
    hudVram.textContent =
        `VRAM: ${mb.toFixed(1)} MB (属性 ${vramAttrPerPoint.toFixed(0)} B/pt${attrDelta}` +
        ` · ${totalLabel} ${vramPerPoint.toFixed(0)} B/pt)`;
    hudVram.title =
        `【逐点属性纹理】属性纹理 32 B/pt + ${vramLowRankActive ? "低秩 rank 纹理 32 B/pt" : "3 张全 SH 纹理 96 B/pt"}` +
        ` = ${vramAttrPerPoint.toFixed(1)} B/点（论文表 4.7/5.5 口径，不含下标表与颜色缓存）。\n` +
        `【GPU 总常驻纹理】再计入两张下标表 8 B/pt${vramCacheActive ? " 与 RGBA16F 颜色缓存 8 B/pt" : ""}` +
        ` = ${vramPerPoint.toFixed(1)} B/点（表 5.6 口径）。\n` +
        `按渲染器实际分配的 texWidth×texHeight 逐张累加：${vramTotalBytes.toLocaleString()} B ÷ ` +
        `${getSplatVertexCount().toLocaleString()} 点；构成 ${vramComposition}。`;
    if (vramCounterfactualBytes > 0) {
        const delta = (vramCounterfactualBytes / vramTotalBytes - 1) * 100;
        hudVramCmp.textContent =
            `对照 ${vramCounterfactualLabel}: ${(vramCounterfactualBytes / 1e6).toFixed(1)} MB ` +
            `(${delta >= 0 ? "+" : ""}${delta.toFixed(0)}%)`;
    } else {
        hudVramCmp.textContent = "对照: --";
    }
}

/**
 * [HUD 2026-12-03] 重算并渲染 VRAM 行（`updateModelInfo` 与"臂标签发布后"都走这里）。
 * 返回明细，便于调用方打印可核对的一行。
 */
function refreshVram(): VramReport {
    const vram = estimateVram();
    vramTotalBytes = vram.totalBytes;
    vramPerPoint = vram.perPoint;
    vramComposition = vram.parts.map((p) => `${p.name}${p.perPoint.toFixed(0)}`).join("+");
    vramAttrPerPoint = vram.attrPerPoint;
    vramOtherAttrPerPoint = vram.otherAttrPerPoint;
    vramLowRankActive = vram.lowRank;
    vramCacheActive = vram.cacheActive;
    vramCounterfactualBytes = vram.otherBytes;
    vramCounterfactualLabel = vram.otherLabel;
    renderVramLine();
    return vram;
}

/**
 * [HUD 2026-12-03] 刷新面板（Model / Prep / VRAM）。
 * 数据源只有两个：`window.__LAST_LOAD_STATS__`（PLYLoader 解码结束时写入）+ 场景里真实的点数。
 * 可重复调用（加载失败、臂标签发布后都会再调一次），任何一项都来自运行态，无硬编码。
 */
function updateModelInfo(): void {
    const vertexCount = getSplatVertexCount();
    const stats = (window as unknown as { __LAST_LOAD_STATS__?: SPLAT.LoadStats }).__LAST_LOAD_STATS__;

    if (stats) {
        modelSizeBytes = stats.sizeBytes;
        prepLoadMs = stats.downloadMs;
        prepDecodeMs = stats.decodeMs;
    }
    // 【口径】Prep = decode + upload（**本地首帧准备时间**，论文正文口径）；
    //   load 受网速抖动支配，单列为 Net，绝不加进 Prep —— 否则 5510 ms 的偶发拉取会把
    //   "Ours decode 87 ms vs Baseline 247 ms" 这条真正的差距淹掉。
    prepTimeMs = (stats ? stats.decodeMs : 0) + Math.max(0, prepUploadMs);

    const sizeText = stats ? `${(modelSizeBytes / 1e6).toFixed(2)} MB` : "-- MB";
    hudModelSize.textContent = `Model: ${sizeText} · ${formatCount(vertexCount)} pts`;
    hudPrepTime.textContent = stats
        ? `Prep: ${prepTimeMs.toFixed(0)} ms (decode ${prepDecodeMs.toFixed(0)} + upload ` +
          `${prepUploadMs >= 0 ? prepUploadMs.toFixed(0) : "--"}) · Net: ${prepLoadMs.toFixed(0)} ms`
        : "Prep: -- ms";
    hudPrepTime.title =
        "Prep = 本地首帧准备时间（decode + upload），与论文正文的 Prep 同口径：" +
        "decode = 缓冲 → Splat 数据就绪（含低秩系数 C@B 展开成 45 维）；" +
        "upload = 首帧建 RenderData + 创建/上传全部纹理 + 编译 program 的墙钟耗时。\n" +
        "Net = 下载/读文件 → 内存缓冲，只反映当时的网速/磁盘，**不计入 Prep**（切档对比时请忽略它）。";

    const vram = refreshVram();

    hudPanel.classList.add("visible");
    console.info(
        `[HUD] size=${(modelSizeBytes / 1e6).toFixed(2)} MB, splats=${vertexCount}, ` +
            `prep=${prepTimeMs.toFixed(0)} ms (decode ${prepDecodeMs.toFixed(0)} + ` +
            `upload ${prepUploadMs >= 0 ? prepUploadMs.toFixed(0) : "-"}), ` +
            `net=${prepLoadMs.toFixed(0)} ms, ` +
            `vram=${(vramTotalBytes / 1e6).toFixed(2)} MB = ` +
            vram.parts
                .map((p) => `${p.name} ${(p.bytes / 1e6).toFixed(2)}MB(${p.perPoint.toFixed(0)}B/pt)`)
                .join(" + ") +
            ` ⇒ 属性 ${vram.attrPerPoint.toFixed(0)} B/pt、含缓存/索引总计 ${vramPerPoint.toFixed(0)} B/pt；` +
            `对照 ${vram.otherLabel} ${(vram.otherBytes / 1e6).toFixed(2)} MB ` +
            `(属性 ${vram.otherAttrPerPoint.toFixed(0)} B/pt)`,
    );
}

/**
 * [HUD 2026-12-03] **首帧预热渲染**：把"建 RenderData（WASM 打包）+ 创建/上传全部纹理 + 编译 program"
 * 这段真实准备耗时量出来，计入 `Prep`。
 *
 * 为什么必须显式跑一次：这些工作发生在 `renderer.render()` **第一次被调用**时
 * （`RenderProgram.ts:2073/2568` 建 `RenderData`，`uploadSphericalHarmonics()` 上传 SH/rank 纹理），
 * 而 `__LAST_LOAD_STATS__.prepMs` 只覆盖"读取 + 解码"。不补这一段，Baseline（3 张全 SH 纹理、
 * 每点 96 B）与 Ours（1 张 rank 纹理、每点 32 B）的 Prep 差异就会被完全藏掉。
 *
 * 顺带把 `__CH7_ARM__` 提前发布 ⇒ HUD 的臂标签与 VRAM 路径从一开始就是"实际生效"的那条。
 * 抛错照常向上冒（调用方已有统一收口：错误横幅 + 停帧，不会黑屏无提示）。
 */
function primeFirstFrame(): void {
    const t0 = performance.now();
    try {
        renderer.render(scene, camera);
    } finally {
        prepUploadMs = performance.now() - t0;
    }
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
    // [HUD 2026-12-03] 本轮还没跑首帧 ⇒ 上传耗时必须重置（否则 HUD 会显示上一轮的 upload 值）
    prepUploadMs = -1;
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
 *
 * @param syncControls 是否把新机位同步给 OrbitControls（缺省 `true`）。
 *   **基准测速期间必须传 `false`**：`controls.update()` 是**阻尼插值**（`OrbitControls.ts:222-238`，
 *   `dampening = 0.12` ⇒ ~40 帧才收敛），会立刻把相机拉回内部状态并在此后约 1 秒内持续漂移
 *   ⇒ 被测到的就不是"同一个标准机位"了。测速期间 rAF 已停，没人调 `controls.update()`，相机就是静止的。
 */
async function applyFluxCameraDefault(syncControls = true): Promise<void> {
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

        // 【关键】OrbitControls 每帧都会用内部 (alpha, beta, radius, target) 重算相机位姿
        //   （`OrbitControls.ts:222-238`）⇒ 只改 `camera.position` 会被下一帧覆盖。
        // Flux 的 default_view 看向**原点**（用它的 view_matrix 反解目标点 ≈ (0,0,0)：p + Rᵗ·t ≈ 0），
        // 所以把 target 放到原点：既保住朝向，也让后续拖拽/阻尼绕场景中心转。
        // 【注意】必须走 `controls.setCameraTarget()`：它同时算出 desiredRadius/alpha/beta；
        //   而直接给 `controls.target` 赋一个属性是**无效**的（那只是闭包外的影子字段，没有代码读它）。
        // `?cam=nolookat` 跳过这一步（只保留纯四元数朝向），用于 A/B 对比。
        if (syncControls && mode !== "nolookat" && controls) {
            controls.setCameraTarget(new SPLAT.Vector3(0, 0, 0));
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
        adjustPixelRatio();
        applySceneTweaks();
        await applyFluxCameraDefault();
        // [HUD 2026-12-03] 首帧提前跑一次：把"建 RenderData + 创建/上传全部纹理 + 编译 program"
        //   的真实耗时计入 Prep，并让 `__CH7_ARM__` 立刻发布（臂标签/VRAM 路径从第一秒起就是实际生效的）。
        primeFirstFrame();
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
        // [HUD 2026-12-03] 成败都刷新面板：数值全部来自运行态（真实点数 / 已分配纹理 / 已发布的臂），
        //   加载失败时也能看到"卡在哪一段"（Prep 的某一段会明显偏大或缺失）。
        updateModelInfo();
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
        adjustPixelRatio();
        applySceneTweaks();
        await applyFluxCameraDefault();
        // [HUD 2026-12-03] 与 loadFromUrl 同一条路径：首帧提前跑一次，把纹理创建/上传计入 Prep
        primeFirstFrame();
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
        // [HUD 2026-12-03] 失败也刷新面板（点数/已分配纹理/已发布的臂都是运行态真值）
        updateModelInfo();
        // [2026-10-13] 失败也别把渲染循环停死（否则表现为永久黑屏）
        // [MEMFIX 2026-12-03] "分配失败"例外：场景为空，起 RAF 只会继续持有资源。
        if (!oomFailure) startLoop();
        return;
    }

    logLowRankSelfCheck();
    updateModelInfo(); // [HUD 2026-12-03] 与 loadFromUrl 同一口径（数值全部来自运行态）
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
// [2026-12-03] 两种部署模式（论文最终对比：Baseline vs Ours）
// ============================================================================================
/**
 * 两档 = 论文最终报告里的那两个状态：基线臂 `base`（**不传任何开关**）+ 报数臂 FINAL
 * （`docs/thesis/ch7_stage2_o1.md` §2 表第 6 行 `lr+notx+nocolortx`）：
 *
 *   ① Baseline    `tier=base`  **不注入任何臂参数** ⇒ 顶点着色器逐点求 SH（历史基线臂 `base`）；
 *                              加载期在 CPU 侧把低秩系数 `C@B` 展开成 45 维，上传 3 张全 SH 纹理
 *                              （96 B/点）⇒ decode 更慢、逐点属性纹理 128 B/点（含索引总计 136）。
 *   ② Ours (LR-7) `tier=ours`  `shcache=frag&lr=1&notx=1&nocolortx=1` ⇒ 片元生产遍 + 低秩 rank=7；
 *                              零展开直传（rank 纹理 32 B/点 + RGBA16F 颜色缓存 8 B/点）
 *                              ⇒ decode 更快、逐点属性纹理 64 B/点（-50%），含缓存/索引总计 80 B/点（-41%）。
 *                              这就是论文报数臂 FINAL。
 *
 * 中间消融态 `Expand`（`frag+notx+nocolortx`，片元生产遍 + 全 SH 展开）**已从演示页移除**：
 * 本页只做论文的最终对比；消融阶梯仍在 bench 的臂表与报告里（同一张表的第 4 行），
 * 命令行链接显式写那一串参数照样能跑（head 脚本对"调用方自拼的臂参数"一律不动）。
 *
 * **为什么点一下必须整页重载**：`LR_ENABLED`（`RenderProgram.ts:165`）、`NOTX_ENABLED`、`NOCTX_ENABLED`、
 * `LOW_RANK_RENDER_ENABLED`（`PLYLoader.ts:29`）全是**模块级 const**，在 import 那一刻就固化；
 * 解码路径（低秩是否做 `C@B` 重建、是否产出 3 张全 SH 纹理）也在加载时定死
 * ⇒ 运行期改不了，只能改 URL 后重载。`scene=` 等其余参数原样保留（`new URL(location.href)` 起手）。
 */
const TIER_NAMES = ["Baseline", "Ours (LR-7)"] as const;
const TIER_PREFIX = ["①", "②"] as const;
/** URL 里 `tier=` 的取值（与 `index.html` 的 head 脚本同一套字面量）。 */
const TIER_SLUG = ["base", "ours"] as const;

/** 每一档要写入 / 删除（`null`）的 URL 参数（`tier` 也在这里给出，避免两处各写一份）。 */
function tierUrlParams(level: number): Record<string, string | null> {
    if (level === 0) {
        // 基线臂：一条臂参数都不注入。`lr` 也一并删掉（留着 `lr=0` 虽等价，但会让
        // `__CH7_ARM__.switches` 出现一个不属于该臂的开关，报告核对时会误导）。
        return {
            tier: TIER_SLUG[0],
            level: null,
            shcache: null,
            lr: null,
            notx: null,
            nocolortx: null,
            arm: null,
        };
    }
    // ② 以片元生产遍为前提（低秩 rank 纹理与共享基 UBO 只在那一遍里上传/绑定）
    return {
        tier: TIER_SLUG[1],
        level: null,
        shcache: "frag",
        lr: "1",
        notx: "1",
        nocolortx: "1",
        arm: null,
    };
}

/**
 * 判定"当前页面实际处在哪一档"。
 * 优先信 `tier=`（`index.html` 的 head 脚本会把它写全）；手工拼的臂链接（显式 `?shcache=…&lr=…`，
 * head 脚本不覆盖）则按参数反推，保证按钮高亮与 `__CH7_ARM__.arm` 说的是同一件事。
 * `lr` 的判据与 `RenderProgram.ts:167` 同源（`=== "1"`）。
 */
function detectTierLevel(): 0 | 1 {
    const q = new URLSearchParams(location.search);
    const tier = (q.get("tier") || "").toLowerCase();
    if (tier === "base" || tier === "baseline") return 0;
    if (tier === "ours" || tier === "lr") return 1;
    // 旧链接（三级档时代）兼容：level=0 ⇒ ①；level≥1 ⇒ ②；arm=base|off ⇒ ①
    const lv = parseInt(q.get("level") || "", 10);
    if (lv === 0) return 0;
    if (q.get("shcache") === "frag") return 1;
    const arm = (q.get("arm") || "").toLowerCase();
    if (arm === "base" || arm === "off") return 0;
    return 1; // 缺省 = 论文报数臂
}

/** 当前生效的臂（`__CH7_ARM__` 由 RenderProgram 在首帧发布）+ 档位，写到面板上。 */
function refreshArmLine(): void {
    const arm = currentArmInfo();
    const level = detectTierLevel();
    const tier = `${TIER_PREFIX[level]} ${TIER_NAMES[level]}`;
    hudArmLine.textContent = arm ? `Arm: ${arm.arm} · ${tier}` : `Arm: -- · ${tier}`;
    if (arm) hudArmLine.title = arm.switches;
    // 臂一变 ⇒ VRAM 走哪条路径也可能变（低秩 rank vs 全 SH、是否带 RGBA16F 颜色缓存）⇒ 一起刷新
    if (vramTotalBytes > 0) refreshVram();
}

/** 按钮文案 / 高亮 / 可用性：当前档禁用（再点一次只是重载同一份配置）。 */
function refreshTierButtons(): void {
    const active = detectTierLevel();
    for (const btn of hudTierButtons) {
        const lv = parseInt(btn.dataset.level || "", 10);
        const isActive = lv === active;
        btn.classList.toggle("active", isActive);
        btn.disabled = isActive || benchRunning || leavingPage;
        const spec = Object.entries(tierUrlParams(lv))
            .filter(([k]) => k !== "tier")
            .map(([k, v]) => (v === null ? `删 ${k}` : `${k}=${v}`))
            .join(" ");
        btn.title =
            `${TIER_NAMES[lv] ?? `level=${lv}`}（tier=${TIER_SLUG[lv] ?? "?"}）\n` +
            `${lv === 0 ? "（基线臂：不注入任何臂参数，顶点着色器逐点算 SH，GPU 侧 3 张全 SH 纹理）" : spec}` +
            `\n点击 = 释放显存后整页重载（scene 等其余参数原样保留）`;
    }
}

/** 切档：写 URL（保留其余参数）→ 释放资源 → 整页重载。 */
function switchTier(level: number): void {
    if (leavingPage || benchRunning) return;
    if (level === detectTierLevel()) return;
    const u = new URL(location.href);
    for (const [k, v] of Object.entries(tierUrlParams(level))) {
        if (v === null) u.searchParams.delete(k);
        else u.searchParams.set(k, v);
    }
    // [MEMFIX 2026-12-03] 先禁用全部按钮：连点会连发多次整页导航，每次都叠一份峰值内存
    //   （旧文档的解码数组 + GL 纹理与新文档同时存活）。详见 navigateWithTeardown 的注释。
    for (const btn of hudTierButtons) btn.disabled = true;
    hudBenchBtn.disabled = true;
    console.info(`[tier] 切到 ${TIER_NAMES[level]}（tier=${TIER_SLUG[level]}）⇒ ${u.toString()}`);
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
 * 绑定两档模式按钮 + ⚡ 离屏吞吐按钮。尽早调用（`main()` 里）：加载中 / 加载失败时也能点，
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
            `${DEMO_BENCH_DEFAULTS.warmupFrames} 预热 + ${DEMO_BENCH_DEFAULTS.numRuns}×${DEMO_BENCH_DEFAULTS.framesPerRun} 帧；` +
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
 *   ② 预热/批数/帧数 —— **用本页自己的移动端短促协议** `DEMO_BENCH_DEFAULTS`（20 + 5×20 = 120 帧），
 *      与 `docs/thesis/ch7_stage2_o1_report.md` / `ch7_offscreen_batch_20261008.md` 的手机实测口径一致。
 *      **不再用 `OFFSCREEN_DEFAULTS`（90 + 5×300 = 1590 帧）**：手机上连续满载十几秒必然 SoC 热降频，
 *      第二档的读数会被降频而不是算法差异决定（用户还要多等十几秒）。URL 显式给
 *      `?warmup= / ?frames= / ?runs=` 时**一律尊重**（命令行做长测就用它覆盖）。
 *   ③ 同步策略 —— `resolveOffscreenSyncMode(offscreenSyncMode(), timer.supported)`，与
 *      `BenchCase.enableOffscreenTarget()`（`bench-measure.ts:484-500`）同一条回落链：
 *      请求 `gputimer`（缺省）⇒ 桌面有 `EXT_disjoint_timer_query_webgl2` 时同时拿到真实 GPU 耗时
 *      与墙钟耗时；移动端没有该扩展 ⇒ 自动回落 `batch`（逐帧零同步 + run 末一次 `finish()` + 1×1
 *      `readPixels`），且 `timingEndAfterDrain = true`（缺省 `?twindow=drain`）把排空耗时算进该批
 *      墙钟区间 ⇒ `fps = 帧数 / 该批真实耗时`。
 *   ④ 驱动 —— `throughputDriver()`；本页没有 `benchmode=`，缺省会是 `raf`（在屏口径），
 *      因此这里显式落到 `msgchannel`（离屏协议口径），`?driver=` 可覆盖。
 *
 * ## 相机 / 焦距 / 分辨率：与 `cam=flux&res=1600x1063` **逐字同参**，且**机位也锁死**
 *   · 焦距：bench 的 `cam=flux` 是 `camera.data.fx = asset.focal_px`（**1159.588，不随画布缩放**，
 *     `bench-measure.ts:1539-1540`），而演示页的交互视口把焦距按 `canvasW/1959` 缩放过
 *     （`applyFluxCameraDefault`），若基准期间再按 `1600/savedW` 缩一次会得到 fx=947.2 ⇒ 水平 FOV 80.4°，
 *     而 bench 是 69.2° ⇒ 取景/像素负载都不同。所以基准期间**把 fx/fy 钉成 focal_px**。
 *   · 机位：点击 ⚡ 时**自动把相机对齐到场景默认基准机位**（`applyFluxCameraDefault`），
 *     测完在 `finally` 里完整恢复用户原先的交互视角 / 焦距 / 画布尺寸 ⇒ 即使刚才用手指拖拽过画面，
 *     `Baseline` 与 `Ours` 测到的也是 100% 相同的标准视角。
 *     `?benchpose=current` 可关掉这一条（就用当前视角测，仅用于调试）。
 *
 * URL 可覆盖：`?warmup= / ?frames= / ?runs= / ?tickevery= / ?sync= / ?fences= / ?twindow= / ?driver= /
 *             ?benchfocal= / ?benchpose=`。
 */
const BENCH_TARGET_W = 1600;
const BENCH_TARGET_H = 1063;
/**
 * **演示页的离屏协议缺省值 = 移动端短促协议**（20 预热 + 5 批 × 20 帧 = 120 帧）。
 *
 * 出处：`docs/thesis/ch7_stage2_o1_report.md` 与 `docs/thesis/ch7_offscreen_batch_20261008.md` 的
 * 手机实测都按 `warmup=20&frames=20&runs=5&tickevery=16` 跑（整轮约 1.5~2 秒）。
 * 为什么不沿用 `bench-shared.OFFSCREEN_DEFAULTS` 的 90 + 5×300：1590 帧在手机上要满载十几秒，
 * SoC 必然进入热降频区，第二档的读数会被降频而不是算法差异决定。桌面要长测请用 URL 显式覆盖。
 */
const DEMO_BENCH_DEFAULTS = {
    warmupFrames: 20,
    numRuns: 5,
    framesPerRun: 20,
    tickEvery: 16,
} as const;

/** 预热帧数：`?warmup=` 优先，否则 `DEMO_BENCH_DEFAULTS.warmupFrames`。 */
function benchWarmupFrames(): number {
    const n = parseInt(benchParam("warmup", String(DEMO_BENCH_DEFAULTS.warmupFrames)), 10);
    return Number.isFinite(n) && n >= 0 ? n : DEMO_BENCH_DEFAULTS.warmupFrames;
}
/** 每批帧数：`?frames=` 优先，否则 `DEMO_BENCH_DEFAULTS.framesPerRun`（与 bench 同名参数同义）。 */
function benchFramesPerRun(): number {
    const n = parseInt(benchParam("frames", String(DEMO_BENCH_DEFAULTS.framesPerRun)), 10);
    return Number.isFinite(n) && n >= 1 ? n : DEMO_BENCH_DEFAULTS.framesPerRun;
}
/** 批数：`?runs=` 优先，否则 `DEMO_BENCH_DEFAULTS.numRuns`。 */
function benchRunCount(): number {
    const n = parseInt(benchParam("runs", String(DEMO_BENCH_DEFAULTS.numRuns)), 10);
    return Number.isFinite(n) && n >= 1 ? n : DEMO_BENCH_DEFAULTS.numRuns;
}
/** 宏任务让出频率：`?tickevery=` 优先，否则 16（与 bench 同缺省，见 `offscreenTickEvery` 的实测说明）。 */
function benchTickEvery(): number {
    const n = parseInt(benchParam("tickevery", String(DEMO_BENCH_DEFAULTS.tickEvery)), 10);
    return Number.isFinite(n) && n >= 1 ? n : DEMO_BENCH_DEFAULTS.tickEvery;
}
/** 本轮协议的总帧数（预热 + 全部批），用于进度回显与现场签名。 */
function benchTotalFrames(): number {
    return benchWarmupFrames() + benchRunCount() * benchFramesPerRun();
}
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
 * 结果 → 面板文字。
 *
 * **有 GPU 计时**（桌面，`EXT_disjoint_timer_query_webgl2`）：`GPU FPS` 与 `Wall FPS` 双行都给。
 * 为什么必须两个都给：`OffscreenGpuTimer.begin()/end()`（`OffscreenBenchTarget.ts:259/291`）由
 * `gate.beginFrame()/afterFrame()`（同文件 783/826）包在 **`renderer.render()` 的前后** ⇒ 它量的是
 * "这一帧在 GPU 上真正执行了多少毫秒"，**含 `shcache=frag` 的生产遍 + FBO 切换 + 主 pass**；
 * 而墙钟口径在 `gputimer` 模式下只量到 CPU 提交速率（本环境 `finish()`/`clientWaitSync` 都不阻塞，
 * 实测会出现 37k–67k FPS 这种物理上不可能的数）⇒ 两个数说的是两件事，只报一个无法判断差异来自哪侧。
 *
 * **无 GPU 计时**（移动端回落 `batch`）：只有墙钟口径，就**只输出一行干净的
 * `Bench FPS: X ± Y (Z ms/帧)`** + 每批明细 —— 不留一行永远显示 `-` 的空 GPU 行。
 */
function formatBenchOutcome(o: OffscreenProtocolResult, syncLabel: string, extra: string): string {
    const level = detectTierLevel();
    const arm = currentArmInfo();
    const fps = (v: number | undefined): string => (v !== undefined && Number.isFinite(v) ? v.toFixed(1) : "-");
    const ms = (v: number | undefined): string => (v !== undefined && Number.isFinite(v) ? v.toFixed(2) : "-");
    // 【注意】内核的 `result.fps` 是**主指标**（有 GPU 样本时就是 GPU 口径，见 `bench-offscreen.ts:637-649`），
    // 墙钟口径只在 `runs[].fps` 里 ⇒ 这里自己聚合，才能把两个口径同时列出来。
    const wall = meanStd(o.runs.map((r) => r.fps));
    const wallMs = wall.mean > 0 ? 1000 / wall.mean : undefined;
    const gpuMean = o.gpuFps.n > 0 ? o.gpuFps.mean : undefined;
    const head =
        `Bench: ${TIER_PREFIX[level]} ${TIER_NAMES[level]} · arm=${arm?.arm ?? "?"}` +
        ` · ${o.warmupFrames} 预热 + ${o.runs.length}×${o.framesPerRun} 帧 · ${BENCH_TARGET_W}×${BENCH_TARGET_H} 离屏`;
    const ctx =
        `\n  口径=${o.fpsSource} · 同步=${syncLabel}${o.driverCapped ? "(贴驱动地板)" : ""}` +
        ` · GPU 样本 ${o.gpuSamples}/${o.gpuMisses} · 栅栏 ${o.fencesMax}/${o.fencesLimit}` +
        ` · 让出 ${o.tickEvery} 帧/次 (${ms(o.tickMsMedian)} ms)${extra}`;
    const tail = o.plausible ? "" : `\n  ⚠ ${o.implausibleReason || o.note}`;

    if (gpuMean === undefined) {
        // 移动端 batch 回落：只有墙钟口径 ⇒ 单行干净输出（不留空的 GPU 行）
        const meanMs = o.fps.mean > 0 ? 1000 / o.fps.mean : undefined;
        return (
            head +
            `\n  Bench FPS: ${fps(o.fps.mean)} ±${fps(o.fps.std)} (${ms(meanMs)} ms/帧)` +
            `   每批 ${o.runs.map((r) => r.fps.toFixed(0)).join(" / ")}` +
            ctx +
            tail
        );
    }
    return (
        head +
        `\n  GPU  FPS ${fps(gpuMean)} ±${fps(o.gpuFps.std)} (${ms(o.gpuMsMedian)} ms/帧)` +
        `   每批 ${o.runs.map((r) => (r.gpuFps !== undefined ? r.gpuFps.toFixed(0) : "-")).join(" / ")}` +
        `\n  Wall FPS ${fps(wall.mean)} ±${fps(wall.std)} (${ms(wallMs)} ms/帧)` +
        `   每批 ${o.runs.map((r) => r.fps.toFixed(0)).join(" / ")}` +
        ctx +
        tail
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
 *   · `tickEveryFrames` → `benchTickEvery()`（缺省 16）：宏任务让出频率与 bench 同源。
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
    // 预热/批数/帧数走**本页缺省**（移动端短促协议），URL 显式给了就以 URL 为准
    const warmup = benchWarmupFrames();
    const framesPerRun = benchFramesPerRun();
    const runsCount = benchRunCount();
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
        tickEveryFrames: benchTickEvery(),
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
 * 基准现场签名（跨档一致性自检用）。**两档必须完全相同**，否则读数不可横向比较：
 *   · `res` —— 离屏 FBO 与 canvas 后备尺寸（`1600×1063`）；
 *   · `fx`  —— 像素焦距（现在钉成 `focal_px`，与窗口尺寸无关）；
 *   · `pose`—— 机位（缺省由 `applyFluxCameraDefault()` 设为 Flux `default_view`；`?benchpose=current`
 *              时才会跟随用户视角 ⇒ 那种情况下两档之间就可能不同，必须暴露出来）；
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
 * 为什么需要它：两档之间是**两次独立的整页重载**，窗口尺寸 / 机位 / URL 上的协议参数都可能被改过；
 * 只要其中一项变了，横向比较就没有意义。把差异直接写在 `#hud-bench` 上，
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
 * 因此它能证明"生产遍程序存在且被使用"，而 URL 只能证明"请求了什么"。两档的期望值：
 *   ① `arm=base`；② `arm=lr…`；
 * ② 还必须 `shfreeze=0` —— 否则生产遍被冻结（`produceNow` 恒 false，`RenderProgram.ts:2950`），
 * 测到的就变成"主 pass 只读缓存"，与该档定义不符。
 */
function benchArmCheck(): string {
    const arm = currentArmInfo();
    const level = detectTierLevel();
    if (!arm) return "\n  ⚠ 未取到 __CH7_ARM__（首帧还没渲染过？）⇒ 无法确认实际生效的臂";
    const sw = arm.switches ?? "";
    const problems: string[] = [];
    if (level === 0 && arm.arm !== "base") problems.push(`期望 arm=base，实际 ${arm.arm}`);
    if (level === 1 && !arm.arm.startsWith("lr")) problems.push(`期望 arm=lr…，实际 ${arm.arm}`);
    if (level === 1 && /shfreeze=(?!0\b)\d+/.test(sw)) problems.push(`shfreeze≠0 ⇒ 生产遍被冻结（${sw}）`);
    if (level === 1 && arm.arm.includes("+notx-rejected")) {
        problems.push("notx 被运行期否决（多对象场景？）⇒ 与规范臂不同");
    }
    return problems.length > 0 ? `\n  ⚠ 臂自证不一致：${problems.join("；")}` : ` · 臂自证 ✓ ${arm.arm}`;
}

/**
 * 把 OrbitControls 的内部阻尼状态**一步**同步到相机当前位姿。
 *
 * 为什么需要：`controls.update()` 每帧按内部 (alpha, beta, radius, target) 重算相机位姿
 * （`OrbitControls.ts:222-238`）。基准期间我们直接改了 `camera.position/rotation`（并跳过了
 * `controls.update()`），内部状态还停在测速前的值 ⇒ 恢复后画面会先漂约 1 秒才回到用户视角。
 * `dampening` 是公开字段，临时置 1 就能让这一次 `update()` 直接落到目标值（= 瞬间收敛）。
 * 给 `camera.position/rotation` 赋值会触发 `objectChanged` ⇒ `onCameraChange` 已把 desired*
 * 从相机重算过，所以这一步是**自洽**的（位置不变；朝向按 lookAt 重建，roll 归零 ——
 * 这与 OrbitControls 平时的行为一致，它本来就不保留 roll）。
 */
function snapControlsToCamera(): void {
    const dampening = controls.dampening;
    controls.dampening = 1;
    try {
        controls.update();
    } finally {
        controls.dampening = dampening;
    }
}

/**
 * ⚡ 按钮入口：**保存现场 → 锁基准机位/分辨率/焦距 → 建离屏目标 → 跑协议 → 还原现场**。
 * 还原放在 `finally` 里：即使中途抛错（FBO 不完整、显存不足、上下文丢失），
 * 用户回到交互时分辨率 / DPR / 焦距 / 机位 / 控制状态 / RAF 也必须是原来的样子。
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
        { withTargetBound: <T>(fn: () => T): T => renderer.withOffscreenTargetBound(fn) },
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
        // 【关键 1/3】**机位锁定**：把相机对齐到场景的默认基准机位（Flux `default_view`）。
        //   为什么：两档是两次独立的整页重载，用户可能刚拖过画面 / 缩放过 ⇒ 两档测的根本不是同一个视角，
        //   读数再准也不可比。这里在测速期间临时对齐，`finally` 里完整恢复用户原先的视角。
        //   实现细节：`applyFluxCameraDefault(false)` **不同步 OrbitControls** —— `controls.update()` 是
        //   阻尼插值（`OrbitControls.ts:222-238`，dampening 0.12 ⇒ ~40 帧），会把相机拉回内部状态并
        //   持续漂移；测速期间 rAF 已停，没人调 `update()`，相机就静止在标准机位上。
        //   `?benchpose=current` 关掉这一条（用当前视角测，仅用于调试）。
        // ------------------------------------------------------------------------------------
        const poseMode = (benchParam("benchpose", "default") || "default").toLowerCase();
        const lockPose = poseMode !== "current";
        if (lockPose) {
            await applyFluxCameraDefault(false);
        }
        // ------------------------------------------------------------------------------------
        // 【关键 2/3】焦距必须与 bench 的 `cam=flux&res=1600x1063` **同参**，不能按画布比例缩。
        //   代码事实：
        //     · `CameraData.setSize()` 只改投影分母、**不动 fx/fy**（`CameraData.ts:55-59`）；
        //       `fx` 的 setter 会重建投影（同文件 66-71）；
        //       `renderer.setSize()` 把 canvas **后备像素**尺寸喂给 `camera.data.setSize()`
        //       （`RenderProgram.ts:1979`）⇒ fx 的单位是后备像素。
        //     · bench 的 `cam=flux` 是 `camera.data.fx = asset.focal_px`（1159.588，**不随画布缩放**，
        //       `bench-measure.ts:1539-1540`）；配合 `res=1600x1063` ⇒ 水平 FOV ≈ 69.2°。
        //     · 演示页的交互视口把焦距按 `canvasW/1959` 缩放过（`applyFluxCameraDefault`）⇒
        //       这里若再按 `1600/savedW` 缩一次会得到 fx≈947.2（FOV 80.4°）⇒ 取景更宽、像素负载更小，
        //       与表 5.16 不可并列；而且它随窗口宽度变化（两档之间窗口一变就漂）。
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
        // ---- 现场签名自检：两档必须是"同分辨率 + 同焦距 + 同机位 + 同协议参数" ----
        signatureNote = checkBenchSignature({
            res: `${BENCH_TARGET_W}x${BENCH_TARGET_H}`,
            fx: benchFocal,
            pose: [camera.position.x, camera.position.y, camera.position.z],
            scene: benchParam("scene", "default"),
            warmup: benchWarmupFrames(),
            frames: benchFramesPerRun(),
            runs: benchRunCount(),
        });
        console.info(
            `[bench] 现场：res=${BENCH_TARGET_W}x${BENCH_TARGET_H} fx=fy=${benchFocal.toFixed(3)} ` +
                `fovH=${((2 * Math.atan(BENCH_TARGET_W / 2 / benchFocal) * 180) / Math.PI).toFixed(2)}° ` +
                `pose=${lockPose ? "flux-default(锁定)" : "current(未锁)"} ` +
                `sync=${syncLabel} driver=${driver} tickevery=${benchTickEvery()} ` +
                `${benchWarmupFrames()} 预热 + ${benchRunCount()}×${benchFramesPerRun()} 帧`,
        );
        // ---- 进度回显（协议内核没有逐批回调；用 GPU 计时样本数当"已画帧数"的活体指示）----
        const totalFrames = benchTotalFrames();
        progressTimer = window.setInterval(() => {
            updateBenchLine(
                `Bench: 跑协议中… 已出样本 ${timer.samples.length}/${totalFrames}` +
                    `（${benchWarmupFrames()} 预热 + ${benchRunCount()}×${benchFramesPerRun()} 帧 · ${mode}）`,
            );
        }, 500);
        outcome = await runBenchProtocol(gate, timer, mode, driver);
    } catch (err) {
        console.error("[bench] 离屏基准失败", err);
        updateBenchLine(`Bench: 失败 — ${err instanceof Error ? err.message : String(err)}`);
    } finally {
        if (progressTimer !== null) window.clearInterval(progressTimer);
        // ---- 还原现场（顺序：离屏目标 → 焦距/机位 → 控制状态 → 自动缩放 → DPR 策略 → RAF）----
        renderer.disposeOffscreenTarget();
        camera.data.fx = savedFx;
        camera.data.fy = savedFy;
        camera.position = savedPosition;
        camera.rotation = savedRotation;
        camera.update();
        // 让 OrbitControls 的内部阻尼状态立刻跟到恢复后的视角（否则会漂约 1 秒才回到原位）
        snapControlsToCamera();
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
                `\n[bench] 两档对比请分别点 ①② 后各跑一次（同机同场景；机位/焦距/分辨率已自动锁定）。` +
                `缺省协议 = 移动端短促口径 20 预热 + 5×20 帧（约 1.5~2 秒，避免 SoC 热降频）；` +
                `桌面长测可显式加 ?warmup=90&frames=300&runs=5。` +
                `\n[bench] 参考量级（docs/thesis/ch7_offscreen_batch_20261008.md §117 / ` +
                `ch7_desktop_investigation_status.md §30）：移动端 base 58.9 → frag 74.2 → +notx/nocolortx 86 ` +
                `→ +lr 98.1 FPS；桌面 dGPU 上 BASE 471.1 vs FRAG_FULL 368.2 属已知结果。`,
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

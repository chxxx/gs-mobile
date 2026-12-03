import { Scene } from "../core/Scene";
import { Vector3 } from "../math/Vector3";
import { Quaternion } from "../math/Quaternion";
import { SplatData } from "../splats/SplatData";
import { Splat } from "../splats/Splat";
import { Converter } from "../utils/Converter";
import { initiateFetchRequest, loadDataIntoBuffer } from "../utils/LoaderUtils";
import { SphericalHarmonicsData } from "../splats/SphericalHarmonicsData";
import { packHalf2x16 } from "../utils/HalfFloat";
import {
    IsQPLY,
    ParseQPLYBuffer,
    IsLowRankQPLY,
    ParseLowRankQPLYBuffer,
    prepareLowRankQPLY,
    mergeLowRankChunks,
} from "./QPLYLoaderUtils";
import type { LowRankChunkResult } from "./QPLYLoaderUtils";
import LowRankQPLYWorker from "./LowRankQPLYWorker.ts?worker&inline";
const createLowRankWorker = () => new LowRankQPLYWorker();
/**
 * [阶段1 2026-09-30] `?lr=1`：**加载期不做 CPU 低秩重建**，只把每点 r 个 rank 系数（已反量化）按 half
 * 打包（每点 1 个 RGBA32UI 纹素）交给渲染期用共享基重建颜色。
 * 缺省 `false` ⇒ 既有"加载期重建 + 48-half 打包 + 3 张全 SH 纹理"路径**逐字不变**。
 *
 * ⚠️ **渲染侧尚未落地**（rank 纹理 + 基 UBO + 生产遍低秩分支，见 `docs/ch7_stage1_lowrank_plan.md` §3/§8）：
 *    在渲染侧落地之前打开 `lr=1` 会拿到**空的 SH 打包缓冲** ⇒ 颜色错误，仅供开发调试，**不要用于采数**。
 */
const LOW_RANK_RENDER_ENABLED: boolean = (() => {
    try {
        return new URLSearchParams(location.search).get("lr") === "1";
    } catch {
        return false;
    }
})();

/**
 * [HUD 2026-12-03] 本轮加载的**真实**统计（demo.ts 的 HUD 只从这里取数，不做任何猜测）：
 *   · `sizeBytes`  —— 实际读入的 PLY/QPLY 字节数（= `plyData.byteLength`）
 *   · `downloadMs` —— 读取耗时（fetch / FileReader → 内存缓冲就绪）
 *   · `decodeMs`   —— 解码耗时（缓冲 → `Splat` 数据就绪，含 worker 并行解码与合并）
 *   · `prepMs`     —— 准备总耗时（`downloadMs + decodeMs`，即"开始读取 → 数据可渲染"）
 *   · `finishedAt` —— 数据就绪的 `performance.now()` 时间戳（demo.ts 据此再算首帧延迟）
 *
 * 同时挂到 `window.__LAST_LOAD_STATS__`，便于在控制台直接核对：
 *   `__LAST_LOAD_STATS__` ⇒ `{ sizeBytes: 6564642, downloadMs: 2240, decodeMs: 195, prepMs: 2435, finishedAt: 12345.67 }`
 */
type LoadStats = {
    sizeBytes: number;
    downloadMs: number;
    decodeMs: number;
    prepMs: number;
    finishedAt: number;
};

function publishLoadStats(stats: LoadStats): void {
    if (typeof window === "undefined") return;
    (window as unknown as { __LAST_LOAD_STATS__?: LoadStats }).__LAST_LOAD_STATS__ = stats;
}

type PlyProperty = {
    name: string;
    type: string;
    offset: number;
};

type ParsedPLYResult = {
    splatBuffer: ArrayBuffer;
    sphericalHarmonics: SphericalHarmonicsData | null;
};

class PLYLoader {
    /**
     * 从 URL 加载模型。
     *
     * @param signal 可选中止信号：bench-case 的 dispose 会用它取消下载与读取，避免旧轮的网络/内存占用
     *              拖到下一轮（中止后本方法抛 AbortError，调用方按"已取消"处理）。
     */
    static async LoadAsync(
        url: string,
        scene: Scene,
        onProgress?: (progress: number) => void,
        format: string = "",
        useCache: boolean = false,
        signal?: AbortSignal,
    ): Promise<Splat> {
        const loadStart = performance.now();
        const res: Response = await initiateFetchRequest(url, useCache, signal);
        const plyData = await loadDataIntoBuffer(res, onProgress, signal);
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

        if (plyData[0] !== 112 || plyData[1] !== 108 || plyData[2] !== 121 || plyData[3] !== 10) {
            throw new Error("Invalid PLY file");
        }

        console.log(`File load: ${plyData.byteLength} B, ${performance.now() - loadStart} ms`);

        return await this.LoadFromArrayBuffer(plyData.buffer, scene, format, loadStart, signal);
    }

    static async LoadFromFileAsync(
        file: File,
        scene: Scene,
        onProgress?: (progress: number) => void,
        format: string = "",
    ): Promise<Splat> {
        const loadStart = performance.now();
        const reader = new FileReader();
        let resultBuffer: ArrayBuffer | null = null;

        reader.onload = (e) => {
            console.log(`File read: ${file.size} B, ${performance.now() - loadStart} ms`);
            resultBuffer = e.target!.result as ArrayBuffer;
        };

        reader.onprogress = (e) => {
            onProgress?.(e.loaded / e.total);
        };

        reader.readAsArrayBuffer(file);

        await new Promise<void>((resolve) => {
            reader.onloadend = () => {
                resolve();
            };
        });

        if (!resultBuffer) {
            throw new Error("Failed to read file");
        }

        return await this.LoadFromArrayBuffer(resultBuffer, scene, format, loadStart);
    }

    static async LoadFromArrayBuffer(
        arrayBuffer: ArrayBufferLike,
        scene: Scene,
        format: string = "",
        loadStart?: number,
        signal?: AbortSignal,
    ): Promise<Splat> {
        const inputBuffer = arrayBuffer as ArrayBuffer;
        const arrayStart = loadStart ?? performance.now();
        // [HUD 2026-12-03] 分两段计时：
        //   `arrayStart`（调用方给的"开始读取"时刻，LoadAsync / LoadFromFileAsync 都传了）→ `decodeStart`
        //   这一段是**读取**（fetch / FileReader）；`decodeStart` → 数据就绪这一段是**解码**。
        //   注意 `sizeBytes` 必须在解码前取：低秩并行解码会把 `inputBuffer` transfer 给 worker（byteLength 变 0）。
        const sizeBytes = inputBuffer.byteLength;
        const decodeStart = performance.now();
        try {
            return await this._loadFromArrayBufferCore(inputBuffer, scene, format, arrayStart, signal);
        } finally {
            // 成功 / 失败 / 被中止都会走到这里 ⇒ HUD 拿到的永远是"本轮真实发生了什么"。
            const finishedAt = performance.now();
            publishLoadStats({
                sizeBytes,
                downloadMs: Math.max(0, decodeStart - arrayStart),
                decodeMs: finishedAt - decodeStart,
                prepMs: finishedAt - arrayStart,
                finishedAt,
            });
        }
    }

    /** 解码主体。`LoadFromArrayBuffer` 只负责计时与统计发布（见上），这里保持原有逻辑逐字不变。 */
    private static async _loadFromArrayBufferCore(
        inputBuffer: ArrayBuffer,
        scene: Scene,
        format: string,
        arrayStart: number,
        signal?: AbortSignal,
    ): Promise<Splat> {
        if (IsLowRankQPLY(inputBuffer)) {
            return await this._LoadLowRankQPLYFromArrayBuffer(inputBuffer, scene, arrayStart, signal);
        }

        if (IsQPLY(inputBuffer)) {
            const result = ParseQPLYBuffer(inputBuffer);

            const deserializeStart = performance.now();
            const data = SplatData.Deserialize(new Uint8Array(result.splatBuffer));
            console.log(`SplatData deserialize: ${performance.now() - deserializeStart} ms`);

            data.sphericalHarmonics = result.sphericalHarmonics;

            const splat = new Splat(data);
            scene.addObject(splat);

            console.log(`Input size: ${inputBuffer.byteLength} B`);
            console.log(`PLY/QPLY first frame data ready: ${performance.now() - arrayStart} ms`);

            return splat;
        }

        const result = this._ParsePLYBufferWithSH(inputBuffer, format);
        const data = SplatData.Deserialize(new Uint8Array(result.splatBuffer));

        if (result.sphericalHarmonics) {
            data.sphericalHarmonics = result.sphericalHarmonics;
        }

        const splat = new Splat(data);
        scene.addObject(splat);

        console.log(`Input size: ${inputBuffer.byteLength} B`);
        console.log(`PLY/QPLY first frame data ready: ${performance.now() - arrayStart} ms`);

        return splat;
    }

    private static readonly LOW_RANK_SYNC_THRESHOLD = 50_000;

    private static async _LoadLowRankQPLYFromArrayBuffer(
        inputBuffer: ArrayBuffer,
        scene: Scene,
        arrayStart: number,
        signal?: AbortSignal,
    ): Promise<Splat> {
        const inputSize = inputBuffer.byteLength;
        const prepared = prepareLowRankQPLY(inputBuffer);
        const { vertexCount, rank } = prepared;

        if (vertexCount < this.LOW_RANK_SYNC_THRESHOLD) {
            console.log(`Low-rank QPLY: ${vertexCount} vertices below sync threshold, decoding on the main thread.`);
            return this._loadLowRankQPLYSync(inputBuffer, scene, arrayStart, inputSize);
        }

        const availableWorkers =
            typeof navigator !== "undefined" && navigator.hardwareConcurrency ? navigator.hardwareConcurrency : 4;

        let workerCount: number;
        if (vertexCount >= 500_000) {
            workerCount = Math.min(4, availableWorkers);
        } else if (vertexCount >= 150_000) {
            workerCount = Math.min(3, availableWorkers);
        } else {
            workerCount = Math.min(2, availableWorkers);
        }
        workerCount = Math.max(1, workerCount);

        // 均匀切分顶点区间
        const chunks: { start: number; end: number }[] = [];
        for (let i = 0; i < workerCount; i++) {
            const start = Math.floor((vertexCount * i) / workerCount);
            const end = Math.floor((vertexCount * (i + 1)) / workerCount);
            if (end > start) {
                chunks.push({ start, end });
            }
        }
        workerCount = chunks.length;

        // worker 会 transfer 掉 inputBuffer；保留一份副本用于同步回退
        const fallbackBuffer = inputBuffer.slice(0);
        const workerBuffers = chunks.map((_, index) => (index === 0 ? inputBuffer : inputBuffer.slice(0)));

        const decodeStart = performance.now();
        const workers = chunks.map(() => createLowRankWorker());

        let results: LowRankChunkResult[];
        try {
            results = await Promise.all(
                chunks.map((chunk, index) => {
                    const worker = workers[index];
                    return new Promise<LowRankChunkResult>((resolve, reject) => {
                        worker.onmessage = (event: { data: unknown }) => {
                            const data = event.data as {
                                type: string;
                                start: number;
                                end: number;
                                splat?: ArrayBuffer;
                                shRgb?: ArrayBuffer[];
                                /** [阶段1] `?lr=1` 时 worker 回传的低秩载荷（每点 4×uint）；缺省路径为 null。 */
                                lrRank?: ArrayBuffer | null;
                                message?: string;
                            };

                            if (data.type === "error") {
                                reject(new Error(data.message || "Low-rank QPLY worker error"));
                                return;
                            }

                            resolve({
                                start: data.start,
                                end: data.end,
                                splat: data.splat as ArrayBuffer,
                                shRgb: [data.shRgb![0], data.shRgb![1], data.shRgb![2]],
                                lrRank: data.lrRank ?? null,
                            });
                        };

                        worker.onerror = (event) => {
                            reject(new Error(event.message || "Low-rank QPLY worker crashed"));
                        };

                        worker.postMessage(
                            {
                                type: "decode",
                                jobId: index,
                                buffer: workerBuffers[index],
                                start: chunk.start,
                                end: chunk.end,
                                wantLowRank: LOW_RANK_RENDER_ENABLED,
                            },
                            [workerBuffers[index]],
                        );
                    });
                }),
            );
        } catch (error) {
            console.warn("Low-rank QPLY worker decode failed, falling back to synchronous decode.", error);
            return this._loadLowRankQPLYSync(fallbackBuffer, scene, arrayStart, inputSize);
        } finally {
            // 成功 / 失败 / 被中止三条路径都必须在 finally 里终止 worker（terminate 幂等）：
            // 只在成功路径 terminate 时，异常或中止会留下仍在运行的解码 worker，
            // 它们继续持有输入缓冲（每轮几十 MB）与 worker 线程，是"下一轮更容易崩"的来源之一。
            for (const worker of workers) {
                worker.terminate();
            }
            workerBuffers.length = 0; // worker 已 transfer 过这些缓冲；清空引用，别让闭包继续持有
        }

        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

        console.log(
            `Low-rank QPLY parallel decode (${workerCount} workers, rank ${rank}): ${performance.now() - decodeStart} ms`,
        );

        const mergeStart = performance.now();
        const merged = mergeLowRankChunks(results, vertexCount, LOW_RANK_RENDER_ENABLED);
        console.log(`Low-rank QPLY chunk merge: ${performance.now() - mergeStart} ms`);

        // 合并结果已经在 merged 里（mergeLowRankChunks 另行分配），分块结果与 worker 缓冲可以立即断开：
        // 每块都带着 ArrayBuffer，留着会让整轮的解码中间产物一直挂到 iframe 被回收为止。
        results.length = 0;

        const deserializeStart = performance.now();
        const data = SplatData.Deserialize(new Uint8Array(merged.splatBuffer));
        console.log(`SplatData deserialize: ${performance.now() - deserializeStart} ms`);

        data.sphericalHarmonics = new SphericalHarmonicsData(
            merged.shInfo.width,
            merged.shInfo.height,
            merged.shRgb,
            vertexCount,
            new Int32Array([-1, -1, -1]),
            // [阶段1 2026-09-30] `?lr=1`：低秩载荷（基/rank 来自主线程的 prepared，packed 来自各 worker 合并）
            merged.lrRank
                ? {
                      rank: prepared.rank,
                      restCount: prepared.restCoefficientCount,
                      basis: prepared.basis,
                      packed: merged.lrRank,
                      width: merged.shInfo.width,
                      height: Math.ceil((2 * vertexCount) / merged.shInfo.width),
                  }
                : undefined,
        );

        const splat = new Splat(data);
        scene.addObject(splat);

        console.log(`Input size: ${inputSize} B`);
        console.log(`PLY/QPLY first frame data ready: ${performance.now() - arrayStart} ms`);

        return splat;
    }

    private static _loadLowRankQPLYSync(
        inputBuffer: ArrayBuffer,
        scene: Scene,
        arrayStart: number,
        inputSize: number,
    ): Splat {
        const result = ParseLowRankQPLYBuffer(inputBuffer, LOW_RANK_RENDER_ENABLED);

        const deserializeStart = performance.now();
        const data = SplatData.Deserialize(new Uint8Array(result.splatBuffer));
        console.log(`SplatData deserialize: ${performance.now() - deserializeStart} ms`);

        data.sphericalHarmonics = result.sphericalHarmonics;

        const splat = new Splat(data);
        scene.addObject(splat);

        console.log(`Input size: ${inputSize} B`);
        console.log(`PLY/QPLY first frame data ready: ${performance.now() - arrayStart} ms`);

        return splat;
    }

    private static _readPLYValue(dataView: DataView, type: string, offset: number): number {
        switch (type) {
            case "float":
                return dataView.getFloat32(offset, true);
            case "double":
                return dataView.getFloat64(offset, true);
            case "int":
                return dataView.getInt32(offset, true);
            case "uint":
                return dataView.getUint32(offset, true);
            case "short":
                return dataView.getInt16(offset, true);
            case "ushort":
                return dataView.getUint16(offset, true);
            case "uchar":
                return dataView.getUint8(offset);
            default:
                throw new Error(`Unsupported property type: ${type}`);
        }
    }

    private static _ParsePLYBufferWithSH(inputBuffer: ArrayBuffer, format: string): ParsedPLYResult {
        const ubuf = new Uint8Array(inputBuffer);
        const headerText = new TextDecoder().decode(ubuf.slice(0, 1024 * 10));
        const headerEnd = "end_header\n";
        const headerEndIndex = headerText.indexOf(headerEnd);

        if (headerEndIndex < 0) {
            throw new Error("Unable to read .ply file header");
        }

        const vertexMatch = /element vertex (\d+)\n/.exec(headerText);

        if (!vertexMatch) {
            throw new Error("Unable to read vertex count from .ply file header");
        }

        const vertexCount = parseInt(vertexMatch[1]);

        let rowOffset = 0;

        const typeByteLength: Record<string, number> = {
            double: 8,
            int: 4,
            uint: 4,
            float: 4,
            short: 2,
            ushort: 2,
            uchar: 1,
        };

        const properties: PlyProperty[] = [];

        for (const prop of headerText
            .slice(0, headerEndIndex)
            .split("\n")
            .filter((k) => k.startsWith("property "))) {
            const [_p, type, name] = prop.split(" ");

            if (!typeByteLength[type]) {
                throw new Error(`Unsupported property type: ${type}`);
            }

            properties.push({
                name,
                type,
                offset: rowOffset,
            });

            rowOffset += typeByteLength[type];
        }

        const propertyMap = properties.reduce<Record<string, PlyProperty>>((acc, property) => {
            acc[property.name] = property;
            return acc;
        }, {});

        const dataView = new DataView(inputBuffer, headerEndIndex + headerEnd.length);
        const buffer = new ArrayBuffer(SplatData.RowLength * vertexCount);

        const qPolycam = Quaternion.FromEuler(new Vector3(Math.PI / 2, 0, 0));

        const hasFullSH =
            !!propertyMap.f_dc_0 &&
            !!propertyMap.f_dc_1 &&
            !!propertyMap.f_dc_2 &&
            !!propertyMap.f_rest_0 &&
            !!propertyMap.f_rest_44;

        const shTextureWidth = 2048;
        const shTextureHeight = Math.ceil((2 * vertexCount) / shTextureWidth);

        const shRgb: [Uint32Array, Uint32Array, Uint32Array] = [
            new Uint32Array(shTextureWidth * shTextureHeight * 4),
            new Uint32Array(shTextureWidth * shTextureHeight * 4),
            new Uint32Array(shTextureWidth * shTextureHeight * 4),
        ];

        const getValue = (vertexIndex: number, propertyName: string): number => {
            const property = propertyMap[propertyName];

            if (!property) {
                return 0;
            }

            return this._readPLYValue(dataView, property.type, property.offset + vertexIndex * rowOffset);
        };

        for (let i = 0; i < vertexCount; i++) {
            const position = new Float32Array(buffer, i * SplatData.RowLength, 3);
            const scale = new Float32Array(buffer, i * SplatData.RowLength + 12, 3);
            const rgba = new Uint8ClampedArray(buffer, i * SplatData.RowLength + 24, 4);
            const rot = new Uint8ClampedArray(buffer, i * SplatData.RowLength + 28, 4);

            let r0 = 255;
            let r1 = 0;
            let r2 = 0;
            let r3 = 0;

            for (const property of properties) {
                const value = getValue(i, property.name);

                switch (property.name) {
                    case "x":
                        position[0] = value;
                        break;
                    case "y":
                        position[1] = value;
                        break;
                    case "z":
                        position[2] = value;
                        break;
                    case "scale_0":
                    case "scaling_0":
                        scale[0] = Math.exp(value);
                        break;
                    case "scale_1":
                    case "scaling_1":
                        scale[1] = Math.exp(value);
                        break;
                    case "scale_2":
                    case "scaling_2":
                        scale[2] = Math.exp(value);
                        break;
                    case "red":
                        rgba[0] = value;
                        break;
                    case "green":
                        rgba[1] = value;
                        break;
                    case "blue":
                        rgba[2] = value;
                        break;
                    case "f_dc_0":
                    case "features_0":
                        rgba[0] = (0.5 + Converter.SH_C0 * value) * 255;
                        break;
                    case "f_dc_1":
                    case "features_1":
                        rgba[1] = (0.5 + Converter.SH_C0 * value) * 255;
                        break;
                    case "f_dc_2":
                    case "features_2":
                        rgba[2] = (0.5 + Converter.SH_C0 * value) * 255;
                        break;
                    case "f_dc_3":
                        rgba[3] = (0.5 + Converter.SH_C0 * value) * 255;
                        break;
                    case "opacity":
                    case "opacity_0":
                        rgba[3] = (1 / (1 + Math.exp(-value))) * 255;
                        break;
                    case "rot_0":
                    case "rotation_0":
                        r0 = value;
                        break;
                    case "rot_1":
                    case "rotation_1":
                        r1 = value;
                        break;
                    case "rot_2":
                    case "rotation_2":
                        r2 = value;
                        break;
                    case "rot_3":
                    case "rotation_3":
                        r3 = value;
                        break;
                }
            }

            let q = new Quaternion(r1, r2, r3, r0);

            switch (format) {
                case "polycam": {
                    const temp = position[1];
                    position[1] = -position[2];
                    position[2] = temp;
                    q = qPolycam.multiply(q);
                    break;
                }
                case "":
                    break;
                default:
                    throw new Error(`Unsupported format: ${format}`);
            }

            q = q.normalize();

            rot[0] = q.w * 128 + 128;
            rot[1] = q.x * 128 + 128;
            rot[2] = q.y * 128 + 128;
            rot[3] = q.z * 128 + 128;

            if (hasFullSH) {
                const coeffR = new Array<number>(16).fill(0);
                const coeffG = new Array<number>(16).fill(0);
                const coeffB = new Array<number>(16).fill(0);

                coeffR[0] = getValue(i, "f_dc_0");
                coeffG[0] = getValue(i, "f_dc_1");
                coeffB[0] = getValue(i, "f_dc_2");

                for (let k = 0; k < 15; k++) {
                    coeffR[k + 1] = getValue(i, `f_rest_${k}`);
                    coeffG[k + 1] = getValue(i, `f_rest_${k + 15}`);
                    coeffB[k + 1] = getValue(i, `f_rest_${k + 30}`);
                }

                for (let k = 0; k < 8; k++) {
                    shRgb[0][8 * i + k] = packHalf2x16(coeffR[2 * k], coeffR[2 * k + 1]);
                    shRgb[1][8 * i + k] = packHalf2x16(coeffG[2 * k], coeffG[2 * k + 1]);
                    shRgb[2][8 * i + k] = packHalf2x16(coeffB[2 * k], coeffB[2 * k + 1]);
                }
            }
        }

        return {
            splatBuffer: buffer,
            sphericalHarmonics: hasFullSH
                ? new SphericalHarmonicsData(
                      shTextureWidth,
                      shTextureHeight,
                      shRgb,
                      vertexCount,
                      new Int32Array([-1, -1, -1]),
                  )
                : null,
        };
    }
}

export { PLYLoader };
export type { LoadStats };

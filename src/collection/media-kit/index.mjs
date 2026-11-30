import { defaultOutputDirectory } from './default-output.mjs';
/**
 * media-kit: Standalone media download toolkit.
 *
 * Zero framework dependencies — drop into any Node.js/TypeScript project.
 *
 * Usage:
 *   import { MediaKit } from "./media-kit";
 *   const kit = new MediaKit({ browserBaseUrl: "http://127.0.0.1:9333", proxyUrl: "http://127.0.0.1:2080" });
 *   const result = await kit.download({ url: "https://v.douyin.com/xxx/", title: "my-video" });
 *   if (result.ok) console.log("Downloaded:", result.files);
 *
 * Routing:
 *   - Chinese video platforms (Douyin, XHS, Bilibili...) → CDP Network interception → yt-dlp fallback
 *   - Overseas video platforms (YouTube, X, Instagram...) → yt-dlp → CDP fallback
 *   - Text/image on any site → CDP browser scrape
 *   - Audio extraction → ffmpeg extracts mp3 from video
 */
import fs from "node:fs";
import path from "node:path";
import { extractAudioFromVideo, probeHasAudioTrack } from "./audio-extract.mjs";
import { transcribeAudio } from "./transcribe.mjs";
import { ensureChromeRunning } from "./cdp-client.mjs";
import { cdpScrape } from "./cdp-scrape-tool.mjs";
import { isChineseVideoDomain, isCdpFirstDomain } from "./domain-utils.mjs";
import { validateNetworkTarget, validateResolvedHost } from "./network-policy.mjs";
import { logWarn } from "./utils.mjs";
import { videoDlDownload } from "./videodl-tool.mjs";
import { ytdlpDownload } from "./ytdlp-tool.mjs";
const DEFAULT_OUTPUT_DIR = defaultOutputDirectory({ video: true });
export class MediaKit {
    config;
    constructor(config = {}) {
        this.config = {
            browserBaseUrl: config.browserBaseUrl ?? "http://127.0.0.1:9333",
            proxyUrl: config.proxyUrl ?? "",
            outputDir: config.outputDir ?? DEFAULT_OUTPUT_DIR,
            chromeExecutablePath: config.chromeExecutablePath,
            chromeExtraArgs: config.chromeExtraArgs,
            chromeUserDataDir: config.chromeUserDataDir,
        };
    }
    /** Download content from a URL */
    async download(options) {
        const { url, title, format, extractAudio, extractAudioTrack, transcribe } = options;
        const outputDir = options.outputDir?.trim() || this.config.outputDir;
        const mediaType = options.mediaType ?? "auto";
        const start = Date.now();
        // SSRF / private-IP guard: reject before any routing (CDP, yt-dlp, scrape).
        // The CDP path navigates the local browser to this URL — without this
        // check, a caller could pivot the browser into internal addresses.
        const stringCheck = validateNetworkTarget(url);
        if (stringCheck) {
            return { ok: false, method: "none", files: [], error: `URL 被安全规则拦截: ${stringCheck}`, durationMs: Date.now() - start };
        }
        const resolvedCheck = await validateResolvedHost(url);
        if (resolvedCheck) {
            return { ok: false, method: "none", files: [], error: `URL 被安全规则拦截: ${resolvedCheck}`, durationMs: Date.now() - start };
        }
        await fs.promises.mkdir(outputDir, { recursive: true });
        // Public downloads do not need a browser or an authenticated session.
        let browserBaseUrl = this.config.browserBaseUrl;
        let browserChecked = false;
        const ensureBrowser = async () => {
            if (browserChecked || !browserBaseUrl) return browserBaseUrl;
            browserChecked = true;
            try {
                const cdpPort = parseInt(new URL(browserBaseUrl).port || "9333", 10);
                if (!await ensureChromeRunning(cdpPort, this.config)) browserBaseUrl = undefined;
            } catch {
                browserBaseUrl = undefined;
            }
            if (!browserBaseUrl) logWarn("[media-kit] Chrome CDP not available; browser fallback disabled");
            return browserBaseUrl;
        };
        // mediaType=audio: extract audio directly via yt-dlp
        const isAudioRequest = mediaType === "audio" || extractAudio;
        const isTextRequest = mediaType === "text";
        const isImageOnly = mediaType === "image";
        const isVideoOnly = mediaType === "video";
        const wantsVideo = !isTextRequest && !isImageOnly && !isAudioRequest;
        const params = {
            url,
            outputDir,
            title,
            format,
            extractAudio: isAudioRequest,
        };
        const proxyUrl = this.config.proxyUrl || undefined;
        // Route A: Audio extraction (yt-dlp -x)
        if (isAudioRequest) {
            const ytdlpResult = await ytdlpDownload(params, { getBrowserBaseUrl: ensureBrowser });
            if (ytdlpResult.ok) {
                await this.postProcess(ytdlpResult, { extractAudioTrack, transcribe });
                return ytdlpResult;
            }
            return {
                ok: false, method: "none", files: [],
                error: `Audio extraction failed for ${url}: ${ytdlpResult.error}`,
                durationMs: Date.now() - start,
            };
        }
        // Route B: Chinese video platforms → videodl (CDP + yt-dlp)
        if (wantsVideo && isChineseVideoDomain(url)) {
            const direct = await ytdlpDownload(params, { getBrowserBaseUrl: ensureBrowser });
            if (direct.ok && direct.files?.some(file => file.type === 'video')) {
                await this.postProcess(direct, { extractAudioTrack, transcribe });
                return direct;
            }
            await ensureBrowser();
            const result = await videoDlDownload(params, { browserBaseUrl, proxyUrl });
            if (result.ok && result.files?.some(file => file.type === 'video')) {
                await this.postProcess(result, { extractAudioTrack, transcribe });
            } else {
                result.ok = false;
                result.error = [direct.error, result.error].filter(Boolean).join('; ');
            }
            return result;
        }
        // Route C: CDP-first domains (X, Instagram) → yt-dlp first, CDP fallback
        if (wantsVideo && isCdpFirstDomain(url)) {
            const ytdlpResult = await ytdlpDownload(params, { getBrowserBaseUrl: ensureBrowser });
            if (ytdlpResult.ok && ytdlpResult.files?.some(file => file.type === 'video')) {
                await this.postProcess(ytdlpResult, { extractAudioTrack, transcribe });
                return ytdlpResult;
            }
            if (await ensureBrowser()) {
                const cdpResult = await cdpScrape({ url, outputDir, browserBaseUrl, downloadImages: false, downloadVideos: true, downloadText: false });
                if (cdpResult.ok && cdpResult.files?.some(file => file.type === 'video'))
                    return cdpResult;
            }
            return {
                ok: false, method: "none", files: [],
                error: ytdlpResult.error || '下载器和浏览器均未取得视频文件。',
                durationMs: Date.now() - start,
            };
        }
        // Route D: Text/image on any site → CDP scrape
        let scrapeError;
        if (!wantsVideo && await ensureBrowser()) {
            const cdpResult = await cdpScrape({
                url, outputDir, browserBaseUrl,
                downloadImages: !isTextRequest,
                downloadVideos: false,
                downloadText: !isVideoOnly,
            });
            if (cdpResult.ok) {
                if (isImageOnly && !cdpResult.files.some(file => file.type === "image")) {
                    return { ok: false, method: "none", files: [], error: "未找到可提取的图片。", durationMs: Date.now() - start };
                }
                return cdpResult;
            }
            scrapeError = cdpResult.error;
        }
        // Route E: Video on unknown/overseas sites → yt-dlp
        if (wantsVideo) {
            const ytdlpResult = await ytdlpDownload(params, { getBrowserBaseUrl: ensureBrowser });
            if (ytdlpResult.ok && ytdlpResult.files?.some(file => file.type === 'video')) {
                await this.postProcess(ytdlpResult, { extractAudioTrack, transcribe });
                return ytdlpResult;
            }
            if (await ensureBrowser()) {
                const cdpResult = await cdpScrape({ url, outputDir, browserBaseUrl, downloadImages: false, downloadVideos: true, downloadText: false });
                if (cdpResult.ok && cdpResult.files?.some(file => file.type === 'video'))
                    return cdpResult;
            }
            return {
                ok: false, method: "none", files: [],
                error: ytdlpResult.error || '下载器和浏览器均未取得视频文件。',
                durationMs: Date.now() - start,
            };
        }
        // Route F: text/image with no result
        return {
            ok: false, method: "none", files: [],
            error: browserBaseUrl ? scrapeError || "浏览器未找到可提取的内容。"
                : `浏览器 CDP 不可用，无法从 ${url} 提取内容。请确保 Chrome/Edge/Brave 已安装，或查看日志确认原因`,
            durationMs: Date.now() - start,
        };
    }
    /** Post-process: extract audio track and/or transcribe */
    async postProcess(result, opts) {
        if (!opts.extractAudioTrack && !opts.transcribe)
            return;
        // Find existing audio file (may already be present from CDP capture+merge)
        let audioFile = result.files.find((f) => f.type === "audio");
        if (!audioFile) {
            const videoFile = result.files.find((f) => f.type === "video");
            if (videoFile) {
                const hasAudio = await probeHasAudioTrack(videoFile.path);
                if (!hasAudio) {
                    logWarn(`[media-kit] Video has no audio track, skipping audio extraction: ${videoFile.path}`);
                    return;
                }
                const mp3Path = await extractAudioFromVideo(videoFile.path);
                if (mp3Path) {
                    audioFile = { path: mp3Path, type: "audio" };
                    result.files.push(audioFile);
                }
            }
        }
        // Transcribe audio to text
        if (opts.transcribe && audioFile) {
            const tr = await transcribeAudio(audioFile.path, {
                outputDir: path.dirname(audioFile.path),
            });
            if (tr.ok && tr.text) {
                result.text = tr.text;
                if (tr.transcriptPath) {
                    result.files.push({ path: tr.transcriptPath, type: "text" });
                }
            }
        }
    }
}
// Re-export everything for direct use
export { extractAudioFromVideo, } from "./audio-extract.mjs";
export { ensureChromeRunning, isCdpReady, cdpOpenTab, cdpCloseTab, cdpFetch, cdpGetCookies, cdpEvaluate, getCookiesFile, writeCookiesToFile, closeOrphanedTabs, cdpExtractAndDownloadVideo, } from "./cdp-client.mjs";
export { videoDlDownload } from "./videodl-tool.mjs";
export { ytdlpDownload } from "./ytdlp-tool.mjs";
export { cdpScrape, cdpScrapePage } from "./cdp-scrape-tool.mjs";
export { compressIfNeeded } from "./compressor.mjs";
export { isChineseVideoDomain, isCdpFirstDomain, extractDomain } from "./domain-utils.mjs";
export { resolveBin } from "./resolve-bin.mjs";
export { transcribeAudio } from "./transcribe.mjs";

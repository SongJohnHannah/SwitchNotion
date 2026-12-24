import { defaultOutputDirectory } from './default-output.mjs';
/**
 * ytdlp-tool: Download videos from overseas platforms via yt-dlp.
 * 1800+ platforms: YouTube, Twitter/X, Instagram, TikTok, Facebook, etc.
 *
 * Strategy: yt-dlp direct → yt-dlp + CDP cookies → fail
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { bilibiliPluginArgs } from "./bilibili.mjs";
import { getCookiesFile } from "./cdp-client.mjs";
import { compressIfNeeded } from "./compressor.mjs";
import { validateNetworkTarget, validateResolvedHost } from "./network-policy.mjs";
import { resolveBin } from "./resolve-bin.mjs";
import { safeFilename } from "./safe-path.mjs";
import { logWarn } from "./utils.mjs";
const execFileAsync = promisify(execFile);
const YTDLP_TIMEOUT_MS = 2_280_000;
const YTDLP_MAX_BUFFER = 10 * 1024 * 1024;
const DEFAULT_OUTPUT_DIR = defaultOutputDirectory();
const YTDLP_RETRYABLE_ERRORS = [
    "http error 403", "sign in", "captcha",
    "login required", "private video", "members-only", "age-restricted",
    "http error 429", "rate limit", "temporary ban",
    "access denied", "cloudflare", "please wait", "verify you are human",
    "fresh cookies", "cookies",
];
function resolveYtdlpBin() {
    const resolved = resolveBin("yt-dlp");
    if (resolved)
        return resolved;
    throw new Error("yt-dlp not found. Install: pip install yt-dlp");
}
// yt-dlp format selector allowlist. yt-dlp format strings are short tokens
// like "best", "best[height<=720]", "bv*+ba/b". If user-supplied formats
// ever contain spaces or `--`, yt-dlp's argv parser will treat them as
// flags — so we restrict to the safe subset.
function safeFormatSelector(s) {
    if (s.length > 64)
        return null;
    if (!/^[A-Za-z0-9\[\]<>=*+/,\-_]+$/.test(s))
        return null;
    return s;
}
function detectFileType(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    if ([".mp3", ".m4a", ".ogg", ".wav", ".flac", ".aac"].includes(ext))
        return "audio";
    if ([".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp"].includes(ext))
        return "image";
    return "video";
}
function isYtdlpRetryableError(stderr) {
    const lower = stderr.toLowerCase();
    return YTDLP_RETRYABLE_ERRORS.some((p) => lower.includes(p));
}
function isYoutube(url) {
    return /(^|\.)(?:youtube\.com|youtube-nocookie\.com|youtu\.be)$/i.test(new URL(url).hostname);
}
function youtubeVideoId(url) {
    const { hostname, pathname, searchParams } = new URL(url);
    const id = /(^|\.)youtu\.be$/i.test(hostname) ? pathname.split('/')[1]
        : pathname === '/watch' ? searchParams.get('v') : pathname.match(/^\/(?:shorts|embed|live)\/([^/]+)/)?.[1];
    return /^[\w-]{11}$/.test(id || '') ? id : undefined;
}
function failureReason(stderr) {
    const lines = String(stderr || '').trim().split(/\r?\n/).filter(Boolean);
    const errors = lines.filter(line => /\bERROR\b/.test(line));
    return (errors.length ? errors : lines).slice(-2).join(' ').slice(-700);
}
async function runYtdlp(params) {
    let bin;
    try { bin = resolveYtdlpBin(); }
    catch (error) { return { success: false, files: [], stderr: error.message }; }
    const baseDir = params.outputDir?.trim() || DEFAULT_OUTPUT_DIR;
    const dateSubDir = new Date().toISOString().slice(0, 10);
    const folderName = params.title ? safeFilename(params.title, 100) : "%(title)s";
    const targetDir = path.join(baseDir, dateSubDir, folderName);
    const youtube = isYoutube(params.url);
    const videoId = youtube && youtubeVideoId(params.url);
    const args = [
        "--ignore-config", "--encoding", "utf-8", "--socket-timeout", "20", "--retries", "2", "--fragment-retries", "2", "--concurrent-fragments", "4", "--abort-on-unavailable-fragments", "--no-playlist", "--prefer-free-formats",
        ...bilibiliPluginArgs(params.url),
        "-o", path.join(targetDir, "media.%(ext)s"),
        "--print", videoId ? "after_move:%(.{id,duration,filepath})j" : "after_move:filepath",
    ];
    if (!youtube) args.push("--no-warnings");
    if (youtube) {
        const node = process.versions.electron ? resolveBin('node') : process.execPath;
        if (node) args.push('--js-runtimes', 'node:' + node);
        if (params.youtubeClientFallback) args.push('--extractor-args', 'youtube:player_client=default,web_embedded');
    }
    if (process.env.MEDIAKIT_PROXY_URL)
        args.push("--proxy", process.env.MEDIAKIT_PROXY_URL);
    if (params.cookieFilePath)
        args.splice(1, 0, "--cookies", params.cookieFilePath);
    if (params.format && params.format !== "best") {
        const safe = safeFormatSelector(params.format);
        if (!safe) {
            return { success: false, files: [], stderr: `invalid yt-dlp format selector: ${params.format}` };
        }
        args.push("-f", safe);
    }
    if (params.extractAudio)
        args.push("-x", "--audio-format", "mp3");
    args.push(params.url);
    try {
        const result = await execFileAsync(bin, args, { timeout: YTDLP_TIMEOUT_MS, maxBuffer: YTDLP_MAX_BUFFER });
        const files = [];
        for (const line of (result.stdout?.toString() ?? "").trim().split("\n").filter(Boolean)) {
            let filePath = line.trim(), sourceDuration;
            if (videoId) {
                let info;
                try { info = JSON.parse(line); } catch { continue; }
                if (info?.id !== videoId || typeof info.filepath !== 'string') continue;
                filePath = info.filepath;
                if (Number.isFinite(info.duration) && info.duration > 0) sourceDuration = info.duration;
            }
            if (filePath && fs.existsSync(filePath))
                files.push({ path: filePath, type: detectFileType(filePath), ...(sourceDuration ? { sourceDuration } : {}) });
        }
        if (videoId && !files.length)
            return { success: false, files, stderr: '未取得与目标 YouTube 视频 ID 匹配的文件。' };
        return { success: files.length > 0, files, stderr: youtube ? '' : result.stderr?.toString() ?? '' };
    }
    catch (err) {
        const error = err;
        if (error.code === "ETIMEDOUT" || error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
            throw new Error(`yt-dlp process error: ${error.code}`, { cause: err });
        }
        const stderr = error.stderr?.toString() || error.message || String(error.code || '下载器未返回视频文件');
        const reason = failureReason(stderr);
        const scriptFailed = youtube && /this video is not available/i.test(reason) && /\b(?:n|signature) challenge solving failed/i.test(stderr);
        return { success: false, files: [], stderr: scriptFailed ? 'YouTube 播放器脚本解析失败，请检查下载组件更新。' + reason : reason };
    }
}
export async function ytdlpDownload(params, options) {
    const start = Date.now();
    const stringCheck = validateNetworkTarget(params.url);
    if (stringCheck) {
        return {
            ok: false, method: "none", files: [],
            error: `URL 被安全规则拦截: ${stringCheck}`,
            durationMs: Date.now() - start,
        };
    }
    // DNS-rebinding defense: confirm the hostname still resolves to a
    // public IP at fetch time.
    const resolvedCheck = await validateResolvedHost(params.url);
    if (resolvedCheck) {
        return {
            ok: false, method: "none", files: [],
            error: `URL 被安全规则拦截: ${resolvedCheck}`,
            durationMs: Date.now() - start,
        };
    }
    const failures = [];
    const attempt = async (settings, stage) => {
        const value = await runYtdlp(settings);
        if (!value.success) failures.push({ stage, error: value.stderr });
        return value;
    };
    let result = await attempt(params, '公开下载');
    if (!result.success && isYoutube(params.url) && /the page needs to be reloaded/i.test(result.stderr)) {
        result = await attempt({ ...params, youtubeClientFallback: true }, '公开下载重试');
    }
    if (result.success) {
        await compressIfNeeded(result.files);
        return { ok: true, method: "ytdlp", files: result.files, durationMs: Date.now() - start };
    }
    if (isYtdlpRetryableError(result.stderr)) {
        const browserBaseUrl = options?.getBrowserBaseUrl ? await options.getBrowserBaseUrl() : options?.browserBaseUrl;
        const cookieFilePath = await getCookiesFile(browserBaseUrl, params.url);
        if (cookieFilePath) {
            try {
                result = await attempt({ ...params, cookieFilePath, youtubeClientFallback: isYoutube(params.url) }, '账号会话重试');
            } finally { try { fs.unlinkSync(cookieFilePath); } catch { /* ignore */ } }
            if (result.success) {
                await compressIfNeeded(result.files);
                return { ok: true, method: "ytdlp", files: result.files, durationMs: Date.now() - start };
            }
        }
    }
    logWarn(`[ytdlp] Download failed for ${params.url}: ${result.stderr.slice(0, 300)}`);
    return {
        ok: false, method: "none", files: [],
        error: `yt-dlp failed: ${failures.map(item => item.stage + '：' + item.error.slice(0, 220)).join('；')}`,
        attempts: failures,
        durationMs: Date.now() - start,
    };
}

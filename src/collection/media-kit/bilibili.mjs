import { fileURLToPath } from "node:url";
export function bilibiliPluginArgs(url) {
    const host = new URL(url).hostname;
    if (!/(^|\.)(bilibili\.com|b23\.tv)$/i.test(host))
        return [];
    const plugins = fileURLToPath(new URL("./bilibili-plugins/", import.meta.url));
    return ["--no-plugin-dirs", "--plugin-dirs", plugins];
}

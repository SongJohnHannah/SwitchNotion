const { ProviderRouter } = require('../provider.cjs');
const { encodePcm16Wav } = require('./wav.cjs');

const endpoint = 'https://api.deepseek.com/v1/tools/asr';
const errors = {
  400: '拒绝了音频格式', 401: 'API Key 无效', 402: '账户余额不足', 403: 'API 没有访问权限',
  408: '音频上传超时', 413: '单段音频超出大小限制', 429: '请求过多', 503: '服务繁忙', 504: '识别超时'
};

class DeepSeekAsr {
  constructor({ root, fetchImpl = fetch }) { this.credentials = new ProviderRouter({ root }); this.fetch = fetchImpl; }
  key() { try { return this.credentials.key(this.credentials.config()); } catch { return ''; } }
  get keyConfigured() { return !!this.key(); }
  requireKey() {
    const key = this.key();
    if (!key) throw Error('当前会议需要 DeepSeek API Key，请先在配置中心的 DeepSeek 页面保存。');
    return key;
  }
  status() { return { provider: 'DeepSeek ASR', device: 'cloud' }; }
  async transcribeDetailed({ pcm, signal }) {
    signal?.throwIfAborted();
    const key = this.requireKey();
    const wav = encodePcm16Wav(pcm, 120);
    if (wav.subarray(44).every(byte => byte === 0)) return { text: '' };
    const body = new FormData();
    body.set('file', new Blob([wav], { type: 'audio/wav' }), 'speech.wav');
    const timeout = AbortSignal.timeout(20000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response;
    try {
      response = await this.fetch(endpoint, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body, signal: requestSignal, redirect: 'error' });
    } catch {
      signal?.throwIfAborted();
      throw Error(timeout.aborted ? 'DeepSeek ASR 请求超时。' : 'DeepSeek ASR 连接失败，请检查网络。');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const hint = errors[response.status] || `返回 HTTP ${response.status}`;
      throw Object.assign(Error(`DeepSeek ASR ${hint}。`), { retryable: [429, 503].includes(response.status) });
    }
    let result;
    try { result = await response.json(); } catch { signal?.throwIfAborted(); }
    if (typeof result?.text !== 'string') throw Error('DeepSeek ASR 返回的转写结果无效。');
    return { text: result.text.trim() };
  }
}
module.exports = { DeepSeekAsr };

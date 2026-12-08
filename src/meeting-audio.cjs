const { randomUUID } = require('node:crypto');
const { uuid } = require('./native-context.cjs');
const { PcmSegmenter } = require('./speech/segmentation.cjs');
const FRAME_LIMIT = 16000 * 4 * 2;
const QUEUE_LIMIT = 16000 * 4 * 600;
const PARAGRAPH_TARGET = 320;
const describe = error => String(error?.message || error).replace(/\s+/g, ' ').slice(0, 300);
const chinesePunctuation = { ',': '，', ';': '；', ':': '：', '!': '！', '?': '？' };
function formatTranscript(text) {
  return text.trim()
    .replace(/[ \t\u3000]+/g, ' ')
    .replace(/(?<=[a-z]) *(['’]) *(s|re|ve|ll|d|m|t)\b/gi, '$1$2')
    .replace(/(?<=\p{Script=Han}) ?([,;:!?])(?= ?(?:\p{Script=Han}|$))/gu, (_, mark) => chinesePunctuation[mark])
    .replace(/(?<=\p{Script=Han}) ?\.(?= \p{Script=Han}|$)/gu, '。')
    .replace(/ ?([，。！？；：、]) ?/g, '$1');
}
class MeetingAudioSession {
  constructor({ root, provider, emit, transcriber = 'local', inputMode = 'meeting', authorize = async () => {}, recordingFactory, onActivity = () => {}, onTranscript = () => {}, log = () => {}, retryDelayMs = 800, crashRetryDelayMs = 10000 }) {
    if (!['microphone', 'system', 'meeting'].includes(inputMode)) throw Error('录音来源设置无效。');
    this.inputMode = inputMode; this.cloud = transcriber === 'deepseek';
    this.root = root; this.provider = provider; this.emit = emit; this.authorize = authorize; this.recordingFactory = recordingFactory; this.onActivity = onActivity; this.onTranscript = onTranscript;
    this.log = log; this.retryDelayMs = retryDelayMs; this.crashRetryDelayMs = crashRetryDelayMs;
    this.id = randomUUID(); this.context = null; this.sources = new Map(); this.seen = new Map(); this.jobs = new Map(); this.queuedBytes = 0; this.closed = false; this.failure = null; this.abort = new AbortController(); this.drained = false;
  }
  settings() {
    const status = this.provider.status?.() || {};
    this.emit({ type: 'audio_writer_settings', settings: { max_block_char_size: PARAGRAPH_TARGET,
      transcription_model: 'no_diarization', supports_transcription_drain: true, supports_speaker_revisions: false,
      transcription_model_detail: this.cloud ? 'NotionSwitch / DeepSeek ASR · cloud' : `NotionSwitch / ${status.provider || 'local'} ${status.model || ''} ${status.device || ''} · offline` } });
  }
  async handle(input) {
    if (!input || typeof input !== 'object' || typeof input.requestId !== 'string' || input.requestId.length > 100 || !/^\/api\/v1\/[a-zA-Z]+$/.test(input.type || '')) throw Error('音频请求格式无效。');
    if (this.seen.has(input.requestId)) { const value = await this.seen.get(input.requestId); this.emit(value); return; }
    if (this.seen.size > 100000) throw Error('单次录音过长，请停止并新建录音。');
    const method = input.type.split('/').pop();
    const job = this.dispatch(method, input).then(result => ({ type: 'response', requestId: input.requestId, status: 'ok', result: { method, result: result || {} } }));
    this.seen.set(input.requestId, job);
    try { this.emit(await job); } catch (e) { this.seen.delete(input.requestId); throw e; }
  }
  async dispatch(method, input) {
    if (this.closed) throw Error('录音连接已结束。');
    if (method === 'clientInfo' || method === '_placeholder') { this.settings(); return {}; }
    if (method === 'transcriptionInfo') {
      const blockId = uuid(input.rootBlockId), spaceId = uuid(input.spaceId);
      if (!blockId || !spaceId) throw Error('会议页面标识无效。');
      const changed = this.context && (this.context.blockId !== blockId || this.context.spaceId !== spaceId);
      if (changed && !this.drained) throw Error('一个活动录音连接不能切换会议页面。');
      await this.authorize({ blockId, spaceId }); if (changed) this.sources.clear();
      if (!this.context || this.drained) this.recording = this.recordingFactory?.({ blockId, spaceId });
      this.context = { blockId, spaceId }; this.drained = false; this.settings(); this.onActivity(true); return {};
    }
    if (method === 'transcriptionSettings') return { result: 'success' };
    if (method === 'audioData') {
      if (!this.context || uuid(input.blockId) !== this.context.blockId || uuid(input.spaceId) !== this.context.spaceId) throw Error('音频与当前会议不匹配。');
      if (this.drained) throw Error('录音已结束，请重新开始。');
      if (this.failure) throw this.failure;
      if (typeof input.base64Audio !== 'string' || input.base64Audio.length > Math.ceil(FRAME_LIMIT / 3) * 4 || !/^[A-Za-z\d+/]+={0,2}$/.test(input.base64Audio)) throw Error('音频帧格式无效。');
      const bytes = Buffer.from(input.base64Audio, 'base64');
      if (!bytes.length || bytes.length > FRAME_LIMIT || bytes.length % 4 || bytes.toString('base64') !== input.base64Audio) throw Error('音频帧格式无效。');
      // Float32 capture can overshoot full scale. Keep the rest of the frame
      // and clip peaks before sending samples to the recorder or transcriber.
      for (let i = 0; i < bytes.length; i += 4) {
        const sample = bytes.readFloatLE(i);
        if (!Number.isFinite(sample)) throw Error('音频采样格式无效。');
        if (sample > 1 || sample < -1) bytes.writeFloatLE(Math.sign(sample), i);
      }
      const source = input.audioSource || 'microphone'; if (!['microphone', 'system_audio'].includes(source)) throw Error('音频来源无效。');
      if ((this.inputMode === 'microphone' && source === 'system_audio') || (this.inputMode === 'system' && source === 'microphone')) return {};
      const buffered = [...this.sources.values()].reduce((sum, state) => sum + state.segmenter.bytes, 0);
      if (this.queuedBytes + buffered + bytes.length > QUEUE_LIMIT) throw Error('转写积压超过十分钟，请停止录音并等待处理完成；已接收的音频会继续转写。');
      const state = this.sources.get(source) || { segmenter: new PcmSegmenter(), offset: 0, context: '' };
      this.sources.set(source, state);
      this.recording?.write({ source, pcm: bytes });
      state.segmenter.push(bytes, pcm => this.enqueue(source, state, pcm));
      return {};
    }
    if (['drainTranscription', 'audioFinished', 'destroySession'].includes(method)) {
      // Audio saving is background work; neither disk encoding nor upload may
      // extend capture or the native transcript drain deadline.
      void this.recording?.finish()?.catch(() => {});
      for (const [source, state] of this.sources) state.segmenter.flush(pcm => this.enqueue(source, state, pcm));
      // The reviewed Notion client gives the transcript drain 12 seconds.
      // Surface cloud failures before the client can discard the final segment.
      const deadline = this.cloud && setTimeout(() => this.abort.abort(Error('DeepSeek ASR 在会议收尾时未及时返回。')), 10000);
      try { await Promise.all(this.jobs.values()); }
      finally { if (deadline) clearTimeout(deadline); }
      this.drained = true; this.onActivity(false); if (this.failure) throw this.failure;
      return {};
    }
    throw Error('尚未支持此音频操作。');
  }
  enqueue(source, state, pcm) {
    const duration = pcm.length / (16000 * 4), start = state.offset, audioSessionId = randomUUID();
    state.offset += duration;
    this.queuedBytes += pcm.length; const id = randomUUID();
    const frame = (status, text = '') => ({ type: 'transcription', audioSessionId, segmentId: id, isAudioSessionComplete: status !== 'pending', isSegmentComplete: status !== 'pending', audioSource: source, segmentSortkey: start * 1000, hasUnreliableTranscriptTiming: true, serverSentAtMs: Date.now(), transcription: { id, status, audioDuration: duration, ...(status === 'complete' ? { text, audioStartMs: start * 1000, audioEndMs: (start + duration) * 1000 } : {}) } });
    this.emit(frame('pending'));
    // Cloud requests can overlap across sources while each source stays ordered.
    const queue = this.cloud ? source : 'local';
    const job = (this.jobs.get(queue) || Promise.resolve()).then(async () => {
      if (this.closed || this.failure) return;
      // Notion's preferred dictation language can default to English even
      // when the speaker is Chinese. Native meeting input is always bilingual.
      const options = { pcm, language: 'auto', context: state.context || '', signal: this.abort.signal };
      const run = () => this.provider.transcribeDetailed
        ? this.provider.transcribeDetailed(options)
        : this.provider.transcribe(options).then(text => ({ text, context: '' }));
      let result, lastError;
      for (let attempt = 0; attempt < 2; attempt++) {
        try { result = await run(); lastError = null; break; }
        catch (error) {
          lastError = error;
          if (this.closed || this.failure) return;
          if (this.cloud && !error.retryable) break;
          this.log({ type: this.cloud ? 'deepseek-transcription-retry' : 'offline-transcription-retry', attempt: attempt + 1, device: this.provider.status?.().device, reason: describe(error) });
          if (attempt === 0) await new Promise(resolve => setTimeout(resolve, /进程已退出/.test(describe(error)) ? this.crashRetryDelayMs : this.retryDelayMs));
        }
      }
      if (lastError) throw lastError;
      if (this.closed || this.failure) return;
      const text = formatTranscript(result.text);
      state.context = typeof result.context === 'string' ? result.context.slice(-120) : '';
      if (text) this.onTranscript({ ...this.context, id, text, source, start, duration });
      this.emit(frame(text ? 'complete' : 'ignore', text));
    }).catch(error => {
      if (this.closed || this.failure) return;
      this.failure = Error(this.cloud ? `会议转写失败。${describe(error)}` : '本机语音转写失败，请停止录音后在配置中检测引擎。');
      this.log({ type: this.cloud ? 'deepseek-transcription-failed' : 'offline-transcription-failed', reason: describe(error) });
      this.abort.abort(); this.onActivity(false); this.emit({ type: 'openai_error', message: this.failure.message });
    }).finally(() => { this.queuedBytes -= pcm.length; });
    this.jobs.set(queue, job);
  }
  close() { this.closed = true; this.abort.abort(); this.recording?.abort(); this.sources.clear(); this.onActivity(false); }
}
module.exports = { MeetingAudioSession };

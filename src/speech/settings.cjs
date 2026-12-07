const fs = require('node:fs');
const path = require('node:path');
const { OperatorSessionClient } = require('./operator-session-client.cjs');
const { RecordingTest } = require('./recording-test.cjs');
const { DeepSeekAsr } = require('./deepseek-asr.cjs');
const { writeAtomicJson } = require('./atomic-json.cjs');
const models = require('./models.json');
class SpeechSettings {
  constructor({ root, provider, platform = process.platform, operatorOptions,
    deepseekAsr = new DeepSeekAsr({ root }),
    operatorSessionFactory = options => new OperatorSessionClient(options),
    legacyProviderFactory = options => new (require('../speech-provider.cjs').SpeechProvider)(options),
    isBusy = () => false, installImpl = options => require('./install.cjs').install(options), onChange = () => {}, runtimeExists = runtime => fs.existsSync(runtime.pythonExecutable) && fs.existsSync(path.join(runtime.modelDirectory, 'model.bin')) } = {}) {
    Object.assign(this, { root, isBusy, installImpl, onChange, runtimeExists, deepseekAsr });
    this.file = path.join(root, 'speech.local.json'); this.lastError = ''; this.preparing = false;
    this.transcriberFile = path.join(root, 'meeting-transcription.local.json');
    this.meetingTranscriber = 'local'; this.switchingTranscriber = false;
    try { if (JSON.parse(fs.readFileSync(this.transcriberFile, 'utf8'))?.transcriber === 'deepseek') this.meetingTranscriber = 'deepseek'; } catch {}
    let saved; try { saved = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { saved = {}; }
    this.enabled = saved.enabled === true;
    this.autoSummary = saved.autoSummary !== false;
    this.autoAttachAudio = saved.autoAttachAudio !== false;
    this.inputMode = ['microphone', 'system', 'meeting'].includes(saved.inputMode) ? saved.inputMode : 'meeting';
    const model = Object.hasOwn(models, saved.model) ? saved.model : 'medium';
    this.usingOperatorSession = provider ? provider.operatorSession === true : platform === 'win32';
    this.provider = provider || (this.usingOperatorSession ? operatorSessionFactory({ root, ...operatorOptions }) : legacyProviderFactory({ root, runtime: saved.runtime, model }));
    this.progress = null; this.capture = new RecordingTest({ provider: this.provider, isBusy });
  }
  get recording() { return this.capture.active; }
  get meetingProvider() { return this.meetingTranscriber === 'deepseek' ? this.deepseekAsr : this.provider; }
  status() { return { ...this.provider.status(), enabled: this.enabled, preparing: this.preparing,
    meetingTranscriber: this.meetingTranscriber, deepseekAsrKeyConfigured: this.deepseekAsr.keyConfigured,
    meetingRecording: (this.native?.activeRecordings || 0) > 0,
    lastError: this.lastError, progress: this.progress, recording: this.recording, modelName: models[this.provider.status().model || (this.usingOperatorSession ? 'large-v3-turbo' : 'medium')]?.name,
    engineName: this.usingOperatorSession ? '本项目内置 GPU 算子' : 'faster-whisper', modelLocked: this.usingOperatorSession,
    modelOptions: Object.entries(models).filter(([id]) => !this.usingOperatorSession || id === 'large-v3-turbo').map(([id, value]) => ({ id, name: value.name })),
    summaryUsesNetwork: true, autoSummary: this.autoSummary, autoAttachAudio: this.autoAttachAudio, audioImports: this.audioImports?.status(), inputMode: this.inputMode, nativeMeetingAdapter: !!this.native?.status().available }; }
  save({ enabled, autoSummary, autoAttachAudio, inputMode } = this) {
    const { provider, model, platform, architecture, device, computeType } = this.provider.status();
    return writeAtomicJson(this.file, { version: 2, provider, model, platform, architecture, device, computeType,
      enabled, autoSummary, autoAttachAudio, inputMode, runtime: this.provider.runtime });
  }
  async selectMeetingTranscriber(transcriber) {
    if (!['local', 'deepseek'].includes(transcriber)) throw Error('请选择有效的会议转写方式。');
    if (this.switchingTranscriber || this.savingPreferences) throw Error('请等待会议转写设置保存完成。');
    if (transcriber === this.meetingTranscriber) return this.status();
    if (this.recording || this.native?.activeRecordings) throw Error('请先停止录音，再切换会议转写方式。');
    this.switchingTranscriber = true;
    try {
      await writeAtomicJson(this.transcriberFile, { version: 1, transcriber });
      this.meetingTranscriber = transcriber;
      this.native?.resetTranscriber();
      return this.status();
    } catch { throw Error('会议转写方式保存失败，请稍后重试。'); }
    finally { this.switchingTranscriber = false; }
  }
  async prepare({ persist = true } = {}) {
    if (this.preparing || this.provider.status().busy || this.provider.leases) throw Error('离线引擎正在工作，请稍后重试。');
    this.preparing = true; this.lastError = '';
    this.installAbort = new AbortController();
    try {
      if (this.usingOperatorSession) {
        this.progress = { message: '正在检测本项目内置 NVIDIA GPU 算子与 Large-v3 Turbo 模型…' };
        await this.provider.configure({ signal: this.installAbort.signal });
        this.installAbort.signal.throwIfAborted();
        await this.provider.probe({ signal: this.installAbort.signal });
        this.installAbort.signal.throwIfAborted();
        if (persist) await this.save(); this.progress = null; return this.status();
      }
      if (this.provider.runtime && !this.runtimeExists(this.provider.runtime)) this.provider.runtime = null;
      let installed = false;
      const ready = async () => {
        try { await this.provider.configure(); }
        catch (error) {
          if (error.code !== 'SPEECH_RUNTIME_NOT_FOUND') throw error;
          installed = true;
          this.provider.runtime = await this.installImpl({ root: this.root, platform: this.provider.platform, signal: this.installAbort.signal, onProgress: value => { this.progress = value; } });
          await this.provider.configure();
        }
        await this.provider.probe();
      };
      try { await ready(); }
      catch (error) {
        if (installed || error.code === 'SPEECH_PLATFORM_UNSUPPORTED' || this.installAbort.signal.aborted) throw error;
        this.provider.close(); this.provider.runtime = null;
        await ready();
      }
      if (persist) await this.save(); this.progress = null; return this.status();
    }
    catch (error) { this.lastError = this.usingOperatorSession ? '本项目内置 GPU 算子检测失败：' + error.message : '本机离线引擎检测失败，请检查 faster-whisper、所选模型和当前系统运行环境。'; throw error; }
    finally { this.preparing = false; this.installAbort = null; }
  }
  async request(action, input = {}) {
    const fields = action === 'speech.save' ? ['enabled', 'model', 'autoSummary', 'autoAttachAudio', 'inputMode'] : action === 'speech.transcriber.select' ? ['transcriber'] : action === 'speech.record.finish' ? ['recordingId', 'audio', 'mimeType'] : action === 'speech.record.cancel' ? ['recordingId'] : [];
    if (!['speech.status', 'speech.prepare', 'speech.probe', 'speech.save', 'speech.transcriber.select', 'speech.record.start', 'speech.record.finish', 'speech.record.cancel', 'speech.release', 'speech.audio.retry'].includes(action) || !input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !fields.includes(k))) return { ok: false, error: '无法识别这项语音操作。' };
    try {
      if (action === 'speech.status') return { ok: true, result: this.status() };
      if (action === 'speech.transcriber.select') {
        const state = await this.selectMeetingTranscriber(input.transcriber);
        return { ok: true, result: { ...state, message: '已保存会议转写方式。请刷新 Notion 会议页面后开始录音。' } };
      }
      if (action === 'speech.audio.retry') {
        if (!this.audioImports) throw Error('会议录音保存尚未就绪。');
        const result = await this.audioImports.retry(); return { ok: true, result: { ...result, message: result.failed ? '部分会议录音仍未保存，请查看录音保存状态。' : '已核对并重试保存会议录音。' } };
      }
      if (action === 'speech.record.cancel') { this.capture.cancel(input.recordingId); return { ok: true, result: {} }; }
      if (action === 'speech.record.finish') return { ok: true, result: await this.capture.finish(input) };
      if (this.savingPreferences) throw Error('请等待会议转写设置保存完成。');
      if (this.isBusy() && action !== 'speech.save') throw Error('Notion 任务正在执行，请结束后再检测或测试语音。');
      if (action === 'speech.prepare' || action === 'speech.probe') {
        await this.prepare(); return { ok: true, result: { ...this.status(), message: this.usingOperatorSession ? '本项目内置 NVIDIA GPU 算子与 Large-v3 Turbo 录音会话已就绪；录音、文件转写与视频转码共用 GPU 队列。' : `已检测到 ${this.status().modelName} 中英文模型，${this.provider.status().hardwareLabel} 离线引擎就绪。` } };
      }
      if (action === 'speech.save') {
        if (!Object.keys(input).length || input.enabled !== undefined && typeof input.enabled !== 'boolean') throw Error('请选择有效的会议转写设置。');
        if (input.autoSummary !== undefined && typeof input.autoSummary !== 'boolean') throw Error('请选择是否自动生成会议摘要。');
        if (input.autoAttachAudio !== undefined && typeof input.autoAttachAudio !== 'boolean') throw Error('请选择是否将会议录音保存到当前页面。');
        const inputMode = input.inputMode ?? this.inputMode;
        if (!['microphone', 'system', 'meeting'].includes(inputMode)) throw Error('请选择有效的录音来源。');
        const currentModel = this.provider.status().model || (this.usingOperatorSession ? 'large-v3-turbo' : 'medium');
        const model = input.model ?? currentModel;
        if (this.usingOperatorSession && model !== 'large-v3-turbo') throw Error('本项目内置 GPU 算子固定使用 Whisper Large-v3 Turbo，不支持切换 Medium。');
        if (!Object.hasOwn(models, model)) throw Error('请选择有效的离线语音模型。');
        if (this.provider.leases || this.native?.activeRecordings) throw Error('请先停止录音，再更改会议转写设置。');
        if (this.switchingTranscriber) throw Error('请等待会议转写方式切换完成。');
        if (this.preparing) throw Error('本机语音正在准备，请完成后再保存。');
        const next = { enabled: input.enabled ?? this.enabled, inputMode,
          autoSummary: input.autoSummary ?? this.autoSummary, autoAttachAudio: input.autoAttachAudio ?? this.autoAttachAudio };
        const inputChanged = inputMode !== this.inputMode, modelChanged = model !== currentModel;
        if (modelChanged && this.isBusy()) throw Error('Notion 任务正在执行，请结束后再更改模型。');
        const previous = modelChanged ? { platform: this.provider.platform, runtime: this.provider.runtime } : null;
        this.savingPreferences = true;
        try {
          if (modelChanged) {
            const platform = previous.platform.withModel(model);
            await this.provider.close(); this.provider.platform = platform; this.provider.runtime = null;
            await this.prepare({ persist: false });
          }
          if (input.enabled === true && this.meetingTranscriber === 'local' && !this.provider.runtime) await this.prepare({ persist: false });
          await this.save(next);
        } catch (error) {
          if (previous) { await this.provider.close(); Object.assign(this.provider, previous); }
          throw error;
        } finally { this.savingPreferences = false; }
        Object.assign(this, next);
        await this.onChange(this.enabled); if (this.autoAttachAudio) this.audioImports?.wake();
        if (inputChanged && this.native) this.native.lifecycleReady = false;
        return { ok: true, result: { ...this.status(), message: inputChanged ? '已保存录音来源。请刷新 Notion 页面后再开始录音。' : '会议转写设置已保存。' } };
      }
      if (action === 'speech.release') {
        if (this.provider.leases) throw Error('仍有录音正在转写，请先停止录音。');
        await this.provider.close(); return { ok: true, result: { ...this.status(), message: '已结束本机语音进程并释放资源。' } };
      }
      const generation = this.capture.generation;
      if (!this.provider.runtime) await this.prepare();
      if (generation !== this.capture.generation) throw Error('本机录音测试已取消。');
      return { ok: true, result: await this.capture.start() };
    } catch (error) {
      const known = /^(?:独立|GPU|离线|Notion |本机|本项目|会议|请选择|仍有|已有|测试录音|请使用|请先|请等待|未找到|音频)/.test(error.message || '');
      return { ok: false, error: known ? error.message : action === 'speech.save' ? '会议转写设置保存失败，请检查本机配置目录后重试。' : '离线语音操作失败，请重新检测本机引擎。' };
    }
  }
  close() { this.installAbort?.abort(); this.capture.cancel(); this.provider.close(); }
}
module.exports = { SpeechSettings };

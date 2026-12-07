const http = require('node:http');
const { randomBytes, randomUUID } = require('node:crypto');
const { upgrade } = require('./websocket.cjs');
const { MeetingAudioSession } = require('../meeting-audio.cjs');
const { verifiedClient } = require('./client-state.cjs');
const allowedOrigin = origin => { try { const u = new URL(origin); return u.protocol === 'https:' && /^(?:(?:app|www)\.)?notion\.(?:com|so)$/.test(u.hostname) && !u.port; } catch { return false; } };
class NativeSpeech {
  constructor({ speech, recordings, log = () => {}, originAllowed = allowedOrigin } = {}) {
    this.recordings = recordings;
    this.speech = speech; this.log = log; this.originAllowed = originAllowed; this.tickets = new Map(); this.connections = new Set(); this.port = null; this.transportReady = false;
    this.warming = null; this.warmError = null; this.closed = false; this.lifecycleReady = false; this.drainTransportReady = false;
    this.activeRecordings = 0;
    this.server = http.createServer((_req, res) => res.writeHead(404).end());
    this.server.on('upgrade', (req, socket, head) => this.connect(req, socket, head));
    this.ready = new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(0, '127.0.0.1', () => { this.port = this.server.address().port; resolve(); }); });
    this.ready.catch(() => {});
  }
  get endpoint() { return this.port ? `http://127.0.0.1:${this.port}` : null; }
  get transcriber() { return this.speech.meetingTranscriber || 'local'; }
  get enabled() { return this.speech.enabled && (this.transcriber === 'deepseek' || !!this.speech.provider.runtime); }
  resetTranscriber() {
    this.tickets.clear(); this.warming = null; this.warmError = null;
    for (const connection of this.connections) connection.close();
  }
  checkTranscriber(transcriber) {
    if (!this.enabled || this.speech.switchingTranscriber || transcriber !== this.transcriber) throw Error('会议转写设置已变化，请刷新会议页面再开始录音。');
    if (transcriber === 'deepseek') this.speech.meetingProvider.requireKey();
  }
  async token({ userId, client } = {}) {
    await this.ready;
    const pageReady = client != null ? verifiedClient(client, this.speech.inputMode || 'meeting') : this.transportReady && this.lifecycleReady && this.drainTransportReady;
    if (!this.enabled || !pageReady) {
      this.log({ type: 'offline-audio-start-rejected', reason: !this.enabled ? 'disabled' : client != null ? 'page-client' : 'legacy-adapter' });
      throw Error('当前会议页的录音组件未就绪或录音来源已改变，请刷新会议页面后重试。');
    }
    const transcriber = this.transcriber;
    this.checkTranscriber(transcriber);
    if (this.speech.recording) throw Error('本机录音测试正在进行，请先停止测试。');
    for (const [token, ticket] of this.tickets) if (ticket.expires < Date.now()) this.tickets.delete(token);
    if (this.tickets.size >= 64) throw Error('本机录音连接过多，请停止后重新打开速记。');
    const token = randomBytes(32).toString('hex');
    const lifetimeMinutes = transcriber === 'deepseek' ? 120 : 30;
    this.tickets.set(token, { expires: Date.now() + lifetimeMinutes * 60 * 1000, userId, transcriber });
    // Let the native microphone connection start immediately. Model loading
    // runs in parallel; audio work remains serialized by SpeechProvider.
    if (transcriber === 'local') this.warm();
    return { accessToken: token };
  }
  warm() {
    if (this.warming) return;
    this.warmError = null;
    const warming = Promise.resolve().then(() => this.speech.provider.probe()).catch(error => {
      if (this.closed || this.warming !== warming) return;
      this.warmError = '本机转写引擎未能载入，请停止录音并重新检测。';
      this.log({ type: 'offline-speech-warm-failed', reason: String(error?.message || error).replace(/\s+/g, ' ').slice(0, 300) });
      for (const connection of this.connections) connection.fail();
    }).finally(() => { if (this.warming === warming) this.warming = null; });
    this.warming = warming;
  }
  connect(req, socket, head) {
    let url; try { url = new URL(req.url, this.endpoint); } catch { socket.destroy(); return; }
    const ticket = this.tickets.get(url.searchParams.get('token'));
    if (!this.enabled || this.speech.switchingTranscriber || !this.originAllowed(req.headers.origin) || !/^\/primus-v8\/?$/.test(url.pathname) || url.searchParams.get('transport') !== 'websocket' || url.searchParams.get('EIO') !== '4' || !ticket || ticket.transcriber !== this.transcriber || ticket.expires < Date.now() || this.connections.size >= 2) { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return; }
    const { transcriber } = ticket, cloud = transcriber === 'deepseek';
    const meetingProvider = cloud ? this.speech.meetingProvider : this.speech.provider;
    let peer, session, heartbeat, active = false;
    const connection = { close: () => peer?.close(), fail: () => {
      peer?.send('4' + JSON.stringify({ type: 'openai_error', message: this.warmError })); session?.close(); peer?.close();
    } };
    const send = value => peer?.send('4' + JSON.stringify(value));
    const stop = () => { clearInterval(heartbeat); session?.close(); this.connections.delete(connection); };
    peer = upgrade(req, socket, head, { onClose: stop, onMessage: text => {
      if (text === '3') return;
      if (text === '1') { peer.close(); return; }
      if (!text.startsWith('4')) { peer.close(); return; }
      let input; try { input = JSON.parse(text.slice(1)); } catch { peer.close(); return; }
      if (typeof input === 'string' && input.startsWith('primus::pong::')) return;
      session.handle(input).catch(error => {
        const reason = String(error?.message || error).replace(/\s+/g, ' ').slice(0, 300);
        this.log({ type: cloud ? 'deepseek-audio-request-failed' : 'offline-audio-request-failed', reason });
        const message = cloud ? reason : '本机离线语音处理失败，请停止并检测本机引擎。';
        send({ type: 'response', requestId: String(input?.requestId || ''), status: 'error', result: { message } });
        if (error !== session.failure) send({ type: 'openai_error', message });
      });
    } });
    if (!peer) return;
    session = new MeetingAudioSession({ provider: meetingProvider, transcriber, inputMode: this.speech.inputMode || 'meeting', emit: send, log: this.log,
      authorize: () => this.checkTranscriber(transcriber),
      recordingFactory: context => this.recordings?.begin({ ...context, userId: ticket.userId }), onActivity: value => {
      if (active === value) return;
      if (!cloud) { if (value) meetingProvider.retain(); else meetingProvider.release(); }
      active = value; this.activeRecordings += value ? 1 : -1;
    } });
    this.connections.add(connection);
    peer.send('0' + JSON.stringify({ sid: randomUUID(), upgrades: [], pingInterval: 20000, pingTimeout: 20000, maxPayload: 1024 * 1024 }));
    if (!cloud && this.warmError) { connection.fail(); return; }
    heartbeat = setInterval(() => { peer.send('2'); send('primus::ping::' + Date.now()); }, 15000); heartbeat.unref?.();
    const { provider, device, platform, architecture } = meetingProvider.status?.() || {};
    this.log({ type: cloud ? 'deepseek-audio-connected' : 'offline-audio-connected', provider, device, platform, architecture });
  }
  status() { return { available: !!this.port, enabled: this.enabled, transportReady: this.transportReady, lifecycleReady: this.lifecycleReady, drainTransportReady: this.drainTransportReady, connections: this.connections.size, warming: !!this.warming }; }
  close() { this.closed = true; for (const c of this.connections) c.close(); this.connections.clear(); this.tickets.clear(); this.server.close(); }
}
function loopbackCsp(policy, endpoint) {
  if (!policy || !endpoint) return policy;
  const u = new URL(endpoint); if (u.hostname !== '127.0.0.1' || !u.port) throw Error('Expected loopback speech endpoint');
  const parts = policy.split(';').map(x => x.trim()).filter(Boolean), index = parts.findIndex(x => /^connect-src(?:\s|$)/.test(x));
  const origin = u.origin, websocket = 'ws://' + u.host;
  if (index >= 0) parts[index] += ` ${origin} ${websocket}`;
  else parts.push((parts.find(x => /^default-src(?:\s|$)/.test(x))?.replace(/^default-src/, 'connect-src') || "connect-src 'self'") + ` ${origin} ${websocket}`);
  return parts.join('; ');
}
module.exports = { NativeSpeech, allowedOrigin, loopbackCsp };

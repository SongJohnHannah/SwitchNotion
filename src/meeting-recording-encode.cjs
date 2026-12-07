const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { CollectionBinaries } = require('./collection/binaries.cjs');
const { run, workerEnvironment } = require('./collection/process.cjs');

// A cloud transcription install may have a media encoder but no Whisper runtime.
async function encodeWithFfmpeg({ directory, root, signal }) {
  const binaries = new CollectionBinaries({ root }), ffmpeg = binaries.find('ffmpeg');
  if (!ffmpeg) throw Error('会议录音编码环境未就绪，请在语音与识别中准备媒体组件，再重试保存录音。');
  const rate = 16000, partSamples = rate * 8 * 60, limit = 4 * 1024 * 1024;
  const tracks = [];
  for (const source of ['microphone', 'system_audio']) {
    const file = path.join(directory, source + '.pcm'), stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size % 4) throw Error('会议录音缓存文件无效。');
    if (stat.size) tracks.push({ file, samples: stat.size / 4 });
  }
  const samples = Math.max(0, ...tracks.map(track => track.samples)), parts = [];
  if (!samples || samples > 1000 * partSamples) throw Error('会议录音缓存时长无效。');
  for (let start = 0; start < samples; start += partSamples) {
    const length = Math.min(partSamples, samples - start);
    const filename = `audio-${String(parts.length + 1).padStart(3, '0')}.mp3`;
    const temporary = path.join(directory, `${randomUUID()}.partial`);
    const active = tracks.filter(track => track.samples > start);
    const inputs = active.flatMap(track => ['-ss', String(start / rate), '-f', 'f32le', '-ar', String(rate), '-ac', '1', '-i', track.file]);
    const mix = active.length === 2 ? ['-filter_complex', '[0:a][1:a]amix=inputs=2:duration=longest:normalize=0:weights=0.5 0.5'] : [];
    try {
      await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', ...inputs, ...mix, '-t', String(length / rate),
        '-c:a', 'libmp3lame', '-b:a', '48k', '-f', 'mp3', '-n', temporary], { signal, env: workerEnvironment(binaries.directory) });
      const stat = fs.lstatSync(temporary);
      if (!stat.isFile() || stat.isSymbolicLink() || !stat.size || stat.size > limit) throw Error('Invalid encoded part');
      fs.renameSync(temporary, path.join(directory, filename));
      parts.push({ filename, samples: length, bytes: stat.size });
    } catch { throw Error('会议录音编码失败，原始临时音频已保留。'); }
    finally { fs.rmSync(temporary, { force: true }); }
  }
  return parts;
}

function encodeRecording({ directory, root, provider, signal, spawnImpl = spawn }) {
  const runtime = provider.runtime;
  if (!runtime?.pythonExecutable) return encodeWithFfmpeg({ directory, root, signal });
  return new Promise((resolve, reject) => {
    const child = spawnImpl(runtime.pythonExecutable, ['-B', path.join(__dirname, 'speech/encode-meeting.py'), '--directory', directory], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env: provider.platform.environment(root)
    });
    let output = '', settled = false;
    const finish = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort); error ? reject(error) : resolve(value); };
    const abort = () => { child.kill(); finish(Error('会议录音保存已暂停，临时音频保留在本机。')); };
    const timer = setTimeout(abort, 30 * 60 * 1000); signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) { abort(); return; }
    child.on('error', () => finish(Error('会议录音编码器无法启动。')));
    child.stdout.setEncoding('utf8'); child.stdout.on('data', text => { output += text; if (output.length > 100000) abort(); });
    child.on('close', code => {
      if (code !== 0) { finish(Error('会议录音编码失败，原始临时音频已保留。')); return; }
      try {
        const result = JSON.parse(output);
        if (!Array.isArray(result.parts) || !result.parts.length || result.parts.length > 1000) throw Error();
        for (const part of result.parts) {
          if (!/^audio-\d{3,4}\.mp3$/.test(part.filename) || !Number.isSafeInteger(part.samples) || part.samples < 1) throw Error();
          const file = path.join(directory, part.filename), stat = fs.lstatSync(file);
          if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4 * 1024 * 1024 || stat.size !== part.bytes) throw Error();
        }
        finish(null, result.parts);
      } catch { finish(Error('会议录音编码结果无效，临时音频已保留。')); }
    });
  });
}
module.exports = { encodeRecording };

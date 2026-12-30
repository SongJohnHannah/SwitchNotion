'use strict';
const { Worker, isMainThread, workerData } = require('node:worker_threads');
const fs = require('node:fs');

// Count missed beats, not wall-clock time. A machine sleeping for minutes
// should not look like a blocked event loop on resume.
function monitor(write) {
  let previous, missed = 0, since;
  return (beat, now) => {
    if (beat !== previous) {
      if (missed >= 3) write({ type: 'main-thread-recovered', elapsedMs: now - since });
      previous = beat;
      missed = 0;
      since = now;
    } else if (++missed === 3) {
      write({ type: 'main-thread-stalled', elapsedMs: now - since });
    }
  };
}

// The worker can still record a stall if Windows closes the app before
// the main loop recovers. No page content, URLs or request data are sent.
if (!isMainThread && workerData?.watchSwitch) {
  const check = monitor(event => {
    try {
      fs.appendFileSync(workerData.file, JSON.stringify({ time: new Date().toISOString(), pid: process.pid, ...event }) + '\n');
    } catch { /* Diagnostics are best effort. */ }
  });
  setInterval(() => check(Atomics.load(workerData.counter, 0), Date.now()), 1000);
}

function watch(file, log) {
  const counter = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(__filename, { env: {}, workerData: { watchSwitch: true, counter, file } });
  const pulse = setInterval(() => Atomics.add(counter, 0, 1), 500);
  worker.once('error', () => log({ type: 'responsiveness-monitor-failed' }));
  worker.once('exit', () => clearInterval(pulse));
  worker.unref();
  pulse.unref();
  return () => { clearInterval(pulse); void worker.terminate(); };
}

module.exports = { monitor, watch };

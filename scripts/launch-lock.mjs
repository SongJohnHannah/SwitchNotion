import fs from 'node:fs';
import path from 'node:path';
export function launchLock(root) {
  const file = path.join(root, 'launch.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx'); fs.writeFileSync(fd, JSON.stringify({ pid: process.pid }));
      let released = false;
      return () => { if (released) return; released = true; fs.closeSync(fd); try { if (JSON.parse(fs.readFileSync(file, 'utf8')).pid === process.pid) fs.unlinkSync(file); } catch {} };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let active = true;
      let stat;
      try {
        stat = fs.statSync(file);
        const { pid } = JSON.parse(fs.readFileSync(file, 'utf8')) ?? {};
        if (!Number.isSafeInteger(pid) || pid <= 0) active = false;
        else { try { process.kill(pid, 0); } catch (e) { if (e.code === 'ESRCH') active = false; } }
      } catch (e) {
        if (e.code === 'ENOENT') continue;
        // A launcher can be between the exclusive open and its PID write.
        if (!(e instanceof SyntaxError)) throw e;
        active = Date.now() - stat.mtimeMs < 5000;
      }
      if (active) throw Object.assign(Error('NotionSwitch 正在准备启动，请稍候，不必重复点击。'), { code: 'LAUNCH_IN_PROGRESS' });
      try {
        const current = fs.statSync(file);
        if (current.ino === stat.ino && current.mtimeMs === stat.mtimeMs) fs.unlinkSync(file);
      } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
  }
  throw Error('NotionSwitch 启动锁暂时不可用，请稍后重试。');
}

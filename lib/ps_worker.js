const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

/** Path of a lib/*.ps1 script, also inside the packaged app (those are unpacked from the asar). */
function libScriptPath(app, fileName) {
  const rel = path.join('lib', fileName);
  if (app && app.isPackaged) {
    return path.join(process.resourcesPath, 'app.asar.unpacked', rel);
  }
  return path.join(__dirname, fileName);
}

/**
 * One long-lived PowerShell running `<script> -Serve` that answers one stdin line with one
 * stdout line. Spawning a new PowerShell per request costs ~1.3 s (startup + compiling the C#
 * interop), so it is started once and reused. Requests are answered one at a time in order;
 * a request resolves with `parse(line)`, or null on error, timeout or a missing script.
 *
 * @param {{ fileName: string, parse: (line: string) => any, firstReplyTimeoutMs?: number, replyTimeoutMs?: number }} opts
 */
function createPsWorker({ fileName, parse, firstReplyTimeoutMs = 15000, replyTimeoutMs = 5000 }) {
  let worker = null;
  /** @type {{ line: string, resolve: (v: any) => void, timer?: NodeJS.Timeout }[]} */
  let queue = [];
  let current = null;

  function stopWorker() {
    const w = worker;
    worker = null;
    if (w) {
      try {
        w.proc.stdin.end();
        w.proc.kill();
      } catch (_) {}
    }
    if (current) {
      clearTimeout(current.timer);
      current.resolve(null);
      current = null;
    }
  }

  function startWorker(app) {
    const ps1 = libScriptPath(app, fileName);
    if (!fs.existsSync(ps1)) return null;
    let proc;
    try {
      proc = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-Serve'], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
    } catch (_) {
      return null;
    }
    const w = { proc, buf: '', answered: false };
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      w.buf += chunk;
      let nl;
      while ((nl = w.buf.indexOf('\n')) >= 0) {
        const line = w.buf.slice(0, nl).trim();
        w.buf = w.buf.slice(nl + 1);
        if (!line || worker !== w || !current) continue;
        w.answered = true;
        const req = current;
        current = null;
        clearTimeout(req.timer);
        let result = null;
        try {
          result = parse(line);
        } catch (_) {}
        req.resolve(result);
        pump(app);
      }
    });
    const onGone = () => {
      if (worker !== w) return;
      worker = null;
      if (current) {
        clearTimeout(current.timer);
        current.resolve(null);
        current = null;
      }
      pump(app);
    };
    proc.on('exit', onGone);
    proc.on('error', onGone);
    proc.stdin.on('error', () => {});
    return w;
  }

  function pump(app) {
    if (current || queue.length === 0) return;
    if (!worker) worker = startWorker(app);
    if (!worker) {
      // Script missing or PowerShell unavailable: answer everything with null.
      for (const r of queue.splice(0)) r.resolve(null);
      return;
    }
    current = queue.shift();
    const w = worker;
    current.timer = setTimeout(() => {
      // A stuck worker is replaced on the next request.
      if (worker === w) stopWorker();
      pump(app);
    }, w.answered ? replyTimeoutMs : firstReplyTimeoutMs);
    try {
      w.proc.stdin.write(`${current.line}\n`);
    } catch (_) {
      stopWorker();
      pump(app);
    }
  }

  return {
    /** @param {import('electron').App | null} app */
    request(app, line) {
      if (process.platform !== 'win32') return Promise.resolve(null);
      return new Promise((resolve) => {
        queue.push({ line, resolve });
        pump(app);
      });
    },
    /** Close the PowerShell worker (call on quit). */
    shutdown() {
      for (const r of queue.splice(0)) r.resolve(null);
      stopWorker();
    },
  };
}

module.exports = { createPsWorker, libScriptPath };

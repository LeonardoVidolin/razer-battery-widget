const { createPsWorker, libScriptPath } = require('./ps_worker');

const SCRIPT = 'windows-audio-levels.ps1';

function scriptPath(app) {
  return libScriptPath(app, SCRIPT);
}

/**
 * @returns {{ playback: { level: number, mute: boolean }, capture: { level: number, mute: boolean } } | null}
 */
function parseAudioJson(raw) {
  const data = JSON.parse(raw.trim());
  const norm = (x) => ({
    level: Math.max(0, Math.min(1, Number(x.level) || 0)),
    mute: !!x.mute,
  });
  return {
    playback: norm(data.playback || {}),
    capture: norm(data.capture || {}),
  };
}

/** Clamp 0–100, or keep -1 = “do not change this channel”. */
function optPct(n) {
  if (!Number.isFinite(n) || n < 0) return -1;
  return Math.max(0, Math.min(100, Math.round(n)));
}

/**
 * One long-lived PowerShell (`-Serve`) answers every read/set ("<playbackPct> <capturePct>").
 * Spawning a new one per poll took ~1.3 s each and, being synchronous, froze the main process
 * (window drags stuttered). Everything here is async.
 */
const worker = createPsWorker({ fileName: SCRIPT, parse: parseAudioJson });

/** @param {import('electron').App | null} app */
function readWindowsAudioLevels(app) {
  return worker.request(app, '-1 -1');
}

/** @param {import('electron').App | null} app */
function setWindowsAudioLevels(app, { playbackPct = -1, capturePct = -1 } = {}) {
  return worker.request(app, `${optPct(playbackPct)} ${optPct(capturePct)}`);
}

/** Close the PowerShell worker (call on quit). */
function shutdownAudioWorker() {
  worker.shutdown();
}

module.exports = { readWindowsAudioLevels, setWindowsAudioLevels, shutdownAudioWorker, scriptPath };

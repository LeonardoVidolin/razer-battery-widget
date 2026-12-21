const { createPsWorker } = require('./ps_worker');

/**
 * name is '' when the device did not say (the second device on a shared HyperSpeed dongle).
 * serial is the same id Synapse uses as the device handle ('' if the device did not report one).
 * @typedef {{ pid: number, serial: string, name: string, battery: number, charging: boolean }} HidDevice
 * present: product ids of the Razer receivers/devices plugged in, answering or not.
 * @typedef {{ synapseRunning: boolean, present: number[], devices: HidDevice[] }} HidReading
 */

/** @returns {HidReading} */
function parseHidJson(raw) {
  const data = JSON.parse(raw.trim());
  if (data.error) throw new Error(data.error);
  const devices = (Array.isArray(data.devices) ? data.devices : [])
    .filter((d) => Number.isFinite(d.pid))
    .map((d) => ({
      pid: d.pid,
      serial: String(d.serial || '').trim(),
      name: String(d.name || '').trim(),
      battery: Math.max(0, Math.min(100, Math.round(Number(d.battery) || 0))),
      charging: !!d.charging,
    }));
  const present = (Array.isArray(data.present) ? data.present : []).filter((p) => Number.isFinite(p));
  return { synapseRunning: !!data.synapseRunning, present, devices };
}

// A device that does not answer is retried a few times per read, so a read can take a while.
const worker = createPsWorker({
  fileName: 'razer-hid-battery.ps1',
  parse: parseHidJson,
  firstReplyTimeoutMs: 30000,
  replyTimeoutMs: 20000,
});

/**
 * Battery read straight from the devices (mice, keyboards, headsets) when Synapse is not running.
 * @param {import('electron').App | null} app
 * @returns {Promise<HidReading | null>} null when the helper failed or is unavailable
 */
function readHidBatteries(app) {
  return worker.request(app, 'read');
}

function shutdownHidWorker() {
  worker.shutdown();
}

module.exports = { readHidBatteries, shutdownHidWorker };

"use strict";

const { MAX_SERIAL_BYTES } = require("./serial-worker-client.cjs");

const MACOS_TTY_PREFIX = "/dev/tty.";
const MACOS_CU_PREFIX = "/dev/cu.";

function resolveMacOsCalloutPath(portPath, platform = process.platform) {
  if (platform !== "darwin" || typeof portPath !== "string") return null;
  if (!portPath.startsWith(MACOS_TTY_PREFIX)) return null;
  const suffix = portPath.slice(MACOS_TTY_PREFIX.length);
  if (!suffix || /[\\/\0]/.test(suffix)) return null;
  return `${MACOS_CU_PREFIX}${suffix}`;
}

function isMissingDeviceError(error) {
  return error?.code === "ENOENT" || /\bENOENT\b|No such file/i.test(error?.message ?? "");
}

/** Run Node SerialPort operations inside a disposable utility process.
 * 在可终止的独立进程中执行 Node SerialPort 操作。 */
function installSerialWorker(parentPort, SerialPort, { platform = process.platform } = {}) {
  let port = null;
  let closing = false;
  let wrote = false;
  let writes = Promise.resolve();
  const send = (message) => parentPort.postMessage(message);
  const callbackOperation = (start) => new Promise((resolve, reject) => {
    start((error) => error ? reject(error) : resolve());
  });
  const openPath = async (targetPath) => {
    const candidate = new SerialPort({
      path: targetPath, baudRate: 115200, dataBits: 8, stopBits: 1,
      parity: "none", rtscts: false, xon: false, xoff: false, xany: false,
      autoOpen: false, highWaterMark: MAX_SERIAL_BYTES,
    });
    await callbackOperation((callback) => candidate.open(callback));
    return candidate;
  };
  const failure = (command, error) => {
    if (command === "open" && error?.message === "Open (SetCommState): Unknown error code 31") {
      return "serial_device_not_functioning";
    }
    return `serial_${command}_failed`;
  };
  const run = async (message) => {
    const { requestId, command } = message;
    try {
      let value;
      if (command === "list") {
        value = (await SerialPort.list()).slice(0, 128).filter((item) =>
          typeof item.path === "string" && item.path.length > 0 && item.path.length <= 512 && !item.path.includes("\0"))
          .map((item) => ({
            path: item.path,
            manufacturer: item.manufacturer,
            serialNumber: item.serialNumber,
            friendlyName: item.friendlyName,
          }));
      } else if (command === "open") {
        if (port || typeof message.path !== "string" || !message.path.length
          || message.path.length > 512 || message.path.includes("\0")) throw new Error("invalid_open");
        const calloutPath = resolveMacOsCalloutPath(message.path, platform);
        let opened;
        if (calloutPath) {
          try {
            opened = await openPath(calloutPath);
          } catch (error) {
            if (!isMissingDeviceError(error)) throw error;
            opened = await openPath(message.path);
          }
        } else {
          opened = await openPath(message.path);
        }
        port = opened;
        port.on("data", (bytes) => {
          for (let offset = 0; offset < bytes.length; offset += MAX_SERIAL_BYTES) {
            send({ type: "data", data: new Uint8Array(bytes.subarray(offset, offset + MAX_SERIAL_BYTES)) });
          }
        });
        const ended = () => {
          if (closing) return;
          closing = true;
          send({ type: "closed" });
        };
        port.on("error", () => send({ type: "error", error: "serial_stream_failed" }));
        port.on("end", ended);
        port.on("close", ended);
      } else if (command === "write") {
        if (!port?.isOpen || !(message.bytes instanceof Uint8Array) || !message.bytes.byteLength
          || message.bytes.byteLength > MAX_SERIAL_BYTES) throw new Error("invalid_write");
        await callbackOperation((callback) => port.write(Buffer.from(message.bytes), callback));
        wrote = true;
      } else if (command === "close") {
        closing = true;
        // Write callbacks preserve order. Device replies verify delivery. A native
        // drain can block on a stalled USB driver, so use it only at orderly close.
        if (wrote && port?.isOpen) await callbackOperation((callback) => port.drain(callback));
        if (port?.isOpen) await callbackOperation((callback) => port.close(callback));
      } else throw new Error("invalid_command");
      send({ requestId, ok: true, value });
    } catch (error) {
      send({ requestId, ok: false, error: failure(command, error) });
    }
  };
  parentPort.on("message", ({ data }) => {
    if (!data || !Number.isSafeInteger(data.requestId) || typeof data.command !== "string") return;
    // Serial writes and close share one queue; reading continues through stream events.
    if (data.command === "write" || data.command === "close") writes = writes.then(() => run(data));
    else void run(data);
  });
}

if (process.parentPort) {
  try {
    const { SerialPort } = require("serialport");
    installSerialWorker(process.parentPort, SerialPort);
    process.parentPort.postMessage({ type: "ready", node: process.version, napi: process.versions.napi,
      platform: process.platform, arch: process.arch });
  } catch {
    process.parentPort.postMessage({ type: "error", error: "serial_worker_failed" });
  }
}

module.exports = { installSerialWorker, resolveMacOsCalloutPath };

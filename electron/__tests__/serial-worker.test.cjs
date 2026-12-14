const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { installSerialWorker, resolveMacOsCalloutPath } = require("../serial-worker.cjs");
const { MAX_SERIAL_BYTES } = require("../serial-worker-client.cjs");
const flush = async () => { for (let index = 0; index < 30; index++) await Promise.resolve(); };

describe("isolated SerialPort worker", () => {
  it("opens the selected path, chunks reads and drains once after all writes on close", async () => {
    const messages = [];
    const parent = new EventEmitter();
    parent.postMessage = (message) => messages.push(message);
    const operations = [];
    let instance;
    class Port extends EventEmitter {
      static async list() { return [{ path: "COM25", manufacturer: "Espressif" }]; }
      constructor(options) { super(); this.options = options; this.isOpen = false; instance = this; }
      open(callback) { operations.push("open"); this.isOpen = true; callback(); }
      write(bytes, callback) { operations.push(`write:${bytes[0]}`); callback(); }
      drain(callback) { operations.push("drain"); callback(); }
      close(callback) { operations.push("close"); this.isOpen = false; this.emit("close"); callback(); }
    }
    installSerialWorker(parent, Port);
    parent.emit("message", { data: { requestId: 1, command: "list" } });
    await flush();
    assert.equal(messages[0].value[0].path, "COM25");
    parent.emit("message", { data: { requestId: 2, command: "open", path: "COM25" } });
    await flush();
    assert.deepEqual(instance.options, { path: "COM25", baudRate: 115200, dataBits: 8, stopBits: 1,
      parity: "none", rtscts: false, xon: false, xoff: false, xany: false, autoOpen: false, highWaterMark: MAX_SERIAL_BYTES });
    instance.emit("data", Buffer.alloc(MAX_SERIAL_BYTES + 1, 1));
    assert.deepEqual(messages.filter((message) => message.type === "data").map((message) => message.data.length), [MAX_SERIAL_BYTES, 1]);
    parent.emit("message", { data: { requestId: 3, command: "write", bytes: new Uint8Array([1]) } });
    parent.emit("message", { data: { requestId: 4, command: "write", bytes: new Uint8Array([2]) } });
    parent.emit("message", { data: { requestId: 5, command: "close" } });
    await flush();
    assert.deepEqual(operations, ["open", "write:1", "write:2", "drain", "close"]);
    assert.equal(messages.some((message) => message.type === "closed"), false);
    assert.equal(messages.find((message) => message.requestId === 5).ok, true);
  });

  it("propagates read EOF without waiting for a heartbeat or reporting the close twice", async () => {
    const messages = [];
    const parent = new EventEmitter();
    parent.postMessage = (message) => messages.push(message);
    let port;
    class Port extends EventEmitter {
      open(callback) { port = this; callback(); }
    }
    installSerialWorker(parent, Port);
    parent.emit("message", { data: { requestId: 1, command: "open", path: "COM25" } });
    await flush();
    port.emit("end");
    assert.equal(messages.at(-1).type, "closed");
    port.emit("close");
    assert.equal(messages.filter(m => m.type === "closed").length, 1);
  });

  it("keeps native open failures bounded to an error code without paths or stacks", async () => {
    const messages = [];
    const parent = new EventEmitter();
    parent.postMessage = (message) => messages.push(message);
    class Port extends EventEmitter {
      open(callback) { callback(new Error("private device path and stack")); }
    }
    installSerialWorker(parent, Port);
    parent.emit("message", { data: { requestId: 1, command: "open", path: "COM25" } });
    await flush();
    assert.deepEqual(messages, [{ requestId: 1, ok: false, error: "serial_open_failed" }]);
  });

  it("identifies Windows device initialization error 31 without exposing native error text", async () => {
    const messages = [];
    const parent = new EventEmitter();
    parent.postMessage = (message) => messages.push(message);
    class Port extends EventEmitter {
      open(callback) { callback(new Error("Open (SetCommState): Unknown error code 31")); }
    }
    installSerialWorker(parent, Port);
    parent.emit("message", { data: { requestId: 1, command: "open", path: "COM25" } });
    await flush();
    assert.deepEqual(messages, [{ requestId: 1, ok: false, error: "serial_device_not_functioning" }]);
  });

  it("maps macOS /dev/tty.* paths to /dev/cu.* on open while preserving path validation", async () => {
    assert.equal(resolveMacOsCalloutPath("/dev/tty.usbmodem1101", "darwin"), "/dev/cu.usbmodem1101");
    assert.equal(resolveMacOsCalloutPath("/dev/cu.usbmodem1101", "darwin"), null);
    assert.equal(resolveMacOsCalloutPath("/dev/tty.usbmodem1101", "linux"), null);
    assert.equal(resolveMacOsCalloutPath("/dev/tty.", "darwin"), null);
    assert.equal(resolveMacOsCalloutPath("/dev/tty.foo/bar", "darwin"), null);

    const messages = [];
    const parent = new EventEmitter();
    parent.postMessage = (message) => messages.push(message);
    const openedPaths = [];
    class Port extends EventEmitter {
      constructor(options) { super(); this.options = options; this.isOpen = false; }
      open(callback) { openedPaths.push(this.options.path); this.isOpen = true; callback(); }
    }
    installSerialWorker(parent, Port, { platform: "darwin" });
    parent.emit("message", { data: { requestId: 1, command: "open", path: "/dev/tty.usbmodem1101" } });
    await flush();
    assert.deepEqual(openedPaths, ["/dev/cu.usbmodem1101"]);
    assert.deepEqual(messages, [{ requestId: 1, ok: true, value: undefined }]);
  });

  it("falls back to /dev/tty.* on macOS only when /dev/cu.* is missing (ENOENT)", async () => {
    const messages = [];
    const parent = new EventEmitter();
    parent.postMessage = (message) => messages.push(message);
    const attempted = [];
    class Port extends EventEmitter {
      constructor(options) { super(); this.options = options; this.isOpen = false; }
      open(callback) {
        attempted.push(this.options.path);
        if (this.options.path === "/dev/cu.usbmodem1101") {
          const error = new Error("ENOENT: no such file or directory");
          error.code = "ENOENT";
          callback(error);
          return;
        }
        this.isOpen = true;
        callback();
      }
    }
    installSerialWorker(parent, Port, { platform: "darwin" });
    parent.emit("message", { data: { requestId: 1, command: "open", path: "/dev/tty.usbmodem1101" } });
    await flush();
    assert.deepEqual(attempted, ["/dev/cu.usbmodem1101", "/dev/tty.usbmodem1101"]);
    assert.deepEqual(messages, [{ requestId: 1, ok: true, value: undefined }]);
  });

  it("does not fall back on non-ENOENT macOS open errors and rejects invalid paths", async () => {
    const messages = [];
    const parent = new EventEmitter();
    parent.postMessage = (message) => messages.push(message);
    const attempted = [];
    class Port extends EventEmitter {
      constructor(options) { super(); this.options = options; }
      open(callback) {
        attempted.push(this.options.path);
        const error = new Error("EACCES: permission denied");
        error.code = "EACCES";
        callback(error);
      }
    }
    installSerialWorker(parent, Port, { platform: "darwin" });
    parent.emit("message", { data: { requestId: 1, command: "open", path: "/dev/tty.usbmodem1101" } });
    await flush();
    parent.emit("message", { data: { requestId: 2, command: "open", path: "/dev/tty.bad\0path" } });
    await flush();
    assert.deepEqual(attempted, ["/dev/cu.usbmodem1101"]);
    assert.deepEqual(messages, [
      { requestId: 1, ok: false, error: "serial_open_failed" },
      { requestId: 2, ok: false, error: "serial_open_failed" },
    ]);
  });
});

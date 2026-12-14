import { crc32 } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { createLuminaBoxSerialStore } from "../stores/luminaBoxSerialStore";

// Keep the loss trace per trial independent of how many retries an implementation needs.
// The full run is opt-in. Run the identical file against the original and modified stores.
const trials = Number(process.env.BOX_LINK_TRIALS ?? 64);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function reply(hello: { capture_id: string; link_id?: string }): Uint8Array {
  const body = JSON.stringify({ protocol: "lumina-box", version: 3, type: "pong",
    capture_id: hello.capture_id, boot_id: "device-boot", pending_count: 0, dropped_count: 0,
    link_id: hello.link_id });
  if (!hello.link_id) return encoder.encode(body + "\n");
  const prefix = body.slice(0, -1);
  return encoder.encode(prefix + ',"crc32":"' + crc32(prefix).toString(16).padStart(8, "0") + '"}\n');
}

afterEach(() => { vi.useRealTimers(); localStorage.clear(); });

it("establishes a fresh authorized connection under independent 10% hello and pong loss", async () => {
  vi.useFakeTimers();
  let seed = 0xdec1226;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  let failures = 0;
  let hellos = 0;
  for (let trial = 0; trial < trials; trial++) {
    const drops = Array.from({ length: 8 }, () => [random(), random()]);
    let attempt = 0;
    let device!: ReadableStreamDefaultController<Uint8Array>;
    const port = {
      open: async () => {}, close: async () => {},
      readable: new ReadableStream<Uint8Array>({ start(controller) { device = controller; } }),
      writable: new WritableStream<Uint8Array>({ write(chunk) {
        const command = JSON.parse(decoder.decode(chunk));
        if (command.type !== "hello") return;
        hellos++;
        const [up, down] = drops[attempt++];
        if (up >= .1 && down >= .1) device.enqueue(reply(command));
      } }),
    };
    localStorage.clear();
    const store = createLuminaBoxSerialStore(() => ({ requestPort: async () => port }));
    store.getState().connect(() => "applied");
    for (let i = 0; i < 16; ++i) await Promise.resolve();
    if (store.getState().status !== "connected") await vi.advanceTimersByTimeAsync(3000);
    if (store.getState().status !== "connected") failures++;
    await store.getState().disconnect();
  }
  if (process.env.BOX_LINK_TRIALS) console.info({ trials, failures, hellos });
  expect(hellos / trials).toBeLessThan(1.5);
  expect(failures / trials).toBeLessThan(.001);
}, 120_000);

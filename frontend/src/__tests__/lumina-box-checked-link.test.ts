import { crc32 } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LuminaBoxLineDecoder, parseLuminaBoxFrame } from "../api/luminaBoxSerial";
import { createLuminaBoxSerialStore } from "../stores/luminaBoxSerialStore";
import fixture from "./fixtures/lumina-box-checked-v3.jsonl?raw";
import original from "./fixtures/lumina-box-seven-thickness-v3.jsonl?raw";

const bytes = new TextEncoder();
const lines = fixture.trim().split("\n");
const flush = async () => { for (let i = 0; i < 24; ++i) await Promise.resolve(); };
let store: ReturnType<typeof createLuminaBoxSerialStore>;

function peer() {
  const commands: Record<string, string>[] = [];
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const port = {
    open: vi.fn(async () => {}), close: vi.fn(async () => {}),
    readable: new ReadableStream<Uint8Array>({ start(c) { controller = c; } }),
    writable: new WritableStream<Uint8Array>({ write(chunk) {
      const line = new TextDecoder().decode(chunk).trim();
      const command = JSON.parse(line);
      const prefix = line.slice(0, line.lastIndexOf(',"crc32":'));
      expect(command.crc32).toBe(crc32(prefix).toString(16).padStart(8, "0"));
      commands.push(command);
    } }),
  };
  store = createLuminaBoxSerialStore(() => ({ requestPort: async () => port }));
  const send = (line: string) => controller.enqueue(bytes.encode(line + "\r\n"));
  const signed = (index: number, patch = {}, link = commands[0].link_id) => {
    const frame = { ...JSON.parse(lines[index]), capture_id: store.getState().captureId, link_id: link, ...patch };
    delete frame.crc32;
    const prefix = JSON.stringify(frame).slice(0, -1);
    return `${prefix},"crc32":"${crc32(prefix).toString(16).padStart(8, "0")}"}`;
  };
  return { port, commands, signed, send };
}

afterEach(async () => {
  await store?.getState().disconnect();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("checked Lumina Box v3 link", () => {
  it("verifies the C++ output before parsing numbers and keeps all 21 original payloads", () => {
    const data = bytes.encode(fixture);
    const decoder = new LuminaBoxLineDecoder();
    const frames = Array.from(data).flatMap(value => decoder.push(Uint8Array.of(value)));
    const plain = original.trim().split("\n").map(parseLuminaBoxFrame);
    expect(frames).toHaveLength(22);
    frames.forEach((frame, i) => expect(frame).toEqual({ ...plain[i], linkId: "fixture-link" }));
    expect(parseLuminaBoxFrame(lines[1].replace("103.250000", "103.25")).kind).toBe("invalid");
    expect(parseLuminaBoxFrame(lines[1].replace("103.250000", "108.250000")).kind).toBe("invalid");
    expect(parseLuminaBoxFrame(lines[1].replace(/,"crc32":"\w+"/, "")).kind).toBe("invalid");
    expect(parseLuminaBoxFrame(lines[1].replace(/,"link_id":"fixture-link"/, "")).kind).toBe("invalid");
  });

  it("ignores stale handshakes and corrupt, unprotected or retired deliveries without ACK", async () => {
    const d = peer();
    const receive = vi.fn().mockReturnValue("applied");
    store.getState().connect(receive); await flush();
    d.send(d.signed(0, {}, "stale")); await flush();
    expect(store.getState().status).toBe("handshaking");
    d.send(d.signed(0)); await flush();
    d.send(d.signed(1, {}, "stale"));
    d.send(d.signed(1).replace("103.25", "106.25"));
    d.send(original.split("\n")[1].replace("fixture-capture", store.getState().captureId));
    await flush();
    expect(receive).not.toHaveBeenCalled();
    expect(d.commands.map(c => c.type)).toEqual(["hello"]);
    d.send(d.signed(1)); await flush();
    expect(receive).toHaveBeenCalledOnce();
    expect(d.commands.at(-1)).toMatchObject({ type: "ack", measurement_id: "seven-reliable-1" });
    store.getState().resetCapture(); await flush();
    const next = d.commands.at(-1)!;
    expect(next).toMatchObject({ type: "hello", device_id: "fixture" });
    expect(next.link_id).not.toBe(d.commands[0].link_id);
    d.send(d.signed(0, { type: "wrong_device" }, next.link_id)); await flush();
    expect(store.getState().issue).toBe("wrong_device");
    expect(d.port.close).toHaveBeenCalledOnce();
  });

  it("keeps idle traffic and receipt writes low, and re-arms a reboot without reopening", async () => {
    vi.useFakeTimers();
    const d = peer();
    store.getState().connect(() => "applied"); await flush();
    d.send(d.signed(0)); await flush();
    const storage = vi.spyOn(localStorage, "setItem");
    for (let i = 0; i < 1800; ++i) {
      await vi.advanceTimersByTimeAsync(2000);
      d.send(d.signed(0, { tx_failures: 1 })); await flush();
    }
    expect(d.commands.filter(c => c.type === "ping")).toHaveLength(1800);
    expect(storage).not.toHaveBeenCalled();
    expect(store.getState().trace.filter(t => t.event === "device_delivery_status")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(4000);
    expect(d.commands.at(-1)).toMatchObject({ type: "hello", device_id: "fixture" });
    d.send(d.signed(0, { boot_id: "fixture-reboot" })); await flush();
    expect(d.port.open).toHaveBeenCalledOnce();
    expect(d.port.close).not.toHaveBeenCalled();
    expect(store.getState().status).toBe("connected");
  });

  it("performs a fresh handshake on the same handle after a suspended renderer resumes", async () => {
    vi.useFakeTimers();
    const d = peer();
    store.getState().connect(() => "applied"); await flush();
    d.send(d.signed(0)); await flush();
    const now = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => now() + 60_000);
    await vi.advanceTimersByTimeAsync(2000);
    expect(store.getState().status).toBe("handshaking");
    const next = d.commands.at(-1)!;
    expect(next.type).toBe("hello");
    expect(next.link_id).not.toBe(d.commands[0].link_id);
    d.send(d.signed(0)); await flush();
    expect(store.getState().status).toBe("handshaking");
    d.send(d.signed(0, {}, next.link_id)); await flush();
    expect(store.getState().status).toBe("connected");
    expect(d.port.close).not.toHaveBeenCalled();
  });

  it("reports a reboot with pending data and clears that warning on a new capture", async () => {
    const d = peer();
    store.getState().connect(() => "applied"); await flush();
    d.send(d.signed(0, { pending_count: 2 })); await flush();
    d.send(d.signed(0, { boot_id: "fixture-other-boot" })); await flush();
    expect(store.getState()).toMatchObject({ status: "connected", issue: "device_restarted", pendingCount: 0 });
    d.send(d.signed(1)); await flush();
    expect(store.getState()).toMatchObject({ receivedCount: 1, issue: "device_restarted" });
    store.getState().resetCapture();
    expect(store.getState().issue).toBeNull();
  });

  it("requires a durable receipt, then re-ACKs after recovery without applying twice", async () => {
    const d = peer();
    const receive = vi.fn().mockReturnValue("applied");
    store.getState().connect(receive); await flush(); d.send(d.signed(0)); await flush();
    vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => { throw new Error("full"); });
    d.send(d.signed(1)); await flush();
    expect(store.getState().issue).toBe("storage_unavailable");
    expect(d.commands.map(c => c.type)).toEqual(["hello", "reject"]);
    store.getState().replay(); await flush(); d.send(d.signed(1)); await flush();
    expect(d.commands.map(c => c.type)).toEqual(["hello", "reject", "replay", "ack"]);
    expect(receive).toHaveBeenCalledOnce();
    expect(store.getState().issue).toBeNull();
  });
});

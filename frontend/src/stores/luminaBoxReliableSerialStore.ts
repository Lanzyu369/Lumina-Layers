import { create } from "zustand";
import {
  encodeLuminaBoxCommand, getLuminaBoxSerialApi, LuminaBoxLineDecoder,
  type LuminaBoxCaptureResult, type LuminaBoxCommand, type LuminaBoxFrame, type LuminaBoxMeasurement,
  type LuminaBoxSerialApi, type LuminaBoxSerialPort,
} from "../api/luminaBoxSerial";
import { LuminaBoxSerialTimeout, serialDeadline } from "../api/luminaBoxSerialDeadline";

export type LuminaBoxSerialIssue = Exclude<LuminaBoxCaptureResult, "applied">
  | "unsupported" | "connection_failed" | "connection_lost" | "invalid_measurement" | "material_changed"
  | "operation_timeout" | "delivery_overflow" | "device_restarted" | "wrong_device" | "device_not_functioning" | "no_response";
type Receiver = (measurement: LuminaBoxMeasurement) => LuminaBoxCaptureResult | Promise<LuminaBoxCaptureResult>;
export interface LuminaBoxSerialStoreOptions {
  storageNamespace?: string;
}
type Mode = "unknown" | "handshaking" | "reliable";
type Status = "disconnected" | "connecting" | "handshaking" | "connected" | "recovering" | "disconnecting";
type Trace = { at: number; event: string; measurementId?: string; detail?: string };
interface SerialState {
  status: Status; mode: Mode; issue: LuminaBoxSerialIssue | null;
  captureId: string; pendingCount: number; receivedBytes: number;
  receivedCount: number; lastMeasurement: LuminaBoxMeasurement | null;
  lastHeartbeatAt: number | null; lastError: string | null; trace: Trace[];
  connect: (receive: Receiver) => void;
  disconnect: (issue?: LuminaBoxSerialIssue) => Promise<void>;
  resetCapture: () => void;
  replay: () => void;
}
export type LuminaBoxSerialDiagnosticSnapshot = Pick<SerialState,
  "status" | "mode" | "captureId" | "receivedBytes" | "receivedCount" | "pendingCount"
  | "lastHeartbeatAt" | "issue" | "lastError" | "trace">;
interface Connection {
  cancelled: boolean;
  reader: ReadableStreamDefaultReader<Uint8Array> | null;
  writer: WritableStreamDefaultWriter<Uint8Array> | null;
  task: Promise<void> | null;
  writes: Promise<void>;
  timer: ReturnType<typeof setTimeout> | null;
  linkId: string;
  queued: Set<string>;
  openedAt: number;
  heartbeatAt: number;
  lastCheckAt: number;
  mode: Mode;
  fault: LuminaBoxSerialIssue | null;
  faultMessage: string | null;
  wasReliable: boolean;
  applyingIds: Set<string>;
  receiverFaults: number;
  txFailures: number;
}
const SCOPE_KEY = "lumina-box-capture-scope-v1";
const RECEIPT_KEY = "lumina-box-applied-receipts-v1";
const OPERATION_MS = 2500;
const HEARTBEAT_MS = 6000;
const HELLO_AT_MS = [0, 150, 400, 800, 1500, 2400];
const HANDSHAKE_MS = 3000;
const developmentStores = new Set<{ getState: () => Pick<SerialState, "disconnect"> }>();
const newScope = () => crypto.randomUUID();
const makeConnection = (previous?: Connection): Connection => ({
  cancelled: false, reader: null, writer: null, task: null, writes: Promise.resolve(),
  timer: null, openedAt: 0, heartbeatAt: 0, lastCheckAt: 0, mode: "unknown", fault: null, faultMessage: null,
  linkId: "", queued: new Set(), wasReliable: !!previous, receiverFaults: 0, txFailures: 0,
  applyingIds: previous?.applyingIds ?? new Set(),
});
const initialScope = (scopeKey: string) => {
  try {
    const scope = localStorage.getItem(scopeKey);
    if (scope && /^[A-Za-z0-9_-]{1,64}$/.test(scope)) return scope;
  } catch { /* In-memory capture remains usable when storage is unavailable. */ }
  return newScope();
};

/** Own one authorized port, scoped delivery acknowledgements and link health.
 * 管理一个已授权串口、按采集批次确认数据及连接健康状态。
 * Async receivers acknowledge only committed captures without blocking link health.
 * 异步接收方仅在采集数据保存成功后确认，不阻塞连接心跳。
 */
export function createLuminaBoxSerialStore(
  getApi: () => LuminaBoxSerialApi | null = getLuminaBoxSerialApi,
  options: LuminaBoxSerialStoreOptions = {},
) {
  const scopeKey = options.storageNamespace ? `${options.storageNamespace}-capture-scope-v1` : SCOPE_KEY;
  const receiptKey = options.storageNamespace ? `${options.storageNamespace}-applied-receipts-v1` : RECEIPT_KEY;
  let connection: Connection | null = null;
  let captureId = initialScope(scopeKey);
  let expectedDevice: string | null = null;
  let lastBoot: string | null = null;
  let checkedLink = false;
  let receiptsSaved = false;
  const appliedIds = new Set<string>();
  let recoveryAttempts = 0;
  try {
    const receipt = JSON.parse(localStorage.getItem(receiptKey) ?? "null") as unknown;
    if (receipt && typeof receipt === "object") {
      const record = receipt as { captureId?: unknown; ids?: unknown; device?: unknown; checked?: unknown };
      if (record.captureId === captureId && Array.isArray(record.ids) && record.ids.length <= 512
        && record.ids.every(id => typeof id === "string" && id.length > 0 && id.length <= 128)) {
        record.ids.forEach(id => appliedIds.add(id as string));
        if (typeof record.device === "string" && /^[A-Za-z0-9_]{1,32}$/.test(record.device)) expectedDevice = record.device;
        checkedLink = !!expectedDevice && record.checked === true;
        receiptsSaved = true;
      }
    }
  } catch { /* A damaged receipt cache must not prevent capture. */ }

  const store = create<SerialState>((set, get) => {
    const trace = (event: string, measurementId?: string, detail?: string) => {
      set((state) => ({ trace: [...state.trace.slice(-39), { at: Date.now(), event, measurementId, detail }] }));
    };
    const persistReceipts = () => {
      try {
        if (localStorage.getItem(scopeKey) !== captureId) localStorage.setItem(scopeKey, captureId);
        localStorage.setItem(receiptKey, JSON.stringify({ captureId, ids: [...appliedIds], device: expectedDevice, checked: checkedLink }));
        receiptsSaved = true;
        return true;
      } catch { receiptsSaved = false; trace("receipt_storage_failed"); return false; }
    };
    const rotate = () => {
      captureId = newScope();
      appliedIds.clear();
      lastBoot = null;
      if (!expectedDevice) checkedLink = false;
      if (connection) connection.applyingIds = new Set();
      set({ captureId, pendingCount: 0, receivedCount: 0, lastMeasurement: null, issue: null });
      persistReceipts();
      trace("capture_changed", undefined, captureId);
    };

    const fail = (active: Connection, issue: LuminaBoxSerialIssue, error?: unknown) => {
      if (active.cancelled || active.fault || connection !== active) return;
      active.fault = issue;
      active.faultMessage = error instanceof Error ? error.message : issue;
      if (active.timer) clearTimeout(active.timer);
      set({ status: "recovering", issue, lastError: active.faultMessage });
      trace("transport_failed", undefined, active.faultMessage);
      void active.reader?.cancel().catch(() => undefined);
    };
    const command = (active: Connection, type: LuminaBoxCommand, measurementId?: string) => {
      const scope = captureId;
      const linkId = active.linkId;
      const key = `${linkId}:${type}:${measurementId ?? ""}`;
      if (active.queued.has(key)) return;
      // A stalled writer must not accumulate one write per retransmission.
      if (active.queued.size >= 8) { fail(active, "connection_lost", new Error("serial_queue_full")); return; }
      active.queued.add(key);
      active.writes = active.writes.then(async () => {
        if (active.cancelled || active.fault || !active.writer || linkId !== active.linkId) return;
        const bytes = encodeLuminaBoxCommand(type, scope, linkId, expectedDevice, measurementId);
        await serialDeadline(active.writer.write(bytes), OPERATION_MS);
        if (type !== "ping") trace(`${type}_sent`, measurementId);
      }).catch((error: unknown) => {
        if (!active.cancelled && connection === active) {
          trace("command_failed", measurementId, JSON.stringify({ command: type,
            error: error instanceof Error ? error.message : String(error) }));
        }
        fail(active, error instanceof LuminaBoxSerialTimeout ? "operation_timeout" : "connection_lost", error);
      }).finally(() => { active.queued.delete(key); });
    };
    const checkHealth = (active: Connection) => {
      if (active.cancelled || active.fault) return;
      const now = performance.now();
      const silence = now - active.heartbeatAt;
      // The renderer itself missed a full lease (sleep or timer suspension). Give
      // this handle one fresh handshake before treating the device as unresponsive.
      if (silence >= HEARTBEAT_MS && now - active.lastCheckAt >= HEARTBEAT_MS) {
        trace("resume_handshake");
        handshake(active);
        return;
      }
      active.lastCheckAt = now;
      if (silence >= HEARTBEAT_MS) { fail(active, "connection_lost", new Error("heartbeat_timeout")); return; }
      // A rebooted Box has forgotten the lease. Re-arm in place before tearing down a healthy OS handle.
      command(active, silence >= 3000 && silence < 5000 ? "hello" : "ping");
      const next = checkedLink && silence < 3000 ? 2000 : 1000;
      active.timer = setTimeout(() => checkHealth(active), Math.min(next, HEARTBEAT_MS - silence));
    };
    const handshake = (active: Connection) => {
      if (active.timer) clearTimeout(active.timer);
      active.mode = "handshaking";
      active.linkId = newScope().replaceAll("-", "");
      active.openedAt = performance.now();
      active.heartbeatAt = 0;
      set({ status: "handshaking", mode: "handshaking", lastHeartbeatAt: null });
      const probe = () => {
        if (active.mode !== "handshaking" || active.cancelled || active.fault) return;
        const elapsed = performance.now() - active.openedAt;
        if (elapsed >= HANDSHAKE_MS) {
          fail(active, active.wasReliable ? "connection_lost" : "no_response", new Error("handshake_timeout"));
          return;
        }
        command(active, "hello");
        // A suspended renderer skips overdue probes instead of flushing a burst on wake.
        const next = HELLO_AT_MS.find((at) => at > elapsed + 1) ?? HANDSHAKE_MS;
        active.timer = setTimeout(probe, Math.ceil(next - elapsed));
      };
      probe();
    };

    const accept = (active: Connection, frame: LuminaBoxFrame, receive: Receiver) => {
      if (frame.kind === "invalid") {
        // The first bytes after a reopen may be a tail from the old stream.
        if (active.mode === "reliable") set({ issue: "invalid_measurement" });
        trace("frame_invalid");
        return;
      }
      if (frame.kind === "ignored") return;
      if (frame.kind === "measurement") { trace("unacknowledged_frame_ignored"); return; }
      if (frame.captureId !== captureId) { trace("scope_ignored"); return; }
      if (frame.linkId ? frame.linkId !== active.linkId : checkedLink) { trace("stale_link_ignored"); return; }
      if (frame.kind === "wrong_device") { fail(active, "wrong_device"); return; }
      if (frame.kind === "pong") {
        const peer = frame.bootId.split("-")[0];
        if (expectedDevice && expectedDevice !== peer) { fail(active, "wrong_device"); return; }
        const checkPending = lastBoot !== null && lastBoot !== frame.bootId && get().pendingCount > 0;
        if (checkPending) trace("pending_at_reboot", undefined, String(get().pendingCount));
        lastBoot = frame.bootId;
        if (expectedDevice !== peer || checkedLink !== !!frame.linkId) {
          expectedDevice = peer;
          checkedLink = !!frame.linkId;
          persistReceipts();
        }
        if (active.mode === "handshaking") {
          if (active.timer) clearTimeout(active.timer);
          active.lastCheckAt = performance.now();
          active.timer = setTimeout(() => checkHealth(active), checkedLink ? 2000 : 1000);
          trace("handshake_received", undefined, JSON.stringify({ bootId: frame.bootId, checkedLink, rxStats: frame.rxStats }));
        }
        const receiverFaults = Object.entries(frame.rxStats ?? {}).reduce((count, [field, value]) =>
          field === "rx_bytes" ? count : count + value, 0);
        if (frame.pendingCount !== get().pendingCount || (frame.txFailures ?? 0) !== active.txFailures
          || receiverFaults !== active.receiverFaults) {
          trace("device_delivery_status", frame.lastMeasurementId,
            JSON.stringify({ pending: frame.pendingCount, ack: frame.lastAckId, txFailures: frame.txFailures,
              dropped: frame.droppedCount, rxStats: frame.rxStats }));
        }
        active.receiverFaults = receiverFaults;
        active.txFailures = frame.txFailures ?? 0;
        active.mode = "reliable";
        active.wasReliable = true;
        active.heartbeatAt = performance.now();
        if (active.heartbeatAt - active.openedAt >= 30_000) recoveryAttempts = 0;
        const recovered = get().issue === "connection_lost" || get().issue === "operation_timeout";
        const issue = frame.droppedCount ? "delivery_overflow" : checkPending ? "device_restarted"
          : recovered ? null : get().issue;
        set({ status: "connected", mode: "reliable", lastHeartbeatAt: Date.now(),
          pendingCount: frame.pendingCount, issue, lastError: null });
        return;
      }
      if (active.mode !== "reliable" || checkedLink !== !!frame.linkId) { trace("scope_ignored"); return; }
      active.heartbeatAt = performance.now();
      set({ lastHeartbeatAt: Date.now() });
      const id = frame.measurement.measurement_id;
      if (appliedIds.has(id)) {
        trace("duplicate_received", id);
        if (receiptsSaved || persistReceipts()) {
          if (get().issue === "storage_unavailable") set({ issue: null });
          command(active, "ack", id);
        } else { set({ issue: "storage_unavailable" }); command(active, "reject", id); }
        return;
      }
      const applying = active.applyingIds;
      if (applying.has(id)) { trace("duplicate_pending", id); return; }
      applying.add(id);
      const complete = (result: LuminaBoxCaptureResult) => {
        applying.delete(id);
        // Auto-reopens share in-flight saves. Manual disconnect or target rotation retires ownership.
        const owner = connection;
        if (!owner || owner.cancelled || owner.applyingIds !== applying) return;
        const respond = (type: "ack" | "reject") => {
          if (!owner.fault && owner.mode === "reliable") command(owner, type, id);
        };
        if (result !== "applied") {
          set({ issue: result });
          trace("application_rejected", id, result);
          respond("reject");
          return;
        }
        appliedIds.add(id);
        if (appliedIds.size > 512) appliedIds.delete(appliedIds.values().next().value!);
        set((state) => ({ issue: state.issue === "delivery_overflow" || state.issue === "device_restarted"
          || state.status !== "connected" ? state.issue : null,
          receivedCount: state.receivedCount + 1, lastMeasurement: frame.measurement }));
        trace("measurement_applied", id);
        if (persistReceipts()) respond("ack");
        else { set({ issue: "storage_unavailable" }); respond("reject"); }
      };
      // Snapshot the receiver's capture context immediately; keep reading heartbeat frames.
      try {
        const result = receive(frame.measurement);
        if (typeof result === "string") complete(result);
        else void result.then(complete).catch((error: unknown) => {
          trace("application_failed", id, error instanceof Error ? error.message : String(error));
          complete("storage_unavailable");
        });
      } catch (error) {
        trace("application_failed", id, error instanceof Error ? error.message : String(error));
        complete("storage_unavailable");
      }
    };

    const read = async (active: Connection, port: LuminaBoxSerialPort, receive: Receiver) => {
      let readFailures = 0;
      while (!active.cancelled && !active.fault && port.readable) {
        const stream = port.readable;
        const reader = stream.getReader();
        const decoder = new LuminaBoxLineDecoder();
        active.reader = reader;
        let streamEnded = false;
        try {
          while (!active.cancelled && !active.fault) {
            // reader.cancel() settles a pending read. Racing every chunk against
            // one lifetime promise retained all its callbacks until disconnect.
            const { done, value } = await reader.read();
            if (active.cancelled || active.fault) break;
            if (done) { streamEnded = true; break; }
            set((state) => ({ receivedBytes: state.receivedBytes + value.length }));
            for (const frame of decoder.push(value)) {
              if (active.cancelled || active.fault) break;
              accept(active, frame, receive);
            }
            readFailures = 0;
          }
        } catch (error) {
          const name = error instanceof Error ? error.name : "";
          if (++readFailures > 3 || !port.readable || port.readable === stream) throw error;
          trace("reader_recovered", undefined, name);
        } finally {
          reader.releaseLock();
          active.reader = null;
        }
        if (streamEnded && !active.cancelled && !active.fault) throw new Error("serial_stream_ended");
      }
      if (active.fault) throw new Error(active.fault);
      if (!active.cancelled) throw new Error("serial_stream_unavailable");
    };

    const run = async (active: Connection, api: LuminaBoxSerialApi, receive: Receiver) => {
      let port: LuminaBoxSerialPort | null = null;
      let opened = false;
      let closed = false;
      try {
        port = await api.requestPort(); // Only initial user-authorized selection.
        if (active.cancelled) return;
        const opening = port.open({ baudRate: 115200 });
        try { await serialDeadline(opening, OPERATION_MS); }
        catch (error) {
          // Keep ownership until a late platform open is actually cleaned up.
          if (error instanceof LuminaBoxSerialTimeout) {
            fail(active, "operation_timeout", error);
            await opening;
            opened = true;
            return;
          }
          throw error;
        }
        opened = true;
        if (active.cancelled) return;
        active.writer = port.writable?.getWriter() ?? null;
        if (!active.writer) { fail(active, "connection_failed", new Error("serial_write_unavailable")); return; }
        handshake(active);
        await read(active, port, receive);
      } catch (error) {
        if (!active.cancelled && connection === active) {
          const name = error instanceof Error ? error.name : "";
          const cancelled = name === "NotFoundError" && !port;
          const issue = active.fault ?? (error instanceof LuminaBoxSerialTimeout ? "operation_timeout"
            : name === "SecurityError" || name === "NotSupportedError" ? "unsupported"
            : active.wasReliable ? "connection_lost"
            : error instanceof Error && error.message === "serial_device_not_functioning" ? "device_not_functioning"
            : opened ? "connection_lost" : "connection_failed");
          const message = active.faultMessage ?? (error instanceof Error ? error.message : String(error));
          if (!cancelled && !active.fault) {
            active.fault = issue;
            active.faultMessage = message;
          }
          set({ issue: cancelled ? null : issue, lastError: cancelled ? null : message });
          trace("connection_failed", undefined, message);
        }
      } finally {
        if (active.timer) clearTimeout(active.timer);
        if (active.writer) {
          try {
            await serialDeadline(active.writes, OPERATION_MS);
            if (active.fault) await serialDeadline(active.writer.abort(), OPERATION_MS);
          } catch (error) {
            trace(error instanceof LuminaBoxSerialTimeout ? "writer_cleanup_timeout" : "writer_cleanup_failed",
              undefined, error instanceof Error ? error.message : String(error));
          }
          finally { active.writer.releaseLock(); active.writer = null; }
        }
        if (opened && port) {
          const closing = port.close();
          try { await serialDeadline(closing, OPERATION_MS); closed = true; }
          catch (error) {
            if (error instanceof LuminaBoxSerialTimeout) {
              trace("close_timeout", undefined, "serial_cleanup_timeout");
              set({ status: "disconnecting", ...(!active.fault
                ? { issue: "operation_timeout" as const, lastError: "serial_cleanup_timeout" } : {}) });
              try { await closing; closed = true; }
              catch (closeError) { trace("close_failed", undefined, closeError instanceof Error ? closeError.message : String(closeError)); }
            } else {
              const message = error instanceof Error ? error.message : String(error);
              trace("close_failed", undefined, message);
              if (!active.fault) set({ issue: "connection_lost", lastError: message });
            }
          }
        }
        if (connection === active) {
          // A rejected reopen (e.g. USB still enumerating) owns no handle. A successful
          // open, including one that resolved late, must always close before a retry.
          const retry = !active.cancelled && (!opened || closed) && active.wasReliable
            && (active.fault === "connection_lost" || active.fault === "operation_timeout") && recoveryAttempts < 2;
          if (retry && port) {
            recoveryAttempts += 1;
            const authorizedPort = port;
            const next = makeConnection(active);
            connection = next;
            set({ status: "recovering", mode: "unknown" });
            trace("authorized_port_retry", undefined, String(recoveryAttempts));
            next.timer = setTimeout(() => {
              if (!next.cancelled) next.task = run(next, { requestPort: async () => authorizedPort }, receive);
            }, opened ? 1000 : 2000);
          } else { connection = null; set({ status: "disconnected", mode: "unknown" }); }
        }
      }
    };

    return {
      status: "disconnected", mode: "unknown", issue: null, captureId, pendingCount: 0,
      receivedBytes: 0, receivedCount: 0, lastMeasurement: null, lastHeartbeatAt: null, lastError: null, trace: [],
      connect: (receive) => {
        if (connection) return;
        const api = getApi();
        if (!api) { set({ issue: "unsupported" }); return; }
        recoveryAttempts = 0;
        const active = makeConnection();
        connection = active;
        set({ status: "connecting", mode: "unknown", issue: null, receivedBytes: 0,
          receivedCount: 0, lastMeasurement: null, lastError: null });
        trace("connect_started");
        active.task = run(active, api, receive);
      },
      disconnect: async (issue) => {
        if (issue === "material_changed") { expectedDevice = null; rotate(); }
        const active = connection;
        if (!active) { set({ issue: issue ?? null, receivedCount: 0, lastMeasurement: null }); return; }
        active.cancelled = true;
        if (active.timer) clearTimeout(active.timer);
        set({ status: "disconnecting", issue: issue ?? null, receivedCount: 0, lastMeasurement: null });
        if (!active.task) { connection = null; set({ status: "disconnected", mode: "unknown" }); return; }
        void active.reader?.cancel().catch(() => undefined);
        try { await serialDeadline(active.task, OPERATION_MS); }
        catch (error) {
          trace("disconnect_wait_failed", undefined, error instanceof Error ? error.message : String(error));
          set({ status: "disconnecting", ...(!active.fault && !get().issue ? {
            issue: error instanceof LuminaBoxSerialTimeout ? "operation_timeout" as const : "connection_lost" as const,
            lastError: error instanceof LuminaBoxSerialTimeout ? "serial_cleanup_timeout"
              : error instanceof Error ? error.message : String(error),
          } : {}) });
        }
      },
      resetCapture: () => {
        if (!connection || connection.cancelled) expectedDevice = null;
        rotate();
        const active = connection;
        if (active && !active.cancelled && active.writer && !active.fault) handshake(active);
      },
      replay: () => {
        const active = connection;
        if (active && !active.cancelled && active.mode === "reliable") command(active, "replay");
      },
    };
  });
  if (import.meta.hot) developmentStores.add(store);
  return store;
}

export const useLuminaBoxSerialStore = createLuminaBoxSerialStore();

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    for (const store of developmentStores) void store.getState().disconnect();
    developmentStores.clear();
  });
}

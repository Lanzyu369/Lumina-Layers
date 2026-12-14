import type { LuminaBoxPercentXYZ, LuminaBoxXYZ } from "./types";
import { getLuminaBoxDesktopSerialApi } from "./luminaBoxDesktopSerial";
import { crc32 } from "../utils/crc32";

/** Captured reflection percentages; wire v2 permits values above the current fit range.
 * 采集的反射百分数；v2 可保留超过当前拟合范围的原始读数。 */
export type LuminaBoxRawReflectanceXYZ = LuminaBoxXYZ;

export type LuminaBoxMeasurement = {
  protocol: "lumina-box";
  version: 1 | 2;
  type: "measurement";
  measurement_id: string;
  thickness_mm: number;
  thickness_schedule_id?: string;
} & (
  | { mode: "reflect"; reflectance_xyz: LuminaBoxRawReflectanceXYZ }
  | { mode: "transmit"; transmittance_xyz: LuminaBoxPercentXYZ }
  | { mode: "auto"; reflectance_xyz: LuminaBoxRawReflectanceXYZ; transmittance_xyz: LuminaBoxPercentXYZ }
);

export type LuminaBoxFrame =
  | { kind: "measurement"; measurement: LuminaBoxMeasurement }
  | { kind: "wrong_device"; captureId: string; linkId: string }
  | { kind: "delivery"; captureId: string; linkId?: string; measurement: LuminaBoxMeasurement }
  | { kind: "pong"; captureId: string; linkId?: string; bootId: string; pendingCount: number; droppedCount: number;
      lastMeasurementId?: string; lastAckId?: string; txFailures?: number; rxStats?: Record<string, number> }
  | { kind: "invalid" }
  | { kind: "ignored" };

export type LuminaBoxCaptureResult = "applied" | "thickness_missing" | "thickness_ambiguous"
  | "storage_unavailable" | "invalid_recipe" | "unsupported_mode";

const isNonnegativeXYZ = (value: unknown): value is LuminaBoxXYZ =>
  Array.isArray(value) && value.length === 3 && value.every(
    (channel) => typeof channel === "number" && Number.isFinite(channel) && channel >= 0,
  );

const isPercentXYZ = (value: unknown): value is LuminaBoxPercentXYZ =>
  isNonnegativeXYZ(value) && value.every((channel) => channel <= 100);
const RECEIVER_COUNTER_FIELDS = ["rx_bytes", "rx_dropped_lines", "rx_overlong_lines", "rx_invalid_lines", "rx_expired_lines"] as const;
const encoder = new TextEncoder();
const checksum = (prefix: string) => crc32(encoder.encode(prefix)).toString(16).padStart(8, "0");
const token = (item: unknown, max = 64): item is string =>
  typeof item === "string" && item.length > 0 && item.length <= max && /^[A-Za-z0-9_-]+$/.test(item);

export type LuminaBoxCommand = "hello" | "ping" | "ack" | "reject" | "replay";

/** Old v3 firmware ignores the extra members. LF before hello also ends a stale partial command. */
export function encodeLuminaBoxCommand(type: LuminaBoxCommand, captureId: string, linkId: string,
  deviceId: string | null, measurementId?: string): Uint8Array {
  const prefix = JSON.stringify({ protocol: "lumina-box", version: 3, type, capture_id: captureId,
    ...(type === "hello" && deviceId ? { device_id: deviceId } : {}),
    ...(measurementId ? { measurement_id: measurementId } : {}), link_id: linkId }).slice(0, -1);
  return encoder.encode(`${type === "hello" ? "\n" : ""}${prefix},"crc32":"${checksum(prefix)}"}\n`);
}

/** Validate complete JSONL frames without interpreting console output as measurements. */
export function parseLuminaBoxFrame(line: string): LuminaBoxFrame {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return { kind: line.includes('"lumina-box"') ? "invalid" : "ignored" };
  }
  if (!value || typeof value !== "object") return { kind: "ignored" };
  const frame = value as Record<string, unknown>;
  if (frame.protocol !== "lumina-box") return { kind: "ignored" };
  if (frame.version === 3) {
    if (!token(frame.capture_id)) return { kind: "invalid" };
    const linkId = frame.link_id;
    if (linkId !== undefined || frame.crc32 !== undefined) {
      const suffix = /,"crc32":"([0-9a-f]{8})"}$/.exec(line);
      // Validate the exact wire bytes, preserving the firmware's float spelling and field order.
      if (!token(linkId, 32) || !suffix || checksum(line.slice(0, suffix.index)) !== suffix[1]) return { kind: "invalid" };
    }
    if (frame.type === "wrong_device" && linkId) return { kind: "wrong_device", captureId: frame.capture_id, linkId };
    if (frame.type === "pong" && token(frame.boot_id, 80)
      && token(frame.boot_id.split("-")[0], 32)
      && Number.isSafeInteger(frame.pending_count) && Number(frame.pending_count) >= 0 && Number(frame.pending_count) <= 32
      && Number.isSafeInteger(frame.dropped_count) && Number(frame.dropped_count) >= 0) {
      const receiverStats: Record<string, number> = {};
      for (const field of RECEIVER_COUNTER_FIELDS) {
        if (frame[field] === undefined) continue;
        if (!Number.isSafeInteger(frame[field]) || Number(frame[field]) < 0) return { kind: "invalid" };
        receiverStats[field] = Number(frame[field]);
      }
      return { kind: "pong", captureId: frame.capture_id, linkId, bootId: frame.boot_id,
        pendingCount: Number(frame.pending_count), droppedCount: Number(frame.dropped_count),
        ...(typeof frame.last_measurement_id === "string" && frame.last_measurement_id.length <= 128
          ? { lastMeasurementId: frame.last_measurement_id } : {}),
        ...(typeof frame.last_ack_id === "string" && frame.last_ack_id.length <= 128 ? { lastAckId: frame.last_ack_id } : {}),
        ...(Number.isSafeInteger(frame.tx_failures) && Number(frame.tx_failures) >= 0 ? { txFailures: Number(frame.tx_failures) } : {}),
        ...(Object.keys(receiverStats).length ? { rxStats: receiverStats } : {}),
      };
    }
    if (frame.type === "delivery" && frame.measurement && typeof frame.measurement === "object") {
      const nested = parseMeasurement(frame.measurement as Record<string, unknown>);
      if (nested.kind === "measurement" && token(nested.measurement.measurement_id, 128)) {
        return { kind: "delivery", captureId: frame.capture_id, linkId, measurement: nested.measurement };
      }
    }
    return { kind: "invalid" };
  }
  return parseMeasurement(frame);
}

function parseMeasurement(frame: Record<string, unknown>): LuminaBoxFrame {
  if (frame.protocol !== "lumina-box" || (frame.version !== 1 && frame.version !== 2) || frame.type !== "measurement"
    || typeof frame.measurement_id !== "string" || !frame.measurement_id.trim()
    || frame.measurement_id.length > 128
    || typeof frame.thickness_mm !== "number" || !Number.isFinite(frame.thickness_mm)
    || frame.thickness_mm <= 0
    || typeof frame.mode !== "string" || !["reflect", "transmit", "auto"].includes(frame.mode)) {
    return { kind: "invalid" };
  }
  const needsReflection = frame.mode === "reflect" || frame.mode === "auto";
  const needsTransmission = frame.mode === "transmit" || frame.mode === "auto";
  const validReflection = frame.version === 2 ? isNonnegativeXYZ : isPercentXYZ;
  if ((needsReflection || frame.reflectance_xyz !== undefined) && !validReflection(frame.reflectance_xyz)) {
    return { kind: "invalid" };
  }
  if ((needsTransmission || frame.transmittance_xyz !== undefined) && !isPercentXYZ(frame.transmittance_xyz)) {
    return { kind: "invalid" };
  }
  return { kind: "measurement", measurement: frame as LuminaBoxMeasurement };
}

const MAX_LINE_LENGTH = 4096;

/** Decode arbitrarily split UTF-8 chunks and bound memory even for unterminated logs. */
export class LuminaBoxLineDecoder {
  private readonly decoder = new TextDecoder();
  private pending = "";
  private droppingLine = false;

  push(chunk: Uint8Array): LuminaBoxFrame[] {
    const text = this.decoder.decode(chunk, { stream: true });
    const frames: LuminaBoxFrame[] = [];
    let start = 0;
    while (start < text.length) {
      const newline = text.indexOf("\n", start);
      const end = newline < 0 ? text.length : newline;
      if (!this.droppingLine) {
        if (this.pending.length + end - start > MAX_LINE_LENGTH) {
          this.pending = "";
          this.droppingLine = true;
          frames.push({ kind: "invalid" });
        } else {
          this.pending += text.slice(start, end);
        }
      }
      if (newline < 0) break;
      if (!this.droppingLine && this.pending.trim()) {
        frames.push(parseLuminaBoxFrame(this.pending.trim()));
      }
      this.pending = "";
      this.droppingLine = false;
      start = newline + 1;
    }
    return frames;
  }
}

// Keep the supported Web Serial surface explicit without a global DOM augmentation.
export interface LuminaBoxSerialPort {
  readonly readable: ReadableStream<Uint8Array> | null;
  readonly writable?: WritableStream<Uint8Array> | null;
  open(options: { baudRate: number }): Promise<void>;
  close(): Promise<void>;
}

export interface LuminaBoxSerialApi {
  requestPort(): Promise<LuminaBoxSerialPort>;
}

export function getLuminaBoxSerialApi(): LuminaBoxSerialApi | null {
  const desktop = getLuminaBoxDesktopSerialApi();
  if (desktop) return desktop;
  if (typeof navigator === "undefined" || globalThis.isSecureContext === false) return null;
  return (navigator as Navigator & { serial?: LuminaBoxSerialApi }).serial ?? null;
}

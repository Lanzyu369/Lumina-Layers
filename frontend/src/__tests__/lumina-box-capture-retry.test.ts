import { AxiosError, AxiosHeaders, type AxiosAdapter } from "axios";
import { afterEach, expect, it, vi } from "vitest";
import { createRequestRetryAdapter } from "../api/requestRetryAdapter";

const stack = "/extractor/lumina-box/stack-samples";
const gradient = "/extractor/lumina-box/backed-gradient/datasets/22daeb57-9543-47e3-b391-a1962a0b995c/captures";
const body = JSON.stringify({ capture_id: "scope", measurement: { measurement_id: "boot-1" },
  received_at: "2026-10-06T12:00:00Z" });
const config = (url: string, data = body) => ({ method: "post", url, headers: new AxiosHeaders(), data });
const lost = new AxiosError("lost response", "ERR_NETWORK");
afterEach(() => vi.useRealTimers());

it.each([stack, gradient])("retries a lost save response once with identical bytes at %s", async url => {
  vi.useFakeTimers();
  const request = config(url);
  const saved = { data: { deduplicated: true }, status: 200, statusText: "OK", config: request, headers: {} };
  const base = vi.fn<AxiosAdapter>().mockRejectedValueOnce(lost).mockResolvedValueOnce(saved);
  const save = createRequestRetryAdapter(base)(request);
  await vi.advanceTimersByTimeAsync(500);
  expect(await save).toBe(saved);
  expect(base.mock.calls.map(([attempt]) => attempt.data)).toEqual([body, body]);
});

it("never retries a conflict, an unidentified reading, a cancelled save or other Box operations", async () => {
  const rejected = Object.assign(new AxiosError("conflict"), { response: { status: 409, headers: {} } });
  const base = vi.fn<AxiosAdapter>().mockRejectedValueOnce(rejected)
    .mockRejectedValueOnce(new AxiosError("cancelled", "ERR_CANCELED")).mockRejectedValue(lost);
  const post = createRequestRetryAdapter(base);
  await expect(post(config(stack))).rejects.toBe(rejected);
  await expect(post(config(gradient))).rejects.toMatchObject({ code: "ERR_CANCELED" });
  await expect(post(config(gradient, '{"capture_id":"scope"}'))).rejects.toBe(lost);
  await expect(post(config(stack, '{"measurement":{"measurement_id":"x"}}'))).rejects.toBe(lost);
  await expect(post(config(gradient.replace("/captures", "/selection")))).rejects.toBe(lost);
  expect(base).toHaveBeenCalledTimes(5);
});

// @vitest-environment node
import { beforeAll, describe, expect, it } from "vitest";
import { IpcError } from "../api/ipcError";
import { loadLocale } from "../i18n/i18nUnified";
import { formatRuntimeError } from "./runtimeErrorText";

beforeAll(async () => {
  await Promise.all((["ko", "ja", "zh"] as const).map(loadLocale));
});

describe("formatRuntimeError", () => {
  it("localizes known runtime error codes across all locales", () => {
    for (const [code, expectedKo] of [
      ["windows_rocm_sdk_missing", "Vulkan"],
      ["rocm_sdk_missing", "HIP_PATH"],
      ["rocm_sdk_mismatch", "일치하지 않습니다"],
      ["rocm_sdk_data_missing", "rocblas/hipblaslt"],
    ] as const) {
      const error = new IpcError("unavailable", "raw English backend error", code);
      expect(formatRuntimeError("ko", error)).toContain(expectedKo);
      expect(formatRuntimeError("en", error)).not.toBe("raw English backend error");
      expect(formatRuntimeError("ja", error)).not.toBe(formatRuntimeError("en", error));
      expect(formatRuntimeError("zh", error)).not.toBe(formatRuntimeError("en", error));
    }
  });

  it("falls back to original message for uncoded or unknown errors", () => {
    expect(formatRuntimeError("ko", new IpcError("unavailable", "custom error", "unknown_code"))).toBe("custom error");
    expect(formatRuntimeError("ko", new Error("plain failure"))).toBe("plain failure");
    expect(formatRuntimeError("ko", "string error")).toBe("string error");
  });
});

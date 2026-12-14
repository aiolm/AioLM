/**
 * Japanese/Chinese keys intentionally identical to English, including neutral labels.
 * Keep these reviewed lists in sync when adding keys or translating existing text.
 * The completeness test rejects both unlisted English values and stale entries.
 */
export const untranslated = {
  "ja": {
    "messages": [
      "load.ctx",
      "load.flash",
      "load.mem",
      "load.ngl",
      "load.pid",
      "load.requests"
    ],
    "ui": [
      "backendCuda",
      "backendMetal",
      "backendOpenvino",
      "backendRocm",
      "backendSycl",
      "backendVulkan",
      "detectedGpu",
      "fieldTemperature",
      "fieldTopK",
      "fieldTopP",
      "flashAttention",
      "gatewayTitle",
      "noteIntel",
      "noteMetal",
      "profileCpuMoe",
      "profileFlashAttention",
      "profileTemperature",
      "profileTopK",
      "profileTopP",
      "runtimePrBuild",
      "sessionPidLabel"
    ],
    "panel": [],
    "extra": [
      "tuningFieldMinPLabel",
      "tuningFieldMinPTooltipTitle",
      "tuningFieldTopKLabel",
      "tuningFieldTopKTooltipTitle",
      "tuningFieldTopNSigmaLabel",
      "tuningFieldTopNSigmaTooltipTitle",
      "tuningFieldTopPLabel",
      "tuningFieldTopPTooltipTitle",
      "tuningFieldTypicalPLabel",
      "tuningFieldTypicalPTooltipTitle"
    ],
    "chat": []
  },
  "zh": {
    "messages": [
      "load.ctx",
      "load.flash",
      "load.mem",
      "load.ngl",
      "load.pid",
      "load.requests"
    ],
    "ui": [
      "backendCuda",
      "backendMetal",
      "backendOpenvino",
      "backendRocm",
      "backendSycl",
      "backendVulkan",
      "detectedGpu",
      "fieldTemperature",
      "fieldTopK",
      "fieldTopP",
      "flashAttention",
      "gatewayTitle",
      "noteIntel",
      "noteMetal",
      "profileCpuMoe",
      "profileFlashAttention",
      "profileTemperature",
      "profileTopK",
      "profileTopP",
      "runtimePrBuild",
      "sessionPidLabel"
    ],
    "panel": [],
    "extra": [
      "tuningFieldMinPLabel",
      "tuningFieldMinPTooltipTitle",
      "tuningFieldTopKLabel",
      "tuningFieldTopKTooltipTitle",
      "tuningFieldTopNSigmaLabel",
      "tuningFieldTopNSigmaTooltipTitle",
      "tuningFieldTopPLabel",
      "tuningFieldTopPTooltipTitle",
      "tuningFieldTypicalPLabel",
      "tuningFieldTypicalPTooltipTitle"
    ],
    "chat": []
  }
} as const;

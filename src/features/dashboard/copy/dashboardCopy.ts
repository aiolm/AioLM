import type { Locale } from "@/shared/i18n/i18nCatalog";

export interface DashboardCopy {
  hardware: {
    regionLabel: string;
    vramTitle: string;
    gpuLoadTitle: string;
    ramTitle: string;
    cpuTitle: string;
    gpuSelectLabel: string;
    gpuOptionLabel: string;
    threadsCount: string;
    coresThreadsCount: string;
    unifiedMemory: string;
    memoryDetails: string;
    sharedRamUsage: string;
    sharedRamWithVramHint: string;
    sharedMemoryLimit: string;
    notMeasured: string;
    driverReportedMemory: string;
    reservedFromSystem: string;
    dedicatedMemory: string;
    reservedMemory: string;
    recommendedWorkingSet: string;
    gpuSensorUnavailable: string;
    hostSensorUnavailable: string;
    collectingSamples: string;
    nowLabel: string;
    windowStartSeconds: string;
    windowMidSeconds: string;
    unavailable: string;
  };
  throughput: {
    sectionTitle: string;
    modelTableLabel: string;
    modelColumn: string;
    requestsColumn: string;
    prefillAvgColumn: string;
    decodeAvgColumn: string;
    prefillTitle: string;
    decodeTitle: string;
    overallTag: string;
    avgLabel: string;
    liveBadge: string;
    ttftLabel: string;
    estimatedHint: string;
    requestsCount: string;
    activeRequests: string;
    promptTokensTotal: string;
    decodeTokensTotal: string;
    sendRequestEmpty: string;
    reset: string;
    resetHint: string;
  };
  sessions: {
    title: string;
    unloadAll: string;
    loadModel: string;
    defaultBadge: string;
    noModelSelected: string;
    activeRequests: string;
    activeRequestsWithCapacity: string;
    activeRequestsHint: string;
    queuedRequests: string;
    slotsActiveHint: string;
    slotsHint: string;
    progressLabel: string;
    promptProgress: string;
    generatingOfMax: string;
    generatingCount: string;
    phasePreparing: string;
    phaseGenerating: string;
    phaseTool: string;
    phaseProcessing: string;
    moreRequests: string;
    emptyTitle: string;
    emptyDescription: string;
    pidLabel: string;
    uptimeLabel: string;
    idleLabel: string;
    copyUrl: string;
    copiedUrl: string;
    unloadAction: string;
    apiListenerLabel: string;
    apiRunning: string;
    apiStopped: string;
    stateLoaded: string;
    stateInferring: string;
    stateStarting: string;
    stateStopping: string;
    stateStopped: string;
    stateFailed: string;
    stateCrashed: string;
  };
  console: {
    title: string;
    targetSessionLabel: string;
    clear: string;
    clearEvents: string;
    clearTerminal: string;
    eventsHeader: string;
    eventsCount: string;
    terminalHeader: string;
    terminalStreamHint: string;
    eventsLabel: string;
    terminalLabel: string;
    previewTitle: string;
    openLogs: string;
    inferenceCompleted: string;
    emptyEvents: string;
    emptyTerminal: string;
  };
  snapshotErrorTitle: string;
  retry: string;
}

export const dashboardCopy: Record<Locale, DashboardCopy> = {
  en: {
    hardware: {
      regionLabel: "System & GPU telemetry",
      vramTitle: "VRAM",
      gpuLoadTitle: "GPU usage",
      ramTitle: "RAM",
      cpuTitle: "CPU",
      gpuSelectLabel: "GPU shown",
      gpuOptionLabel: "GPU {index} · {name}",
      threadsCount: "{count} threads",
      coresThreadsCount: "{cores} cores · {threads} threads",
      unifiedMemory: "Unified memory",
      memoryDetails: "GPU memory details",
      sharedRamUsage: "GPU share of RAM · {value}",
      sharedRamWithVramHint: "The GPU can use system RAM even when it has free VRAM.",
      sharedMemoryLimit: "Shared limit {value}",
      notMeasured: "not measured",
      driverReportedMemory: "Reported capacity {value}",
      reservedFromSystem: "Reserved from system memory {value}",
      dedicatedMemory: "Dedicated memory",
      reservedMemory: "Reserved RAM",
      recommendedWorkingSet: "Metal recommended working set {value}",
      gpuSensorUnavailable: "Live GPU sensors unavailable",
      hostSensorUnavailable: "Live host sensors unavailable",
      collectingSamples: "Collecting resource samples…",
      nowLabel: "Now",
      windowStartSeconds: "-{seconds}s",
      windowMidSeconds: "-{seconds}s",
      unavailable: "—",
    },
    throughput: {
      sectionTitle: "Inference throughput",
      modelTableLabel: "Per-model average throughput",
      modelColumn: "Model",
      requestsColumn: "Reqs",
      prefillAvgColumn: "Prefill avg",
      decodeAvgColumn: "Decode avg",
      prefillTitle: "Prefill",
      decodeTitle: "Decode",
      overallTag: "Overall",
      avgLabel: "Avg",
      liveBadge: "Live",
      ttftLabel: "TTFT",
      estimatedHint: "Estimated from uncached prompt tokens and time to first token",
      requestsCount: "{count} reqs",
      activeRequests: "{count} active",
      promptTokensTotal: "Input {value}",
      decodeTokensTotal: "Output {value}",
      sendRequestEmpty: "Send a chat or API request to compare model speeds.",
      reset: "Reset",
      resetHint: "Clear the overall and per-model speed averages, request counts and token totals.",
    },
    sessions: {
      title: "Loaded models",
      unloadAll: "Unload all",
      loadModel: "Load model",
      defaultBadge: "Default",
      noModelSelected: "No model configured",
      activeRequests: "{count} in progress",
      activeRequestsWithCapacity: "{running}/{capacity} in progress",
      activeRequestsHint: "Requests this model is processing now",
      queuedRequests: "{count} queued",
      slotsActiveHint: "{running}/{capacity} slots active",
      slotsHint: "{running}/{capacity} slots active · {queued} queued",
      progressLabel: "Request progress",
      promptProgress: "Prompt {percent}% · {processed} / {total} tok",
      generatingOfMax: "Generating · {decoded} / {max} tok",
      generatingCount: "Generating · {decoded} tok",
      phasePreparing: "Preparing",
      phaseGenerating: "Generating",
      phaseTool: "Tool",
      phaseProcessing: "Processing",
      moreRequests: "+{count} more",
      emptyTitle: "No active model sessions",
      emptyDescription: "Configure or start a local model to inspect live throughput and process telemetry.",
      pidLabel: "PID",
      uptimeLabel: "Up",
      idleLabel: "Idle",
      copyUrl: "Copy",
      copiedUrl: "Copied",
      unloadAction: "Unload model",
      apiListenerLabel: "API server :{port}",
      apiRunning: "Listening",
      apiStopped: "Stopped",
      stateLoaded: "Loaded",
      stateInferring: "Inferring",
      stateStarting: "Loading",
      stateStopping: "Unloading",
      stateStopped: "Stopped",
      stateFailed: "Failed",
      stateCrashed: "Crashed",
    },
    console: {
      title: "Live logs & process terminal",
      targetSessionLabel: "Terminal session",
      clear: "Clear",
      clearEvents: "Clear event log",
      clearTerminal: "Clear process terminal",
      eventsHeader: "Structured event log · inference & lifecycle",
      eventsCount: "{count}",
      terminalHeader: "Process terminal · stdout / stderr",
      terminalStreamHint: "ANSI stripped",
      eventsLabel: "Event log",
      terminalLabel: "Process terminal",
      previewTitle: "Recent logs",
      openLogs: "Open logs",
      inferenceCompleted: "Completed",
      emptyEvents: "No events recorded yet.",
      emptyTerminal: "No process output captured for this session yet.",
    },
    snapshotErrorTitle: "Unable to refresh telemetry snapshot",
    retry: "Retry",
  },
  ko: {
    hardware: {
      regionLabel: "시스템 및 GPU 리소스 실시간 현황",
      vramTitle: "VRAM",
      gpuLoadTitle: "GPU 사용률",
      ramTitle: "RAM",
      cpuTitle: "CPU",
      gpuSelectLabel: "표시할 GPU",
      gpuOptionLabel: "GPU {index} · {name}",
      threadsCount: "{count} 스레드",
      coresThreadsCount: "{cores} 코어 · {threads} 스레드",
      unifiedMemory: "통합 메모리",
      memoryDetails: "GPU 메모리 세부 정보",
      sharedRamUsage: "GPU 사용분 · {value}",
      sharedRamWithVramHint: "그래픽 전용 메모리에 여유가 있을 때도 시스템 메모리를 사용할 수 있습니다.",
      sharedMemoryLimit: "공유 한도 {value}",
      notMeasured: "측정 불가",
      driverReportedMemory: "보고 용량 {value}",
      reservedFromSystem: "시스템 메모리에서 예약 {value}",
      dedicatedMemory: "전용 메모리",
      reservedMemory: "시스템 예약",
      recommendedWorkingSet: "메탈 권장 작업 집합 {value}",
      gpuSensorUnavailable: "실시간 GPU 센서 미지원",
      hostSensorUnavailable: "실시간 시스템 센서 미지원",
      collectingSamples: "리소스 샘플 수집 중…",
      nowLabel: "현재",
      windowStartSeconds: "-{seconds}초",
      windowMidSeconds: "-{seconds}초",
      unavailable: "—",
    },
    throughput: {
      sectionTitle: "추론 속도",
      modelTableLabel: "모델별 평균 추론 속도",
      modelColumn: "모델",
      requestsColumn: "요청",
      prefillAvgColumn: "Prefill 평균",
      decodeAvgColumn: "Decode 평균",
      prefillTitle: "Prefill",
      decodeTitle: "Decode",
      overallTag: "통합",
      avgLabel: "평균",
      liveBadge: "실시간",
      ttftLabel: "TTFT",
      estimatedHint: "미캐시 프롬프트 토큰과 첫 토큰 응답 시간(TTFT)으로 추정한 값입니다",
      requestsCount: "{count}회",
      activeRequests: "실행 {count}",
      promptTokensTotal: "입력 {value}",
      decodeTokensTotal: "출력 {value}",
      sendRequestEmpty: "채팅 또는 API 요청을 보내면 모델별 추론 속도가 표시됩니다.",
      reset: "초기화",
      resetHint: "전체 및 모델별 평균 속도, 요청 수, 토큰 합계를 지웁니다.",
    },
    sessions: {
      title: "로드된 모델",
      unloadAll: "모두 언로드",
      loadModel: "모델 로드",
      defaultBadge: "기본",
      noModelSelected: "선택된 모델 없음",
      activeRequests: "진행 중 {count}",
      activeRequestsWithCapacity: "진행 중 {running}/{capacity}",
      activeRequestsHint: "이 모델이 지금 처리하고 있는 요청 수",
      queuedRequests: "대기 {count}",
      slotsActiveHint: "슬롯 {running}/{capacity} 사용 중",
      slotsHint: "슬롯 {running}/{capacity} 사용 중 · 대기 {queued}건",
      progressLabel: "요청 진행률",
      promptProgress: "프롬프트 {percent}% · {processed} / {total} tok",
      generatingOfMax: "생성 중 · {decoded} / {max} tok",
      generatingCount: "생성 중 · {decoded} tok",
      phasePreparing: "준비 중",
      phaseGenerating: "생성 중",
      phaseTool: "도구 실행 중",
      phaseProcessing: "처리 중",
      moreRequests: "+{count}건 더",
      emptyTitle: "실행 중인 모델 세션이 없습니다",
      emptyDescription: "로컬 모델을 선택하거나 시작하면 실시간 속도와 프로세스 점유율을 확인할 수 있습니다.",
      pidLabel: "PID",
      uptimeLabel: "가동",
      idleLabel: "유휴",
      copyUrl: "복사",
      copiedUrl: "복사됨",
      unloadAction: "모델 언로드",
      apiListenerLabel: "API 서버 :{port}",
      apiRunning: "수신 중",
      apiStopped: "중지됨",
      stateLoaded: "로드됨",
      stateInferring: "추론 중",
      stateStarting: "로드 중",
      stateStopping: "언로드 중",
      stateStopped: "대기 중",
      stateFailed: "실패",
      stateCrashed: "비정상 종료",
    },
    console: {
      title: "실시간 로그 & 프로세스 터미널",
      targetSessionLabel: "터미널 대상 세션",
      clear: "지우기",
      clearEvents: "이벤트 로그 지우기",
      clearTerminal: "프로세스 터미널 지우기",
      eventsHeader: "실시간 이벤트 로그 · 요청 처리량 및 상태 전이",
      eventsCount: "{count}건",
      terminalHeader: "프로세스 터미널 · stdout / stderr 원본",
      terminalStreamHint: "ANSI 정리 스트림",
      eventsLabel: "이벤트 로그",
      terminalLabel: "프로세스 터미널",
      previewTitle: "최근 로그",
      openLogs: "전체 로그 보기",
      inferenceCompleted: "완료",
      emptyEvents: "기록된 이벤트가 아직 없습니다.",
      emptyTerminal: "이 세션의 프로세스 출력이 아직 없습니다.",
    },
    snapshotErrorTitle: "텔레메트리 스냅샷을 불러오지 못했습니다",
    retry: "다시 시도",
  },
  ja: {
    hardware: {
      regionLabel: "システム・GPU リアルタイム監視",
      vramTitle: "VRAM",
      gpuLoadTitle: "GPU 使用率",
      ramTitle: "RAM",
      cpuTitle: "CPU",
      gpuSelectLabel: "表示する GPU",
      gpuOptionLabel: "GPU {index} · {name}",
      threadsCount: "{count} スレッド",
      coresThreadsCount: "{cores} コア · {threads} スレッド",
      unifiedMemory: "ユニファイドメモリ",
      memoryDetails: "GPU メモリの詳細",
      sharedRamUsage: "GPU 共有分 · {value}",
      sharedRamWithVramHint: "専用メモリに空きがあっても、GPU はシステムメモリを使用することがあります。",
      sharedMemoryLimit: "共有上限 {value}",
      notMeasured: "測定不可",
      driverReportedMemory: "報告容量 {value}",
      reservedFromSystem: "システムメモリから予約 {value}",
      dedicatedMemory: "専用メモリ",
      reservedMemory: "予約済み RAM",
      recommendedWorkingSet: "Metal 推奨ワーキングセット {value}",
      gpuSensorUnavailable: "ライブ GPU センサー未対応",
      hostSensorUnavailable: "ライブシステムセンサー未取得",
      collectingSamples: "リソースサンプル収集中…",
      nowLabel: "現在",
      windowStartSeconds: "-{seconds}秒",
      windowMidSeconds: "-{seconds}秒",
      unavailable: "—",
    },
    throughput: {
      sectionTitle: "推論スループット",
      modelTableLabel: "モデル別平均スループット",
      modelColumn: "モデル",
      requestsColumn: "回数",
      prefillAvgColumn: "Prefill 平均",
      decodeAvgColumn: "Decode 平均",
      prefillTitle: "Prefill",
      decodeTitle: "Decode",
      overallTag: "統合",
      avgLabel: "平均",
      liveBadge: "リアルタイム",
      ttftLabel: "TTFT",
      estimatedHint: "未キャッシュのプロンプトトークン数と TTFT から推定した値です",
      requestsCount: "{count}件",
      activeRequests: "実行 {count}",
      promptTokensTotal: "入力 {value}",
      decodeTokensTotal: "出力 {value}",
      sendRequestEmpty: "チャットまたは API リクエストを送信するとモデル別速度が表示されます。",
      reset: "リセット",
      resetHint: "全体およびモデル別の平均速度、リクエスト数、トークン合計を消去します。",
    },
    sessions: {
      title: "読み込み済みモデル",
      unloadAll: "すべてアンロード",
      loadModel: "モデルを読み込む",
      defaultBadge: "デフォルト",
      noModelSelected: "モデル未設定",
      activeRequests: "処理中 {count}",
      activeRequestsWithCapacity: "処理中 {running}/{capacity}",
      activeRequestsHint: "このモデルが現在処理しているリクエスト数",
      queuedRequests: "待機 {count}",
      slotsActiveHint: "スロット {running}/{capacity} 使用中",
      slotsHint: "スロット {running}/{capacity} 使用中 · 待機 {queued}件",
      progressLabel: "リクエスト進捗",
      promptProgress: "プロンプト {percent}% · {processed} / {total} tok",
      generatingOfMax: "生成中 · {decoded} / {max} tok",
      generatingCount: "生成中 · {decoded} tok",
      phasePreparing: "準備中",
      phaseGenerating: "生成中",
      phaseTool: "ツール実行中",
      phaseProcessing: "処理中",
      moreRequests: "+{count}件",
      emptyTitle: "アクティブなモデルセッションがありません",
      emptyDescription: "ローカルモデルを選択して起動すると、リアルタイムの速度とプロセス使用状況が表示されます。",
      pidLabel: "PID",
      uptimeLabel: "稼働",
      idleLabel: "待機",
      copyUrl: "コピー",
      copiedUrl: "コピー済み",
      unloadAction: "モデルをアンロード",
      apiListenerLabel: "API サーバー :{port}",
      apiRunning: "待機中",
      apiStopped: "停止",
      stateLoaded: "読み込み済み",
      stateInferring: "推論中",
      stateStarting: "読み込み中",
      stateStopping: "アンロード中",
      stateStopped: "停止",
      stateFailed: "失敗",
      stateCrashed: "異常終了",
    },
    console: {
      title: "ライブイベント & プロセス端末",
      targetSessionLabel: "対象セッション",
      clear: "クリア",
      clearEvents: "イベントログをクリア",
      clearTerminal: "プロセス端末をクリア",
      eventsHeader: "イベントログ · 推論とライフサイクル",
      eventsCount: "{count}件",
      terminalHeader: "プロセス端末 · stdout / stderr",
      terminalStreamHint: "ANSI 整形済み",
      eventsLabel: "イベントログ",
      terminalLabel: "プロセス端末",
      previewTitle: "最近のログ",
      openLogs: "ログを開く",
      inferenceCompleted: "完了",
      emptyEvents: "記録されたイベントはまだありません。",
      emptyTerminal: "このセッションの出力はまだありません。",
    },
    snapshotErrorTitle: "テレメトリの取得に失敗しました",
    retry: "再試行",
  },
  zh: {
    hardware: {
      regionLabel: "系统与 GPU 实时遥测",
      vramTitle: "显存",
      gpuLoadTitle: "GPU 使用率",
      ramTitle: "内存",
      cpuTitle: "CPU",
      gpuSelectLabel: "显示的 GPU",
      gpuOptionLabel: "GPU {index} · {name}",
      threadsCount: "{count} 线程",
      coresThreadsCount: "{cores} 核 · {threads} 线程",
      unifiedMemory: "统一内存",
      memoryDetails: "GPU 内存详情",
      sharedRamUsage: "GPU 共享用量 · {value}",
      sharedRamWithVramHint: "即使显存有剩余，GPU 也可能使用系统内存。",
      sharedMemoryLimit: "共享上限 {value}",
      notMeasured: "无法测量",
      driverReportedMemory: "报告容量 {value}",
      reservedFromSystem: "从系统内存预留 {value}",
      dedicatedMemory: "专用显存",
      reservedMemory: "预留内存",
      recommendedWorkingSet: "Metal 推荐工作集 {value}",
      gpuSensorUnavailable: "实时 GPU 传感器不可用",
      hostSensorUnavailable: "实时系统传感器不可用",
      collectingSamples: "正在采集资源样本…",
      nowLabel: "当前",
      windowStartSeconds: "-{seconds}秒",
      windowMidSeconds: "-{seconds}秒",
      unavailable: "—",
    },
    throughput: {
      sectionTitle: "推理吞吐率",
      modelTableLabel: "各模型平均吞吐率",
      modelColumn: "模型",
      requestsColumn: "请求",
      prefillAvgColumn: "Prefill 均值",
      decodeAvgColumn: "Decode 均值",
      prefillTitle: "Prefill",
      decodeTitle: "Decode",
      overallTag: "综合",
      avgLabel: "均值",
      liveBadge: "实时",
      ttftLabel: "TTFT",
      estimatedHint: "根据未缓存提示词 Token 数与首 Token 延迟估算",
      requestsCount: "{count} 次",
      activeRequests: "运行 {count}",
      promptTokensTotal: "输入 {value}",
      decodeTokensTotal: "输出 {value}",
      sendRequestEmpty: "发送对话或 API 请求后将显示各模型速度。",
      reset: "重置",
      resetHint: "清除整体及各模型的平均速度、请求数和令牌总数。",
    },
    sessions: {
      title: "已加载模型",
      unloadAll: "全部卸载",
      loadModel: "加载模型",
      defaultBadge: "默认",
      noModelSelected: "未配置模型",
      activeRequests: "进行中 {count}",
      activeRequestsWithCapacity: "进行中 {running}/{capacity}",
      activeRequestsHint: "此模型当前正在处理的请求数",
      queuedRequests: "等待 {count}",
      slotsActiveHint: "槽位 {running}/{capacity} 使用中",
      slotsHint: "槽位 {running}/{capacity} 使用中 · 等待 {queued}项",
      progressLabel: "请求进度",
      promptProgress: "提示词 {percent}% · {processed} / {total} tok",
      generatingOfMax: "生成中 · {decoded} / {max} tok",
      generatingCount: "生成中 · {decoded} tok",
      phasePreparing: "准备中",
      phaseGenerating: "生成中",
      phaseTool: "工具执行中",
      phaseProcessing: "处理中",
      moreRequests: "+{count} 项",
      emptyTitle: "暂无活跃模型会话",
      emptyDescription: "选择或启动本地模型后，即可查看实时预填充/解码速率和进程资源占用。",
      pidLabel: "PID",
      uptimeLabel: "运行",
      idleLabel: "空闲",
      copyUrl: "复制",
      copiedUrl: "已复制",
      unloadAction: "卸载模型",
      apiListenerLabel: "API 服务器 :{port}",
      apiRunning: "监听中",
      apiStopped: "已停止",
      stateLoaded: "已加载",
      stateInferring: "推理中",
      stateStarting: "加载中",
      stateStopping: "卸载中",
      stateStopped: "已停止",
      stateFailed: "失败",
      stateCrashed: "异常退出",
    },
    console: {
      title: "实时事件日志与进程终端",
      targetSessionLabel: "终端会话",
      clear: "清空",
      clearEvents: "清空事件日志",
      clearTerminal: "清空进程终端",
      eventsHeader: "结构化事件日志 · 推理与生命周期",
      eventsCount: "{count}条",
      terminalHeader: "进程终端 · stdout / stderr",
      terminalStreamHint: "已移除 ANSI 转义",
      eventsLabel: "事件日志",
      terminalLabel: "进程终端",
      previewTitle: "最近日志",
      openLogs: "查看全部日志",
      inferenceCompleted: "完成",
      emptyEvents: "尚无事件记录。",
      emptyTerminal: "当前会话暂无进程输出。",
    },
    snapshotErrorTitle: "无法刷新遥测快照",
    retry: "重试",
  },
};

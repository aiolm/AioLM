import type { Locale } from "@/shared/i18n/i18nCatalog";

export interface DashboardCopy {
  hardware: {
    regionLabel: string;
    gpuSelectLabel: string;
    gpuOptionLabel: string;
    threadsCount: string;
    coresThreadsCount: string;
    unifiedMemory: string;
    total: string;
    hardwareDetails: string;
    sharedRamUsage: string;
    sharedRamWithVramHint: string;
    sharedMemoryLimit: string;
    notMeasured: string;
    driverReportedMemory: string;
    reservedFromSystem: string;
    reservedMemory: string;
    recommendedWorkingSet: string;
    sensorUnavailable: string;
    collectingSamples: string;
    windowStart: string;
    windowEnd: string;
  };
  throughput: {
    sectionTitle: string;
    basis: string;
    decodeTitle: string;
    prefillTitle: string;
    ttftTitle: string;
    average: string;
    seconds: string;
    estimatedHint: string;
    requestsCount: string;
    promptTokensTotal: string;
    decodeTokensTotal: string;
    emptyTitle: string;
    emptyDescription: string;
    waitingDescription: string;
    loadModel: string;
    findModel: string;
    reset: string;
    resetHint: string;
  };
  activity: {
    progressLabel: string;
    promptLabel: string;
    promptNote: string;
    generatingLabel: string;
    preparingLabel: string;
    toolLabel: string;
    processingLabel: string;
    tokensOfMax: string;
    tokensCount: string;
    seconds: string;
  };
  console: {
    title: string;
    eventsLabel: string;
    terminalLabel: string;
    targetSessionLabel: string;
    defaultSession: string;
    filterLabel: string;
    filterAll: string;
    filterWarnings: string;
    filterErrors: string;
    levelWarning: string;
    levelError: string;
    copyEvents: string;
    copyTerminal: string;
    copied: string;
    clearEvents: string;
    clearTerminal: string;
    expand: string;
    collapse: string;
    emptyEvents: string;
    emptyFiltered: string;
    emptyTerminal: string;
    loadingTerminal: string;
  };
  snapshotErrorTitle: string;
  retry: string;
}

export const dashboardCopy: Record<Locale, DashboardCopy> = {
  en: {
    hardware: {
      regionLabel: "Hardware use",
      gpuSelectLabel: "GPU shown",
      gpuOptionLabel: "GPU {index} {name}",
      threadsCount: "{count} threads",
      coresThreadsCount: "{cores} cores, {threads} threads",
      unifiedMemory: "Unified memory",
      total: "{value} total",
      hardwareDetails: "Hardware details",
      sharedRamUsage: "GPU share of RAM {value}",
      sharedRamWithVramHint: "The GPU can use system RAM even when it has free VRAM.",
      sharedMemoryLimit: "Shared limit {value}",
      notMeasured: "not measured",
      driverReportedMemory: "Reported capacity {value}",
      reservedFromSystem: "Reserved from system memory {value}",
      reservedMemory: "reserved RAM",
      recommendedWorkingSet: "Metal recommended working set {value}",
      sensorUnavailable: "No sensor reading",
      collectingSamples: "Collecting samples…",
      windowStart: "2 min ago",
      windowEnd: "Now",
    },
    throughput: {
      sectionTitle: "Speed",
      basis: "Last request, tok/s",
      decodeTitle: "Generation",
      prefillTitle: "Prompt processing",
      ttftTitle: "First token",
      average: "Avg {value}",
      seconds: "{value} s",
      estimatedHint: "Estimated from uncached prompt tokens and time to first token",
      requestsCount: "{count} requests",
      promptTokensTotal: "{value} in",
      decodeTokensTotal: "{value} out tokens",
      emptyTitle: "No model loaded yet",
      emptyDescription: "Load a model and send a request from Chat or the API. Its generation and prompt processing speeds are recorded here.",
      waitingDescription: "Send a request from Chat or the API. Generation and prompt processing speeds are recorded here.",
      loadModel: "Load model",
      findModel: "Find models",
      reset: "Reset",
      resetHint: "Clear recorded speeds, request counts and token totals.",
    },
    activity: {
      progressLabel: "Prompt processing progress",
      promptLabel: "Processing prompt",
      promptNote: "{percent}%, {processed} / {total} tokens",
      generatingLabel: "Generating",
      preparingLabel: "Preparing",
      toolLabel: "Running tool",
      processingLabel: "Processing",
      tokensOfMax: "{decoded} / {max} tokens",
      tokensCount: "{decoded} tokens",
      seconds: "{value} s",
    },
    console: {
      title: "Logs",
      eventsLabel: "Event log",
      terminalLabel: "Terminal",
      targetSessionLabel: "Terminal session",
      defaultSession: "Default",
      filterLabel: "Log level",
      filterAll: "All",
      filterWarnings: "Warnings {count}",
      filterErrors: "Errors {count}",
      levelWarning: "Warning",
      levelError: "Error",
      copyEvents: "Copy event log",
      copyTerminal: "Copy terminal output",
      copied: "Copied",
      clearEvents: "Clear event log",
      clearTerminal: "Clear terminal",
      expand: "Expand logs",
      collapse: "Show speeds",
      emptyEvents: "No events recorded yet.",
      emptyFiltered: "No events at this level.",
      emptyTerminal: "No output from this session yet.",
      loadingTerminal: "Reading this session's output.",
    },
    snapshotErrorTitle: "Unable to refresh the monitor",
    retry: "Retry",
  },
  ko: {
    hardware: {
      regionLabel: "하드웨어 사용량",
      gpuSelectLabel: "표시할 GPU",
      gpuOptionLabel: "GPU {index} {name}",
      threadsCount: "{count}스레드",
      coresThreadsCount: "{cores}코어 {threads}스레드",
      unifiedMemory: "통합 메모리",
      total: "전체 {value}",
      hardwareDetails: "하드웨어 정보",
      sharedRamUsage: "GPU가 쓰는 RAM {value}",
      sharedRamWithVramHint: "VRAM에 여유가 있어도 GPU가 시스템 RAM을 쓸 수 있습니다.",
      sharedMemoryLimit: "공유 한도 {value}",
      notMeasured: "측정 불가",
      driverReportedMemory: "보고된 용량 {value}",
      reservedFromSystem: "시스템 메모리에서 예약 {value}",
      reservedMemory: "시스템 RAM에서 예약",
      recommendedWorkingSet: "Metal 권장 작업 집합 {value}",
      sensorUnavailable: "센서 값 없음",
      collectingSamples: "측정값을 모으는 중…",
      windowStart: "2분 전",
      windowEnd: "지금",
    },
    throughput: {
      sectionTitle: "속도",
      basis: "마지막 요청 기준, tok/s",
      decodeTitle: "생성",
      prefillTitle: "프롬프트 처리",
      ttftTitle: "첫 토큰",
      average: "평균 {value}",
      seconds: "{value}초",
      estimatedHint: "캐시되지 않은 프롬프트 토큰과 첫 토큰까지 걸린 시간으로 추정한 값입니다",
      requestsCount: "요청 {count}회",
      promptTokensTotal: "입력 {value}",
      decodeTokensTotal: "출력 {value} 토큰",
      emptyTitle: "아직 로드한 모델이 없습니다",
      emptyDescription: "모델을 로드하고 채팅이나 API로 요청을 보내면 생성 속도와 프롬프트 처리 속도가 여기에 기록됩니다.",
      waitingDescription: "채팅이나 API로 요청을 보내면 생성 속도와 프롬프트 처리 속도가 여기에 기록됩니다.",
      loadModel: "모델 로드",
      findModel: "모델 찾기",
      reset: "초기화",
      resetHint: "기록한 속도, 요청 수, 토큰 합계를 지웁니다.",
    },
    activity: {
      progressLabel: "프롬프트 처리 진행률",
      promptLabel: "프롬프트 처리 중",
      promptNote: "{percent}%, {processed} / {total} 토큰",
      generatingLabel: "답변 생성 중",
      preparingLabel: "준비 중",
      toolLabel: "도구 실행 중",
      processingLabel: "처리 중",
      tokensOfMax: "{decoded} / {max} 토큰",
      tokensCount: "{decoded} 토큰",
      seconds: "{value}초",
    },
    console: {
      title: "로그",
      eventsLabel: "이벤트 로그",
      terminalLabel: "터미널",
      targetSessionLabel: "터미널 세션",
      defaultSession: "기본",
      filterLabel: "로그 수준",
      filterAll: "전체",
      filterWarnings: "경고 {count}",
      filterErrors: "오류 {count}",
      levelWarning: "경고",
      levelError: "오류",
      copyEvents: "이벤트 로그 복사",
      copyTerminal: "터미널 출력 복사",
      copied: "복사됨",
      clearEvents: "이벤트 로그 지우기",
      clearTerminal: "터미널 지우기",
      expand: "로그 크게 보기",
      collapse: "속도 함께 보기",
      emptyEvents: "기록된 이벤트가 아직 없습니다.",
      emptyFiltered: "이 수준의 이벤트가 없습니다.",
      emptyTerminal: "이 세션의 출력이 아직 없습니다.",
      loadingTerminal: "이 세션의 출력을 읽는 중입니다.",
    },
    snapshotErrorTitle: "모니터 값을 새로 읽지 못했습니다",
    retry: "다시 시도",
  },
  ja: {
    hardware: {
      regionLabel: "ハードウェア使用量",
      gpuSelectLabel: "表示する GPU",
      gpuOptionLabel: "GPU {index} {name}",
      threadsCount: "{count} スレッド",
      coresThreadsCount: "{cores} コア {threads} スレッド",
      unifiedMemory: "ユニファイドメモリ",
      total: "合計 {value}",
      hardwareDetails: "ハードウェア情報",
      sharedRamUsage: "GPU が使う RAM {value}",
      sharedRamWithVramHint: "VRAM に空きがあっても、GPU はシステム RAM を使うことがあります。",
      sharedMemoryLimit: "共有上限 {value}",
      notMeasured: "測定不可",
      driverReportedMemory: "報告容量 {value}",
      reservedFromSystem: "システムメモリから予約 {value}",
      reservedMemory: "システム RAM から予約",
      recommendedWorkingSet: "Metal 推奨ワーキングセット {value}",
      sensorUnavailable: "センサー値なし",
      collectingSamples: "測定値を収集中…",
      windowStart: "2 分前",
      windowEnd: "現在",
    },
    throughput: {
      sectionTitle: "速度",
      basis: "直近のリクエスト、tok/s",
      decodeTitle: "生成",
      prefillTitle: "プロンプト処理",
      ttftTitle: "最初のトークン",
      average: "平均 {value}",
      seconds: "{value} 秒",
      estimatedHint: "未キャッシュのプロンプトトークン数と最初のトークンまでの時間から推定した値です",
      requestsCount: "リクエスト {count} 件",
      promptTokensTotal: "入力 {value}",
      decodeTokensTotal: "出力 {value} トークン",
      emptyTitle: "読み込んだモデルはまだありません",
      emptyDescription: "モデルを読み込み、チャットや API からリクエストを送ると、生成とプロンプト処理の速度がここに記録されます。",
      waitingDescription: "チャットや API からリクエストを送ると、生成とプロンプト処理の速度がここに記録されます。",
      loadModel: "モデルを読み込む",
      findModel: "モデルを探す",
      reset: "リセット",
      resetHint: "記録した速度、リクエスト数、トークン合計を消去します。",
    },
    activity: {
      progressLabel: "プロンプト処理の進捗",
      promptLabel: "プロンプト処理中",
      promptNote: "{percent}%、{processed} / {total} トークン",
      generatingLabel: "回答を生成中",
      preparingLabel: "準備中",
      toolLabel: "ツール実行中",
      processingLabel: "処理中",
      tokensOfMax: "{decoded} / {max} トークン",
      tokensCount: "{decoded} トークン",
      seconds: "{value} 秒",
    },
    console: {
      title: "ログ",
      eventsLabel: "イベントログ",
      terminalLabel: "ターミナル",
      targetSessionLabel: "ターミナルのセッション",
      defaultSession: "既定",
      filterLabel: "ログレベル",
      filterAll: "すべて",
      filterWarnings: "警告 {count}",
      filterErrors: "エラー {count}",
      levelWarning: "警告",
      levelError: "エラー",
      copyEvents: "イベントログをコピー",
      copyTerminal: "ターミナル出力をコピー",
      copied: "コピーしました",
      clearEvents: "イベントログを消去",
      clearTerminal: "ターミナルを消去",
      expand: "ログを大きく表示",
      collapse: "速度も表示",
      emptyEvents: "記録されたイベントはまだありません。",
      emptyFiltered: "このレベルのイベントはありません。",
      emptyTerminal: "このセッションの出力はまだありません。",
      loadingTerminal: "このセッションの出力を読み込んでいます。",
    },
    snapshotErrorTitle: "モニターの値を更新できませんでした",
    retry: "再試行",
  },
  zh: {
    hardware: {
      regionLabel: "硬件使用情况",
      gpuSelectLabel: "显示的 GPU",
      gpuOptionLabel: "GPU {index} {name}",
      threadsCount: "{count} 线程",
      coresThreadsCount: "{cores} 核 {threads} 线程",
      unifiedMemory: "统一内存",
      total: "共 {value}",
      hardwareDetails: "硬件信息",
      sharedRamUsage: "GPU 占用的 RAM {value}",
      sharedRamWithVramHint: "即使 VRAM 有空余，GPU 也可能使用系统 RAM。",
      sharedMemoryLimit: "共享上限 {value}",
      notMeasured: "无法测量",
      driverReportedMemory: "报告容量 {value}",
      reservedFromSystem: "从系统内存预留 {value}",
      reservedMemory: "从系统 RAM 预留",
      recommendedWorkingSet: "Metal 推荐工作集 {value}",
      sensorUnavailable: "无传感器读数",
      collectingSamples: "正在收集数据…",
      windowStart: "2 分钟前",
      windowEnd: "现在",
    },
    throughput: {
      sectionTitle: "速度",
      basis: "最近一次请求，tok/s",
      decodeTitle: "生成",
      prefillTitle: "提示词处理",
      ttftTitle: "首个 token",
      average: "平均 {value}",
      seconds: "{value} 秒",
      estimatedHint: "根据未缓存的提示词 token 和首个 token 时间估算",
      requestsCount: "请求 {count} 次",
      promptTokensTotal: "输入 {value}",
      decodeTokensTotal: "输出 {value} token",
      emptyTitle: "尚未加载模型",
      emptyDescription: "加载模型并通过聊天或 API 发送请求后，生成速度和提示词处理速度会记录在这里。",
      waitingDescription: "通过聊天或 API 发送请求后，生成速度和提示词处理速度会记录在这里。",
      loadModel: "加载模型",
      findModel: "查找模型",
      reset: "重置",
      resetHint: "清除已记录的速度、请求数和 token 总数。",
    },
    activity: {
      progressLabel: "提示词处理进度",
      promptLabel: "正在处理提示词",
      promptNote: "{percent}%，{processed} / {total} token",
      generatingLabel: "正在生成回答",
      preparingLabel: "准备中",
      toolLabel: "正在运行工具",
      processingLabel: "处理中",
      tokensOfMax: "{decoded} / {max} token",
      tokensCount: "{decoded} token",
      seconds: "{value} 秒",
    },
    console: {
      title: "日志",
      eventsLabel: "事件日志",
      terminalLabel: "终端",
      targetSessionLabel: "终端会话",
      defaultSession: "默认",
      filterLabel: "日志级别",
      filterAll: "全部",
      filterWarnings: "警告 {count}",
      filterErrors: "错误 {count}",
      levelWarning: "警告",
      levelError: "错误",
      copyEvents: "复制事件日志",
      copyTerminal: "复制终端输出",
      copied: "已复制",
      clearEvents: "清除事件日志",
      clearTerminal: "清除终端",
      expand: "放大日志",
      collapse: "同时显示速度",
      emptyEvents: "尚无事件记录。",
      emptyFiltered: "此级别没有事件。",
      emptyTerminal: "此会话尚无输出。",
      loadingTerminal: "正在读取此会话的输出。",
    },
    snapshotErrorTitle: "无法刷新监视器数据",
    retry: "重试",
  },
};

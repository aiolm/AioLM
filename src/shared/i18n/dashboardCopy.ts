import type { Locale } from "./i18nCatalog";

export interface DashboardCopy {
  hardware: {
    regionLabel: string;
    vramTitle: string;
    gpuLoadTitle: string;
    ramTitle: string;
    cpuTitle: string;
    modelRamLabel: string;
    modelRamHint: string;
    gpuSelectLabel: string;
    gpuOptionLabel: string;
    threadsCount: string;
    coresThreadsCount: string;
    engineUtilHint: string;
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
    prefillTitle: string;
    decodeTitle: string;
    allLabel: string;
    selectedLabel: string;
    avgLabel: string;
    requestsCount: string;
    activeRequests: string;
    sendRequestEmpty: string;
    liveLegend: string;
    avgLegend: string;
    nowLabel: string;
    windowStartSeconds: string;
    windowMidSeconds: string;
  };
  sessions: {
    title: string;
    unloadAll: string;
    loadModel: string;
    defaultBadge: string;
    noModelSelected: string;
    prefillTag: string;
    decodeTag: string;
    requestsShort: string;
    emptyTitle: string;
    emptyDescription: string;
    pidLabel: string;
    uptimeLabel: string;
    idleLabel: string;
    copyUrl: string;
    copiedUrl: string;
    settingsAction: string;
    startAction: string;
    unloadAction: string;
    apiListenerLabel: string;
    apiRunning: string;
    apiStopped: string;
    stateRunning: string;
    stateStarting: string;
    stateStopping: string;
    stateStopped: string;
    stateFailed: string;
    stateCrashed: string;
  };
  console: {
    title: string;
    targetSessionLabel: string;
    pause: string;
    resume: string;
    pausedBadge: string;
    clear: string;
    copy: string;
    copied: string;
    eventsHeader: string;
    eventsCount: string;
    terminalHeader: string;
    terminalStreamHint: string;
    eventsLabel: string;
    terminalLabel: string;
    previewTitle: string;
    openLogs: string;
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
      modelRamLabel: "Model RAM",
      modelRamHint: "Resident memory held by loaded model processes",
      gpuSelectLabel: "GPU shown",
      gpuOptionLabel: "GPU {index} · {name}",
      threadsCount: "{count} threads",
      coresThreadsCount: "{cores} cores · {threads} threads",
      engineUtilHint: "Active GPU engine max",
      gpuSensorUnavailable: "Live GPU sensors unavailable",
      hostSensorUnavailable: "Live host sensors unavailable",
      collectingSamples: "Collecting resource samples…",
      nowLabel: "Now",
      windowStartSeconds: "-{seconds}s",
      windowMidSeconds: "-{seconds}s",
      unavailable: "—",
    },
    throughput: {
      sectionTitle: "Inference throughput · Prefill & Decode",
      prefillTitle: "Prefill",
      decodeTitle: "Decode",
      allLabel: "Total",
      selectedLabel: "Selected",
      avgLabel: "Avg",
      requestsCount: "{count} reqs",
      activeRequests: "{count} active",
      sendRequestEmpty: "Send a chat or API request to plot throughput.",
      liveLegend: "Measured",
      avgLegend: "Avg",
      nowLabel: "Now",
      windowStartSeconds: "-{seconds}s",
      windowMidSeconds: "-{seconds}s",
    },
    sessions: {
      title: "Loaded models",
      unloadAll: "Unload all",
      loadModel: "Load model",
      defaultBadge: "Default",
      noModelSelected: "No model configured",
      prefillTag: "Prefill",
      decodeTag: "Decode",
      requestsShort: "reqs",
      emptyTitle: "No active model sessions",
      emptyDescription: "Configure or start a local model to inspect live throughput and process telemetry.",
      pidLabel: "PID",
      uptimeLabel: "Up",
      idleLabel: "Idle",
      copyUrl: "Copy",
      copiedUrl: "Copied",
      settingsAction: "Settings",
      startAction: "Start",
      unloadAction: "Unload",
      apiListenerLabel: "API :{port}",
      apiRunning: "Listening",
      apiStopped: "Stopped",
      stateRunning: "Running",
      stateStarting: "Loading",
      stateStopping: "Unloading",
      stateStopped: "Stopped",
      stateFailed: "Failed",
      stateCrashed: "Crashed",
    },
    console: {
      title: "Live logs & process terminal",
      targetSessionLabel: "Terminal session",
      pause: "Pause",
      resume: "Resume",
      pausedBadge: "Paused",
      clear: "Clear",
      copy: "Copy",
      copied: "Copied",
      eventsHeader: "Structured event log · inference & lifecycle",
      eventsCount: "{count}",
      terminalHeader: "Process terminal · stdout / stderr",
      terminalStreamHint: "ANSI stripped",
      eventsLabel: "Event log",
      terminalLabel: "Process terminal",
      previewTitle: "Recent logs",
      openLogs: "Open logs",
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
      modelRamLabel: "모델 RAM 점유",
      modelRamHint: "로드된 모델 프로세스가 점유한 상주 메모리",
      gpuSelectLabel: "표시할 GPU",
      gpuOptionLabel: "GPU {index} · {name}",
      threadsCount: "{count} 스레드",
      coresThreadsCount: "{cores} 코어 · {threads} 스레드",
      engineUtilHint: "활성 GPU 엔진 최대치",
      gpuSensorUnavailable: "실시간 GPU 센서 미지원",
      hostSensorUnavailable: "실시간 시스템 센서 미지원",
      collectingSamples: "리소스 샘플 수집 중…",
      nowLabel: "현재",
      windowStartSeconds: "-{seconds}초",
      windowMidSeconds: "-{seconds}초",
      unavailable: "—",
    },
    throughput: {
      sectionTitle: "추론 속도 · Prefill & Decode",
      prefillTitle: "Prefill",
      decodeTitle: "Decode",
      allLabel: "전체",
      selectedLabel: "선택",
      avgLabel: "평균",
      requestsCount: "{count}회",
      activeRequests: "실행 {count}",
      sendRequestEmpty: "채팅 또는 API 요청을 보내면 추론 속도 그래프가 표시됩니다.",
      liveLegend: "측정값",
      avgLegend: "평균",
      nowLabel: "현재",
      windowStartSeconds: "-{seconds}초",
      windowMidSeconds: "-{seconds}초",
    },
    sessions: {
      title: "로드된 모델",
      unloadAll: "모두 언로드",
      loadModel: "모델 로드",
      defaultBadge: "기본",
      noModelSelected: "선택된 모델 없음",
      prefillTag: "Prefill",
      decodeTag: "Decode",
      requestsShort: "요청",
      emptyTitle: "실행 중인 모델 세션이 없습니다",
      emptyDescription: "로컬 모델을 선택하거나 시작하면 실시간 속도와 프로세스 점유율을 확인할 수 있습니다.",
      pidLabel: "PID",
      uptimeLabel: "가동",
      idleLabel: "유휴",
      copyUrl: "복사",
      copiedUrl: "복사됨",
      settingsAction: "설정",
      startAction: "시작",
      unloadAction: "언로드",
      apiListenerLabel: "API :{port}",
      apiRunning: "수신 중",
      apiStopped: "중지됨",
      stateRunning: "추론 중",
      stateStarting: "로드 중",
      stateStopping: "언로드 중",
      stateStopped: "대기 중",
      stateFailed: "실패",
      stateCrashed: "비정상 종료",
    },
    console: {
      title: "실시간 로그 & 프로세스 터미널",
      targetSessionLabel: "터미널 대상 세션",
      pause: "일시정지",
      resume: "재개",
      pausedBadge: "일시정지됨",
      clear: "지우기",
      copy: "복사",
      copied: "복사됨",
      eventsHeader: "실시간 이벤트 로그 · 요청 처리량 및 상태 전이",
      eventsCount: "{count}건",
      terminalHeader: "프로세스 터미널 · stdout / stderr 원본",
      terminalStreamHint: "ANSI 정리 스트림",
      eventsLabel: "이벤트 로그",
      terminalLabel: "프로세스 터미널",
      previewTitle: "최근 로그",
      openLogs: "전체 로그 보기",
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
      modelRamLabel: "モデル RAM 使用量",
      modelRamHint: "読み込み済みモデルのプロセスが占有する常駐メモリ",
      gpuSelectLabel: "表示する GPU",
      gpuOptionLabel: "GPU {index} · {name}",
      threadsCount: "{count} スレッド",
      coresThreadsCount: "{cores} コア · {threads} スレッド",
      engineUtilHint: "アクティブ GPU エンジン最大値",
      gpuSensorUnavailable: "ライブ GPU センサー未対応",
      hostSensorUnavailable: "ライブシステムセンサー未取得",
      collectingSamples: "リソースサンプル収集中…",
      nowLabel: "現在",
      windowStartSeconds: "-{seconds}秒",
      windowMidSeconds: "-{seconds}秒",
      unavailable: "—",
    },
    throughput: {
      sectionTitle: "推論スループット · Prefill & Decode",
      prefillTitle: "Prefill",
      decodeTitle: "Decode",
      allLabel: "全体",
      selectedLabel: "選択",
      avgLabel: "平均",
      requestsCount: "{count}件",
      activeRequests: "実行 {count}",
      sendRequestEmpty: "チャットまたは API リクエスト送信後に速度推移が表示されます。",
      liveLegend: "実測値",
      avgLegend: "平均",
      nowLabel: "現在",
      windowStartSeconds: "-{seconds}秒",
      windowMidSeconds: "-{seconds}秒",
    },
    sessions: {
      title: "読み込み済みモデル",
      unloadAll: "すべてアンロード",
      loadModel: "モデルを読み込む",
      defaultBadge: "デフォルト",
      noModelSelected: "モデル未設定",
      prefillTag: "Prefill",
      decodeTag: "Decode",
      requestsShort: "件",
      emptyTitle: "アクティブなモデルセッションがありません",
      emptyDescription: "ローカルモデルを選択して起動すると、リアルタイムの速度とプロセス使用状況が表示されます。",
      pidLabel: "PID",
      uptimeLabel: "稼働",
      idleLabel: "待機",
      copyUrl: "コピー",
      copiedUrl: "コピー済み",
      settingsAction: "設定",
      startAction: "開始",
      unloadAction: "アンロード",
      apiListenerLabel: "API :{port}",
      apiRunning: "待機中",
      apiStopped: "停止",
      stateRunning: "実行中",
      stateStarting: "読み込み中",
      stateStopping: "アンロード中",
      stateStopped: "停止",
      stateFailed: "失敗",
      stateCrashed: "異常終了",
    },
    console: {
      title: "ライブイベント & プロセス端末",
      targetSessionLabel: "対象セッション",
      pause: "一時停止",
      resume: "再開",
      pausedBadge: "一時停止",
      clear: "クリア",
      copy: "コピー",
      copied: "コピー済み",
      eventsHeader: "イベントログ · 推論とライフサイクル",
      eventsCount: "{count}件",
      terminalHeader: "プロセス端末 · stdout / stderr",
      terminalStreamHint: "ANSI 整形済み",
      eventsLabel: "イベントログ",
      terminalLabel: "プロセス端末",
      previewTitle: "最近のログ",
      openLogs: "ログを開く",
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
      modelRamLabel: "模型 RAM 占用",
      modelRamHint: "已加载模型进程占用的常驻内存",
      gpuSelectLabel: "显示的 GPU",
      gpuOptionLabel: "GPU {index} · {name}",
      threadsCount: "{count} 线程",
      coresThreadsCount: "{cores} 核 · {threads} 线程",
      engineUtilHint: "活跃 GPU 引擎峰值",
      gpuSensorUnavailable: "实时 GPU 传感器不可用",
      hostSensorUnavailable: "实时系统传感器不可用",
      collectingSamples: "正在采集资源样本…",
      nowLabel: "当前",
      windowStartSeconds: "-{seconds}秒",
      windowMidSeconds: "-{seconds}秒",
      unavailable: "—",
    },
    throughput: {
      sectionTitle: "推理吞吐率 · Prefill & Decode",
      prefillTitle: "Prefill",
      decodeTitle: "Decode",
      allLabel: "总计",
      selectedLabel: "所选",
      avgLabel: "均值",
      requestsCount: "{count} 次",
      activeRequests: "运行 {count}",
      sendRequestEmpty: "发送对话或 API 请求后将显示速率趋势图。",
      liveLegend: "实时",
      avgLegend: "均值",
      nowLabel: "当前",
      windowStartSeconds: "-{seconds}秒",
      windowMidSeconds: "-{seconds}秒",
    },
    sessions: {
      title: "已加载模型",
      unloadAll: "全部卸载",
      loadModel: "加载模型",
      defaultBadge: "默认",
      noModelSelected: "未配置模型",
      prefillTag: "Prefill",
      decodeTag: "Decode",
      requestsShort: "请求",
      emptyTitle: "暂无活跃模型会话",
      emptyDescription: "选择或启动本地模型后，即可查看实时预填充/解码速率和进程资源占用。",
      pidLabel: "PID",
      uptimeLabel: "运行",
      idleLabel: "空闲",
      copyUrl: "复制",
      copiedUrl: "已复制",
      settingsAction: "设置",
      startAction: "启动",
      unloadAction: "卸载",
      apiListenerLabel: "API :{port}",
      apiRunning: "监听中",
      apiStopped: "已停止",
      stateRunning: "运行中",
      stateStarting: "加载中",
      stateStopping: "卸载中",
      stateStopped: "已停止",
      stateFailed: "失败",
      stateCrashed: "异常退出",
    },
    console: {
      title: "实时事件日志与进程终端",
      targetSessionLabel: "终端会话",
      pause: "暂停",
      resume: "恢复",
      pausedBadge: "已暂停",
      clear: "清空",
      copy: "复制",
      copied: "已复制",
      eventsHeader: "结构化事件日志 · 推理与生命周期",
      eventsCount: "{count}条",
      terminalHeader: "进程终端 · stdout / stderr",
      terminalStreamHint: "已移除 ANSI 转义",
      eventsLabel: "事件日志",
      terminalLabel: "进程终端",
      previewTitle: "最近日志",
      openLogs: "查看全部日志",
      emptyEvents: "尚无事件记录。",
      emptyTerminal: "当前会话暂无进程输出。",
    },
    snapshotErrorTitle: "无法刷新遥测快照",
    retry: "重试",
  },
};

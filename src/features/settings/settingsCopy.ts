export const closeToTrayText = {
  en: {
    label: "Close to system tray",
    description: "Closing the window hides AioLM in the system tray and leaves running servers up. Use the tray icon to bring the window back or to quit.",
    failed: "The system tray is unavailable, so this setting was not changed.",
  },
  ko: {
    label: "닫을 때 시스템 트레이로 이동",
    description: "창을 닫으면 AioLM이 시스템 트레이로 숨고 실행 중인 서버는 계속 동작합니다. 트레이 아이콘에서 창을 다시 열거나 종료할 수 있습니다.",
    failed: "시스템 트레이를 사용할 수 없어 설정을 변경하지 못했습니다.",
  },
  ja: {
    label: "閉じるときにシステムトレイへ",
    description: "ウィンドウを閉じるとAioLMはシステムトレイに隠れ、実行中のサーバーはそのまま動きます。トレイアイコンからウィンドウを戻すか終了できます。",
    failed: "システムトレイを利用できないため、設定を変更できませんでした。",
  },
  zh: {
    label: "关闭时最小化到系统托盘",
    description: "关闭窗口后AioLM会隐藏到系统托盘，正在运行的服务器继续运行。可通过托盘图标恢复窗口或退出。",
    failed: "系统托盘不可用，设置未更改。",
  },
} as const;

export const launchAtLoginText = {
  en: {
    label: "Start when the computer starts",
    description: "Start AioLM in the system tray, without opening the window, when you sign in to this computer.",
    failed: "The startup registration could not be changed.",
  },
  ko: {
    label: "컴퓨터 켤 때 자동으로 시작",
    description: "이 컴퓨터에 로그인하면 창을 열지 않고 시스템 트레이에 숨긴 채 AioLM을 자동으로 시작합니다.",
    failed: "시작 프로그램 등록을 변경하지 못했습니다.",
  },
  ja: {
    label: "コンピューター起動時に自動で開始",
    description: "このコンピューターにサインインすると、ウィンドウを開かずにシステムトレイに隠した状態でAioLMを自動起動します。",
    failed: "スタートアップ登録を変更できませんでした。",
  },
  zh: {
    label: "开机时自动启动",
    description: "登录此计算机时自动启动AioLM，不打开窗口，直接隐藏到系统托盘。",
    failed: "无法更改开机启动设置。",
  },
} as const;

export const startApiOnLaunchText = {
  en: {
    label: "Start API server on app launch",
    description: "Start the local API server on the saved port when AioLM opens, even if no model is loaded yet.",
    failed: "The setting could not be saved.",
  },
  ko: {
    label: "앱 시작 시 API 서버 시작",
    description: "AioLM이 열리면 모델이 아직 로드되지 않았더라도 저장된 포트로 로컬 API 서버를 시작합니다.",
    failed: "설정을 저장하지 못했습니다.",
  },
  ja: {
    label: "起動時にAPIサーバーを開始",
    description: "AioLMを開くと、モデルがまだ読み込まれていなくても保存済みのポートでローカルAPIサーバーを開始します。",
    failed: "設定を保存できませんでした。",
  },
  zh: {
    label: "应用启动时启动API服务器",
    description: "打开AioLM时，即使尚未加载模型，也会在已保存的端口上启动本地API服务器。",
    failed: "无法保存设置。",
  },
} as const;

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

/** The approval mode projects added from now on hand their new chats. */
export const newProjectModeText = {
  en: {
    label: "Approvals for new projects",
    description: "Whether the model asks before it edits files or runs commands in chats of projects you add from now on. Projects you already added keep theirs; change them in the project's menu. Full access is only turned on per chat, under the message box.",
  },
  ko: {
    label: "새 프로젝트의 파일 작업 승인",
    description: "앞으로 추가하는 프로젝트의 채팅에서 모델이 파일을 고치거나 명령을 실행하기 전에 물어볼지 정합니다. 이미 추가한 프로젝트는 바뀌지 않으며 프로젝트 메뉴에서 따로 바꿀 수 있습니다. 전체 허용은 채팅마다 입력창 아래에서만 켤 수 있습니다.",
  },
  ja: {
    label: "新しいプロジェクトのファイル操作の承認",
    description: "これから追加するプロジェクトのチャットで、モデルがファイルを変更したりコマンドを実行したりする前に確認するかを決めます。追加済みのプロジェクトは変わらず、プロジェクトのメニューで個別に変更できます。フルアクセスはチャットごとに入力欄の下でのみオンにできます。",
  },
  zh: {
    label: "新项目的文件操作审批",
    description: "决定今后添加的项目中的聊天里，模型修改文件或运行命令前是否先询问。已添加的项目不受影响，可在项目菜单中单独更改。完全访问只能在每个聊天的输入框下方开启。",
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

/**
 * Resetting returns the preferences the interface stores for itself to their
 * defaults. Settings held in the backend configuration, the operating system,
 * or files on disk stay as they are, and the description names them.
 */
export const resetText = {
  en: {
    description: "Returns language, theme, display, chat, personalization choices, notifications, and \"Load model on app launch\" to their defaults. Engine profiles, the startup setup, conversations and their instructions, personal instruction files, and the login, API server, tray, and new project approval settings are kept.",
    confirmTitle: "Reset app preferences?",
  },
  ko: {
    description: "언어, 테마, 화면, 채팅, 개인화 선택, 알림과 '앱 시작 시 모델 로드'를 기본값으로 되돌립니다. 엔진 프로필, 시작 구성, 대화와 대화 지침, 개인화 지침 파일, 컴퓨터 시작·API 서버·트레이·새 프로젝트 승인 설정은 유지합니다.",
    confirmTitle: "앱 환경설정을 초기화할까요?",
  },
  ja: {
    description: "言語、テーマ、画面、チャット、個人設定の選択、通知、「起動時にモデルを読み込む」を既定値に戻します。エンジンプロファイル、起動構成、会話と会話指示、個人設定の指示ファイル、自動起動・APIサーバー・トレイ・新しいプロジェクトの承認の設定は保持します。",
    confirmTitle: "アプリ環境設定をリセットしますか？",
  },
  zh: {
    description: "将语言、主题、显示、聊天、个性化选择、通知和“应用启动时加载模型”恢复为默认值。引擎配置、启动配置、对话及对话指令、个性化指令文件，以及开机启动、API服务器、托盘和新项目审批设置均会保留。",
    confirmTitle: "重置应用偏好？",
  },
} as const;

export const autoStartTargetText = {
  en: {
    empty: "No startup model is configured yet. Choose a setup here to load a model automatically when the app opens.",
    missingWarning: "Select both a runtime and a model before enabling auto-load on launch.",
    modelLabel: "Model",
    runtimeLabel: "Runtime",
    profileLabel: "Profile",
    notSet: "Not set",
    configure: "Configure",
    change: "Change",
    clear: "Clear",
    clearFailed: "The startup setup could not be cleared.",
  },
  ko: {
    empty: "설정된 시작 구성이 없습니다. 앱을 열 때 자동으로 로드할 모델을 여기에서 설정하세요.",
    missingWarning: "자동 로드가 동작하려면 런타임과 모델이 모두 설정되어 있어야 합니다.",
    modelLabel: "모델",
    runtimeLabel: "런타임",
    profileLabel: "프로필",
    notSet: "설정되지 않음",
    configure: "구성 설정",
    change: "구성 변경",
    clear: "초기화",
    clearFailed: "시작 구성을 초기화하지 못했습니다.",
  },
  ja: {
    empty: "起動時の構成はまだ設定されていません。アプリの起動時に自動で読み込むモデルをここで設定してください。",
    missingWarning: "起動時の自動読み込みを行うには、ランタイムとモデルの両方を設定してください。",
    modelLabel: "モデル",
    runtimeLabel: "ランタイム",
    profileLabel: "プロファイル",
    notSet: "未設定",
    configure: "構成を設定",
    change: "構成を変更",
    clear: "クリア",
    clearFailed: "起動構成をクリアできませんでした。",
  },
  zh: {
    empty: "尚未配置启动模型。请在此设置应用启动时自动加载的模型。",
    missingWarning: "若要在启动时自动加载，请同时配置运行时和模型。",
    modelLabel: "模型",
    runtimeLabel: "运行时",
    profileLabel: "预设",
    notSet: "未设置",
    configure: "设置配置",
    change: "更改配置",
    clear: "清除",
    clearFailed: "无法清除启动配置。",
  },
} as const;

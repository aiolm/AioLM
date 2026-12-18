import type { Locale } from "../i18nCatalog";

/** Copy for the typography and notification preferences in Settings. */
export interface PreferenceCopy {
  appFont: string; appFontDesc: string;
  fontDefault: string; fontSystem: string; fontSerif: string;
  fontPreview: string; fontPreviewSpecimen: string; fontPreviewText: string;
  lineSpacing: string; lineSpacingDesc: string;
  lineSpacingCompact: string; lineSpacingNormal: string; lineSpacingRelaxed: string;
  lineSpacingPreview: string; lineSpacingPreviewQuestion: string; lineSpacingPreviewText: string;
  busySubmit: string; busySubmitDesc: string; busySubmitQueue: string; busySubmitSteer: string;
  expandReasoning: string; expandReasoningDesc: string;
  autoCompact: string; autoCompactDesc: string;
  autoTitle: string; autoTitleDesc: string;
  toolRoundLimit: string; toolRoundLimitDesc: string;
  toolRoundLimit25: string; toolRoundLimit50: string; toolRoundLimit100: string; toolRoundLimitUnlimited: string;
  notifications: string;
  permission: string; permissionDesc: string;
  statusChecking: string; statusGranted: string; statusDenied: string; statusDefault: string; statusUnavailable: string;
  allow: string; checkAgain: string; sendTest: string;
  deniedHelp: string; unavailableHelp: string; windowsHelp: string;
  testSent: string; testNotAllowed: string; testFailed: string; requestFailed: string;
  chatCategory: string; chatCategoryDesc: string;
  downloadsCategory: string; downloadsCategoryDesc: string;
  benchmarkCategory: string; benchmarkCategoryDesc: string;
  resetNotifications: string;
}

export const preferenceText: Record<Locale, PreferenceCopy> = {
  en: {
    appFont: "App font", appFontDesc: "Typeface for interface text and chat.",
    fontDefault: "AioLM default", fontSystem: "System sans-serif", fontSerif: "Serif",
    fontPreview: "Font preview", fontPreviewSpecimen: "Aa Bb Gg Qq", fontPreviewText: "The quick brown fox jumps over the lazy dog. 0123456789",
    lineSpacing: "Chat line spacing", lineSpacingDesc: "Space between lines in messages and reasoning. Code keeps its layout.",
    lineSpacingCompact: "Compact", lineSpacingNormal: "Normal", lineSpacingRelaxed: "Relaxed",
    lineSpacingPreview: "Line spacing preview", lineSpacingPreviewQuestion: "How will replies look?",
    lineSpacingPreviewText: "This reply is shown at the same size as a real chat message. Longer answers wrap across several lines, so compact spacing fits more on screen while relaxed spacing makes each line easier to follow. Pick another spacing above and this preview changes right away.",
    busySubmit: "While a reply is running", busySubmitDesc: "What Enter does when you send another message before the current reply finishes. The other choice stays available as a button and with Alt+Enter.",
    busySubmitQueue: "Queue the message", busySubmitSteer: "Stop the reply and send now",
    expandReasoning: "Expand thinking automatically", expandReasoningDesc: "Show the model's thinking open in every reply, including while it is being generated. You can still collapse each one.",
    autoCompact: "Summarize long conversations", autoCompactDesc: "When a conversation no longer fits the model's context window, the model first summarizes earlier messages and later requests send that summary in their place. Every message stays on screen. Off: the oldest messages are left out instead.",
    autoTitle: "Generate chat titles automatically", autoTitleDesc: "After the first reply finishes, ask the model for a short title for the conversation. Off: the first message is used as the title.",
    toolRoundLimit: "Tool rounds before pausing", toolRoundLimitDesc: "How many tool rounds one reply runs before pausing so you can continue with full context or have the model summarize and finish. Detected loops still pause earlier.",
    toolRoundLimit25: "25 rounds", toolRoundLimit50: "50 rounds", toolRoundLimit100: "100 rounds", toolRoundLimitUnlimited: "Unlimited",
    notifications: "Notifications",
    permission: "System notifications", permissionDesc: "The status shows whether AioLM can submit notification requests. Your system may ask for permission on the first notification, including a test, and controls whether alerts appear.",
    statusChecking: "Checking…", statusGranted: "Ready to send", statusDenied: "Blocked", statusDefault: "Not allowed yet", statusUnavailable: "Unavailable",
    allow: "Allow notifications", checkAgain: "Check again", sendTest: "Send test notification",
    deniedHelp: "Notifications are blocked for AioLM. Allow them in your system notification settings, then check again.",
    unavailableHelp: "System notifications work in the AioLM desktop app. Your choices below are saved and apply there.",
    windowsHelp: "On Windows, alerts appear only from the installed app.",
    testSent: "Test notification submitted to the system. Check any system permission prompt or notification settings if no alert appears.",
    testNotAllowed: "No test notification was submitted. Check your system notification settings and try again.",
    testFailed: "The test notification could not be sent.",
    requestFailed: "Notification permission could not be requested.",
    chatCategory: "Chat responses", chatCategoryDesc: "Notify when a chat response finishes.",
    downloadsCategory: "Downloads", downloadsCategoryDesc: "Notify when a model download or runtime installation completes.",
    benchmarkCategory: "Benchmarks", benchmarkCategoryDesc: "Notify when a benchmark run finishes.",
    resetNotifications: "Reset notifications",
  },
  ko: {
    appFont: "앱 글꼴", appFontDesc: "인터페이스와 채팅에 쓰는 글꼴입니다.",
    fontDefault: "AioLM 기본", fontSystem: "시스템 산세리프", fontSerif: "세리프",
    fontPreview: "글꼴 미리보기", fontPreviewSpecimen: "가나다라 Aa Bb", fontPreviewText: "다람쥐 헌 쳇바퀴에 타고파. The quick brown fox 0123456789",
    lineSpacing: "채팅 줄 간격", lineSpacingDesc: "메시지와 추론 과정의 줄 사이 간격입니다. 코드는 원래 배치를 유지합니다.",
    lineSpacingCompact: "좁게", lineSpacingNormal: "보통", lineSpacingRelaxed: "넓게",
    lineSpacingPreview: "줄 간격 미리보기", lineSpacingPreviewQuestion: "답변은 어떻게 보이나요?",
    lineSpacingPreviewText: "이 답변은 실제 채팅 메시지와 같은 크기로 표시됩니다. 긴 답변은 여러 줄로 이어지므로, 줄 간격이 좁으면 한 화면에 더 많은 내용이 들어오고 넓으면 줄을 따라 읽기가 편해집니다. 위에서 다른 간격을 고르면 이 미리보기가 바로 바뀝니다.",
    busySubmit: "응답 생성 중 전송", busySubmitDesc: "현재 응답이 끝나기 전에 다음 메시지를 보낼 때 Enter가 하는 동작입니다. 다른 동작도 버튼과 Alt+Enter로 언제든 선택할 수 있습니다.",
    busySubmitQueue: "대기열에 추가", busySubmitSteer: "응답을 중지하고 즉시 전송",
    expandReasoning: "생각 과정 자동 펼치기", expandReasoningDesc: "생성 중인 응답을 포함해 모든 응답의 생각 과정을 펼친 상태로 보여 줍니다. 각 항목은 직접 접을 수 있습니다.",
    autoCompact: "긴 대화 요약", autoCompactDesc: "대화가 모델의 컨텍스트 창에 더 들어가지 않으면 모델이 먼저 앞부분을 요약하고, 이후 요청에는 그 요약을 대신 보냅니다. 메시지는 모두 화면에 남습니다. 끄면 가장 오래된 메시지를 빼고 보냅니다.",
    autoTitle: "채팅 제목 자동 생성", autoTitleDesc: "첫 응답이 끝나면 모델이 대화 내용을 바탕으로 짧은 제목을 자동으로 짓습니다. 끄면 첫 메시지가 제목으로 사용됩니다.",
    toolRoundLimit: "도구 호출 일시 정지 기준", toolRoundLimitDesc: "한 응답에서 도구를 몇 라운드 실행한 뒤 일시 정지하고 계속할지 정리할지 물을지 정합니다. 반복 루프가 감지되면 그보다 먼저 멈춥니다.",
    toolRoundLimit25: "25라운드", toolRoundLimit50: "50라운드", toolRoundLimit100: "100라운드", toolRoundLimitUnlimited: "무제한",
    notifications: "알림",
    permission: "시스템 알림", permissionDesc: "이 상태는 AioLM이 알림 전송을 요청할 수 있는지를 나타냅니다. 시스템이 테스트를 포함한 첫 알림에서 권한을 물을 수 있으며, 실제 표시 여부는 시스템 알림 설정에서 결정됩니다.",
    statusChecking: "확인 중…", statusGranted: "전송 가능", statusDenied: "차단됨", statusDefault: "아직 허용 안 됨", statusUnavailable: "사용할 수 없음",
    allow: "알림 허용", checkAgain: "다시 확인", sendTest: "테스트 알림 보내기",
    deniedHelp: "AioLM 알림이 차단되어 있습니다. 시스템 알림 설정에서 허용한 뒤 다시 확인하세요.",
    unavailableHelp: "시스템 알림은 AioLM 데스크톱 앱에서 동작합니다. 아래 선택은 저장되어 앱에서 적용됩니다.",
    windowsHelp: "Windows에서는 설치된 앱에서만 알림이 표시됩니다.",
    testSent: "시스템에 테스트 알림 전송을 요청했습니다. 알림이 보이지 않으면 시스템 권한 승인 창이나 알림 설정을 확인하세요.",
    testNotAllowed: "테스트 알림 전송을 요청하지 못했습니다. 시스템 알림 설정을 확인하고 다시 시도하세요.",
    testFailed: "테스트 알림을 보내지 못했습니다.",
    requestFailed: "알림 권한을 요청하지 못했습니다.",
    chatCategory: "채팅 응답", chatCategoryDesc: "채팅 응답이 끝나면 알립니다.",
    downloadsCategory: "다운로드", downloadsCategoryDesc: "모델 다운로드나 런타임 설치가 완료되면 알립니다.",
    benchmarkCategory: "벤치마크", benchmarkCategoryDesc: "벤치마크 실행이 끝나면 알립니다.",
    resetNotifications: "알림 초기화",
  },
  ja: {
    appFont: "アプリのフォント", appFontDesc: "インターフェースとチャットに使う書体です。",
    fontDefault: "AioLM 標準", fontSystem: "システムのゴシック体", fontSerif: "明朝・セリフ体",
    fontPreview: "フォントのプレビュー", fontPreviewSpecimen: "あア永 Aa Bb", fontPreviewText: "いろはにほへと ちりぬるを。The quick brown fox 0123456789",
    lineSpacing: "チャットの行間", lineSpacingDesc: "メッセージと推論の行の間隔です。コードは元のレイアウトを保ちます。",
    lineSpacingCompact: "狭い", lineSpacingNormal: "標準", lineSpacingRelaxed: "広い",
    lineSpacingPreview: "行間のプレビュー", lineSpacingPreviewQuestion: "回答はどう見えますか?",
    lineSpacingPreviewText: "この回答は実際のチャットメッセージと同じ大きさで表示されます。長い回答は複数行にわたるため、行間を狭くすると一度に多くの内容が見え、広くすると行を追って読みやすくなります。上で別の行間を選ぶと、このプレビューがすぐに変わります。",
    busySubmit: "応答の生成中に送信", busySubmitDesc: "現在の応答が終わる前に次のメッセージを送るときの Enter の動作です。もう一方の動作もボタンと Alt+Enter でいつでも選べます。",
    busySubmitQueue: "キューに追加", busySubmitSteer: "応答を停止して今すぐ送信",
    expandReasoning: "思考過程を自動で展開", expandReasoningDesc: "生成中の応答を含め、すべての応答の思考過程を開いた状態で表示します。個別に折りたたむこともできます。",
    autoCompact: "長い会話を要約", autoCompactDesc: "会話がモデルのコンテキストウィンドウに収まらなくなると、モデルがまず前半を要約し、以降のリクエストではその要約を代わりに送ります。メッセージはすべて画面に残ります。オフにすると最も古いメッセージを除いて送ります。",
    autoTitle: "チャットタイトルを自動生成", autoTitleDesc: "最初の応答が終わると、モデルが会話内容から短いタイトルを自動で付けます。オフにすると最初のメッセージがタイトルになります。",
    toolRoundLimit: "ツール呼び出しの一時停止基準", toolRoundLimitDesc: "1 つの応答でツールを何ラウンド実行したら一時停止し、続行するかまとめるかを確認するかを決めます。ループを検出した場合はそれより前に一時停止します。",
    toolRoundLimit25: "25 ラウンド", toolRoundLimit50: "50 ラウンド", toolRoundLimit100: "100 ラウンド", toolRoundLimitUnlimited: "無制限",
    notifications: "通知",
    permission: "システム通知", permissionDesc: "この状態は、AioLMが通知の送信を依頼できるかを示します。テストを含む最初の通知でシステムが許可を求める場合があり、表示されるかどうかはシステムの通知設定で決まります。",
    statusChecking: "確認中…", statusGranted: "送信可能", statusDenied: "ブロック中", statusDefault: "未許可", statusUnavailable: "利用不可",
    allow: "通知を許可", checkAgain: "再確認", sendTest: "テスト通知を送信",
    deniedHelp: "AioLMの通知はブロックされています。システムの通知設定で許可してから、再確認してください。",
    unavailableHelp: "システム通知はAioLMデスクトップアプリで動作します。以下の選択は保存され、アプリで適用されます。",
    windowsHelp: "Windowsでは、インストールしたアプリからのみ通知が表示されます。",
    testSent: "システムにテスト通知の送信を依頼しました。通知が表示されない場合は、システムの許可確認画面や通知設定を確認してください。",
    testNotAllowed: "テスト通知の送信を依頼できませんでした。システムの通知設定を確認して再試行してください。",
    testFailed: "テスト通知を送信できませんでした。",
    requestFailed: "通知の権限を要求できませんでした。",
    chatCategory: "チャットの応答", chatCategoryDesc: "チャットの応答が完了したら通知します。",
    downloadsCategory: "ダウンロード", downloadsCategoryDesc: "モデルのダウンロードやランタイムのインストールが完了したら通知します。",
    benchmarkCategory: "ベンチマーク", benchmarkCategoryDesc: "ベンチマークの実行が完了したら通知します。",
    resetNotifications: "通知をリセット",
  },
  zh: {
    appFont: "应用字体", appFontDesc: "界面文字和聊天使用的字体。",
    fontDefault: "AioLM 默认", fontSystem: "系统无衬线", fontSerif: "衬线",
    fontPreview: "字体预览", fontPreviewSpecimen: "汉字永 Aa Bb", fontPreviewText: "本地模型的回答显示在这里。The quick brown fox 0123456789",
    lineSpacing: "聊天行距", lineSpacingDesc: "消息和推理过程的行间距。代码保持原有排版。",
    lineSpacingCompact: "紧凑", lineSpacingNormal: "标准", lineSpacingRelaxed: "宽松",
    lineSpacingPreview: "行距预览", lineSpacingPreviewQuestion: "回答看起来怎么样？",
    lineSpacingPreviewText: "这条回答以与实际聊天消息相同的字号显示。较长的回答会跨越多行，行距紧凑时一屏能显示更多内容，宽松时更便于逐行阅读。在上方选择其他行距，此预览会立即更新。",
    busySubmit: "回复生成期间发送", busySubmitDesc: "在当前回复结束前发送下一条消息时 Enter 的行为。另一种行为也可随时通过按钮和 Alt+Enter 选择。",
    busySubmitQueue: "加入队列", busySubmitSteer: "停止回复并立即发送",
    expandReasoning: "自动展开思考过程", expandReasoningDesc: "以展开状态显示所有回复（包括正在生成的回复）的思考过程。仍可单独折叠每一项。",
    autoCompact: "总结较长的对话", autoCompactDesc: "当对话超出模型的上下文窗口时，模型会先总结前面的消息，之后的请求改为发送该总结。所有消息仍显示在屏幕上。关闭后则省略最早的消息。",
    autoTitle: "自动生成聊天标题", autoTitleDesc: "首条回复完成后，让模型根据对话内容自动生成简短标题。关闭后将使用首条消息作为标题。",
    toolRoundLimit: "工具调用暂停间隔", toolRoundLimitDesc: "一次回复中运行多少轮工具调用后暂停，由你决定保留上下文继续还是让模型总结收尾。检测到循环时仍会提前暂停。",
    toolRoundLimit25: "25 轮", toolRoundLimit50: "50 轮", toolRoundLimit100: "100 轮", toolRoundLimitUnlimited: "不限制",
    notifications: "通知",
    permission: "系统通知", permissionDesc: "此状态表示 AioLM 是否可以提交通知请求。系统可能在首次通知（包括测试通知）时请求权限，是否显示提醒由系统通知设置决定。",
    statusChecking: "正在检查…", statusGranted: "可发送", statusDenied: "已阻止", statusDefault: "尚未允许", statusUnavailable: "不可用",
    allow: "允许通知", checkAgain: "重新检查", sendTest: "发送测试通知",
    deniedHelp: "AioLM 的通知已被阻止。请在系统通知设置中允许后重新检查。",
    unavailableHelp: "系统通知在 AioLM 桌面应用中可用。下面的选择会被保存，并在应用中生效。",
    windowsHelp: "在 Windows 上，只有已安装的应用才会显示通知。",
    testSent: "已向系统提交测试通知。如果没有看到提醒，请查看系统权限提示或通知设置。",
    testNotAllowed: "未提交测试通知。请检查系统通知设置后重试。",
    testFailed: "无法发送测试通知。",
    requestFailed: "无法请求通知权限。",
    chatCategory: "聊天回复", chatCategoryDesc: "聊天回复完成时通知。",
    downloadsCategory: "下载", downloadsCategoryDesc: "模型下载或运行时安装完成时通知。",
    benchmarkCategory: "基准测试", benchmarkCategoryDesc: "基准测试运行完成时通知。",
    resetNotifications: "重置通知",
  },
};

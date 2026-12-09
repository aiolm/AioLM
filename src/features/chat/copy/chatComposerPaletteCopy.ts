import type { Locale } from "../../../shared/i18n/i18nCatalog";

export interface ChatComposerPaletteCopy {
  slashLabel: string;
  mcpLabel: string;
  skillLabel: string;
  mentionLabel: string;
  modelLabel: string;
  noMatchingCommands: string;
  noMatchingContext: string;
  noMatchingModels: string;
  noMatchingPaths: string;
  noArgsCommandNotice: string;
  unknownCommandNotice: string;
  attachFileToken: string;
  attachFileDesc: string;
  mcpNotLoaded: string;
  skillsSelectedCount: string;
  filterMcpPlaceholder: string;
  filterSkillsPlaceholder: string;
  filterModelPlaceholder: string;
  footerSlash: string;
  footerSlashInvalid: string;
  footerMention: string;
  footerPath: string;
  footerMcp: string;
  footerSkills: string;
  footerModel: string;
  conversationCopied: string;
  compacting: string;
  compactedNotice: string;
  compactMarker: string;
  compactNeedMessages: string;
  compactEmpty: string;
  compactFocusHint: string;
  commands: {
    mcp: { title: string; description: string; keywords: string };
    skill: { title: string; description: string; keywords: string };
    model: { title: string; description: string; keywords: string };
    attach: { title: string; description: string; keywords: string };
    new: { title: string; description: string; keywords: string };
    retry: { title: string; description: string; keywords: string };
    regenerate: { title: string; description: string; keywords: string };
    continue: { title: string; description: string; keywords: string };
    settings: { title: string; description: string; keywords: string };
    copy: { title: string; description: string; keywords: string };
    compact: { title: string; description: string; keywords: string };
  };
}

export const chatComposerPaletteCopy: Record<Locale, ChatComposerPaletteCopy> = {
  en: {
    slashLabel: "Chat commands",
    mcpLabel: "MCP tools",
    skillLabel: "Skills",
    mentionLabel: "Files and context",
    modelLabel: "Model session",
    noMatchingCommands: "No matching commands.",
    noMatchingContext: "No matching files or attachments.",
    noMatchingModels: "No matching models.",
    noMatchingPaths: "No matching files or folders.",
    noArgsCommandNotice: "{command} does not take arguments. Remove extra text to run it, or press Esc to send as text.",
    unknownCommandNotice: "Unknown command: {command}. Press Esc to send as text.",
    attachFileToken: "@file…",
    attachFileDesc: "Pick a local file to attach",
    mcpNotLoaded: "Not loaded",
    skillsSelectedCount: "{count} selected",
    filterMcpPlaceholder: "Filter MCP tools…",
    filterSkillsPlaceholder: "Filter skills…",
    filterModelPlaceholder: "Filter models…",
    footerSlash: "↑↓ move · Tab/Click complete · Enter run · Esc close",
    footerSlashInvalid: "Backspace edit · Esc send as text",
    footerMention: "↑↓ move · Tab/Enter attach · Esc close",
    footerPath: "↑↓ move · Tab/Enter open folder or attach · Esc close",
    footerMcp: "Type to filter · ↑↓ move · Tab/Enter toggle · Esc close",
    footerSkills: "Type to filter · ↑↓ move · Tab/Enter toggle · Esc close",
    footerModel: "Type to filter · ↑↓ move · Tab/Enter select · Esc close",
    conversationCopied: "Conversation copied as Markdown.",
    compacting: "Compacting conversation…",
    compactedNotice: "Compacted {count} messages into a summary.",
    compactMarker: "Compacted {count} earlier messages",
    compactNeedMessages: "Send at least one message exchange before compacting.",
    compactEmpty: "The model returned an empty summary, so the conversation was left unchanged.",
    compactFocusHint: "Optional focus: /compact <topic>",
    commands: {
      mcp: {
        title: "/mcp",
        description: "Browse and toggle MCP server tools",
        keywords: "mcp tools server load select clear 도구 서버",
      },
      skill: {
        title: "/skills",
        description: "Browse and toggle local skills",
        keywords: "skill skills agents aiolm 스킬",
      },
      model: {
        title: "/model",
        description: "Switch the active chat model session",
        keywords: "model session switch 모델 세션 변경",
      },
      attach: {
        title: "/attach",
        description: "Pick a document, image, audio, or video file to attach",
        keywords: "attach file upload document image audio video 첨부 파일",
      },
      new: {
        title: "/new",
        description: "Start a new conversation",
        keywords: "new chat thread clear reset 새 대화",
      },
      retry: {
        title: "/retry",
        description: "Retry the last unfinished message",
        keywords: "retry resend failed stopped 재시도",
      },
      regenerate: {
        title: "/regenerate",
        description: "Regenerate the last assistant response",
        keywords: "regenerate redo 다시 생성 재생성",
      },
      continue: {
        title: "/continue",
        description: "Continue the truncated assistant response",
        keywords: "continue more 이어서 계속",
      },
      settings: {
        title: "/settings",
        description: "Open conversation settings (title, system prompt, media)",
        keywords: "settings config prompt title embedding audio video 설정 프롬프트 제목",
      },
      copy: {
        title: "/copy",
        description: "Copy the current conversation to clipboard as Markdown",
        keywords: "copy export markdown clipboard 복사 내보내기 마크다운",
      },
      compact: {
        title: "/compact",
        description: "Summarize earlier messages into a concise checkpoint (/compact [focus])",
        keywords: "compact summarize compress summary context 압축 요약 정리",
      },
    },
  },
  ko: {
    slashLabel: "채팅 명령",
    mcpLabel: "MCP 도구",
    skillLabel: "스킬",
    mentionLabel: "파일 및 컨텍스트",
    modelLabel: "모델 세션",
    noMatchingCommands: "일치하는 명령이 없습니다.",
    noMatchingContext: "일치하는 파일이나 첨부 항목이 없습니다.",
    noMatchingModels: "일치하는 모델이 없습니다.",
    noMatchingPaths: "일치하는 파일이나 폴더가 없습니다.",
    noArgsCommandNotice: "{command} 명령은 인자를 받지 않습니다. 뒤 텍스트를 지워 실행하거나 Esc로 일반 텍스트로 보내세요.",
    unknownCommandNotice: "알 수 없는 명령입니다: {command}. 일반 텍스트로 보내려면 Esc를 누르세요.",
    attachFileToken: "@file…",
    attachFileDesc: "로컬 파일을 선택해 첨부",
    mcpNotLoaded: "불러오지 않음",
    skillsSelectedCount: "{count}개 선택됨",
    filterMcpPlaceholder: "MCP 도구 필터링…",
    filterSkillsPlaceholder: "스킬 필터링…",
    filterModelPlaceholder: "모델 필터링…",
    footerSlash: "↑↓ 이동 · Tab/클릭 완성 · Enter 실행 · Esc 닫기",
    footerSlashInvalid: "Backspace 수정 · Esc 일반 텍스트로 전송",
    footerMention: "↑↓ 이동 · Tab/Enter 첨부 · Esc 닫기",
    footerPath: "↑↓ 이동 · Tab/Enter 폴더 열기/첨부 · Esc 닫기",
    footerMcp: "입력으로 필터 · ↑↓ 이동 · Tab/Enter 전환 · Esc 닫기",
    footerSkills: "입력으로 필터 · ↑↓ 이동 · Tab/Enter 전환 · Esc 닫기",
    footerModel: "입력으로 필터 · ↑↓ 이동 · Tab/Enter 선택 · Esc 닫기",
    conversationCopied: "대화를 Markdown으로 복사했습니다.",
    compacting: "대화 요약 압축 중…",
    compactedNotice: "이전 메시지 {count}개를 요약으로 압축했습니다.",
    compactMarker: "이전 메시지 {count}개 요약",
    compactNeedMessages: "압축할 대화 내용이 아직 부족합니다.",
    compactEmpty: "모델이 빈 요약을 반환해 기존 대화를 그대로 유지했습니다.",
    compactFocusHint: "초점 지정: /compact <주제>",
    commands: {
      mcp: {
        title: "/mcp",
        description: "MCP 서버 도구를 찾아 전환합니다",
        keywords: "mcp tools server load select clear 도구 서버 불러오기",
      },
      skill: {
        title: "/skills",
        description: "로컬 스킬을 찾아 전환합니다",
        keywords: "skill skills agents aiolm 스킬",
      },
      model: {
        title: "/model",
        description: "사용 중인 채팅 모델 세션 변경",
        keywords: "model session switch 모델 세션 변경",
      },
      attach: {
        title: "/attach",
        description: "문서, 이미지, 오디오, 비디오 파일을 선택해 첨부",
        keywords: "attach file upload document image 첨부 파일 업로드 문서 이미지",
      },
      new: {
        title: "/new",
        description: "새 대화를 시작합니다",
        keywords: "new chat thread clear reset 새 대화 새로",
      },
      retry: {
        title: "/retry",
        description: "완료되지 않은 마지막 메시지를 다시 시도합니다",
        keywords: "retry resend failed stopped 재시도 다시 시도",
      },
      regenerate: {
        title: "/regenerate",
        description: "마지막 어시스턴트 응답을 다시 생성합니다",
        keywords: "regenerate redo 다시 생성 재생성",
      },
      continue: {
        title: "/continue",
        description: "길어서 멈춘 마지막 응답을 이어서 생성합니다",
        keywords: "continue more 이어서 계속 생성",
      },
      settings: {
        title: "/settings",
        description: "대화 설정(제목, 시스템 프롬프트, 임베딩·미디어)을 엽니다",
        keywords: "settings config prompt title embedding audio video 설정 프롬프트 제목",
      },
      copy: {
        title: "/copy",
        description: "현재 대화를 Markdown 형식으로 클립보드에 복사합니다",
        keywords: "copy export markdown clipboard 복사 내보내기 마크다운",
      },
      compact: {
        title: "/compact",
        description: "지금까지의 대화를 핵심 요약으로 압축합니다 (/compact [초점])",
        keywords: "compact summarize compress summary context 압축 요약 정리 컨텍스트",
      },
    },
  },
  ja: {
    slashLabel: "チャットコマンド",
    mcpLabel: "MCP ツール",
    skillLabel: "スキル",
    mentionLabel: "ファイルとコンテキスト",
    modelLabel: "モデルセッション",
    noMatchingCommands: "一致するコマンドはありません。",
    noMatchingContext: "一致するファイルや添付項目はありません。",
    noMatchingModels: "一致するモデルはありません。",
    noMatchingPaths: "一致するファイルやフォルダーはありません。",
    noArgsCommandNotice: "{command} は引数を取りません。後ろの文字を消して実行するか、Esc で通常テキストとして送信してください。",
    unknownCommandNotice: "不明なコマンドです: {command}。通常テキストとして送信するには Esc を押してください。",
    attachFileToken: "@file…",
    attachFileDesc: "ローカルファイルを選択して添付",
    mcpNotLoaded: "未読み込み",
    skillsSelectedCount: "{count} 件選択中",
    filterMcpPlaceholder: "MCP ツールを絞り込み…",
    filterSkillsPlaceholder: "スキルを絞り込み…",
    filterModelPlaceholder: "モデルを絞り込み…",
    footerSlash: "↑↓ 移動 · Tab/クリック 補完 · Enter 実行 · Esc 閉じる",
    footerSlashInvalid: "Backspace 編集 · Esc 通常テキストとして送信",
    footerMention: "↑↓ 移動 · Tab/Enter 添付 · Esc 閉じる",
    footerPath: "↑↓ 移動 · Tab/Enter フォルダーを開く/添付 · Esc 閉じる",
    footerMcp: "入力で絞り込み · ↑↓ 移動 · Tab/Enter 切替 · Esc 閉じる",
    footerSkills: "入力で絞り込み · ↑↓ 移動 · Tab/Enter 切替 · Esc 閉じる",
    footerModel: "入力で絞り込み · ↑↓ 移動 · Tab/Enter 選択 · Esc 閉じる",
    conversationCopied: "会話を Markdown としてコピーしました。",
    compacting: "会話を要約圧縮中…",
    compactedNotice: "{count} 件のメッセージを要約に圧縮しました。",
    compactMarker: "以前の {count} 件のメッセージを要約",
    compactNeedMessages: "圧縮する前に少なくとも1往復の会話が必要です。",
    compactEmpty: "空の要約が返されたため、会話はそのまま保持されました。",
    compactFocusHint: "焦点指定: /compact <トピック>",
    commands: {
      mcp: {
        title: "/mcp",
        description: "MCP サーバーツールを表示・切り替え",
        keywords: "mcp tools server load select clear ツール サーバー",
      },
      skill: {
        title: "/skills",
        description: "ローカルのスキルを表示・切り替え",
        keywords: "skill skills agents aiolm スキル",
      },
      model: {
        title: "/model",
        description: "使用するチャットモデルセッションを切り替え",
        keywords: "model session switch モデル セッション 切替",
      },
      attach: {
        title: "/attach",
        description: "文書・画像・音声・動画ファイルを選択して添付",
        keywords: "attach file upload document image 添付 ファイル",
      },
      new: {
        title: "/new",
        description: "新しい会話を開始",
        keywords: "new chat thread clear reset 新しい会話",
      },
      retry: {
        title: "/retry",
        description: "未完了の最後のメッセージを再試行",
        keywords: "retry resend failed stopped 再試行",
      },
      regenerate: {
        title: "/regenerate",
        description: "最後のアシスタント応答を再生成",
        keywords: "regenerate redo 再生成",
      },
      continue: {
        title: "/continue",
        description: "途中で止まった最後の応答の続きを生成",
        keywords: "continue more 続き 生成",
      },
      settings: {
        title: "/settings",
        description: "会話設定（タイトル・システムプロンプト・メディア）を開く",
        keywords: "settings config prompt title embedding audio video 設定 プロンプト",
      },
      copy: {
        title: "/copy",
        description: "現在の会話を Markdown としてクリップボードにコピー",
        keywords: "copy export markdown clipboard コピー エクスポート",
      },
      compact: {
        title: "/compact",
        description: "これまでの会話を要約して圧縮 (/compact [焦点])",
        keywords: "compact summarize compress summary context 圧縮 要約",
      },
    },
  },
  zh: {
    slashLabel: "聊天命令",
    mcpLabel: "MCP 工具",
    skillLabel: "技能",
    mentionLabel: "文件与上下文",
    modelLabel: "模型会话",
    noMatchingCommands: "没有匹配的命令。",
    noMatchingContext: "没有匹配的文件或附件。",
    noMatchingModels: "没有匹配的模型。",
    noMatchingPaths: "没有匹配的文件或文件夹。",
    noArgsCommandNotice: "{command} 不接受参数。请删除后面的文本以运行，或按 Esc 作为普通文本发送。",
    unknownCommandNotice: "未知命令：{command}。按 Esc 可作为普通文本发送。",
    attachFileToken: "@file…",
    attachFileDesc: "选择要附加的本地文件",
    mcpNotLoaded: "未加载",
    skillsSelectedCount: "已选 {count} 项",
    filterMcpPlaceholder: "筛选 MCP 工具…",
    filterSkillsPlaceholder: "筛选技能…",
    filterModelPlaceholder: "筛选模型…",
    footerSlash: "↑↓ 移动 · Tab/点击 补全 · Enter 运行 · Esc 关闭",
    footerSlashInvalid: "Backspace 编辑 · Esc 作为普通文本发送",
    footerMention: "↑↓ 移动 · Tab/Enter 附加 · Esc 关闭",
    footerPath: "↑↓ 移动 · Tab/Enter 打开文件夹/附加 · Esc 关闭",
    footerMcp: "输入筛选 · ↑↓ 移动 · Tab/Enter 切换 · Esc 关闭",
    footerSkills: "输入筛选 · ↑↓ 移动 · Tab/Enter 切换 · Esc 关闭",
    footerModel: "输入筛选 · ↑↓ 移动 · Tab/Enter 选择 · Esc 关闭",
    conversationCopied: "已将对话复制为 Markdown。",
    compacting: "正在压缩对话摘要…",
    compactedNotice: "已将 {count} 条消息压缩为摘要。",
    compactMarker: "已压缩早前的 {count} 条消息",
    compactNeedMessages: "请先进行至少一轮对话再执行压缩。",
    compactEmpty: "模型返回了空摘要，因此保留原对话不变。",
    compactFocusHint: "可选重点：/compact <主题>",
    commands: {
      mcp: {
        title: "/mcp",
        description: "查看并切换 MCP 服务器工具",
        keywords: "mcp tools server load select clear 工具 服务器",
      },
      skill: {
        title: "/skills",
        description: "查看并切换本地技能",
        keywords: "skill skills agents aiolm 技能",
      },
      model: {
        title: "/model",
        description: "切换当前对话的模型会话",
        keywords: "model session switch 模型 会话 切换",
      },
      attach: {
        title: "/attach",
        description: "选择并附加文档、图片、音频或视频文件",
        keywords: "attach file upload document image 附加 文件",
      },
      new: {
        title: "/new",
        description: "开始新对话",
        keywords: "new chat thread clear reset 新对话",
      },
      retry: {
        title: "/retry",
        description: "重试上一条未完成的消息",
        keywords: "retry resend failed stopped 重试",
      },
      regenerate: {
        title: "/regenerate",
        description: "重新生成上一条助手回复",
        keywords: "regenerate redo 重新生成",
      },
      continue: {
        title: "/continue",
        description: "继续生成被截断的回复",
        keywords: "continue more 继续",
      },
      settings: {
        title: "/settings",
        description: "打开对话设置（标题、系统提示词、媒体）",
        keywords: "settings config prompt title embedding audio video 设置 提示词",
      },
      copy: {
        title: "/copy",
        description: "将当前对话作为 Markdown 复制到剪贴板",
        keywords: "copy export markdown clipboard 复制 导出",
      },
      compact: {
        title: "/compact",
        description: "将较早消息压缩为简洁摘要 (/compact [重点])",
        keywords: "compact summarize compress summary context 压缩 总结 摘要",
      },
    },
  },
};

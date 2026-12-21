import type { Locale } from '@/shared/i18n/i18nCatalog';

export interface CommandPaletteCopy {
  trigger: string;
  title: string;
  placeholder: string;
  empty: string;
  groupViews: string;
  groupActions: string;
  groupChats: string;
  groupModels: string;
  groupEngines: string;
  groupMcp: string;
  groupProfiles: string;
  groupSettings: string;
  close: string;
  hint: string;
  actionNewChat: string;
  actionChooseModel: string;
  stateOn: string;
  stateOff: string;
  stateEnabled: string;
  stateDisabled: string;
  messagesCount: string;
  activeLabel: string;
  actionLoadSession: string;
  actionSessionSettings: string;
}

const en: CommandPaletteCopy = {
  trigger: 'Command palette',
  title: 'Command palette',
  placeholder: 'Search workspaces, settings, chats, models, engines…',
  empty: 'No matching commands.',
  groupViews: 'Go to workspace',
  groupActions: 'Quick actions',
  groupChats: 'Conversations',
  groupModels: 'Installed models',
  groupEngines: 'Inference engines',
  groupMcp: 'MCP servers',
  groupProfiles: 'Profiles & sessions',
  groupSettings: 'Settings',
  close: 'Close',
  hint: 'Arrow keys to move, Enter to run, Esc to close',
  actionNewChat: 'New chat',
  actionChooseModel: 'Select model',
  stateOn: 'On',
  stateOff: 'Off',
  stateEnabled: 'Enabled',
  stateDisabled: 'Disabled',
  messagesCount: '{count} messages',
  activeLabel: 'Active',
  actionLoadSession: 'Load session: {name}',
  actionSessionSettings: 'Session settings: {name}',
};

const ko: CommandPaletteCopy = {
  trigger: '명령 팔레트',
  title: '명령 팔레트',
  placeholder: '작업 공간, 설정, 채팅, 모델, 추론 엔진 검색…',
  empty: '일치하는 명령이 없습니다.',
  groupViews: '작업 공간 이동',
  groupActions: '빠른 작업',
  groupChats: '대화 기록',
  groupModels: '설치된 모델',
  groupEngines: '추론 엔진',
  groupMcp: 'MCP 서버',
  groupProfiles: '프로필 · 세션',
  groupSettings: '상세 설정',
  close: '닫기',
  hint: '화살표로 이동, Enter로 실행, Esc로 닫기',
  actionNewChat: '새 대화',
  actionChooseModel: '모델 선택',
  stateOn: '켜짐',
  stateOff: '꺼짐',
  stateEnabled: '사용 중',
  stateDisabled: '비활성화됨',
  messagesCount: '메시지 {count}개',
  activeLabel: '사용 중',
  actionLoadSession: '세션 로드: {name}',
  actionSessionSettings: '세션 설정: {name}',
};

const ja: CommandPaletteCopy = {
  trigger: 'コマンドパレット',
  title: 'コマンドパレット',
  placeholder: 'ワークスペース、設定、チャット、モデル、推論エンジンを検索…',
  empty: '一致するコマンドがありません。',
  groupViews: 'ワークスペースへ移動',
  groupActions: 'クイックアクション',
  groupChats: '会話',
  groupModels: 'インストール済みモデル',
  groupEngines: '推論エンジン',
  groupMcp: 'MCP サーバー',
  groupProfiles: 'プロファイル・セッション',
  groupSettings: '詳細設定',
  close: '閉じる',
  hint: '矢印キーで選択、Enter で実行、Esc で閉じる',
  actionNewChat: '新しいチャット',
  actionChooseModel: 'モデルを選択',
  stateOn: 'オン',
  stateOff: 'オフ',
  stateEnabled: '有効',
  stateDisabled: '無効',
  messagesCount: '{count}件のメッセージ',
  activeLabel: '使用中',
  actionLoadSession: 'セッションを読み込む: {name}',
  actionSessionSettings: 'セッション設定: {name}',
};

const zh: CommandPaletteCopy = {
  trigger: '命令面板',
  title: '命令面板',
  placeholder: '搜索工作区、设置、对话、模型、推理引擎…',
  empty: '没有匹配的命令。',
  groupViews: '前往工作区',
  groupActions: '快速操作',
  groupChats: '历史对话',
  groupModels: '已安装模型',
  groupEngines: '推理引擎',
  groupMcp: 'MCP 服务器',
  groupProfiles: '配置预设与会话',
  groupSettings: '详细设置',
  close: '关闭',
  hint: '方向键选择，Enter 执行，Esc 关闭',
  actionNewChat: '新建对话',
  actionChooseModel: '选择模型',
  stateOn: '开启',
  stateOff: '关闭',
  stateEnabled: '已启用',
  stateDisabled: '已禁用',
  messagesCount: '{count} 条消息',
  activeLabel: '当前',
  actionLoadSession: '加载会话：{name}',
  actionSessionSettings: '会话设置：{name}',
};

export const commandPaletteCopy: Record<Locale, CommandPaletteCopy> = { en, ko, ja, zh };

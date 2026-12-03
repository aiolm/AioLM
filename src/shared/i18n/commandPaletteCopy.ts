import type { Locale } from './i18nCatalog';

export interface CommandPaletteCopy {
  trigger: string;
  title: string;
  placeholder: string;
  empty: string;
  groupViews: string;
  groupActions: string;
  close: string;
  hint: string;
  actionNewChat: string;
  actionToggleSidebar: string;
  actionChooseModel: string;
  actionManageRuntime: string;
  actionOpenTuning: string;
  actionOpenProfiles: string;
  actionOpenLora: string;
}

const en: CommandPaletteCopy = {
  trigger: 'Command palette',
  title: 'Command palette',
  placeholder: 'Jump to workspace or run an action…',
  empty: 'No matching commands.',
  groupViews: 'Go to workspace',
  groupActions: 'Quick actions',
  close: 'Close',
  hint: 'Arrow keys to move, Enter to run, Esc to close',
  actionNewChat: 'New chat',
  actionToggleSidebar: 'Toggle sidebar',
  actionChooseModel: 'Select model',
  actionManageRuntime: 'Runtime & GPU settings',
  actionOpenTuning: 'Performance & tuning',
  actionOpenProfiles: 'Profiles',
  actionOpenLora: 'Auxiliary models & LoRA',
};

const ko: CommandPaletteCopy = {
  trigger: '명령 팔레트',
  title: '명령 팔레트',
  placeholder: '작업 공간 이동 또는 빠른 작업 검색…',
  empty: '일치하는 명령이 없습니다.',
  groupViews: '작업 공간 이동',
  groupActions: '빠른 작업',
  close: '닫기',
  hint: '화살표로 이동, Enter로 실행, Esc로 닫기',
  actionNewChat: '새 대화',
  actionToggleSidebar: '사이드바 전환',
  actionChooseModel: '모델 선택',
  actionManageRuntime: '런타임 및 GPU 설정',
  actionOpenTuning: '성능 및 튜닝',
  actionOpenProfiles: '프로필 관리',
  actionOpenLora: '보조 모델 및 LoRA',
};

const ja: CommandPaletteCopy = {
  trigger: 'コマンドパレット',
  title: 'コマンドパレット',
  placeholder: 'ワークスペースへの移動やアクションを検索…',
  empty: '一致するコマンドがありません。',
  groupViews: 'ワークスペースへ移動',
  groupActions: 'クイックアクション',
  close: '閉じる',
  hint: '矢印キーで選択、Enter で実行、Esc で閉じる',
  actionNewChat: '新しいチャット',
  actionToggleSidebar: 'サイドバーの切り替え',
  actionManageRuntime: 'ランタイム・GPU 設定',
  actionChooseModel: 'モデルを選択',
  actionOpenTuning: '性能・チューニング',
  actionOpenProfiles: 'プロファイル',
  actionOpenLora: '補助モデル・LoRA',
};

const zh: CommandPaletteCopy = {
  trigger: '命令面板',
  title: '命令面板',
  placeholder: '搜索工作区或快速操作…',
  empty: '没有匹配的命令。',
  groupViews: '前往工作区',
  groupActions: '快速操作',
  close: '关闭',
  hint: '方向键选择，Enter 执行，Esc 关闭',
  actionNewChat: '新建对话',
  actionToggleSidebar: '切换侧边栏',
  actionChooseModel: '选择模型',
  actionManageRuntime: '运行时与 GPU 设置',
  actionOpenTuning: '性能与调优',
  actionOpenProfiles: '配置预设',
  actionOpenLora: '辅助模型与 LoRA',
};

export const commandPaletteCopy: Record<Locale, CommandPaletteCopy> = { en, ko, ja, zh };

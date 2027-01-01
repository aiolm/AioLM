import type { UnifiedKey } from '@/shared/i18n/i18nUnified';
import type { Locale } from '@/shared/i18n/i18nCatalog';
import type { IconName } from '@/shared/components/display/Icon';
import type { ViewId } from '@/shared/types/navigation';
export type { ViewId } from '@/shared/types/navigation';

type GroupId = 'workspace' | 'execution' | 'integrations' | 'tools';
interface NavigationItem { id: ViewId; label: UnifiedKey }

/** Every destination, as the command palette lists them. */
export const navigationGroups: { id: GroupId; items: NavigationItem[] }[] = [
  { id: 'workspace', items: [
    { id: 'dashboard', label: 'tab.dashboard' },
    { id: 'logs', label: 'section.logs' },
    { id: 'chat', label: 'tab.chat' },
  ] },
  { id: 'execution', items: [
    { id: 'models', label: 'section.library' },
    { id: 'discover', label: 'section.discover' },
    { id: 'sessions', label: 'section.sessions' },
    { id: 'runtimes', label: 'section.runtimes' },
    { id: 'benchmark', label: 'section.benchmark' },
  ] },
  { id: 'integrations', items: [
    { id: 'api', label: 'section.api' },
    { id: 'mcp', label: 'section.mcp' },
  ] },
  { id: 'tools', items: [{ id: 'settings', label: 'tab.settings' }] },
];

type PrimaryId = 'monitor' | 'chat' | 'models' | 'engines' | 'benchmark' | 'connections' | 'settings';

/**
 * The header menu. An entry opens its first view; the others are sections of
 * the same page, chosen beside its title. Logs are part of the monitor,
 * and saved sessions share the model page's session subscription, so neither is
 * a page of its own.
 */
export const primaryNavigation: { id: PrimaryId; icon: IconName; views: [ViewId, ...ViewId[]] }[] = [
  { id: 'monitor', icon: 'monitor', views: ['dashboard', 'logs'] },
  { id: 'chat', icon: 'chat', views: ['chat'] },
  { id: 'models', icon: 'model', views: ['models', 'discover', 'sessions'] },
  { id: 'engines', icon: 'engine', views: ['runtimes'] },
  { id: 'benchmark', icon: 'chart', views: ['benchmark'] },
  { id: 'connections', icon: 'plug', views: ['api', 'mcp'] },
  { id: 'settings', icon: 'tool', views: ['settings'] },
];

/** One picture per destination, the same in section rows and the command palette. */
export const viewIcons: Record<ViewId, IconName> = {
  dashboard: 'monitor',
  logs: 'terminal',
  chat: 'chat',
  models: 'folder',
  discover: 'search',
  sessions: 'bookmark',
  runtimes: 'engine',
  profiles: 'book',
  lora: 'plug',
  tuning: 'gauge',
  benchmark: 'chart',
  api: 'code',
  mcp: 'wrench',
  settings: 'tool',
};

export const primaryEntryOf = (view: ViewId) => primaryNavigation.find(entry => entry.views.includes(view)) ?? primaryNavigation[0]!;

type NavigationText = Record<GroupId | PrimaryId | 'sections' | 'library' | 'discover' | 'openMenu' | 'closeMenu' | 'openStatus' | 'closeStatus' | 'statusProblem' | 'apiOn' | 'apiOff' | 'on' | 'off' | 'useLight' | 'useDark', string>;
export const navigationText: Record<Locale, NavigationText> = {
  en: {
    workspace: 'Workspace', execution: 'Model operations', integrations: 'Integrations', tools: 'App',
    monitor: 'Monitor', chat: 'Chat', models: 'Models', engines: 'Engines', benchmark: 'Benchmark', connections: 'Connections', settings: 'Settings',
    sections: '{name} sections', library: 'My models', discover: 'Find', openMenu: 'Open navigation', closeMenu: 'Close navigation', openStatus: 'Open status panel', closeStatus: 'Close status panel', statusProblem: 'needs attention',
    on: 'On', off: 'Off', apiOn: 'API server on', apiOff: 'API server off', useLight: 'Use light theme', useDark: 'Use dark theme',
  },
  ko: {
    workspace: '작업 공간', execution: '모델 운영', integrations: '연동', tools: '앱',
    monitor: '모니터', chat: '채팅', models: '모델', engines: '엔진', benchmark: '벤치마크', connections: '연결', settings: '설정',
    sections: '{name} 하위 화면', library: '내 모델', discover: '찾기', openMenu: '메뉴 열기', closeMenu: '메뉴 닫기', openStatus: '상태 패널 열기', closeStatus: '상태 패널 닫기', statusProblem: '확인할 문제가 있음',
    on: '켜짐', off: '꺼짐', apiOn: 'API 서버 켜짐', apiOff: 'API 서버 꺼짐', useLight: '밝은 테마로 바꾸기', useDark: '어두운 테마로 바꾸기',
  },
  ja: {
    workspace: 'ワークスペース', execution: 'モデル運用', integrations: '外部連携', tools: 'アプリ',
    monitor: 'モニター', chat: 'チャット', models: 'モデル', engines: 'エンジン', benchmark: 'ベンチマーク', connections: '接続', settings: '設定',
    sections: '{name}のセクション', library: 'マイモデル', discover: '探す', openMenu: 'メニューを開く', closeMenu: 'メニューを閉じる', openStatus: 'ステータスパネルを開く', closeStatus: 'ステータスパネルを閉じる', statusProblem: '確認が必要な問題があります',
    on: 'オン', off: 'オフ', apiOn: 'API サーバー オン', apiOff: 'API サーバー オフ', useLight: 'ライトテーマに切り替え', useDark: 'ダークテーマに切り替え',
  },
  zh: {
    workspace: '工作空间', execution: '模型管理', integrations: '集成', tools: '应用',
    monitor: '监视器', chat: '聊天', models: '模型', engines: '引擎', benchmark: '基准测试', connections: '连接', settings: '设置',
    sections: '{name}分区', library: '我的模型', discover: '查找', openMenu: '打开菜单', closeMenu: '关闭菜单', openStatus: '打开状态面板', closeStatus: '关闭状态面板', statusProblem: '有需要处理的问题',
    on: '已开启', off: '已关闭', apiOn: 'API 服务器已开启', apiOff: 'API 服务器已关闭', useLight: '切换到浅色主题', useDark: '切换到深色主题',
  },
};

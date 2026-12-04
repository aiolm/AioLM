import type { Locale } from "./i18n";

/** Text for the header's model session switcher and its multi-session summary. */
const en = {
  title: "Model sessions",
  runningCount: "{count} running",
  noneRunning: "None running",
  extraCount: "+{count}",
  extraCountLabel: "{count} more running",
  traySummary: "{name} and {count} more",
  allowConcurrent: "Allow multiple models",
  activeSection: "Loaded",
  standbySection: "Ready to load",
  defaultTag: "Default",
  port: "Port {port}",
  requests: "Requests: {count}",
  focused: "Shown in the header",
  settingsFor: "Settings for {name}",
  stopNamed: "Unload {name}",
  loadNamed: "Load {name}",
  load: "Load",
  noModel: "No model selected",
  manage: "Choose or manage local models…",
  stopAll: "Unload all",
  stopBlocked: "{name} is answering {count} requests. Unload it after they finish.",
  stopAllBlocked: "Some sessions are still answering requests, so they cannot all be unloaded.",
  close: "Close",
};
type HeaderSessionsCopy = { [K in keyof typeof en]: string };

const ko: HeaderSessionsCopy = {
  title: "모델 세션",
  runningCount: "{count}개 실행 중",
  noneRunning: "실행 중 없음",
  extraCount: "+{count}",
  extraCountLabel: "{count}개 더 실행 중",
  traySummary: "{name} 외 {count}개",
  allowConcurrent: "동시 로드 허용",
  activeSection: "로드됨",
  standbySection: "로드 대기",
  defaultTag: "기본",
  port: "포트 {port}",
  requests: "요청 {count}건",
  focused: "상단바에 표시 중",
  settingsFor: "{name} 설정",
  stopNamed: "{name} 언로드",
  loadNamed: "{name} 로드",
  load: "로드",
  noModel: "선택한 모델 없음",
  manage: "로컬 모델에서 선택 / 관리…",
  stopAll: "모두 언로드",
  stopBlocked: "{name}이(가) 요청 {count}건에 응답하고 있습니다. 끝난 뒤 언로드하세요.",
  stopAllBlocked: "진행 중인 응답이 있는 세션이 있어 모두 언로드할 수 없습니다.",
  close: "닫기",
};

const ja: HeaderSessionsCopy = {
  title: "モデルセッション",
  runningCount: "{count} 件実行中",
  noneRunning: "実行中なし",
  extraCount: "+{count}",
  extraCountLabel: "ほか {count} 件実行中",
  traySummary: "{name} ほか {count} 件",
  allowConcurrent: "複数モデルの同時読み込みを許可",
  activeSection: "読み込み済み",
  standbySection: "読み込み待ち",
  defaultTag: "既定",
  port: "ポート {port}",
  requests: "リクエスト {count} 件",
  focused: "ヘッダーに表示中",
  settingsFor: "{name} の設定",
  stopNamed: "{name} をアンロード",
  loadNamed: "{name} を読み込む",
  load: "読み込む",
  noModel: "モデル未選択",
  manage: "ローカルモデルから選択 / 管理…",
  stopAll: "すべてアンロード",
  stopBlocked: "{name} は {count} 件のリクエストに応答中です。完了後にアンロードしてください。",
  stopAllBlocked: "応答中のセッションがあるため、すべてをアンロードできません。",
  close: "閉じる",
};

const zh: HeaderSessionsCopy = {
  title: "模型会话",
  runningCount: "{count} 个运行中",
  noneRunning: "没有运行中的会话",
  extraCount: "+{count}",
  extraCountLabel: "另有 {count} 个运行中",
  traySummary: "{name} 等 {count} 个",
  allowConcurrent: "允许同时加载多个模型",
  activeSection: "已加载",
  standbySection: "待加载",
  defaultTag: "默认",
  port: "端口 {port}",
  requests: "{count} 个请求",
  focused: "显示在顶栏",
  settingsFor: "{name} 设置",
  stopNamed: "卸载 {name}",
  loadNamed: "加载 {name}",
  load: "加载",
  noModel: "未选择模型",
  manage: "从本地模型中选择 / 管理…",
  stopAll: "全部卸载",
  stopBlocked: "{name} 正在响应 {count} 个请求。请在完成后再卸载。",
  stopAllBlocked: "部分会话仍在响应请求，无法全部卸载。",
  close: "关闭",
};

export const headerSessionsCopy: Record<Locale, HeaderSessionsCopy> = { en, ko, ja, zh };
export type { HeaderSessionsCopy };

/** Replace `{name}` placeholders; values are inserted as plain text. */
export function formatHeaderSessionText(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => (key in values ? String(values[key]) : match));
}

import type { Locale } from "@/shared/i18n/i18n";

/** Text for the header's model session switcher and its multi-session summary. */
const en = {
  title: "Model sessions",
  runningCount: "{count} running",
  noneRunning: "None running",
  extraCount: "+{count}",
  extraCountLabel: "{count} more running",
  traySummary: "{name} and {count} more",
  defaultTag: "Default",
  port: "Port {port}",
  requests: "Requests: {count}",
  settingsFor: "Settings for {name}",
  stopNamed: "Unload {name}",
  loadNamed: "Load {name}",
  noModel: "No model selected",
  empty: "No models running.",
  manage: "Load model",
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
  defaultTag: "기본",
  port: "포트 {port}",
  requests: "요청 {count}건",
  settingsFor: "{name} 설정",
  stopNamed: "{name} 언로드",
  loadNamed: "{name} 로드",
  noModel: "선택한 모델 없음",
  empty: "실행 중인 모델이 없습니다.",
  manage: "모델 로드",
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
  defaultTag: "既定",
  port: "ポート {port}",
  requests: "リクエスト {count} 件",
  settingsFor: "{name} の設定",
  stopNamed: "{name} をアンロード",
  loadNamed: "{name} を読み込む",
  noModel: "モデル未選択",
  empty: "実行中のモデルはありません。",
  manage: "モデルを読み込む",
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
  defaultTag: "默认",
  port: "端口 {port}",
  requests: "{count} 个请求",
  settingsFor: "{name} 设置",
  stopNamed: "卸载 {name}",
  loadNamed: "加载 {name}",
  noModel: "未选择模型",
  empty: "当前没有运行中的模型。",
  manage: "加载模型",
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

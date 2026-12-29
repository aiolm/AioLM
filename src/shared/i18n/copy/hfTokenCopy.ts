import type { Locale } from "../i18nCatalog.ts";

export interface HfTokenCopy {
  title: string;
  configured: string;
  notConfigured: string;
  label: string;
  placeholder: string;
  hint: string;
  save: string;
  clear: string;
  check: string;
  checking: string;
  saveBeforeCheck: string;
  checkAccepted: string;
  checkAcceptedAccount: string;
  checkRejected: string;
  close: string;
  saved: string;
  cleared: string;
}

export const hfTokenCopy: Record<Locale, HfTokenCopy> = {
  en: {
    title: "Hugging Face access token",
    configured: "Token saved",
    notConfigured: "Not set",
    label: "Access token",
    placeholder: "hf_…",
    hint: "Stored locally in a private file for gated repositories only, and sent only to huggingface.co over HTTPS.",
    save: "Save token",
    clear: "Clear token",
    check: "Check token",
    checking: "Checking…",
    saveBeforeCheck: "Save the new token before checking it.",
    checkAccepted: "Hugging Face accepted this token.",
    checkAcceptedAccount: "Hugging Face accepted this token (account: {name}).",
    checkRejected: "Hugging Face rejected this token. Create a new token or check its permissions.",
    close: "Close",
    saved: "Hugging Face access token saved.",
    cleared: "Hugging Face access token removed.",
  },
  ko: {
    title: "Hugging Face 액세스 토큰",
    configured: "토큰 저장됨",
    notConfigured: "미설정",
    label: "액세스 토큰",
    placeholder: "hf_…",
    hint: "게이트 저장소 접근을 위해 이 기기의 개인 파일에만 저장하며 HTTPS를 통해 huggingface.co로만 전송합니다.",
    save: "토큰 저장",
    clear: "토큰 삭제",
    check: "토큰 확인",
    checking: "확인 중…",
    saveBeforeCheck: "새 토큰을 저장한 뒤에 확인하세요.",
    checkAccepted: "Hugging Face가 이 토큰을 확인했습니다.",
    checkAcceptedAccount: "Hugging Face가 이 토큰을 확인했습니다(계정: {name}).",
    checkRejected: "Hugging Face가 이 토큰을 거부했습니다. 새 토큰을 만들거나 권한을 확인하세요.",
    close: "닫기",
    saved: "Hugging Face 액세스 토큰을 저장했습니다.",
    cleared: "Hugging Face 액세스 토큰을 삭제했습니다.",
  },
  ja: {
    title: "Hugging Face アクセストークン",
    configured: "保存済み",
    notConfigured: "未設定",
    label: "アクセストークン",
    placeholder: "hf_…",
    hint: "制限付きリポジトリ用にこの端末のプライベートファイルへ保存し、HTTPS 経由で huggingface.co のみに送信します。",
    save: "トークンを保存",
    clear: "トークンを削除",
    check: "トークンを確認",
    checking: "確認中…",
    saveBeforeCheck: "新しいトークンを保存してから確認してください。",
    checkAccepted: "Hugging Face がこのトークンを確認しました。",
    checkAcceptedAccount: "Hugging Face がこのトークンを確認しました（アカウント: {name}）。",
    checkRejected: "Hugging Face がこのトークンを拒否しました。新しいトークンを作成するか、権限を確認してください。",
    close: "閉じる",
    saved: "Hugging Face アクセストークンを保存しました。",
    cleared: "Hugging Face アクセストークンを削除しました。",
  },
  zh: {
    title: "Hugging Face 访问令牌",
    configured: "已保存令牌",
    notConfigured: "未配置",
    label: "访问令牌",
    placeholder: "hf_…",
    hint: "仅保存在本机私有文件中用于受限仓库访问，且仅通过 HTTPS 发送至 huggingface.co。",
    save: "保存令牌",
    clear: "清除令牌",
    check: "验证令牌",
    checking: "正在验证…",
    saveBeforeCheck: "请先保存新令牌再验证。",
    checkAccepted: "Hugging Face 已验证此令牌。",
    checkAcceptedAccount: "Hugging Face 已验证此令牌（账户：{name}）。",
    checkRejected: "Hugging Face 拒绝了此令牌。请创建新令牌或检查其权限。",
    close: "关闭",
    saved: "Hugging Face 访问令牌已保存。",
    cleared: "Hugging Face 访问令牌已清除。",
  },
};

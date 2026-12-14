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
    close: "关闭",
    saved: "Hugging Face 访问令牌已保存。",
    cleared: "Hugging Face 访问令牌已清除。",
  },
};

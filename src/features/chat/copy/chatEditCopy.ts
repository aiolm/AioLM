import type { Locale } from '@/shared/i18n/i18nCatalog';

/** Copy shown over the composer while a sent message is being edited. */
export const chatEditCopy: Record<Locale, { editing: string; cancel: string }> = {
  en: { editing: 'Editing a message. Sending it replaces that message and everything after it.', cancel: 'Cancel edit' },
  ko: { editing: '메시지를 수정하고 있습니다. 보내면 이 메시지와 그 뒤의 대화가 새 내용으로 바뀝니다.', cancel: '수정 취소' },
  ja: { editing: 'メッセージを編集中です。送信すると、このメッセージとそれ以降の会話が置き換わります。', cancel: '編集をキャンセル' },
  zh: { editing: '正在编辑消息。发送后将替换该消息及其后的所有对话。', cancel: '取消编辑' },
};

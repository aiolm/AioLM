import type { Locale } from '@/shared/i18n/i18nCatalog';

interface ChatScreenCopy {
  /** Visible on the composer's menu button, whose full name lists what it adds. */
  add: string;
  send: string;
  stop: string;
  context: string;
  emptyTitle: string;
  workInFolder: string;
  turnOnWeb: string;
}

/** Short labels drawn on the chat screen. */
export const chatScreenCopy: Record<Locale, ChatScreenCopy> = {
  en: {
    add: 'Add',
    send: 'Send',
    stop: 'Stop',
    context: 'Context',
    emptyTitle: 'What can I help with?',
    workInFolder: 'Work in a folder',
    turnOnWeb: 'Turn on web access',
  },
  ko: {
    add: '추가',
    send: '보내기',
    stop: '중지',
    context: '컨텍스트',
    emptyTitle: '무엇을 도와드릴까요?',
    workInFolder: '폴더에서 작업',
    turnOnWeb: '웹 접근 켜기',
  },
  ja: {
    add: '追加',
    send: '送信',
    stop: '停止',
    context: 'コンテキスト',
    emptyTitle: '何をお手伝いしましょうか？',
    workInFolder: 'フォルダーで作業',
    turnOnWeb: 'ウェブアクセスをオン',
  },
  zh: {
    add: '添加',
    send: '发送',
    stop: '停止',
    context: '上下文',
    emptyTitle: '需要我帮您做什么？',
    workInFolder: '在文件夹中工作',
    turnOnWeb: '开启网页访问',
  },
};

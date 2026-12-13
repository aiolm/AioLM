import type { Locale } from '../../../shared/i18n/i18nCatalog';

interface ChatInteractionCopy {
  openFile: string;
  revealFile: string;
  fileNotFound: string;
  fileOpenFailed: string;
  wrapLines: string;
  expandCode: string;
  collapseCode: string;
}

/** Copy for links, file references and code blocks inside answers. */
export const chatInteractionCopy: Record<Locale, ChatInteractionCopy> = {
  en: {
    openFile: 'Open file',
    revealFile: 'Show in folder',
    fileNotFound: 'The file was not found.',
    fileOpenFailed: 'The file could not be opened.',
    wrapLines: 'Wrap lines',
    expandCode: 'Expand',
    collapseCode: 'Collapse',
  },
  ko: {
    openFile: '파일 열기',
    revealFile: '폴더에서 보기',
    fileNotFound: '파일을 찾을 수 없습니다.',
    fileOpenFailed: '파일을 열 수 없습니다.',
    wrapLines: '줄바꿈',
    expandCode: '펼치기',
    collapseCode: '접기',
  },
  ja: {
    openFile: 'ファイルを開く',
    revealFile: 'フォルダーで表示',
    fileNotFound: 'ファイルが見つかりません。',
    fileOpenFailed: 'ファイルを開けませんでした。',
    wrapLines: '折り返し',
    expandCode: '展開',
    collapseCode: '折りたたむ',
  },
  zh: {
    openFile: '打开文件',
    revealFile: '在文件夹中显示',
    fileNotFound: '找不到该文件。',
    fileOpenFailed: '无法打开该文件。',
    wrapLines: '自动换行',
    expandCode: '展开',
    collapseCode: '收起',
  },
};

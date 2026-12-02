import type { Locale } from '../../shared/i18n/i18nCatalog';

interface DiscoverTokenCopy {
  filterFiles: string;
  filterFilesPlaceholder: string;
  clearFilter: string;
  noMatchingFiles: string;
  gatedTitle: string;
  gatedBody: string;
  gatedConfigure: string;
}

export const discoverTokenCopy: Record<Locale, DiscoverTokenCopy> = {
  en: {
    filterFiles: 'Filter repository files',
    filterFilesPlaceholder: 'Filter files or quantization (e.g. Q4_K_M)',
    clearFilter: 'Clear filter',
    noMatchingFiles: 'No repository files match the filter.',
    gatedTitle: 'Gated repository',
    gatedBody: 'This repository requires accepting its license on Hugging Face and configuring an access token before files can be inspected or downloaded.',
    gatedConfigure: 'Configure token',
  },
  ko: {
    filterFiles: '저장소 파일 필터',
    filterFilesPlaceholder: '파일명 또는 양자화 필터 (예: Q4_K_M)',
    clearFilter: '필터 지우기',
    noMatchingFiles: '필터와 일치하는 저장소 파일이 없습니다.',
    gatedTitle: '접근 승인 필요(Gated) 저장소',
    gatedBody: '이 저장소는 Hugging Face에서 약관에 동의하고 액세스 토큰을 설정해야 파일 목록 조회나 다운로드를 진행할 수 있습니다.',
    gatedConfigure: '토큰 설정',
  },
  ja: {
    filterFiles: 'リポジトリファイルを絞り込む',
    filterFilesPlaceholder: 'ファイル名・量子化で絞り込み (例: Q4_K_M)',
    clearFilter: '絞り込みを解除',
    noMatchingFiles: '条件に一致するリポジトリファイルがありません。',
    gatedTitle: '承認制（Gated）リポジトリ',
    gatedBody: 'このリポジトリは Hugging Face で利用規約に同意し、アクセストークンを設定しないとファイル確認やダウンロードができません。',
    gatedConfigure: 'トークンを設定',
  },
  zh: {
    filterFiles: '筛选仓库文件',
    filterFilesPlaceholder: '按文件名或量化筛选（例如 Q4_K_M）',
    clearFilter: '清除筛选',
    noMatchingFiles: '没有符合筛选条件的仓库文件。',
    gatedTitle: '受限访问（Gated）仓库',
    gatedBody: '此仓库需要先在 Hugging Face 同意条款并配置访问令牌，然后才能查看文件列表或下载。',
    gatedConfigure: '配置令牌',
  },
};

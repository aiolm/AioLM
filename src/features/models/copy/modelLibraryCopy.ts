import type { Locale } from '@/shared/i18n/i18nCatalog';

export const matchingSupportingFilesCopy: Record<Locale, string> = {
  en: 'Matching supporting model files are hidden. Show them without changing your search.',
  ko: '검색 조건에 맞는 모델 보조 파일이 숨겨져 있습니다. 검색어를 유지한 채 표시할 수 있습니다.',
  ja: '条件に一致するモデルの補助ファイルは非表示です。検索語を変えずに表示できます。',
  zh: '符合条件的模型辅助文件已隐藏。显示这些文件，无需更改搜索条件。',
};

const en = {
  name: 'Name', quantization: 'Quantization', context: 'Context', size: 'Size',
  total: '{count} models, {size}',
  load: 'Load', loaded: 'Loaded', busy: 'In progress', updateAvailable: 'New version',
  more: 'More actions', showDetails: 'Show details', hideDetails: 'Hide details',
  folder: 'Model folder', changeFolder: 'Change folder',
};
type Copy = { [K in keyof typeof en]: string };

export const modelLibraryCopy: Record<Locale, Copy> = {
  en,
  ko: {
    name: '이름', quantization: '양자화', context: '컨텍스트', size: '크기',
    total: '{count}개, {size}',
    load: '로드', loaded: '로드됨', busy: '처리 중', updateAvailable: '새 버전',
    more: '작업 더 보기', showDetails: '세부 정보 보기', hideDetails: '세부 정보 닫기',
    folder: '모델 폴더', changeFolder: '폴더 바꾸기',
  },
  ja: {
    name: '名前', quantization: '量子化', context: 'コンテキスト', size: 'サイズ',
    total: '{count} 件、{size}',
    load: '読み込む', loaded: '読み込み済み', busy: '処理中', updateAvailable: '新しいバージョン',
    more: 'その他の操作', showDetails: '詳細を表示', hideDetails: '詳細を閉じる',
    folder: 'モデルフォルダー', changeFolder: 'フォルダーを変更',
  },
  zh: {
    name: '名称', quantization: '量化', context: '上下文', size: '大小',
    total: '{count} 个，{size}',
    load: '加载', loaded: '已加载', busy: '处理中', updateAvailable: '新版本',
    more: '更多操作', showDetails: '显示详情', hideDetails: '隐藏详情',
    folder: '模型文件夹', changeFolder: '更改文件夹',
  },
};

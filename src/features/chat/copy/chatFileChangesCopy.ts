import type { Locale } from '@/shared/i18n/i18nCatalog';
import type { ChatUndoFileState } from '@/shared/api/chatTools';

export interface ChatFileChangesCopy {
  title: string;
  pending: string;
  loading: string;
  error: string;
  retry: string;
  baseline: string;
  viewMode: string;
  unified: string;
  split: string;
  before: string;
  current: string;
  created: string;
  states: Record<ChatUndoFileState, string>;
  unavailable: string;
  binaryUnavailable: string;
  undoScopeHint: string;
  noChanges: string;
  truncated: string;
  wholeReplacement: string;
  added: string;
  removed: string;
  /** `{count}`, `{added}`, `{removed}` are counts. */
  summary: string;
  summaryUnavailable: string;
}

export const chatFileChangesCopy: Record<Locale, ChatFileChangesCopy> = {
  en: {
    title: 'File changes',
    pending: 'Open to compare',
    loading: 'Reading file changes…',
    error: 'Could not read file changes: {error}',
    retry: 'Retry',
    baseline: 'Before ↔ current · turn-end state',
    viewMode: 'Diff view',
    unified: 'Unified',
    split: 'Side by side',
    before: 'Before',
    current: 'Current (turn end)',
    created: 'Created by this reply',
    states: {
      ready: 'Changed by this reply',
      changed: 'Changed after this reply',
      current: 'Already back to the original',
      unsaved: 'Too large to compare',
      unavailable: 'Current state could not be read',
    },
    unavailable: 'No content comparison is available for this file state.',
    binaryUnavailable: 'Binary or non-UTF-8 content cannot be compared as text.',
    undoScopeHint: 'Undoes this reply and every later reply with file changes.',
    noChanges: 'No file changes to compare.',
    truncated: 'Preview truncated; counts, when shown, include the whole file.',
    wholeReplacement: 'Large file: bounded replacement preview; exact change counts are unavailable.',
    added: 'added',
    removed: 'removed',
    summary: '{count} file(s) · +{added} −{removed}',
    summaryUnavailable: '{count} file(s) · exact comparison unavailable',
  },
  ko: {
    title: '파일 변경',
    pending: '열어서 비교',
    loading: '파일 변경을 읽는 중…',
    error: '파일 변경을 읽지 못했습니다: {error}',
    retry: '다시 시도',
    baseline: '변경 전 ↔ 현재 · 응답 종료 시점',
    viewMode: '비교 보기 방식',
    unified: '통합 보기',
    split: '좌우 보기',
    before: '변경 전',
    current: '현재(응답 종료)',
    created: '이 응답이 만든 파일',
    states: {
      ready: '이 응답이 변경',
      changed: '이후에 변경됨',
      current: '이미 원래 상태',
      unsaved: '너무 커서 비교할 수 없음',
      unavailable: '현재 상태를 읽을 수 없음',
    },
    unavailable: '이 파일 상태에서는 내용 비교를 할 수 없습니다.',
    binaryUnavailable: '바이너리 또는 UTF-8이 아닌 파일은 텍스트로 비교할 수 없습니다.',
    undoScopeHint: '이 응답과 이후 응답의 파일 변경까지 함께 되돌립니다.',
    noChanges: '비교할 파일 변경이 없습니다.',
    truncated: '미리보기가 잘렸습니다. 표시되는 개수는 파일 전체 기준입니다.',
    wholeReplacement: '큰 파일은 제한된 전체 교체 미리보기를 보여 주며 정확한 변경 개수는 제공하지 않습니다.',
    added: '추가됨',
    removed: '삭제됨',
    summary: '{count}개 파일 · +{added} −{removed}',
    summaryUnavailable: '{count}개 파일 · 정확한 비교 불가',
  },
  ja: {
    title: 'ファイルの変更',
    pending: '開いて比較',
    loading: 'ファイルの変更を読み込んでいます…',
    error: 'ファイルの変更を読み込めませんでした: {error}',
    retry: '再試行',
    baseline: '変更前 ↔ 現在 · 応答終了時の状態',
    viewMode: '差分表示形式',
    unified: '統合表示',
    split: '左右表示',
    before: '変更前',
    current: '現在（応答終了）',
    created: 'この応答で作成されたファイル',
    states: {
      ready: 'この応答で変更',
      changed: '後から変更',
      current: '既に元の状態',
      unsaved: '大きすぎて比較できません',
      unavailable: '現在の状態を読み取れません',
    },
    unavailable: 'このファイルの状態では内容の比較ができません。',
    binaryUnavailable: 'バイナリまたは UTF-8 以外のファイルはテキスト比較できません。',
    undoScopeHint: 'この応答と、それ以降の応答のファイル変更もまとめて元に戻します。',
    noChanges: '比較できるファイルの変更がありません。',
    truncated: 'プレビューが切り詰められています。表示される件数はファイル全体の数です。',
    wholeReplacement: '大きいファイルは制限された全体置換プレビューを表示し、正確な変更件数は提供しません。',
    added: '追加',
    removed: '削除',
    summary: '{count} ファイル · +{added} −{removed}',
    summaryUnavailable: '{count} ファイル · 正確な比較不可',
  },
  zh: {
    title: '文件更改',
    pending: '展开以比较',
    loading: '正在读取文件更改…',
    error: '无法读取文件更改：{error}',
    retry: '重试',
    baseline: '更改前 ↔ 当前 · 回复结束时的状态',
    viewMode: '差异视图',
    unified: '统一视图',
    split: '左右对比',
    before: '更改前',
    current: '当前（回复结束）',
    created: '此回复创建的文件',
    states: {
      ready: '此回复更改',
      changed: '之后更改',
      current: '已恢复原状',
      unsaved: '文件过大，无法比较',
      unavailable: '无法读取当前状态',
    },
    unavailable: '此文件状态无法比较内容。',
    binaryUnavailable: '二进制或非 UTF-8 文件无法按文本比较。',
    undoScopeHint: '将同时撤销此回复及之后所有回复的文件更改。',
    noChanges: '没有可比较的文件更改。',
    truncated: '预览已截断；显示的计数包含整个文件。',
    wholeReplacement: '大文件显示受限的整个文件替换预览，不提供精确的更改计数。',
    added: '新增',
    removed: '删除',
    summary: '{count} 个文件 · +{added} −{removed}',
    summaryUnavailable: '{count} 个文件 · 无法进行精确比较',
  },
};

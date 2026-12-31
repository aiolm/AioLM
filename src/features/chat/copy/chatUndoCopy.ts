import type { Locale } from '@/shared/i18n/i18nCatalog';
import type { ChatUndoFileState } from '@/shared/api/chatTools';

interface ChatUndoCopy {
  action: string;
  undone: string;
  /** Shown instead when some files were left as they were. */
  partlyUndone: string;
  title: string;
  /** What undo covers: this reply and every later one. */
  intro: string;
  /** Shown when undoing would leave some files as they are. */
  keptNote: string;
  /** Changes made by commands are never undone. */
  commandsNote: string;
  loading: string;
  nothing: string;
  created: string;
  states: Record<ChatUndoFileState, string>;
  overwrite: string;
  overwriteHint: string;
  confirm: string;
  cancel: string;
  /** `{restored}`, `{removed}`, `{kept}` are counts. */
  done: string;
  declined: string;
  failed: string;
}

/** Copy for undoing the file changes a reply made with the chat's file tools. */
export const chatUndoCopy: Record<Locale, ChatUndoCopy> = {
  en: {
    action: 'Undo file changes',
    undone: 'File changes undone',
    partlyUndone: 'File changes partly undone',
    title: 'Undo file changes',
    intro: 'These files go back to how they were before this reply. Changes made by later replies are undone too.',
    keptNote: 'Files left as they are can no longer be put back afterwards.',
    commandsNote: 'Changes made by commands the model ran are not undone.',
    loading: 'Checking the files…',
    nothing: 'There is nothing left to undo: the files are already as they were.',
    created: 'created by the reply; will be removed',
    states: {
      ready: 'will be restored',
      changed: 'changed since; kept unless you overwrite it',
      current: 'already as it was',
      unsaved: 'too large to have been kept; cannot be restored',
      unavailable: 'current state could not be read',
    },
    overwrite: 'Also overwrite files changed since',
    overwriteHint: 'Edits made after the reply, by you or another program, are lost.',
    confirm: 'Undo',
    cancel: 'Cancel',
    done: 'Restored {restored}, removed {removed}, left {kept} as they are.',
    declined: 'Undo was cancelled.',
    failed: 'Could not undo the file changes: {error}',
  },
  ko: {
    action: '파일 변경 되돌리기',
    undone: '파일 변경을 되돌림',
    partlyUndone: '파일 변경 일부만 되돌림',
    title: '파일 변경 되돌리기',
    intro: '이 응답 전의 상태로 파일을 되돌립니다. 이후 응답이 바꾼 내용도 함께 되돌립니다.',
    keptNote: '그대로 둔 파일은 나중에 다시 되돌릴 수 없습니다.',
    commandsNote: '모델이 실행한 명령으로 바뀐 내용은 되돌리지 않습니다.',
    loading: '파일을 확인하는 중…',
    nothing: '되돌릴 내용이 없습니다. 파일이 이미 원래 상태입니다.',
    created: '응답이 만든 파일, 삭제됨',
    states: {
      ready: '되돌림',
      changed: '이후에 바뀜, 덮어쓰지 않으면 그대로 둠',
      current: '이미 원래 상태',
      unsaved: '너무 커서 보관하지 않음, 되돌릴 수 없음',
      unavailable: '현재 상태를 읽을 수 없음',
    },
    overwrite: '이후에 바뀐 파일도 덮어쓰기',
    overwriteHint: '응답 뒤에 직접 또는 다른 프로그램이 고친 내용이 사라집니다.',
    confirm: '되돌리기',
    cancel: '취소',
    done: '{restored}개 복원, {removed}개 삭제, {kept}개는 그대로 두었습니다.',
    declined: '되돌리기를 취소했습니다.',
    failed: '파일 변경을 되돌리지 못했습니다: {error}',
  },
  ja: {
    action: 'ファイルの変更を元に戻す',
    undone: 'ファイルの変更を元に戻しました',
    partlyUndone: 'ファイルの変更の一部を元に戻しました',
    title: 'ファイルの変更を元に戻す',
    intro: 'この応答の前の状態にファイルを戻します。以降の応答による変更も元に戻します。',
    keptNote: 'そのままにしたファイルは、後から元に戻すことはできません。',
    commandsNote: 'モデルが実行したコマンドによる変更は元に戻しません。',
    loading: 'ファイルを確認しています…',
    nothing: '元に戻す内容はありません。ファイルはすでに元の状態です。',
    created: '応答が作成したファイル、削除されます',
    states: {
      ready: '元に戻します',
      changed: 'その後に変更あり、上書きしない限りそのまま',
      current: 'すでに元の状態',
      unsaved: '大きすぎて保存されていないため戻せません',
      unavailable: '現在の状態を読み取れません',
    },
    overwrite: 'その後に変更されたファイルも上書きする',
    overwriteHint: '応答の後に自分や他のプログラムが加えた変更は失われます。',
    confirm: '元に戻す',
    cancel: 'キャンセル',
    done: '{restored} 件を復元、{removed} 件を削除、{kept} 件はそのままにしました。',
    declined: '元に戻す操作をキャンセルしました。',
    failed: 'ファイルの変更を元に戻せませんでした: {error}',
  },
  zh: {
    action: '撤销文件更改',
    undone: '已撤销文件更改',
    partlyUndone: '已撤销部分文件更改',
    title: '撤销文件更改',
    intro: '将文件恢复到此回复之前的状态。之后的回复所做的更改也会一并撤销。',
    keptNote: '保持不变的文件之后将无法再恢复。',
    commandsNote: '模型运行的命令所做的更改不会撤销。',
    loading: '正在检查文件…',
    nothing: '没有可撤销的内容：文件已是原来的状态。',
    created: '由回复创建，将被删除',
    states: {
      ready: '将恢复',
      changed: '之后有更改，除非覆盖否则保留',
      current: '已是原来的状态',
      unsaved: '文件过大未保存，无法恢复',
      unavailable: '无法读取当前状态',
    },
    overwrite: '同时覆盖之后更改过的文件',
    overwriteHint: '回复之后由你或其他程序所做的修改将会丢失。',
    confirm: '撤销',
    cancel: '取消',
    done: '已恢复 {restored} 个、删除 {removed} 个，{kept} 个保持不变。',
    declined: '已取消撤销。',
    failed: '无法撤销文件更改：{error}',
  },
};

export function fillUndoCopy(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => (key in vars ? String(vars[key]) : match));
}

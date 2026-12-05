import type { Locale } from '../../shared/i18n/i18nCatalog';

/** Copy for deleting a model the saved settings still name, and for saved sessions whose model is gone. */
const en = {
  confirmTitle: 'Release the selection and delete?',
  referencesTitle: 'Delete the model and update your settings?',
  releaseIntro: '"{name}" is still in use by your settings. Deleting it also makes these changes:',
  selectedModel: 'The default model selection is cleared.',
  selectedProjector: 'The vision projector selection is cleared.',
  selectedDraft: 'The draft model selection is cleared.',
  speculativeOff: 'Speculative decoding ({type}) is turned off.',
  apiListed: 'It is removed from the models the external API lists.',
  sessionCompanion: 'Saved session "{name}": its projector or draft model is cleared.',
  sessionPrimary: 'Saved session "{name}" uses it as its model and needs another model before it can load.',
  profileSettings: 'Settings saved for this model, and its use as another model\'s projector or draft, are removed.',
  profileEntries: '{count} saved profile(s) stop using it as a projector or draft model.',
  irreversible: 'The file is removed permanently and the selection is not restored.',
  irreversibleFile: 'The file is removed permanently.',
  confirmLabel: 'Release and delete',
  cleanupFailed: 'The model was deleted, but some saved references could not be updated: {error}. AioLM tries again the next time it starts.',
  blockedSelected: 'This model is selected in your settings. Choose another model, projector or draft model before deleting it.',
  blockedLora: 'An enabled LoRA adapter uses this file. Turn the adapter off before deleting it.',
  blockedProviderBinding: 'A draft, embedding or LoRA option of a runtime uses this model. Remove that option before deleting it.',
  blockedSession: 'Session "{name}" is using this model. Stop it before deleting the model.',
  blockedOperation: 'Wait for the current model or benchmark operation to finish before deleting a model.',
  blockedExternal: 'Only models AioLM downloaded can be deleted here. Manage external folders and shared Hugging Face caches where they came from.',
  sessionModelMissing: 'The model file of this session no longer exists. Choose another model before loading it.',
  sessionModelMissingBadge: 'Model missing',
};
type Copy = { [K in keyof typeof en]: string };

export const modelDeletionCopy: Record<Locale, Copy> = {
  en,
  ko: {
    confirmTitle: '선택을 해제하고 삭제할까요?',
    referencesTitle: '모델을 삭제하고 설정을 정리할까요?',
    releaseIntro: '"{name}"은(는) 아직 설정에서 사용 중입니다. 삭제하면 다음도 함께 바뀝니다.',
    selectedModel: '기본 모델 선택이 해제됩니다.',
    selectedProjector: '비전 프로젝터 선택이 해제됩니다.',
    selectedDraft: '초안 모델 선택이 해제됩니다.',
    speculativeOff: '추측 디코딩({type})이 꺼집니다.',
    apiListed: '외부 API 모델 목록에서 빠집니다.',
    sessionCompanion: '저장된 세션 "{name}": 프로젝터 또는 초안 모델이 비워집니다.',
    sessionPrimary: '저장된 세션 "{name}"이(가) 이 모델을 기본 모델로 씁니다. 다른 모델을 골라야 불러올 수 있습니다.',
    profileSettings: '이 모델에 저장된 설정과, 다른 모델의 프로젝터나 초안 모델로 지정된 기록이 제거됩니다.',
    profileEntries: '저장된 프로필 {count}개에서 프로젝터나 초안 모델 지정이 해제됩니다.',
    irreversible: '파일은 영구히 삭제되며, 해제된 선택은 되돌아오지 않습니다.',
    irreversibleFile: '파일은 영구히 삭제됩니다.',
    confirmLabel: '선택 해제 후 삭제',
    cleanupFailed: '모델은 삭제했지만 일부 저장된 참조를 정리하지 못했습니다: {error}. 다음에 AioLM을 시작할 때 다시 정리합니다.',
    blockedSelected: '이 모델은 설정에서 선택되어 있습니다. 다른 모델, 프로젝터 또는 초안 모델을 고른 뒤 삭제하세요.',
    blockedLora: '켜져 있는 LoRA 어댑터가 이 파일을 사용합니다. 어댑터를 끈 뒤 삭제하세요.',
    blockedProviderBinding: '런타임의 초안, 임베딩 또는 LoRA 옵션이 이 모델을 사용합니다. 해당 옵션을 제거한 뒤 삭제하세요.',
    blockedSession: '세션 "{name}"이(가) 이 모델을 사용 중입니다. 세션을 멈춘 뒤 삭제하세요.',
    blockedOperation: '진행 중인 모델 작업이나 벤치마크가 끝난 뒤 삭제하세요.',
    blockedExternal: 'AioLM이 내려받은 모델만 여기서 삭제할 수 있습니다. 외부 폴더와 공유 Hugging Face 캐시는 원래 위치에서 관리하세요.',
    sessionModelMissing: '이 세션의 모델 파일이 더 이상 없습니다. 다른 모델을 고른 뒤 불러오세요.',
    sessionModelMissingBadge: '모델 없음',
  },
  ja: {
    confirmTitle: '選択を解除して削除しますか？',
    referencesTitle: 'モデルを削除して設定を更新しますか？',
    releaseIntro: '「{name}」はまだ設定で使用されています。削除すると次の変更も行われます。',
    selectedModel: '既定モデルの選択が解除されます。',
    selectedProjector: 'ビジョンプロジェクターの選択が解除されます。',
    selectedDraft: 'ドラフトモデルの選択が解除されます。',
    speculativeOff: '投機的デコード（{type}）がオフになります。',
    apiListed: '外部 API のモデル一覧から外れます。',
    sessionCompanion: '保存済みセッション「{name}」: プロジェクターまたはドラフトモデルが空になります。',
    sessionPrimary: '保存済みセッション「{name}」はこのモデルを主モデルとして使います。読み込むには別のモデルを選んでください。',
    profileSettings: 'このモデルに保存された設定と、他のモデルのプロジェクターやドラフトとしての指定が削除されます。',
    profileEntries: '保存済みプロファイル {count} 件で、プロジェクターまたはドラフトモデルの指定が解除されます。',
    irreversible: 'ファイルは完全に削除され、解除した選択は元に戻りません。',
    irreversibleFile: 'ファイルは完全に削除されます。',
    confirmLabel: '選択を解除して削除',
    cleanupFailed: 'モデルは削除しましたが、一部の保存済み参照を更新できませんでした: {error}。次回 AioLM の起動時に再度更新します。',
    blockedSelected: 'このモデルは設定で選択されています。別のモデル、プロジェクター、またはドラフトモデルを選んでから削除してください。',
    blockedLora: '有効な LoRA アダプターがこのファイルを使っています。アダプターをオフにしてから削除してください。',
    blockedProviderBinding: 'ランタイムのドラフト、埋め込み、または LoRA オプションがこのモデルを使っています。そのオプションを外してから削除してください。',
    blockedSession: 'セッション「{name}」がこのモデルを使用中です。停止してから削除してください。',
    blockedOperation: '進行中のモデル操作またはベンチマークが終わってから削除してください。',
    blockedExternal: 'ここで削除できるのは AioLM がダウンロードしたモデルだけです。外部フォルダーと共有 Hugging Face キャッシュは元の場所で管理してください。',
    sessionModelMissing: 'このセッションのモデルファイルはもうありません。別のモデルを選んでから読み込んでください。',
    sessionModelMissingBadge: 'モデルなし',
  },
  zh: {
    confirmTitle: '解除选择并删除？',
    referencesTitle: '删除模型并更新设置？',
    releaseIntro: '“{name}”仍在设置中使用。删除它还会进行以下更改：',
    selectedModel: '清除默认模型选择。',
    selectedProjector: '清除视觉投影器选择。',
    selectedDraft: '清除草稿模型选择。',
    speculativeOff: '关闭推测解码（{type}）。',
    apiListed: '从外部 API 列出的模型中移除。',
    sessionCompanion: '已保存的会话“{name}”：清空其投影器或草稿模型。',
    sessionPrimary: '已保存的会话“{name}”将其用作主模型，需要选择其他模型后才能加载。',
    profileSettings: '移除为此模型保存的设置，以及将其用作其他模型投影器或草稿的记录。',
    profileEntries: '{count} 个已保存的配置文件将不再把它用作投影器或草稿模型。',
    irreversible: '文件将被永久删除，已解除的选择不会恢复。',
    irreversibleFile: '文件将被永久删除。',
    confirmLabel: '解除选择并删除',
    cleanupFailed: '模型已删除，但部分已保存的引用未能更新：{error}。AioLM 下次启动时会再次尝试。',
    blockedSelected: '此模型已在设置中选择。请先选择其他模型、投影器或草稿模型再删除。',
    blockedLora: '已启用的 LoRA 适配器正在使用此文件。请先关闭适配器再删除。',
    blockedProviderBinding: '某个运行时的草稿、嵌入或 LoRA 选项正在使用此模型。请先移除该选项再删除。',
    blockedSession: '会话“{name}”正在使用此模型。请先停止它再删除。',
    blockedOperation: '请等待当前的模型操作或基准测试完成后再删除模型。',
    blockedExternal: '这里只能删除 AioLM 下载的模型。外部文件夹和共享的 Hugging Face 缓存请在其原位置管理。',
    sessionModelMissing: '此会话的模型文件已不存在。请先选择其他模型再加载。',
    sessionModelMissingBadge: '模型缺失',
  },
};

const BACKEND_REFUSALS: Record<string, keyof Copy> = {
  'select another model/projector/draft before deleting the active file': 'blockedSelected',
  'select another model/projector/draft before deleting this snapshot': 'blockedSelected',
  'select another configuration before deleting an enabled LoRA adapter': 'blockedLora',
  'remove draft, embedding or LoRA bindings before deleting this snapshot': 'blockedProviderBinding',
  'wait for the current model or benchmark operation to finish before deleting a model': 'blockedOperation',
};

/** The backend's deletion refusals in the user's language; any other message is shown as it came. */
export function deletionRefusal(message: string, locale: Locale): string {
  const copy = modelDeletionCopy[locale];
  const known = BACKEND_REFUSALS[message];
  if (known) return copy[known];
  const session = /^stop session '(.+)' before deleting a (?:model|snapshot) it is using$/.exec(message);
  if (session) return copy.blockedSession.replace('{name}', session[1]!);
  if (message.startsWith('only app-owned snapshots can be deleted')) return copy.blockedExternal;
  return message;
}

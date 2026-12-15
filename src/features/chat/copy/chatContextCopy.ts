import type { Locale } from '@/shared/i18n/i18nCatalog';

interface ChatContextCopy {
  /** Shown while the model summarizes earlier messages before a request. */
  summarizing: string;
  /** Shown with the request that used a new summary. */
  summarized: string;
  /** The summary request failed and the oldest messages were left out; `{error}` is why. */
  summaryFailed: string;
  /** The summary request failed and the conversation went as it was; `{error}` is why. */
  summaryFailedKept: string;
  /** The divider after the last message a summary covers. */
  summaryDivider: string;
  showSummary: string;
  hideSummary: string;
  /** A reply's older tool results were shortened to fit; `{count}` of them. */
  toolResultsPruned: string;
  /** The engine dropped part of the prompt without saying so; the reply is written again. */
  silentCut: string;
  /** The same, when nothing could be made smaller; the reply stays. */
  silentCutKept: string;
}

/** Copy for keeping a long conversation inside the model's context window. */
export const chatContextCopy: Record<Locale, ChatContextCopy> = {
  en: {
    summarizing: 'Summarizing earlier messages to fit the context window…',
    summarized: 'Earlier messages were summarized to fit the context window. They stay on screen; requests send the summary in their place.',
    summaryFailed: 'Could not summarize earlier messages ({error}), so the oldest were left out of this request instead.',
    summaryFailedKept: 'Could not summarize earlier messages ({error}), so the conversation was sent as it is.',
    summaryDivider: 'Messages above are sent as a summary',
    showSummary: 'Show summary',
    hideSummary: 'Hide summary',
    toolResultsPruned: '{count} earlier tool result(s) in this reply were shortened to fit the context window.',
    silentCut: 'The engine left out the start of the conversation without saying so, so the reply was written again from a version that fits.',
    silentCutKept: 'The engine left out the start of the conversation without saying so. Later messages are summarized to fit its context.',
  },
  ko: {
    summarizing: '컨텍스트 창에 맞추기 위해 이전 메시지를 요약하는 중…',
    summarized: '컨텍스트 창에 맞추기 위해 이전 메시지를 요약했습니다. 메시지는 화면에 그대로 남고, 요청에는 요약을 대신 보냅니다.',
    summaryFailed: '이전 메시지를 요약하지 못해({error}) 이번 요청에서는 가장 오래된 메시지를 뺐습니다.',
    summaryFailedKept: '이전 메시지를 요약하지 못해({error}) 대화를 그대로 보냈습니다.',
    summaryDivider: '위 메시지는 요약으로 전송됩니다',
    showSummary: '요약 보기',
    hideSummary: '요약 숨기기',
    toolResultsPruned: '컨텍스트 창에 맞추기 위해 이 응답의 이전 도구 결과 {count}개를 줄였습니다.',
    silentCut: '엔진이 알리지 않고 대화 앞부분을 빼고 처리해서, 컨텍스트에 맞춘 대화로 응답을 다시 작성했습니다.',
    silentCutKept: '엔진이 알리지 않고 대화 앞부분을 빼고 처리했습니다. 이후 메시지는 엔진의 컨텍스트에 맞게 요약합니다.',
  },
  ja: {
    summarizing: 'コンテキストウィンドウに収めるため以前のメッセージを要約しています…',
    summarized: 'コンテキストウィンドウに収めるため以前のメッセージを要約しました。メッセージは画面に残り、リクエストには要約を代わりに送ります。',
    summaryFailed: '以前のメッセージを要約できなかったため（{error}）、このリクエストでは最も古いメッセージを除きました。',
    summaryFailedKept: '以前のメッセージを要約できなかったため（{error}）、会話をそのまま送信しました。',
    summaryDivider: '上のメッセージは要約として送信されます',
    showSummary: '要約を表示',
    hideSummary: '要約を隠す',
    toolResultsPruned: 'コンテキストウィンドウに収めるため、この応答の以前のツール結果 {count} 件を短くしました。',
    silentCut: 'エンジンが通知なしに会話の冒頭を省いて処理したため、コンテキストに収めた会話で応答を書き直しました。',
    silentCutKept: 'エンジンが通知なしに会話の冒頭を省いて処理しました。以降のメッセージはエンジンのコンテキストに収まるよう要約します。',
  },
  zh: {
    summarizing: '正在总结之前的消息以适应上下文窗口…',
    summarized: '为适应上下文窗口，已总结之前的消息。消息仍显示在屏幕上，请求中改为发送该总结。',
    summaryFailed: '无法总结之前的消息（{error}），因此本次请求省略了最早的消息。',
    summaryFailedKept: '无法总结之前的消息（{error}），因此按原样发送了对话。',
    summaryDivider: '以上消息将以总结的形式发送',
    showSummary: '显示总结',
    hideSummary: '隐藏总结',
    toolResultsPruned: '为适应上下文窗口，已缩短此回复中之前的 {count} 个工具结果。',
    silentCut: '引擎在未提示的情况下省略了对话开头，因此已按适合上下文的对话重新生成回复。',
    silentCutKept: '引擎在未提示的情况下省略了对话开头。之后的消息会进行总结以适应引擎的上下文。',
  },
};

export function fillContextCopy(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => (key in vars ? String(vars[key]) : match));
}

interface ChatContextMeterCopy {
  /** Names the meter for assistive technology. */
  label: string;
  /** `{used}` of `{size}` tokens, `{percent}` of the context. */
  used: string;
  /** Only the count, when the context size is not known yet. */
  usedOnly: string;
  /** `{used}` of `{size}` tokens (`{percent}%`), estimated from text when the engine gives no count. */
  estimatedUsed: string;
  /** Estimated `{used}` tokens, when neither size nor engine count is known. */
  estimatedUsedOnly: string;
  /** Explains why the meter shows an estimated count instead of an engine count. */
  estimated: string;
  /** Where the context size came from. */
  sources: Record<'engine' | 'config' | 'user' | 'model' | 'assumed', string>;
  /** When earlier messages get summarized; `{percent}` is the threshold. */
  summary: string;
  /** The count is from another model than the one now selected. */
  stale: string;
  /** The meter opens the size dialog. */
  setHint: string;
  /** Short button suffix shown once when the engine reports neither size nor token counts. */
  setSizeAction: string;
  /** Tooltip prompt shown once when the engine reports neither size nor token counts. */
  setSizePrompt: string;
  sizeTitle: string;
  sizeIntro: string;
  sizeLabel: string;
  sizeHint: string;
  sizeInvalid: string;
  save: string;
  cancel: string;
}

/** Copy for the composer's context meter and the size a user can set for an engine that does not report one. */
export const chatContextMeterCopy: Record<Locale, ChatContextMeterCopy> = {
  en: {
    label: 'Context used',
    used: 'The conversation fills {used} of {size} tokens of context ({percent}%), by the engine\'s count for the last reply.',
    usedOnly: 'The conversation fills {used} tokens of context, by the engine\'s count for the last reply.',
    estimatedUsed: 'Estimated {used} of {size} tokens of context ({percent}%) from the conversation text.',
    estimatedUsedOnly: 'Estimated {used} tokens of context from the conversation text.',
    estimated: 'No engine token count is available for the current conversation.',
    sources: {
      engine: 'The engine reported this size, or showed it by rejecting or cutting a request.',
      config: 'This size comes from the session settings.',
      user: 'You set this size.',
      model: 'This is the model\'s own maximum; the engine does not report the size it runs with.',
      assumed: 'This size is assumed: the engine does not report one.',
    },
    summary: 'Past {percent}%, earlier messages are summarized before the next message is sent.',
    stale: 'Counted by the previously selected model; updated after the next reply.',
    setHint: 'Click to set the context size.',
    setSizeAction: 'Set size',
    setSizePrompt: 'This engine reports neither its context size nor token counts. Click to enter the context size so earlier messages are summarized at the right time.',
    sizeTitle: 'Context size',
    sizeIntro: 'This engine does not report how much context the model runs with. Enter it so chat summarizes earlier messages at the right time.',
    sizeLabel: 'Context size (tokens)',
    sizeHint: 'Leave empty to go back to the automatic size.',
    sizeInvalid: 'Enter a whole number of at least 256.',
    save: 'Save',
    cancel: 'Cancel',
  },
  ko: {
    label: '사용한 컨텍스트',
    used: '대화가 컨텍스트 {size}토큰 중 {used}토큰을 차지합니다({percent}%). 마지막 응답 때 엔진이 센 값 기준입니다.',
    usedOnly: '대화가 컨텍스트 {used}토큰을 차지합니다. 마지막 응답 때 엔진이 센 값 기준입니다.',
    estimatedUsed: '대화 글자로 어림한 컨텍스트 사용량이 {size}토큰 중 약 {used}토큰({percent}%)입니다.',
    estimatedUsedOnly: '대화 글자로 어림한 컨텍스트 사용량이 약 {used}토큰입니다.',
    estimated: '현재 대화에 엔진이 센 토큰 수가 없습니다.',
    sources: {
      engine: '엔진이 알려 주었거나, 요청을 거부하거나 잘라 내면서 드러난 크기입니다.',
      config: '세션 설정의 크기입니다.',
      user: '직접 정한 크기입니다.',
      model: '모델이 지원하는 최대 크기입니다. 엔진이 실제로 쓰는 크기를 알려 주지 않습니다.',
      assumed: '가정한 크기입니다. 엔진이 크기를 알려 주지 않습니다.',
    },
    summary: '{percent}%를 넘으면 다음 메시지를 보내기 전에 이전 메시지를 요약합니다.',
    stale: '이전에 선택한 모델 기준의 값입니다. 다음 응답 후 갱신됩니다.',
    setHint: '눌러서 컨텍스트 크기를 정합니다.',
    setSizeAction: '크기 설정',
    setSizePrompt: '이 엔진은 컨텍스트 크기와 토큰 수를 모두 알려 주지 않습니다. 눌러서 컨텍스트 크기를 입력하면 알맞은 때에 이전 메시지를 요약합니다.',
    sizeTitle: '컨텍스트 크기',
    sizeIntro: '이 엔진은 모델이 쓰는 컨텍스트 크기를 알려 주지 않습니다. 크기를 입력하면 알맞은 때에 이전 메시지를 요약합니다.',
    sizeLabel: '컨텍스트 크기(토큰)',
    sizeHint: '비워 두면 자동으로 정한 크기로 돌아갑니다.',
    sizeInvalid: '256 이상의 정수를 입력하세요.',
    save: '저장',
    cancel: '취소',
  },
  ja: {
    label: '使用中のコンテキスト',
    used: '会話はコンテキスト {size} トークンのうち {used} トークンを占めています（{percent}%）。最後の応答でエンジンが数えた値に基づきます。',
    usedOnly: '会話はコンテキスト {used} トークンを占めています。最後の応答でエンジンが数えた値に基づきます。',
    estimatedUsed: '会話テキストから推定したコンテキスト使用量は {size} トークン中 約 {used} トークン（{percent}%）です。',
    estimatedUsedOnly: '会話テキストから推定したコンテキスト使用量は約 {used} トークンです。',
    estimated: '現在の会話にはエンジンのトークン計測値がありません。',
    sources: {
      engine: 'エンジンが報告したサイズ、またはリクエストの拒否や切り捨てで判明したサイズです。',
      config: 'セッション設定のサイズです。',
      user: 'ユーザーが設定したサイズです。',
      model: 'モデル自体の最大サイズです。エンジンは実際に使うサイズを報告しません。',
      assumed: '仮定のサイズです。エンジンはサイズを報告しません。',
    },
    summary: '{percent}% を超えると、次のメッセージを送る前に以前のメッセージを要約します。',
    stale: '以前に選択したモデルでの値です。次の応答の後に更新されます。',
    setHint: 'クリックしてコンテキストサイズを設定します。',
    setSizeAction: 'サイズ設定',
    setSizePrompt: 'このエンジンはコンテキストサイズもトークン数も報告しません。クリックしてコンテキストサイズを設定すると、適切なタイミングで以前のメッセージを要約します。',
    sizeTitle: 'コンテキストサイズ',
    sizeIntro: 'このエンジンはモデルが使うコンテキストサイズを報告しません。入力すると、適切なタイミングで以前のメッセージを要約します。',
    sizeLabel: 'コンテキストサイズ（トークン）',
    sizeHint: '空欄にすると自動のサイズに戻ります。',
    sizeInvalid: '256 以上の整数を入力してください。',
    save: '保存',
    cancel: 'キャンセル',
  },
  zh: {
    label: '已用上下文',
    used: '对话占用了 {size} 个上下文令牌中的 {used} 个（{percent}%），依据引擎对上一条回复的计数。',
    usedOnly: '对话占用了 {used} 个上下文令牌，依据引擎对上一条回复的计数。',
    estimatedUsed: '根据对话文本估算，上下文占用了 {size} 个令牌中的约 {used} 个（{percent}%）。',
    estimatedUsedOnly: '根据对话文本估算，上下文占用了约 {used} 个令牌。',
    estimated: '当前对话没有引擎报告的令牌数。',
    sources: {
      engine: '此大小由引擎报告，或在引擎拒绝或截断请求时得知。',
      config: '此大小来自会话设置。',
      user: '此大小由你设置。',
      model: '这是模型自身的最大值；引擎未报告实际使用的大小。',
      assumed: '此大小为假定值：引擎未报告大小。',
    },
    summary: '超过 {percent}% 后，会在发送下一条消息前总结之前的消息。',
    stale: '这是之前所选模型的计数；将在下一条回复后更新。',
    setHint: '点击设置上下文大小。',
    setSizeAction: '设置大小',
    setSizePrompt: '此引擎既不报告上下文大小也不报告令牌数。点击输入上下文大小，以便在合适的时机总结之前的消息。',
    sizeTitle: '上下文大小',
    sizeIntro: '此引擎未报告模型使用的上下文大小。输入后，会在合适的时机总结之前的消息。',
    sizeLabel: '上下文大小（令牌）',
    sizeHint: '留空则恢复为自动大小。',
    sizeInvalid: '请输入不小于 256 的整数。',
    save: '保存',
    cancel: '取消',
  },
};

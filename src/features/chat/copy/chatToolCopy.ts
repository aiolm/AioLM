import type { Locale } from '@/shared/i18n/i18nCatalog';
import type { ChatToolAccessMode } from '@/shared/api/chatTools';
import type { ChatToolActivityStatus } from '@/shared/api/types/conversations';

interface ChatToolCopy {
  toolNames: Record<string, string>;
  status: Record<ChatToolActivityStatus, string>;
  readSkill: string;
  mcpTool: string;
  output: string;
  exitCode: string;
  timedOut: string;
  sources: string;
  approvalTitle: string;
  approvalOutside: string;
  approvalCreate: string;
  approvalReplace: string;
  approvalFolder: string;
  approvalCommand: string;
  approvalContent: string;
  approvalChange: string;
  approvalNative: string;
  keepAllow: string;
  keepScope: string;
  keepReadFolder: string;
  keepCommandPrefix: string;
  keepCommandExact: string;
  rejected: string;
  instructOpen: string;
  instructLabel: string;
  instructPlaceholder: string;
  instructHint: string;
  instructSend: string;
  instructCancel: string;
  failed: string;
  roundLimit: string;
  checkpointStatus: string;
  checkpointRoundTitle: string;
  checkpointRoundBody: string;
  checkpointLoopTitle: string;
  checkpointLoopRepeatedFailure: string;
  checkpointLoopErrorStreak: string;
  checkpointLoopNoProgress: string;
  checkpointLoopCycle: string;
  checkpointContinueRounds: string;
  checkpointContinue: string;
  checkpointContinueAnyway: string;
  checkpointWrapUp: string;
  checkpointStop: string;
  resultTooLarge: string;
  accessLabel: string;
  accessHint: string;
  modes: Record<ChatToolAccessMode, string>;
  modeHints: Record<ChatToolAccessMode, string>;
  modeDeclined: string;
  folderFailed: string;
  statusLabel: string;
  workLog: string;
  workSteps: string;
  workFailed: string;
  statusOpenFolder: string;
  addMenu: string;
  webSearchSettings: string;
  webSearchOff: string;
  webSettingsTitle: string;
  webSettingsHint: string;
  close: string;
  webSearchToggle: string;
  webSearchHint: string;
  autoSkills: string;
  autoSkillsOff: string;
  autoSkillsHint: string;
  searchProvider: string;
  /** What sets each search provider apart: short tags, then a sentence or two. */
  providers: Record<"duckduckgo" | "brave" | "tavily" | "searxng", { tags: string[]; detail: string }>;
  providerLink: string;
  providerMore: string;
  providerLinkLabel: string;
  apiKey: string;
  removeKey: string;
  keySaved: string;
  searxngAddress: string;
  save: string;
  webFailed: string;
  webErrors: {
    duckduckgoRefused: string;
    webDisabled: string;
    keyMissing: string;
    keyRefused: string;
    rateLimited: string;
    searxngMissing: string;
  };
}

/** Copy for the chat's built-in tools, their approval card and the status bar. */
export const chatToolCopy: Record<Locale, ChatToolCopy> = {
  en: {
    toolNames: {
      aiolm_list_directory: 'List folder', aiolm_read_file: 'Read file', aiolm_find_files: 'Find files',
      aiolm_write_file: 'Write file', aiolm_edit_file: 'Edit file', aiolm_run_command: 'Run command',
      aiolm_web_search: 'Web search', aiolm_web_fetch: 'Read page',
    },
    status: { running: 'Running', waiting: 'Waiting for approval', done: 'Done', failed: 'Failed', rejected: 'Rejected', cancelled: 'Stopped' },
    readSkill: 'Read skill',
    mcpTool: 'MCP tool',
    output: 'Output',
    exitCode: 'exit {code}',
    timedOut: 'timed out',
    sources: 'Sources',
    approvalTitle: 'Approval required',
    approvalOutside: 'Outside the work folder',
    approvalCreate: 'Create',
    approvalReplace: 'Replace',
    approvalFolder: 'Folder',
    approvalCommand: 'Command',
    approvalContent: 'Content',
    approvalChange: 'Change',
    approvalNative: 'After you approve here, the system asks once more.',
    keepAllow: 'Allow for this chat',
    keepScope: 'Allow for this chat covers {rule}. It ends when the chat is deleted or AioLM closes.',
    keepReadFolder: 'reading files in {path}',
    keepCommandPrefix: '“{prefix} …” commands in the work folder',
    keepCommandExact: 'running exactly “{prefix}” again',
    rejected: 'The tool call was rejected.',
    instructOpen: 'Reject and instruct',
    instructLabel: 'What to do instead',
    instructPlaceholder: 'For example: list the files first instead of deleting them',
    instructHint: 'Rejects this call and sends your instruction right away. The model sees the call it asked for, that you rejected it, and your instruction.',
    instructSend: 'Reject and send',
    instructCancel: 'Cancel',
    failed: 'The tool call failed: {error}',
    roundLimit: 'Stopped after {count} tool rounds in one reply. Send a message to continue.',
    checkpointStatus: 'Tool pause',
    checkpointRoundTitle: 'Paused after {count} tool rounds',
    checkpointRoundBody: 'All completed tool context is preserved. Continue for more rounds, or ask the model to summarize and finish.',
    checkpointLoopTitle: 'Paused — repeated tool loop detected',
    checkpointLoopRepeatedFailure: '{tool} failed the same way {count} times in a row.',
    checkpointLoopErrorStreak: '{tool} failed {count} consecutive rounds in a row.',
    checkpointLoopNoProgress: '{tool} ran {count} times in a row with the same input and result.',
    checkpointLoopCycle: 'The model repeated the same sequence of tool calls without progress.',
    checkpointContinueRounds: 'Continue (+{count})',
    checkpointContinue: 'Continue',
    checkpointContinueAnyway: 'Continue anyway',
    checkpointWrapUp: 'Summarize & finish',
    checkpointStop: 'Stop',
    resultTooLarge: 'The tool results ({tokens} tokens) do not fit in the context budget ({budget} tokens).',
    accessLabel: 'Approvals',
    accessHint: 'Whether the model asks before it edits files or runs commands in this chat',
    modes: { ask: 'Ask', workspace: 'Work folder', full: 'Full access' },
    modeHints: {
      ask: 'Reads inside the work folder run; writes, commands and anything outside ask first.',
      workspace: 'Everything inside the work folder runs; anything outside asks first.',
      full: 'Everything runs without asking, anywhere. Ends when AioLM quits.',
    },
    modeDeclined: 'The access change was declined.',
    folderFailed: 'The access mode could not be changed: {error}',
    statusLabel: 'Conversation tools',
    workLog: 'Work log',
    workSteps: '{count} steps',
    workFailed: '{count} failed',
    statusOpenFolder: 'Open {path}',
    addMenu: 'Add files and tools',
    webSearchSettings: 'Web search settings',
    webSearchOff: 'Turn off web search',
    webSettingsTitle: 'Web search settings',
    webSettingsHint: 'When web search is on in the + menu, the model searches with the service chosen here. Your search terms are sent to that service.',
    close: 'Close',
    webSearchToggle: 'Web search',
    webSearchHint: 'Let the model search the web and read pages; queries leave this computer',
    autoSkills: 'Automatic skills',
    autoSkillsOff: 'Turn off automatic skills',
    autoSkillsHint: 'Let the model look through your skills and read the ones it needs in this conversation. Off, only skills chosen with /skills apply',
    searchProvider: 'Search provider',
    providers: {
      duckduckgo: { tags: ['Free', 'No key', 'Privacy-minded'], detail: 'Reads DuckDuckGo\'s results page rather than an official API, so it works right away. Searching many times in a short while can get searches refused for a time.' },
      brave: { tags: ['API key', 'Own index', 'Monthly free credit'], detail: 'Brave\'s official API, backed by its own web index; steady and quick. Signing up asks for a card; use beyond the monthly free credit is billed.' },
      tavily: { tags: ['API key', 'Built for AI', 'Free plan'], detail: 'A search API made for AI agents that returns the relevant passage of each page with the result. The free plan needs no card and gives monthly credits; a basic search uses one.' },
      searxng: { tags: ['Free', 'Self-hosted', 'Many engines'], detail: 'Open-source metasearch that combines results from many engines. Needs the address of a server you run, with the JSON format turned on in its settings; most public servers turn it off.' },
    },
    providerLink: 'Pricing and sign-up',
    providerMore: 'Learn more',
    providerLinkLabel: '{name}: {link} (opens in your browser)',
    apiKey: 'API key',
    removeKey: 'Remove key',
    keySaved: 'A key is saved in the system credential store.',
    searxngAddress: 'SearXNG address',
    save: 'Save',
    webFailed: 'The web search setting could not be changed: {error}',
    webErrors: {
      duckduckgoRefused: 'DuckDuckGo refused the automated search. Try again later or choose another provider in Web search settings under the + menu.',
      webDisabled: 'Web search is turned off. Turn on Web search in the + menu beside the message box.',
      keyMissing: 'The search provider API key is missing. Add it in Web search settings under the + menu.',
      keyRefused: 'The search provider refused the API key. Check it in Web search settings under the + menu.',
      rateLimited: 'The search provider is rate limiting searches. Try again later or choose another provider in Web search settings under the + menu.',
      searxngMissing: 'Set the SearXNG address in Web search settings under the + menu.',
    },
  },
  ko: {
    toolNames: {
      aiolm_list_directory: '폴더 목록', aiolm_read_file: '파일 읽기', aiolm_find_files: '파일 찾기',
      aiolm_write_file: '파일 쓰기', aiolm_edit_file: '파일 편집', aiolm_run_command: '명령 실행',
      aiolm_web_search: '웹 검색', aiolm_web_fetch: '페이지 읽기',
    },
    status: { running: '실행 중', waiting: '승인 대기', done: '완료', failed: '실패', rejected: '거부됨', cancelled: '중지됨' },
    readSkill: '스킬 읽기',
    mcpTool: 'MCP 도구',
    output: '출력',
    exitCode: '종료 코드 {code}',
    timedOut: '시간 초과',
    sources: '출처',
    approvalTitle: '승인 필요',
    approvalOutside: '작업 폴더 밖',
    approvalCreate: '새로 만들기',
    approvalReplace: '덮어쓰기',
    approvalFolder: '폴더',
    approvalCommand: '명령',
    approvalContent: '내용',
    approvalChange: '변경',
    approvalNative: '여기서 승인하면 시스템이 한 번 더 확인합니다.',
    keepAllow: '이 대화에서 계속 허용',
    keepScope: '계속 허용 범위: {rule}. 대화를 지우거나 AioLM을 닫으면 사라집니다.',
    keepReadFolder: '{path} 안의 파일 읽기',
    keepCommandPrefix: '작업 폴더에서 실행하는 “{prefix} …” 명령',
    keepCommandExact: '“{prefix}” 명령을 그대로 다시 실행',
    rejected: '도구 호출을 거부했습니다.',
    instructOpen: '거부하고 지시하기',
    instructLabel: '대신 할 일',
    instructPlaceholder: '예: 지우지 말고 먼저 파일 목록을 보여 줘',
    instructHint: '이 호출을 거부하고 지시를 바로 보냅니다. 모델은 요청했던 호출, 그 호출이 거부된 사실, 지시를 함께 받습니다.',
    instructSend: '거부하고 보내기',
    instructCancel: '취소',
    failed: '도구 호출이 실패했습니다: {error}',
    roundLimit: '한 응답에서 도구를 {count}번 호출해 멈췄습니다. 계속하려면 메시지를 보내세요.',
    checkpointStatus: '도구 일시 정지',
    checkpointRoundTitle: '도구 {count}라운드 실행 후 일시 정지',
    checkpointRoundBody: '지금까지 실행한 도구 결과와 문맥이 그대로 유지됩니다. 계속 진행하거나 여기까지 정리해 답변을 마무리할 수 있습니다.',
    checkpointLoopTitle: '반복 루프가 감지되어 일시 정지했습니다',
    checkpointLoopRepeatedFailure: '{tool} 호출이 같은 오류로 {count}회 연속 실패했습니다.',
    checkpointLoopErrorStreak: '{tool} 도구가 {count}라운드 연속 실패했습니다.',
    checkpointLoopNoProgress: '{tool} 호출이 같은 입력과 결과로 {count}회 연속 반복되었습니다.',
    checkpointLoopCycle: '모델이 진전 없이 같은 도구 호출 패턴을 반복했습니다.',
    checkpointContinueRounds: '계속 (+{count}라운드)',
    checkpointContinue: '계속 진행',
    checkpointContinueAnyway: '무시하고 계속',
    checkpointWrapUp: '여기까지 정리',
    checkpointStop: '멈추기',
    resultTooLarge: '도구 결과({tokens} 토큰)가 컨텍스트 예산({budget} 토큰)을 넘습니다.',
    accessLabel: '파일 작업 승인',
    accessHint: '이 채팅에서 모델이 파일을 고치거나 명령을 실행하기 전에 물어볼지 정합니다',
    modes: { ask: '매번 묻기', workspace: '작업 폴더 내 허용', full: '전체 허용(위험)' },
    modeHints: {
      ask: '작업 폴더 안 읽기는 바로 실행하고, 쓰기·명령·폴더 밖 접근은 먼저 묻습니다.',
      workspace: '작업 폴더 안에서는 모두 바로 실행하고, 폴더 밖 접근은 먼저 묻습니다.',
      full: '어디서든 묻지 않고 실행합니다. AioLM을 종료하면 해제됩니다.',
    },
    modeDeclined: '접근 변경을 거절했습니다.',
    folderFailed: '접근 모드를 바꾸지 못했습니다: {error}',
    statusLabel: '대화 도구',
    workLog: '작업 기록',
    workSteps: '{count}단계 작업',
    workFailed: '{count}개 실패',
    statusOpenFolder: '{path} 열기',
    addMenu: '파일·도구 추가',
    webSearchSettings: '웹 검색 설정',
    webSearchOff: '웹 검색 끄기',
    webSettingsTitle: '웹 검색 설정',
    webSettingsHint: '＋ 메뉴에서 웹 검색을 켜면 모델이 여기서 고른 서비스로 검색합니다. 검색어는 그 서비스로 전송됩니다.',
    close: '닫기',
    webSearchToggle: '웹 검색',
    webSearchHint: '모델이 웹을 검색하고 페이지를 읽도록 허용합니다. 검색어가 외부로 전송됩니다',
    autoSkills: '스킬 자동 사용',
    autoSkillsOff: '스킬 자동 사용 끄기',
    autoSkillsHint: '이 대화에서 모델이 스킬 목록을 훑어보고 필요한 스킬을 스스로 읽습니다. 끄면 /skills로 고른 스킬만 적용됩니다',
    searchProvider: '검색 제공자',
    providers: {
      duckduckgo: { tags: ['무료', '키 불필요', '개인정보 보호'], detail: '공식 API 대신 DuckDuckGo 검색 결과 페이지를 읽어서 바로 쓸 수 있습니다. 짧은 시간에 여러 번 검색하면 한동안 거부될 수 있습니다.' },
      brave: { tags: ['API 키', '자체 색인', '매달 무료 크레딧'], detail: 'Brave가 자체 웹 색인으로 제공하는 공식 API로, 결과가 안정적이고 빠릅니다. 가입할 때 카드 등록이 필요하고, 매달 주는 무료 크레딧을 넘으면 요금이 청구됩니다.' },
      tavily: { tags: ['API 키', 'AI 전용', '무료 요금제'], detail: 'AI 에이전트용으로 만든 검색 API로, 결과마다 페이지의 관련 본문을 함께 돌려줍니다. 무료 요금제는 카드 없이 매달 크레딧을 주며, 기본 검색 한 번에 1크레딧을 씁니다.' },
      searxng: { tags: ['무료', '직접 운영', '여러 검색 엔진'], detail: '여러 검색 엔진의 결과를 모아 주는 오픈 소스 메타 검색입니다. 직접 운영하는 서버 주소가 필요하고, 그 서버 설정에서 JSON 형식을 켜야 합니다. 대부분의 공개 서버는 이를 꺼 둡니다.' },
    },
    providerLink: '요금·가입 안내',
    providerMore: '자세히 보기',
    providerLinkLabel: '{name}: {link} (브라우저에서 열림)',
    apiKey: 'API 키',
    removeKey: '키 삭제',
    keySaved: '키가 시스템 자격 증명 저장소에 저장되어 있습니다.',
    searxngAddress: 'SearXNG 주소',
    save: '저장',
    webFailed: '웹 검색 설정을 바꾸지 못했습니다: {error}',
    webErrors: {
      duckduckgoRefused: 'DuckDuckGo가 자동 검색 요청을 거부했습니다. 잠시 후 다시 시도하거나 + 메뉴의 웹 검색 설정에서 다른 제공자를 선택하세요.',
      webDisabled: '웹 검색이 꺼져 있습니다. 입력창 옆의 + 메뉴에서 웹 검색을 켜세요.',
      keyMissing: '검색 제공자의 API 키가 설정되지 않았습니다. + 메뉴의 웹 검색 설정에서 API 키를 추가하세요.',
      keyRefused: '검색 제공자가 API 키를 거부했습니다. + 메뉴의 웹 검색 설정에서 키를 확인하세요.',
      rateLimited: '검색 제공자의 요청 한도를 초과했습니다. 잠시 후 다시 시도하거나 + 메뉴의 웹 검색 설정에서 다른 제공자를 선택하세요.',
      searxngMissing: '+ 메뉴의 웹 검색 설정에서 SearXNG 주소를 입력하세요.',
    },
  },
  ja: {
    toolNames: {
      aiolm_list_directory: 'フォルダー一覧', aiolm_read_file: 'ファイルを読む', aiolm_find_files: 'ファイルを検索',
      aiolm_write_file: 'ファイルを書く', aiolm_edit_file: 'ファイルを編集', aiolm_run_command: 'コマンド実行',
      aiolm_web_search: 'ウェブ検索', aiolm_web_fetch: 'ページを読む',
    },
    status: { running: '実行中', waiting: '承認待ち', done: '完了', failed: '失敗', rejected: '拒否', cancelled: '停止' },
    readSkill: 'スキルを読む',
    mcpTool: 'MCP ツール',
    output: '出力',
    exitCode: '終了コード {code}',
    timedOut: 'タイムアウト',
    sources: '出典',
    approvalTitle: '承認が必要です',
    approvalOutside: '作業フォルダーの外',
    approvalCreate: '新規作成',
    approvalReplace: '上書き',
    approvalFolder: 'フォルダー',
    approvalCommand: 'コマンド',
    approvalContent: '内容',
    approvalChange: '変更',
    approvalNative: 'ここで承認すると、システムがもう一度確認します。',
    keepAllow: 'この会話では常に許可',
    keepScope: '常に許可の範囲: {rule}。会話を削除するか AioLM を閉じると消えます。',
    keepReadFolder: '{path} 内のファイルの読み取り',
    keepCommandPrefix: '作業フォルダーで実行する「{prefix} …」コマンド',
    keepCommandExact: '「{prefix}」をそのまま再実行',
    rejected: 'ツール呼び出しを拒否しました。',
    instructOpen: '拒否して指示する',
    instructLabel: '代わりにしてほしいこと',
    instructPlaceholder: '例: 削除せずに、まずファイル一覧を表示して',
    instructHint: 'この呼び出しを拒否し、指示をすぐに送信します。モデルは要求した呼び出し、それが拒否されたこと、指示をまとめて受け取ります。',
    instructSend: '拒否して送信',
    instructCancel: 'キャンセル',
    failed: 'ツール呼び出しに失敗しました: {error}',
    roundLimit: '1 つの応答でツールを {count} 回呼び出したため停止しました。続けるにはメッセージを送信してください。',
    checkpointStatus: 'ツール一時停止',
    checkpointRoundTitle: 'ツールを {count} ラウンド実行して一時停止しました',
    checkpointRoundBody: 'これまでのツール結果とコンテキストは保持されています。このまま続行するか、ここまでの内容をまとめて回答を終了できます。',
    checkpointLoopTitle: '繰り返しのループを検出したため一時停止しました',
    checkpointLoopRepeatedFailure: '{tool} が同じエラーで {count} 回連続失敗しました。',
    checkpointLoopErrorStreak: '{tool} が {count} ラウンド連続で失敗しました。',
    checkpointLoopNoProgress: '{tool} が同じ入力と結果で {count} 回連続して繰り返されました。',
    checkpointLoopCycle: 'モデルが進展なく同じツール呼び出しパターンを繰り返しました。',
    checkpointContinueRounds: '続行（+{count} ラウンド）',
    checkpointContinue: '続行',
    checkpointContinueAnyway: 'このまま続行',
    checkpointWrapUp: 'ここまでの内容をまとめる',
    checkpointStop: '停止',
    resultTooLarge: 'ツールの結果（{tokens} トークン）がコンテキストの上限（{budget} トークン）を超えています。',
    accessLabel: 'ファイル操作の承認',
    accessHint: 'このチャットで、モデルがファイルを変更したりコマンドを実行したりする前に確認するかを決めます',
    modes: { ask: '毎回確認', workspace: '作業フォルダーは自動', full: 'フルアクセス' },
    modeHints: {
      ask: '作業フォルダー内の読み取りはすぐに実行し、書き込み・コマンド・フォルダー外は先に確認します。',
      workspace: '作業フォルダー内はすべてすぐに実行し、フォルダー外は先に確認します。',
      full: 'どこでも確認せずに実行します。AioLM を終了すると解除されます。',
    },
    modeDeclined: 'アクセスの変更を拒否しました。',
    folderFailed: 'アクセスモードを変更できませんでした: {error}',
    statusLabel: '会話のツール',
    workLog: '作業ログ',
    workSteps: '{count} ステップの作業',
    workFailed: '{count} 件失敗',
    statusOpenFolder: '{path} を開く',
    addMenu: 'ファイル・ツールを追加',
    webSearchSettings: 'ウェブ検索の設定',
    webSearchOff: 'ウェブ検索をオフ',
    webSettingsTitle: 'ウェブ検索の設定',
    webSettingsHint: '＋ メニューでウェブ検索をオンにすると、モデルはここで選んだサービスで検索します。検索語はそのサービスに送信されます。',
    close: '閉じる',
    webSearchToggle: 'ウェブ検索',
    webSearchHint: 'モデルにウェブ検索とページの読み取りを許可します。検索語は外部に送信されます',
    autoSkills: 'スキルの自動使用',
    autoSkillsOff: 'スキルの自動使用をオフ',
    autoSkillsHint: 'この会話でモデルがスキル一覧を確認し、必要なスキルを自分で読み込みます。オフにすると/skillsで選んだスキルだけを適用します',
    searchProvider: '検索プロバイダー',
    providers: {
      duckduckgo: { tags: ['無料', 'キー不要', 'プライバシー重視'], detail: '公式 API ではなく DuckDuckGo の検索結果ページを読むため、すぐに使えます。短時間に何度も検索すると、しばらく拒否されることがあります。' },
      brave: { tags: ['API キー', '独自インデックス', '毎月の無料クレジット'], detail: 'Brave が独自のウェブインデックスで提供する公式 API で、結果が安定していて高速です。登録時にカードが必要で、毎月の無料クレジットを超えると課金されます。' },
      tavily: { tags: ['API キー', 'AI 向け', '無料プラン'], detail: 'AI エージェント向けに作られた検索 API で、結果ごとにページの関連する本文も返します。無料プランはカード不要で毎月クレジットがもらえ、基本の検索 1 回で 1 クレジットを使います。' },
      searxng: { tags: ['無料', 'セルフホスト', '複数の検索エンジン'], detail: '複数の検索エンジンの結果をまとめるオープンソースのメタ検索です。自分で運用するサーバーのアドレスが必要で、そのサーバーの設定で JSON 形式を有効にする必要があります。多くの公開サーバーでは無効になっています。' },
    },
    providerLink: '料金・登録案内',
    providerMore: '詳しく見る',
    providerLinkLabel: '{name}: {link}（ブラウザーで開きます）',
    apiKey: 'API キー',
    removeKey: 'キーを削除',
    keySaved: 'キーはシステムの資格情報ストアに保存されています。',
    searxngAddress: 'SearXNG のアドレス',
    save: '保存',
    webFailed: 'ウェブ検索の設定を変更できませんでした: {error}',
    webErrors: {
      duckduckgoRefused: 'DuckDuckGo が自動検索を拒否しました。しばらくしてから再試行するか、＋ メニューの「ウェブ検索の設定」で別のプロバイダーを選んでください。',
      webDisabled: 'ウェブ検索がオフになっています。入力欄の横にある ＋ メニューでウェブ検索をオンにしてください。',
      keyMissing: '検索プロバイダーの API キーが設定されていません。＋ メニューの「ウェブ検索の設定」でキーを追加してください。',
      keyRefused: '検索プロバイダーが API キーを拒否しました。＋ メニューの「ウェブ検索の設定」でキーを確認してください。',
      rateLimited: '検索プロバイダーのレート制限に達しました。しばらくしてから再試行するか、＋ メニューの「ウェブ検索の設定」で別のプロバイダーを選んでください。',
      searxngMissing: '＋ メニューの「ウェブ検索の設定」で SearXNG のアドレスを設定してください。',
    },
  },
  zh: {
    toolNames: {
      aiolm_list_directory: '列出文件夹', aiolm_read_file: '读取文件', aiolm_find_files: '查找文件',
      aiolm_write_file: '写入文件', aiolm_edit_file: '编辑文件', aiolm_run_command: '运行命令',
      aiolm_web_search: '网页搜索', aiolm_web_fetch: '读取网页',
    },
    status: { running: '运行中', waiting: '等待批准', done: '完成', failed: '失败', rejected: '已拒绝', cancelled: '已停止' },
    readSkill: '读取技能',
    mcpTool: 'MCP 工具',
    output: '输出',
    exitCode: '退出码 {code}',
    timedOut: '已超时',
    sources: '来源',
    approvalTitle: '需要批准',
    approvalOutside: '工作文件夹之外',
    approvalCreate: '新建',
    approvalReplace: '覆盖',
    approvalFolder: '文件夹',
    approvalCommand: '命令',
    approvalContent: '内容',
    approvalChange: '更改',
    approvalNative: '在此批准后，系统会再确认一次。',
    keepAllow: '在此对话中始终允许',
    keepScope: '始终允许的范围：{rule}。删除对话或关闭 AioLM 后失效。',
    keepReadFolder: '读取 {path} 中的文件',
    keepCommandPrefix: '在工作文件夹中运行的“{prefix} …”命令',
    keepCommandExact: '原样再次运行“{prefix}”',
    rejected: '已拒绝该工具调用。',
    instructOpen: '拒绝并给出指示',
    instructLabel: '改为执行',
    instructPlaceholder: '例如：先列出文件，不要删除',
    instructHint: '拒绝此调用并立即发送你的指示。模型会同时看到它请求的调用、该调用已被拒绝以及你的指示。',
    instructSend: '拒绝并发送',
    instructCancel: '取消',
    failed: '工具调用失败：{error}',
    roundLimit: '一次回复中已调用工具 {count} 次，已停止。发送消息以继续。',
    checkpointStatus: '工具已暂停',
    checkpointRoundTitle: '执行 {count} 轮工具调用后已暂停',
    checkpointRoundBody: '已完成工具调用的结果与上下文均已保留。你可以继续执行，或让模型总结并结束本次回复。',
    checkpointLoopTitle: '检测到重复工具循环，已暂停',
    checkpointLoopRepeatedFailure: '{tool} 已连续 {count} 次因相同错误失败。',
    checkpointLoopErrorStreak: '{tool} 已连续 {count} 轮调用失败。',
    checkpointLoopNoProgress: '{tool} 以相同输入和结果连续重复运行了 {count} 次。',
    checkpointLoopCycle: '模型在没有进展的情况下重复了相同的工具调用模式。',
    checkpointContinueRounds: '继续（+{count} 轮）',
    checkpointContinue: '继续',
    checkpointContinueAnyway: '仍然继续',
    checkpointWrapUp: '总结并结束',
    checkpointStop: '停止',
    resultTooLarge: '工具结果（{tokens} 个令牌）超出上下文预算（{budget} 个令牌）。',
    accessLabel: '文件操作审批',
    accessHint: '决定在此聊天中模型修改文件或运行命令前是否先询问',
    modes: { ask: '每次询问', workspace: '工作文件夹内自动', full: '完全访问' },
    modeHints: {
      ask: '工作文件夹内的读取直接运行；写入、命令和文件夹之外的访问会先询问。',
      workspace: '工作文件夹内全部直接运行；文件夹之外的访问会先询问。',
      full: '在任何位置都不询问直接运行。退出 AioLM 后失效。',
    },
    modeDeclined: '已拒绝权限更改。',
    folderFailed: '无法更改访问模式：{error}',
    statusLabel: '对话工具',
    workLog: '工作记录',
    workSteps: '{count} 个步骤',
    workFailed: '{count} 个失败',
    statusOpenFolder: '打开 {path}',
    addMenu: '添加文件和工具',
    webSearchSettings: '网页搜索设置',
    webSearchOff: '关闭网页搜索',
    webSettingsTitle: '网页搜索设置',
    webSettingsHint: '在 ＋ 菜单中开启网页搜索后，模型会使用这里选择的服务进行搜索。搜索词会发送到该服务。',
    close: '关闭',
    webSearchToggle: '网页搜索',
    webSearchHint: '允许模型搜索网页并读取页面；搜索词会发送到外部',
    autoSkills: '自动使用技能',
    autoSkillsOff: '关闭自动使用技能',
    autoSkillsHint: '在此对话中让模型浏览技能列表并自行读取需要的技能。关闭后只应用用 /skills 选择的技能',
    searchProvider: '搜索服务',
    providers: {
      duckduckgo: { tags: ['免费', '无需密钥', '注重隐私'], detail: '不使用官方 API，而是读取 DuckDuckGo 的搜索结果页面，因此可以直接使用。短时间内搜索太多次可能会暂时被拒绝。' },
      brave: { tags: ['API 密钥', '自有索引', '每月免费额度'], detail: 'Brave 基于自有网页索引提供的官方 API，结果稳定且快速。注册时需要绑定银行卡，超出每月免费额度后会计费。' },
      tavily: { tags: ['API 密钥', '专为 AI', '免费套餐'], detail: '专为 AI 代理打造的搜索 API，每条结果都会附带页面中的相关正文。免费套餐无需银行卡，每月提供额度，一次基础搜索消耗 1 个额度。' },
      searxng: { tags: ['免费', '自行部署', '多个搜索引擎'], detail: '汇总多个搜索引擎结果的开源元搜索。需要你自己运行的服务器地址，并在其设置中开启 JSON 格式；大多数公共服务器都关闭了它。' },
    },
    providerLink: '价格与注册说明',
    providerMore: '了解更多',
    providerLinkLabel: '{name}：{link}（在浏览器中打开）',
    apiKey: 'API 密钥',
    removeKey: '删除密钥',
    keySaved: '密钥已保存在系统凭据存储中。',
    searxngAddress: 'SearXNG 地址',
    save: '保存',
    webFailed: '无法更改网页搜索设置：{error}',
    webErrors: {
      duckduckgoRefused: 'DuckDuckGo 拒绝了自动搜索请求。请稍后重试，或在 ＋ 菜单的“网页搜索设置”中选择其他搜索服务。',
      webDisabled: '网页搜索已关闭。请在输入框旁的 ＋ 菜单中开启网页搜索。',
      keyMissing: '尚未设置搜索服务的 API 密钥。请在 ＋ 菜单的“网页搜索设置”中添加密钥。',
      keyRefused: '搜索服务拒绝了 API 密钥。请在 ＋ 菜单的“网页搜索设置”中检查密钥。',
      rateLimited: '搜索服务触发了频率限制。请稍后重试，或在 ＋ 菜单的“网页搜索设置”中选择其他搜索服务。',
      searxngMissing: '请在 ＋ 菜单的“网页搜索设置”中设置 SearXNG 地址。',
    },
  },
};

/** Fills `{name}` placeholders. */
export function fillToolCopy(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => (key in values ? String(values[key]) : match));
}

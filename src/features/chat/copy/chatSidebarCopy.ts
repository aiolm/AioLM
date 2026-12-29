import type { Locale } from '@/shared/i18n/i18nCatalog';

interface ChatSidebarCopy {
  newChat: string;
  newPlainChat: string;
  search: string;
  pinned: string;
  projects: string;
  addProject: string;
  chats: string;
  chatsMenu: string;
  newChatIn: string;
  projectMenu: string;
  threadMenu: string;
  showMore: string;
  showLess: string;
  folderMissing: string;
  noProjectChats: string;
  noProjects: string;
  noChats: string;
  noMatches: string;
  openFolder: string;
  copyPath: string;
  rename: string;
  regenerateTitle: string;
  namingTitle: string;
  regenerateTitleFailed: string;
  defaultMode: string;
  defaultModeHint: string;
  moveUp: string;
  moveDown: string;
  reorderHint: string;
  removeProject: string;
  pin: string;
  unpin: string;
  archive: string;
  unarchive: string;
  archived: string;
  archivedCount: string;
  markUnread: string;
  markRead: string;
  unread: string;
  copyMarkdown: string;
  exportMarkdown: string;
  exportJson: string;
  delete: string;
  deleteAllChats: string;
  noDeletableChats: string;
  deleteAllChatsTitle: string;
  deleteAllChatsBody: string;
  deleteAllChatsBodyBrowser: string;
  deleteProjectChatsTitle: string;
  deleteProjectChatsBody: string;
  deleteAllIncludesPinned: string;
  deleteAllIncludesArchived: string;
  deleteAllIncludesPinnedArchived: string;
  removeTitle: string;
  removeBody: string;
  removeKeepNote: string;
  removeAlsoDelete: string;
  removeConfirm: string;
  copied: string;
  pathCopied: string;
  exported: string;
  copyFailed: string;
  collapse: string;
  expand: string;
  renameLabel: string;
  emptyInProject: string;
  branchFromHere: string;
  branched: string;
}

/** Copy for the chat sidebar: projects, conversations and their menus. */
export const chatSidebarCopy: Record<Locale, ChatSidebarCopy> = {
  en: {
    newChat: 'New chat',
    newPlainChat: 'New chat without a folder',
    search: 'Search conversations',
    pinned: 'Pinned',
    projects: 'Projects',
    addProject: 'Add project folder',
    chats: 'Chats',
    chatsMenu: 'More for Chats',
    newChatIn: 'New chat in {name}',
    projectMenu: 'More for {name}',
    threadMenu: 'More for {title}',
    showMore: 'Show {count} more',
    showLess: 'Show less',
    folderMissing: 'Folder not found',
    noProjectChats: 'No conversations yet',
    noProjects: 'Add a folder to let the model work on its files.',
    noChats: 'Chats without a folder appear here.',
    noMatches: 'No matching conversations',
    openFolder: 'Open folder',
    copyPath: 'Copy path',
    rename: 'Rename',
    regenerateTitle: 'Regenerate title',
    namingTitle: 'Naming…',
    regenerateTitleFailed: 'Could not generate a title for this conversation.',
    defaultMode: 'Approvals for new chats',
    defaultModeHint: 'Whether the model asks before it edits files or runs commands, in chats you start in this folder from now on. Chats you already have keep theirs; each chat can change it in the bar under the message box.',
    moveUp: 'Move up',
    moveDown: 'Move down',
    reorderHint: 'Drag to reorder, or press Alt+Up / Alt+Down',
    removeProject: 'Remove project',
    pin: 'Pin',
    unpin: 'Unpin',
    archive: 'Archive',
    unarchive: 'Restore from archive',
    archived: 'Archived',
    archivedCount: 'Archived ({count})',
    markUnread: 'Mark as unread',
    markRead: 'Mark as read',
    unread: 'Unread',
    copyMarkdown: 'Copy as Markdown',
    exportMarkdown: 'Save as Markdown…',
    exportJson: 'Save as JSON…',
    delete: 'Delete',
    deleteAllChats: 'Delete all chats',
    noDeletableChats: 'No conversations to delete',
    deleteAllChatsTitle: 'Delete all chats?',
    deleteAllChatsBody: '{count} chats without a folder and their messages will be removed from this computer. Project conversations stay as they are. This cannot be undone.',
    deleteAllChatsBodyBrowser: '{count} conversations and their messages will be removed from this computer. This cannot be undone.',
    deleteProjectChatsTitle: 'Delete all chats in {name}?',
    deleteProjectChatsBody: '{count} conversations in {name} and their messages will be removed from this computer. The project and its files stay as they are. This cannot be undone.',
    deleteAllIncludesPinned: 'Includes {pinned} pinned conversations.',
    deleteAllIncludesArchived: 'Includes {archived} archived conversations.',
    deleteAllIncludesPinnedArchived: 'Includes {pinned} pinned and {archived} archived conversations.',
    removeTitle: 'Remove project?',
    removeBody: '{name} leaves the sidebar. The folder and its files stay as they are.',
    removeKeepNote: 'Its conversations move to Chats and can no longer use the file tools.',
    removeAlsoDelete: 'Also delete its {count} conversations',
    removeConfirm: 'Remove',
    copied: 'Conversation copied.',
    pathCopied: 'Path copied.',
    exported: 'Conversation saved.',
    copyFailed: 'Could not copy to the clipboard.',
    collapse: 'Hide sidebar',
    expand: 'Show sidebar',
    renameLabel: 'New name',
    emptyInProject: 'What should we do in {name}?',
    branchFromHere: 'Branch from here',
    branched: 'Branched',
  },
  ko: {
    newChat: '새 채팅',
    newPlainChat: '폴더 없이 새 채팅',
    search: '대화 검색',
    pinned: '고정됨',
    projects: '프로젝트',
    addProject: '프로젝트 폴더 추가',
    chats: '채팅',
    chatsMenu: '채팅 더보기',
    newChatIn: '{name}에서 새 채팅',
    projectMenu: '{name} 더보기',
    threadMenu: '{title} 더보기',
    showMore: '{count}개 더 보기',
    showLess: '접기',
    folderMissing: '폴더를 찾을 수 없음',
    noProjectChats: '아직 대화가 없습니다',
    noProjects: '폴더를 추가하면 모델이 그 안의 파일로 작업할 수 있습니다.',
    noChats: '폴더 없는 채팅이 여기에 표시됩니다.',
    noMatches: '일치하는 대화가 없습니다',
    openFolder: '폴더 열기',
    copyPath: '경로 복사',
    rename: '이름 바꾸기',
    regenerateTitle: '제목 다시 생성',
    namingTitle: '제목 생성 중…',
    regenerateTitleFailed: '이 대화의 제목을 생성하지 못했습니다.',
    defaultMode: '새 채팅의 파일 작업 승인',
    defaultModeHint: '이 폴더에서 앞으로 시작하는 채팅에서 모델이 파일을 고치거나 명령을 실행하기 전에 물어볼지 정합니다. 이미 있는 채팅은 바뀌지 않으며, 채팅마다 입력창 아래에서 따로 바꿀 수 있습니다.',
    moveUp: '위로 이동',
    moveDown: '아래로 이동',
    reorderHint: '끌어서 순서를 바꾸거나 Alt+↑ / Alt+↓를 누르세요',
    removeProject: '프로젝트 제거',
    pin: '고정',
    unpin: '고정 해제',
    archive: '보관',
    unarchive: '보관 해제',
    archived: '보관됨',
    archivedCount: '보관됨 ({count})',
    markUnread: '읽지 않음으로 표시',
    markRead: '읽음으로 표시',
    unread: '읽지 않음',
    copyMarkdown: '마크다운으로 복사',
    exportMarkdown: '마크다운 파일로 저장…',
    exportJson: 'JSON 파일로 저장…',
    delete: '삭제',
    deleteAllChats: '채팅 전체 삭제',
    noDeletableChats: '삭제할 대화가 없습니다',
    deleteAllChatsTitle: '채팅을 모두 삭제할까요?',
    deleteAllChatsBody: '폴더 없는 채팅 {count}개와 그 메시지가 이 컴퓨터에서 제거됩니다. 프로젝트의 대화는 그대로 남습니다. 되돌릴 수 없습니다.',
    deleteAllChatsBodyBrowser: '대화 {count}개와 그 메시지가 이 컴퓨터에서 제거됩니다. 되돌릴 수 없습니다.',
    deleteProjectChatsTitle: '{name}의 채팅을 모두 삭제할까요?',
    deleteProjectChatsBody: '{name}의 대화 {count}개와 그 메시지가 이 컴퓨터에서 제거됩니다. 프로젝트와 그 안의 파일은 그대로 남습니다. 되돌릴 수 없습니다.',
    deleteAllIncludesPinned: '고정된 대화 {pinned}개가 포함됩니다.',
    deleteAllIncludesArchived: '보관된 대화 {archived}개가 포함됩니다.',
    deleteAllIncludesPinnedArchived: '고정된 대화 {pinned}개와 보관된 대화 {archived}개가 포함됩니다.',
    removeTitle: '프로젝트를 제거할까요?',
    removeBody: '{name}을(를) 사이드바에서 뺍니다. 폴더와 그 안의 파일은 그대로 남습니다.',
    removeKeepNote: '이 프로젝트의 대화는 채팅으로 옮겨지고, 파일 도구는 더 쓸 수 없습니다.',
    removeAlsoDelete: '대화 {count}개도 함께 삭제',
    removeConfirm: '제거',
    copied: '대화를 복사했습니다.',
    pathCopied: '경로를 복사했습니다.',
    exported: '대화를 저장했습니다.',
    copyFailed: '클립보드에 복사하지 못했습니다.',
    collapse: '사이드바 숨기기',
    expand: '사이드바 보이기',
    renameLabel: '새 이름',
    emptyInProject: '{name}에서 무엇을 할까요?',
    branchFromHere: '여기서 분기',
    branched: '분기됨',
  },
  ja: {
    newChat: '新しいチャット',
    newPlainChat: 'フォルダーなしで新しいチャット',
    search: '会話を検索',
    pinned: 'ピン留め',
    projects: 'プロジェクト',
    addProject: 'プロジェクトフォルダーを追加',
    chats: 'チャット',
    chatsMenu: 'チャットのその他の操作',
    newChatIn: '{name} で新しいチャット',
    projectMenu: '{name} のその他の操作',
    threadMenu: '{title} のその他の操作',
    showMore: 'さらに {count} 件表示',
    showLess: '折りたたむ',
    folderMissing: 'フォルダーが見つかりません',
    noProjectChats: 'まだ会話はありません',
    noProjects: 'フォルダーを追加すると、モデルがその中のファイルで作業できます。',
    noChats: 'フォルダーのないチャットがここに表示されます。',
    noMatches: '一致する会話はありません',
    openFolder: 'フォルダーを開く',
    copyPath: 'パスをコピー',
    rename: '名前を変更',
    regenerateTitle: 'タイトルを再生成',
    namingTitle: 'タイトル生成中…',
    regenerateTitleFailed: 'この会話のタイトルを生成できませんでした。',
    defaultMode: '新しいチャットのファイル操作の承認',
    defaultModeHint: 'このフォルダーでこれから始めるチャットで、モデルがファイルを変更したりコマンドを実行したりする前に確認するかを決めます。既存のチャットは変わらず、チャットごとに入力欄の下で変更できます。',
    moveUp: '上へ移動',
    moveDown: '下へ移動',
    reorderHint: 'ドラッグで並べ替え、または Alt+↑ / Alt+↓',
    removeProject: 'プロジェクトを削除',
    pin: 'ピン留め',
    unpin: 'ピン留めを外す',
    archive: 'アーカイブ',
    unarchive: 'アーカイブから戻す',
    archived: 'アーカイブ済み',
    archivedCount: 'アーカイブ済み（{count}）',
    markUnread: '未読にする',
    markRead: '既読にする',
    unread: '未読',
    copyMarkdown: 'Markdown としてコピー',
    exportMarkdown: 'Markdown ファイルとして保存…',
    exportJson: 'JSON ファイルとして保存…',
    delete: '削除',
    deleteAllChats: 'チャットをすべて削除',
    noDeletableChats: '削除できる会話はありません',
    deleteAllChatsTitle: 'チャットをすべて削除しますか?',
    deleteAllChatsBody: 'フォルダーのないチャット {count} 件とそのメッセージがこのコンピューターから削除されます。プロジェクトの会話はそのまま残ります。元に戻せません。',
    deleteAllChatsBodyBrowser: '会話 {count} 件とそのメッセージがこのコンピューターから削除されます。元に戻せません。',
    deleteProjectChatsTitle: '{name} のチャットをすべて削除しますか?',
    deleteProjectChatsBody: '{name} の会話 {count} 件とそのメッセージがこのコンピューターから削除されます。プロジェクトとフォルダー内のファイルはそのまま残ります。元に戻せません。',
    deleteAllIncludesPinned: 'ピン留めされた会話 {pinned} 件も含まれます。',
    deleteAllIncludesArchived: 'アーカイブ済みの会話 {archived} 件も含まれます。',
    deleteAllIncludesPinnedArchived: 'ピン留めされた会話 {pinned} 件とアーカイブ済みの会話 {archived} 件も含まれます。',
    removeTitle: 'プロジェクトを削除しますか?',
    removeBody: '{name} をサイドバーから外します。フォルダーとその中のファイルはそのまま残ります。',
    removeKeepNote: 'このプロジェクトの会話はチャットに移り、ファイルツールは使えなくなります。',
    removeAlsoDelete: '会話 {count} 件も削除する',
    removeConfirm: '削除',
    copied: '会話をコピーしました。',
    pathCopied: 'パスをコピーしました。',
    exported: '会話を保存しました。',
    copyFailed: 'クリップボードにコピーできませんでした。',
    collapse: 'サイドバーを隠す',
    expand: 'サイドバーを表示',
    renameLabel: '新しい名前',
    emptyInProject: '{name} で何をしますか?',
    branchFromHere: 'ここから分岐',
    branched: '分岐済み',
  },
  zh: {
    newChat: '新聊天',
    newPlainChat: '不使用文件夹新建聊天',
    search: '搜索对话',
    pinned: '已置顶',
    projects: '项目',
    addProject: '添加项目文件夹',
    chats: '聊天',
    chatsMenu: '聊天的更多操作',
    newChatIn: '在 {name} 中新建聊天',
    projectMenu: '{name} 的更多操作',
    threadMenu: '{title} 的更多操作',
    showMore: '再显示 {count} 个',
    showLess: '收起',
    folderMissing: '找不到文件夹',
    noProjectChats: '还没有对话',
    noProjects: '添加文件夹后，模型可以处理其中的文件。',
    noChats: '没有文件夹的聊天显示在这里。',
    noMatches: '没有匹配的对话',
    openFolder: '打开文件夹',
    copyPath: '复制路径',
    rename: '重命名',
    regenerateTitle: '重新生成标题',
    namingTitle: '正在生成标题…',
    regenerateTitleFailed: '无法为此对话生成标题。',
    defaultMode: '新聊天的文件操作审批',
    defaultModeHint: '决定在此文件夹中今后新开始的聊天里，模型修改文件或运行命令前是否先询问。已有聊天不受影响，每个聊天都可以在输入框下方单独更改。',
    moveUp: '上移',
    moveDown: '下移',
    reorderHint: '拖动以调整顺序，或按 Alt+↑ / Alt+↓',
    removeProject: '移除项目',
    pin: '置顶',
    unpin: '取消置顶',
    archive: '归档',
    unarchive: '取消归档',
    archived: '已归档',
    archivedCount: '已归档（{count}）',
    markUnread: '标为未读',
    markRead: '标为已读',
    unread: '未读',
    copyMarkdown: '复制为 Markdown',
    exportMarkdown: '保存为 Markdown 文件…',
    exportJson: '保存为 JSON 文件…',
    delete: '删除',
    deleteAllChats: '删除全部聊天',
    noDeletableChats: '没有可删除的对话',
    deleteAllChatsTitle: '删除全部聊天？',
    deleteAllChatsBody: '将从此电脑中删除 {count} 个无文件夹聊天及其消息。项目中的对话保持不变。此操作无法撤销。',
    deleteAllChatsBodyBrowser: '将从此电脑中删除 {count} 个对话及其消息。此操作无法撤销。',
    deleteProjectChatsTitle: '删除 {name} 中的全部聊天？',
    deleteProjectChatsBody: '将从此电脑中删除 {name} 中的 {count} 个对话及其消息。项目及其中的文件保持不变。此操作无法撤销。',
    deleteAllIncludesPinned: '包含 {pinned} 个已置顶对话。',
    deleteAllIncludesArchived: '包含 {archived} 个已归档对话。',
    deleteAllIncludesPinnedArchived: '包含 {pinned} 个已置顶对话和 {archived} 个已归档对话。',
    removeTitle: '移除项目？',
    removeBody: '{name} 将从侧边栏移除。文件夹及其中的文件保持不变。',
    removeKeepNote: '该项目的对话会移到聊天中，不能再使用文件工具。',
    removeAlsoDelete: '同时删除其 {count} 个对话',
    removeConfirm: '移除',
    copied: '已复制对话。',
    pathCopied: '已复制路径。',
    exported: '已保存对话。',
    copyFailed: '无法复制到剪贴板。',
    collapse: '隐藏侧边栏',
    expand: '显示侧边栏',
    renameLabel: '新名称',
    emptyInProject: '要在 {name} 中做什么？',
    branchFromHere: '从这里分支',
    branched: '已分支',
  },
};

export function fillSidebarCopy(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => (key in values ? String(values[key]) : match));
}

import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type * as api from "@/shared/api/types";
import type { EngineInfo } from "@/shared/api/providers";
import type { AppStore } from "@/shared/state/store";
import { DEFAULT_CHAT_TOOL_ROUND_LIMIT, type AppPreferences, type ChatToolRoundLimit } from "@/shared/config/preferences";
import type { ChatHistoryMessage as Msg, ChatThread } from "@/shared/api/types/conversations";
import type { DocumentAttachment, ImageAttachment } from "@/shared/api/types/media";
import type { ModelProfile } from "@/shared/state/modelSettingsContext";
import type { ChatMcpTool } from "../../hooks/conversation/useChatMcpTools";
import type { ChatPhase, QueuedChatMessage } from "./chatSendTypes";
import type { MediaPreprocessingOptions } from "../composer/mediaPreprocessing";
import type { TurnPersonalization } from "../context/chatPersonalization";
import type { ContextLimit } from "../context/contextLimit";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import type { ChatTitleTarget } from "../history/chatTitleGeneration";
import type { ToolLoopState } from "./toolLoopGuard";

/** Default number of tool rounds before pausing a reply. */
export const MAX_TOOL_ROUNDS = DEFAULT_CHAT_TOOL_ROUND_LIMIT;

interface UseChatSendOptions {
  embeddingTarget?: { model: string; baseUrl: string; apiKey: string; namespace: string };
  engine?: EngineInfo;
  /** Identifies the running engine process so restarts do not reuse cached engine limits. */
  engineInstance?: string;
  mediaPreprocessing?: MediaPreprocessingOptions;
  store: AppStore;
  effectiveConfig?: api.AppConfig | null;
  modelProfile?: ModelProfile | null;
  sessionId?: string;
  preferences?: AppPreferences;
  /** Web access is turned on natively, so its tools are offered. */
  webTools?: boolean;
  /** A search provider is set up, so web access includes searching. */
  webSearch?: boolean;
  /** Whether the conversation has a work folder for the file and command tools. */
  fileTools?: boolean;
  baseUrl: string | null;
  apiKey: string;
  model: string;
  activeThread: ChatThread | undefined;
  msgs: Msg[];
  setMsgs: Dispatch<SetStateAction<Msg[]>>;
  input: string;
  setInput: Dispatch<SetStateAction<string>>;
  attachments: ImageAttachment[];
  documents: DocumentAttachment[];
  setAttachments: Dispatch<SetStateAction<ImageAttachment[]>>;
  setDocuments: Dispatch<SetStateAction<DocumentAttachment[]>>;
  mcpEntryByFunctionName: Map<string, ChatMcpTool>;
  mcpDefinitions: api.ChatToolDefinition[];
  atBottomRef: MutableRefObject<boolean>;
  phase: ChatPhase;
  setPhase: Dispatch<SetStateAction<ChatPhase>>;
  /** Skills picked in the composer for the next message. */
  selectedSkillIds?: string[];
  /** Clears the picker once a message carrying its selection is accepted. */
  onSkillsAccepted?: () => void;
  /** A message taken from the composer or queue whose request was never issued. */
  onQueuedNotSent?: (message: QueuedChatMessage) => void;
  /** Called when a turn finishes its final answer without cancellation or failure. */
  onTurnCompleted?: (target: ChatTitleTarget) => void;
  locale?: Locale;
}
export type { UseChatSendOptions };

export interface ChatTurnSnapshot {
  /** Names the reply natively, so the file changes its tools make can be undone together. */
  id: string;
  config: api.AppConfig | null;
  engine?: EngineInfo;
  engineInstance?: string;
  mediaPreprocessing?: MediaPreprocessingOptions;
  embeddingTarget?: { model: string; baseUrl: string; apiKey: string; namespace: string };
  baseUrl: string;
  apiKey: string;
  model: string;
  sessionId: string;
  systemPrompt: string;
  mediaBeforeText: boolean;
  tools: api.ChatToolDefinition[];
  toolEntries: Map<string, ChatMcpTool>;
  /** The conversation the turn belongs to; built-in tools run against its work folder. */
  threadId?: string;
  /** The file and command tools were offered with this turn. */
  fileTools: boolean;
  /** Page reading was offered with this turn. */
  webTools: boolean;
  /** Web search was offered as well. */
  webSearch: boolean;
  /** Tool rounds this turn has run, so a looping model is stopped. */
  toolRounds: number;
  /** Configured rounds added per continuation checkpoint (`0` means unlimited). */
  toolRoundLimit: ChatToolRoundLimit;
  /** Total-round budget before pausing (`0` means unlimited). */
  toolRoundBudget: number;
  /** Loaded once per new user turn; follow-ups and retries reuse it unchanged. */
  personalization: TurnPersonalization | null;
  /** Read before each new user turn is sent; its tool follow-ups keep it. */
  contextLimit?: ContextLimit;
  /** Set once web search hits a provider/config failure in this reply so later calls do not hammer it. */
  webSearchUnavailable?: { display: string; model: string; disableFetch?: boolean };
  /** Omits tools on the next follow-up so the model writes a final wrap-up answer instead of looping. */
  toolsDisabledForWrapup?: boolean;
  /** Error to report if the model ignores `tools: []` during wrap-up and emits more tool calls. */
  wrapupError?: string;
  /** Cross-round progress and failure-streak state for loop detection. */
  loopState?: ToolLoopState;
}

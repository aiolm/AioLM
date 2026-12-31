import type { ChatAttachAction } from "../tools/ChatAddMenu";
import MediaPreview from './MediaPreview';
import { normalizeDisplayText } from "@/shared/lib/displayPaths";
import StableLabel from "@/shared/components/display/StableLabel";
import PanelFeedback from "@/shared/components/feedback/PanelFeedback";
import FeedbackBanner from "@/shared/components/feedback/FeedbackBanner";
import Badge from "@/shared/components/display/Badge";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent, type ReactNode, type Ref, type RefObject } from "react";
import type { ChatSkill } from "@/shared/api/personalization";
import type * as api from "@/shared/api/types";
import type { DocumentAttachment, ImageAttachment } from "@/shared/api/types/media";
import type { ChatTextKey } from "@/shared/i18n/chatI18n";
import type { Locale } from '@/shared/i18n/i18nCatalog';
import type { ChatPersonalizationTextKey } from "../../copy/chatPersonalizationCopy";
import type { ChatMcpTool } from "../../hooks/conversation/useChatMcpTools";
import type { PausedToolCheckpoint, PendingToolCall } from "../../hooks/send/useChatSend";
import type { ChatPhase, QueuedChatMessage } from "../../lib/send/chatSendTypes";
import type { ChatBusySubmit } from "@/shared/config/preferences";
import { chatEditCopy } from '../../copy/chatEditCopy';
import { chatQueueCopy } from '../../copy/chatQueueCopy';
import { chatInteractionCopy } from '../../copy/chatInteractionCopy';
import { chatToolCopy } from "../../copy/chatToolCopy";
import { useImeEnterGuard } from '@/shared/hooks/useImeEnterGuard';
import { chatMcpSelectionCopy, chatReplyStateCopy } from '../../copy/chatRetryCopy';
import { chatComposerPaletteCopy } from '../../copy/chatComposerPaletteCopy';
import { filterSkills } from '../../lib/context/chatPersonalization';
import { CustomSelect } from "@/shared/components/controls/CustomSelect";
import ModelIcon from "@/shared/components/model/ModelIcon";
import type { ChatSessionOption } from "../../hooks/conversation/useChatSession";
import ChatComposerPalette, { type ComposerPaletteItem, type ComposerPaletteMode, type ComposerPaletteNotice } from "./ChatComposerPalette";
import { detectComposerTrigger, parseSlashSubcommand, replaceTriggerToken } from "../../lib/composer/composerTriggers";
import { isLongPasteDraft, shouldCollapsePaste } from "../../lib/composer/pastedBlocks";
import { formatComposerPathTrigger, matchPathEntries, parseComposerPath } from "../../lib/composer/composerPaths";
import { useComposerDirectoryListing } from "../../hooks/composer/useComposerDirectoryListing";
import ChatToolApprovalCard from "../tools/ChatToolApprovalCard";
import ChatToolCheckpointCard from "../tools/ChatToolCheckpointCard";

const EMPTY_PALETTE_ITEMS: ComposerPaletteItem[] = [];

type PickerMode = null | "mcp" | "skills" | "model";

interface PaletteDescriptor {
  mode: ComposerPaletteMode;
  label: string;
  heading?: string | null;
  headingMeta?: string | string[] | null;
  notice?: ComposerPaletteNotice | null;
  items: ComposerPaletteItem[];
  emptyMessage: string | null;
  footerHint: string;
  /** Enter when no enabled row is highlighted; keeps Enter from sending the draft. */
  onEnterWithoutItem?: () => void;
}

interface ChatComposerSkillsConfig {
  native: boolean;
  catalog: ChatSkill[];
  warnings: readonly string[];
  loadError: string | null;
  loading: boolean;
  loaded: boolean;
  selectedSkillIds: string[];
  onToggleSkill: (id: string) => void;
  onRefresh: () => void;
  onDismissWarnings?: () => void;
  pt: (key: ChatPersonalizationTextKey, vars?: Record<string, string | number>) => string;
}

interface ChatComposerCommandsConfig {
  onNewThread: () => void;
  onRetry?: () => void;
  canRetry?: boolean;
  onRegenerate?: () => void;
  canRegenerate?: boolean;
  onContinue?: () => void;
  canContinue?: boolean;
  onOpenSettings?: () => void;
  onCopyConversation?: () => void;
  canCopyConversation?: boolean;
  onCompact?: (focus?: string) => void;
  canCompact?: boolean;
}

interface ChatComposerProps {
  dropTargetRef?: Ref<HTMLDivElement>;
  isDragOver?: boolean;
  textareaRef?: RefObject<HTMLTextAreaElement | null>;
  onPasteImages?: (files: File[]) => void;
  locale?: Locale;
  contextWarning: string | null;
  /** Local instruction and skill warnings, which the user may dismiss. */
  personalizationWarning?: string | null;
  onDismissPersonalizationWarning?: () => void;
  contextSources: string[];
  mcpCatalog: ChatMcpTool[];
  mcpCatalogLoaded?: boolean;
  selectedMcpTools: string[];
  toggleMcpTool: (key: string) => void;
  onSelectAllMcpTools?: () => void;
  onClearMcpTools?: () => void;
  loadingMcpTools: boolean;
  refreshMcpTools: () => void;
  mcpDefinitions: api.ChatToolDefinition[];
  pendingToolCall: PendingToolCall | null;
  toolCheckpoint?: PausedToolCheckpoint | null;
  toolCallInProgress: boolean;
  /** `keep`: keep allowing calls like this one in the conversation. */
  onApproveTool: (keep?: boolean) => void;
  onRejectTool: () => void;
  /** Declines the waiting call and sends an instruction in its place; absent while no message can be sent. */
  onRejectToolWithInstruction?: (text: string) => void;
  onContinueToolCheckpoint?: () => void;
  onWrapUpToolCheckpoint?: () => void;
  onDismissToolCheckpoint?: () => void;
  attachments: ImageAttachment[];
  onRemoveAttachment: (dataUrl: string) => void;
  attachmentStatus: "idle" | "reading" | "ready" | "failed";
  documents: DocumentAttachment[];
  onRemoveDocument: (path: string) => void;
  input: string;
  setInput: (value: string) => void;
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  disabled: boolean;
  enterToSend?: boolean;
  loadingModel?: boolean;
  phase: ChatPhase;
  onAddAttachment: () => void | Promise<void>;
  onStop: () => void;
  aborting: boolean;
  onSend: () => void;
  canSend: boolean;
  msgsLength: number;
  /** How much of the context the conversation fills, beside the send button. */
  contextMeter?: ReactNode;
  responseState: 'none' | 'complete' | 'failed' | 'rejected' | 'interrupted' | 'tool-request';
  responseFinishReason?: string;
  /** The last reply ended before producing any text or reasoning. */
  responseWithoutOutput?: boolean;
  ct: (key: ChatTextKey) => string;
  skills?: ChatComposerSkillsConfig;
  selectedSkills?: ChatSkill[];
  onRemoveSkill?: (id: string) => void;
  skillsLocked?: boolean;
  selectedSkillsLabel?: string;
  removeSkillLabel?: string;
  /** Attaches a path typed after `@`; omitted where no native file access exists. */
  onAttachPath?: (path: string) => void;
  commands?: ChatComposerCommandsConfig;
  composerNotice?: string | null;
  /** Messages waiting for the conversation to accept a turn, oldest first. */
  queue?: QueuedChatMessage[];
  /** A message that interrupts the running turn and goes before the queue. */
  steering?: QueuedChatMessage | null;
  queuePaused?: boolean;
  /** Why the queue is paused; `model` means it waits for a model to run again. */
  queuePauseReason?: 'turn' | 'model' | null;
  /** No model is loaded or loading, so queued messages cannot be sent or resumed. */
  modelUnavailable?: boolean;
  /** The draft can wait in the queue (or steer) although it cannot be sent now. */
  canQueue?: boolean;
  busySubmit?: ChatBusySubmit;
  onQueue?: () => void;
  onSteer?: () => void;
  onSteerQueued?: (id: string) => void;
  onRemoveQueued?: (id: string) => void;
  onResumeQueue?: () => void;
  /** Draws the + menu in place of the plain attach button, given what attaching needs. */
  addMenu?: (attach: ChatAttachAction) => ReactNode;
  /** The composer holds a sent message being rewritten; sending replaces it. */
  editing?: boolean;
  onCancelEdit?: () => void;
  sessionTarget?: {
    label: string;
    options: Array<ChatSessionOption & { icon?: ReactNode }>;
    value: string;
    disabled?: boolean;
    onChange: (id: string) => void;
  };
}

export default function ChatComposer({
  dropTargetRef, isDragOver = false, textareaRef, onPasteImages,
  contextWarning, personalizationWarning = null, onDismissPersonalizationWarning, contextSources,
  mcpCatalog, mcpCatalogLoaded = false, selectedMcpTools, toggleMcpTool,
  loadingMcpTools, refreshMcpTools,
  mcpDefinitions, pendingToolCall, toolCheckpoint = null, toolCallInProgress, onApproveTool, onRejectTool, onRejectToolWithInstruction, onContinueToolCheckpoint, onWrapUpToolCheckpoint, onDismissToolCheckpoint, attachments, onRemoveAttachment, attachmentStatus,
  documents, onRemoveDocument, input, setInput, onKeyDown, disabled, enterToSend = true, phase, onAddAttachment, onStop,
  aborting, onSend, canSend, msgsLength, contextMeter, responseState, responseFinishReason, responseWithoutOutput = false, ct, locale = 'en', loadingModel = false,
  skills, selectedSkills = [], onRemoveSkill, skillsLocked = false, selectedSkillsLabel, removeSkillLabel,
  onAttachPath, commands, composerNotice = null, addMenu,
  queue = [], steering = null, queuePaused = false, queuePauseReason = null, modelUnavailable = false, canQueue = false, busySubmit = 'queue',
  onQueue, onSteer, onSteerQueued, onRemoveQueued, onResumeQueue, sessionTarget, editing = false, onCancelEdit,
}: ChatComposerProps) {
  const editCopy = chatEditCopy[locale];
  const queueCopy = chatQueueCopy[locale];
  const interactionCopy = chatInteractionCopy[locale];
  const paletteCopy = chatComposerPaletteCopy[locale];
  const composerSurfaceRef = useRef<HTMLDivElement>(null);
  const internalTextareaRef = useRef<HTMLTextAreaElement>(null);
  const resolvedTextareaRef = textareaRef ?? internalTextareaRef;
  const pendingCaretRef = useRef<{ value: string; caret: number; focusedBefore: Element | null } | null>(null);
  const inputRef = useRef(input);
  inputRef.current = input;
  const compositionRef = useRef(false);
  const paletteListboxId = useId();
  const [caretState, setCaretState] = useState<{ value: string; caret: number; hasSelection: boolean }>(() => ({
    value: input,
    caret: input.length,
    hasSelection: false,
  }));
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [pasteCollapsed, setPasteCollapsed] = useState(false);
  const sawLongDraftRef = useRef(false);
  const [pickerMode, setPickerMode] = useState<PickerMode>(null);
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const inlineMcpRequestedRef = useRef(false);
  const inlineSkillsRequestedRef = useRef(false);

  useEffect(() => {
    if (isLongPasteDraft(input)) {
      sawLongDraftRef.current = true;
      return;
    }
    if (pasteCollapsed && sawLongDraftRef.current) {
      sawLongDraftRef.current = false;
      setPasteCollapsed(false);
    } else if (!input) {
      sawLongDraftRef.current = false;
    }
  }, [input, pasteCollapsed]);

  const controlsLocked = phase !== 'idle' || pendingToolCall !== null || toolCheckpoint !== null;
  const caretSynced = caretState.value === input;
  const effectiveCaret = caretSynced ? Math.min(caretState.caret, input.length) : input.length;
  const effectiveHasSelection = caretSynced ? caretState.hasSelection : false;
  const rawTrigger = useMemo(
    () => (controlsLocked || pickerMode !== null ? null : detectComposerTrigger(input, effectiveCaret, effectiveHasSelection)),
    [controlsLocked, pickerMode, input, effectiveCaret, effectiveHasSelection],
  );
  const triggerKey = rawTrigger ? `${rawTrigger.kind}:${rawTrigger.start}` : null;
  const autocompleteOpen = rawTrigger !== null && triggerKey !== dismissedKey;
  const activeMode: "slash" | "mention" | null = !autocompleteOpen || !rawTrigger ? null : rawTrigger.kind;
  const slashSub = activeMode === "slash" && rawTrigger ? parseSlashSubcommand(rawTrigger.query) : { subcommand: null, rest: "" };
  const inlinePickerMode: PickerMode = activeMode === "slash"
    && (slashSub.subcommand === "mcp" || slashSub.subcommand === "skills" || slashSub.subcommand === "model")
    ? slashSub.subcommand
    : null;
  const mentionPath = activeMode === "mention" && rawTrigger && onAttachPath ? parseComposerPath(rawTrigger.query) : null;
  const pathEntries = useComposerDirectoryListing(mentionPath?.directory ?? null);

  // Close open pickers when a turn starts or waits on approval.
  useEffect(() => {
    if (controlsLocked && pickerMode !== null) setPickerMode(null);
  }, [controlsLocked, pickerMode]);

  const skillsNative = skills?.native ?? false;
  const skillsLoaded = skills?.loaded ?? false;
  const skillsLoading = skills?.loading ?? false;
  const skillsError = skills?.loadError ?? null;
  const refreshSkills = skills?.onRefresh;

  useEffect(() => {
    if (inlinePickerMode !== "mcp") {
      inlineMcpRequestedRef.current = false;
      return;
    }
    if (!inlineMcpRequestedRef.current && !controlsLocked && !mcpCatalogLoaded && !loadingMcpTools) {
      inlineMcpRequestedRef.current = true;
      refreshMcpTools();
    }
  }, [inlinePickerMode, controlsLocked, mcpCatalogLoaded, loadingMcpTools, refreshMcpTools]);

  useEffect(() => {
    if (inlinePickerMode !== "skills") {
      inlineSkillsRequestedRef.current = false;
      return;
    }
    if (!inlineSkillsRequestedRef.current && !controlsLocked && skillsNative && !skillsLoaded && !skillsLoading && !skillsError) {
      inlineSkillsRequestedRef.current = true;
      refreshSkills?.();
    }
  }, [inlinePickerMode, controlsLocked, skillsNative, skillsLoaded, skillsLoading, skillsError, refreshSkills]);

  useEffect(() => {
    if (triggerKey === null) setDismissedKey(null);
  }, [triggerKey]);

  useEffect(() => {
    if (!autocompleteOpen && pickerMode === null) return;
    const onPointerDown = (event: MouseEvent) => {
      if (composerSurfaceRef.current && event.target instanceof Node && !composerSurfaceRef.current.contains(event.target)) {
        if (autocompleteOpen) setDismissedKey(triggerKey);
        if (pickerMode !== null) {
          setPickerMode(null);
          if (inputRef.current) {
            setCaretState({ value: "", caret: 0, hasSelection: false });
            setInput("");
          }
        }
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [autocompleteOpen, triggerKey, pickerMode, setInput]);

  useLayoutEffect(() => {
    const element = resolvedTextareaRef.current;
    if (!element) return;
    if (!input) {
      element.style.height = '';
      return;
    }
    element.style.height = 'auto';
    const maxHeight = pasteCollapsed ? 76 : 160;
    if (element.scrollHeight > 0) {
      element.style.height = `${Math.min(element.scrollHeight, maxHeight)}px`;
    }
  }, [input, pasteCollapsed, resolvedTextareaRef]);

  useLayoutEffect(() => {
    const pending = pendingCaretRef.current;
    if (!pending || pending.value !== input) return;
    pendingCaretRef.current = null;
    const textarea = resolvedTextareaRef.current;
    if (!textarea || !textarea.isConnected) return;
    // Never pull focus back from a control the user moved to in the meantime,
    // such as the model picker opened right after an attachment.
    const focusedNow = document.activeElement;
    if (focusedNow && focusedNow !== pending.focusedBefore && focusedNow !== document.body && focusedNow !== textarea) return;
    textarea.focus();
    textarea.setSelectionRange(pending.caret, pending.caret);
  }, [input, resolvedTextareaRef]);

  const applyInputUpdate = useCallback((nextText: string, nextCaret: number, focusComposer = true) => {
    setDismissedKey(null);
    setCaretState({ value: nextText, caret: nextCaret, hasSelection: false });
    if (focusComposer) {
      const focusedBefore = document.activeElement;
      if (nextText === inputRef.current) {
        pendingCaretRef.current = null;
        const textarea = resolvedTextareaRef.current;
        if (textarea && textarea.isConnected) {
          const focusedNow = document.activeElement;
          if (!focusedNow || focusedNow === focusedBefore || focusedNow === document.body || focusedNow === textarea) {
            textarea.focus();
            textarea.setSelectionRange(nextCaret, nextCaret);
          }
        }
      } else {
        pendingCaretRef.current = { value: nextText, caret: nextCaret, focusedBefore };
      }
    } else {
      pendingCaretRef.current = null;
    }
    setInput(nextText);
  }, [resolvedTextareaRef, setInput]);

  const replaceCurrentTrigger = useCallback((replacement: string, focusComposer = true) => {
    if (!rawTrigger) return;
    const { nextText, nextCaret } = replaceTriggerToken(input, rawTrigger, replacement);
    applyInputUpdate(nextText, nextCaret, focusComposer);
  }, [rawTrigger, input, applyInputUpdate]);

  const openPicker = (mode: Exclude<PickerMode, null>) => {
    applyInputUpdate("", 0, true);
    setPickerMode(mode);
    if (mode === "mcp" && !controlsLocked && !loadingMcpTools) {
      refreshMcpTools();
    } else if (mode === "skills" && skills?.native && !skills.loading) {
      skills.onRefresh();
    }
  };

  const closePicker = () => {
    setPickerMode(null);
    applyInputUpdate("", 0, true);
  };

  const mcpCopy = chatMcpSelectionCopy[locale];
  const selectedTools = selectedMcpTools.map(key => {
    const entry = mcpCatalog.find(candidate => `${candidate.serverId}:${candidate.tool.name}` === key);
    const separator = key.indexOf(':');
    const rawToolName = separator >= 0 ? key.slice(separator + 1) : '';
    const serverName = entry ? normalizeDisplayText(entry.serverName) : '';
    const toolName = entry ? normalizeDisplayText(entry.tool.name) : normalizeDisplayText(rawToolName) || mcpCopy.tool;
    return {
      key,
      resolved: !!entry,
      serverName,
      toolName,
      label: entry
        ? `${serverName} · ${toolName}`
        : toolName,
    };
  });
  const hasUnresolvedTools = selectedTools.some(tool => !tool.resolved);
  // Attaching only edits the draft, which stays editable without a running
  // model; media that the model cannot take is refused with its own message.
  const attachBlocked = controlsLocked || attachmentStatus === "reading";

  const buildMcpPalette = (filterQuery: string, inline: boolean): PaletteDescriptor => {
    const needle = filterQuery.trim().toLowerCase();
    const filtered = needle
      ? mcpCatalog.filter((entry) => `${entry.serverName} ${entry.tool.name} ${entry.tool.description ?? ""}`.toLowerCase().includes(needle))
      : mcpCatalog;
    const items: ComposerPaletteItem[] = filtered.map((entry) => {
      const key = `${entry.serverId}:${entry.tool.name}`;
      const checked = selectedMcpTools.includes(key);
      const selectTool = () => {
        toggleMcpTool(key);
        if (inline) replaceCurrentTrigger("");
      };
      return {
        id: `mcp:${key}`,
        token: `${entry.serverName} · ${entry.tool.name}`,
        description: entry.tool.description,
        stateMarker: checked ? "[x]" : "[ ]",
        checked,
        disabled: controlsLocked,
        onComplete: inline ? selectTool : undefined,
        onSelect: selectTool,
      };
    });
    const unloaded = !mcpCatalogLoaded && mcpCatalog.length === 0;
    const headingMeta = unloaded
      ? (loadingMcpTools ? ct("loadingMcpTools") : paletteCopy.mcpNotLoaded)
      : [
          ct("mcpToolsCount").replace("{count}", String(mcpDefinitions.length)),
          ct("mcpApproval"),
          ...(loadingMcpTools ? [ct("loadingMcpTools")] : []),
        ];
    const emptyMessage = loadingMcpTools || unloaded
      ? ct("loadingMcpTools")
      : mcpCatalog.length === 0
        ? ct("noMcpTools")
        : ct("noMcpToolMatches");
    return {
      mode: "mcp",
      label: paletteCopy.mcpLabel,
      heading: paletteCopy.mcpLabel,
      headingMeta,
      items,
      emptyMessage,
      footerHint: paletteCopy.footerMcp,
    };
  };

  const buildSkillsPalette = (filterQuery: string, inline: boolean): PaletteDescriptor | null => {
    if (!skills) return null;
    const visible = filterSkills(skills.catalog, filterQuery.trim());
    const items: ComposerPaletteItem[] = skills.native && skills.loaded
      ? visible.map((skill) => {
          const checked = skills.selectedSkillIds.includes(skill.id);
          const selectSkill = () => {
            skills.onToggleSkill(skill.id);
            if (inline) replaceCurrentTrigger("");
          };
          return {
            id: `skill:${skill.id}`,
            token: skill.name,
            description: skill.description,
            stateMarker: checked ? "[x]" : "[ ]",
            checked,
            disabled: controlsLocked,
            onComplete: inline ? selectSkill : undefined,
            onSelect: selectSkill,
          };
        })
      : [];
    const notice: ComposerPaletteNotice | null = !skills.native
      ? { tone: "warning", text: skills.pt("nativeOnly") }
      : skills.loadError
        ? { tone: "error", text: skills.pt("catalogFailed", { error: skills.loadError }) }
        : skills.warnings.length > 0
          ? { tone: "warning", text: skills.pt("instructionWarnings", { warnings: skills.warnings.join("\n") }) }
          : null;
    const emptyMessage = !skills.native
      ? null
      : skills.loading || !skills.loaded
        ? skills.pt("loadingSkills")
        : skills.catalog.length === 0
          ? skills.pt("noSkills")
          : skills.pt("noSkillMatches");
    const headingMeta = skills.loading
      ? skills.pt("loadingSkills")
      : paletteCopy.skillsSelectedCount.replace("{count}", String(skills.selectedSkillIds.length));
    return {
      mode: "skills-view",
      label: paletteCopy.skillLabel,
      heading: paletteCopy.skillLabel,
      headingMeta,
      notice,
      items,
      emptyMessage,
      footerHint: paletteCopy.footerSkills,
    };
  };

  const buildModelPalette = (filterQuery: string, inline: boolean): PaletteDescriptor | null => {
    const options = sessionTarget?.options ?? [];
    if (!inline && (!sessionTarget || options.length === 0)) return null;
    const needle = filterQuery.trim().toLowerCase();
    const filtered = needle
      ? options.filter((opt) => `${opt.label} ${opt.description ?? ""}`.toLowerCase().includes(needle))
      : options;
    const items: ComposerPaletteItem[] = filtered.map((option) => {
      const selected = option.id === sessionTarget?.value;
      const selectModel = () => {
        sessionTarget?.onChange(option.id);
        if (inline) replaceCurrentTrigger("");
        else closePicker();
      };
      return {
        id: `model:${option.id}`,
        token: option.label,
        description: option.description,
        stateMarker: selected ? "[●]" : "[ ]",
        checked: selected,
        disabled: controlsLocked || sessionTarget?.disabled || option.disabled,
        onComplete: inline ? selectModel : undefined,
        onSelect: selectModel,
      };
    });
    return {
      mode: "model",
      label: paletteCopy.modelLabel,
      heading: paletteCopy.modelLabel,
      items,
      emptyMessage: paletteCopy.noMatchingModels,
      footerHint: paletteCopy.footerModel,
    };
  };

  const activePalette: PaletteDescriptor | null = (() => {
    if (controlsLocked) return null;

    if (pickerMode === "mcp") return buildMcpPalette(input, false);
    if (pickerMode === "skills") return buildSkillsPalette(input, false);
    if (pickerMode === "model") return buildModelPalette(input, false);

    if (!activeMode || !rawTrigger) return null;

    if (inlinePickerMode === "mcp") return buildMcpPalette(slashSub.rest, true);
    if (inlinePickerMode === "skills" && skills) return buildSkillsPalette(slashSub.rest, true);
    if (inlinePickerMode === "model") return buildModelPalette(slashSub.rest, true);

    if (activeMode === "mention" && mentionPath && onAttachPath) {
      // `@` followed by a rooted path completes one folder level at a time in
      // the separator style the user typed. A file goes to the attachment row
      // and the typed `@path` leaves the draft, like every other `@` entry.
      const attachTyped = (path: string) => {
        replaceCurrentTrigger("");
        onAttachPath(path);
      };
      const items: ComposerPaletteItem[] = matchPathEntries(pathEntries ?? [], mentionPath.prefix).map((entry) => {
        const fullPath = `${mentionPath.base}${entry.name}`;
        if (entry.directory) {
          const openFolder = () =>
            replaceCurrentTrigger(
              formatComposerPathTrigger(`${fullPath}${mentionPath.separator}`, rawTrigger.query.startsWith('"')),
            );
          return {
            id: `mention:path:${fullPath}`,
            token: `${entry.name}${mentionPath.separator}`,
            onComplete: openFolder,
            onSelect: openFolder,
          };
        }
        const attachFile = () => attachTyped(fullPath);
        return {
          id: `mention:path:${fullPath}`,
          token: entry.name,
          disabled: attachBlocked,
          onComplete: attachFile,
          onSelect: attachFile,
        };
      });
      const typedFile = mentionPath.prefix ? `${mentionPath.base}${mentionPath.prefix}` : null;
      return {
        mode: "mention",
        label: paletteCopy.mentionLabel,
        items,
        emptyMessage: pathEntries === null ? null : paletteCopy.noMatchingPaths,
        footerHint: paletteCopy.footerPath,
        // A complete path typed faster than the folder listing still attaches.
        onEnterWithoutItem: () => {
          if (typedFile && !attachBlocked) attachTyped(typedFile);
        },
      };
    }

    if (activeMode === "mention") {
      const query = rawTrigger.query.trim();
      const needle = query.toLowerCase();
      const matchesFilter = (...fields: Array<string | undefined>) =>
        !needle || fields.some((field) => field?.toLowerCase().includes(needle));

      const items: ComposerPaletteItem[] = [];
      if (!needle || matchesFilter(paletteCopy.attachFileToken, paletteCopy.attachFileDesc, ct("attachFile"), "file attach browse 파일 첨부")) {
        const pickLocalFile = () => {
          replaceCurrentTrigger("");
          void onAddAttachment();
        };
        items.push({
          id: "mention:attach-file",
          token: paletteCopy.attachFileToken,
          description: paletteCopy.attachFileDesc,
          disabled: attachBlocked,
          onComplete: pickLocalFile,
          onSelect: pickLocalFile,
        });
      }
      return {
        mode: "mention",
        label: paletteCopy.mentionLabel,
        items,
        emptyMessage: paletteCopy.noMatchingContext,
        footerHint: paletteCopy.footerMention,
      };
    }

    // Default slash command autocomplete
    const rawSlashQuery = rawTrigger.query;
    const hasSlashSpace = /\s/.test(rawSlashQuery);
    const firstWord = rawSlashQuery.split(/\s/, 1)[0] ?? "";
    const firstWordLower = firstWord.toLowerCase();
    const noArgCommands: Record<string, string> = {
      new: paletteCopy.commands.new.title,
      copy: paletteCopy.commands.copy.title,
      settings: paletteCopy.commands.settings.title,
      config: paletteCopy.commands.settings.title,
      retry: paletteCopy.commands.retry.title,
      regenerate: paletteCopy.commands.regenerate.title,
      continue: paletteCopy.commands.continue.title,
    };
    if (hasSlashSpace && slashSub.subcommand === null) {
      const canonical = noArgCommands[firstWordLower];
      return {
        mode: "slash",
        label: paletteCopy.slashLabel,
        notice: {
          tone: "warning",
          text: canonical
            ? paletteCopy.noArgsCommandNotice.replace("{command}", canonical)
            : paletteCopy.unknownCommandNotice.replace("{command}", `/${firstWord}`),
        },
        items: EMPTY_PALETTE_ITEMS,
        emptyMessage: null,
        footerHint: paletteCopy.footerSlashInvalid,
      };
    }

    const needle = rawSlashQuery.trim().toLowerCase();
    const compactFocus = slashSub.subcommand === "compact" ? slashSub.rest.trim() : "";
    const allCommands: Array<{
      id: string;
      meta: { title: string; description: string; keywords: string };
      disabled?: boolean;
      descriptionOverride?: string;
      complete: () => void;
      run: () => void;
    }> = [
      {
        id: "cmd:mcp",
        meta: paletteCopy.commands.mcp,
        complete: () => replaceCurrentTrigger(paletteCopy.commands.mcp.title),
        run: () => openPicker("mcp"),
      },
      ...(skills ? [{
        id: "cmd:skill",
        meta: paletteCopy.commands.skill,
        complete: () => replaceCurrentTrigger(paletteCopy.commands.skill.title),
        run: () => openPicker("skills"),
      }] : []),
      ...(sessionTarget && sessionTarget.options.length > 0 ? [{
        id: "cmd:model",
        meta: paletteCopy.commands.model,
        disabled: controlsLocked || sessionTarget.disabled,
        complete: () => replaceCurrentTrigger(paletteCopy.commands.model.title),
        run: () => openPicker("model"),
      }] : []),
      {
        id: "cmd:new",
        meta: paletteCopy.commands.new,
        complete: () => replaceCurrentTrigger(paletteCopy.commands.new.title),
        run: () => {
          replaceCurrentTrigger("", false);
          commands?.onNewThread();
        },
      },
      {
        id: "cmd:compact",
        meta: paletteCopy.commands.compact,
        disabled: !commands?.canCompact,
        descriptionOverride: compactFocus ? `${paletteCopy.compactFocusHint} → "${compactFocus}"` : undefined,
        complete: () => {
          if (slashSub.subcommand !== "compact") replaceCurrentTrigger("/compact ");
        },
        run: () => {
          replaceCurrentTrigger("", false);
          commands?.onCompact?.(compactFocus || undefined);
        },
      },
      {
        id: "cmd:copy",
        meta: paletteCopy.commands.copy,
        disabled: !commands?.canCopyConversation,
        complete: () => replaceCurrentTrigger(paletteCopy.commands.copy.title),
        run: () => {
          replaceCurrentTrigger("", false);
          commands?.onCopyConversation?.();
        },
      },
      ...(commands?.canRetry ? [{
        id: "cmd:retry",
        meta: paletteCopy.commands.retry,
        complete: () => replaceCurrentTrigger(paletteCopy.commands.retry.title),
        run: () => {
          replaceCurrentTrigger("", false);
          commands.onRetry?.();
        },
      }] : []),
      ...(commands?.canRegenerate ? [{
        id: "cmd:regenerate",
        meta: paletteCopy.commands.regenerate,
        complete: () => replaceCurrentTrigger(paletteCopy.commands.regenerate.title),
        run: () => {
          replaceCurrentTrigger("", false);
          commands.onRegenerate?.();
        },
      }] : []),
      ...(commands?.canContinue ? [{
        id: "cmd:continue",
        meta: paletteCopy.commands.continue,
        complete: () => replaceCurrentTrigger(paletteCopy.commands.continue.title),
        run: () => {
          replaceCurrentTrigger("", false);
          commands.onContinue?.();
        },
      }] : []),
      {
        id: "cmd:settings",
        meta: paletteCopy.commands.settings,
        disabled: !commands?.onOpenSettings,
        complete: () => replaceCurrentTrigger(paletteCopy.commands.settings.title),
        run: () => {
          replaceCurrentTrigger("", false);
          commands?.onOpenSettings?.();
        },
      },
    ];

    const commandRank = (meta: { title: string; description: string; keywords: string }) => {
      if (!needle) return 0;
      const name = meta.title.replace(/^\//, "").toLowerCase();
      if (name.startsWith(needle)) return 0;
      if (name.includes(needle)) return 1;
      if (meta.description.toLowerCase().includes(needle)) return 2;
      return 3;
    };
    const filteredCommands = allCommands
      .filter((cmd) => {
        if (slashSub.subcommand === "compact") return cmd.id === "cmd:compact";
        if (!needle) return true;
        const haystack = `${cmd.meta.title} ${cmd.meta.description} ${cmd.meta.keywords}`.toLowerCase();
        return haystack.includes(needle);
      })
      .sort((left, right) => commandRank(left.meta) - commandRank(right.meta));
    if (filteredCommands.length === 0) {
      return {
        mode: "slash",
        label: paletteCopy.slashLabel,
        notice: {
          tone: "warning",
          text: paletteCopy.unknownCommandNotice.replace("{command}", `/${firstWord}`),
        },
        items: EMPTY_PALETTE_ITEMS,
        emptyMessage: null,
        footerHint: paletteCopy.footerSlashInvalid,
      };
    }
    const items: ComposerPaletteItem[] = filteredCommands.map((cmd) => ({
      id: cmd.id,
      token: cmd.meta.title,
      description: cmd.descriptionOverride ?? cmd.meta.description,
      disabled: cmd.disabled,
      onComplete: cmd.complete,
      onSelect: cmd.run,
    }));
    return {
      mode: "slash",
      label: paletteCopy.slashLabel,
      items,
      emptyMessage: paletteCopy.noMatchingCommands,
      footerHint: paletteCopy.footerSlash,
    };
  })();

  const paletteItems = activePalette ? activePalette.items : EMPTY_PALETTE_ITEMS;
  const paletteQueryIdentity = pickerMode && !controlsLocked
    ? `picker:${pickerMode}:${input}:${paletteItems.length}`
    : activePalette
      ? `trigger:${activePalette.mode}:${rawTrigger?.query ?? ""}:${paletteItems.length}`
      : "";
  const defaultHighlightIndex = (() => {
    if (paletteItems.length === 0) return -1;
    if (pickerMode === "model" || inlinePickerMode === "model") {
      const selectedIndex = paletteItems.findIndex((item) => item.checked && !item.disabled);
      if (selectedIndex >= 0) return selectedIndex;
    }
    const firstEnabled = paletteItems.findIndex((item) => !item.disabled);
    return firstEnabled >= 0 ? firstEnabled : 0;
  })();
  const lastQueryIdentityRef = useRef<string>("");
  useEffect(() => {
    if (lastQueryIdentityRef.current === paletteQueryIdentity) return;
    lastQueryIdentityRef.current = paletteQueryIdentity;
    setHighlightedIndex(defaultHighlightIndex);
  }, [paletteQueryIdentity, defaultHighlightIndex]);

  const effectiveHighlightIndex = highlightedIndex >= 0 && highlightedIndex < paletteItems.length
    ? highlightedIndex
    : defaultHighlightIndex;

  const findEnabledPaletteIndex = (from: number, step: 1 | -1): number => {
    if (paletteItems.length === 0) return -1;
    for (let offset = 0; offset < paletteItems.length; offset += 1) {
      const index = ((from + step * offset) % paletteItems.length + paletteItems.length) % paletteItems.length;
      if (!paletteItems[index]?.disabled) return index;
    }
    return -1;
  };

  const handleComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const moveDown = event.key === "ArrowDown"
      || (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "n");
    const moveUp = event.key === "ArrowUp"
      || (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "p");
    const isPlainTab = event.key === "Tab" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey;
    const isShiftTab = event.key === "Tab" && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey;

    if (pickerMode !== null && activePalette) {
      if (moveDown) {
        event.preventDefault();
        const next = findEnabledPaletteIndex(effectiveHighlightIndex + 1, 1);
        if (next !== -1) setHighlightedIndex(next);
        return;
      }
      if (moveUp || isShiftTab) {
        event.preventDefault();
        const prev = findEnabledPaletteIndex(effectiveHighlightIndex <= 0 ? paletteItems.length - 1 : effectiveHighlightIndex - 1, -1);
        if (prev !== -1) setHighlightedIndex(prev);
        return;
      }
      if (event.key === "Home") {
        event.preventDefault();
        const first = findEnabledPaletteIndex(0, 1);
        if (first !== -1) setHighlightedIndex(first);
        return;
      }
      if (event.key === "End") {
        event.preventDefault();
        const last = findEnabledPaletteIndex(paletteItems.length - 1, -1);
        if (last !== -1) setHighlightedIndex(last);
        return;
      }
      if (event.key === "Backspace" && input === "") {
        event.preventDefault();
        closePicker();
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closePicker();
        return;
      }
      if (isPlainTab) {
        const chosen = effectiveHighlightIndex >= 0 ? paletteItems[effectiveHighlightIndex] : undefined;
        event.preventDefault();
        if (chosen && !chosen.disabled) chosen.onSelect();
        return;
      }
      if (event.key === " " && input === "" && (pickerMode === "mcp" || pickerMode === "skills") && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
        const chosen = effectiveHighlightIndex >= 0 ? paletteItems[effectiveHighlightIndex] : undefined;
        event.preventDefault();
        if (chosen && !chosen.disabled) chosen.onSelect();
        return;
      }
      if (event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
        const chosen = effectiveHighlightIndex >= 0 ? paletteItems[effectiveHighlightIndex] : undefined;
        event.preventDefault();
        if (chosen && !chosen.disabled) chosen.onSelect();
        return;
      }
      return;
    }

    if (activePalette) {
      if (moveDown) {
        event.preventDefault();
        const next = findEnabledPaletteIndex(effectiveHighlightIndex + 1, 1);
        if (next !== -1) setHighlightedIndex(next);
        return;
      }
      if (moveUp || isShiftTab) {
        event.preventDefault();
        const prev = findEnabledPaletteIndex(effectiveHighlightIndex <= 0 ? paletteItems.length - 1 : effectiveHighlightIndex - 1, -1);
        if (prev !== -1) setHighlightedIndex(prev);
        return;
      }
      if (event.key === "Home") {
        event.preventDefault();
        const first = findEnabledPaletteIndex(0, 1);
        if (first !== -1) setHighlightedIndex(first);
        return;
      }
      if (event.key === "End") {
        event.preventDefault();
        const last = findEnabledPaletteIndex(paletteItems.length - 1, -1);
        if (last !== -1) setHighlightedIndex(last);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setDismissedKey(triggerKey);
        return;
      }
      if (isPlainTab) {
        const chosen = effectiveHighlightIndex >= 0 ? paletteItems[effectiveHighlightIndex] : undefined;
        event.preventDefault();
        if (chosen && !chosen.disabled) chosen.onComplete?.();
        return;
      }
      if (event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
        const chosen = effectiveHighlightIndex >= 0 ? paletteItems[effectiveHighlightIndex] : undefined;
        if (chosen && !chosen.disabled) {
          event.preventDefault();
          chosen.onSelect();
          return;
        }
        if (activePalette.onEnterWithoutItem) {
          event.preventDefault();
          activePalette.onEnterWithoutItem();
          return;
        }
        if (activeMode === "slash") {
          event.preventDefault();
          return;
        }
      }
    }
    onKeyDown(event);
  };

  const imeHandlers = useImeEnterGuard(input, handleComposerKeyDown);
  const { onInput: imeOnInput, onKeyUp: imeOnKeyUp, ...restImeHandlers } = imeHandlers;
  const syncCaret = (element: HTMLTextAreaElement) => {
    const caret = element.selectionStart ?? element.value.length;
    const selectionEnd = element.selectionEnd ?? caret;
    const hasSelection = selectionEnd !== caret;
    setCaretState((current) =>
      current.value === element.value && current.caret === caret && current.hasSelection === hasSelection
        ? current
        : { value: element.value, caret, hasSelection },
    );
  };

  const responseStatus = responseState === 'failed' ? ct('requestFailed')
    : responseState === 'rejected' ? chatToolCopy[locale].rejectedStatus
    : responseState === 'interrupted' ? (responseWithoutOutput ? chatReplyStateCopy[locale].stoppedEmpty : ct('interrupted'))
    : responseState === 'tool-request' ? ct('mcpResponseIncomplete')
    : responseState === 'complete' ? ct(responseFinishReason === 'length' ? 'responseLimited' : 'responseReady') : null;
  const conversationStatusLines = toolCallInProgress ? { state: ct('waitingMcpTool'), count: null }
    : pendingToolCall ? { state: ct(pendingToolCall.kind === 'builtin' ? 'toolApprovalRequired' : 'mcpApprovalRequired'), count: null }
    : toolCheckpoint ? { state: chatToolCopy[locale].checkpointStatus, count: null }
    : phase !== 'idle' ? { state: ct(phase), count: null }
    : responseStatus ? { state: responseStatus, count: `${msgsLength} ${ct('messages')}` }
    : msgsLength === 0 ? { state: ct('emptyConversation'), count: null } : { state: `${msgsLength} ${ct('messages')}`, count: null };

  const isSlashActive = pickerMode === null && activeMode === "slash" && activePalette !== null;
  const activeSlashItem = isSlashActive && effectiveHighlightIndex >= 0 ? paletteItems[effectiveHighlightIndex] : undefined;
  const canRunActiveSlash = Boolean(activeSlashItem && !activeSlashItem.disabled);
  const hasUnescapedSlashDraft = pickerMode === null && !controlsLocked && dismissedKey === null
    && detectComposerTrigger(input, input.length, false)?.kind === "slash";

  const hasQueued = queue.length > 0 || steering !== null;
  const rawQueueActions: 'none' | 'queue' | 'both' = (canSend && !hasQueued) || !canQueue ? 'none' : controlsLocked ? 'both' : 'queue';
  const queueActions: 'none' | 'queue' | 'both' = phase === "idle" && (isSlashActive || hasUnescapedSlashDraft) ? 'none' : rawQueueActions;
  const queueModes: ChatBusySubmit[] = queueActions === 'none' ? [] : queueActions === 'queue' ? ['queue']
    : busySubmit === 'steer' ? ['steer', 'queue'] : ['queue', 'steer'];
  const waitsForLoad = queueActions === 'queue' && loadingModel;

  const sendButtonDisabled = isSlashActive
    ? !canRunActiveSlash || pendingToolCall !== null || toolCheckpoint !== null
    : hasUnescapedSlashDraft
      ? true
      : !canSend || pendingToolCall !== null || toolCheckpoint !== null || attachmentStatus === 'reading';

  const handleSendAction = () => {
    if (isSlashActive) {
      if (canRunActiveSlash) activeSlashItem?.onSelect();
      return;
    }
    if (hasUnescapedSlashDraft) return;
    if (pickerMode !== null) setPickerMode(null);
    onSend();
  };
  const loadToolsButton = <button type="button" data-icon="refresh" onClick={refreshMcpTools}
    disabled={controlsLocked || loadingMcpTools} className="app-button app-button--secondary app-button--sm">
    <StableLabel value={loadingMcpTools ? ct("loadingMcpTools") : ct("loadMcpTools")} labels={[ct("loadingMcpTools"), ct("loadMcpTools")]} />
  </button>;

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!event.clipboardData) return;
    const clipboard = event.clipboardData;
    const files: File[] = [];
    if (clipboard.items) {
      for (const item of Array.from(clipboard.items)) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }
    }
    if (files.length === 0 && clipboard.files) {
      for (const file of Array.from(clipboard.files)) {
        if (file.type.startsWith('image/')) files.push(file);
      }
    }
    if (files.length > 0 && onPasteImages && !controlsLocked) {
      event.preventDefault();
      onPasteImages(files);
      return;
    }
    if (compositionRef.current || (event.nativeEvent as unknown as InputEvent).isComposing || pickerMode !== null) return;
    const textarea = event.currentTarget;
    const value = textarea.value;
    const selectionStart = textarea.selectionStart ?? value.length;
    const selectionEnd = textarea.selectionEnd ?? selectionStart;
    if (shouldCollapsePaste(
      clipboard.getData('text/plain'),
      value.slice(0, selectionStart),
      value.slice(selectionEnd),
    )) {
      setPasteCollapsed(true);
    }
  };

  const activeDescendantId = activePalette && effectiveHighlightIndex >= 0 && paletteItems[effectiveHighlightIndex]
    ? `${paletteListboxId}-opt-${effectiveHighlightIndex}`
    : undefined;

  const composerPlaceholder = controlsLocked
    ? queueCopy.placeholderBusy
    : pickerMode === "mcp"
      ? paletteCopy.filterMcpPlaceholder
      : pickerMode === "skills"
        ? paletteCopy.filterSkillsPlaceholder
        : pickerMode === "model"
          ? paletteCopy.filterModelPlaceholder
          : disabled
            ? (loadingModel ? queueCopy.placeholderLoading : ct("offline"))
            : ct(enterToSend ? "placeholder" : "placeholderNewline");

  return (
    <div className="chat-composer" ref={composerSurfaceRef}>

      <div className="chat-pending-tool-slot">
        {pendingToolCall && <ChatToolApprovalCard key={pendingToolCall.call.id} pending={pendingToolCall} locale={locale} ct={ct} onApprove={onApproveTool} onReject={onRejectTool} onRejectWithInstruction={onRejectToolWithInstruction} enterToSend={enterToSend} />}
        {!pendingToolCall && toolCheckpoint && onContinueToolCheckpoint && onWrapUpToolCheckpoint && onDismissToolCheckpoint && (
          <ChatToolCheckpointCard
            checkpoint={toolCheckpoint}
            locale={locale}
            onContinue={onContinueToolCheckpoint}
            onWrapUp={onWrapUpToolCheckpoint}
            onDismiss={onDismissToolCheckpoint}
          />
        )}
      </div>
      <PanelFeedback>
          {contextWarning && (
            <FeedbackBanner tone="warning" aria-label={ct("contextWarningLabel")}>
              {contextWarning.split("\n").map((line, index) => (
                <div key={index} className="chat-banner-line">{normalizeDisplayText(line)}</div>
              ))}
            </FeedbackBanner>
          )}
          {personalizationWarning && (
            <FeedbackBanner tone="warning" aria-label={ct("contextWarningLabel")} onDismiss={onDismissPersonalizationWarning}>
              {personalizationWarning.split("\n").map((line, index) => (
                <div key={index} className="chat-banner-line">{normalizeDisplayText(line)}</div>
              ))}
            </FeedbackBanner>
          )}
      </PanelFeedback>
      {contextSources.length > 0 && (
        <FeedbackBanner tone="info" className="mb-2">
          <div className="chat-context-sources">
            <div className="font-medium">{ct("contextSources")}</div>
            <ul className="chat-context-sources-list">
              {contextSources.map((source, index) => (
                <li key={`${source}:${index}`}>{normalizeDisplayText(source)}</li>
              ))}
            </ul>
          </div>
        </FeedbackBanner>
      )}
      <div className={`chat-composer-actions${isDragOver ? " is-drag-over" : ""}`} ref={dropTargetRef}>
      {activePalette && (
        <ChatComposerPalette
          mode={activePalette.mode}
          listboxId={paletteListboxId}
          label={activePalette.label}
          heading={activePalette.heading}
          headingMeta={activePalette.headingMeta}
          notice={activePalette.notice}
          items={activePalette.items}
          highlightedIndex={effectiveHighlightIndex}
          onHighlight={setHighlightedIndex}
          emptyMessage={activePalette.emptyMessage}
          footerHint={activePalette.footerHint}
        />
      )}
      {isDragOver && <div className="chat-drop-overlay" aria-hidden="true"><span>{ct("dropFilesHint")}</span></div>}
      {(attachments.length > 0 || documents.length > 0 || attachmentStatus === "reading" || attachmentStatus === "failed") && <div className="chat-composer-context" tabIndex={0} role="region" aria-label={ct("pendingAttachments")}>
      <div className="chat-attachment-status-slot">
        {attachmentStatus !== "idle" && <div className="text-xs ui-color-faint" role="status" aria-live="polite">{attachmentStatus === "reading" ? ct("attachmentReading") : attachmentStatus === "ready" ? ct("attachmentReady") : ct("attachmentFailed")}</div>}
      </div>
      {attachments.length > 0 && <div className="mt-3 flex flex-wrap gap-2" role="group" aria-label={ct("pendingMedia")}>{attachments.map((image) => <div key={image.ref ?? image.dataUrl} className="flex items-start gap-1"><MediaPreview locale={locale} attachment={image} small /><button type="button" onClick={() => onRemoveAttachment(image.ref ?? image.dataUrl)} disabled={controlsLocked} className="app-icon-button app-icon-button--sm app-icon-button--danger" aria-label={`${ct("removeAttachment")}: ${normalizeDisplayText(image.name)}`}><svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="M3 3 9 9M9 3 3 9" /></svg></button></div>)}</div>}
      {documents.length > 0 && <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label={ct("pendingDocuments")}>{documents.map((document) => <div key={document.path} className="app-list-row flex items-center gap-1.5 px-2.5 py-1 text-xs ui-color-muted"><span className="max-w-48 app-text-wrap">{normalizeDisplayText(document.name)}</span><button type="button" onClick={() => onRemoveDocument(document.path)} disabled={controlsLocked} className="app-icon-button app-icon-button--sm app-icon-button--danger" aria-label={`${ct("removeAttachment")}: ${normalizeDisplayText(document.name)}`}><svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="M3 3 9 9M9 3 3 9" /></svg></button></div>)}</div>}
      </div>}
        {selectedSkills.length > 0 && <div className="col-span-full flex flex-wrap gap-1.5" role="group" aria-label={selectedSkillsLabel}>{selectedSkills.map((skill) => <div key={skill.id} className="app-list-row flex items-center gap-1.5 px-2.5 py-1 text-xs ui-color-muted"><span className="max-w-48 app-text-wrap">{normalizeDisplayText(skill.name)}</span><button type="button" onClick={() => onRemoveSkill?.(skill.id)} disabled={skillsLocked} className="app-icon-button app-icon-button--sm app-icon-button--danger" aria-label={`${removeSkillLabel}: ${normalizeDisplayText(skill.name)}`}><svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="M3 3 9 9M9 3 3 9" /></svg></button></div>)}</div>}
        {selectedMcpTools.length > 0 && <div className="chat-selected-tools flex flex-wrap gap-1.5" role="group" aria-label={ct("mcpTools")}>
          {selectedTools.map(({ key, resolved, serverName, toolName, label }) => (
            <div key={key} className="flex min-w-0 max-w-full items-center gap-1">
              <Badge tone={resolved ? 'neutral' : 'warning'} title={resolved ? undefined : normalizeDisplayText(key)}>
                {resolved ? (
                  <span className="chat-selected-tool-parts">
                    <span className="chat-selected-tool-server">{serverName}</span>{' '}
                    <span className="chat-selected-tool-name">{toolName}</span>
                  </span>
                ) : (
                  <span className="chat-selected-tool-parts">
                    <span className="chat-selected-tool-name">{toolName}</span>{' '}
                    <span className="chat-selected-tool-status">{mcpCatalogLoaded ? mcpCopy.unavailable : mcpCopy.notLoaded}</span>
                  </span>
                )}
              </Badge>
              <button type="button" onClick={() => toggleMcpTool(key)} disabled={controlsLocked}
                className="app-icon-button app-icon-button--sm app-icon-button--danger"
                aria-label={`${mcpCopy.remove}: ${label}`} title={normalizeDisplayText(key)}>
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="M3 3 9 9M9 3 3 9" /></svg>
              </button>
            </div>
          ))}
          {hasUnresolvedTools && loadToolsButton}
        </div>}
        {(queue.length > 0 || steering) && <div className="chat-queue" role="region" aria-label={queueCopy.queued.replace('{count}', String(queue.length + (steering ? 1 : 0)))}>
          {queuePaused && queue.length > 0 && <div className="chat-queue-paused text-xs ui-color-warning-ink" role="status">
            <span>{queuePauseReason === 'model' ? queueCopy.pausedNoModel : queueCopy.paused}</span>
            {onResumeQueue && !modelUnavailable && <button type="button" data-icon="play" onClick={onResumeQueue} className="app-button app-button--secondary app-button--sm">{queueCopy.resume}</button>}
          </div>}
          <ol className="chat-queue-list">
            {steering && <QueuedRow item={steering} badge={queueCopy.next} attachmentsLabel={queueCopy.attachments} />}
            {queue.map((item) => <QueuedRow key={item.id} item={item} attachmentsLabel={queueCopy.attachments}>
              {onSteerQueued && !modelUnavailable && <button type="button" onClick={() => onSteerQueued(item.id)} title={pendingToolCall ? queueCopy.steerRejectTitle : queueCopy.steerTitle} className="app-button app-button--ghost app-button--sm">{queueCopy.sendNow}</button>}
              {onRemoveQueued && <button type="button" onClick={() => onRemoveQueued(item.id)} className="app-icon-button app-icon-button--sm app-icon-button--danger" aria-label={`${queueCopy.remove}: ${previewText(item)}`}><svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="M3 3 9 9M9 3 3 9" /></svg></button>}
            </QueuedRow>)}
          </ol>
        </div>}
        {editing && <div className="chat-composer-editing text-xs" role="status">
          <span>{editCopy.editing}</span>
          {onCancelEdit && <button type="button" onClick={onCancelEdit} className="app-button app-button--ghost app-button--sm">{editCopy.cancel}</button>}
        </div>}
        {/* The draft stays editable through replies, approvals and model loads;
            the actions below decide whether it is sent, queued or steers. */}
        <textarea
          ref={resolvedTextareaRef}
          value={input}
          onChange={(event) => {
            pendingCaretRef.current = null;
            setDismissedKey(null);
            syncCaret(event.target);
            setInput(event.target.value);
          }}
          onInput={(event) => {
            syncCaret(event.currentTarget);
            imeOnInput(event);
          }}
          onSelect={(event) => syncCaret(event.currentTarget)}
          onClick={(event) => syncCaret(event.currentTarget)}
          onPaste={handlePaste}
          onCompositionStartCapture={() => { compositionRef.current = true; }}
          onCompositionEndCapture={() => { compositionRef.current = false; }}
          onBlurCapture={() => { compositionRef.current = false; }}
          {...restImeHandlers}
          onKeyUp={(event) => {
            imeOnKeyUp(event);
            syncCaret(event.currentTarget);
          }}
          rows={2}
          aria-label={ct("chatMessage")}
          aria-autocomplete="list"
          aria-haspopup={activePalette ? "listbox" : undefined}
          aria-controls={activePalette ? paletteListboxId : undefined}
          aria-activedescendant={activeDescendantId}
          placeholder={composerPlaceholder}
          className={`app-textarea min-w-0 shrink-0${pasteCollapsed ? ' is-paste-collapsed' : ''}`}
        />
        {pasteCollapsed && <button type="button" className="app-button app-button--secondary app-button--sm chat-paste-expand"
          aria-expanded={false}
          onClick={() => {
            setPasteCollapsed(false);
            resolvedTextareaRef.current?.focus();
          }}>{interactionCopy.expandCode}</button>}
        <div className="chat-composer-toolbar">
          <div className="chat-composer-tools">
            {addMenu ? addMenu({ label: ct("attachFile"), disabled: attachBlocked, onAttach: () => void onAddAttachment() }) : (
              <button type="button" onClick={() => void onAddAttachment()} disabled={attachBlocked}
                className="chat-attach-button app-icon-button" title={ct("attachFile")} aria-label={ct("attachFile")}>
                <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true"><path d="M10 4v12M4 10h12" /></svg>
              </button>
            )}
            {sessionTarget && <div className="chat-session-target">
              <label className="sr-only" htmlFor="chat-session-target">{sessionTarget.label}</label>
              <CustomSelect
                id="chat-session-target"
                size="sm"
                className="chat-session-picker"
                triggerClassName="chat-session-trigger"
                value={sessionTarget.value}
                disabled={controlsLocked || sessionTarget.disabled}
                onChange={sessionTarget.onChange}
                options={sessionTarget.options.map(option => ({
                  value: option.id,
                  label: option.label,
                  description: option.description,
                  title: option.title ?? option.label,
                  icon: option.icon ?? (option.model ? <ModelIcon model={option.model} /> : undefined),
                  disabled: option.disabled,
                }))}
              />
            </div>}
          </div>
          <span className="chat-composer-status text-xs tabular-nums ui-color-faint" role="status" aria-label={ct("conversation")} aria-live="polite">
            {composerNotice ? composerNotice : (
              <>
                <span>{conversationStatusLines.state}</span>
                {conversationStatusLines.count && <>{' '}<span className="chat-composer-status-count">{conversationStatusLines.count}</span></>}
              </>
            )}
          </span>
          <div className="chat-send-actions">
            {contextMeter}
            {queueActions === 'none' && phase === "idle" && <button type="button" onClick={handleSendAction} disabled={sendButtonDisabled} className="chat-send-button app-button app-button--sm app-button--primary shrink-0" data-icon="play" title={ct("send")} aria-label={ct("send")}><span className="chat-send-label">{ct("send")}</span></button>}
            {queueModes.map((mode, index) => (
              <button key={mode} type="button" onClick={mode === 'queue' ? onQueue : onSteer}
                className={"chat-queue-button app-button app-button--sm shrink-0 " + (index === 0 ? "app-button--primary" : "app-button--secondary")}
                title={mode === 'steer' ? (pendingToolCall ? queueCopy.steerRejectTitle : queueCopy.steerTitle) : waitsForLoad ? queueCopy.queueUntilLoadedTitle : queueCopy.queueTitle}>{mode === 'steer' ? queueCopy.steer : waitsForLoad ? queueCopy.queueUntilLoaded : queueCopy.queue}</button>
            ))}
            {phase !== "idle" && <button type="button" onClick={onStop} disabled={aborting} className="chat-send-button app-button app-button--sm app-button--danger shrink-0" data-icon="stop" title={ct("stop")} aria-label={ct("stop")}><span className="chat-send-label"><StableLabel value={aborting ? ct("stopping") : ct("stop")} labels={[ct("stop"), ct("stopping")]} /></span></button>}
          </div>
        </div>
      </div>

    </div>
  );
}

function previewText(item: QueuedChatMessage): string {
  return normalizeDisplayText(item.text.trim().replace(/\s+/g, ' ')) || item.images[0]?.name || item.documents[0]?.name || '';
}

function QueuedRow({ item, badge, attachmentsLabel, children }: { item: QueuedChatMessage; badge?: string; attachmentsLabel: string; children?: ReactNode }) {
  const attached = item.images.length + item.documents.length;
  return (
    <li className="chat-queue-item">
      {badge && <Badge tone="info">{badge}</Badge>}
      <span className="chat-queue-text" title={normalizeDisplayText(item.text)}>{previewText(item)}</span>
      {attached > 0 && <span className="chat-queue-meta text-xs ui-color-faint">{attachmentsLabel.replace('{count}', String(attached))}</span>}
      {children}
    </li>
  );
}

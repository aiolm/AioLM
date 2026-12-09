import { useEffect, useLayoutEffect, useRef, useState } from "react";
import * as api from "../../../shared/api/index";
import { isIpcErrorKind } from "../../../shared/api/ipcError";
import type { DocumentAttachment, ImageAttachment } from "../../../shared/api/mediaTypes";
import type { Locale } from "../../../shared/i18n/i18nCatalog";
import { translate } from "../../../shared/i18n/i18nUnified";

interface UseChatAttachmentsOptions {
  locale?: Locale;
  modalities?: api.Modalities;
  visionReady: boolean;
  /** Mirrors the panel's shared error banner: pass a message to show it, `null` to clear it. */
  setError: (message: string | null) => void;
  /**
   * Explicit preprocessing availability (wired by the chat owner, default off
   * so unsupported inputs stay refused):
   * - audio: a running local transcription session is explicitly selected;
   *   its transcript is inserted as labeled text without changing runtimes.
   * - video: the answering model is image-capable; at most four sampled
   *   frames travel as image parts with a no-audio-track label.
   */
  audioPreprocessAvailable?: boolean;
  videoPreprocessAvailable?: boolean;
}

type AttachmentApplication = { generation: number } & (
  | { kind: 'document'; value: DocumentAttachment }
  | { kind: 'media'; value: ImageAttachment }
);
interface PendingDrop { id: string; remaining: number; generation: number }
type ImportOutcome = 'queued' | 'complete' | 'cancelled' | 'failed' | 'stale';

const mediaKey = (item: ImageAttachment) => item.ref ?? item.dataUrl;
const MAX_PASTED_IMAGE_BYTES = 20 * 1024 * 1024;
const PASTED_IMAGE_MIMES: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
};

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

export function useChatAttachments({ visionReady, modalities, setError, audioPreprocessAvailable = false, videoPreprocessAvailable = false, locale = "en" }: UseChatAttachmentsOptions) {
  const [attachments, setAttachments] = useState<ImageAttachment[]>([]);
  const [documents, setDocuments] = useState<DocumentAttachment[]>([]);
  const [attachmentStatus, setAttachmentStatus] = useState<"idle" | "reading" | "ready" | "failed">("idle");
  const [application, setApplication] = useState<AttachmentApplication | null>(null);
  const generation = useRef(0);
  const pendingImport = useRef<number | null>(null);
  const pendingDrop = useRef<PendingDrop | null>(null);
  const advanceDrop = useRef<() => Promise<void>>(async () => undefined);
  const discardDrop = (drop: PendingDrop | null) => {
    if (!drop) return;
    if (pendingDrop.current === drop) pendingDrop.current = null;
    void api.discardAttachmentDrop(drop.id).catch(() => undefined);
  };
  useEffect(() => () => {
    generation.current += 1;
    pendingImport.current = null;
    const drop = pendingDrop.current;
    pendingDrop.current = null;
    if (drop) void api.discardAttachmentDrop(drop.id).catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!application || generation.current !== application.generation) return;
    let accepted: boolean;
    if (application.kind === 'document') {
      const path = application.value.path;
      accepted = documents.some(document => document.path === path);
    } else {
      const key = mediaKey(application.value);
      accepted = attachments.some(item => mediaKey(item) === key);
    }
    // Project bindings may occupy a slot before the queued append commits.
    // Confirm the result after rendering without side effects inside its updater.
    setAttachmentStatus(accepted ? 'ready' : 'failed');
    setError(accepted ? null : translate(locale, "chat.attachmentError", { error: translate(locale, application.kind === 'document' ? "chat.attachmentDocumentLimit" : "chat.attachmentMediaLimit") }));
    if (pendingImport.current === application.generation) pendingImport.current = null;
    setApplication(null);
    if (accepted) void advanceDrop.current();
    else discardDrop(pendingDrop.current);
  }, [application, documents, attachments, setError, locale]);

  const importAttachment = async (select: () => Promise<string | null>): Promise<ImportOutcome> => {
    if (pendingImport.current !== null) return 'stale';
    const ownGeneration = generation.current;
    pendingImport.current = ownGeneration;
    const current = () => generation.current === ownGeneration && pendingImport.current === ownGeneration;
    setAttachmentStatus("reading");
    let queued = false;
    try {
      const path = await select();
      if (!current()) return 'stale';
      if (!path) { setAttachmentStatus(attachmentStatus); return 'complete'; }
      const name = path.split(/[\\/]/).pop() ?? translate(locale, "chat.attachmentFallbackName");
      if (/\.(png|jpe?g|webp|wav|mp3|flac|mp4|webm)$/i.test(path)) {
        const kind = /\.(wav|mp3|flac)$/i.test(path) ? 'audio' : /\.(mp4|webm)$/i.test(path) ? 'video' : 'image';
        const usable = kind === 'audio'
          ? (modalities?.audio === true || audioPreprocessAvailable)
          : kind === 'video'
            ? (modalities?.video === true || videoPreprocessAvailable)
            : (modalities?.image ?? visionReady);
        if (!usable) {
          throw new Error(kind === 'audio' && !audioPreprocessAvailable
            ? translate(locale, "chat.attachmentAudioUnsupported")
            : kind === 'video' && !videoPreprocessAvailable
              ? translate(locale, "chat.attachmentVideoUnsupported")
              : translate(locale, "chat.attachmentImageUnsupported"));
        }
        if (attachments.length >= 4) throw new Error(translate(locale, "chat.attachmentMediaLimit"));
        const attachment = await api.importMedia(path);
        if (!current()) return 'stale';
        const value = { ...attachment, name };
        const key = mediaKey(value);
        setAttachments((items) => generation.current !== ownGeneration || items.length >= 4 || items.some(item => mediaKey(item) === key)
          ? items
          : [...items, value]);
        setApplication({ generation: ownGeneration, kind: 'media', value });
        queued = true;
      } else {
        if (documents.some((document) => document.path === path)) {
          setAttachmentStatus("ready");
          setError(null);
          return 'complete';
        }
        if (documents.length >= 4) throw new Error(translate(locale, "chat.attachmentDocumentLimit"));
        const text = await api.readDocumentText(path);
        if (!current()) return 'stale';
        const value = { name, path, text };
        setDocuments((items) => generation.current !== ownGeneration || items.some((document) => document.path === path) || items.length >= 4
          ? items
          : [...items, value]);
        setApplication({ generation: ownGeneration, kind: 'document', value });
        queued = true;
      }
      return 'queued';
    } catch (caught) {
      if (!current()) return 'stale';
      if (isIpcErrorKind(caught, 'cancelled')) {
        setAttachmentStatus(attachmentStatus);
        return 'cancelled';
      }
      setAttachmentStatus("failed");
      setError(translate(locale, "chat.attachmentError", { error: caught instanceof Error ? caught.message : String(caught) }));
      return 'failed';
    } finally {
      if (!queued && pendingImport.current === ownGeneration) pendingImport.current = null;
    }
  };

  // The next claim must wait for the previous append to render: a project
  // binding can fill the last slot while its file is being read.
  useLayoutEffect(() => {
    advanceDrop.current = async () => {
      const drop = pendingDrop.current;
      while (drop && pendingDrop.current === drop && generation.current === drop.generation) {
        if (drop.remaining === 0) { discardDrop(drop); return; }
        drop.remaining -= 1;
        const outcome = await importAttachment(() => api.claimAttachmentDrop(drop.id));
        if (pendingDrop.current !== drop) return;
        if (outcome === 'queued') return;
        if (outcome !== 'complete') { discardDrop(drop); return; }
      }
    };
  });

  const addAttachment = async () => {
    if (pendingDrop.current) return;
    await importAttachment(api.pickAttachment);
  };

  /** A path typed after `@` takes the picker's import path once the user approves it natively. */
  const attachTypedPath = async (path: string) => {
    if (pendingDrop.current) return;
    await importAttachment(() => api.selectTypedAttachment(path));
  };

  const addDroppedAttachments = (id: string, count: number) => {
    if (!Number.isInteger(count) || count < 1 || count > 64) {
      setError(translate(locale, "chat.attachmentError", { error: translate(locale, "chat.attachmentInvalidDrop") }));
      void api.discardAttachmentDrop(id).catch(() => undefined);
      return;
    }
    if (pendingImport.current !== null || pendingDrop.current) {
      setError(translate(locale, "chat.attachmentError", { error: translate(locale, "chat.attachmentWaitForImport") }));
      void api.discardAttachmentDrop(id).catch(() => undefined);
      return;
    }
    pendingDrop.current = { id, remaining: count, generation: generation.current };
    void advanceDrop.current();
  };

  const removeAttachment = (dataUrl: string) => {
    setAttachments((current) => current.filter((item) => mediaKey(item) !== dataUrl));
  };

  const removeDocument = (path: string) => {
    setDocuments((current) => current.filter((item) => item.path !== path));
  };

  /** Clears the composer's pending attachments — used after sending and when switching threads. */
  const clearComposerAttachments = () => {
    // A picker/import may finish after its conversation has been left behind.
    generation.current += 1;
    pendingImport.current = null;
    discardDrop(pendingDrop.current);
    setAttachments([]);
    setDocuments([]);
    setApplication(null);
    setAttachmentStatus("idle");
  };

  const addPastedImages = async (files: File[]) => {
    if (files.length === 0) return;
    if (!(modalities?.image ?? visionReady)) {
      setAttachmentStatus('failed');
      setError(translate(locale, 'chat.attachmentError', { error: translate(locale, 'chat.attachmentImageUnsupported') }));
      return;
    }
    if (pendingImport.current !== null || pendingDrop.current) {
      setError(translate(locale, 'chat.attachmentError', { error: translate(locale, 'chat.attachmentWaitForImport') }));
      return;
    }
    const ownGeneration = generation.current;
    let remainingSlots = Math.max(0, 4 - attachments.length);
    if (remainingSlots === 0) {
      setAttachmentStatus('failed');
      setError(translate(locale, 'chat.attachmentError', { error: translate(locale, 'chat.attachmentMediaLimit') }));
      return;
    }
    pendingImport.current = ownGeneration;
    setAttachmentStatus('reading');
    let lastError: string | null = null;
    try {
      for (const file of files) {
        if (generation.current !== ownGeneration) return;
        const mime = file.type.toLowerCase();
        const ext = PASTED_IMAGE_MIMES[mime];
        if (!ext) {
          lastError = translate(locale, 'chat.attachmentPasteUnsupported');
          continue;
        }
        if (file.size <= 0 || file.size > MAX_PASTED_IMAGE_BYTES) {
          lastError = translate(locale, 'chat.attachmentPasteTooLarge');
          continue;
        }
        if (remainingSlots <= 0) {
          lastError = translate(locale, 'chat.attachmentMediaLimit');
          break;
        }
        const buffer = await file.arrayBuffer();
        if (generation.current !== ownGeneration) return;
        const bytes = new Uint8Array(buffer);
        const base64 = bytesToBase64(bytes);
        const normalizedMime = mime === 'image/jpg' ? 'image/jpeg' : mime;
        const name = file.name?.trim() || `pasted-image.${ext}`;
        const value: ImageAttachment = api.isNativeRuntimeAvailable() && typeof api.importPastedImage === 'function'
          ? await api.importPastedImage(base64, normalizedMime, name)
          : { name, kind: 'image', mime: normalizedMime, sizeBytes: bytes.byteLength, dataUrl: `data:${normalizedMime};base64,${base64}` };
        if (generation.current !== ownGeneration) return;
        const key = mediaKey(value);
        setAttachments((items) => {
          if (generation.current !== ownGeneration || items.length >= 4 || items.some((item) => mediaKey(item) === key)) return items;
          return [...items, value];
        });
        remainingSlots -= 1;
      }
      if (generation.current !== ownGeneration) return;
      if (lastError) {
        setAttachmentStatus('failed');
        setError(translate(locale, 'chat.attachmentError', { error: lastError }));
      } else {
        setAttachmentStatus('ready');
        setError(null);
      }
    } catch (caught) {
      if (generation.current !== ownGeneration) return;
      setAttachmentStatus('failed');
      setError(translate(locale, 'chat.attachmentError', { error: caught instanceof Error ? caught.message : String(caught) }));
    } finally {
      if (pendingImport.current === ownGeneration) pendingImport.current = null;
    }
  };

  return {
    attachments, documents, attachmentStatus, setAttachments, setDocuments,
    addAttachment, attachTypedPath, addDroppedAttachments, addPastedImages, removeAttachment, removeDocument, clearComposerAttachments,
  };
}

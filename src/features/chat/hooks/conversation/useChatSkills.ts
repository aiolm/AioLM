import { useCallback, useEffect, useRef, useState } from "react";
import { getChatPersonalization, PERSONALIZATION_CHANGED_EVENT, type ChatSkill } from "@/shared/api/personalization";
import { isNativeRuntimeAvailable } from "@/shared/api/transport";
import { isSafeSkillId } from "../../lib/context/chatPersonalization";

/**
 * The skills the manual picker offers. Without `threadId` the catalog is the
 * personal one, shared by every open conversation outside a project; with it,
 * the conversation's project adds its skills once the user allows them. The
 * catalog shown here is only for choosing; every send reloads its own
 * snapshot, so a stale list can never inject an outdated skill body.
 */
export function useChatSkillCatalog(threadId?: string) {
  const [catalog, setCatalog] = useState<ChatSkill[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const requestRef = useRef(0);
  const loadedRef = useRef(false);
  const native = isNativeRuntimeAvailable();

  const refreshSkills = useCallback(async () => {
    const request = ++requestRef.current;
    setLoading(true);
    try {
      const context = await getChatPersonalization(threadId);
      if (request !== requestRef.current) return;
      setCatalog(context.skills.filter((skill) => isSafeSkillId(skill.id)));
      // The picker is where skills are chosen, so it names skill problems too.
      setWarnings([...context.warnings, ...context.skill_warnings]);
      setLoadError(null);
      loadedRef.current = true;
      setLoaded(true);
    } catch (caught) {
      if (request !== requestRef.current) return;
      setLoadError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (request === requestRef.current) setLoading(false);
    }
  }, [threadId]);

  useEffect(() => {
    const onChanged = () => { if (loadedRef.current) void refreshSkills(); };
    window.addEventListener(PERSONALIZATION_CHANGED_EVENT, onChanged);
    return () => {
      window.removeEventListener(PERSONALIZATION_CHANGED_EVENT, onChanged);
      // Responses that arrive after unmount are ignored.
      requestRef.current += 1;
      setLoading(false);
    };
  }, [refreshSkills]);

  return { native, catalog, warnings, loadError, loading, loaded, refreshSkills };
}

export type ChatSkillCatalog = ReturnType<typeof useChatSkillCatalog>;

/**
 * The skills one conversation's composer has picked for its next message. A
 * conversation in a project (`projectThreadId`) keeps its own catalog, since
 * its project may add skills; any other uses the shared one.
 */
export function useChatSkills(skillCatalog: ChatSkillCatalog, projectThreadId?: string) {
  const projectCatalog = useChatSkillCatalog(projectThreadId);
  const source = projectThreadId ? projectCatalog : skillCatalog;
  const { catalog } = source;
  const [selectedSkillIds, setSelectedSkillIds] = useState<string[]>([]);
  const toggleSkill = useCallback((id: string) => {
    setSelectedSkillIds((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id]);
  }, []);
  const clearSelectedSkills = useCallback(() => setSelectedSkillIds([]), []);
  const selectedSkills = selectedSkillIds.map((id) => catalog.find((skill) => skill.id === id) ?? { id, name: id, description: "", source: "aiolm" as const, path: "" });

  return {
    ...source,
    selectedSkillIds, setSelectedSkillIds, selectedSkills, toggleSkill, clearSelectedSkills,
  };
}

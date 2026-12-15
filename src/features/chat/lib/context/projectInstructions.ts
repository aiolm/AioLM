import { CHAT_PROJECTS_CHANGED_EVENT, chatProjectSetInstructions, type ChatProject } from "@/shared/api/chatTools";
import { PERSONALIZATION_CHANGED_EVENT } from "@/shared/api/personalization";

/**
 * Lets a project's conversations follow its folder's instructions and skills,
 * or stops them. Turning it on asks natively and rejects as `denied` when
 * declined. Every view of the project and every skill picker reads again.
 */
export async function setProjectInstructions(projectId: string, enabled: boolean): Promise<ChatProject> {
  const project = await chatProjectSetInstructions(projectId, enabled);
  window.dispatchEvent(new CustomEvent(CHAT_PROJECTS_CHANGED_EVENT, { detail: { projectId } }));
  window.dispatchEvent(new CustomEvent(PERSONALIZATION_CHANGED_EVENT, { detail: { source: "project" } }));
  return project;
}

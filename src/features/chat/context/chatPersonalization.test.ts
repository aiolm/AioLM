// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { readSkill, readSkillFile, type ChatSkill } from "../../../shared/api/personalization";
import { answerSkillToolCall, isSafeSkillId, parseSkillToolCall, resolveSkillSelection, withBundledFiles } from "./chatPersonalization";

vi.mock("../../../shared/api/personalization", () => ({ getChatPersonalization: vi.fn(), readSkill: vi.fn(), readSkillFile: vi.fn() }));

const pdf: ChatSkill = { id: "aiolm:pdf", name: "pdf", description: "PDF", source: "aiolm", path: "synthetic/pdf" };
const creator: ChatSkill = { id: "agents:skill-creator", name: "skill-creator", description: "Make skills", source: "agents", path: "synthetic/creator" };

describe("skill selection", () => {
  it("resolves selected skill ids against the catalog in selection order and reports missing ids", () => {
    const resolved = resolveSkillSelection(["aiolm:pdf", "aiolm:gone", "agents:skill-creator", "aiolm:pdf"], [pdf, creator]);
    expect(resolved.skills).toEqual([pdf, creator]);
    expect(resolved.missingIds).toEqual(["aiolm:gone"]);
  });

  it("retains selection order, duplicate missing ids, and object identity without side effects", () => {
    const alpha: ChatSkill = { ...pdf, id: "aiolm:shared-id", name: "alpha" };
    const beta: ChatSkill = { ...pdf, id: "aiolm:shared-id", name: "beta", description: "Second object" };
    const catalog = [alpha, beta, creator, pdf];
    const selected = [alpha.id, "aiolm:gone", "aiolm:gone", creator.id, alpha.id];
    const before = structuredClone({ catalog, selected });
    const result = resolveSkillSelection(selected, catalog);
    expect(result).toEqual({ skills: [alpha, creator], missingIds: ["aiolm:gone", "aiolm:gone"] });
    expect(result.skills[0]).toBe(alpha);
    expect(result.skills[1]).toBe(creator);
    expect({ catalog, selected }).toEqual(before);
  });

  it("handles empty selections and preserves missing ids across reordered catalogs", () => {
    const first: ChatSkill = { ...pdf, id: "aiolm:first", name: "alpha" };
    const second: ChatSkill = { ...creator, id: "aiolm:second", name: "beta" };
    const catalog = [first, second];
    expect(resolveSkillSelection([], catalog)).toEqual({ skills: [], missingIds: [] });
    catalog.reverse();
    const selected = resolveSkillSelection([second.id, "aiolm:missing"], catalog);
    expect(selected).toEqual({ skills: [second], missingIds: ["aiolm:missing"] });
    expect(selected.skills[0]).toBe(second);
  });
});

describe("skill tool calls", () => {
  const call = (args: string) => ({ id: "c", type: "function" as const, function: { name: "aiolm_read_skill", arguments: args } });

  it("accepts only an exact catalog id", () => {
    expect(parseSkillToolCall(call('{"id":"aiolm:pdf"}'), [pdf])).toEqual({ skill: pdf });
    expect(parseSkillToolCall(call('{"id":"aiolm:PDF"}'), [pdf])).toHaveProperty("error");
  });

  it("takes an optional path inside the skill with line paging", () => {
    expect(parseSkillToolCall(call('{"id":"aiolm:pdf","path":"guides/a.md","offset":3,"limit":50}'), [pdf]))
      .toEqual({ skill: pdf, path: "guides/a.md", offset: 3, limit: 50 });
    expect(parseSkillToolCall(call('{"id":"aiolm:pdf","path":""}'), [pdf])).toEqual({ skill: pdf, path: "" });
    for (const args of ['{"id":"aiolm:pdf","path":3}', '{"id":"aiolm:pdf","offset":0}', '{"id":"aiolm:pdf","limit":1.5}', '{"id":"aiolm:pdf","other":1}', '{"id":"aiolm:pdf","path":"a\u0000b"}']) {
      expect(parseSkillToolCall(call(args), [pdf]), args).toHaveProperty("error");
    }
  });

  it("lists what the skill ships after its instructions", () => {
    expect(withBundledFiles("# PDF\n", ["guides/ (2 files)", "form.html"])).toBe(
      "# PDF\n\n---\nFiles in this skill's folder (list or read them with `aiolm_read_skill` and a \"path\"): guides/ (2 files), form.html\n",
    );
    expect(withBundledFiles("# PDF\n", [])).toBe("# PDF\n");
    expect(withBundledFiles("# PDF\n", undefined)).toBe("# PDF\n");
  });

  it("reads a skill's file natively and reports a failure to the model", async () => {
    const turn = { instructions: [], catalog: [pdf], invoked: [], warnings: [], skillWarnings: [], reads: new Map<string, string>() };
    vi.mocked(readSkillFile).mockResolvedValueOnce("     1\t# Grid\n").mockRejectedValueOnce(new Error("that path leads outside the skill folder"));
    await expect(answerSkillToolCall(call('{"id":"aiolm:pdf","path":"guides/grid.md","offset":2}'), turn))
      .resolves.toEqual({ skill: pdf, path: "guides/grid.md", content: "Skill file: pdf (aiolm:pdf) guides/grid.md\n\n     1\t# Grid\n" });
    expect(readSkillFile).toHaveBeenCalledWith("aiolm:pdf", "guides/grid.md", 2, undefined);
    const failed = await answerSkillToolCall(call('{"id":"aiolm:pdf","path":"../x"}'), turn);
    expect(failed.content).toBe("Error: could not read ../x in skill aiolm:pdf: that path leads outside the skill folder");
    expect(readSkill).not.toHaveBeenCalled();
  });

  it.each(["../pdf", "aiolm/pdf", "aiolm\\pdf", "a\u0000b", "x".repeat(201), ""])("rejects unsafe id %j", (id) => {
    expect(isSafeSkillId(id)).toBe(false);
    expect(parseSkillToolCall(call(JSON.stringify({ id })), [{ ...pdf, id }])).toHaveProperty("error");
  });
});

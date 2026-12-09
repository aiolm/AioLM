// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { ChatSkill } from "../../../shared/api/personalization";
import { isSafeSkillId, parseSkillToolCall, resolveSkillSelection } from "./chatPersonalization";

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

  it.each(["../pdf", "aiolm/pdf", "aiolm\\pdf", "a\u0000b", "x".repeat(201), ""])("rejects unsafe id %j", (id) => {
    expect(isSafeSkillId(id)).toBe(false);
    expect(parseSkillToolCall(call(JSON.stringify({ id })), [{ ...pdf, id }])).toHaveProperty("error");
  });
});

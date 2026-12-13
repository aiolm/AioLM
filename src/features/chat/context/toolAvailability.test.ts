import { describe, expect, it } from "vitest";
import { toolAvailabilityNote, withToolAvailability } from "./toolAvailability";

describe("tool availability note", () => {
  it("names what is missing and where the user turns it on", () => {
    const note = toolAvailabilityNote({ fileTools: false, webTools: false, skills: true });
    expect(note).toContain("Files and commands: not available");
    expect(note).toContain("+ next to a project");
    expect(note).toContain("Web search: off");
    expect(note).toContain("commands reach the network on their own");
    expect(note).toContain("aiolm_read_skill");
    expect(note).toContain("never claim you ran a command");
  });

  it("says what is on, and leaves skills out when there are none", () => {
    const note = toolAvailabilityNote({ fileTools: true, webTools: true, skills: false });
    expect(note).toContain("Files and commands: available");
    expect(note).toContain("Web search: on");
    expect(note).not.toContain("Skills:");
  });

  it("follows the prompt, stands alone without one, and is left out when tools are off", () => {
    const tools = { fileTools: true, webTools: false, skills: false };
    expect(withToolAvailability("Be brief.", tools)).toMatch(/^Be brief\.\n\n# Tools in this conversation\n/);
    expect(withToolAvailability("  ", tools)).toMatch(/^# Tools in this conversation\n/);
    expect(withToolAvailability("Be brief.", null)).toBe("Be brief.");
  });
});

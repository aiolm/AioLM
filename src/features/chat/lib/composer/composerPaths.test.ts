import { describe, expect, it } from "vitest";
import { formatComposerPathTrigger, MAX_PATH_COMPLETIONS, matchPathEntries, parseComposerPath } from "./composerPaths";

describe("composer @path parsing", () => {
  it("treats only rooted input as a path, handles quoted space paths, and keeps the typed separator", () => {
    expect(parseComposerPath("C:\\Users\\sample\\.ai")).toEqual({
      directory: "C:\\Users\\sample\\", base: "C:\\Users\\sample\\", prefix: ".ai", separator: "\\",
    });
    expect(parseComposerPath("c:/data/no")).toEqual({ directory: "c:/data/", base: "c:/data/", prefix: "no", separator: "/" });
    expect(parseComposerPath("C:/data\\mixed")).toMatchObject({ base: "C:/data\\", separator: "\\" });
    expect(parseComposerPath("/srv/")).toEqual({ directory: "/srv/", base: "/srv/", prefix: "", separator: "/" });
    expect(parseComposerPath("~")).toEqual({ directory: "~", base: "~/", prefix: "", separator: "/" });
    expect(parseComposerPath("~\\notes")).toEqual({ directory: "~\\", base: "~\\", prefix: "notes", separator: "\\" });
    expect(parseComposerPath('"C:\\Program Files\\app')).toEqual({
      directory: "C:\\Program Files\\", base: "C:\\Program Files\\", prefix: "app", separator: "\\",
    });
    expect(parseComposerPath('"C:\\Users\\sample\\My File.pdf"')).toEqual({
      directory: "C:\\Users\\sample\\", base: "C:\\Users\\sample\\", prefix: "My File.pdf", separator: "\\",
    });
    expect(parseComposerPath('"~')).toEqual({ directory: "~", base: "~/", prefix: "", separator: "/" });
    expect(formatComposerPathTrigger("C:\\Docs\\")).toBe("@C:\\Docs\\");
    expect(formatComposerPathTrigger("C:\\Program Files\\")).toBe('@"C:\\Program Files\\');
    expect(formatComposerPathTrigger("C:\\Docs\\Sub\\", true)).toBe('@"C:\\Docs\\Sub\\');
    for (const notPath of ["", "spec", "C:", "C:file", "./notes", "../x", "docs/a.md", "~user/x"]) {
      expect(parseComposerPath(notPath)).toBeNull();
    }
  });

  it("filters and ranks across exact, prefix, word-boundary, substring, and fuzzy subsequence tiers", () => {
    const entries = [
      { name: ".aiolm", directory: true },
      { name: "Config", directory: true },
      { name: ".env.md", directory: false },
      { name: "config.json", directory: false },
      { name: "config.json.md", directory: false },
      { name: "notes.md", directory: false },
    ];
    expect(matchPathEntries(entries, "").map((entry) => entry.name)).toEqual(["Config", "config.json", "config.json.md", "notes.md"]);
    expect(matchPathEntries(entries, ".").map((entry) => entry.name)).toEqual([".aiolm", ".env.md"]);
    expect(matchPathEntries(entries, "CONFIG.JSON").map((entry) => entry.name)).toEqual(["config.json", "config.json.md"]);
    expect(matchPathEntries(entries, "conf").map((entry) => entry.name)).toEqual(["Config", "config.json", "config.json.md"]);
    expect(matchPathEntries(entries, ".json").map((entry) => entry.name)).toEqual(["config.json", "config.json.md"]);

    const ranked = [
      { name: ".hidden_notes.md", directory: false },
      { name: "footnotes.md", directory: false },
      { name: "2026_notes.md", directory: false },
      { name: "notes.md", directory: false },
      { name: "ChatComposer.tsx", directory: false },
      { name: "package.json", directory: false },
      { name: "2026_최종_보고서.pdf", directory: false },
    ];
    // Prefix beats word-boundary substring, which beats mid-word substring, which beats hidden dotfiles.
    expect(matchPathEntries(ranked, "notes").map((entry) => entry.name)).toEqual([
      "notes.md",
      "2026_notes.md",
      "footnotes.md",
      ".hidden_notes.md",
    ]);
    // Word-boundary, camelCase, contiguous mid-word, and Korean substring matches all resolve.
    expect(matchPathEntries(ranked, "composer").map((entry) => entry.name)).toEqual(["ChatComposer.tsx"]);
    expect(matchPathEntries(ranked, "omp").map((entry) => entry.name)).toEqual(["ChatComposer.tsx"]);
    expect(matchPathEntries(ranked, "보고서").map((entry) => entry.name)).toEqual(["2026_최종_보고서.pdf"]);
    // Fuzzy subsequence matching resolves compact initials and abbreviations.
    expect(matchPathEntries(ranked, "ccomp").map((entry) => entry.name)).toEqual(["ChatComposer.tsx"]);
    expect(matchPathEntries(ranked, "pkgj").map((entry) => entry.name)).toEqual(["package.json"]);

    const many = Array.from({ length: MAX_PATH_COMPLETIONS + 5 }, (_, index) => ({ name: `f${index}.md`, directory: false }));
    expect(matchPathEntries(many, "f")).toHaveLength(MAX_PATH_COMPLETIONS);
  });
});

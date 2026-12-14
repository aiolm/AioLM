import { describe, expect, it } from "vitest";
import { detectComposerTrigger, parseSlashSubcommand, replaceTriggerToken } from "./composerTriggers";

describe("composerTriggers", () => {
  it("detects / commands at the start of the message including inline subcommands and guards trailing args", () => {
    expect(detectComposerTrigger("/", 1)).toEqual({ kind: "slash", trigger: "/", start: 0, end: 1, query: "" });
    expect(detectComposerTrigger("  /mcp", 6)).toEqual({ kind: "slash", trigger: "/", start: 2, end: 6, query: "mcp" });
    expect(detectComposerTrigger("/mcp foo", 8)).toEqual({
      kind: "slash", trigger: "/", start: 0, end: 8, query: "mcp foo",
    });
    expect(detectComposerTrigger("/compact focus on caching", 25)).toEqual({
      kind: "slash", trigger: "/", start: 0, end: 25, query: "compact focus on caching",
    });
    expect(detectComposerTrigger("/new extra text", 4)).toEqual({
      kind: "slash", trigger: "/", start: 0, end: 15, query: "new extra text",
    });
    expect(detectComposerTrigger("/new\nline2", 10)).toEqual({
      kind: "slash", trigger: "/", start: 0, end: 10, query: "new\nline2",
    });
    expect(detectComposerTrigger("/ hello", 7)).toBeNull();
    expect(detectComposerTrigger("Tell me about /mcp", 18)).toBeNull();
    expect(detectComposerTrigger("Line 1\n/new", 11)).toBeNull();
    expect(detectComposerTrigger("/usr/local/bin", 14)).toBeNull();
  });

  it("parses compact and inline picker subcommand arguments once separated by whitespace", () => {
    expect(parseSlashSubcommand("mcp")).toEqual({ subcommand: null, rest: "" });
    expect(parseSlashSubcommand("mcp echo")).toEqual({ subcommand: "mcp", rest: "echo" });
    expect(parseSlashSubcommand("skills rev")).toEqual({ subcommand: "skills", rest: "rev" });
    expect(parseSlashSubcommand("skill pdf")).toEqual({ subcommand: "skills", rest: "pdf" });
    expect(parseSlashSubcommand("model work")).toEqual({ subcommand: "model", rest: "work" });
    expect(parseSlashSubcommand("compact auth refactor")).toEqual({ subcommand: "compact", rest: "auth refactor" });
    expect(parseSlashSubcommand("summarize")).toEqual({ subcommand: null, rest: "" });
    expect(parseSlashSubcommand("압축 에러 정리")).toEqual({ subcommand: "compact", rest: "에러 정리" });
  });

  it("detects @ mentions with safe punctuation and ignores $ syntax", () => {
    expect(detectComposerTrigger("$", 1)).toBeNull();
    expect(detectComposerTrigger("Use ($rev", 9)).toBeNull();
    expect(detectComposerTrigger("이거 $요약 해줘", 6)).toBeNull();
    expect(detectComposerTrigger("Price is $50", 12)).toBeNull();
    expect(detectComposerTrigger("Literal \\$rev", 13)).toBeNull();
    expect(detectComposerTrigger("Math $$x", 8)).toBeNull();
    expect(detectComposerTrigger("prefix$rev", 10)).toBeNull();

    expect(detectComposerTrigger("@", 1)).toEqual({ kind: "mention", trigger: "@", start: 0, end: 1, query: "" });
    expect(detectComposerTrigger("See @notes", 10)).toEqual({ kind: "mention", trigger: "@", start: 4, end: 10, query: "notes" });
    expect(detectComposerTrigger('Read @"C:\\Program Files\\', 24)).toEqual({
      kind: "mention", trigger: "@", start: 5, end: 24, query: '"C:\\Program Files\\',
    });
    expect(detectComposerTrigger('@"C:\\Users\\sample\\My File.pdf"', 30)).toEqual({
      kind: "mention", trigger: "@", start: 0, end: 30, query: '"C:\\Users\\sample\\My File.pdf"',
    });
    expect(detectComposerTrigger('@"C:\\a\\b.pdf" hello', 19)).toBeNull();
    expect(detectComposerTrigger('\\@"C:\\a', 7)).toBeNull();
    expect(detectComposerTrigger("user@example.com", 16)).toBeNull();
    expect(detectComposerTrigger("https://example.com/@user", 25)).toBeNull();
  });

  it("suppresses triggers inside inline code, fenced code blocks, or non-collapsed selections", () => {
    expect(detectComposerTrigger("Run `@spec", 10)).toBeNull();
    expect(detectComposerTrigger("Run `@ok` and @next", 19)).toEqual({ kind: "mention", trigger: "@", start: 14, end: 19, query: "next" });
    expect(detectComposerTrigger("```\n/new\n@spec", 14)).toBeNull();
    expect(detectComposerTrigger("```\ncode\n```\n@spec", 18)).toEqual({ kind: "mention", trigger: "@", start: 13, end: 18, query: "spec" });
    expect(detectComposerTrigger("@spec", 5, true)).toBeNull();
  });

  it("replaces trigger slices cleanly while collapsing redundant whitespace on removal", () => {
    const mid = detectComposerTrigger("Check @spe carefully", 10)!;
    expect(replaceTriggerToken("Check @spe carefully", mid, "@spec.md ")).toEqual({
      nextText: "Check @spec.md  carefully",
      nextCaret: 15,
    });
    expect(replaceTriggerToken("Check @spe carefully", mid, "")).toEqual({
      nextText: "Check carefully",
      nextCaret: 6,
    });
    const sole = detectComposerTrigger("/new", 4)!;
    expect(replaceTriggerToken("/new", sole, "")).toEqual({ nextText: "", nextCaret: 0 });
  });
});

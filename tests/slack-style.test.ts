import { describe, expect, it } from "vitest";
import { slackMrkdwn } from "../src/slack-style.js";

describe("slackMrkdwn headings", () => {
  it("does not leave stray asterisks when a heading contains bold", () => {
    expect(slackMrkdwn("# **Bold** title")).toBe("*Bold title*");
    expect(slackMrkdwn("## Intro to **X**")).toBe("*Intro to X*");
    expect(slackMrkdwn("### **First** and **Second**")).toBe("*First and Second*");
  });

  it("still converts plain headings and bold outside headings", () => {
    expect(slackMrkdwn("# Plain\n**Done**")).toBe("*Plain*\n*Done*");
  });

  it("keeps links inside bold headings", () => {
    expect(slackMrkdwn("# **Bold** [link](https://example.com)")).toBe(
      "*Bold <https://example.com|link>*",
    );
  });

  it("leaves code untouched", () => {
    const fenced = "```\n# **not a heading**\n```";
    expect(slackMrkdwn(fenced)).toBe(fenced);
    expect(slackMrkdwn("use `# **not a heading**` here")).toBe("use `# **not a heading**` here");
  });
});

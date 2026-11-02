import { browser, expect } from "@wdio/globals";
import { obsidianPage } from "wdio-obsidian-service";
import {
  PLUGIN_ID,
  initWindows,
  openPluginSettings,
  closeSettings,
  settingItem,
  useEnvLanguageToolServer
} from "../helpers";

const ACTIVE = ".workspace-leaf.mod-active";
const EXCLUDED_NOTICE = "excluded by the Excluded paths setting";
const FAILURE_NOTICE = "Request to LanguageTool";

async function setSettings(values: Record<string, unknown>): Promise<void> {
  await browser.executeObsidian(
    ({ app }, changes: Record<string, unknown>) => {
      Object.assign(
        (app as any).plugins.plugins["obsidian-languagetool-plugin"].settings,
        changes
      );
    },
    values
  );
}

// Notices only live for a few seconds, so collect every one that shows up
// while waiting
async function collectNotices(ms: number): Promise<string[]> {
  const seen = new Set<string>();
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const texts = await browser.execute(() =>
      Array.from(document.querySelectorAll(".notice")).map(
        notice => notice.textContent ?? ""
      )
    );
    texts.forEach(text => seen.add(text));
    await browser.pause(200);
  }
  return [...seen];
}

async function checkNote(path: string): Promise<void> {
  await obsidianPage.openFile(path);
  await browser.executeObsidianCommand(`${PLUGIN_ID}:ltcheck-text`);
}

describe("Excluded paths (#104)", function() {
  before(async function() {
    await initWindows();
  });

  beforeEach(async function() {
    await browser.executeObsidian(({ app }) => {
      app.workspace.detachLeavesOfType("markdown");
    });
    await obsidianPage.resetVault();
  });

  after(async function() {
    await closeSettings();
    await setSettings({
      excludedPaths: "",
      shouldAutoCheck: false,
      urlMode: "standard",
      serverUrl: "https://api.languagetool.org"
    });
  });

  it("never sends a note under an excluded path to LanguageTool", async function() {
    // A closed local port turns any request into a failure notice
    await setSettings({
      excludedPaths: "^Excluded/",
      urlMode: "custom",
      serverUrl: "http://127.0.0.1:1",
      shouldAutoCheck: true,
      autoCheckDelay: 1000
    });

    await checkNote("Excluded/Daily.md");
    // An edit exercises automatic checking as well
    await browser.executeObsidian(({ app, obsidian }) => {
      const editor = app.workspace.getActiveViewOfType(obsidian.MarkdownView)!
        .editor;
      editor.replaceRange("\nAnother sentense mistake.", {
        line: editor.lastLine(),
        ch: editor.getLine(editor.lastLine()).length
      });
    });

    const notices = await collectNotices(5000);
    expect(notices.filter(text => text.includes(FAILURE_NOTICE))).toEqual([]);
    expect(notices.some(text => text.includes(EXCLUDED_NOTICE))).toBe(true);
    await expect(browser.$(`${ACTIVE} .lt-underline`)).not.toExist();
  });

  it("checks notes outside the excluded paths", async function() {
    await setSettings({ excludedPaths: "^Excluded/", shouldAutoCheck: false });
    await useEnvLanguageToolServer();

    await checkNote("Grammar.md");
    await browser
      .$(`${ACTIVE} .lt-underline`)
      .waitForExist({ timeout: 10000 });
  });

  it("skips an invalid line, names it in the settings and keeps checking", async function() {
    await setSettings({ excludedPaths: "", shouldAutoCheck: false });
    await useEnvLanguageToolServer();

    await openPluginSettings();
    await settingItem("Excluded paths")
      .$("textarea")
      .setValue("[unclosed\n^Excluded/");
    await expect(
      settingItem("Excluded paths").$(".lt-settings-error-text")
    ).toHaveText(expect.stringContaining("[unclosed"));
    await closeSettings();

    await checkNote("Grammar.md");
    await browser
      .$(`${ACTIVE} .lt-underline`)
      .waitForExist({ timeout: 10000 });

    // The valid line next to the broken one still applies
    await checkNote("Excluded/Daily.md");
    const notices = await collectNotices(3000);
    expect(notices.some(text => text.includes(EXCLUDED_NOTICE))).toBe(true);
    await expect(browser.$(`${ACTIVE} .lt-underline`)).not.toExist();
  });
});

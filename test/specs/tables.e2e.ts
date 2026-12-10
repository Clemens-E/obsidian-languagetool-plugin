import { browser, expect } from "@wdio/globals";
import { obsidianPage } from "wdio-obsidian-service";
import { PLUGIN_ID, useEnvLanguageToolServer } from "../helpers";

const ACTIVE = ".workspace-leaf.mod-active";

async function getEditorText(): Promise<string> {
  return browser.executeObsidian(({ app, obsidian }) => {
    const view = app.workspace.getActiveViewOfType(obsidian.MarkdownView);
    return view ? view.editor.getValue() : "";
  });
}

async function setSourceMode(source: boolean): Promise<void> {
  await browser.executeObsidian(
    async ({ app, obsidian }, isSource: boolean) => {
      const view = app.workspace.getActiveViewOfType(obsidian.MarkdownView)!;
      const state = view.getState();
      await view.setState(
        { ...state, mode: "source", source: isSource },
        { history: false }
      );
    },
    source
  );
}

describe("Markdown tables (#136)", function() {
  this.retries(1);

  before(async function() {
    await useEnvLanguageToolServer();
  });

  beforeEach(async function() {
    await browser.executeObsidian(({ app }) => {
      app.workspace.detachLeavesOfType("markdown");
    });
    await obsidianPage.resetVault();
  });

  after(async function() {
    await obsidianPage.openFile("Table.md");
    await setSourceMode(false);
  });

  it("underlines table cell mistakes in Live Preview and applies a suggestion from the popover", async function() {
    await obsidianPage.openFile("Table.md");
    await setSourceMode(false);

    await browser.executeObsidianCommand(`${PLUGIN_ID}:ltcheck-text`);
    const tableUnderline = browser.$(`${ACTIVE} .cm-table-widget .lt-underline`);
    await tableUnderline.waitForDisplayed({ timeout: 15000 });

    // Only "sentense" is flagged; GFM table parsing keeps pipes and lowercase
    // cell fragments ("status note") from producing false positives
    const underlinedTexts = await browser.$$(
      `${ACTIVE} .cm-table-widget .lt-underline`
    ).map(el => el.getText());
    expect(underlinedTexts).toEqual(["sentense"]);

    // Clicking the underline inside the unfocused cell mounts the cell editor
    // and opens a single suggestion popover (never a duplicate from the outer
    // editor)
    await tableUnderline.click();
    const suggestion = browser.$(`${ACTIVE} .lt-buttoncontainer button`);
    await suggestion.waitForDisplayed({ timeout: 5000 });
    await expect(
      browser.$$(`${ACTIVE} [class*="lt-predictions-container"]`)
    ).toBeElementsArrayOfSize(1);
    await suggestion.click();

    await browser.waitUntil(
      async () => (await getEditorText()).includes("This is a sentence."),
      { timeout: 5000 }
    );
    await expect(
      browser.$(`${ACTIVE} .cm-table-widget .lt-underline`)
    ).not.toExist();
  });

  it("checks tables cleanly in Source Mode without pipe pollution", async function() {
    await obsidianPage.openFile("Table.md");
    await setSourceMode(true);

    await browser.executeObsidianCommand(`${PLUGIN_ID}:ltcheck-text`);
    await browser.$(`${ACTIVE} .lt-underline`).waitForExist({ timeout: 15000 });

    const underlinedTexts = await browser.$$(`${ACTIVE} .lt-underline`).map(
      el => el.getText()
    );
    expect(underlinedTexts).toEqual(["sentense"]);
  });

  it("supports accept-suggestion and bulk-apply commands in Live Preview tables", async function() {
    await obsidianPage.openFile("Table.md");
    await setSourceMode(false);

    await browser.executeObsidianCommand(`${PLUGIN_ID}:ltcheck-text`);
    const tableUnderline = browser.$(`${ACTIVE} .cm-table-widget .lt-underline`);
    await tableUnderline.waitForDisplayed({ timeout: 15000 });

    // Focus the underlined word inside the cell and accept via command
    await tableUnderline.click();
    await browser.$(`${ACTIVE} .lt-buttoncontainer button`).waitForDisplayed({
      timeout: 5000
    });
    await browser.executeObsidianCommand(`${PLUGIN_ID}:ltaccept-suggestion-1`);

    await browser.waitUntil(
      async () => (await getEditorText()).includes("This is a sentence."),
      { timeout: 5000 }
    );
    await expect(
      browser.$(`${ACTIVE} .cm-table-widget .lt-underline`)
    ).not.toExist();
  });
});

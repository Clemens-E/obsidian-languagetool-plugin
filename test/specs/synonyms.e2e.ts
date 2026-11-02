import { browser, expect } from "@wdio/globals";
import { obsidianPage } from "wdio-obsidian-service";
import { PLUGIN_ID } from "../helpers";

const NOTE_TEXT = "Das Auto fährt schnell durch die Stadt.\n";

// Answer the plugin's OpenThesaurus request with `body` (or fail it when
// `body` is null) and record each request, so no test reaches the real
// service
async function stubSynonymRequest(body: unknown): Promise<void> {
  await browser.executeObsidian(({ app }, response: unknown) => {
    const plugin = (app as any).plugins.plugins["obsidian-languagetool-plugin"];
    (window as any).ltSynonymRequests = [];
    plugin.synonymRequest = async (request: unknown) => {
      (window as any).ltSynonymRequests.push(request);
      if (response === null) throw new Error("offline");
      return { status: 200, json: response };
    };
  }, body);
}

async function getEditorText(): Promise<string> {
  return browser.executeObsidian(({ app, obsidian }) => {
    const view = app.workspace.getActiveViewOfType(obsidian.MarkdownView);
    return view ? view.editor.getValue() : "";
  });
}

async function showSynonymsForWord(word: string): Promise<void> {
  await browser.executeObsidian(
    ({ app, obsidian }, target: string) => {
      const view = app.workspace.getActiveViewOfType(obsidian.MarkdownView);
      if (!view) throw new Error("no active markdown view");
      const offset = view.editor.getValue().indexOf(target);
      if (offset < 0) throw new Error(`"${target}" not found in note`);
      view.editor.setCursor(view.editor.offsetToPos(offset + 2));
    },
    word
  );
  await browser.executeObsidianCommand(`${PLUGIN_ID}:ltshow-synonyms`);
}

describe("Synonyms", function() {
  beforeEach(async function() {
    await obsidianPage.openFile("Synonyms.md");
    await browser.executeObsidian(({ app, obsidian }, text: string) => {
      app.workspace
        .getActiveViewOfType(obsidian.MarkdownView)
        ?.editor.setValue(text);
    }, NOTE_TEXT);
  });

  after(async function() {
    await browser.executeObsidian(({ app, obsidian }) => {
      (app as any).plugins.plugins[
        "obsidian-languagetool-plugin"
      ].synonymRequest = obsidian.requestUrl;
    });
  });

  it("replaces the word at the cursor with the picked synonym", async function() {
    await stubSynonymRequest({
      synsets: [
        {
          terms: [
            { term: "schnell (Adverb)" },
            { term: "rasch" },
            { term: "geschwind(e)" }
          ]
        },
        { terms: [{ term: "zügig" }, { term: "rasch" }] }
      ]
    });
    await showSynonymsForWord("schnell");

    // Parenthesized parts are dropped, and neither the word itself nor
    // duplicates across synonym groups are offered
    const items = browser.$$(".prompt .suggestion-item");
    await expect(items).toBeElementsArrayOfSize(3);
    expect(await items.map(item => item.getText())).toEqual([
      "rasch",
      "geschwind",
      "zügig"
    ]);
    await expect(browser.$(".prompt").$("a=OpenThesaurus")).toHaveAttribute(
      "href",
      "https://www.openthesaurus.de"
    );

    const requests = await browser.execute(
      () => (window as any).ltSynonymRequests
    );
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe(
      "https://www.openthesaurus.de/synonyme/search?q=schnell&format=application/json"
    );
    expect(requests[0].headers["User-Agent"]).toContain(
      "github.com/Clemens-E/obsidian-languagetool-plugin"
    );

    await browser.$(".prompt").$(".suggestion-item=zügig").click();
    expect(await getEditorText()).toBe(
      "Das Auto fährt zügig durch die Stadt.\n"
    );

    // The replacement is a single undo step
    await browser.executeObsidian(({ app, obsidian }) => {
      app.workspace.getActiveViewOfType(obsidian.MarkdownView)?.editor.undo();
    });
    expect(await getEditorText()).toBe(NOTE_TEXT);
  });

  it("keeps the capital of a capitalized word", async function() {
    await stubSynonymRequest({ synsets: [{ terms: [{ term: "dieses" }] }] });
    await showSynonymsForWord("Das");
    await browser.$(".prompt").$(".suggestion-item=dieses").click();
    expect(await getEditorText()).toBe(
      "Dieses Auto fährt schnell durch die Stadt.\n"
    );
  });

  it("shows a notice when there are no synonyms", async function() {
    await stubSynonymRequest({ synsets: [] });
    await showSynonymsForWord("Stadt");
    await expect(
      browser.$(".notice*=No synonyms found for")
    ).toExist();
    await expect(browser.$(".prompt")).not.toExist();
  });

  it("shows a notice when the request fails", async function() {
    await stubSynonymRequest(null);
    await showSynonymsForWord("Stadt");
    await expect(
      browser.$(".notice*=Request to OpenThesaurus failed")
    ).toExist();
    expect(await getEditorText()).toBe(NOTE_TEXT);
  });
});

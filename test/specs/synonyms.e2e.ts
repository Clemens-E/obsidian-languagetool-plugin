import { browser, expect } from "@wdio/globals";
import { obsidianPage } from "wdio-obsidian-service";
import { PLUGIN_ID } from "../helpers";

const NOTE_TEXT = "Das Auto fährt schnell durch die Stadt.\n";

// Answer the plugin's synonym request with `body` (or fail it when `body`
// is null) and record each request, so no test reaches a real service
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

async function setNoteText(text: string): Promise<void> {
  await browser.executeObsidian(({ app, obsidian }, value: string) => {
    app.workspace
      .getActiveViewOfType(obsidian.MarkdownView)
      ?.editor.setValue(value);
  }, text);
}

async function showSynonymsForWord(
  word: string,
  language: "de" | "en" = "de"
): Promise<void> {
  await browser.executeObsidian(({ app, obsidian }, target: string) => {
    const view = app.workspace.getActiveViewOfType(obsidian.MarkdownView);
    if (!view) throw new Error("no active markdown view");
    const offset = view.editor.getValue().indexOf(target);
    if (offset < 0) throw new Error(`"${target}" not found in note`);
    view.editor.setCursor(view.editor.offsetToPos(offset + 2));
  }, word);
  await browser.executeObsidianCommand(
    `${PLUGIN_ID}:ltshow-synonyms-${language}`
  );
}

describe("Synonyms", function() {
  beforeEach(async function() {
    await obsidianPage.openFile("Synonyms.md");
    await setNoteText(NOTE_TEXT);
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

    await browser
      .$(".prompt")
      .$(".suggestion-item=zügig")
      .click();
    expect(await getEditorText()).toBe(
      "Das Auto fährt zügig durch die Stadt.\n"
    );

    // The replacement is a single undo step
    await browser.executeObsidian(({ app, obsidian }) => {
      app.workspace.getActiveViewOfType(obsidian.MarkdownView)?.editor.undo();
    });
    expect(await getEditorText()).toBe(NOTE_TEXT);
  });

  it("looks up English synonyms with the word's line as context", async function() {
    const englishText = "Some notes on the plan.\nThis is a quick test.\n";
    await setNoteText(englishText);
    await stubSynonymRequest({
      data: { suggestions: { quick: ["fast", "rapid", "quick", "swift"] } }
    });
    await showSynonymsForWord("quick", "en");

    const items = browser.$$(".prompt .suggestion-item");
    expect(await items.map(item => item.getText())).toEqual([
      "fast",
      "rapid",
      "swift"
    ]);
    await expect(browser.$(".prompt").$("a=LanguageTool")).toHaveAttribute(
      "href",
      "https://languagetool.org"
    );

    // The request carries the word's own line and the number of words
    // before it, not the whole note
    const requests = await browser.execute(
      () => (window as any).ltSynonymRequests
    );
    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe("POST");
    expect(JSON.parse(requests[0].body).message).toEqual({
      text: "This is a quick test.",
      phrases: ["quick"],
      indices: [3],
      mode: 0
    });

    await browser
      .$(".prompt")
      .$(".suggestion-item=swift")
      .click();
    expect(await getEditorText()).toBe(
      "Some notes on the plan.\nThis is a swift test.\n"
    );
  });

  it("keeps the capital of a capitalized word", async function() {
    await stubSynonymRequest({ synsets: [{ terms: [{ term: "dieses" }] }] });
    await showSynonymsForWord("Das");
    await browser
      .$(".prompt")
      .$(".suggestion-item=dieses")
      .click();
    expect(await getEditorText()).toBe(
      "Dieses Auto fährt schnell durch die Stadt.\n"
    );
  });

  it("shows a notice when there are no synonyms", async function() {
    await stubSynonymRequest({ synsets: [] });
    await showSynonymsForWord("Stadt");
    await expect(browser.$(".notice*=No synonyms found for")).toExist();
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

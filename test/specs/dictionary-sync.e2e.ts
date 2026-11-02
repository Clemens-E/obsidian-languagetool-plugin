import { browser, expect } from "@wdio/globals";
import { obsidianPage } from "wdio-obsidian-service";
import { PLUGIN_ID, useEnvLanguageToolServer } from "../helpers";

// Background tabs stay mounted in the DOM, so every selector must be scoped
// to the active leaf or it can match stale editors from earlier tests
const ACTIVE = ".workspace-leaf.mod-active";

interface WordsRequest {
  path: string;
  method: string;
  params: Record<string, string>;
}

interface WordsStub {
  // Words the fake account dictionary holds, served in pages of two
  remoteWords?: string[];
  // Answer words/add as if the account already had the word
  alreadyAdded?: boolean;
}

// Answer the personal dictionary endpoints in the renderer instead of
// talking to LanguageTool Premium, and record every request
async function stubWordsApi(stub: WordsStub = {}): Promise<void> {
  await browser.executeObsidian(({ app }, options: WordsStub) => {
    const plugin = (app as any).plugins.plugins[
      "obsidian-languagetool-plugin"
    ];
    const state = window as any;
    state.ltOriginalWordsRequest ??= plugin.wordsTransport.request;
    state.ltWordsRequests = [];
    plugin.wordsTransport.request = async (req: {
      url: string;
      method: string;
      body?: string;
    }) => {
      const url = new URL(req.url);
      const params = new URLSearchParams(req.body ?? url.search);
      state.ltWordsRequests.push({
        path: url.pathname,
        method: req.method,
        params: Object.fromEntries(params)
      });

      let json: unknown;
      if (url.pathname.endsWith("/v2/words/add")) {
        json = { added: !options.alreadyAdded };
      } else if (url.pathname.endsWith("/v2/words/delete")) {
        json = { deleted: true };
      } else {
        // Pages smaller than the requested limit, like a server that caps it
        const offset = Number(params.get("offset"));
        json = { words: (options.remoteWords ?? []).slice(offset, offset + 2) };
      }
      return {
        status: 200,
        headers: {},
        json,
        text: JSON.stringify(json),
        arrayBuffer: new ArrayBuffer(0)
      };
    };
  }, stub);
}

async function restoreWordsApi(): Promise<void> {
  await browser.executeObsidian(({ app }) => {
    const plugin = (app as any).plugins.plugins[
      "obsidian-languagetool-plugin"
    ];
    const state = window as any;
    if (state.ltOriginalWordsRequest) {
      plugin.wordsTransport.request = state.ltOriginalWordsRequest;
    }
  });
}

async function getWordsRequests(): Promise<WordsRequest[]> {
  return browser.executeObsidian(
    () => ((window as any).ltWordsRequests ?? []) as WordsRequest[]
  );
}

async function waitForWordsRequest(path: string): Promise<WordsRequest> {
  let found: WordsRequest | undefined;
  await browser.waitUntil(
    async () => {
      found = (await getWordsRequests()).find(r => r.path.endsWith(path));
      return Boolean(found);
    },
    { timeout: 5000, timeoutMsg: `no request to ${path}` }
  );
  return found!;
}

// Fake Premium credentials, set only after the check ran so the check
// request itself never carries them. Plain settings storage keeps the test
// independent of SecretStorage.
async function setPremium(sync: boolean): Promise<void> {
  await browser.executeObsidian(({ app }, syncDictionary: boolean) => {
    const settings = (app as any).plugins.plugins[
      "obsidian-languagetool-plugin"
    ].settings;
    settings.apiKeyStorage = "local";
    settings.username = "test-user";
    settings.apikey = "test-key";
    settings.syncDictionary = syncDictionary;
  }, sync);
}

async function clearPremium(): Promise<void> {
  await browser.executeObsidian(({ app }) => {
    const settings = (app as any).plugins.plugins[
      "obsidian-languagetool-plugin"
    ].settings;
    settings.username = undefined;
    settings.apikey = undefined;
    settings.syncDictionary = false;
  });
}

async function getDictionary(): Promise<string[]> {
  return browser.executeObsidian(
    ({ app }) =>
      ((app as any).vault.getConfig("spellcheckDictionary") as string[]) ?? []
  );
}

async function setDictionary(words: string[]): Promise<void> {
  await browser.executeObsidian(({ app }, value: string[]) => {
    (app as any).vault.setConfig("spellcheckDictionary", value);
  }, words);
}

// Check Suggestion.md and put the cursor into its underlined typo
async function placeCursorOnCheckedTypo(): Promise<void> {
  await obsidianPage.openFile("Suggestion.md");
  await browser.executeObsidianCommand(`${PLUGIN_ID}:ltcheck-text`);
  await expect(browser.$(`${ACTIVE} .lt-underline`)).toExist();

  await browser.executeObsidian(({ app, obsidian }) => {
    const view = app.workspace.getActiveViewOfType(obsidian.MarkdownView);
    if (!view) throw new Error("no active markdown view");
    const offset = view.editor.getValue().indexOf("sentense");
    view.editor.setCursor(view.editor.offsetToPos(offset + 2));
  });
}

function undoButton() {
  return browser.$(
    `//div[contains(@class, "notice") and contains(., 'Added "sentense"')]//button[normalize-space()="Undo"]`
  );
}

describe("Personal dictionary sync (#73)", function() {
  // The add tests check text first; one retry rides out a throttled
  // request to the public API
  this.retries(1);

  let originalDictionary: string[];

  before(async function() {
    await useEnvLanguageToolServer();
    originalDictionary = await getDictionary();
  });

  // No resetVault: these tests never edit a note, and restoring
  // .obsidian/app.json makes Obsidian reload its config a moment later,
  // which would wipe the dictionary the tests set up
  beforeEach(async function() {
    await browser.executeObsidian(({ app }) => {
      app.workspace.detachLeavesOfType("markdown");
    });
    await setDictionary(originalDictionary);
  });

  afterEach(async function() {
    await clearPremium();
    await restoreWordsApi();
  });

  after(async function() {
    await setDictionary(originalDictionary);
  });

  it("sends an added word to the LanguageTool account", async function() {
    await placeCursorOnCheckedTypo();
    await stubWordsApi();
    await setPremium(true);
    await browser.executeObsidianCommand(`${PLUGIN_ID}:ltadd-to-dictionary`);

    const request = await waitForWordsRequest("/v2/words/add");
    expect(request.method).toBe("POST");
    expect(request.params).toEqual({
      word: "sentense",
      username: "test-user",
      apiKey: "test-key"
    });
    expect(await getDictionary()).toContain("sentense");

    await undoButton().click();
  });

  it("removes the word from the account again on undo", async function() {
    await placeCursorOnCheckedTypo();
    await stubWordsApi();
    await setPremium(true);
    await browser.executeObsidianCommand(`${PLUGIN_ID}:ltadd-to-dictionary`);
    await waitForWordsRequest("/v2/words/add");

    await undoButton().click();

    const request = await waitForWordsRequest("/v2/words/delete");
    expect(request.method).toBe("POST");
    expect(request.params.word).toBe("sentense");
    expect(await getDictionary()).not.toContain("sentense");
  });

  it("keeps a word the account already had on undo", async function() {
    await placeCursorOnCheckedTypo();
    await stubWordsApi({ alreadyAdded: true });
    await setPremium(true);
    await browser.executeObsidianCommand(`${PLUGIN_ID}:ltadd-to-dictionary`);
    await waitForWordsRequest("/v2/words/add");

    await undoButton().click();

    // Absence check: give a delete request time to show up
    await browser.pause(1000);
    const paths = (await getWordsRequests()).map(r => r.path);
    expect(paths.some(path => path.endsWith("/v2/words/delete"))).toBe(false);
  });

  it("sends nothing while sync is off", async function() {
    await placeCursorOnCheckedTypo();
    await stubWordsApi();
    await setPremium(false);
    await browser.executeObsidianCommand(`${PLUGIN_ID}:ltadd-to-dictionary`);
    expect(await getDictionary()).toContain("sentense");

    await undoButton().click();

    // Absence check: give stray requests time to show up
    await browser.pause(1000);
    expect(await getWordsRequests()).toEqual([]);
  });

  it("imports the account dictionary without duplicates", async function() {
    const remoteWords = [
      "Zettelkasten",
      "Backlinker",
      "Frontmatterish",
      "Wikilinkage",
      "Obsidianite"
    ];
    await setDictionary([...originalDictionary, "Zettelkasten"]);
    await stubWordsApi({ remoteWords });
    await setPremium(false);

    await browser.executeObsidianCommand(`${PLUGIN_ID}:ltimport-dictionary`);
    await expect(browser.$(".notice*=Added 4 words")).toExist();

    const dictionary = await getDictionary();
    for (const word of remoteWords) {
      expect(dictionary.filter(entry => entry === word)).toEqual([word]);
    }

    // Every page is a GET carrying the credentials; paging advances by the
    // words that arrived and stops at the first empty page
    const requests = await getWordsRequests();
    expect(requests.map(r => r.method)).toEqual(["GET", "GET", "GET", "GET"]);
    expect(requests.map(r => r.params.offset)).toEqual(["0", "2", "4", "5"]);
    for (const request of requests) {
      expect(request.path).toMatch(/\/v2\/words$/);
      expect(request.params.username).toBe("test-user");
      expect(request.params.apiKey).toBe("test-key");
    }

    // A second import finds nothing new
    await browser.executeObsidianCommand(`${PLUGIN_ID}:ltimport-dictionary`);
    await expect(browser.$(".notice*=Added 0 words")).toExist();
    expect((await getDictionary()).length).toBe(dictionary.length);
  });
});

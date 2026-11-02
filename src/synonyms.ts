import {
  App,
  Editor,
  EditorPosition,
  Notice,
  RequestUrlParam,
  RequestUrlResponse,
  SuggestModal
} from "obsidian";

export type SynonymRequest = (
  request: RequestUrlParam
) => Promise<RequestUrlResponse>;

// OpenThesaurus requires contact information in the User-Agent of every
// request (https://www.openthesaurus.de/about/api)
const USER_AGENT =
  "obsidian-languagetool-plugin (https://github.com/Clemens-E/obsidian-languagetool-plugin)";

interface OpenThesaurusResponse {
  synsets?: { terms?: { term?: string }[] }[];
}

export function buildSynonymRequest(word: string): RequestUrlParam {
  return {
    url: `https://www.openthesaurus.de/synonyme/search?q=${encodeURIComponent(
      word
    )}&format=application/json`,
    headers: { "User-Agent": USER_AGENT }
  };
}

/**
 * All synonyms of the word across its synonym groups, in OpenThesaurus'
 * order. Terms carry optional parts in parentheses, as in "geschwind(e)" or
 * "schnell (Adverb)"; those are dropped so the list shows exactly what gets
 * inserted.
 */
export async function fetchSynonyms(
  word: string,
  request: SynonymRequest
): Promise<string[]> {
  const res = await request(buildSynonymRequest(word));
  const body = res.json as OpenThesaurusResponse;
  const synonyms = new Set<string>();
  for (const synset of body.synsets ?? []) {
    for (const { term } of synset.terms ?? []) {
      const text = (term ?? "")
        .replace(/\([^)]*\)/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (text && text.toLowerCase() !== word.toLowerCase()) {
        synonyms.add(text);
      }
    }
  }
  return [...synonyms];
}

class SynonymModal extends SuggestModal<string> {
  constructor(
    app: App,
    private readonly synonyms: string[],
    private readonly onChoose: (synonym: string) => void
  ) {
    super(app);
    this.setPlaceholder("Filter synonyms");
    // OpenThesaurus asks for a visible link wherever its data is shown
    this.modalEl.createDiv({ cls: "prompt-instructions" }, div => {
      div.appendText("Synonyms from ");
      div.createEl("a", {
        text: "OpenThesaurus",
        href: "https://www.openthesaurus.de"
      });
    });
  }

  getSuggestions(query: string): string[] {
    const lowerQuery = query.toLowerCase();
    return this.synonyms.filter(synonym =>
      synonym.toLowerCase().includes(lowerQuery)
    );
  }

  renderSuggestion(synonym: string, el: HTMLElement): void {
    el.setText(synonym);
  }

  onChooseSuggestion(synonym: string): void {
    this.onChoose(synonym);
  }
}

/**
 * Look up the selection, or the word at the cursor, on OpenThesaurus and let
 * the user pick a replacement. Only runs on demand: nothing is sent unless
 * the user invokes the command.
 */
export async function showSynonyms(
  app: App,
  editor: Editor,
  request: SynonymRequest
): Promise<void> {
  let from: EditorPosition = editor.getCursor("from");
  let to: EditorPosition = editor.getCursor("to");
  if (!editor.somethingSelected()) {
    const range = editor.wordAt(from);
    if (range) {
      ({ from, to } = range);
    }
  }
  const word = editor.getRange(from, to).trim();
  if (!word) {
    new Notice("Place the cursor on a word to look up synonyms", 3000);
    return;
  }

  let synonyms: string[];
  try {
    synonyms = await fetchSynonyms(word, request);
  } catch (e) {
    console.error(e);
    new Notice(
      "Request to OpenThesaurus failed. Please check your connection",
      3000
    );
    return;
  }

  if (synonyms.length === 0) {
    new Notice(`No synonyms found for "${word}"`, 3000);
    return;
  }

  new SynonymModal(app, synonyms, synonym => {
    // The note may have changed while the request was running
    const original = editor.getRange(from, to);
    if (original.trim() !== word) {
      new Notice("The text changed, so the synonym was not inserted", 3000);
      return;
    }
    // A capitalized word at the start of a sentence keeps its capital
    const replacement =
      word[0] !== word[0].toLowerCase()
        ? synonym[0].toUpperCase() + synonym.slice(1)
        : synonym;
    // Whitespace around a selected word stays in place
    editor.replaceRange(
      original.replace(word, () => replacement),
      from,
      to
    );
  }).open();
}

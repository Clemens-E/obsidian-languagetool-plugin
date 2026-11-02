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

export type SynonymLanguage = "de" | "en";

// Where synonyms for one language come from: the request for a word in its
// line, the raw terms in the answer, and the attribution shown in the picker
interface SynonymSource {
  name: string;
  link: string;
  buildRequest(word: string, line: string, wordStart: number): RequestUrlParam;
  readTerms(json: unknown): string[];
}

// OpenThesaurus requires contact information in the User-Agent of every
// request (https://www.openthesaurus.de/about/api)
const USER_AGENT =
  "obsidian-languagetool-plugin (https://github.com/Clemens-E/obsidian-languagetool-plugin)";

const SOURCES: Record<SynonymLanguage, SynonymSource> = {
  de: {
    name: "OpenThesaurus",
    link: "https://www.openthesaurus.de",
    buildRequest: word => ({
      url: `https://www.openthesaurus.de/synonyme/search?q=${encodeURIComponent(
        word
      )}&format=application/json`,
      headers: { "User-Agent": USER_AGENT }
    }),
    readTerms: json => {
      const { synsets } = json as {
        synsets?: { terms?: { term?: string }[] }[];
      };
      return (synsets ?? []).flatMap(synset =>
        (synset.terms ?? []).map(({ term }) => term ?? "")
      );
    }
  },
  // LanguageTool's phrase paraphraser, the service behind the synonyms of
  // its own editor. It ranks the synonyms by the surrounding text, so the
  // request carries the whole line and the position of the word in it.
  en: {
    name: "LanguageTool",
    link: "https://languagetool.org",
    buildRequest: (word, line, wordStart) => ({
      url:
        "https://qb-grammar-en.languagetool.org/phrasal-paraphraser/subscribe",
      method: "POST",
      contentType: "application/json",
      body: JSON.stringify({
        message: {
          text: line,
          phrases: [word],
          indices: [
            line
              .slice(0, wordStart)
              .split(/\s+/)
              .filter(Boolean).length
          ],
          mode: 0
        },
        meta: {}
      })
    }),
    readTerms: json => {
      const { data } = json as {
        data?: { suggestions?: Record<string, string[]> };
      };
      return Object.values(data?.suggestions ?? {}).flat();
    }
  }
};

/**
 * All synonyms of the word, in the order of the source. Terms carry
 * optional parts in parentheses, as in "geschwind(e)" or "schnell
 * (Adverb)"; those are dropped so the list shows exactly what gets inserted.
 */
export async function fetchSynonyms(
  language: SynonymLanguage,
  word: string,
  line: string,
  wordStart: number,
  request: SynonymRequest
): Promise<string[]> {
  const source = SOURCES[language];
  const res = await request(source.buildRequest(word, line, wordStart));
  const synonyms = new Set<string>();
  for (const term of source.readTerms(res.json)) {
    const text = term
      .replace(/\([^)]*\)/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (text && text.toLowerCase() !== word.toLowerCase()) {
      synonyms.add(text);
    }
  }
  return [...synonyms];
}

class SynonymModal extends SuggestModal<string> {
  constructor(
    app: App,
    source: SynonymSource,
    private readonly synonyms: string[],
    private readonly onChoose: (synonym: string) => void
  ) {
    super(app);
    this.setPlaceholder("Filter synonyms");
    // The picker links the source of its synonyms; OpenThesaurus asks for a
    // visible link wherever its data is shown
    this.modalEl.createDiv({ cls: "prompt-instructions" }, div => {
      div.appendText("Synonyms from ");
      div.createEl("a", { text: source.name, href: source.link });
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
 * Look up the selection, or the word at the cursor, and let the user pick a
 * replacement. Only runs on demand: nothing is sent unless the user invokes
 * the command.
 */
export async function showSynonyms(
  app: App,
  editor: Editor,
  request: SynonymRequest,
  language: SynonymLanguage
): Promise<void> {
  const source = SOURCES[language];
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
    synonyms = await fetchSynonyms(
      language,
      word,
      editor.getLine(from.line),
      from.ch,
      request
    );
  } catch (e) {
    console.error(e);
    new Notice(
      `Request to ${source.name} failed. Please check your connection`,
      3000
    );
    return;
  }

  if (synonyms.length === 0) {
    new Notice(`No synonyms found for "${word}"`, 3000);
    return;
  }

  new SynonymModal(app, source, synonyms, synonym => {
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

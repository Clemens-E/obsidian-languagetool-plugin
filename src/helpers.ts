import { App, Editor, TFile, Vault } from "obsidian";
import { EditorView } from "@codemirror/view";
import { LanguageToolPluginSettings } from "./SettingsTab";
import { MatchesEntity } from "./LanguageToolTypings";

// Obsidian's Editor wraps a CodeMirror 6 view. The instance is not part of
// the public API, but it is the only way to dispatch effects and read
// decoration state.
interface EditorWithCodeMirror extends Editor {
  cm: EditorView;
}

export function editorToCodeMirror(editor: Editor): EditorView {
  return (editor as EditorWithCodeMirror).cm;
}

// Obsidian's spellcheck dictionary lives in the vault config, which has no
// public accessor
interface VaultWithConfig extends Vault {
  getConfig(key: string): unknown;
  setConfig(key: string, value: unknown): void;
}

export function getSpellcheckDictionary(vault: Vault): string[] {
  const words = (vault as VaultWithConfig).getConfig("spellcheckDictionary");
  return Array.isArray(words) ? (words as string[]) : [];
}

export function addToSpellcheckDictionary(
  vault: Vault,
  ...words: string[]
): void {
  (vault as VaultWithConfig).setConfig("spellcheckDictionary", [
    ...getSpellcheckDictionary(vault),
    ...words
  ]);
}

export function removeFromSpellcheckDictionary(
  vault: Vault,
  word: string
): void {
  (vault as VaultWithConfig).setConfig(
    "spellcheckDictionary",
    getSpellcheckDictionary(vault).filter(entry => entry !== word)
  );
}

// A note can pin automatic checking for itself with the lt-autocheck
// frontmatter key, overriding the global setting in both directions (#64).
// Returns undefined when the note does not pin a value.
export function getDocumentAutoCheck(
  app: App,
  file: TFile | null
): boolean | undefined {
  if (!file) {
    return undefined;
  }
  const value: unknown = app.metadataCache.getFileCache(file)?.frontmatter?.[
    "lt-autocheck"
  ];
  // YAML notes carry both real booleans and quoted strings
  if (value === true || value === "true") {
    return true;
  }
  if (value === false || value === "false") {
    return false;
  }
  return undefined;
}

// A note can pin the language LanguageTool checks it in (#52, #83). The
// plugin's own key comes first; "language" and "lang" are accepted as well
// because obsidian-dictionary and similar plugins already use them. Returns
// undefined when the note does not pin a language.
export function getDocumentLanguage(
  app: App,
  file: TFile | null
): string | undefined {
  if (!file) {
    return undefined;
  }
  const frontmatter = app.metadataCache.getFileCache(file)?.frontmatter;
  for (const key of ["lt-language", "language", "lang"]) {
    const value: unknown = frontmatter?.[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

// A note with the lt-ignore frontmatter tag is skipped by all checks. Tags can
// be a YAML list or a comma-separated string, and either form matches whole
// tags only.
export function hasIgnoreTag(app: App, file: TFile | null): boolean {
  if (!file) {
    return false;
  }
  const tags: unknown = app.metadataCache.getFileCache(file)?.frontmatter?.tags;
  const tagList: string[] = Array.isArray(tags)
    ? tags.map(String)
    : typeof tags === "string"
    ? tags.split(",").map(t => t.trim())
    : [];
  return tagList.includes("lt-ignore");
}

// The Excluded paths setting holds one regular expression per line, matched
// against a note's vault path (#104). Lines that are not a valid expression
// are skipped so a typo never breaks checking; the settings tab reports them.
export function parsePathPatterns(
  value: string
): { patterns: RegExp[]; invalid: string[] } {
  const patterns: RegExp[] = [];
  const invalid: string[] = [];
  for (const line of value.split("\n")) {
    const source = line.trim();
    if (!source) {
      continue;
    }
    try {
      patterns.push(new RegExp(source));
    } catch {
      invalid.push(source);
    }
  }
  return { patterns, invalid };
}

// ponytail: compiles the patterns on every call, cache them per settings
// change if the list ever grows beyond a handful of lines
export function isPathExcluded(path: string, excludedPaths: string): boolean {
  return parsePathPatterns(excludedPaths).patterns.some(pattern =>
    pattern.test(path)
  );
}

export const ignoreListRegEx = /frontmatter|code|math|templater|blockid|hashtag|internal/;

export function hashString(value: string) {
  let hash = 0;
  if (value.length === 0) {
    return hash;
  }
  for (let i = 0; i < value.length; i++) {
    const char = value.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash &= hash; // Convert to 32bit integer
  }
  return hash;
}

// The replacements offered to the user for a match. The tooltip buttons and
// the "Accept suggestion #N" commands share this list, so hotkey slot N always
// applies the same text as tooltip button N.
export function getVisibleReplacements(match: MatchesEntity): string[] {
  return (match.replacements ?? [])
    .slice(0, 3)
    .map(v => v.value)
    .filter(v => v.trim());
}

// Punctuation and typography rules (such as missing or misplaced commas,
// quotes, and dashes) are safe to bulk-apply without risking wrong spelling
// guesses on proper nouns (#105)
export function isPunctuationMatch(match: MatchesEntity): boolean {
  const categoryId = match.rule.category.id;
  return (
    categoryId === "PUNCTUATION" ||
    categoryId === "TYPOGRAPHY" ||
    /COMMA|KOMMA/i.test(match.rule.id)
  );
}

// The plugin appends /v2/check to the configured server URL itself, so the
// stored value must be the bare origin; strip API path suffixes that users
// copy from documentation or their browser (#143)
export function normalizeServerUrl(url: string): string {
  return url.replace(/\/+$/, "").replace(/\/v2(\/check)?$/, "");
}

// LanguageTool operates on Unicode-normalized (NFC) text, so its match
// offsets count precomposed characters. When a note contains decomposed
// characters (base letter plus combining mark, common in text originating on
// macOS), those offsets drift and split underlined words (#131). We therefore
// send NFC text to the server and use this map to translate the returned
// offsets back to positions in the original string.
//
// Returns null when the text is already NFC (offsets can be used as-is) or
// when normalization composes across cluster boundaries (e.g. Hangul Jamo),
// where a per-cluster map would be inconsistent.
export function buildNfcOffsetMap(original: string): number[] | null {
  const normalized = original.normalize("NFC");
  if (normalized === original) {
    return null;
  }

  const combiningMark = /\p{M}/u;
  const map: number[] = [];
  const nfcPieces: string[] = [];
  let nfcPos = 0;
  let i = 0;

  while (i < original.length) {
    // A base character and its combining marks normalize independently of
    // the surrounding text, so process one such cluster at a time
    let j = i + (original.codePointAt(i)! > 0xffff ? 2 : 1);
    while (j < original.length) {
      const char = String.fromCodePoint(original.codePointAt(j)!);
      if (!combiningMark.test(char)) {
        break;
      }
      j += char.length;
    }

    const clusterNfc = original.slice(i, j).normalize("NFC");
    nfcPieces.push(clusterNfc);
    for (let k = 0; k < clusterNfc.length; k++) {
      map[nfcPos + k] = Math.min(i + k, j - 1);
    }
    nfcPos += clusterNfc.length;
    i = j;
  }

  // Cluster boundaries in NFC space map to cluster boundaries in the original
  map[nfcPos] = original.length;

  if (nfcPieces.join("") !== normalized) {
    return null;
  }

  return map;
}

// LanguageTool's standard engine puts spelling errors in category "TYPOS"
// (issueType "misspelling"), whereas Premium's neural engine reports English
// spelling mistakes under rules like "QB_EN_ORTHOGRAPHY_ERROR_IDS_1" with
// category "GRAMMAR"
export function isSpellingMatch(match: MatchesEntity): boolean {
  return (
    match.rule.category.id === "TYPOS" ||
    match.rule.issueType === "misspelling" ||
    /ORTHOGRAPHY|SPELLER|SPELL/i.test(match.rule.id)
  );
}

// Assign a CSS class based on a match's rule and category
export function getIssueTypeClassName(match: MatchesEntity) {
  if (isSpellingMatch(match)) {
    return "lt-major";
  }
  switch (match.rule.category.id) {
    case "COLLOQUIALISMS":
    case "REDUNDANCY":
    case "STYLE":
      return "lt-style";
    case "PUNCTUATION":
    case "TYPOS":
      return "lt-major";
  }

  return "lt-minor";
}

// Construct a list of enabled / disabled rules
export function getRuleCategories(settings: LanguageToolPluginSettings) {
  const enabledCategories: string[] = settings.ruleOtherCategories
    ? settings.ruleOtherCategories.split(",")
    : [];
  const disabledCategories: string[] = settings.ruleOtherDisabledRules
    ? settings.ruleOtherDisabledRules.split(",")
    : [];

  return {
    enabledCategories,
    disabledCategories
  };
}

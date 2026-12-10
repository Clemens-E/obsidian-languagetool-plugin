import * as annotatedtext from "annotatedtext";
import { Notice, requestUrl, RequestUrlResponse } from "obsidian";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { LanguageToolApi } from "./LanguageToolTypings";
import { LanguageToolPluginSettings } from "./SettingsTab";
import { getRuleCategories } from "./helpers";

export const logs: string[] = [];

const MaxLogEntries = 10;

// Timestamped ring buffer behind the "Copy failed Request Logs" button in the
// settings tab. Callers must redact credentials before pushing.
function pushLogEntry(entry: string): void {
  logs.push(`${new Date().toLocaleString()}: ${entry}`);
  if (logs.length > MaxLogEntries) {
    logs.shift();
  }
}

/**
 * Resolved LanguageTool credentials. These may come from either the plugin
 * settings (data.json) or Obsidian's SecretStorage, depending on the user's
 * configured storage mode; the API layer is agnostic to the source.
 */
export interface LanguageToolApiCredentials {
  username?: string;
  apikey?: string;
}

let lastStatus:
  | "ok"
  | "request-failed"
  | "request-not-ok"
  | "json-parse-error" = "ok";
const listRegex = /^\s*(-|\d+\.) $/m;

// Obsidian wikilink: optional embed marker, target, optional alias after the
// first pipe
const wikilinkRegex = /(!?)\[\[([^[\]\n|]*)(\|([^[\]\n]*))?\]\]/g;

// One entry of the annotated text sent to LanguageTool: either prose to
// check, or markup with the text it stands for
interface AnnotationItem {
  text?: string;
  markup?: string;
  interpretAs?: string;
  offset: { start: number; end: number };
}

// Only the alias of an aliased wikilink is visible in the rendered note, so
// the link target is markup as far as the checker is concerned (#69). Plain
// links keep their target as text, since that is what the reader sees, and
// embeds are never prose. Markup keeps its raw length, so match offsets stay
// aligned with the document.
function annotateWikilinks(annotation: AnnotationItem[]): AnnotationItem[] {
  const result: AnnotationItem[] = [];

  for (const item of annotation) {
    if (item.text === undefined) {
      result.push(item);
      continue;
    }

    let position = item.offset.start;
    const push = (piece: Omit<AnnotationItem, "offset">, length: number) => {
      if (length > 0) {
        result.push({
          ...piece,
          offset: { start: position, end: position + length }
        });
        position += length;
      }
    };
    const pushText = (text: string) => push({ text }, text.length);
    const pushMarkup = (markup: string) =>
      push({ markup, interpretAs: "" }, markup.length);

    let cursor = 0;
    for (const match of item.text.matchAll(wikilinkRegex)) {
      const [whole, embed, target, aliasPart, alias] = match;
      pushText(item.text.slice(cursor, match.index));

      if (embed) {
        pushMarkup(whole);
      } else if (aliasPart !== undefined) {
        pushMarkup(`[[${target}|`);
        pushText(alias);
        pushMarkup("]]");
      } else {
        pushMarkup("[[");
        pushText(target);
        pushMarkup("]]");
      }

      cursor = match.index + whole.length;
    }
    pushText(item.text.slice(cursor));
  }

  return result;
}

/**
 * ✅ CommonMark-compliant inline code validator.
 * Handles multiple backtick delimiters and all edge cases
 * (matching sequences, newlines, spaces, embedded backticks, etc.)
 */
function isValidInlineCode(text: string): boolean {
  if (typeof text !== "string" || !text.startsWith("`")) return false;

  const openingMatch = text.match(/^`+/);
  if (!openingMatch) return false;

  const openingBackticks = openingMatch[0].length;
  const closingSequence = "`".repeat(openingBackticks);

  const closingIndex = text.lastIndexOf(closingSequence);
  if (closingIndex <= openingBackticks - 1) return false;

  let content = text.slice(openingBackticks, closingIndex);
  if (content === "") return false;

  content = content.replace(/\n/g, " ");

  if (
    content.length > 0 &&
    /[^ ]/.test(content) &&
    content.startsWith(" ") &&
    content.endsWith(" ")
  ) {
    content = content.slice(1, -1);
  }

  const matches = Array.from(content.matchAll(/`+/g));
  const longestSequence = matches.length
    ? Math.max(...matches.map(m => m[0].length))
    : 0;

  if (longestSequence >= openingBackticks) return false;

  return true;
}

// Markup other than inline code keeps only its line breaks, so sentences
// end where lines do, plus a bullet when it ends with a list marker. GFM
// table pipe delimiters isolate each cell as its own paragraph so cells do
// not run together or trigger false sentence-start capitalization (#136).
function interpretLineStructure(markup: string): string {
  const lineBreakCount = (markup.match(/\n/g) ?? []).length ?? 0;
  if (markup.includes("|")) {
    return "\n".repeat(Math.max(2, lineBreakCount));
  }
  const linebreaks = "\n".repeat(lineBreakCount);

  // Support lists (annotation ends with marker)
  if (listRegex.exec(markup)) {
    return `${linebreaks}• `; // this is the character, the online editor uses
  }

  return linebreaks;
}

// Split a single-line inline code span out of surrounding markdown or table
// markup so the code stays part of its sentence while pipes and line breaks
// around it keep their structural meaning (#136).
function interpretMarkup(text = ""): string {
  if (isValidInlineCode(text) && text.endsWith("`")) {
    return text;
  }

  const codeStart = text.indexOf("`");
  if (codeStart >= 0) {
    const rest = text.slice(codeStart);
    const openingMatch = rest.match(/^`+/);
    if (openingMatch) {
      const ticks = openingMatch[0];
      const lineEnd = rest.indexOf("\n");
      const sameLine = lineEnd >= 0 ? rest.slice(0, lineEnd) : rest;
      const closeIdx = sameLine.lastIndexOf(ticks);
      if (closeIdx >= ticks.length) {
        const candidate = sameLine.slice(0, closeIdx + ticks.length);
        if (isValidInlineCode(candidate)) {
          const before = text.slice(0, codeStart);
          const after = text.slice(codeStart + candidate.length);
          return (
            (before ? interpretLineStructure(before) : "") +
            candidate +
            (after ? interpretLineStructure(after) : "")
          );
        }
      }
    }
  }

  return interpretLineStructure(text);
}

const markdownParser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkFrontmatter, ["yaml", "toml"]);

function buildAnnotatedMarkdown(text: string): { annotation: AnnotationItem[] } {
  const ast = (markdownParser.parse(text) as unknown) as annotatedtext.INode;
  const parsed = annotatedtext.compose(text, ast, {
    ...annotatedtext.defaults,
    interpretmarkup: interpretMarkup
  });
  return {
    annotation: annotateWikilinks(parsed.annotation)
  };
}

/**
 * Per-request overrides of the global settings. A note can pin its language
 * through its frontmatter (#52, #83); "auto" re-enables detection for a note
 * even when the settings name a static language.
 */
export interface DetectionOverrides {
  language?: string;
}

export async function getDetectionResult(
  text: string,
  getSettings: () => LanguageToolPluginSettings,
  credentials: LanguageToolApiCredentials,
  overrides: DetectionOverrides = {}
): Promise<LanguageToolApi> {
  const annotatedText = buildAnnotatedMarkdown(text);

  const settings = getSettings();
  const { enabledCategories, disabledCategories } = getRuleCategories(settings);

  // The note's own language wins over the static setting; anything other
  // than "auto" is sent as-is
  const staticLanguage =
    settings.staticLanguage && settings.staticLanguage.length > 0
      ? settings.staticLanguage
      : "auto";
  const language = overrides.language ?? staticLanguage;

  const params: { [key: string]: string } = {
    data: JSON.stringify(annotatedText),
    language,
    enabledOnly: "false",
    level: settings.pickyMode ? "picky" : "default"
  };

  if (enabledCategories.length) {
    params.enabledCategories = enabledCategories.join(",");
  }

  if (disabledCategories.length) {
    params.disabledCategories = disabledCategories.join(",");
  }

  if (settings.ruleOtherRules) {
    params.enabledRules = settings.ruleOtherRules;
  }

  if (settings.ruleOtherDisabledRules) {
    params.disabledRules = settings.ruleOtherDisabledRules;
  }

  // LanguageTool only accepts preferred variants together with language
  // detection, so they are dropped whenever a specific language is sent
  const preferredVariants: string[] = [];
  for (const variety of [
    settings.englishVeriety,
    settings.germanVeriety,
    settings.portugueseVeriety,
    settings.catalanVeriety
  ]) {
    if (variety) {
      preferredVariants.push(variety);
    }
  }

  if (language === "auto" && preferredVariants.length) {
    params.preferredVariants = preferredVariants.join(",");
  }

  if (credentials.apikey && credentials.username) {
    params.username = credentials.username;
    params.apiKey = credentials.apikey;
  }

  if (settings.motherTongue && settings.motherTongue.length > 0) {
    params.motherTongue = settings.motherTongue;
  }

  const checkUrl = `${settings.serverUrl}/v2/check`;
  let res: RequestUrlResponse;
  try {
    // requestUrl instead of fetch: it bypasses CORS restrictions, which
    // matters for self-hosted LanguageTool servers
    res = await requestUrl({
      url: checkUrl,
      method: "POST",
      body: encodeForm(params),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json"
      },
      throw: false
    });
  } catch (e) {
    const status = "request-failed";
    pushLogEntry(`request to ${checkUrl} failed: ${String(e)}`);
    if (lastStatus !== status || !settings.shouldAutoCheck) {
      new Notice(
        `Request to LanguageTool server failed. Please check your connection and LanguageTool server URL`,
        3000
      );
      lastStatus = status;
    }
    return Promise.reject(e instanceof Error ? e : new Error(String(e)));
  }

  if (res.status < 200 || res.status >= 300) {
    const status = "request-not-ok";
    pushLogs(checkUrl, res, settings, credentials);
    if (lastStatus !== status || !settings.shouldAutoCheck) {
      new Notice(
        `Request to LanguageTool failed: ${res.status}\nCheck the plugin settings for logs`,
        3000
      );
      lastStatus = status;
    }
    return Promise.reject(
      new Error(`unexpected status ${res.status}, see plugin logs`)
    );
  }

  let body: LanguageToolApi;
  try {
    body = res.json as LanguageToolApi;
  } catch (e) {
    const status = "json-parse-error";
    if (lastStatus !== status || !settings.shouldAutoCheck) {
      new Notice(`Error processing response from LanguageTool server`, 3000);
      lastStatus = status;
    }
    return Promise.reject(e instanceof Error ? e : new Error(String(e)));
  }

  // Only notify when recovering from a failed state
  if (lastStatus !== "ok") {
    new Notice(`LanguageTool detection restored`, 5000);
    lastStatus = "ok";
  }

  return body;
}

export function pushLogs(
  url: string,
  res: RequestUrlResponse,
  settings: LanguageToolPluginSettings,
  credentials: LanguageToolApiCredentials
): void {
  const debugString = `url used for request: ${url}
  Status: ${res.status}
  Body: ${res.text.slice(0, 200)}
  Settings: ${JSON.stringify({
    ...settings,
    username: "REDACTED",
    apikey: "REDACTED"
  })}
  `;

  pushLogEntry(redactCredentials(debugString, credentials));
}

function redactCredentials(
  text: string,
  credentials: LanguageToolApiCredentials
): string {
  if (!credentials.username && !credentials.apikey) {
    return text;
  }
  return text
    .replaceAll(credentials.username ?? "username", "<<username>>")
    .replaceAll(credentials.apikey ?? "apiKey", "<<apikey>>");
}

function encodeForm(params: Record<string, string>): string {
  return Object.keys(params)
    .map(
      key => `${encodeURIComponent(key)}=${encodeURIComponent(params[key])}`
    )
    .join("&");
}

// Requests to the personal dictionary endpoints go through this holder, so
// the e2e tests can swap the transport and answer them without a Premium
// account
export const wordsTransport = { request: requestUrl };

// Words fetched per request when listing the account dictionary
const WordsPageSize = 250;

// One request to the personal dictionary endpoints of a LanguageTool
// account. Failures are logged with the credentials redacted and rejected
// with a short reason fit for a notice.
async function requestWords(
  path: "words" | "words/add" | "words/delete",
  params: Record<string, string>,
  settings: LanguageToolPluginSettings,
  credentials: LanguageToolApiCredentials
): Promise<unknown> {
  const url = `${settings.serverUrl}/v2/${path}`;
  const form = encodeForm({
    ...params,
    username: credentials.username ?? "",
    apiKey: credentials.apikey ?? ""
  });
  // Listing is a GET with the parameters in the query, the changes are
  // form-encoded POSTs
  const isList = path === "words";

  let res: RequestUrlResponse;
  try {
    res = await wordsTransport.request({
      url: isList ? `${url}?${form}` : url,
      method: isList ? "GET" : "POST",
      body: isList ? undefined : form,
      headers: isList
        ? { Accept: "application/json" }
        : {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json"
          },
      throw: false
    });
  } catch (e) {
    pushLogEntry(
      redactCredentials(`request to ${url} failed: ${String(e)}`, credentials)
    );
    throw new Error("request failed");
  }

  if (res.status < 200 || res.status >= 300) {
    pushLogs(url, res, settings, credentials);
    throw new Error(`status ${res.status}`);
  }

  try {
    return res.json as unknown;
  } catch {
    pushLogs(url, res, settings, credentials);
    throw new Error("invalid response");
  }
}

/**
 * Add a word to the default dictionary of the LanguageTool account, which
 * applies to all languages. Resolves to false when the account already had
 * the word.
 */
export async function addRemoteWord(
  word: string,
  settings: LanguageToolPluginSettings,
  credentials: LanguageToolApiCredentials
): Promise<boolean> {
  const body = (await requestWords(
    "words/add",
    { word },
    settings,
    credentials
  )) as { added?: boolean } | null;
  return body?.added === true;
}

export async function deleteRemoteWord(
  word: string,
  settings: LanguageToolPluginSettings,
  credentials: LanguageToolApiCredentials
): Promise<void> {
  await requestWords("words/delete", { word }, settings, credentials);
}

// All words of the account's default dictionary. The server may return
// fewer words than requested per page, so paging advances by what actually
// arrived and ends on a page that brings nothing new.
export async function listRemoteWords(
  settings: LanguageToolPluginSettings,
  credentials: LanguageToolApiCredentials
): Promise<string[]> {
  const words = new Set<string>();
  let offset = 0;
  for (;;) {
    const body = (await requestWords(
      "words",
      { offset: String(offset), limit: String(WordsPageSize) },
      settings,
      credentials
    )) as { words?: unknown } | null;
    const page = Array.isArray(body?.words)
      ? body.words.filter((word): word is string => typeof word === "string")
      : [];
    const known = words.size;
    page.forEach(word => words.add(word));
    if (words.size === known) {
      return [...words];
    }
    offset += page.length;
  }
}

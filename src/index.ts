import {
  Command,
  MarkdownView,
  Menu,
  Notice,
  Plugin,
  requestUrl,
  requireApiVersion,
  setIcon,
  setTooltip,
  TFile
} from "obsidian";
import { Decoration, EditorView } from "@codemirror/view";
import { StateEffect } from "@codemirror/state";
import QuickLRU from "quick-lru";
import {
  DEFAULT_SETTINGS,
  LanguageToolPluginSettings,
  LanguageToolSettingsTab,
  getServerUrl
} from "./SettingsTab";
import { LanguageToolApi, MatchesEntity } from "./LanguageToolTypings";
import {
  hashString,
  getVisibleReplacements,
  normalizeServerUrl,
  buildNfcOffsetMap,
  editorToCodeMirror,
  getDocumentAutoCheck,
  getDocumentLanguage,
  hasIgnoreTag,
  isPathExcluded,
  isPunctuationMatch,
  isSpellingMatch
} from "./helpers";
import {
  getDetectionResult,
  LanguageToolApiCredentials,
  wordsTransport
} from "./api";
import { buildUnderlineExtension } from "./cm6/underlineExtension";
import { getFocusedCellEditor } from "./cm6/tableExtension";
import {
  UnderlineEffect,
  addUnderline,
  clearUnderlines,
  clearUnderlinesInRange,
  ignoreUnderline,
  underlineField
} from "./cm6/underlineStateField";
import {
  addWordToDictionaryWithUndo,
  importRemoteDictionary
} from "./cm6/dictionaryAction";
import { showSynonyms, SynonymRequest } from "./synonyms";

// Default SecretStorage secret name used when migrating an existing plaintext
// key. Secret names must be lowercase alphanumeric with optional dashes.
const DEFAULT_APIKEY_SECRET_NAME = "languagetool-api-key";

// The explicit return type is load-bearing: it keeps the value assigned
// inside the between() callback from being narrowed back to null at the
// return statement.
function findUnderlineRange(
  editorView: EditorView,
  searchFrom: number,
  searchTo: number,
  pick: "first" | "last"
): { from: number; to: number } | null {
  let match: { from: number; to: number } | null = null;
  editorView.state
    .field(underlineField)
    .between(searchFrom, searchTo, (from, to) => {
      if (
        !match ||
        (pick === "first" ? match.from > from : match.from < from)
      ) {
        match = { from, to };
      }
    });
  return match;
}

// The underline the cursor sits in, or null when the position is ambiguous.
// Commands act only on a single unambiguous match, like the accept commands.
function findUnderlineAtCursor(
  editorView: EditorView,
  cursorOffset: number
): UnderlineEffect | null {
  const matches: UnderlineEffect[] = [];
  editorView.state
    .field(underlineField)
    .between(cursorOffset, cursorOffset, (from, to, value) => {
      const spec = value.spec as { match?: MatchesEntity };
      if (spec.match) {
        matches.push({ from, to, match: spec.match });
      }
    });
  return matches.length === 1 ? matches[0] : null;
}

interface ApplicableSuggestion {
  from: number;
  to: number;
  insert: string;
}

// Non-overlapping replacements for active underlines, scoped to the current
// selection when one exists or to the whole document otherwise (#105)
function collectApplicableSuggestions(
  editorView: EditorView,
  filter?: (match: MatchesEntity) => boolean
): ApplicableSuggestion[] {
  const { state } = editorView;
  const selection = state.selection.main;
  const hasSelection = selection.from !== selection.to;
  const searchFrom = hasSelection ? selection.from : 0;
  const searchTo = hasSelection ? selection.to : state.doc.length;

  const candidates: ApplicableSuggestion[] = [];
  state
    .field(underlineField)
    .between(searchFrom, searchTo, (from, to, value) => {
      if (from >= to) {
        return;
      }
      if (hasSelection && (from < searchFrom || to > searchTo)) {
        return;
      }
      const spec = value.spec as { match?: MatchesEntity };
      const match = spec.match;
      if (!match || (filter && !filter(match))) {
        return;
      }
      const replacement = getVisibleReplacements(match)[0];
      if (replacement === undefined) {
        return;
      }
      candidates.push({ from, to, insert: replacement });
    });

  candidates.sort((a, b) => a.from - b.from || a.to - b.to);
  const nonOverlapping: ApplicableSuggestion[] = [];
  let lastTo = -1;
  for (const candidate of candidates) {
    if (candidate.from >= lastTo) {
      nonOverlapping.push(candidate);
      lastTo = candidate.to;
    }
  }
  return nonOverlapping;
}

// Apply all matching suggestions in a single transaction so one undo reverts
// the entire batch (#105). Clear-range effects are mapped into post-change
// coordinates because underlineField maps decorations through tr.changes first.
function applyMatchingSuggestions(
  editorView: EditorView,
  filter?: (match: MatchesEntity) => boolean
): number {
  const applicable = collectApplicableSuggestions(editorView, filter);
  if (applicable.length === 0) {
    return 0;
  }

  let delta = 0;
  const effects: StateEffect<unknown>[] = [];
  for (const change of applicable) {
    const mappedFrom = change.from + delta;
    const mappedTo = mappedFrom + change.insert.length;
    effects.push(
      clearUnderlinesInRange.of({ from: mappedFrom, to: mappedTo })
    );
    delta += change.insert.length - (change.to - change.from);
  }

  editorView.dispatch({
    changes: applicable,
    effects
  });
  return applicable.length;
}

// Resolve the editor that cursor-scoped commands act on: when a Live Preview
// table cell editor has focus, its own state holds the cursor and cell-local
// underline ranges (#136)
function getActiveCommandEditor(outerView: EditorView): EditorView {
  return getFocusedCellEditor(outerView) ?? outerView;
}

export default class LanguageToolPlugin extends Plugin {
  public settings: LanguageToolPluginSettings;
  private statusBarText: HTMLElement;

  private readonly hashLru = new QuickLRU<number, LanguageToolApi>({
    maxSize: 10
  });

  private isloading = false;
  private ribbonIcon: HTMLElement | null = null;

  // The synonym lookup's network call. A property so the e2e tests can
  // answer it without reaching openthesaurus.de
  public synonymRequest: SynonymRequest = requestUrl;

  // Reachable from the plugin instance so the e2e tests can answer the
  // personal dictionary endpoints without a Premium account
  public readonly wordsTransport = wordsTransport;

  public async onload() {
    // Settings
    await this.loadSettings();
    let unmodifiedSettings = (await this.loadData()) as LanguageToolPluginSettings | null;
    if (!unmodifiedSettings || Object.keys(unmodifiedSettings).length === 0) {
      unmodifiedSettings = this.settings;
    }
    if (
      !unmodifiedSettings.urlMode ||
      unmodifiedSettings.urlMode.length === 0
    ) {
      // Compare against the normalized URL so stray API path suffixes do
      // not misclassify an official endpoint as a custom server
      const serverUrl = normalizeServerUrl(this.settings.serverUrl);
      this.settings.urlMode =
        serverUrl === "https://api.languagetool.org"
          ? "standard"
          : serverUrl === "https://api.languagetoolplus.com"
          ? "premium"
          : "custom";
      try {
        await this.saveSettings();
        await this.loadSettings();
        new Notice(
          "updated LanguageTool Settings, please confirm your server URL in the settings tab",
          10000
        );
      } catch (e) {
        console.error(e);
      }
    }

    // The standard and premium endpoints have fixed URLs, and custom URLs
    // must be the bare origin because the plugin appends /v2/check itself.
    // Repair stored values that deviate, since the URL field is only
    // editable in custom mode (#143)
    const repairedServerUrl =
      this.settings.urlMode === "standard" ||
      this.settings.urlMode === "premium"
        ? getServerUrl(this.settings.urlMode)
        : normalizeServerUrl(this.settings.serverUrl);
    if (repairedServerUrl !== this.settings.serverUrl) {
      this.settings.serverUrl = repairedServerUrl;
      try {
        await this.saveSettings();
      } catch (e) {
        console.error(e);
      }
    }

    // A stored mother tongue of "empty" means "not set"; clear it so it is
    // never sent to the API as a language code
    if (this.settings.motherTongue === "empty") {
      this.settings.motherTongue = undefined;
      try {
        await this.saveSettings();
      } catch (e) {
        console.error(e);
      }
    }

    await this.resolveApiKeyStorageMode();
    await this.migrateStrayPlaintextKey();

    this.addSettingTab(new LanguageToolSettingsTab(this.app, this));

    // Status bar
    this.app.workspace.onLayoutReady(() => {
      this.statusBarText = this.addStatusBarItem();
      this.setStatusBarReady();
      this.registerDomEvent(
        this.statusBarText,
        "click",
        this.handleStatusBarClick
      );
      this.registerEvent(
        this.app.workspace.on("active-leaf-change", () => {
          this.refreshStatusBar();
        })
      );
      this.registerEvent(
        this.app.workspace.on("file-open", () => {
          this.refreshStatusBar();
        })
      );
      this.registerEvent(
        this.app.metadataCache.on("changed", () => {
          this.refreshStatusBar();
        })
      );
      this.registerEvent(
        this.app.vault.on("rename", () => {
          this.refreshStatusBar();
        })
      );
    });

    this.updateRibbonIcon();

    this.registerEditorExtension(buildUnderlineExtension(this));

    // Commands
    this.registerCommands();
  }

  public onunload() {
    this.hashLru.clear();
  }

  private registerCommands() {
    this.addCommand({
      id: "ltcheck-text",
      name: "Check Text",
      editorCallback: (editor, view) => {
        const outerView = editorToCodeMirror(editor);
        const cellView = getFocusedCellEditor(outerView);
        const cellHasSelection =
          cellView !== null &&
          cellView.state.selection.main.from !==
            cellView.state.selection.main.to;
        this.runDetection(
          cellHasSelection ? cellView : outerView,
          view as MarkdownView
        ).catch(e => {
          console.error(e);
        });
      }
    });

    this.addCommand({
      id: "ltautocheck-text",
      name: "Toggle Automatic Checking",
      callback: async () => {
        this.settings.shouldAutoCheck = !this.settings.shouldAutoCheck;
        await this.saveSettings();
      }
    });

    this.addCommand({
      id: "ltautocheck-document",
      name: "Toggle automatic checking for current document",
      editorCheckCallback: (checking, _editor, view) => {
        const file = view.file;
        if (checking) {
          return Boolean(file);
        }
        if (!file) {
          return;
        }
        this.toggleDocumentAutoCheck(file).catch(e => {
          console.error(e);
        });
      }
    });

    this.addCommand({
      id: "ltclear",
      name: "Clear Suggestions",
      editorCallback: editor => {
        editorToCodeMirror(editor).dispatch({
          effects: [clearUnderlines.of(null)]
        });
      }
    });
    this.addCommand({
      id: "ltjump-to-next-suggestion",
      name: "Jump to next Suggestion",
      editorCheckCallback: (checking, editor) => {
        const editorView = editorToCodeMirror(editor);
        // Use "to" to search after the current selection end (fixes #130)
        const cursorOffset = editor.posToOffset(editor.getCursor("to"));
        const firstMatch = findUnderlineRange(
          editorView,
          cursorOffset + 1,
          Infinity,
          "first"
        );
        if (checking) {
          return Boolean(firstMatch);
        }
        if (!firstMatch) {
          return;
        }
        editorView.dispatch({
          selection: { anchor: firstMatch.from, head: firstMatch.to },
          // Scroll to make the suggestion visible (fixes #130)
          scrollIntoView: true
        });
      }
    });
    this.addCommand({
      id: "ltjump-to-previous-suggestion",
      name: "Jump to previous Suggestion",
      editorCheckCallback: (checking, editor) => {
        const editorView = editorToCodeMirror(editor);
        const cursorOffset = editor.posToOffset(editor.getCursor("from"));
        const lastMatch = findUnderlineRange(
          editorView,
          0,
          cursorOffset - 1,
          "last"
        );
        if (checking) {
          return Boolean(lastMatch);
        }
        if (!lastMatch) {
          return;
        }
        editorView.dispatch({
          selection: { anchor: lastMatch.from, head: lastMatch.to },
          // Scroll to make the suggestion visible
          scrollIntoView: true
        });
      }
    });

    this.addCommand({
      id: "ltadd-to-dictionary",
      name: "Add word at cursor to personal dictionary",
      editorCheckCallback: (checking, editor) => {
        const editorView = getActiveCommandEditor(editorToCodeMirror(editor));
        const underline = findUnderlineAtCursor(
          editorView,
          editorView.state.selection.main.head
        );
        // Only spelling matches offer the dictionary, same as the popover
        const isTypo = underline ? isSpellingMatch(underline.match) : false;

        if (checking) {
          return isTypo;
        }
        if (!underline || !isTypo) {
          return;
        }

        addWordToDictionaryWithUndo(this, editorView, underline);
      }
    });

    this.addCommand({
      id: "ltimport-dictionary",
      name: "Import personal dictionary from LanguageTool",
      callback: async () => {
        await importRemoteDictionary(this);
      }
    });

    this.addCommand({
      id: "ltignore-suggestion",
      name: "Ignore suggestion at cursor",
      editorCheckCallback: (checking, editor) => {
        const editorView = getActiveCommandEditor(editorToCodeMirror(editor));
        const underline = findUnderlineAtCursor(
          editorView,
          editorView.state.selection.main.head
        );

        if (checking) {
          return Boolean(underline);
        }
        if (!underline) {
          return;
        }

        // Unlike the popover button, this works for spelling matches too:
        // ignoring a word for the session is a reasonable alternative to
        // putting it in the dictionary permanently
        editorView.dispatch({
          effects: [
            ignoreUnderline.of({ from: underline.from, to: underline.to })
          ]
        });
      }
    });

    for (const [language, languageName] of [
      ["de", "German"],
      ["en", "English"]
    ] as const) {
      this.addCommand({
        id: `ltshow-synonyms-${language}`,
        name: `Show synonyms for word at cursor (${languageName})`,
        editorCallback: editor => {
          showSynonyms(this.app, editor, this.synonymRequest, language).catch(
            e => {
              console.error(e);
            }
          );
        }
      });
    }

    this.addCommand(this.getApplySuggestionCommand(1));
    this.addCommand(this.getApplySuggestionCommand(2));
    this.addCommand(this.getApplySuggestionCommand(3));
    this.addCommand(
      this.getBulkApplyCommand(
        "ltapply-punctuation-suggestions",
        "Apply punctuation suggestions",
        isPunctuationMatch
      )
    );
    this.addCommand(
      this.getBulkApplyCommand(
        "ltapply-all-suggestions",
        "Apply all suggestions"
      )
    );
  }

  private getBulkApplyCommand(
    id: string,
    name: string,
    filter?: (match: MatchesEntity) => boolean
  ): Command {
    return {
      id,
      name,
      editorCheckCallback: (checking, editor) => {
        const outerView = editorToCodeMirror(editor);
        const cellView = getFocusedCellEditor(outerView);
        const cellHasSelection =
          cellView !== null &&
          cellView.state.selection.main.from !==
            cellView.state.selection.main.to;
        const editorView = cellHasSelection ? cellView : outerView;
        const applicable = collectApplicableSuggestions(editorView, filter);
        if (checking) {
          return applicable.length > 0;
        }
        if (!cellHasSelection && cellView) {
          cellView.contentDOM.blur();
        }
        const applied = applyMatchingSuggestions(editorView, filter);
        if (applied > 0) {
          new Notice(
            applied === 1
              ? "Applied 1 suggestion"
              : `Applied ${applied} suggestions`,
            3000
          );
        }
      }
    };
  }

  private getApplySuggestionCommand(n: number): Command {
    return {
      id: `ltaccept-suggestion-${n}`,
      name: `Accept suggestion #${n} when the cursor is within a Language-Tool-Hint`,
      editorCheckCallback(checking, editor) {
        const editorView = getActiveCommandEditor(editorToCodeMirror(editor));
        const cursorOffset = editorView.state.selection.main.head;

        const relevantMatches: {
          from: number;
          to: number;
          value: Decoration;
        }[] = [];

        // Get underline-matches at cursor
        editorView.state
          .field(underlineField)
          .between(cursorOffset, cursorOffset, (from, to, value) => {
            relevantMatches.push({ from, to, value });
          });

        // The same filtered list the tooltip renders as buttons, so slot n
        // matches button n.
        const spec = relevantMatches[0]?.value.spec as
          | { match?: MatchesEntity }
          | undefined;
        const match = spec?.match;
        const replacements = match ? getVisibleReplacements(match) : [];

        // Check that there is exactly one match that has a replacement in the slot that is called.
        const preconditionsSuccessfull =
          relevantMatches.length === 1 && replacements.length >= n;

        if (checking) return preconditionsSuccessfull;

        if (!preconditionsSuccessfull) {
          console.error(
            "Preconditions were not successfull to apply LT-suggestions."
          );
          return;
        }

        // At this point, the check must have been successful.
        const { from, to } = relevantMatches[0];
        const change = {
          from,
          to,
          insert: replacements[n - 1]
        };

        // Insert the text of the match
        editorView.dispatch({
          changes: [change],
          effects: [clearUnderlinesInRange.of({ from, to })]
        });
      }
    };
  }

  /**
   * Add or remove the ribbon icon to match the setting (#114). The icon is
   * opt-in: the status bar and the command palette already cover manual
   * checks on desktop, and on mobile the ribbon is the only tap target.
   */
  public updateRibbonIcon(): void {
    if (this.settings.showRibbonIcon) {
      if (!this.ribbonIcon) {
        this.ribbonIcon = this.addRibbonIcon(
          "spell-check",
          "Check text with LanguageTool",
          () => {
            this.checkActiveDocument().catch(e => {
              console.error(e);
            });
          }
        );
      }
      return;
    }
    this.ribbonIcon?.remove();
    this.ribbonIcon = null;
  }

  /**
   * Check the note in the active pane. Shared by the ribbon icon and the
   * status bar menu, neither of which runs in an editor context.
   */
  private async checkActiveDocument(): Promise<void> {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || view.getMode() !== "source") {
      new Notice("Open a note in editing mode to check it", 3000);
      return;
    }
    await this.runDetection(editorToCodeMirror(view.editor), view);
  }

  /**
   * Flip automatic checking for one note (#64). The choice is written to the
   * note's frontmatter so it travels with the file across renames and sync,
   * and the key is dropped again once it agrees with the global setting.
   */
  private async toggleDocumentAutoCheck(file: TFile): Promise<void> {
    const pinned = getDocumentAutoCheck(this.app, file);
    const enabled = !(pinned ?? this.settings.shouldAutoCheck);

    await this.app.fileManager.processFrontMatter(
      file,
      (frontmatter: Record<string, unknown>) => {
        if (enabled === this.settings.shouldAutoCheck) {
          delete frontmatter["lt-autocheck"];
        } else {
          frontmatter["lt-autocheck"] = enabled;
        }
      }
    );

    new Notice(
      enabled
        ? "Automatic checking is on for this document"
        : "Automatic checking is off for this document",
      3000
    );
  }

  /**
   * Whether automatic checking is effectively active for `file`, taking
   * per-note frontmatter, lt-ignore, and excluded paths into account (#148).
   */
  public isAutoCheckEnabled(file: TFile | null): boolean {
    if (
      file &&
      (hasIgnoreTag(this.app, file) ||
        isPathExcluded(file.path, this.settings.excludedPaths))
    ) {
      return false;
    }
    return (
      getDocumentAutoCheck(this.app, file) ?? this.settings.shouldAutoCheck
    );
  }

  public refreshStatusBar(): void {
    if (!this.statusBarText || this.isloading) {
      return;
    }
    this.setStatusBarReady();
  }

  public setStatusBarReady() {
    this.isloading = false;
    if (!this.statusBarText) return;

    const activeFile =
      this.app.workspace.getActiveViewOfType(MarkdownView)?.file ?? null;
    const autoCheckEnabled = this.isAutoCheckEnabled(activeFile);

    this.statusBarText.empty();
    setTooltip(
      this.statusBarText,
      autoCheckEnabled
        ? "LanguageTool: automatic checking on"
        : "LanguageTool: automatic checking off",
      { placement: "top" }
    );
    this.statusBarText.createSpan(
      {
        cls: [
          "lt-status-bar-btn",
          autoCheckEnabled ? "lt-autocheck-on" : "lt-autocheck-off"
        ]
      },
      span => {
        span.createSpan({
          cls: "lt-status-bar-check-icon",
          text: "Aa"
        });
      }
    );
  }

  public setStatusBarWorking() {
    if (this.isloading || !this.statusBarText) return;

    this.isloading = true;
    this.statusBarText.empty();
    setTooltip(this.statusBarText, "LanguageTool: checking…", {
      placement: "top"
    });
    this.statusBarText.createSpan(
      { cls: ["lt-status-bar-btn", "lt-loading"] },
      span => {
        setIcon(span, "sync-small");
      }
    );
  }

  private readonly handleStatusBarClick = () => {
    const statusBarRect = this.statusBarText.parentElement?.getBoundingClientRect();
    const statusBarIconRect = this.statusBarText.getBoundingClientRect();

    new Menu()
      .addItem(item => {
        item.setTitle("Check current document");
        item.setIcon("checkbox-glyph");
        item.onClick(async () => {
          try {
            await this.checkActiveDocument();
          } catch (e) {
            console.error(e);
          }
        });
      })
      .addItem(item => {
        item.setTitle(
          this.settings.shouldAutoCheck
            ? "Disable automatic checking"
            : "Enable automatic checking"
        );
        item.setIcon("uppercase-lowercase-a");
        item.onClick(async () => {
          this.settings.shouldAutoCheck = !this.settings.shouldAutoCheck;
          await this.saveSettings();
        });
      })
      .addItem(item => {
        const file = this.app.workspace.getActiveViewOfType(MarkdownView)?.file;
        const enabled = file
          ? getDocumentAutoCheck(this.app, file) ??
            this.settings.shouldAutoCheck
          : this.settings.shouldAutoCheck;
        item.setTitle(
          enabled
            ? "Disable automatic checking for this document"
            : "Enable automatic checking for this document"
        );
        item.setIcon("file-text");
        item.setDisabled(!file);
        item.onClick(async () => {
          if (!file) return;
          await this.toggleDocumentAutoCheck(file);
        });
      })
      .addItem(item => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        const editorView =
          view && view.getMode() === "source"
            ? editorToCodeMirror(view.editor)
            : null;
        const count = editorView
          ? collectApplicableSuggestions(editorView, isPunctuationMatch).length
          : 0;
        item.setTitle("Apply punctuation suggestions");
        item.setIcon("check");
        item.setDisabled(count === 0);
        item.onClick(() => {
          if (!editorView) return;
          getFocusedCellEditor(editorView)?.contentDOM.blur();
          const applied = applyMatchingSuggestions(
            editorView,
            isPunctuationMatch
          );
          if (applied > 0) {
            new Notice(
              applied === 1
                ? "Applied 1 suggestion"
                : `Applied ${applied} suggestions`,
              3000
            );
          }
        });
      })
      .addItem(item => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        const editorView =
          view && view.getMode() === "source"
            ? editorToCodeMirror(view.editor)
            : null;
        const count = editorView
          ? collectApplicableSuggestions(editorView).length
          : 0;
        item.setTitle("Apply all suggestions");
        item.setIcon("check-check");
        item.setDisabled(count === 0);
        item.onClick(() => {
          if (!editorView) return;
          getFocusedCellEditor(editorView)?.contentDOM.blur();
          const applied = applyMatchingSuggestions(editorView);
          if (applied > 0) {
            new Notice(
              applied === 1
                ? "Applied 1 suggestion"
                : `Applied ${applied} suggestions`,
              3000
            );
          }
        });
      })
      .addItem(item => {
        item.setTitle("Clear suggestions");
        item.setIcon("reset");
        item.onClick(() => {
          const view = this.app.workspace.getActiveViewOfType(MarkdownView);
          if (!view) return;
          editorToCodeMirror(view.editor).dispatch({
            effects: [clearUnderlines.of(null)]
          });
        });
      })
      .showAtPosition({
        x: statusBarIconRect.right + 5,
        y: (statusBarRect?.top ?? 0) - 5
      });
  };

  public async runDetection(
    editor: EditorView,
    view: MarkdownView,
    from?: number,
    to?: number
  ) {
    // Auto-check always passes an explicit range, so a call without one was
    // triggered by the user and deserves feedback
    const manuallyTriggered = from === undefined && to === undefined;

    if (hasIgnoreTag(this.app, view.file)) {
      return;
    }

    // Notes under an excluded path are never sent to LanguageTool (#104)
    if (
      view.file &&
      isPathExcluded(view.file.path, this.settings.excludedPaths)
    ) {
      if (manuallyTriggered) {
        new Notice("This note is excluded by the Excluded paths setting", 3000);
      }
      return;
    }

    this.setStatusBarWorking();

    const state = editor.state;
    const selection = state.selection.main;
    const currentDoc = state.doc;

    let text = state.doc.toString();
    let offset = 0;
    let isRange = false;
    let rangeFrom = 0;
    let rangeTo = 0;

    if (from === undefined && selection && selection.from !== selection.to) {
      from = selection.from;
      to = selection.to;
    }

    if (from !== undefined && to !== undefined) {
      text = state.sliceDoc(from, to);
      offset = from;
      rangeFrom = from;
      rangeTo = to;
      isRange = true;
    }

    // LanguageTool counts offsets in NFC text; send NFC and translate the
    // matches back to positions in the possibly-decomposed document (#131)
    const nfcOffsetMap = buildNfcOffsetMap(text);
    if (nfcOffsetMap) {
      text = text.normalize("NFC");
    }
    const toDocOffset = (pos: number) =>
      nfcOffsetMap ? nfcOffsetMap[pos] ?? pos : pos;

    // Identical text checks differently in another language, so the note's
    // pinned language is part of the cache key. The global settings are not:
    // saving them clears the cache.
    const documentLanguage = getDocumentLanguage(this.app, view.file);
    const hash = hashString(`${documentLanguage ?? ""}\n${text}`);

    let res: LanguageToolApi;
    if (this.hashLru.has(hash)) {
      res = this.hashLru.get(hash)!;
    } else {
      try {
        res = await getDetectionResult(
          text,
          () => this.settings,
          this.getCredentials(),
          { language: documentLanguage }
        );
        this.hashLru.set(hash, res);
      } catch (e) {
        this.setStatusBarReady();
        return Promise.reject(e instanceof Error ? e : new Error(String(e)));
      }

      // Avoid updating the underlines if the document has changed.
      // As the CodeMirror state is immutable, we can directly compare
      // the text objects.
      if (currentDoc !== editor.state.doc) {
        this.setStatusBarReady();
        return;
      }
    }

    const effects: StateEffect<unknown>[] = [];

    if (isRange) {
      effects.push(
        clearUnderlinesInRange.of({
          from: rangeFrom,
          to: rangeTo
        })
      );
    } else {
      effects.push(clearUnderlines.of(null));
    }

    if (res.matches) {
      for (const match of res.matches) {
        const start = toDocOffset(match.offset) + offset;
        const end = toDocOffset(match.offset + match.length) + offset;

        effects.push(
          addUnderline.of({
            from: start,
            to: end,
            match
          })
        );
      }
    }

    if (effects.length) {
      editor.dispatch({
        effects
      });
    }

    if (manuallyTriggered && (res.matches?.length ?? 0) === 0) {
      new Notice("LanguageTool found no issues", 3000);
    }

    this.setStatusBarReady();
  }

  public async loadSettings() {
    this.settings = Object.assign(
      {},
      DEFAULT_SETTINGS,
      (await this.loadData()) as Partial<LanguageToolPluginSettings> | null
    );
  }

  public async saveSettings() {
    // Cached results depend on the settings (language, rules, picky mode), so
    // any settings change invalidates them
    this.hashLru.clear();
    await this.saveData(this.settings);
    this.refreshStatusBar();
  }

  /**
   * Whether Obsidian's native SecretStorage is available on this device.
   * Added in Obsidian 1.11.4, so it is undefined on older versions (and we
   * fall back to storing credentials in data.json).
   */
  public isSecretStorageAvailable(): boolean {
    if (requireApiVersion("1.11.4")) {
      return Boolean(this.app.secretStorage);
    }
    return false;
  }

  /**
   * Resolve credentials for an API request. The username always lives in
   * data.json (it is not a secret). In "secret" mode the API key value is read
   * from SecretStorage by the name we have stored; otherwise it comes from the
   * plaintext settings.
   */
  public getCredentials(): LanguageToolApiCredentials {
    const username = this.settings.username;
    if (
      requireApiVersion("1.11.4") &&
      this.settings.apiKeyStorage === "secret" &&
      this.isSecretStorageAvailable() &&
      this.settings.apikeySecretName
    ) {
      return {
        username,
        apikey:
          this.app.secretStorage.getSecret(this.settings.apikeySecretName) ??
          undefined
      };
    }
    return { username, apikey: this.settings.apikey };
  }

  /**
   * Migrate an existing user to SecretStorage. We seed the secret once from the
   * existing plaintext key (the only setSecret call we make; afterwards the
   * SecretComponent in the settings tab owns the secret), then drop the
   * plaintext copy from data.json.
   */
  public async enableSecretStorage(): Promise<void> {
    if (!this.isSecretStorageAvailable()) {
      return;
    }
    if (requireApiVersion("1.11.4") && this.settings.apikey) {
      const name = this.settings.apikeySecretName ?? DEFAULT_APIKEY_SECRET_NAME;
      this.app.secretStorage.setSecret(name, this.settings.apikey);
      this.settings.apikeySecretName = name;
    }
    this.settings.apikey = undefined;
    this.settings.apiKeyStorage = "secret";
    await this.saveSettings();
  }

  /**
   * Switch back to data.json: copy the secret's current value back into the
   * settings so it syncs across devices again. The secret itself is left in
   * SecretStorage (there is no delete API, and the named secret may be shared
   * with other plugins), so we simply stop referencing it.
   *
   * Refuses the switch (returning false) when a secret is referenced but not
   * set on this device: the secret name syncs via data.json, so clearing it
   * here would break the key on the device that actually holds the secret,
   * without recovering any key value on this one.
   */
  public async disableSecretStorage(): Promise<boolean> {
    if (
      requireApiVersion("1.11.4") &&
      this.settings.apikeySecretName &&
      this.isSecretStorageAvailable()
    ) {
      const value = this.app.secretStorage.getSecret(
        this.settings.apikeySecretName
      );
      if (value === null) {
        new Notice(
          `The secret "${this.settings.apikeySecretName}" is not set on this device, so there is no API key to copy back into the synced settings. Set the secret here first, or disable secure storage on the device that holds the key.`,
          10000
        );
        return false;
      }
      this.settings.apikey = value;
    }
    this.settings.apikeySecretName = undefined;
    this.settings.apiKeyStorage = "local";
    await this.saveSettings();
    return true;
  }

  /**
   * A plaintext API key can coexist with "secret" mode when it was entered on
   * a device without SecretStorage support and the settings then synced here.
   * The plaintext copy is the user's most recent input, so it wins: move it
   * into the secret and drop it from data.json, so no key lingers unencrypted
   * (and invisible, since the settings UI only shows the secret picker in
   * this mode).
   */
  private async migrateStrayPlaintextKey(): Promise<void> {
    if (
      this.settings.apiKeyStorage === "secret" &&
      this.isSecretStorageAvailable() &&
      this.settings.apikey
    ) {
      await this.enableSecretStorage();
    }
  }

  /**
   * Decide the default credential storage backend on first run / for legacy
   * installs that predate this setting. Existing users with a key already in
   * data.json keep using it (so cross-device sync is not silently broken),
   * while fresh installs default to SecretStorage when it is available.
   */
  private async resolveApiKeyStorageMode(): Promise<void> {
    if (this.settings.apiKeyStorage) return;

    const hasExistingCredentials =
      (this.settings.apikey?.length ?? 0) > 0 ||
      (this.settings.username?.length ?? 0) > 0;

    if (hasExistingCredentials) {
      this.settings.apiKeyStorage = "local";
    } else if (this.isSecretStorageAvailable()) {
      this.settings.apiKeyStorage = "secret";
    } else {
      this.settings.apiKeyStorage = "local";
    }

    try {
      await this.saveSettings();
    } catch (e) {
      console.error(e);
    }
  }
}

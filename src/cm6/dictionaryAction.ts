import { Notice } from "obsidian";
import { EditorView } from "@codemirror/view";
import LanguageToolPlugin from "src";
import {
  addRemoteWord,
  deleteRemoteWord,
  listRemoteWords,
  LanguageToolApiCredentials
} from "../api";
import {
  addToSpellcheckDictionary,
  getSpellcheckDictionary,
  removeFromSpellcheckDictionary
} from "../helpers";
import {
  UnderlineEffect,
  addUnderline,
  clearUnderlinesInRange
} from "./underlineStateField";

function hasCredentials(credentials: LanguageToolApiCredentials): boolean {
  return Boolean(credentials.username && credentials.apikey);
}

function errorReason(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// With dictionary sync on, mirror a local add to the LanguageTool account.
// Resolves to whether the account gained the word, so undo only deletes
// words this add put there. Never rejects: the local dictionary stays the
// source of truth and a failed sync only ends in a notice.
function addRemoteWordIfSyncing(
  plugin: LanguageToolPlugin,
  word: string
): Promise<boolean> {
  const credentials = plugin.getCredentials();
  // The account dictionary only takes single words
  if (
    !plugin.settings.syncDictionary ||
    !hasCredentials(credentials) ||
    /\s/.test(word)
  ) {
    return Promise.resolve(false);
  }
  return addRemoteWord(word, plugin.settings, credentials).catch(
    (e: unknown) => {
      new Notice(
        `Could not add "${word}" to your LanguageTool dictionary (${errorReason(
          e
        )}). Check the plugin settings for logs`,
        5000
      );
      return false;
    }
  );
}

function deleteRemoteWordWithNotice(
  plugin: LanguageToolPlugin,
  word: string
): void {
  deleteRemoteWord(word, plugin.settings, plugin.getCredentials()).catch(
    (e: unknown) => {
      new Notice(
        `Could not remove "${word}" from your LanguageTool dictionary (${errorReason(
          e
        )}). Check the plugin settings for logs`,
        5000
      );
    }
  );
}

/**
 * Add the underlined word to Obsidian's personal dictionary and drop its
 * underline. The popover button sits right next to the suggestions and the
 * command can be bound to a hotkey, so both entry points are easy to hit by
 * accident; the confirmation therefore carries an undo (#138).
 */
export function addWordToDictionaryWithUndo(
  plugin: LanguageToolPlugin,
  view: EditorView,
  underline: UnderlineEffect
): void {
  const { from, to } = underline;
  const word = view.state.sliceDoc(from, to);

  addToSpellcheckDictionary(plugin.app.vault, word);
  const remoteAdd = addRemoteWordIfSyncing(plugin, word);

  view.dispatch({
    effects: [clearUnderlinesInRange.of({ from, to })]
  });

  const notice = new Notice(
    createFragment(fragment => {
      fragment.appendText(`Added "${word}" to the personal dictionary `);
      fragment.createEl(
        "button",
        { text: "Undo", cls: "lt-dict-undo-btn" },
        undoButton => {
          undoButton.onclick = () => {
            removeFromSpellcheckDictionary(plugin.app.vault, word);
            void remoteAdd.then(added => {
              if (added) {
                deleteRemoteWordWithNotice(plugin, word);
              }
            });
            // Restore the underline, unless edits made in the
            // meantime invalidated its position
            if (view.state.sliceDoc(from, to) === word) {
              view.dispatch({ effects: [addUnderline.of(underline)] });
            }
            notice.hide();
          };
        }
      );
    }),
    10000
  );
}

/**
 * Merge the words of the LanguageTool account dictionary into Obsidian's
 * personal dictionary. Words that only exist locally stay local: uploading
 * them would bring back words deliberately deleted from the account.
 */
export async function importRemoteDictionary(
  plugin: LanguageToolPlugin
): Promise<void> {
  const credentials = plugin.getCredentials();
  if (!hasCredentials(credentials)) {
    new Notice(
      "Enter your LanguageTool API username and key in the plugin settings to import your dictionary",
      5000
    );
    return;
  }

  let remoteWords: string[];
  try {
    remoteWords = await listRemoteWords(plugin.settings, credentials);
  } catch (e) {
    new Notice(
      `Could not fetch your LanguageTool dictionary (${errorReason(
        e
      )}). Check the plugin settings for logs`,
      5000
    );
    return;
  }

  const localWords = new Set(getSpellcheckDictionary(plugin.app.vault));
  const missingWords = remoteWords.filter(word => !localWords.has(word));
  if (missingWords.length) {
    addToSpellcheckDictionary(plugin.app.vault, ...missingWords);
  }

  new Notice(
    `Added ${missingWords.length} ${
      missingWords.length === 1 ? "word" : "words"
    } from your LanguageTool dictionary to the personal dictionary`,
    5000
  );
}

# LanguageTool Integration

Check grammar and spelling with [LanguageTool](https://languagetool.org/) without leaving [Obsidian](https://obsidian.md). Run a check on the whole document or just the selected text, or let the plugin check automatically as you type. Mistakes are underlined in the editor; click one to review suggestions, apply a correction, or add the word to your personal dictionary.

The plugin works with the free public LanguageTool API, with [LanguageTool Premium](#premium-accounts), and with [self-hosted servers](#privacy-and-self-hosting), so your notes never have to leave your own infrastructure.

![demo-02022022](https://user-images.githubusercontent.com/98941594/152318322-83abb30d-fee0-44cf-9700-262f4c0de4c4.png)

> **A note on AI usage:** I use Claude during development. It lets me build features and fixes faster than my free time would otherwise allow. Every change is still reviewed by me before it is released. If you are not comfortable with AI-assisted code, that's a fair position, and you should simply not use this plugin.

## Installation

1. In Obsidian, open Settings, then Community plugins, and turn off "Restricted mode" (read the safety warning).
2. Click Browse, search for "LanguageTool Integration", and click Install.
3. Click Enable.

<details>
<summary>Manual installation</summary>

Copy `main.js`, `styles.css`, and `manifest.json` from the [latest release](https://github.com/Clemens-E/obsidian-languagetool-plugin/releases/latest) into `VaultFolder/.obsidian/plugins/obsidian-languagetool-plugin/`. Release assets are signed with [GitHub artifact attestations](https://docs.github.com/en/actions/security-for-github-actions/using-artifact-attestations/using-artifact-attestations-to-establish-provenance-for-builds); you can verify them with `gh attestation verify main.js -R Clemens-E/obsidian-languagetool-plugin`.

</details>

## Usage

### Checking text

Run **Check Text** from the command palette, bind it to a hotkey under Settings, Hotkeys (filter for "LanguageTool" to find all of the plugin's commands), or use the optional [ribbon icon](#the-ribbon-icon). With no selection, the whole document is checked; with a selection, only the selected text is checked.

Potential issues are underlined. Click an underline to open a popover with the message, up to three suggested replacements, and an ignore button. For spelling errors the ignore button is **Add to personal dictionary**, which stores the word in Obsidian's own spellcheck dictionary, so both the plugin and Obsidian's built-in spellcheck accept it from then on.

Press `Escape` to close the popover without changing anything; the underline stays, so you can come back to it by clicking the word again.

Underlines disappear on their own when you edit the text they cover. Text inside code blocks, math, frontmatter, and similar regions is never underlined. In aliased links (`[[note|alias]]`) only the alias is checked, since that is the text you see; the link target is treated as markup. Embeds (`![[...]]`) are skipped entirely.

### Automatic checking

Enable **Autocheck Text** in the settings (or run **Toggle Automatic Checking**) to check as you type. The plugin waits until you stop typing for the configured **AutoCheck Delay** and then checks only the lines you changed.

Single notes can deviate from that global setting with the `lt-autocheck` frontmatter key, which works in both directions and is remembered every time the note is opened, because it lives in the note itself:

```yaml
---
lt-autocheck: false
---
```

`false` keeps a note off automatic checking even when the setting is on, `true` checks a note automatically even when the setting is off. Manual checks are unaffected in both cases. Run **Toggle automatic checking for current document** (or use the status bar menu) to set the key without editing the frontmatter by hand; toggling back to the global behavior removes the key again.

### The ribbon icon

Turn on **Ribbon Icon** in the settings to get a spell-check icon in the ribbon (the left sidebar on desktop, the drawer on mobile) that checks the current note. It is off by default. On mobile it is the only tap target for a manual check besides the command palette, since the status bar does not exist there.

### The status bar button

The `Aa` button in the status bar reflects whether automatic checking is active for the current note (underlined when on, dimmed and struck through when off) and shows a sync icon while a check is running. Clicking it opens a small menu: check the current document, enable or disable automatic checking globally or for the current document only, apply punctuation or all suggestions, or clear all suggestions.

### Commands

| Command | What it does |
| --- | --- |
| Check Text | Checks the document, or only the selection if there is one |
| Clear Suggestions | Removes all underlines without changing the text |
| Toggle Automatic Checking | Turns autocheck on or off |
| Toggle automatic checking for current document | Pins autocheck on or off for the current note through its `lt-autocheck` frontmatter key |
| Jump to next Suggestion | Selects the next underline after the cursor and scrolls to it |
| Jump to previous Suggestion | Selects the previous underline before the cursor |
| Accept suggestion #1 / #2 / #3 | With the cursor inside an underline, applies the first, second, or third suggested replacement directly, without opening the popover |
| Apply punctuation suggestions | Applies the top replacement for every punctuation and typography suggestion in the document (or within the current selection) in a single undoable change |
| Apply all suggestions | Applies the top replacement for every suggestion in the document (or within the current selection) in a single undoable change |
| Ignore suggestion at cursor | With the cursor inside an underline, ignores that match for the rest of the session, like the popover's ignore button |
| Add word at cursor to personal dictionary | With the cursor inside a spelling underline, adds the word to your personal dictionary (the same one Obsidian's own spellchecker uses). A notice offers an undo |
| Show synonyms for word at cursor (German / English) | Looks up the selection, or the word at the cursor, and replaces it with the synonym you pick. See [Synonyms](#synonyms) |
| Import personal dictionary from LanguageTool | Adds the words of your LanguageTool Premium account dictionary to your personal dictionary, see [Syncing the personal dictionary](#syncing-the-personal-dictionary) |

### Synonyms

The **Show synonyms for word at cursor (German)** and **(English)** commands list synonyms for the selected text or the word at the cursor. Pick one to replace the word; a single undo brings the original back. Bind each to a hotkey to reach it quickly.

- German synonyms come from [OpenThesaurus](https://www.openthesaurus.de). The lookup sends only the word to openthesaurus.de.
- English synonyms come from LanguageTool's paraphrasing service, the one behind the synonyms in its own editor. It ranks synonyms by context, so the lookup sends the word together with its line to languagetool.org. This service is not part of LanguageTool's documented API and may change without notice.

Lookups only happen when you run a command, never in the background, and are independent of the LanguageTool server you configured.

### Pinning a note's language

LanguageTool detects the language of the whole text, so a note that mixes languages (say, an English template filled with German prose) can end up checked in the wrong one. Pin the language for a single note with the `lt-language` frontmatter key, using a LanguageTool code such as `de-DE`, `en-US`, or just `de`:

```yaml
---
lt-language: de-DE
---
```

The keys `language` and `lang` are accepted as well, so notes that already carry them for other plugins (for example obsidian-dictionary) need no extra key. A pinned language wins over the **Static Language** setting; `lt-language: auto` re-enables detection for one note while a static language is set globally. Language varieties from the settings only apply to notes that are auto-detected, because LanguageTool does not combine them with a fixed language.

### Ignoring files

Add the tag `lt-ignore` to a file's frontmatter to exclude it from all checks, including manual ones:

```yaml
---
tags:
  - lt-ignore
---
```

To exclude whole parts of the vault without tagging each note, list regular expressions under **Excluded paths** in the settings, one per line. A note whose vault path (for example `Journal/Daily/2026-11-02.md`) matches any of them is never sent to LanguageTool, neither by automatic nor by manual checks. For example, `^Journal/` skips everything in the `Journal` folder and `\.excalidraw\.md$` skips Excalidraw drawings. Lines that are not a valid regular expression are skipped and named below the setting.

## Settings

### General

- **Endpoint**: which LanguageTool server to use.
  - **(Standard) api.languagetool.org**: the free public API. Rate-limited to 20 requests per minute per IP, texts up to 20,000 characters.
  - **(Premium) api.languagetoolplus.com**: the paid API. Requires the username and API key described under [Premium Accounts](#premium-accounts).
  - **Custom URL**: your own server, see [Privacy and self-hosting](#privacy-and-self-hosting). Enter only the base URL (for example `http://localhost:8010`); the plugin adds the API path itself.
- **API Username**: the email address of your LanguageTool Premium account. Only needed for the premium endpoint.
- **API Key**: your LanguageTool Premium API key. Only needed for the premium endpoint.
- **Store API key securely (this device only)**: keeps the API key in Obsidian's encrypted SecretStorage instead of in plaintext in the plugin settings. Requires Obsidian 1.11.4 or newer. See [API key storage](#api-key-storage-synced-plaintext-vs-secure-storage) for the trade-offs.
- **Sync personal dictionary with LanguageTool**: also adds words to the dictionary of your LanguageTool Premium account. Off by default. See [Syncing the personal dictionary](#syncing-the-personal-dictionary).
- **Autocheck Text**: check automatically as you type.
- **AutoCheck Delay (ms)**: how long to wait after the last keystroke before checking. The minimum depends on the endpoint, because each endpoint allows a different number of requests per minute: 3000 ms on standard, 750 ms on premium, 50 ms on custom.
- **Excluded paths**: regular expressions, one per line, matched against each note's vault path. Matching notes are never sent to LanguageTool. Empty by default. See [Ignoring files](#ignoring-files).
- **Ribbon Icon**: shows an icon in the ribbon that checks the current document. Off by default. You can also hide the icon later by right-clicking the ribbon, the same way as for any other plugin.
- **Glass Background**: renders the suggestion popover with a translucent background instead of the theme's secondary background color.
- **Static Language**: forces one language for all checks. The default, **Auto Detect**, is usually the better choice: LanguageTool detects the language per paragraph, so you can mix languages within one document. Setting a static language clears any configured language varieties.
- **Mother Tongue**: your native language. LanguageTool uses it to detect false friends, words that look right to you but mean something else in the language you are writing.
- **Failed request logs**: copies the details of recent failed LanguageTool requests to the clipboard. Useful when reporting a bug.

### Language Varieties

When auto-detect recognizes a language that has regional variants, it cannot know which one you write. These dropdowns pin the variant used for English, German, Portuguese, and Catalan (for example "English (US)" vs "English (British)", which differ in spelling rules). Picking a variety switches Static Language back to Auto Detect, since the two settings would otherwise conflict.

### Rule Categories

- **Picky Mode**: enables LanguageTool's stricter rule set: more style and tonality suggestions, detection of long or complex sentences, colloquialisms, redundancies, and synonyms for overused words.
- **Other rule categories**: comma-separated list of additional [category IDs](https://community.languagetool.org/rule/list) to enable, for example `PUNCTUATION,CASING`.
- **Enable Specific Rules**: comma-separated list of individual [rule IDs](https://community.languagetool.org/rule/list) to enable.
- **Disable Specific Rules**: comma-separated list of rule IDs to turn off. Handy when one rule keeps flagging something intentional in your notes.

## Privacy and self-hosting

Checking text means sending it to the configured LanguageTool server. With the standard or premium endpoint, that is LanguageTool's cloud; their [privacy policy](https://languagetool.org/legal/privacy) applies. The plugin only ever sends the text being checked (the whole document, the selection, or the changed lines during autocheck), never your whole vault. The one exception to the configured server is the [synonym lookup](#synonyms), which sends the looked-up word to openthesaurus.de (German) or the word and its line to languagetool.org (English) when you run that command.

If you do not want your notes to leave your machine, run your own LanguageTool server and point the plugin at it with the **Custom URL** endpoint. The easiest way is the [Docker image](https://hub.docker.com/r/erikvl87/languagetool):

```bash
docker run -d --name languagetool -p 8010:8010 erikvl87/languagetool
```

Then set the endpoint to Custom URL and enter `http://localhost:8010`.

## Premium Accounts

The plugin supports LanguageTool Premium:

1. Generate an API key at https://languagetool.org/editor/settings/access-tokens (a Premium account is required).
2. In the plugin settings, switch the endpoint to **(Premium) api.languagetoolplus.com**.
3. Enter your account email as the API Username and the generated key as the API Key.

⚠️ Please report bugs and issues with this plugin to this GitHub repository, and ***not*** to the LanguageTool support: this is an unofficial community plugin.

### Syncing the personal dictionary

Words in your LanguageTool account dictionary (added on languagetool.org or in another LanguageTool client) are already respected by Premium checks. To send words the other way, turn on **Sync personal dictionary with LanguageTool**: every word you add with **Add to personal dictionary** or the matching command is then also added to your account dictionary, and the notice's undo removes it there again. A word your account already had stays there on undo. If the account cannot be reached, the word is still added locally and a notice tells you the sync failed; the details end up in the failed request logs.

Run **Import personal dictionary from LanguageTool** to copy the words already in your account into the personal dictionary. The import only adds words: words that exist only in Obsidian stay local, so a word you deleted from your account does not come back. LanguageTool keeps one account dictionary for all languages and only accepts single words, so phrases are never synced.

### API key storage: synced plaintext vs. secure storage

On Obsidian 1.11.4 and newer, the plugin can keep your API key in Obsidian's encrypted [SecretStorage](https://docs.obsidian.md/plugins/guides/secret-storage) instead of in plaintext in the plugin's `data.json`. Fresh installs use SecretStorage automatically when available; existing setups keep their plaintext key until you enable **"Store API key securely (this device only)"** in the plugin settings, which moves the key into a secret and removes it from `data.json`. Your username/email is not a secret and always stays in the synced settings.

**Upsides of secure storage**

- The key is stored encrypted by Obsidian instead of as plaintext in `.obsidian/plugins/obsidian-languagetool-plugin/data.json`, so vault backups, Git-synced vaults, and sync services never see it.
- The synced settings only contain the *name* of the secret, never the key itself.
- Secrets can be shared across plugins: several plugins can reference the same secret, so a rotated key only needs to be updated in one place.

**Downsides / trade-offs**

- Secrets are device-local and do not sync. You have to enter the API key once on every device you use.
- It requires Obsidian 1.11.4 or newer. On older devices the plugin falls back to a plaintext key field; a key entered there is automatically moved into the secret the next time the vault is opened on a device that supports SecretStorage.
- Turning secure storage off copies the key back into `data.json` (plaintext, synced). This is only possible on a device where the secret is actually set. On other devices the plugin refuses the switch, so the key reference is not lost for the device that holds it.
- Obsidian has no API to delete secrets, so switching back to plaintext leaves the no-longer-referenced secret in SecretStorage; you can manage secrets in Obsidian's own settings.

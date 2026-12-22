# Coursepath Bridge (Chrome / Brave extension)

A no-build Manifest V3 extension that connects ChatGPT (chatgpt.com) and Claude (claude.ai) web chats to the local Coursepath app at `http://127.0.0.1:8765`.

It can:

- list and search your Coursepath topics (course sections, Coursepath chats, and concepts);
- start a **fresh thread** for a topic in your preferred provider: it opens a new chat, attaches the lesson PDF, fills in the editable Coursepath prompt, and **never presses Send** (attaching the PDF can still upload it to the provider right away; see [What it reads and stores](#what-it-reads-and-stores));
- link the new chat to the topic once you send the prepared prompt and the provider gives the chat a URL;
- **continue** any saved chat for a topic (each topic can have any number of numbered threads with created, last-opened, and purpose details);
- **save the current chat** (for example one you started on your phone) to any topic;
- pick up launches you start from the Coursepath app.

Linking chats never marks material Skimmed or Done. Coursepath only records progress through its own reviewed workflow.

## Install (unpacked)

1. Open `chrome://extensions` (or `brave://extensions`).
2. Turn on **Developer mode**.
3. Click **Load unpacked** and choose this `extension/` folder.
4. The options page opens. Follow the pairing steps there.

There is no build step and no dependencies.

## Pair with Coursepath

1. Open the Coursepath app (it serves on `http://127.0.0.1:8765`).
2. Choose **Browser extension** in the sidebar and select **Create pairing code**. The code works once and expires after 5 minutes.
3. Enter the code on the extension's options page. The app shows **Paired** within a couple of seconds.

The server stores only a hash of the token, bound to this extension's origin. The extension keeps the token in its own IndexedDB (the `chrome-extension://` origin), read only by the service worker: content scripts on chatgpt.com and claude.ai cannot reach it, unlike `chrome.storage.local`. It persists across browser restarts and is removed with the extension. Versions that kept the token in `chrome.storage.local` have it moved on first start and the old copy erased (if the move fails, the old copy is still erased and you pair again).

`manifest.json` carries a fixed public `key`, so the extension id is always `nkbobopmdlmfjkfjfnjmijppolcagglp` (origin `chrome-extension://nkbobopmdlmfjkfjfnjmijppolcagglp`), whichever folder it is loaded from and after removing and re-adding it. A pairing stays bound to that origin. Removing the extension deletes its storage, so pair again after re-adding it.

To revoke, use **Revoke pairing** in Accounts. It turns the extension off immediately and keeps saved chat links. **Forget pairing in this browser** on the options page only removes the token from this browser profile.

Troubleshooting: if the Accounts screen cannot create a code (for example, you are running `python3 tracker.py serve` without the app window), the same route works from Terminal on this Mac:

```bash
curl -s -X POST -H 'Content-Type: application/json' -d '{}' \
  http://127.0.0.1:8765/api/bridge/pairing/code
```

## Using it

Open a ChatGPT or Claude conversation and click **Coursepath Bridge** in the browser toolbar. The suggested shortcut is **⌥⇧L** on macOS. If it's already taken, change it in the browser's extension shortcuts.

Check the chat title and choose **Link** beside the lesson. You can search for a course and section number together, such as `CS109 1.2`. Suggestions use the launch or tab title locally. Linking always requires a click unless the extension witnessed the original lesson send. Existing links are shown first, with **Archive** and **Restore**. Saving a link by hand leaves progress untouched.

For an update, reload the existing unpacked extension at `chrome://extensions`. Removing it clears the pairing. Refresh any already-open provider tabs before launching a new lesson.

### Launches from the Coursepath app

When you choose **Start fresh in ChatGPT** or **Start fresh in Claude** in the app, Coursepath creates a launch and opens the provider's new-chat page in your default browser. The extension prepares **that tab**. It does not open a second one:

- When a newly created tab reaches `https://chatgpt.com/` or `https://claude.ai/new`, the extension checks Coursepath for pending launches right away, without waiting for the next poll.
- A tab is reused only if it was created in the last 90 seconds, no more than a few seconds before the launch, is on the launch's provider, is still on the blank new-chat page (or that provider's sign-in page), and is not already bound to another launch. A tab that has shown a saved conversation (`/c/<id>`, `/chat/<id>`), a temporary/incognito chat, a tab on the other provider, and any tab the extension opened itself are never reused.
- Each launch is reserved in `chrome.storage.session` before it is claimed, together with the tab it will use, so repeated tab events, polls, panel clicks, and a restarted service worker claim and prepare it only once. Recently created tabs are remembered there too, so the handoff still works if Chrome suspends the service worker between the tab opening and the check.
- Recovery: the 30-second poll still runs (and the panel checks immediately while it is open). If an app launch's tab never appears in this browser, for example because your default browser is a different one, the extension opens its own tab once the launch is 10 seconds old.
- Only launches requested in the last 3 minutes start automatically. Turn that off in the options page to start them by hand. **Start** on a pending launch still reuses its app-opened tab if one is waiting.

Launches you start from the side panel always open their own new tab.

Brave reports the URL of a tab opened from another app (`open` on macOS) to `tabs.onCreated`/`tabs.onUpdated` through host permissions alone, without the `tabs` permission. Chrome-family variants that do not expose it still fall back to opening a second prepared tab after the polling grace period.

### Launch flow

1. Reserve, then claim the launch from Coursepath (one claim per launch; the claim token lives in memory-only `chrome.storage.session`).
2. Download the prompt and lesson PDF from Coursepath.
3. Use the app-opened tab reserved for the launch if it is still a blank new chat for that provider; otherwise open the provider's new-chat page (`https://chatgpt.com/` or `https://claude.ai/new`; any other `open_url` is refused).
4. Attach the PDF: set it on the provider's file input with `File` + `DataTransfer`; if no file input exists, a synthetic paste, then a synthetic drop. The provider may start uploading the PDF to its servers as soon as it receives it, before you press Send. Once one method has handed the file over, no other method is tried: if no attachment chip naming the file appears, the step is marked **unconfirmed** and nothing re-sends the file until you check the message box and confirm **Retry attachment** (Retry launch in the same chat leaves it alone too). A lost answer from the tab after the hand-over also counts as unconfirmed.
5. Insert the prompt with provider-specific strategies (`execCommand('insertText')`, synthetic paste, or rebuilding paragraphs) and verify the text is in the message box exactly once.
6. Stop. You review and press Send yourself.
7. Link the chat only after you send the prepared prompt from that tab: a real Enter or Send-button press while the prompt is in the message box, the box clearing, and a new `/c/<id>` or `/chat/<id>` URL within about 30 seconds, with no other navigation in between. Opening an older chat from the sidebar, or a URL change without such a send, is never linked automatically; the card offers **Save this chat?** instead. Duplicate URL events and confirmations report the canonical URL once. If the 15-minute launch has expired by then, it is saved as a manual link instead.

Retries are idempotent: an attachment chip with the same file name is not added again, and a prompt already in the message box is not inserted again. If the message box holds unrelated text, the extension leaves it alone and asks you to clear it or use **Copy prompt**. **Retry launch** opens a fresh new chat (with new send tracking) whenever the old tab was closed, shows a saved chat, or already sent this launch's prompt; a launch whose data never loaded fetches it again. Repeated clicks on the same action join the running one, and a double click on **Start fresh** or **Save current chat** creates one launch or link, not two.

### Fallback controls

Each launch card shows: **Copy prompt**, **Insert text only**, **Retry attachment**, **Download PDF**, **Reveal PDF in Finder**, **Save current chat**, **Retry launch**, **Go to tab**, and **Cancel/Remove**. A linked launch also offers **Unlink (wrong chat)**.

## What it reads and stores

- Network: the extension itself talks only to `http://127.0.0.1:8765/api/bridge/*`. No analytics, no remote code, no `storage.sync`.
- **Uploads to the provider:** attaching the lesson PDF hands it to ChatGPT or Claude in your signed-in tab. The provider can upload it to its servers immediately, before you press Send and even if you never send or later remove the chip; its own data policies then apply. The prompt you send is likewise sent to the provider by you. Removing the chip in the provider's page does not undo an upload that already happened. There is no setting to skip the PDF, so do not start a launch for a topic whose PDF you do not want shared with the provider.
- Provider pages: only `location.href`, `document.title`, the message box, file inputs, and attachment indicators. It never reads conversation messages.
- Permissions: `storage`, `sidePanel`, `alarms` (30-second polling for app launches), `scripting` (re-injecting the content script into provider tabs that were open before the extension loaded), and host access to `127.0.0.1:8765`, `chatgpt.com`, and `claude.ai`. No `tabs` permission: host access is enough to see the URL and title of provider tabs.

## Layout

| Path | Purpose |
| --- | --- |
| `manifest.json` | MV3 manifest |
| `background.js` | Service worker: the only network client; launch orchestration, app-opened-tab handoff, URL capture, message routing |
| `lib/urls.js` | Exact provider host/path validation (mirrors `canonical_conversation_url` in `tracker.py`) |
| `lib/protocol.js` | Route allowlist, payload validation, error messages, message-sender checks |
| `lib/api.js` | Authenticated localhost API client |
| `lib/bytes.js` | Base64 and chunked PDF transfer to the content script |
| `lib/topics.js` | Topic search, thread numbering, date formatting |
| `content/dom.js` | Composer, attachment, and file-input helpers |
| `content/chatgpt.js`, `content/claude.js` | All provider-specific selectors and strategy order |
| `content/agent.js` | Content-script runtime on provider pages |
| `ui/` | Side panel, popup fallback, options/pairing page, shared CSS |
| `tests/` | Dependency-free Node tests |
| `SMOKE_CHECKLIST.md` | Manual checks on the real sites |

## Tests

```bash
cd extension
node --test
```

The suite covers URL and protocol validation, base64/chunk transfer, pure DOM helpers, topic helpers, the API client with a fake `fetch`, static manifest/security checks, the service worker's app-opened-tab handoff (`tests/background.test.js` runs `background.js` against a fake Chrome and bridge), and an integration test that starts the real `tracker.py` bridge on a random port (skipped if `python3` is missing).

## When a provider changes its page

Edit only `content/chatgpt.js` or `content/claude.js`: update the selector lists (most specific first) or the strategy order, reload the extension, and rerun the relevant items in `SMOKE_CHECKLIST.md`.

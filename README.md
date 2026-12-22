# Coursepath

Coursepath is a local macOS learning tracker that turns course PDFs into resumable AI study paths. It can also map a research paper to the exact prerequisite sections in your imported courses and arrange them as a dependency flowchart.

Study in ChatGPT or Claude and keep the course map, progress, and conversation links on your Mac. Coursepath indexes readers by PDF page, prepares editable prompts and lesson excerpts, and saves daily snapshots of your learning records. The optional Coursepath Bridge extension can attach the excerpt, fill in your prompt, and link the conversation after you send it.

The app switches to dark mode in the evening. Use the sun or moon button to save a manual preference.

## Requirements

- macOS 13 or later on Apple silicon
- Xcode Command Line Tools, including Swift (`xcode-select --install`)
- Python 3
- [Poppler](https://poppler.freedesktop.org/) for `pdfinfo` and `pdftotext` (`brew install poppler`)
- PDFtk (`brew install pdftk-java`) or Ghostscript (`brew install ghostscript`) for lesson excerpts

For lessons, sign in to ChatGPT or Claude in your browser. Coursepath needs no API key. Paper analysis uses a separate Codex chat with access to the local project and materials. The [Codex CLI](https://developers.openai.com/codex/cli/) and [Claude Code](https://docs.anthropic.com/en/docs/claude-code) logins are relevant to the [legacy contained-chat version](#restoring-the-contained-chat-only-version).

## Build and open the app

Clone the repository and run:

```bash
./macos/build_app.sh
open outputs/Coursepath.app
```

The build is ad-hoc signed for local use. Coursepath opens as a normal macOS application, appears in the Dock, and starts its loopback-only local service automatically.

If macOS blocks the first launch of a locally built app, control-click `Coursepath.app`, choose **Open**, and confirm once.

For development, the dashboard can also run without the native wrapper:

```bash
python3 tracker.py serve --open
```

## Workflow

1. Drop a PDF onto Coursepath and choose **Import course** or **Add paper**. You can also use the toolbar. Coursepath builds a course map from the reader's table of contents when available.
2. Open a course and choose **Study** beside a section. **Resume** picks up the most recently updated section in progress. If it has a saved conversation, **Resume chat** opens it directly. **Study next** suggests unread material, and **Review** revisits skimmed material. For a group of sections, enter a target page count and choose **Prepare study chat**.
3. Choose **Teaching style** and **Learning depth**. Expand **Customize teaching** for individual options or one-time instructions. Coursepath remembers style, depth, and checkboxes on this device for each course. **Preview or edit the full prompt** lets you change what goes into a fresh chat.
4. With the extension paired, choose **Start fresh in ChatGPT** or **Start fresh in Claude**. Otherwise use **Show in Finder** (or **Open PDF** in the web dashboard), choose **Copy & open** for your provider, attach the excerpt and paste the prompt. Review the chat and press **Send** yourself.
5. Update **Progress** in the lesson dialog or use the course map's status menu. Use **Skimmed** after reading or studying and **Done** once you've demonstrated understanding. The course map offers **Undo** for seven seconds after a status change.

For a paper, copy its analysis handoff into a fresh Codex chat in the project. Once the plan is saved, switch between **Graph** and **List** to follow prerequisites in order. Choose a section to study it in the context of the paper, or start a standalone lesson under **Not covered by your courses**.

### Find and resume work

- **Overview** shows recent chats and sections in progress under **Continue studying**. Use the pin beside a course to keep it at the top of Overview and the sidebar. Pins are saved locally.
- **Search** (⌘K) finds courses, sections, papers and active saved chats. Use the arrow keys and Return to open a result. **Back** (⌘[) and **Forward** (⌘]) restore earlier views and scroll positions.
- Press ⌘F in a course to search section titles, chapters or PDF pages (try `page 42`). Combine the search with a status filter. Click a page range to open the reader at that section in a compatible PDF viewer. **Open chat** goes directly to the latest active conversation for that section.
- **Saved chats** in the sidebar lists linked ChatGPT and Claude conversations. Press ⌘F to search by title, topic or study note, or filter by provider. Choose **Link chat** to attach a conversation URL to a course section. **Edit** changes the saved address, title or note. **Archive** hides a link from the active list. Select **Archived** to find it and choose **Restore**.

## Real ChatGPT and Claude chats (browser extension)

Your provider keeps the conversation in your account, so you can continue on your phone. Coursepath stores links and study notes locally. Search covers those records and the course map, without reading the provider's message history.

### Architecture

```text
Coursepath app (WKWebView or browser tab)
  │  same-origin requests: pairing, launches, saved-chat links, section status
  ▼
tracker.py on 127.0.0.1:8765  ── /api/bridge/* ──  Coursepath Bridge extension (Chrome/Brave, MV3)
                                                       │ opens tabs, attaches the PDF, fills the prompt
                                                       ▼
                                             chatgpt.com / claude.ai (you press Send)
```

- The app creates a **launch** (`POST /api/bridge/launches`) with the topic, provider, teaching style, editable prompt (up to 30,000 characters), optional purpose, and title. A course-section launch may also carry an optional `study_context` (`paper_title`, `priority`, `reason`, `concepts`) so a lesson started from a paper's prerequisite map keeps why it was assigned and how deeply to teach it. The app sends it automatically when you start a fresh chat from a paper flowchart node; ordinary course-map launches send none. Unknown fields, wrong types, oversized values, control characters, and local file paths are rejected. Launches live in memory only and expire after 15 minutes; at most 20 can be live, and that limit is checked before any lesson PDF is made.
- Right after creating the launch, the app opens the provider's new-chat page (`https://chatgpt.com/` or `https://claude.ai/new`) in your default browser. When that tab appears, the extension checks Coursepath for pending launches immediately instead of waiting for its poll, and prepares **that same tab** rather than opening a second one. A tab is reused only if it is fresh, on the launch's provider, still a blank new chat, and not bound to another launch. If the app-opened tab never reaches the extension (for example, your default browser is a different one), the extension opens its own tab once the launch is about 10 seconds old.
- The extension claims the launch, downloads the prompt and the page-sliced lesson PDF, attaches the PDF, fills in the prompt, and stops. **Attaching the PDF uploads it to ChatGPT or Claude right away, before you press Send**, exactly as dragging it in by hand would. Coursepath and the extension never press Send.
- After you send the prepared prompt from that tab and the provider gives the chat its own URL, the extension reports it and Coursepath saves it as one of the topic's conversations. A URL change without such a send is offered as **Save this chat?** instead of being linked automatically.
- Pairing, launches, and links never set **Skimmed** or **Done**. Preparing, creating, or claiming a launch changes no progress, and the app does not mark anything In progress when you click **Start fresh**. Only when the extension successfully links the real provider conversation it prepared does Coursepath move that launch's still-unstarted sections to **In progress**, in the same save that links the chat. A failed, canceled, or expired launch, and a link you attach by hand (including a chat started on your phone), change nothing.
- Each launch's lesson PDF (`bridge-<launch id>-….pdf` in the handoff folder) is deleted when the launch expires, when pairing is revoked or redone, or if the launch cannot be created. A failed report keeps it until expiry so the extension can retry. Leftovers from a previous run are swept at startup. Imported course and paper PDFs and prepared handoff excerpts are never deleted.
- Every authenticated extension request (including its 30-second status poll) counts as a heartbeat. `GET /api/bridge/pairing` reports `active`, `last_seen_at`, and `last_seen_seconds` (memory only, reset on restart).
- The app's helper code for these screens lives in `static/bridge-ui.js` and `static/library.js`. The extension and its own documentation live in `extension/` (see `extension/README.md`).

### Install and pair

`./macos/build_app.sh` packages a clean copy of the extension (no tests or developer checklists) in two places: inside the app bundle, and at `outputs/Coursepath Bridge` in your checkout.

1. In Coursepath, choose **Browser extension** in the sidebar, expand **How to load the extension**, and choose **Reveal extension folder**. The app copies its bundled extension to `~/Library/Application Support/Coursepath/Coursepath Bridge` (a stable path that rebuilding or moving the app does not change) and selects it in Finder.
2. In Chrome or Brave, open `chrome://extensions` (or `brave://extensions`), turn on **Developer mode**, choose **Load unpacked**, and select that **Coursepath Bridge** folder. There is no build step. When running only `python3 tracker.py serve`, load `outputs/Coursepath Bridge` or this repository's `extension/` folder instead.
3. In **Browser extension**, choose **Create pairing code**. The code works once and expires after 5 minutes. **Copy code** and **Cancel code** sit beside it, and the status pill shows **Waiting for the extension** until it is used.
4. Enter the code on the extension's options page, which opens automatically after install. Coursepath shows **Paired** (with the pairing date and a shortened extension id) within a couple of seconds. **Pair a different extension** creates a new code that replaces the current pairing when used.
5. Pick a **Preferred chat provider** in the same section. It is stored locally and is also updated whenever you start a fresh chat.

The app refreshes the installed extension folder when a newer build launches. Choose the reload icon on the extension's card in `chrome://extensions` afterward so the browser picks up the new files.

**Revoke pairing** under **Browser extension** turns the extension off immediately and keeps your saved chat links. If you load the extension from a different folder, remove the old copy and pair again.

Privacy: the extension talks only to `127.0.0.1:8765`. On chatgpt.com and claude.ai it reads the page address, page title, the message box, and attachment indicators. Attached lesson PDFs are uploaded to the provider as soon as they are attached, before Send. It never reads conversation messages, never presses Send, and sends no analytics. Coursepath stores only a SHA-256 hash of the extension's token, in `bridge-auth.json` beside (not inside) `state.json`.

### Many threads per topic

A topic can have any number of saved conversations. Expand **Saved chats, links and thread purpose** in the lesson dialog to open, archive or unarchive a thread. Thread numbers follow creation order. The most recently used active thread appears first and opens with **Continue existing chat**. **Unlink wrong chat** removes Coursepath's link and leaves the conversation in your provider history.

Each section counts only active chats linked to that exact section. A group lesson from **Prepare study chat** appears under the same group of sections and in **Saved chats**. Concept cards count active chats for that concept on that paper.

Start a fresh thread for a new substantial section, or when a chat has grown long, because long chats get slower, lose track of early material, and use more of your plan. Continue a saved thread when you are still working on the same idea. Coursepath never reads provider messages, so it cannot count or measure a chat for you.

### Continuing from your phone

To attach a chat you started on your phone, open it on your Mac at chatgpt.com or claude.ai. Click **Coursepath Bridge** in the toolbar (suggested shortcut **⌥⇧L**), check the title, search for a lesson such as `CS109 1.2`, and choose **Link**. The extension suggests matches using the current tab title or launch. **Saved chats** in Coursepath shows the linked sections and lets you change their progress. You can also use **Link chat** there to paste the conversation's own address. Public share links are refused.

### Progress stays explicit

Only a fresh chat successfully linked by the extension after you send the prompt can move a section from **Not started** to **In progress** automatically. Manual links leave progress unchanged. Under **Progress**, **Mark skimmed** and **Mark done** only advance a section. Marking it done requires confirmation that you demonstrated understanding through retrieval or application questions. Use the course map's status menu to correct mistakes. Standalone concepts have no tracked progress.

### Fallbacks

- **Without a paired extension**, use **Copy & open** or **Copy prompt** and attach the lesson excerpt manually. Link the conversation from the lesson dialog or **Saved chats**.
- **If a launch stalls**, open the extension's side panel to trigger an immediate check or launch again from Coursepath. The extension normally checks every 30 seconds. Unclaimed launches expire after 15 minutes.
- **If attachment or prompt insertion fails**, the extension's launch card offers Copy prompt, Insert text only, Retry attachment, Download PDF, and Reveal PDF in Finder.
- **If a provider changes its page**, update the selectors in `extension/content/chatgpt.js` or `extension/content/claude.js` (see `extension/README.md`).

### Restoring the contained-chat-only version

The last release before the browser extension is commit `975b00a` ("Add portable PDF study handoffs"), preserved as the tag `contained-chat-v1` and the branch `legacy/contained-chat-v1`. To run it:

```bash
git switch legacy/contained-chat-v1     # or: git switch --detach contained-chat-v1
                                        # or: git switch --detach 975b00a
./macos/build_app.sh
open outputs/Coursepath.app
```

Commit or stash local changes first. To keep the current app alongside it, use a separate worktree instead: `git worktree add ../coursepath-legacy contained-chat-v1`, then build there.

Your learning data is outside the repository, so switching versions keeps your progress. The legacy app does not use the saved chat links or `bridge-auth.json`, but it leaves both in place, so they reappear when you return. Run `git switch main` and rebuild to return.

## Local data and privacy

The packaged app stores imported PDFs, extracted text, saved chat links, study notes, the hashed extension pairing token, learning records, and any legacy local chats and session identifiers in the following folder by default.

```text
~/Library/Application Support/Coursepath
```

That directory is outside the app bundle, so rebuilding or replacing the app does not overwrite progress. The repository deliberately excludes all runtime data, generated handoffs, logs, and packaged builds. The build script creates an empty data scaffold and never places your live PDFs or chats inside a new app bundle.

Choose **Storage** in the sidebar to set two locations independently.

- **Learning progress** holds `state.json`, chat/session records, daily backups, provider and server logs, and prepared handoffs.
- **Course materials** holds imported course readers, research papers, and page-addressable extracted text.

When switching folders, Coursepath can copy the current data and deliberately leaves the old copy in place as a backup. A folder that already contains Coursepath data can be reopened without overwriting it. Google Drive and other file-provider folders work when their contents are kept available offline; Coursepath does not require security-scoped bookmarks because this local build is not sandboxed.

It is safe to run `tracker.py` commands (for example `record-session` or `apply-paper-plan`) while the app is open. Every change to `state.json` re-reads it, applies the change, and saves it atomically while holding both an in-process lock and an exclusive lock on `state.json.lock` beside it, so the app, the CLI, and imports cannot erase one another's changes. The lock coordinates processes on this Mac only: do not run Coursepath on two computers against the same synced progress folder at the same time.

Coursepath itself listens only on `127.0.0.1`, and its bridge routes accept only the paired extension's origin and token or the Coursepath app itself. When you use a paper-analysis handoff, Codex needs access to the local paper and indexed course pages. Each provider's account plan, privacy and data-use terms apply.

## Project status

Coursepath is an early personal-tool release. Expect rough edges and changes to the state format. It is not notarized and does not yet have a comprehensive test suite. Keep a backup of your selected progress and materials folders before testing major changes.

The app currently targets Apple silicon. It is not designed to be exposed as a network service or shared by multiple operating-system users.

## Useful commands

```bash
python3 tracker.py list-courses
python3 tracker.py set-section cs229 cs229-0001 covered
python3 tracker.py record-session --course cs229 --sections cs229-0001 --mastered cs229-0001 --summary "Reviewed linear regression"
python3 tracker.py replace-sections --course cs229 --json /path/to/sections.json
python3 tracker.py refine-sections --course cs229
python3 tracker.py apply-paper-plan --paper paper-id --json /path/to/plan.json
```

See `templates/` for the JSON formats used by provider chats.

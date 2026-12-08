# Coursepath

Coursepath is a local macOS learning tracker that turns course PDFs into resumable AI study paths. It can also map a research paper to the exact prerequisite sections in your imported courses and arrange them as a dependency flowchart.

It keeps the durable state that individual study chats should not have to carry:

- imported course readers indexed by PDF page;
- non-linear progress with distinct in-progress, done, and mastered states;
- resumable Codex- and Claude Code-backed study chats with compact local handoffs;
- visible, editable teaching prompts and reusable teaching-style controls;
- local Markdown, Mermaid diagram, and LaTeX math rendering for lesson responses;
- a Stop control for an active provider response;
- research-paper prerequisite maps linked back to course pages;
- standalone teaching chats for prerequisites outside the imported courses;
- searchable, renameable, and archivable chats;
- portable prompts plus page-sliced lesson PDFs for real ChatGPT or Claude web chats;
- an optional Chrome/Brave extension (Coursepath Bridge) that prepares fresh ChatGPT or Claude chats with the lesson PDF attached and keeps any number of real conversations linked to each topic;
- daily local snapshots of learning state;
- automatic evening dark mode with a persistent sun/moon override.

Coursepath uses the Codex and Claude Code command-line logins already present on the Mac. It does not require API keys of its own.

## Requirements

- macOS 13 or later on Apple silicon;
- Xcode Command Line Tools, including Swift (`xcode-select --install`);
- Python 3;
- [Poppler](https://poppler.freedesktop.org/) for `pdfinfo` and `pdftotext` (`brew install poppler`);
- PDFtk (`brew install pdftk-java`) or Ghostscript (`brew install ghostscript`) for page-sliced website handoffs;
- [Codex CLI](https://developers.openai.com/codex/cli/) and/or [Claude Code](https://docs.anthropic.com/en/docs/claude-code), signed in to the provider you want to use.

Provider usage is governed by the account and plan connected to each CLI.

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

1. Import a course reader. Coursepath uses the PDF table of contents to create a topic-aware course map when possible.
2. Choose a section, a paper flowchart node, or a "Not covered by your courses" concept. The study dialog offers every way to study it: **Start fresh in ChatGPT**, **Start fresh in Claude**, **Continue existing chat** (when the topic already has a saved real chat), and the contained **Start locally with Codex/Claude Code** chat. Without the extension, **Copy prompt** and **Show in Finder** still let you attach the automatically sliced lesson PDF to a normal website chat by hand.
3. Continue the conversation inside Coursepath. Teaching controls insert their exact instructions into the composer, provider sessions are resumable, and **Stop** terminates an active response.
4. Import a research paper and run a prerequisite analysis. Coursepath shows a minimal page-level learning path across your courses, including dependency order and material not covered by them.

Use **Continue on mobile** in a contained study-chat header to prepare a portable prompt and open ChatGPT or Claude in the default browser. Review or edit the prompt in Coursepath, then copy it into the provider chat and press Send to add that conversation to your account history so it appears on mobile. This is an explicit handoff rather than live synchronization: Coursepath cannot automatically see later website replies. When the mobile lesson is finished, ask for a Coursepath checkpoint and paste it into **Import checkpoint**; Coursepath previews every status change before applying it.

Open **Accounts** to check whether Codex CLI and Claude Code are installed and signed in, and to pair the browser extension. The dashboard watches the shared local state, so updates written by a provider chat appear without restarting the app.

## Real ChatGPT and Claude chats (browser extension)

Coursepath has two independent ways to hold a lesson conversation. Both stay available:

- **Contained chats** run inside Coursepath through the local Codex CLI or Claude Code login. They never appear in your provider history.
- **Real browser chats** live in your normal ChatGPT or Claude account, so they sync to the provider's phone app. The optional Coursepath Bridge extension prepares them for you. This is the recommended path once the extension is paired.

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

- The app creates a **launch** (`POST /api/bridge/launches`) with the topic, provider, teaching style, optional purpose, and title. A course-section launch may also carry an optional `study_context` (`paper_title`, `priority`, `reason`, `concepts`) so a lesson started from a paper's prerequisite map keeps why it was assigned and how deeply to teach it. The app sends it automatically when you start a fresh chat from a paper flowchart node; ordinary course-map launches send none. Unknown fields, wrong types, oversized values, control characters, and local file paths are rejected. Launches live in memory only and expire after 15 minutes; at most 20 can be live, and that limit is checked before any lesson PDF is made.
- Right after creating the launch, the app opens the provider's new-chat page (`https://chatgpt.com/` or `https://claude.ai/new`) in your default browser. When that tab appears, the extension checks Coursepath for pending launches immediately instead of waiting for its poll, and prepares **that same tab** rather than opening a second one. A tab is reused only if it is fresh, on the launch's provider, still a blank new chat, and not bound to another launch. If the app-opened tab never reaches the extension (for example, your default browser is a different one), the extension opens its own tab once the launch is about 10 seconds old.
- The extension claims the launch, downloads the prompt and the page-sliced lesson PDF, attaches the PDF, fills in the prompt, and stops. **Attaching the PDF uploads it to ChatGPT or Claude right away, before you press Send**, exactly as dragging it in by hand would. Coursepath and the extension never press Send.
- After you send the prepared prompt from that tab and the provider gives the chat its own URL, the extension reports it and Coursepath saves it as one of the topic's conversations. A URL change without such a send is offered as **Save this chat?** instead of being linked automatically.
- Pairing, launches, and links never set **Covered** or **Mastered**. Preparing, creating, or claiming a launch changes no progress, and the app does not mark anything In progress when you click **Start fresh**. Only when the extension successfully links the real provider conversation it prepared does Coursepath move that launch's still-unstarted sections to **In progress**, in the same save that links the chat. A failed, canceled, or expired launch, and a link you attach by hand (including a chat started on your phone or pasted from **Continue on mobile**), change nothing.
- Each launch's lesson PDF (`bridge-<launch id>-….pdf` in the handoff folder) is deleted when the launch expires, when pairing is revoked or redone, or if the launch cannot be created. A failed report keeps it until expiry so the extension can retry. Leftovers from a previous run are swept at startup. Imported course and paper PDFs and prepared handoff excerpts are never deleted.
- Every authenticated extension request (including its 30-second status poll) counts as a heartbeat. `GET /api/bridge/pairing` reports `active`, `last_seen_at`, and `last_seen_seconds` (memory only, reset on restart).
- The app's helper code for these screens lives in `static/bridge-ui.js`. The extension and its own documentation live in `extension/` (see `extension/README.md`).

### Install and pair

`./macos/build_app.sh` packages a clean copy of the extension (no tests or developer checklists) in two places: inside the app bundle, and at `outputs/Coursepath Bridge` in your checkout.

1. In Coursepath, open **Accounts → Browser extension → How to load the extension** and choose **Reveal extension folder**. The app copies its bundled extension to `~/Library/Application Support/Coursepath/Coursepath Bridge` (a stable path that rebuilding or moving the app does not change) and selects it in Finder.
2. In Chrome or Brave, open `chrome://extensions` (or `brave://extensions`), turn on **Developer mode**, choose **Load unpacked**, and select that **Coursepath Bridge** folder. There is no build step. When running only `python3 tracker.py serve`, load `outputs/Coursepath Bridge` or this repository's `extension/` folder instead.
3. In Accounts, choose **Create pairing code**. The code works once and expires after 5 minutes; **Copy code** and **Cancel code** sit beside it, and the status pill shows **Waiting for the extension** until it is used.
4. Enter the code on the extension's options page, which opens automatically after install. Accounts shows **Paired** (with the pairing date and a shortened extension id) within a couple of seconds. **Pair a different extension** creates a new code that replaces the current pairing when used.
5. Pick a **Preferred chat provider** in the same section. It is stored locally and is also updated whenever you start a fresh chat.

The app refreshes the installed extension folder when a newer build launches. Choose the reload icon on the extension's card in `chrome://extensions` afterward so the browser picks up the new files.

**Revoke pairing** in Accounts turns the extension off immediately and keeps your saved chat links. If you load the extension from a different folder, remove the old copy and pair again.

Privacy: the extension talks only to `127.0.0.1:8765`. On chatgpt.com and claude.ai it reads the page address, page title, the message box, and attachment indicators. Attached lesson PDFs are uploaded to the provider as soon as they are attached, before Send. It never reads conversation messages, never presses Send, and sends no analytics. Coursepath stores only a SHA-256 hash of the extension's token, in `bridge-auth.json` beside (not inside) `state.json`.

### Many threads per topic

A topic (a course section, a group of sections, or a standalone concept from a paper) can have any number of saved provider conversations. None of them owns the topic. The study dialog lists them as **Thread 1, Thread 2, …** in creation order, each with its provider, title, optional purpose, created date, and last-opened time, plus **Open**, **Archive/Unarchive**, and **Unlink wrong chat**. **Continue existing chat** reopens the most recently opened active thread. Unlinking removes only Coursepath's link; the conversation stays in your provider history.

Saved chats belong to the exact topic they were started or attached for. A course row's count includes only chats saved for that single section, so it always matches the list its study dialog shows; a chat saved for a group of sections (for example, from **Prepare a study session**) appears when you open that same group, not under each section. Concept cards count chats for that concept on that paper. Archived chats are not counted.

Start a fresh thread for a new substantial section, or when a chat has grown long, because long chats get slower, lose track of early material, and use more of your plan. Continue a saved thread when you are still working on the same idea. Coursepath never reads provider messages, so it cannot count or measure a chat for you.

### Continuing from your phone

A chat you start on your phone syncs to your provider account. To attach it to a topic, open it on the Mac at chatgpt.com or claude.ai and use the extension's **Save current chat**, or copy the address bar and paste it into **Attach a chat link** in the study dialog. Only the conversation's own address is accepted (`https://chatgpt.com/c/…`, including `/g/…/c/…` custom-GPT chats, or `https://claude.ai/chat/…`). Public share links are refused. **Continue on mobile** and **Import checkpoint** in a contained chat still work as before.

### Progress stays explicit

Starting or linking a chat never records understanding. Preparing a launch changes nothing; at most, a fresh chat that the extension successfully links after you send it marks a still-unstarted section In progress. Attaching a link by hand never changes progress. The study dialog's **Progress** block shows each section's status and offers **Mark covered** (shown as Done in the course map) and **Mark mastered**. Mastered stays disabled until you confirm that you answered substantive retrieval or application questions correctly. These buttons never downgrade a section; use the course map's status menu to correct a mistake. Standalone concepts have no tracked progress.

### Fallbacks

- **Extension not paired or not installed:** the fresh-chat buttons are disabled with an explanation. Use **Copy prompt** and **Show in Finder** to attach the lesson PDF by hand, then **Attach a chat link** so the conversation appears under the topic.
- **The extension did not pick up a launch:** it polls Coursepath about every 30 seconds and immediately while its side panel is open. Open the panel, or start the launch again from Coursepath. Unclaimed launches expire after 15 minutes.
- **Attachment or prompt insertion failed:** the extension's launch card offers Copy prompt, Insert text only, Retry attachment, Download PDF, and Reveal PDF in Finder.
- **Provider pages changed:** update the selectors in `extension/content/chatgpt.js` or `extension/content/claude.js` (see `extension/README.md`). Contained chats are unaffected.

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

By default, the packaged app stores imported PDFs, extracted text, chats, provider session identifiers, saved provider chat links, the hashed extension pairing token, and learning records in:

```text
~/Library/Application Support/Coursepath
```

That directory is outside the app bundle, so rebuilding or replacing the app does not overwrite progress. The repository deliberately excludes all runtime data, generated handoffs, logs, and packaged builds. The build script creates an empty data scaffold and never places your live PDFs or chats inside a new app bundle.

Open **Storage** in the app to choose two locations independently:

- **Learning progress** holds `state.json`, chat/session records, daily backups, provider and server logs, and prepared handoffs.
- **Course materials** holds imported course readers, research papers, and page-addressable extracted text.

When switching folders, Coursepath can copy the current data and deliberately leaves the old copy in place as a backup. A folder that already contains Coursepath data can be reopened without overwriting it. Google Drive and other file-provider folders work when their contents are kept available offline; Coursepath does not require security-scoped bookmarks because this local build is not sandboxed.

It is safe to run `tracker.py` commands (for example `record-session` or `apply-paper-plan`) while the app is open. Every change to `state.json` re-reads it, applies the change, and saves it atomically while holding both an in-process lock and an exclusive lock on `state.json.lock` beside it, so the app, the CLI, and imports cannot erase one another's changes. The lock coordinates processes on this Mac only: do not run Coursepath on two computers against the same synced progress folder at the same time.

Coursepath itself listens only on `127.0.0.1`, and its bridge routes accept only the paired extension's origin and token or the Coursepath app itself. When you start an AI-backed task, the selected provider CLI can read the prepared local material needed for that task; the provider's own privacy and data-use terms apply.

## Project status

Coursepath is an early personal-tool release. Expect rough edges and changes to the state format. It is not notarized and does not yet have a comprehensive test suite. Keep a backup of your selected progress and materials folders before testing major changes.

The app currently targets Apple silicon and assumes the local provider CLIs are trusted to access the project files used in a study session. It is not designed to be exposed as a network service or shared by multiple operating-system users.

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

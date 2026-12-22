# Coursepath user guide

[Install Coursepath](../README.md#install-on-macos) · [Pair the extension](../README.md#connect-chrome-or-brave) · [Troubleshooting](#troubleshooting) · [Command line](#command-line)

## Find your place

| To do this | In Coursepath |
| --- | --- |
| Return to a lesson | Open **Overview → Continue studying** or click **Resume chat** in a course. |
| Keep a course near the top | Click its pin on **Overview**. Pins also affect the sidebar. |
| Find a course, section, paper or active chat | Press ⌘K, move with the arrow keys and press Return. |
| Find a page | Press ⌘F in a course and type `page 42`. Click the page range to open the reader. The PDF viewer must support page links. |
| Revisit a page in the app | ⌘[ and ⌘] go back and forward, including the previous scroll position. |
| Find a conversation | Press ⌘F in **Saved chats** and search titles, topics or study notes. You can also filter by provider. |
| Switch appearance | Click the sun or moon in the toolbar. Until you choose a preference, the app switches to dark mode in the evening. |

## Plan a lesson

**Resume** picks up the last section in progress. **Study next** suggests unread material. **Review** returns to a skimmed section. For a longer lesson, enter a target page count and choose **Prepare study chat**. Coursepath keeps sections together, so the page count is approximate.

| Learning depth | What the prompt asks for |
| --- | --- |
| Main ideas | Intuition and vocabulary so you can explain the big picture. |
| Prerequisite depth | Enough practice with the core concepts and notation to use them in a later course. |
| Full course depth | Every assigned concept, including key derivations and representative problems. |
| Intensive depth | Proofs, edge cases, harder problems and repeated practice. |

**Customize teaching** changes the prompt. Open **Preview or edit the full prompt** to see the wording before you launch. Coursepath remembers the style, depth and checkboxes per course on this device. Extra instructions apply to one lesson.

Click a status on the course map to change it. If you pick the wrong one, **Undo** stays available for seven seconds. In the lesson dialog, **Mark skimmed** and **Mark done** only advance the status. Marking a lesson done there asks you to confirm you could answer recall or application questions.

## Keep more than one chat

Open **Saved chats, links and thread purpose** in a lesson to give the next thread a purpose or return to an earlier chat. Thread numbers follow creation order. The most recently used active chat appears first. A chat for several sections belongs to that group, so look under the same group or in **Saved chats**.

In **Saved chats**, click a section name to jump to the course map. **Edit** changes the saved address, title or note. **Archive** hides a link. To bring it back, select **Archived** and choose **Restore**. **Unlink wrong chat** removes the Coursepath link and keeps the original conversation in your account.

For a chat you started elsewhere, use its own conversation address. Public share links and temporary chats won’t work. The suggested shortcut for the extension popup is ⌥⇧L.

## Connections between courses

Choose **Connections → Map courses with Codex** and paste the prompt into a local Codex chat. It includes your folder paths and asks Codex to compare the relevant pages in both courses. Repeat this step after importing a new course. Coursepath saves the links with your progress.

**Network** shows every section with at least one connection. Larger dots have more links. Gray means Not started, pink means In progress, green means Skimmed and gold means Done. Hover over a dot to highlight its neighbors. Click it to see the explanation and both PDF pages.

Search by course, topic or section number. If one section matches, press Return to open it. Zoom with the scroll wheel or the + and − buttons, drag to pan, and choose **Fit** to see the whole network again.

Choose the connection count beside a section to see its map. A solid blue arrow marks a prerequisite. A dashed orange arrow suggests useful background. Both point to the later lesson. A green line with dots at both ends means the two sections cover similar material in either order.

These are study suggestions. Click a page number to check the source. Use the legend to hide a connection type or **Browse all** to search for a topic across courses. If you change a section’s title or page range, Coursepath hides its old links until you map it again.

## Using Codex with the Mac app

Paper analysis needs a separate Codex chat that can read this checkout, the paper and the indexed pages of your imported courses. Open the repository in Codex and paste the prompt from **Add paper**. You can retrieve it later with **Show handoff** on a paper awaiting analysis.

The Mac app and a fresh repository checkout use different data directories. Before Codex runs `tracker.py`, give it the two paths shown in **Storage**. Have it set `COURSEPATH_STATE_DIR` to **Learning progress** and `COURSEPATH_MATERIALS_DIR` to **Course materials** for those commands. If both are still at their defaults, use these settings in the shell that runs the commands.

```bash
export COURSEPATH_STATE_DIR="$HOME/Library/Application Support/Coursepath/data"
export COURSEPATH_MATERIALS_DIR="$COURSEPATH_STATE_DIR"
export COURSEPATH_HANDOFF_DIR="$HOME/Library/Application Support/Coursepath/handoffs"
python3 tracker.py list-courses
```

Check that the course list matches the app. If you moved your progress folder, its `handoffs` subfolder holds the prepared prompts and excerpts. Point `COURSEPATH_HANDOFF_DIR` there.

The [project instructions](../AGENTS.md) tell Codex how to prepare and apply a [paper plan](../templates/paper-plan.schema.json). **Graph** shows dependencies and **List** shows the reasons for each recommendation. Review the suggested pages, especially if text extraction was poor. Starting a lesson from a recommendation includes the paper title, priority, reason and concepts in the lesson context. Standalone topics under **Not covered by your courses** have no course progress to update.

## Troubleshooting

You can set **Preferred chat provider** in **Browser extension**. Starting a fresh chat also updates this preference.

- If macOS blocks the locally built app on first launch, control-click `Coursepath.app` in Finder and choose **Open**. The build is ad-hoc signed and isn’t notarized.
- If the extension hasn’t picked up a lesson, open Coursepath Bridge and click **Refresh**. Keep the Mac app running. A pending launch expires after 15 minutes.
- If an attachment is missing, check the chat for a PDF before you retry. Expand the launch details for **Retry attachment**, **Download PDF**, **Reveal PDF in Finder**, **Insert text only** or **Copy prompt**.
- If a conversation didn’t save, wait until the first message has a permanent chat address, then use **Link** in the extension. Check the title and lesson before linking.
- If you need a new pairing, choose **Pair a different extension**. The new code replaces the current pairing when used. **Revoke pairing** disconnects the extension immediately and preserves your saved links.
- If the provider changed its chat page, see the [extension guide](../extension/README.md) and the [ChatGPT](../extension/content/chatgpt.js) and [Claude](../extension/content/claude.js) selectors.

## Storage and backups

The app keeps its data outside the app bundle, so you can rebuild without replacing your library. Use **Storage** to change either folder.

- **Learning progress** contains `state.json`, chat and session records, daily backups, logs and study handoffs.
- **Course materials** contains the original course and paper PDFs and the text extracted from each page.

When you switch folders, you can copy the data and keep the old folder as a backup. On a new Mac, select the existing folders to reopen them. Keep cloud files available offline. Avoid running Coursepath on two Macs against the same synced progress folder at once. The file lock coordinates writes on only one Mac.

Back up both folders before major updates. A snapshot of your progress doesn’t include the original PDFs.

## Command line

Run these commands from the repository root. If you want to work on the Mac app’s library, first [set its storage paths](#using-codex-with-the-mac-app). Otherwise the development server uses the checkout’s own `data/` and `handoffs/` folders by default.

To run the dashboard without the native wrapper, quit the Mac app first so the port is available.

```bash
python3 tracker.py serve --open
```

For this setup, load the [extension folder](../extension/) directly or use `outputs/Coursepath Bridge` after building. The dashboard offers **Open PDF** in place of **Show in Finder**.

The examples below use placeholder course, section and paper IDs. The CLI still uses `covered` for **Skimmed** and `mastered` for **Done**. The first command lists courses. The others change your records.

```bash
python3 tracker.py list-courses
python3 tracker.py set-section cs229 cs229-0001 covered
python3 tracker.py record-session --course cs229 --sections cs229-0001 --mastered cs229-0001 --summary "Reviewed linear regression"
python3 tracker.py replace-sections --course cs229 --json /path/to/sections.json
python3 tracker.py refine-sections --course cs229
python3 tracker.py apply-paper-plan --paper paper-id --json /path/to/plan.json
```

Use the [section example](../templates/sections.example.json) when the table of contents needs manual corrections. The CLI and app can update the same state file on one Mac. Each writer takes an exclusive lock on `state.json.lock`, reads the current state and saves changes atomically.

## How the browser connection works

```text
Coursepath app (WKWebView or browser tab)
  │  same-origin requests: pairing, launches, saved-chat links, section status
  ▼
tracker.py on 127.0.0.1:8765  ── /api/bridge/* ──  Coursepath Bridge extension (Chrome/Brave, MV3)
                                                       │ opens tabs, attaches the PDF, fills the prompt
                                                       ▼
                                             chatgpt.com / claude.ai (you press Send)
```

The [local service](../tracker.py) listens only on `127.0.0.1`. It’s intended for one user on one Mac. The browser extension works on chatgpt.com and claude.ai. It sends no analytics. The provider’s account limits and data policies apply to anything you upload.

- The app installs the bundled extension at `~/Library/Application Support/Coursepath/Coursepath Bridge`. The build also creates a copy in `outputs/Coursepath Bridge`. The app stores a hash of the pairing token in `bridge-auth.json` beside `state.json`.
- `POST /api/bridge/launches` creates a request in memory for up to 15 minutes. The prompt limit is 30,000 characters. The app checks the limit of 20 active launches before it creates a PDF. For a lesson started from a paper, `study_context` explains why the section matters.
- The app opens a blank chat in the default browser. The extension looks for that tab first. If it can’t use it, it can open a tab in the paired browser after about 10 seconds. It checks for pending launches every 30 seconds. Authenticated requests update the connection status shown by `GET /api/bridge/pairing`.
- The extension watches for you to send the prepared message and for the provider to give the conversation a permanent address. Saving that address and advancing previously unstarted sections happen in one write. Canceling, letting the request expire or linking manually leaves progress unchanged.
- Temporary `bridge-*.pdf` files expire with their launches. Coursepath also clears them when you replace or revoke a pairing, when launch creation fails, and on startup after a previous run. This cleanup leaves imported PDFs and prepared handoff excerpts alone.

## Restoring the contained-chat-only version

The last version before the browser extension is commit `975b00a` ("Add portable PDF study handoffs"), tagged `contained-chat-v1`. That version uses [Codex CLI](https://developers.openai.com/codex/cli/) or [Claude Code](https://docs.anthropic.com/en/docs/claude-code) logins for local chats.

Commit or stash your changes first. To keep the current checkout, run `git worktree add ../coursepath-legacy contained-chat-v1` and build in that directory. To switch the current checkout, run the following commands.

```bash
git switch legacy/contained-chat-v1     # or: git switch --detach contained-chat-v1
                                        # or: git switch --detach 975b00a
./macos/build_app.sh
open outputs/Coursepath.app
```

The legacy app leaves the saved web chat links and pairing file in place. To return, run `git switch main` and rebuild. Quit one version before starting the other.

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
2. Choose a section or page range and inspect the exact teaching prompt. Start a local Codex/Claude Code chat, or use **Copy prompt** and **Show in Finder** to attach the automatically sliced lesson PDF to a normal ChatGPT or Claude website chat.
3. Continue the conversation inside Coursepath. Teaching controls insert their exact instructions into the composer, provider sessions are resumable, and **Stop** terminates an active response.
4. Import a research paper and run a prerequisite analysis. Coursepath shows a minimal page-level learning path across your courses, including dependency order and material not covered by them.

Use **Continue on mobile** in a study-chat header to prepare a portable prompt and open ChatGPT or Claude in the default browser. Review or edit the prompt in Coursepath, then copy it into the provider chat and press Send to add that conversation to your account history so it appears on mobile. This is an explicit handoff rather than live synchronization: Coursepath cannot automatically see later website replies. When the mobile lesson is finished, ask for a Coursepath checkpoint and paste it into **Import checkpoint**; Coursepath previews every status change before applying it.

Open **Accounts** to check whether Codex CLI and Claude Code are installed and signed in. The dashboard watches the shared local state, so updates written by a provider chat appear without restarting the app.

## Local data and privacy

By default, the packaged app stores imported PDFs, extracted text, chats, provider session identifiers, and learning records in:

```text
~/Library/Application Support/Coursepath
```

That directory is outside the app bundle, so rebuilding or replacing the app does not overwrite progress. The repository deliberately excludes all runtime data, generated handoffs, logs, and packaged builds. The build script creates an empty data scaffold and never places your live PDFs or chats inside a new app bundle.

Open **Storage** in the app to choose two locations independently:

- **Learning progress** holds `state.json`, chat/session records, daily backups, provider and server logs, and prepared handoffs.
- **Course materials** holds imported course readers, research papers, and page-addressable extracted text.

When switching folders, Coursepath can copy the current data and deliberately leaves the old copy in place as a backup. A folder that already contains Coursepath data can be reopened without overwriting it. Google Drive and other file-provider folders work when their contents are kept available offline; Coursepath does not require security-scoped bookmarks because this local build is not sandboxed.

Coursepath itself listens only on `127.0.0.1`. When you start an AI-backed task, the selected provider CLI can read the prepared local material needed for that task; the provider's own privacy and data-use terms apply.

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

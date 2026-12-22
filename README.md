# Coursepath

Coursepath is a Mac app for studying course PDFs in ChatGPT or Claude. Pick a section and you get a PDF of just those pages and an editable lesson prompt. Coursepath tracks your progress and saves links to the chats, so you can start a lesson on your Mac and finish it on your phone.

[Install on macOS](#install-on-macos) · [Set up the browser extension](#connect-chrome-or-brave) · [Map a paper to your courses](#what-do-i-need-to-read-for-this-paper)

![A sample probability course with a segmented progress bar, two saved chats for Bayes’ rule, and a Resume chat button](docs/images/course.png)

You can skip ahead and come back. In this sample course, section 1.6 is done while 1.5 is still in progress. Each bar segment represents a section, sized by page count. Of the 120 pages, **60% are skimmed or done** and **35% are done**.

<details>
<summary>See progress across several courses</summary>

![Overview with recent ChatGPT and Claude lessons, four course progress bars and a research paper](docs/images/overview.png)

</details>

## Study a section

Drop a course reader or slide deck into Coursepath as a PDF and choose **Import course**. Coursepath uses the table of contents when it can find one. Otherwise it groups pages into sections.

Click **Study** next to Bayes’ rule and Coursepath pulls out pages 25–30. Choose how deep to go and check the teaching options you want, like diagrams or Python examples. Preview the prompt to see exactly what changed.

<p align="center">
  <img src="docs/images/lesson.png" width="600" alt="Lesson setup for pages 25–30 with teaching options, one-time instructions, a PDF excerpt and buttons for ChatGPT and Claude">
</p>

The optional **Coursepath Bridge** extension opens a new chat, attaches the excerpt, and fills in your prompt. **Attaching the PDF uploads it to the provider immediately.** You review the message and press Send. Once the chat has its own URL, the extension saves the link and marks any new sections **In progress**. You decide when to mark them **Skimmed** or **Done**.

Without the extension, choose **Show in Finder**, then **Copy & open** for your provider. Drag the PDF into the chat and paste the prompt.

## Pick up where you left off

Open the conversation in the ChatGPT or Claude app on your phone using the same account. Back on your Mac, **Resume chat** opens the latest thread for that section. You can keep several threads per section, so a worked example and a practice quiz can each have their own chat.

<details>
<summary>See two chats linked to the same lesson</summary>

![Saved chats with two different conversations about Bayes’ rule, a study note and section status menus](docs/images/chats.png)

</details>

Started a chat on your phone? Open it in Chrome or Brave on your Mac, click **Coursepath Bridge**, search for the section, and choose **Link**. You can also paste the conversation URL into **Saved chats → Link chat**. Linking by hand leaves your progress alone.

<p align="center">
  <img src="docs/images/popup.png" width="404" alt="Coursepath Bridge matching a ChatGPT conversation about spam filters to CS109 section 1.5 with a Link button">
</p>

## How do my courses fit together?

Say you’re about to study naive Bayes in CS229. Open **Connections** to see which probability lesson to revisit first, where you’ve seen the same idea before, and how you’ll use it in a text classifier.

Each dot is a section. Hover over one to see its course and highlight the connections. Click it to see why those lessons go together.

![Course network with naive Bayes highlighted and a preview of four related sections](docs/images/network.png)

<details>
<summary>See the source pages for each connection</summary>

![Naive Bayes in CS229 with a blue prerequisite arrow from Bayes’ rule, dashed orange arrows for helpful background and a green line to a similar CS109 lesson](docs/images/connections.png)

Click a section title to explore its connections. Each link explains what carries over and points to a page in each PDF. You can start a lesson right from the map.

</details>

To build or expand your map, import at least two courses and choose **Connections → Map courses with Codex**. Paste the prompt into a [local Codex chat](docs/guide.md#using-codex-with-the-mac-app) that can read your course files.

## What do I need to read for this paper?

In this example, a paper on spam filtering draws on three courses. You can study the probability and text processing sections in either order. Both lead to the machine learning section on naive Bayes.

![Prerequisite graph connecting conditional probability and Bayes’ rule in CS109 with tokenization and word counts in CS224N, leading to naive Bayes in CS229](docs/images/paper.png)

Import your courses first, then choose **Add paper**. Paste the generated prompt into a separate Codex chat with access to this project and [your course files](docs/guide.md#using-codex-with-the-mac-app). Once Codex saves the plan, open the paper and click any section to study those pages. If a topic is missing from your courses, you can start a standalone lesson on it.

All screenshots show sample data. The app starts with an empty library.

## Install on macOS

You’ll need an Apple silicon Mac running macOS 13 or later, Python 3, and the Xcode Command Line Tools (`xcode-select --install`). Sign in to ChatGPT or Claude in your browser. Lessons use your existing account and require no API key.

With [Homebrew](https://brew.sh/) installed, run the following in Terminal. If you already have PDFtk, you can skip Ghostscript.

```bash
brew install poppler ghostscript
git clone https://github.com/ank-agar/coursepath.git
cd coursepath
./macos/build_app.sh
open outputs/Coursepath.app
```

After the first build, open `Coursepath.app` directly from Finder or keep it in the Dock. The app starts its local service for you.

## Connect Chrome or Brave

1. In Coursepath, open **Browser extension → How to load the extension → Reveal extension folder**.
2. Open `chrome://extensions` or `brave://extensions`. Turn on **Developer mode**, click **Load unpacked**, and select the **Coursepath Bridge** folder that opened in Finder.
3. Back in Coursepath, choose **Create pairing code**. Enter the code on the extension’s options page within five minutes. Look for **Paired** in Coursepath.

After an update, reload the extension from the browser’s extensions page to keep your pairing.

## Where your work lives

The Mac app saves your progress, chat links, and course materials under `~/Library/Application Support/Coursepath` by default. Choose **Storage** to move your progress and PDFs to separate folders. Coursepath takes daily snapshots of your learning records.

ChatGPT or Claude keeps your conversations. The extension checks the chat address, title, message box and attachment indicators. It never reads the conversation history. You update progress on your Mac after studying on your phone.

[User guide and troubleshooting](docs/guide.md) · [How the extension works](extension/README.md) · [Previous version with in-app chats](docs/guide.md#restoring-the-contained-chat-only-version)

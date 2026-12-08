# Live smoke checklist

Run these on the real sites after installing, after a provider redesign, or after changing `content/chatgpt.js` or `content/claude.js`. Use a throwaway topic. Never press Send unless a step says so.

Record: date, browser and version, provider account type, and pass/fail per step.

## 0. Setup

- [ ] `node --test` passes in `extension/`.
- [ ] Load unpacked in Chrome; no errors on `chrome://extensions` (click **Errors**).
- [ ] Service worker console (**Inspect views: service worker**) shows no errors at startup.
- [ ] Options page shows the extension origin `chrome-extension://<id>`.

## 1. Connection and pairing

- [ ] Coursepath stopped: panel shows **Not running** with a clear message.
- [ ] Start Coursepath, open **Accounts → Browser extension**, choose **Create pairing code**, and enter it on the options page: options page shows **Paired... Connected**, and Accounts switches to **Paired** within a couple of seconds.
- [ ] Options page pairing steps point to Accounts (no Terminal command needed).
- [ ] Wrong code: clear error; after 5 wrong codes the code is invalid.
- [ ] Expired code (wait over 5 minutes): clear "No active pairing code" error.
- [ ] **Revoke pairing** in Accounts: panel shows **Not paired / Pair again**; saved chat links remain in Coursepath.
- [ ] **Cancel code** or **Create a new code** in Accounts: the previous code stops working.
- [ ] Network panel for the service worker: GET `/api/bridge/status` carries `X-Coursepath-Extension-Origin: chrome-extension://<id>` and `Authorization: Bearer ...` and returns 200.
- [ ] `chrome://extensions` > Details: permissions are only the three sites plus storage/side panel/alarms/scripting. No "Read your browsing history" warning.

## 2. Topics

- [ ] Topic list loads; search by section title, concept, and a saved chat's purpose.
- [ ] Filters (With chats, Sections, Concepts, App chats) work.
- [ ] Typing a new phrase offers **Start fresh thread** as a concept.
- [ ] Provider toggle persists across panel reopen and browser restart.

## 3. ChatGPT fresh thread (repeat for a section with a PDF and a concept without one)

- [ ] **Start fresh thread in ChatGPT** opens `https://chatgpt.com/` in a new tab.
- [ ] PDF chip appears in the composer with the `coursepath-...pdf` name. Note which method the card reports (`input`, `paste`, or `drop`).
- [ ] Exactly one PDF chip (no duplicate).
- [ ] Full prompt appears in the composer; headings/bullets readable; it is editable.
- [ ] Nothing was sent. Card shows **Ready: review, then press Send**.
- [ ] Press **Retry launch**: no second PDF chip, no second copy of the prompt.
- [ ] Press **Insert text only** with the prompt already there: card says it was already there.
- [ ] Now press Send yourself. Within a few seconds the card shows **Linked** with `https://chatgpt.com/c/<id>`.
- [ ] Topic shows the new thread as "Thread N · ChatGPT", source "started from Coursepath".
- [ ] Coursepath section status changed only from unstarted to in progress, never to covered/mastered.

## 4. Claude fresh thread

- [ ] Same as section 3 with Claude (`https://claude.ai/new` → `https://claude.ai/chat/<id>`).
- [ ] Prompt is composer text, not converted to a "pasted content" attachment. If it was converted, note the prompt length. **(Unverified: Claude's long-paste conversion threshold.)**

## 5. Fallbacks

- [ ] **Copy prompt** copies the whole prompt (paste into a text editor to check).
- [ ] **Download PDF** saves the PDF; it opens.
- [ ] **Reveal PDF in Finder** selects the file in Finder.
- [ ] Remove the PDF chip by hand, then **Retry attachment**: exactly one chip returns.
- [ ] If the PDF step shows **?** (unconfirmed), **Retry launch** does not attach it again, and **Retry attachment** asks for a second click ("Checked: attach again") before re-sending.
- [ ] With a prepared launch tab open, click an older chat in the provider's sidebar: the card offers **Save this chat?** and does not link it.
- [ ] Type your own text in the composer, then **Insert text only**: it refuses and leaves your text alone.
- [ ] Close the launch tab before sending: card shows **Closed**; Coursepath shows the launch as failed.
- [ ] **Retry launch** on a closed launch opens a fresh chat tab and prepares it again.

## 6. Continue and save current chat

- [ ] **Continue** on a saved thread focuses an already-open tab for that chat, or opens it; "last opened" updates.
- [ ] Open a chat started on your phone, expand a topic, **Save current chat here**: saved as manual; saving again says it was already saved.
- [ ] **Edit** title/purpose, **Archive**, **Show archived**, **Restore**, **Unlink** (two clicks) all work; thread numbers stay stable.
- [ ] On a new-chat page (no `/c/` or `/chat/` URL yet) the save button is disabled with a hint.

## 7. Temporary, signed-out, and edge pages

- [ ] ChatGPT temporary chat (`?temporary-chat=true`): panel warns; Save current chat refuses; a launch in it is not linked.
- [ ] Claude incognito chat: same warnings. **(Unverified: Claude's incognito URL/indicator; currently `?incognito` or an `incognito` test id with `aria-pressed="true"`.)**
- [ ] Signed out of ChatGPT: launch stops with "signed out" and **Retry launch** works after signing in. **(Unverified: logged-out ChatGPT selectors.)**
- [ ] Signed out of Claude (redirect to `/login`): same.
- [ ] Open an older chat from the provider sidebar before sending: the launch does **not** link it and shows "This tab moved..."
- [ ] Extension reloaded while a provider tab is open: the next launch into that tab still works (content script re-injected).

## 8. App-initiated launch

Make Chrome (or Brave) the default browser for these steps. Watch the tab strip and the service worker console.

- [ ] **Start fresh in ChatGPT** in the app: exactly **one** new `https://chatgpt.com/` tab appears (the one the app opened), and within a few seconds that same tab gets the PDF and prompt. No second blank tab.
- [ ] Same for **Start fresh in Claude** (`https://claude.ai/new`).
- [ ] Panel open during the launch: still one tab; the card shows the launch preparing in that tab and **Go to tab** focuses it.
- [ ] Start two app launches quickly (ChatGPT then Claude): each lands in its own app-opened tab, on the right provider.
- [ ] Leave a saved ChatGPT conversation tab and a Claude tab open, then start an app launch for ChatGPT: neither existing tab is touched.
- [ ] Reload the extension's service worker (`chrome://extensions` > **service worker** > stop, or wait for it to idle) right after starting an app launch: the launch still lands in the app-opened tab, not a second one.
- [ ] Make a different browser the default, then start an app launch: after about 10-30 seconds the extension opens its own tab in Chrome and prepares it (poll recovery).
- [ ] **Start fresh thread** from the side panel still opens its own new tab.
- [ ] With auto-start off: the panel lists it under **Launches** with a **Start** button, and **Start** prepares the app-opened tab if it is still open.
- [ ] Nothing is sent in any of these steps.
- [ ] Brave/Chrome reports the externally opened tab URL through the configured host permissions. If the service worker console shows a second tab being opened after about 10 seconds, note the browser version.

## 9. Brave

- [ ] Load unpacked in Brave. If the toolbar icon opens a popup instead of a side panel, the popup works and **Open the full panel in a tab** works.
- [ ] Brave Shields on chatgpt.com/claude.ai do not block the content script or file upload.
- [ ] Sections 3 and 4 pass in Brave.

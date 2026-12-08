/* Coursepath Bridge: pairing and preferences page. */
(function () {
  "use strict";

  const { send, showNotice, busy } = globalThis.CoursepathUi;
  const Protocol = globalThis.CoursepathProtocol;

  const notice = document.getElementById("notice");
  const statusLine = document.getElementById("pair-status");
  const codeInput = document.getElementById("pair-code");
  const autoStart = document.getElementById("auto-start");
  const providerButtons = [...document.querySelectorAll("[data-provider]")];
  const notify = (message, level = "error") => showNotice(notice, message, level, level === "ok" ? 5000 : 0);

  function renderStatus(state) {
    document.getElementById("origin").textContent = state.extensionOrigin || "unknown";
    if (!state.paired) {
      statusLine.textContent = "Not paired yet.";
    } else if (state.connection.ok) {
      const since = state.pairedAt ? ` since ${new Date(state.pairedAt).toLocaleString("en-US")}` : "";
      statusLine.textContent = `Paired${since}. Connected to Coursepath.`;
    } else {
      statusLine.textContent = `Paired, but ${state.connection.message}`;
    }
    for (const button of providerButtons) {
      button.setAttribute("aria-checked", String(button.dataset.provider === state.settings.provider));
    }
    autoStart.checked = state.settings.autoStartAppLaunches;
  }

  async function load(refresh = true) {
    try {
      renderStatus(await send("cp:state", { refresh }));
    } catch (error) {
      notify(error.message);
    }
  }

  codeInput.addEventListener("input", () => {
    const raw = codeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
    codeInput.value = raw.length > 4 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : raw;
  });

  document.getElementById("pair-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const code = Protocol.normalizePairingCode(codeInput.value);
    if (!code) {
      notify("Pairing codes have 8 characters, like ABCD-EFGH (no 0, 1, I, L, or O).");
      return;
    }
    busy(document.getElementById("pair-button"), async () => {
      try {
        await send("cp:pair", { code });
        codeInput.value = "";
        notify("Paired. Open the Coursepath side panel from the toolbar.", "ok");
        await load();
      } catch (error) {
        notify(error.message);
      }
    });
  });

  document.getElementById("test-button").addEventListener("click", (event) =>
    busy(event.currentTarget, async () => {
      notify("");
      await load(true);
    })
  );

  document.getElementById("forget-button").addEventListener("click", (event) =>
    busy(event.currentTarget, async () => {
      try {
        await send("cp:forget-pairing");
        notify("The pairing token was removed from this browser.", "ok");
        await load();
      } catch (error) {
        notify(error.message);
      }
    })
  );

  for (const button of providerButtons) {
    button.addEventListener("click", async () => {
      try {
        await send("cp:settings", { update: { provider: button.dataset.provider } });
        await load(false);
      } catch (error) {
        notify(error.message);
      }
    });
  }

  autoStart.addEventListener("change", async () => {
    try {
      await send("cp:settings", { update: { autoStartAppLaunches: autoStart.checked } });
    } catch (error) {
      notify(error.message);
    }
  });

  load();
})();

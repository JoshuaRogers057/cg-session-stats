import { site } from "./site-client.mjs";
import { getLink } from "./quest-link.mjs";

function defaultSessionName() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `Session ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Runs `fn` on the element once the dialog has drawn it; gives up quietly after a few seconds. */
function whenElement(id, fn, tries = 30) {
  const el = document.getElementById(id);
  if (el) return fn(el);
  if (tries > 0) setTimeout(() => whenElement(id, fn, tries - 1), 100);
}

/**
 * Asks for a name and, for a DM connected to the Champions Guild website, which quest this
 * is. There is deliberately no roster to pick: every character is tracked, and who appears
 * in the report is decided by who actually rolled. Choosing up front meant a late arrival
 * was silently excluded all evening, which is the harder mistake to notice and the harder
 * one to undo.
 *
 * The quest prepared in Prepare Session is preselected and needs no website to choose. The
 * DM's other quests are added to the list if the website answers while the dialog is open;
 * the dialog never waits for it, and starting never does either (see site-sync.mjs).
 */
export async function openStartSessionDialog(store) {
  const esc = foundry.utils.escapeHTML;
  const link = getLink();
  const defaultName = defaultSessionName();
  const selectId = `cgss-quest-${foundry.utils.randomID()}`;
  const nameId = `cgss-name-${foundry.utils.randomID()}`;

  // value (text) -> { id, name, by }: the website's own id is kept, not the form's text.
  const quests = new Map();
  // `by`: the GM whose browser reports to the website (see isSiteWorker in site-sync.mjs).
  if (link) quests.set(String(link.questId), { id: link.questId, name: link.name, by: site.ready ? game.user.id : (link.by ?? game.user.id) });
  const option = (value, quest, selected) => `<option value="${esc(value)}" ${selected ? "selected" : ""}>${esc(quest.name)}</option>`;

  const content = `
    <div class="form-group">
      <label>${game.i18n.localize("CGSS.Session.Name")}</label>
      <input type="text" id="${nameId}" name="sessionName" value="${esc(link?.name || defaultName)}" autofocus>
    </div>
    <div class="form-group">
      <label>${game.i18n.localize("CGSS.Session.Quest")}</label>
      <select id="${selectId}" name="questId">
        <option value="">${game.i18n.localize("CGSS.Session.NoQuest")}</option>
        ${link ? option(String(link.questId), link, true) : ""}
      </select>
    </div>
    <p class="cgss-hint">${game.i18n.localize(site.connected || link ? "CGSS.Session.QuestHint" : "CGSS.Session.QuestHintOffline")}</p>
    <div class="form-group">
      <label class="checkbox">
        <input type="checkbox" name="guildGame" checked>
        ${game.i18n.localize("CGSS.Session.Guild")}
      </label>
    </div>
    <p class="cgss-hint">${game.i18n.localize("CGSS.Session.GuildHint")}</p>
    <p class="cgss-hint">${game.i18n.localize("CGSS.Session.Hint")}</p>`;

  // Picking a quest names the session after it, unless the GM typed a name of their own.
  whenElement(selectId, (select) => {
    select.addEventListener("change", () => {
      const input = document.getElementById(nameId);
      if (!input) return;
      const untouched = input.value === defaultName || [...quests.values()].some((q) => q.name === input.value);
      if (untouched) input.value = quests.get(select.value)?.name || defaultName;
    });
  });

  // The DM's other quests, if the website answers in time. Failure changes nothing here.
  if (site.ready) {
    site
      .quests()
      .then((list) =>
        whenElement(selectId, (select) => {
          for (const q of list) {
            if (q?.questId === undefined || q?.questId === null || q.sessionState === "ended") continue;
            const value = String(q.questId);
            if (quests.has(value)) continue;
            quests.set(value, { id: q.questId, name: q.name ?? value, by: game.user.id });
            select.insertAdjacentHTML("beforeend", option(value, quests.get(value), false));
          }
        })
      )
      .catch(() => {});
  }

  return foundry.applications.api.DialogV2.prompt({
    content,
    window: { title: game.i18n.localize("CGSS.Session.StartTitle"), icon: "fa-solid fa-circle-play" },
    position: { width: 420 },
    ok: {
      label: game.i18n.localize("CGSS.Session.Confirm"),
      icon: "fa-solid fa-circle-play",
      callback: (event, button) => {
        const name = button.form.querySelector("input[name=sessionName]")?.value?.trim() || defaultSessionName();
        const picked = quests.get(button.form.querySelector("select[name=questId]")?.value ?? "") ?? null;
        // Ticked unless the GM unticks it: almost every session is a guild game. A session
        // linked to a guild quest is one whatever the box says.
        const guild = !!picked || button.form.querySelector("input[name=guildGame]")?.checked !== false;
        const quest = picked ? { id: picked.id, name: picked.name, by: picked.by } : null;
        store.startSession(name, { guild, quest });
      }
    },
    rejectClose: false
  });
}

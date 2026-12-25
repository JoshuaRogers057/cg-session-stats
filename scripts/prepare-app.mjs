import { MODULE_ID, HOOK, SITE_CONNECT_URL } from "./constants.mjs";
import { site, SiteError } from "./site-client.mjs";
import { claimGm } from "./socket.mjs";
import { getLink, setLink, rosterRows } from "./quest-link.mjs";
import { importRoster, refreshCharacter, refreshConsumables, automationActive } from "./quest-import.mjs";
import { sameId, snapshotQuest, isLaterSeriesPart, consumablesLabel } from "./quest-logic.mjs";

const { ApplicationV2, HandlebarsApplicationMixin, DialogV2 } = foundry.applications.api;

const t = (key, data) => (data ? game.i18n.format(key, data) : game.i18n.localize(key));

function when(utc) {
  const date = new Date(utc ?? "");
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

function seriesLabel(quest) {
  if (!quest?.seriesName && !(Number(quest?.seriesPart) > 0)) return "";
  if (!(Number(quest?.seriesPart) > 0)) return String(quest.seriesName);
  return t("CGSS.Prepare.SeriesPart", { series: quest.seriesName ?? "", part: quest.seriesPart }).trim();
}

/** What to show the GM for a failed website call. */
function explain(err) {
  if (err instanceof SiteError) {
    // A 401 on a call that carried the token: the connection was removed on the website.
    if (err.kind === "unauthorized" && site.revoked) return t("CGSS.Prepare.Revoked");
    if (err.kind === "offline") return t("CGSS.Prepare.Error.Offline");
    if (err.kind === "bad-response") return t("CGSS.Prepare.Error.BadResponse");
    return err.message;
  }
  return err?.message ?? String(err);
}

/**
 * The GM's "Prepare Session" window: connect this browser to the Champions Guild website,
 * pick one of your quests, see who is coming, and import their characters.
 *
 * Picking a quest makes it the world's prepared quest (a hidden world setting, without the
 * token): from then on players who join are asked which character is theirs, and Start
 * Session offers it. The roster here is the website's when it can be reached and the saved
 * copy when it cannot, so owners can still be set offline.
 */
export class PrepareApp extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    id: "cgss-prepare",
    classes: ["cgss-prepare"],
    tag: "div",
    window: { title: "CGSS.Prepare.Title", icon: "fa-solid fa-clipboard-list", resizable: true },
    position: { width: 760, height: "auto" }
  };

  static PARTS = {
    body: { template: `modules/${MODULE_ID}/templates/prepare.hbs`, scrollable: [""] }
  };

  #quests = []; // the website's list, as last fetched
  #detail = null; // { quest, consumablesOpen, players } for the prepared quest, from the website
  #busy = null; // text shown while something runs; also locks the buttons
  #error = null;
  #notes = new Map(); // characterId (text) -> { text, level } from the last import or refresh
  #loaded = false;
  #hookIds = [];
  #rerender = foundry.utils.debounce(() => this.#renderIfIdle(), 200);

  get title() {
    return t("CGSS.Prepare.Title");
  }

  // --- Context -------------------------------------------------------------------------

  async _prepareContext() {
    const link = getLink();
    const detail = this.#detail && link && sameId(this.#detail.quest?.questId, link.questId) ? this.#detail : null;
    const players = detail?.players ?? link?.players ?? [];
    const quest = detail?.quest ?? (link ? { questId: link.questId, name: link.name, seriesName: link.seriesName, seriesPart: link.seriesPart, startsAtUtc: link.startsAtUtc } : null);
    const rows = rosterRows({ players });
    const users = game.users.filter((u) => !u.isGM).sort((a, b) => a.name.localeCompare(b.name));
    const busy = !!this.#busy;
    const canFetch = site.ready && !!link;
    const laterPart = isLaterSeriesPart(quest);
    const inWorld = rows.filter((r) => r.hasActor).length;

    const selected = link?.questId;
    const quests = this.#quests.map((q) => ({
      value: String(q.questId),
      selected: sameId(q.questId, selected),
      label: [q.name, when(q.startsAtUtc), seriesLabel(q), q.sessionState && q.sessionState !== "none" ? t(`CGSS.Prepare.State.${q.sessionState}`) : ""].filter(Boolean).join(" · ")
    }));
    // The prepared quest stays selectable even when the website's list no longer has it.
    if (link && !quests.some((q) => q.selected)) quests.unshift({ value: String(link.questId), selected: true, label: link.name });

    return {
      connected: site.connected,
      revoked: site.revoked,
      connectedLabel: site.displayName ? t("CGSS.Prepare.ConnectedAs", { name: site.displayName }) : t("CGSS.Prepare.Connected"),
      connectHint: t("CGSS.Prepare.ConnectHint", { url: SITE_CONNECT_URL }),
      busy: this.#busy,
      error: this.#error,
      showQuests: site.connected || !!link,
      reloadDisabled: busy || !site.ready,
      quests,
      automation: automationActive(),
      stale: !!link && !detail,
      quest: quest
        ? {
            name: quest.name,
            when: when(quest.startsAtUtc),
            series: seriesLabel(quest),
            laterPart,
            consumablesOpen: !!detail?.consumablesOpen,
            stateLabel: quest.sessionState && quest.sessionState !== "none" ? t(`CGSS.Prepare.State.${quest.sessionState}`) : ""
          }
        : null,
      rows: rows.map((r) => {
        const p = r.player;
        const note = this.#notes.get(String(p.characterId));
        const state = !r.hasActor ? "missing" : r.owners.length ? "owned" : "world";
        return {
          characterId: String(p.characterId),
          playerName: p.playerName,
          characterName: p.characterName,
          classLine: [p.level ? t("CGSS.Prepare.Level", { level: p.level }) : "", p.className].filter(Boolean).join(" "),
          consumables: consumablesLabel(p.consumables),
          sheetReady: p.sheetReady !== false,
          inWorld: r.hasActor,
          state,
          stateLabel: state === "owned" ? t("CGSS.Prepare.RowState.owned", { owner: r.owners.map((u) => u.name).join(", ") }) : t(`CGSS.Prepare.RowState.${state}`),
          users: users.map((u) => ({ id: u.id, name: u.name, selected: r.ownerIds.includes(u.id) })),
          note: note?.text ?? "",
          noteLevel: note?.level ?? "ok",
          locked: busy,
          canFetch
        };
      }),
      canImport: canFetch && !busy && rows.length > 0,
      canRefresh: canFetch && !busy && inWorld > 0,
      importLabel: laterPart ? t("CGSS.Prepare.ImportMissing") : t("CGSS.Prepare.Import")
    };
  }

  // --- Rendering -----------------------------------------------------------------------

  async _onFirstRender(context, options) {
    await super._onFirstRender(context, options);
    // Claims, imports and owner changes all show on the roster as they happen.
    for (const hook of [HOOK.QUEST_CHANGED, HOOK.SITE_CHANGED, "createActor", "deleteActor", "updateActor", "updateUser"]) {
      this.#hookIds.push([hook, Hooks.on(hook, () => this.#rerender())]);
    }
    if (!this.#loaded) this.#load();
  }

  async _onClose(options) {
    await super._onClose(options);
    for (const [hook, id] of this.#hookIds) Hooks.off(hook, id);
    this.#hookIds = [];
    this.#loaded = false; // the next open asks the website afresh
  }

  /** A redraw closes an open dropdown and wipes a half-typed code, so it waits for those. */
  #renderIfIdle() {
    if (!this.rendered) return;
    const active = document.activeElement;
    if (active && this.element?.contains(active) && active.matches("select, input")) return;
    this.render();
  }

  async _onRender(context, options) {
    await super._onRender(context, options);
    const root = this.element;
    const on = (action, event, fn) => root.querySelectorAll(`[data-cgss-action="${action}"]`).forEach((el) => el.addEventListener(event, (ev) => fn(el, ev)));

    on("connect", "click", () => this.#connect(root.querySelector("input[name=cgssCode]")?.value));
    root.querySelector("input[name=cgssCode]")?.addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter") return;
      ev.preventDefault();
      this.#connect(ev.target.value);
    });
    on("disconnect", "click", () => this.#disconnect());
    on("reload", "click", () => this.#load());
    on("selectQuest", "change", (el) => this.#selectQuest(el.value));
    on("import", "click", () => this.#import());
    on("refreshConsumables", "click", () => this.#refreshConsumables());
    on("clearQuest", "click", () => this.#selectQuest(""));
    on("refreshCharacter", "click", (el) => this.#refreshCharacter(el.dataset.character));
    on("assignOwner", "change", (el) => this.#assignOwner(el.dataset.character, el.value || null));
  }

  // --- Running things ------------------------------------------------------------------

  /** One thing at a time, with its progress on show and its failure explained. */
  async #run(label, fn) {
    if (this.#busy) return;
    this.#busy = label;
    this.#error = null;
    this.render();
    try {
      return await fn();
    } catch (err) {
      console.error(`${MODULE_ID} | Prepare Session`, err);
      this.#error = explain(err);
    } finally {
      this.#busy = null;
      if (this.rendered) this.render();
    }
  }

  #progress(label) {
    return (done, total, name) => {
      this.#busy = `${label} ${done + 1}/${total}: ${name}`;
      if (this.rendered) this.render();
    };
  }

  /** The quest list, and the prepared quest's roster, from the website. */
  #load() {
    this.#loaded = true;
    if (!site.connected) return;
    return this.#run(t("CGSS.Prepare.Busy.Loading"), async () => {
      await site.me();
      this.#quests = await site.quests();
      const link = getLink();
      if (link) await this.#fetchDetail(link.questId);
    });
  }

  /** Fetches a quest's roster and saves it as the world's prepared quest. */
  async #fetchDetail(questId) {
    const detail = await site.quest(questId);
    detail.quest = { ...(this.#quests.find((q) => sameId(q.questId, questId)) ?? {}), ...detail.quest, questId: detail.quest?.questId ?? questId };
    this.#detail = detail;
    // `by` is this GM: whoever fetched it has a token on this browser, so can report to the website.
    await setLink(snapshotQuest(detail.quest, detail.players, game.user.id, getLink()));
  }

  #connect(code) {
    const value = String(code ?? "").trim();
    if (!value) return;
    return this.#run(t("CGSS.Prepare.Busy.Connecting"), async () => {
      await site.link(value);
      this.#quests = await site.quests();
      const link = getLink();
      if (link) await this.#fetchDetail(link.questId);
    });
  }

  async #disconnect() {
    await site.disconnect();
    this.#quests = [];
    this.#detail = null;
    this.#error = null;
    this.render();
  }

  #selectQuest(value) {
    const link = getLink();
    if (!value) {
      if (!link) return;
      return this.#run(t("CGSS.Prepare.Busy.Loading"), async () => {
        this.#detail = null;
        this.#notes.clear();
        await setLink(null);
      });
    }
    if (link && sameId(link.questId, value) && this.#detail) return;
    const quest = this.#quests.find((q) => sameId(q.questId, value));
    return this.#run(t("CGSS.Prepare.Busy.Loading"), async () => {
      if (!link || !sameId(link.questId, value)) this.#notes.clear();
      // The website's own id (a number), not the form's text.
      await this.#fetchDetail(quest?.questId ?? link?.questId ?? value);
    });
  }

  /** The website's roster right now, so a sign-up accepted a minute ago is not missed. */
  async #freshDetail() {
    const link = getLink();
    if (!link) throw new Error(t("CGSS.Prepare.Error.NoQuest"));
    await this.#fetchDetail(link.questId);
    return this.#detail;
  }

  async #import() {
    const link = getLink();
    if (!link) return;
    const laterPart = isLaterSeriesPart(link);
    const existing = rosterRows(link).filter((r) => r.hasActor).length;
    if (!laterPart && existing > 0) {
      const ok = await DialogV2.confirm({
        window: { title: t("CGSS.Prepare.ReplaceTitle"), icon: "fa-solid fa-file-import" },
        content: `<p>${t("CGSS.Prepare.ReplaceBody", { count: existing })}</p>`,
        rejectClose: false
      });
      if (!ok) return;
    }
    return this.#run(t("CGSS.Prepare.Busy.Importing"), async () => {
      const detail = await this.#freshDetail();
      const results = await importRoster(detail.quest, detail.players, { onProgress: this.#progress(t("CGSS.Prepare.Busy.Importing")) });
      this.#report(results);
    });
  }

  #refreshCharacter(characterId) {
    return this.#run(t("CGSS.Prepare.Busy.Importing"), async () => {
      const detail = await this.#freshDetail();
      const player = detail.players.find((p) => sameId(p.characterId, characterId));
      if (!player) throw new Error(t("CGSS.Prepare.Error.NotOnRoster"));
      this.#report([await refreshCharacter(detail.quest, player)]);
    });
  }

  #refreshConsumables() {
    return this.#run(t("CGSS.Prepare.Busy.Consumables"), async () => {
      const detail = await this.#freshDetail();
      const results = await refreshConsumables(detail.quest, detail.players, { onProgress: this.#progress(t("CGSS.Prepare.Busy.Consumables")) });
      this.#report(results);
    });
  }

  async #assignOwner(characterId, userId) {
    const result = await claimGm({ op: "assign", characterId, userId });
    if (result && result.ok === false) ui.notifications.warn(t("CGSS.Claim.ChangeFailed"));
    this.#rerender();
  }

  /** Each character's outcome on its row, and one summary for the things the GM must do. */
  #report(results) {
    const massApply = [];
    let plain = false;
    let old = false;
    let failed = 0;
    for (const r of results) {
      let text;
      let level = "ok";
      if (!r.ok) {
        failed += 1;
        level = "error";
        text = t("CGSS.Prepare.Note.Failed", { error: r.error });
      } else if (r.action === "kept") {
        text = t("CGSS.Prepare.Note.Kept");
      } else if (r.action === "consumables") {
        text = t("CGSS.Prepare.Note.Consumables", { count: r.count });
        if (r.automation !== "done") {
          level = "warn";
          text += ` ${t("CGSS.Prepare.Note.ConsumablesPlain")}`;
          if (r.automation === "missing") plain = true;
          else old = true;
        }
      } else {
        text = t(r.action === "replaced" ? "CGSS.Prepare.Note.Replaced" : "CGSS.Prepare.Note.Created");
        if (r.automation === "mass-apply" || r.automation === "old") {
          level = "warn";
          text += ` ${t("CGSS.Prepare.Note.MassApply")}`;
          massApply.push(r.name);
          if (r.automation === "old") old = true;
        } else if (r.automation === "missing") {
          level = "warn";
          text += ` ${t("CGSS.Prepare.Note.Plain")}`;
          plain = true;
        }
      }
      this.#notes.set(String(r.characterId), { text, level });
    }
    if (failed) ui.notifications.error(t("CGSS.Prepare.Summary.Failed", { count: failed }));
    if (plain) ui.notifications.warn(t("CGSS.Prepare.NoAutomation"));
    if (old) ui.notifications.warn(t("CGSS.Prepare.Summary.OldAutomation"));
    if (massApply.length) ui.notifications.warn(t("CGSS.Prepare.Summary.MassApply", { names: massApply.join(", ") }), { permanent: true });
    if (!failed && !plain && !old && !massApply.length) ui.notifications.info(t("CGSS.Prepare.Summary.Done", { count: results.length }));
  }
}

let prepareApp = null;

/** Opens the single Prepare Session window (GM only). */
export function openPrepare() {
  if (!game.user.isGM) return;
  if (!prepareApp) prepareApp = new PrepareApp();
  if (prepareApp.rendered) prepareApp.bringToFront();
  else prepareApp.render({ force: true });
}

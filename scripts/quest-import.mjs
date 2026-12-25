import { MODULE_ID, CGA_ID } from "./constants.mjs";
import { site } from "./site-client.mjs";
import { withoutConsumableCapture } from "./consumable-capture.mjs";
import { findQuestActor, automationApi, updateLink } from "./quest-link.mjs";
import { exportCharacterOf, isSiteConsumable, isLaterSeriesPart, folderNameFor, planImport, sameId } from "./quest-logic.mjs";

/**
 * Brings a quest's characters into the world from the website, on the GM's client.
 *
 * A character is matched to its actor by the website character number the export stamps on
 * it (`flags.champions-guild-automation.export.character`), never by name. A fresh copy goes
 * in through Foundry's own "Import Data" (Actor#importFromJSON), the same step a DM does by
 * hand today: it replaces everything on the actor with the file and keeps the actor's id,
 * ownership and folder, so placed tokens stay linked and players keep their character.
 *
 * Then Champions Guild Automation makes it playable (its item fill-in, and CAT's Mass Apply)
 * when that module is on. Without it the plain file is imported and the GM is told.
 *
 * Everything here runs with consumable capture off (see consumable-capture.mjs): an import
 * is not a player dropping their potions.
 */

/** What became of one character: shown on its roster row. */
function outcome(player, fields) {
  return { characterId: player.characterId, name: player.characterName, ok: true, ...fields };
}

/** The Actors folder for this quest, made on first use. */
async function questFolder(quest) {
  const name = folderNameFor(quest);
  const existing = game.folders.find((f) => f.type === "Actor" && f.name === name);
  if (existing) return existing;
  return Folder.implementation.create({ name, type: "Actor" });
}

/** The website's file must be a character, and the one that was asked for. */
function checkFile(data, player) {
  if (data?.type !== "character") throw new Error(game.i18n.localize("CGSS.Prepare.Error.NotCharacter"));
  if (!sameId(exportCharacterOf(data), player.characterId)) throw new Error(game.i18n.localize("CGSS.Prepare.Error.WrongCharacter"));
}

/**
 * Champions Guild Automation's "website file to playable" for one actor.
 * @returns {{ automation: "done"|"mass-apply"|"missing"|"old", reason?: string }}
 *   "mass-apply": filled in, but someone has to click Mass Apply on it; "missing": that
 *   module is off, plain import; "old": it is on but too old to be driven from code.
 */
async function makePlayable(actor) {
  const api = automationApi();
  if (!api) return { automation: "missing" };
  if (typeof api.makePlayable !== "function") return { automation: "old" };
  try {
    const result = await api.makePlayable(actor);
    if (result?.massApplied) return { automation: "done" };
    return { automation: "mass-apply", reason: result?.reason ?? "" };
  } catch (err) {
    console.error(`${MODULE_ID} | Champions Guild Automation could not prepare ${actor.name}`, err);
    return { automation: "mass-apply", reason: err?.message ?? String(err) };
  }
}

async function importOne(questId, player, folder, existing) {
  const data = await site.actor(questId, player.characterId);
  checkFile(data, player);
  const json = JSON.stringify(data);

  let actor = existing;
  if (!actor) {
    // A blank character to import into, exactly as the by-hand steps do.
    actor = await Actor.implementation.create({ name: data.name || player.characterName || "Character", type: "character", folder: folder?.id ?? null });
    if (!actor) throw new Error(game.i18n.localize("CGSS.Prepare.Error.CreateFailed"));
  }
  try {
    await actor.importFromJSON(json);
  } catch (err) {
    // Foundry refuses a whole file over one bad value. Don't leave the blank behind.
    if (!existing) await actor.delete().catch(() => {});
    throw err;
  }
  if (existing && folder && !actor.folder) await actor.update({ folder: folder.id });

  const playable = await makePlayable(actor);
  return outcome(player, { action: existing ? "replaced" : "created", ...playable });
}

/**
 * Imports the roster. A normal quest, or part 1 of a series, replaces characters already in
 * the world with fresh copies; a later part of a series only adds the missing ones.
 * @param {object} quest      The website's quest ({ questId, name, seriesName, seriesPart }).
 * @param {object[]} players  Its roster.
 * @param {object} [options]
 * @param {Function} [options.onProgress]  (done, total, name) as each character starts.
 * @returns {Promise<object[]>} One outcome per player; `ok: false` carries `error`.
 */
export function importRoster(quest, players, { onProgress } = {}) {
  return withoutConsumableCapture(async () => {
    const actors = new Map(players.map((p) => [String(p.characterId), findQuestActor(p.characterId)]));
    const have = [...actors].filter(([, actor]) => actor).map(([id]) => id);
    const plan = planImport(players, have, isLaterSeriesPart(quest));
    const folder = plan.some((step) => step.action !== "skip") ? await questFolder(quest) : null;

    const results = [];
    let done = 0;
    for (const { player, action } of plan) {
      onProgress?.(done++, plan.length, player.characterName);
      if (action === "skip") {
        results.push(outcome(player, { action: "kept" }));
        continue;
      }
      try {
        results.push(await importOne(quest.questId, player, folder, actors.get(String(player.characterId)) ?? null));
      } catch (err) {
        console.error(`${MODULE_ID} | Importing ${player.characterName} failed`, err);
        results.push(outcome(player, { ok: false, action: "failed", error: err?.message ?? String(err) }));
      }
    }
    // New actors can be claimed: the new rev makes every player's client ask again.
    await updateLink();
    return results;
  });
}

/** "Refresh character": a fresh copy of one character, whatever the series part. */
export function refreshCharacter(quest, player) {
  return withoutConsumableCapture(async () => {
    try {
      const existing = findQuestActor(player.characterId) ?? null;
      const folder = existing ? null : await questFolder(quest);
      const result = await importOne(quest.questId, player, folder, existing);
      await updateLink();
      return result;
    } catch (err) {
      console.error(`${MODULE_ID} | Refreshing ${player.characterName} failed`, err);
      return outcome(player, { ok: false, action: "failed", error: err?.message ?? String(err) });
    }
  });
}

async function refreshConsumablesOf(questId, player, actor) {
  const items = await site.consumables(questId, player.characterId);
  // Only what the website exported as this sign-up's consumables. Everything else on the
  // actor - gear, ammunition, what the DM handed out in play - is not looked at.
  const stale = actor.items.filter((item) => isSiteConsumable(item)).map((item) => item.id);
  // Checked before anything is deleted: an answer in an unexpected shape must not cost the
  // character the consumables it has.
  if (items.some((item) => !isSiteConsumable(item))) throw new Error(game.i18n.localize("CGSS.Prepare.Error.NotConsumables"));
  const fresh = items;

  if (stale.length) await actor.deleteEmbeddedDocuments("Item", stale);
  const created = fresh.length ? await actor.createEmbeddedDocuments("Item", fresh, { keepId: true }) : [];

  // The website's items carry no rules data; the automation module fills in just these.
  const api = automationApi();
  let automation = "missing";
  if (api) {
    automation = "old";
    if (typeof api.fillAdded === "function") {
      await api.fillAdded(actor, { itemIds: created.map((item) => item.id) });
      automation = "done";
    }
  }
  return outcome(player, { action: "consumables", count: created.length, automation });
}

/**
 * "Refresh consumables": for every roster character in the world, replaces the consumable
 * items the website exported with the sign-up's current picks. Nothing else is touched.
 */
export function refreshConsumables(quest, players, { onProgress } = {}) {
  return withoutConsumableCapture(async () => {
    const results = [];
    let done = 0;
    for (const player of players) {
      const actor = findQuestActor(player.characterId);
      onProgress?.(done++, players.length, player.characterName);
      if (!actor) continue;
      try {
        results.push(await refreshConsumablesOf(quest.questId, player, actor));
      } catch (err) {
        console.error(`${MODULE_ID} | Refreshing ${player.characterName}'s consumables failed`, err);
        results.push(outcome(player, { ok: false, action: "failed", error: err?.message ?? String(err) }));
      }
    }
    return results;
  });
}

/** True when the automation module is installed and switched on in this world. */
export function automationActive() {
  return !!game.modules.get(CGA_ID)?.active;
}

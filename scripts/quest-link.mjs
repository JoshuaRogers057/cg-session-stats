import { MODULE_ID, SETTING, CGA_ID } from "./constants.mjs";
import { exportCharacterOf, sameId } from "./quest-logic.mjs";

/**
 * The prepared quest, kept in a hidden world setting so every client has it: players need the
 * roster for their popup, and a GM who takes over recording needs the claims made so far.
 * It holds no token and nothing the players may not see (names of players and characters).
 * Null when no quest is prepared.
 */
export function getLink() {
  const link = game.settings.get(MODULE_ID, SETTING.QUEST_LINK);
  return link?.questId !== undefined && link?.questId !== null ? link : null;
}

export async function setLink(link) {
  await game.settings.set(MODULE_ID, SETTING.QUEST_LINK, link ?? {});
}

// One change at a time on this client, each working from the setting as saved.
let lock = Promise.resolve();

/**
 * Reads the link, lets `change` edit a copy, saves it with a new `rev`. The new rev is what
 * tells every player's client to ask again which character is theirs. Does nothing when no
 * quest is prepared.
 */
export function updateLink(change = () => {}) {
  const run = lock.then(async () => {
    const current = getLink();
    if (!current) return null;
    const next = foundry.utils.deepClone(current);
    next.claims ??= {};
    next.declined ??= {};
    next.noAuto ??= {};
    change(next);
    next.rev = (current.rev ?? 0) + 1;
    await setLink(next);
    return next;
  });
  lock = run.catch(() => {});
  return run;
}

/** The world actor exported from this website character, or undefined. Never matched by name. */
export function findQuestActor(characterId) {
  return game.actors.find((a) => sameId(exportCharacterOf(a), characterId));
}

/** Players (never GMs) who own this actor outright. The default ownership level is ignored. */
export function playerOwners(actor) {
  const owner = CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER;
  return game.users.filter((u) => !u.isGM && (actor?.ownership?.[u.id] ?? 0) >= owner);
}

/**
 * The roster as this world has it right now: one row per player, with the imported actor (if
 * any) and the players who own it.
 */
export function rosterRows(link) {
  return (link?.players ?? []).map((player) => {
    const actor = findQuestActor(player.characterId);
    const owners = actor ? playerOwners(actor) : [];
    return { player, actor, owners, characterId: player.characterId, hasActor: !!actor, ownerIds: owners.map((u) => u.id) };
  });
}

/** Champions Guild Automation's API when that module is active, else null. */
export function automationApi() {
  const mod = game.modules.get(CGA_ID);
  return mod?.active ? (mod.api ?? {}) : null;
}

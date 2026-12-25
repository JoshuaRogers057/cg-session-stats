/**
 * The decisions of the quest importer and the claim flow, kept free of Foundry so they can be
 * read (and exercised) on their own: who is on the roster, what an import would do, which
 * items are the website's consumables, and whether a player's pick is allowed.
 */

// Champions Guild Automation's flag scope. Written by the website on every exported actor and
// item, whether or not that module is installed.
const CGA_ID = "champions-guild-automation";

/** Ids from the website are numbers; the same id read from a flag or a form is text. */
export function sameId(a, b) {
  return a !== null && a !== undefined && b !== null && b !== undefined && String(a) === String(b);
}

/** The website character an actor (or its raw data) was exported from, or null. */
export function exportCharacterOf(doc) {
  return doc?.flags?.[CGA_ID]?.export?.character ?? null;
}

/**
 * An item the website exported as one of the sign-up's consumables. Never by name or type:
 * gear from the inventory (ammunition, for one) is a "consumable" item too, and stays.
 */
export function isSiteConsumable(item) {
  const flag = item?.flags?.[CGA_ID]?.site;
  if (!flag) return false;
  return flag.kind === "consumable" || (flag.siteConsumableId !== undefined && flag.siteConsumableId !== null);
}

/** Part 2 onward of a series: characters carry on from the last part, so they are not replaced. */
export function isLaterSeriesPart(quest) {
  return Number(quest?.seriesPart) > 1;
}

/** The actors folder: a series shares one, so later parts land beside the first. */
export function folderNameFor(quest) {
  return String(quest?.seriesName || quest?.name || "Champions Guild quest").trim().slice(0, 100);
}

/**
 * What an import does for each player on the roster: "create" a missing character,
 * "replace" one already in the world with a fresh copy, or "skip" it (later series part).
 * @param {object[]} players          The roster (`characterId` on each).
 * @param {Iterable} existingIds      Website character ids already in the world.
 * @param {boolean} laterPart         isLaterSeriesPart(quest)
 */
export function planImport(players, existingIds, laterPart) {
  const have = new Set(Array.from(existingIds ?? [], String));
  return (players ?? []).map((player) => {
    const exists = have.has(String(player.characterId));
    return { player, action: !exists ? "create" : laterPart ? "skip" : "replace" };
  });
}

/** Roster entries whose known Foundry names include this user name: exact, whatever the case. */
export function matchByFoundryName(players, userName) {
  const wanted = String(userName ?? "").trim().toLowerCase();
  if (!wanted) return [];
  return (players ?? []).filter((p) => (p.foundryNames ?? []).some((n) => String(n ?? "").trim().toLowerCase() === wanted));
}

/**
 * The world setting's copy of a quest: what the players' popup and the roster need, and
 * nothing private. Claims made so far are kept when it is the same quest fetched again.
 */
export function snapshotQuest(quest, players, by, previous) {
  const same = previous && sameId(previous.questId, quest.questId);
  return {
    questId: quest.questId,
    name: quest.name ?? "",
    seriesName: quest.seriesName ?? null,
    seriesPart: quest.seriesPart ?? null,
    startsAtUtc: quest.startsAtUtc ?? null,
    by,
    rev: (previous?.rev ?? 0) + 1,
    players: (players ?? []).map((p) => ({
      signupId: p.signupId ?? null,
      userId: p.userId ?? null,
      playerName: p.playerName ?? "",
      characterId: p.characterId,
      characterName: p.characterName ?? "",
      level: p.level ?? null,
      className: p.className ?? "",
      sheetReady: p.sheetReady !== false,
      foundryNames: Array.isArray(p.foundryNames) ? p.foundryNames.map(String) : []
    })),
    claims: same ? { ...(previous.claims ?? {}) } : {},
    declined: same ? { ...(previous.declined ?? {}) } : {},
    noAuto: same ? { ...(previous.noAuto ?? {}) } : {}
  };
}

/**
 * Whether a player's pick may go through. `rows` is the roster as the recording GM sees it
 * right now: [{ characterId, hasActor, ownerIds }], owners being non-GM users.
 * @returns {{ ok: boolean, reason?: string }} reason: "stale" (another quest was prepared
 *   since the popup opened), "gm", "owns" (already has a character here), "unknown" (not on
 *   this roster), "missing" (not imported), "taken".
 */
export function validateClaim({ link, questId, characterId, userId, userIsGM, rows }) {
  if (!link?.questId || !sameId(link.questId, questId)) return { ok: false, reason: "stale" };
  if (userIsGM) return { ok: false, reason: "gm" };
  if ((rows ?? []).some((r) => r.ownerIds.includes(userId))) return { ok: false, reason: "owns" };
  if (characterId === null || characterId === undefined) return { ok: true }; // "I'm not on this list"
  const row = (rows ?? []).find((r) => sameId(r.characterId, characterId));
  if (!row) return { ok: false, reason: "unknown" };
  if (!row.hasActor) return { ok: false, reason: "missing" };
  if (row.ownerIds.length) return { ok: false, reason: "taken" };
  return { ok: true };
}

/** The rows a player may still pick: imported, and owned by no player. */
export function unclaimedRows(rows) {
  return (rows ?? []).filter((r) => r.hasActor && !r.ownerIds.length);
}

/**
 * A character to hand over without asking: exactly one unclaimed roster entry knows this
 * Foundry user name. Two (or none) means the player is asked.
 */
export function autoMatch(link, userName, rows) {
  const free = new Set(unclaimedRows(rows).map((r) => String(r.characterId)));
  const hits = matchByFoundryName(link?.players, userName).filter((p) => free.has(String(p.characterId)));
  return hits.length === 1 ? hits[0] : null;
}

/** "2 Potion of Healing, Scroll of Shield" for a roster row. */
export function consumablesLabel(consumables) {
  return (consumables ?? [])
    .map((c) => (Number(c.quantity) > 1 ? `${c.quantity} ${c.name}` : String(c.name ?? "")))
    .filter(Boolean)
    .join(", ");
}

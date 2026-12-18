import { EVENT_TYPE, MANUAL_SOURCE, NOT_TRACKED, ROLL_VERDICT, HOOK, isRecorder } from "./constants.mjs";
import { relayGmAction } from "./socket.mjs";

/**
 * The queue entry a resolve refers to. Without `expect` (the recorder's own window) the index
 * is exact. With it (relayed from another GM), the entry at that index must still be the one
 * described, else it is looked up by its time and content; null when it is already settled.
 */
function findEntry(events, index, isEntry, expect, sameContent) {
  const at = events[index];
  if (!expect) return isEntry(at) ? at : null;
  const matches = (e) => isEntry(e) && e.t === expect.t && sameContent(e);
  return matches(at) ? at : events.find(matches) ?? null;
}

/**
 * A thin view over SessionStore's events, not a separate list: an HP event is "in the
 * queue" purely by carrying the `q` flag. Resolving just sets its source actor - the
 * aggregator picks it up on its next pass, so there's no separate dealt-total bookkeeping.
 */
export class AttributionQueue {
  constructor(store) {
    this.store = store;
  }

  /**
   * { index, t, targetUuid, dmg, heal, thp }[] - index is the raw index into
   * store.data.events. A single entry can carry more than one kind of change (a manual
   * edit can raise HP and temp HP at once), so all three are reported rather than one
   * collapsed "amount".
   */
  get entries() {
    const events = this.store.data?.events ?? [];
    const out = [];
    events.forEach((e, index) => {
      if (e.e === EVENT_TYPE.HP && e.q) {
        out.push({ index, t: e.t, targetUuid: e.g, dmg: e.dmg ?? 0, heal: e.heal ?? 0, thp: e.thp ?? 0 });
      }
    });
    return out;
  }

  get count() {
    return this.entries.length;
  }

  /**
   * Everyone who could plausibly be the source, grouped for the resolve dropdown.
   *
   * PCs are those who have actually appeared in this session - rolled, or dealt, taken or
   * received something - rather than every character in the world, which on a large world
   * would be an unusable list. NPCs additionally include combatants seen this session, and
   * are collapsed by name to mirror how the report aggregates them: six unlinked goblins
   * are one "Goblin" row, so six entries would be six ways to pick the same row.
   */
  get candidateSources() {
    const data = this.store.data;
    if (!data) return { pcs: [], npcs: [] };

    const pcs = [];
    const npcByName = new Map();

    for (const [uuid, identity] of Object.entries(data.actors ?? {})) {
      if (identity.t === "pc") pcs.push({ uuid, name: identity.n });
      else if (!npcByName.has(identity.n)) npcByName.set(identity.n, { uuid, name: identity.n });
    }
    // Combatants that have not generated an event of their own are still valid sources.
    for (const [uuid, name] of Object.entries(data.meta.npcSeen ?? {})) {
      if (!npcByName.has(name)) npcByName.set(name, { uuid, name });
    }

    const byName = (a, b) => a.name.localeCompare(b.name, game.i18n.lang);
    return { pcs: pcs.sort(byName), npcs: [...npcByName.values()].sort(byName) };
  }

  /**
   * actorUuid may be a real actor UUID or the MANUAL_SOURCE sentinel. GMs only: a player
   * caller (the module API is reachable from any console) simply does nothing. A GM who is
   * not the recorder sends it to the recorder, naming the entry as well as its index, since
   * the recorder's list can be a few seconds ahead of the copy that GM is looking at.
   */
  async resolve(index, actorUuid, expect = null) {
    if (!game.user.isGM) return;
    const events = this.store.data?.events ?? [];
    const isEntry = (e) => e?.e === EVENT_TYPE.HP && e.q;
    if (!isRecorder()) {
      const e = events[index];
      if (isEntry(e)) relayGmAction("attribution", "resolve", index, actorUuid, { t: e.t, g: e.g, dmg: e.dmg, heal: e.heal });
      return;
    }

    const event = findEntry(events, index, isEntry, expect, (e) => e.g === expect.g && e.dmg === expect.dmg && e.heal === expect.heal);
    if (!event) return;

    delete event.q;
    // "Not tracked" voids the event rather than sourcing it: the GM is correcting an HP
    // value, so it should count as neither damage taken nor healing received. Kept in the
    // log (flagged) instead of deleted, so the event record stays a faithful history.
    if (actorUuid === NOT_TRACKED) event.ig = 1;
    else if (actorUuid === MANUAL_SOURCE) event.s = MANUAL_SOURCE;
    else {
      // An NPC picked from the dropdown may only exist in meta.npcSeen so far; register it
      // before crediting, or aggregation finds no identity for it and credits nobody.
      this.store.ensureActorTracked(actorUuid);
      event.s = actorUuid;
    }

    this.store.persist();
    Hooks.callAll(HOOK.QUEUE_CHANGED);
  }

  // --- Unresolved pass/fail ------------------------------------------------

  /**
   * Rolls the system never reported a pass/fail for, flagged with `pq` at ingest.
   * { index, t, actorUuid, category, tag, face, total }[] - total is the d20 plus everything added
   * to it (`b`), or null for rolls recorded before the bonus was captured.
   */
  get rollEntries() {
    const events = this.store.data?.events ?? [];
    const out = [];
    events.forEach((e, index) => {
      if (e.e === EVENT_TYPE.ROLL && e.pq) {
        const face = e.d[e.k];
        out.push({ index, t: e.t, actorUuid: e.a, category: e.c, tag: e.x ?? null, face, total: Number.isFinite(e.b) ? face + e.b : null });
      }
    });
    return out;
  }

  get rollCount() {
    return this.rollEntries.length;
  }

  /** verdict is one of ROLL_VERDICT. IGNORE leaves the roll counted but pass/fail-less. */
  async resolveRoll(index, verdict, expect = null) {
    if (!game.user.isGM) return;
    const events = this.store.data?.events ?? [];
    const isEntry = (e) => e?.e === EVENT_TYPE.ROLL && e.pq;
    if (!isRecorder()) {
      const e = events[index];
      if (isEntry(e)) relayGmAction("attribution", "resolveRoll", index, verdict, { t: e.t, a: e.a, d: JSON.stringify(e.d) });
      return;
    }

    const event = findEntry(events, index, isEntry, expect, (e) => e.a === expect.a && JSON.stringify(e.d) === expect.d);
    if (!event) return;

    delete event.pq;
    if (verdict === ROLL_VERDICT.PASS) event.p = true;
    else if (verdict === ROLL_VERDICT.FAIL) event.p = false;
    else event.p = null; // explicitly dismissed - stays out of passes and fails alike

    this.store.persist();
    Hooks.callAll(HOOK.QUEUE_CHANGED);
  }
}

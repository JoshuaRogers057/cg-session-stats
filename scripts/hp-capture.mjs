import { EVENT_TYPE, HOOK, debugLog, isRecorder } from "./constants.mjs";
import { resolveAttributedActor } from "./actor-resolve.mjs";

// An undo (HP put back exactly as it was before a hit) only counts within this long of the hit,
// and only for the last few hits in a row on the same actor.
const UNDO_WINDOW_MS = 30 * 60 * 1000;
const UNDO_MAX_HITS = 10;

// A hit die or damage application waits this long for the actor update it announces. dnd5e
// makes that update straight after its hook, so anything older is stale.
const PENDING_MS = 5000;

// The note the editing client attaches to an HP update for the recorder (see #annotate):
// options[BEFORE_KEY] = [[actorUuid, hp, temp, hitDie, sourceUuid], ...]. A list, not an
// object keyed by uuid, because one update operation can carry several actors and uuids
// contain dots.
const BEFORE_KEY = "cgssBefore";

/**
 * HP is captured from the actual `updateActor` that changes it, on the recorder only.
 *
 * This is deliberately the single source. Midi's `workflow.damageList` describes what it
 * intends to apply, not what happened: it is rebuilt per damage-selector (so an activity
 * with a secondary damage roll leaves only those entries behind), it is empty when nothing
 * was targeted, it contains entries for attacks that missed, and several application
 * routes never populate it at all. Reading it produced phantom damage on misses and lost
 * healing outright.
 *
 * Every Midi-driven application - auto-apply, the GM damage card, the damage tray - instead
 * calls `actor.update()` with `options.midi.sourceActorUuid` naming the attacker or healer,
 * and the recorder sees every actor update, so it always sees both the real HP change and
 * its source. Anything arriving without that (a token HP-bar edit, a trap, a macro using
 * the legacy apply path) genuinely has no source and goes to the attribution queue.
 *
 * Only the client making an update sees the HP from before it (`preUpdateActor` runs there
 * alone), and only that client sees a hit die being rolled or dnd5e's own damage application.
 * So that client notes all three on the update's options (#annotate), which travel with the
 * update to every client, the recorder included.
 */
export class HPCapture {
  #store;
  #lastKnownHP = new Map(); // actorUuid -> { hp, temp }, recorder only, reset each session
  // actorUuid -> recent hits in a row, oldest first: { beforeHP, beforeTemp, sourceUuid, at,
  // dmg, alt }. Lets an undo (HP put back exactly as it was) be told apart from healing.
  #recentHits = new Map();
  // On the client making the change: actorUuid -> time a hit die was rolled for it, and
  // actorUuid -> { sourceUuid, at } for a damage application dnd5e is about to make.
  #pendingHitDie = new Map();
  #pendingSource = new Map();

  constructor(store) {
    this.#store = store;
    Hooks.on(HOOK.SESSION_STARTED, () => this.#resetRecorderState());
  }

  registerHooks() {
    // Every client: these only fire where the change is made.
    Hooks.on("dnd5e.rollHitDieV2", (rolls, { subject }) => {
      if (subject?.uuid) this.#pendingHitDie.set(subject.uuid, Date.now());
    });
    Hooks.on("dnd5e.preApplyDamage", (actor, amount, updates, options) => this.#onPreApplyDamage(actor, options));
    Hooks.on("preUpdateActor", (actor, changes, options) => this.#annotate(actor, changes, options));
    // Every client sees the update itself; only the recorder records it.
    Hooks.on("updateActor", (actor, changes, options) => {
      if (isRecorder()) this.#onUpdateActor(actor, changes, options);
    });
  }

  #resetRecorderState() {
    this.#lastKnownHP.clear();
    this.#recentHits.clear();
  }

  /**
   * dnd5e's applyDamage (used by Midi's damage-card multiplier buttons, among others) makes
   * its update with none of the options it was given, so Midi's `options.midi` naming the
   * attacker is lost on the way. Kept here for #annotate to put back on the update.
   */
  #onPreApplyDamage(actor, options) {
    const sourceUuid = options?.midi?.sourceActorUuid;
    if (actor?.uuid && typeof sourceUuid === "string" && sourceUuid) {
      this.#pendingSource.set(actor.uuid, { sourceUuid, at: Date.now() });
    }
  }

  /**
   * Runs on the client making the update, before it is sent. Notes the HP and temp HP from
   * before it, whether it is a hit die's healing, and the attacker dnd5e dropped, for the
   * recorder to read off the update. Without the before value, an actor's first HP change
   * that the recorder didn't make itself (a player typing their HP, healing from the chat
   * tray) would have nothing to diff against and be lost.
   */
  #annotate(actor, changes, options) {
    const now = Date.now();
    const hitDieAt = this.#pendingHitDie.get(actor.uuid);
    this.#pendingHitDie.delete(actor.uuid);
    const source = this.#pendingSource.get(actor.uuid);
    this.#pendingSource.delete(actor.uuid);
    if (!touchesHP(changes) || !options) return;

    const hp = actor.system?.attributes?.hp;
    if (!hp) return;
    const hitDie = hitDieAt !== undefined && now - hitDieAt < PENDING_MS ? 1 : 0;
    const sourceUuid = source && now - source.at < PENDING_MS ? source.sourceUuid : null;
    const list = Array.isArray(options[BEFORE_KEY]) ? options[BEFORE_KEY] : [];
    list.push([actor.uuid, hp.value, hp.temp ?? 0, hitDie, sourceUuid]);
    options[BEFORE_KEY] = list;
  }

  #onUpdateActor(actor, changes, options) {
    if (!touchesHP(changes)) return;

    const newHP = actor.system.attributes.hp.value;
    const newTemp = actor.system.attributes.hp.temp ?? 0;
    const note = Array.isArray(options?.[BEFORE_KEY]) ? options[BEFORE_KEY].find((n) => n?.[0] === actor.uuid) : null;
    // The editing client's note is the true "before"; the last value seen here is the
    // fallback for an update that carries none (made by a client without this module).
    const prev = note && Number.isFinite(note[1]) ? { hp: note[1], temp: Number.isFinite(note[2]) ? note[2] : 0 } : this.#lastKnownHP.get(actor.uuid);
    // The baseline has to track reality even for changes deliberately not recorded below,
    // or the next genuine change diffs against a stale value and reports a nonsense amount
    // (e.g. a long rest healing 50 would make the following 10 damage look like +40 heal).
    this.#lastKnownHP.set(actor.uuid, { hp: newHP, temp: newTemp });

    if (options.isRest) return void this.#recentHits.delete(actor.uuid); // rest HP restoration excluded entirely, per brief
    if (!prev) return; // nothing to diff against
    if (note?.[3]) return void this.#recentHits.delete(actor.uuid); // hit-die heal, excluded per brief

    const deltaHP = newHP - prev.hp;
    const deltaTemp = newTemp - prev.temp;
    if (deltaHP === 0 && deltaTemp === 0) return;

    // Losing temp HP is damage absorbed, so it counts as damage taken the same way HP loss
    // does - otherwise a hit soaked entirely by temp vanishes from the stats.
    let dmg = 0, heal = 0, thp = 0;
    if (deltaHP < 0) dmg = -deltaHP;
    else if (deltaHP > 0) heal = deltaHP;
    if (deltaTemp > 0) thp = deltaTemp;
    else if (deltaTemp < 0) dmg += -deltaTemp;
    if (dmg === 0 && heal === 0 && thp === 0) return;

    const target = resolveAttributedActor(actor);
    const source = this.#resolveSource(options?.midi?.sourceActorUuid ?? note?.[4]);
    const otherBody = target.uuid !== actor.uuid;

    // An undo is not healing. Midi's reverse button (and its workflow undo) puts the old HP
    // back with no flag saying so - the reverse even names the attacker as the source - so
    // it is recognised by its shape: the very next HP change after one or more hits returns
    // HP and temp HP exactly to what they were before one of those hits. Those hits are taken
    // back instead (a teammate hit by mistake and undone counts for nothing either way).
    const hits = this.#recentHits.get(actor.uuid) ?? [];
    if (dmg === 0 && (heal > 0 || thp > 0)) {
      const undone = this.#matchUndo(hits, newHP, newTemp, source);
      if (undone > 0) {
        this.#recentHits.delete(actor.uuid);
        debugLog("Damage undone", { target: actor.name, hits: undone });
        this.#store.undoRecentDamage(target.uuid, hits.slice(-undone).map((h) => ({ dmg: h.dmg, alt: h.alt })));
        return;
      }
    }
    if (dmg > 0 && heal === 0 && thp === 0) {
      hits.push({ beforeHP: prev.hp, beforeTemp: prev.temp, sourceUuid: source?.uuid ?? null, at: Date.now(), dmg, alt: otherBody });
      this.#recentHits.set(actor.uuid, hits.slice(-UNDO_MAX_HITS));
    } else {
      this.#recentHits.delete(actor.uuid); // any other change breaks the run
    }

    debugLog("HP change", {
      target: actor.name,
      source: source?.name ?? "(unattributed)",
      dmg,
      heal,
      thp
    });

    this.#store.recordEvent(EVENT_TYPE.HP, {
      targetUuid: target.uuid,
      sourceUuid: source?.uuid ?? null,
      needsAttribution: !source && (dmg > 0 || heal > 0 || thp > 0),
      dmg,
      heal,
      thp,
      // "pvp" means same side, self included: excluded from the dealer's damage-dealt total
      // but still counted as damage taken, per the brief's friendly-fire rule.
      pvp: dmg > 0 && !!source && sameSide(source, target),
      downed: dmg > 0 && prev.hp > 0 && newHP === 0,
      // Where HP stands afterwards, so the website can follow it through a fight.
      hpAfter: newHP,
      tempAfter: newTemp,
      maxAfter: actor.system.attributes.hp.max,
      // A wild shape or summon credited to its owner: these numbers are the other body's.
      otherBody
    });
  }

  /**
   * How many of the most recent hits this change undoes: the newest hit whose "before" HP and
   * temp HP the actor is now back at exactly, counting it and every hit after it. 0 when it
   * isn't an undo. A named source must be that hit's attacker (an undo names the attacker,
   * real healing names the healer); an unnamed one (Midi's workflow undo, an HP-bar fix)
   * matches any hit. Hits older than UNDO_WINDOW_MS no longer count.
   */
  #matchUndo(hits, newHP, newTemp, source) {
    const now = Date.now();
    for (let i = hits.length - 1; i >= 0; i--) {
      const h = hits[i];
      if (now - h.at > UNDO_WINDOW_MS) break;
      if (h.beforeHP !== newHP || h.beforeTemp !== newTemp) continue;
      if (source && h.sourceUuid !== source.uuid) return 0;
      return hits.length - i;
    }
    return 0;
  }

  /** The attacker or healer Midi named for the update, rolled up to summoner/base actor. */
  #resolveSource(uuid) {
    if (!uuid || typeof uuid !== "string") return null;
    const actor = fromUuidSync(uuid);
    if (!(actor instanceof Actor)) return null;
    return resolveAttributedActor(actor);
  }
}

function touchesHP(changes) {
  return (
    foundry.utils.hasProperty(changes, "system.attributes.hp.value") ||
    foundry.utils.hasProperty(changes, "system.attributes.hp.temp")
  );
}

/** Disposition lives on tokens; fall back to the prototype for actors with none placed. */
function dispositionOf(actor) {
  const placed = actor?.getActiveTokens?.(false, true) ?? [];
  const fromToken = placed[0]?.disposition ?? placed[0]?.document?.disposition;
  return Number.isFinite(fromToken) ? fromToken : actor?.prototypeToken?.disposition;
}

function sameSide(source, target) {
  if (source.uuid === target.uuid) return true; // self-damage follows the friendly-fire rule
  const a = dispositionOf(source);
  const b = dispositionOf(target);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return a * b > 0;
}

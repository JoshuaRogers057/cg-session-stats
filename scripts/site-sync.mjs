import { MODULE_ID, SETTING, HOOK, debugLog, isRecorder } from "./constants.mjs";
import { site, SiteError } from "./site-client.mjs";
import { sameId } from "./quest-logic.mjs";

const TICK_MS = 60 * 1000;
// A call the website still has not taken after this long is about a session long over.
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_QUEUED = 50;
// A claim waits this long before the website hears of it, so a wrong pick the GM undoes
// straight away never teaches the website a wrong Foundry name.
export const CLAIM_HOLD_MS = 2 * 60 * 1000;

/**
 * Whether this client is the one that talks to the website for a call. Only a browser where
 * a DM connected holds a token, and with two GMs logged in that need not be the recorder: so
 * the GM who linked the quest (`by`) sends while they are here, and the recorder otherwise.
 * Every call is safe to repeat, so a rare double send does no harm.
 */
export function isSiteWorker(by) {
  if (!game.user?.isGM || !site.ready) return false;
  const linker = by ? game.users.get(by) : null;
  if (linker?.active && linker.isGM) return linker.isSelf;
  return isRecorder();
}

/**
 * Keeps the website in step with the session, and never the other way round: recording
 * starts, runs and ends whether or not the website answers.
 *
 * - Start and end of a session linked to a quest, and each claim, are queued in a world
 *   setting and sent in order. What cannot be sent now is tried again once a minute and at
 *   the next login. The website treats a repeated start or end as the same one.
 * - While a linked session records, the website is asked for its state once a minute and at
 *   load. If it says the session has ended (the DM pressed "End it now" there, or it timed
 *   out), the local session ends through the normal path, so its stats are still uploaded.
 */
export class SiteSync {
  #store;
  #sending = false;
  #sendAgain = false;
  #checking = false;
  #warned = new Set();
  #lock = Promise.resolve();

  constructor(store) {
    this.#store = store;
  }

  registerHooks() {
    if (!game.user.isGM) return;
    // These two only fire on the recorder, which is the one that queues.
    Hooks.on(HOOK.SESSION_STARTED, () => this.#onSession("start"));
    Hooks.on(HOOK.SESSION_ENDED, () => this.#onSession("end"));
    // Another GM queued something, or this browser just connected to the website.
    Hooks.on(HOOK.SITE_QUEUE_CHANGED, () => this.flush());
    Hooks.on(HOOK.SITE_CHANGED, () => this.#tick());
    this.#tick();
    setInterval(() => this.#tick(), TICK_MS);
  }

  #onSession(kind) {
    const meta = this.#store.data?.meta;
    const quest = meta?.quest;
    if (quest?.id === undefined || quest?.id === null || !isRecorder()) return;
    this.enqueue({ kind, questId: quest.id, body: { foundrySessionId: meta.id }, by: quest.by ?? null });
  }

  /** Reports a claim (characterId null: "not on this list") once CLAIM_HOLD_MS has passed. */
  queueClaim(link, user, characterId) {
    return this.enqueue({
      kind: "claim",
      questId: link.questId,
      body: { foundryUserId: user.id, foundryUserName: user.name, characterId: characterId ?? null },
      by: link.by ?? null,
      after: Date.now() + CLAIM_HOLD_MS
    });
  }

  /** Takes back a claim the website has not heard of yet (the GM pressed Undo). */
  cancelClaim(questId, foundryUserId) {
    return this.#change((items) => items.filter((i) => !(i.kind === "claim" && sameId(i.questId, questId) && i.body?.foundryUserId === foundryUserId)));
  }

  /** Any GM client may queue; the site worker sends. Never throws. */
  async enqueue(item) {
    if (!game.user.isGM) return;
    const entry = { id: foundry.utils.randomID(), at: Date.now(), ...item };
    try {
      await this.#change((items) => {
        // A newer claim by the same user on the same quest replaces the one still waiting.
        const kept = entry.kind === "claim" ? items.filter((i) => !(i.kind === "claim" && sameId(i.questId, entry.questId) && i.body?.foundryUserId === entry.body.foundryUserId)) : items;
        return [...kept, entry].slice(-MAX_QUEUED);
      });
    } catch (err) {
      console.error(`${MODULE_ID} | Could not queue a call to the website`, err);
      return;
    }
    this.flush();
  }

  #items() {
    const items = game.settings.get(MODULE_ID, SETTING.SITE_QUEUE)?.items;
    return Array.isArray(items) ? items : [];
  }

  /** Reads the queue as saved, changes it, saves it; one change at a time on this client. */
  #change(change) {
    const run = this.#lock.then(() => {
      const before = this.#items();
      const after = change(before);
      if (after.length === before.length && after.every((item, i) => item === before[i])) return null;
      return game.settings.set(MODULE_ID, SETTING.SITE_QUEUE, { items: after });
    });
    this.#lock = run.catch(() => {});
    return run;
  }

  #remove(entry) {
    return this.#change((items) => items.filter((i) => i.id !== entry.id));
  }

  /**
   * Sends what this client is the worker for, oldest first. A call the website cannot take
   * right now ends the round, so a start is never overtaken by its own end. A call it will
   * never take is dropped, and the GM is told once.
   */
  async flush() {
    if (!game.user.isGM || !site.ready) return;
    if (this.#sending) {
      this.#sendAgain = true;
      return;
    }
    this.#sending = true;
    try {
      const tried = new Set();
      const held = new Set(); // quests whose start is waiting for the website's two-hour window
      for (;;) {
        const now = Date.now();
        const entry = this.#items().find((i) => !tried.has(i.id) && isSiteWorker(i.by) && (!i.after || now >= i.after) && !(i.kind !== "claim" && held.has(String(i.questId))));
        if (!entry) break;
        tried.add(entry.id);
        if (now - (entry.at ?? now) > MAX_AGE_MS) {
          await this.#remove(entry);
          continue;
        }
        try {
          await this.#send(entry);
          await this.#remove(entry);
          debugLog("Told the website", entry.kind, entry.questId);
        } catch (err) {
          if (!(err instanceof SiteError)) {
            console.error(`${MODULE_ID} | Telling the website about "${entry.kind}" failed`, err);
            return;
          }
          if (err.kind === "unauthorized" || err.kind === "not-connected") {
            this.#warnOnce("reconnect", game.i18n.localize("CGSS.Site.Reconnect"));
            return;
          }
          if (err.temporary) {
            // Kept, and tried again each minute. "Too early" has the website's own sentence.
            if (entry.kind === "start") {
              this.#warnOnce(`start-${entry.id}`, err.code === "too_early" ? game.i18n.format("CGSS.Site.StartEarly", { reason: err.message }) : game.i18n.localize("CGSS.Site.StartLater"));
            }
            if (err.code !== "too_early") return;
            // The website is there, it just will not open this session yet: let claims behind
            // it through. If the session has already ended here, its start and end are both
            // moot (the website ignores an end for a session it never saw start).
            const sessionId = entry.body?.foundrySessionId;
            const end = this.#items().find((i) => i.kind === "end" && sameId(i.questId, entry.questId) && i.body?.foundrySessionId === sessionId);
            if (end) {
              tried.add(end.id);
              await this.#remove(entry);
              await this.#remove(end);
            } else {
              // Its own end must not overtake it later in this round.
              held.add(String(entry.questId));
            }
            continue;
          }
          // Refused for good (not this quest's DM, the quest is gone, not approved).
          console.warn(`${MODULE_ID} | The website refused "${entry.kind}" for quest ${entry.questId}: ${err.message}`);
          if (entry.kind !== "claim") {
            this.#warnOnce(`refused-${entry.id}`, game.i18n.format("CGSS.Site.Refused", { what: game.i18n.localize(`CGSS.Site.Kind.${entry.kind}`), reason: err.message }));
          }
          await this.#remove(entry);
        }
      }
    } finally {
      this.#sending = false;
      if (this.#sendAgain) {
        this.#sendAgain = false;
        this.flush();
      }
    }
  }

  #send(entry) {
    if (entry.kind === "start") return site.sessionStart(entry.questId, entry.body?.foundrySessionId);
    if (entry.kind === "end") return site.sessionEnd(entry.questId, entry.body?.foundrySessionId);
    if (entry.kind === "claim") return site.claim(entry.questId, entry.body ?? {});
    return Promise.resolve(); // an entry from a newer version: let it go
  }

  /** Each warning once per login: the retries are automatic, so repeating it is just noise. */
  #warnOnce(key, message) {
    if (this.#warned.has(key)) return;
    this.#warned.add(key);
    ui.notifications.warn(message);
  }

  async #tick() {
    try {
      await this.flush();
      await this.#checkState();
    } catch (err) {
      console.error(`${MODULE_ID} | Website check failed`, err);
    }
  }

  /**
   * Ends the local session when the website says the quest's session is over. Skipped while
   * our own start is still waiting to be sent: until then the website's answer is about some
   * earlier session of the same quest, not this one.
   */
  async #checkState() {
    if (this.#checking || !this.#store.isRecording) return;
    const meta = this.#store.data?.meta;
    const quest = meta?.quest;
    if (quest?.id === undefined || quest?.id === null || !isSiteWorker(quest.by)) return;
    if (this.#items().some((i) => i.kind === "start" && sameId(i.questId, quest.id))) return;

    this.#checking = true;
    try {
      const state = await site.sessionState(quest.id);
      if (!shouldEndLocal(state, meta.start)) return;
      // The answer took a moment: only act if it is still the same session, still recording.
      if (!this.#store.isRecording || this.#store.data?.meta?.id !== meta.id) return;
      debugLog("The website says the session has ended", state);
      this.#store.endSession(); // the normal end: relayed to the recorder, and uploaded
      ui.notifications.info(game.i18n.format("CGSS.Site.EndedThere", { name: meta.name }), { permanent: true });
    } catch (err) {
      // Never a reason to stop recording; the next minute asks again.
      debugLog("Session state check failed", err);
    } finally {
      this.#checking = false;
    }
  }
}

/**
 * The website's state means "this session is over" when it says ended, the end was made on
 * the website's side (its "End session" / "End it now", the close-out, the 12-hour limit),
 * and it is not older than the local session.
 *
 * An end that came from Foundry is never a reason: it is either this session's own (already
 * ended here) or an earlier session of the same quest. The website ignores an `end` whose
 * session id is not its current one, so a late end from an earlier session cannot end this
 * one there either.
 * @param {object} state        The website's { state, endedAtUtc, endedBy }.
 * @param {number} startedAt    Local session start, epoch seconds.
 */
export function shouldEndLocal(state, startedAt) {
  if (state?.state !== "ended" || state.endedBy === "foundry") return false;
  const ended = Date.parse(state.endedAtUtc ?? "");
  if (!Number.isFinite(ended)) return true;
  return ended / 1000 >= (startedAt ?? 0);
}

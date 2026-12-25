import { MODULE_ID, SETTING, HOOK, UPLOAD_URL, UPLOAD_KEY, UPLOAD_SCHEMA, debugLog, isRecorder } from "./constants.mjs";

const RETRY_INTERVAL_MS = 30 * 60 * 1000;
// Each queued item is a whole raw session (a few hundred KB at most), kept in a world
// setting, so the queue stays short. In practice it holds one session for a few seconds.
const MAX_QUEUED = 10;

// What #post reports when a session did not go through.
const OFFLINE = "offline";
const REJECTED = "rejected";

/**
 * Sends every finished session to the Champions Guild website for balance research, with
 * nothing for the GM to set up: no sign-in, no account, no address or key to paste. The
 * website keeps the raw session and builds every table from it (admins only), so new
 * measures can be worked out later from sessions already sent.
 *
 * A session ends, it is queued, and the queue is sent. The queue lives in a world setting,
 * so a session that ended with the internet down - or by auto-end while the GM was logged
 * out - is not lost: it goes out on the next login, or within half an hour while the GM
 * stays connected. The website replaces a session it already has, so a retry after a reply
 * that never arrived is harmless. Anything left in the queue from 0.6 (tables for the old
 * Google Sheets receiver) is refused by the website and dropped.
 *
 * The GM is told once, the first time this runs in a world, and can turn it off in the
 * module settings.
 */
export class StatsUploader {
  #store;
  #sending = false;
  #sendAgain = false;
  #warned = false;
  // Every change to the queue setting runs after the previous one has been saved, so a
  // session queued while a send is finishing can't be overwritten by the send's own save.
  #queueLock = Promise.resolve();

  constructor(store) {
    this.#store = store;
  }

  registerHooks() {
    if (!game.user.isGM || !UPLOAD_URL) return;
    // SESSION_ENDED only fires on the recorder, which is the only GM that sends.
    Hooks.on(HOOK.SESSION_ENDED, () => this.#onSessionEnded());
    this.#showNoticeOnce();
    this.#send();
    setInterval(() => this.#send(), RETRY_INTERVAL_MS);
  }

  get #enabled() {
    return !!UPLOAD_URL && isRecorder() && game.settings.get(MODULE_ID, SETTING.SHARE_STATS);
  }

  async #onSessionEnded() {
    if (!this.#enabled) return;
    const payload = this.#buildPayload();
    if (!payload) return;

    // Replaces any earlier copy of the same session rather than queueing it twice.
    await this.#changeQueue((queue) => [...queue.filter((p) => p.sessionId !== payload.sessionId), payload].slice(-MAX_QUEUED));
    await this.#send();
  }

  #buildPayload() {
    const meta = this.#store.data?.meta;
    if (!meta) return null;
    // Sessions started before 0.6 have no id; give one so the website can still dedupe.
    meta.id ??= foundry.utils.randomID();
    return {
      key: UPLOAD_KEY,
      schema: UPLOAD_SCHEMA,
      sessionId: meta.id,
      moduleVersion: game.modules.get(MODULE_ID)?.version ?? "",
      world: { id: game.world.id, title: game.world.title },
      server: window.location.host,
      // Sessions started before 0.7 have no GM or guild flag of their own.
      gm: meta.gm ?? { id: game.user.id, name: game.user.name },
      guildGame: meta.cg === undefined ? null : !!meta.cg,
      // The guild quest picked on the start dialog (0.10). With it the website links the
      // session to that quest directly instead of working out which quest it was.
      ...(meta.quest?.id !== undefined && meta.quest?.id !== null ? { questId: meta.quest.id } : {}),
      // A copy, so later edits to the live session (attributions settled after it ended)
      // don't change what is queued; resending after such edits is a later session-end.
      session: foundry.utils.deepClone(this.#store.data)
    };
  }

  #queue() {
    // Only this version's payloads: one left over from 0.6 (tables for Google Sheets, no
    // key) would be refused for its missing key and retried forever, holding up the rest.
    return (game.settings.get(MODULE_ID, SETTING.UPLOAD_QUEUE)?.items ?? []).filter((p) => p?.schema === UPLOAD_SCHEMA);
  }

  /** Reads the queue as saved, changes it, saves it; one change at a time (see #queueLock). */
  #changeQueue(change) {
    const run = this.#queueLock.then(() => game.settings.set(MODULE_ID, SETTING.UPLOAD_QUEUE, { items: change(this.#queue()) }));
    this.#queueLock = run.catch(() => {});
    return run;
  }

  /**
   * Sends the queue oldest first. A network failure stops the round (nothing will get
   * through, and order is kept for the next try). A session the website answered with an
   * error it didn't explain (a proxy's 413 or 500 page) stays queued for the next round, but
   * the sessions behind it still go now, so one bad session can't hold back every later one.
   */
  async #send() {
    if (!this.#enabled) return;
    // A session queued while a send is under way (auto-end at login does exactly this) goes
    // out as soon as that send finishes, not half an hour later.
    if (this.#sending) {
      this.#sendAgain = true;
      return;
    }
    this.#sending = true;
    try {
      const tried = new Set();
      for (;;) {
        const payload = this.#queue().find((p) => !tried.has(p.sessionId));
        if (!payload) break;
        tried.add(payload.sessionId);
        const outcome = await this.#post(payload);
        if (outcome === OFFLINE) {
          this.#warnOnce();
          return;
        }
        if (outcome === REJECTED) {
          this.#warnOnce();
          continue;
        }
        await this.#changeQueue((queue) => queue.filter((p) => p.sessionId !== payload.sessionId));
        debugLog("Upload finished", payload.sessionId, outcome);

        // Safely filed elsewhere, so starting the next session needn't warn about it. A
        // dropped session was not filed, so it still counts as unexported.
        const meta = this.#store.data?.meta;
        if (outcome === "sent" && meta?.id === payload.sessionId && !this.#store.isRecording) this.#store.markExported();
      }
    } finally {
      this.#sending = false;
      if (this.#sendAgain) {
        this.#sendAgain = false;
        this.#send();
      }
    }
  }

  /**
   * "sent"; "dropped" (the receiver will never take it); REJECTED (it answered with an
   * error, try this one again later); or OFFLINE (no answer at all).
   */
  async #post(payload) {
    try {
      // text/plain keeps this a "simple" request with no CORS preflight (the key travels in
      // the body for the same reason). The body is still JSON.
      const response = await fetch(UPLOAD_URL, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify(payload),
        redirect: "follow"
      });
      // The website explains refusals in the body, so it is read whatever the status: a
      // 400 with `drop` is final, while a 401 (key) or 429 (too many) is worth retrying.
      const result = await response.json().catch(() => null);
      if (response.ok && result?.ok) return "sent";
      // A session the receiver will never accept is dropped, not retried: left at the head
      // of the queue it would hold back every session after it, forever.
      if (result?.drop) {
        console.warn(`${MODULE_ID} | Receiver refused session ${payload.sessionId}: ${result.error}`);
        return "dropped";
      }
      debugLog("Upload rejected", result);
      return REJECTED;
    } catch (err) {
      debugLog("Upload failed", err);
      return OFFLINE;
    }
  }

  /** Once per login: the next attempts are automatic, so saying it again is just noise. */
  #warnOnce() {
    if (this.#warned) return;
    this.#warned = true;
    ui.notifications.warn(game.i18n.localize("CGSS.Share.Failed"));
  }

  async #showNoticeOnce() {
    if (game.settings.get(MODULE_ID, SETTING.SHARE_NOTICE_SHOWN)) return;
    if (!game.settings.get(MODULE_ID, SETTING.SHARE_STATS)) return;
    await game.settings.set(MODULE_ID, SETTING.SHARE_NOTICE_SHOWN, true);

    // A notice, not a choice: turning sharing off lives in the module settings, as it says.
    await foundry.applications.api.DialogV2.prompt({
      window: { title: game.i18n.localize("CGSS.Share.Title"), icon: "fa-solid fa-chart-column" },
      content: `<p>${game.i18n.localize("CGSS.Share.Body")}</p><p>${game.i18n.localize("CGSS.Share.Detail")}</p>`,
      ok: { icon: "fa-solid fa-check", label: game.i18n.localize("CGSS.Share.Ok") },
      rejectClose: false
    });
  }
}

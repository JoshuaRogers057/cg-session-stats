import { MODULE_ID, MODULE_TITLE, HOOK, debugLog, isRecorder } from "./constants.mjs";
import { claimHello, claimPick, claimGm } from "./socket.mjs";
import { getLink, updateLink, rosterRows } from "./quest-link.mjs";
import { sameId, validateClaim, unclaimedRows, autoMatch } from "./quest-logic.mjs";

const RETRY_MS = 30 * 1000;
const esc = (text) => foundry.utils.escapeHTML(String(text ?? ""));

/**
 * Players claiming their quest character.
 *
 * A player who joins a world with a prepared quest and owns none of its characters asks the
 * recording GM which one is theirs. The GM's client answers from what it sees - players
 * cannot be trusted to judge, and may not see every actor:
 *   1. their Foundry name is one the website already knows for a player on the roster: that
 *      character is handed over quietly, and the GM is told;
 *   2. otherwise the player gets "Which of these is you?" with the unclaimed characters and
 *      "I'm not on this list".
 * The pick comes back over socketlib, is checked again (two players can pick the same row in
 * the same second: the first one in wins, the second is shown the list again), and is applied:
 * Owner on the actor, the user's assigned character when they have none, a whisper to the
 * GMs with an Undo, and a report to the website (from a GM's client: only it has the token).
 *
 * Every change runs on the recorder, one at a time, so nothing crosses.
 */
export class Claims {
  #siteSync;
  #lock = Promise.resolve();
  // Player side.
  #dialog = null;
  #shownKey = null;
  #dismissedKey = null;
  #needsRetry = false;
  #asking = false;
  #askAgain = false;
  #askTimer = null;

  constructor(siteSync) {
    this.#siteSync = siteSync;
  }

  registerHooks() {
    if (game.user.isGM) {
      // v13+ hands this hook the message's HTMLElement.
      Hooks.on("renderChatMessageHTML", (message, html) => this.#bindUndo(message, html));
      return;
    }
    // A new quest, an import, another player's pick, a GM's undo: each bumps the link's rev.
    Hooks.on(HOOK.QUEST_CHANGED, () => this.#askSoon(500));
    // Nobody could answer earlier; a GM just arrived. Their client needs a moment to load.
    Hooks.on("userConnected", (user, connected) => {
      if (connected && user?.isGM) this.#askSoon(5000);
    });
    setInterval(() => {
      if (this.#needsRetry) this.#ask();
    }, RETRY_MS);
    this.#askSoon(1500);
  }

  // --- Recorder side -------------------------------------------------------------------

  #serial(fn) {
    const run = this.#lock.then(fn);
    this.#lock = run.catch(() => {});
    return run;
  }

  /** A player's "which character is mine?". `userId` is the sender as socketlib reports it. */
  hello(userId) {
    return this.#serial(() => this.#hello(userId, { auto: true })).catch((err) => {
      console.error(`${MODULE_ID} | Answering a claim request failed`, err);
      return { status: "retry" };
    });
  }

  async #hello(userId, { auto }) {
    if (!isRecorder()) return { status: "retry" };
    const user = game.users.get(userId);
    const link = getLink();
    if (!user || user.isGM || !link) return { status: "none" };

    const rows = rosterRows(link);
    if (rows.some((r) => r.ownerIds.includes(userId))) return { status: "owned" };
    if (link.declined?.[userId]) return { status: "none" };

    if (auto && !link.noAuto?.[userId]) {
      const player = autoMatch(link, user.name, rows);
      if (player) {
        const row = rows.find((r) => sameId(r.characterId, player.characterId));
        await this.#apply(link, user, row, { auto: true });
        return { status: "assigned", character: player.characterName };
      }
    }

    const options = unclaimedRows(rows).map((r) => ({
      characterId: String(r.characterId),
      player: r.player.playerName,
      character: r.player.characterName
    }));
    if (!options.length) return { status: "none" };
    return { status: "offer", questId: link.questId, questName: link.name, options };
  }

  /** A player's answer. Checked here against the quest, whatever the message claims. */
  pick(userId, payload) {
    return this.#serial(() => this.#pick(userId, payload)).catch((err) => {
      console.error(`${MODULE_ID} | Applying a claim failed`, err);
      return { ok: false, reason: "retry" };
    });
  }

  async #pick(userId, payload) {
    if (!isRecorder()) return { ok: false, reason: "retry" };
    const user = game.users.get(userId);
    const link = getLink();
    if (!user || !link) return { ok: false, reason: "stale" };
    const questId = payload?.questId;
    const characterId = payload?.characterId ?? null;

    const rows = rosterRows(link);
    const verdict = validateClaim({ link, questId, characterId, userId, userIsGM: user.isGM, rows });
    if (!verdict.ok) {
      debugLog("Refused a claim", user.name, characterId, verdict.reason);
      // Send the list as it stands now, so the popup can come straight back.
      return { ok: false, reason: verdict.reason, offer: await this.#hello(userId, { auto: false }) };
    }

    if (characterId === null) {
      await updateLink((l) => {
        l.declined[userId] = true;
      });
      await this.#whisper(game.i18n.format("CGSS.Claim.GmDeclined", { user: esc(user.name), quest: esc(link.name) }), { userId, questId: link.questId });
      this.#siteSync.queueClaim(link, user, null);
      return { ok: true, status: "declined" };
    }

    const row = rows.find((r) => sameId(r.characterId, characterId));
    await this.#apply(link, user, row, { auto: false });
    return { ok: true, status: "assigned", character: row.player.characterName };
  }

  /** Owner, assigned character, the record for Undo, the whisper, the website. */
  async #apply(link, user, row, { auto, quiet = false }) {
    const actor = row.actor;
    await actor.update({ [`ownership.${user.id}`]: CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER });
    let setCharacter = false;
    if (!user.character) {
      await user.update({ character: actor.id });
      setCharacter = true;
    }
    await updateLink((l) => {
      l.claims[user.id] = { characterId: row.characterId, actorId: actor.id, setCharacter, auto: !!auto };
      delete l.declined[user.id];
    });
    if (!quiet) {
      const key = auto ? "CGSS.Claim.GmAuto" : "CGSS.Claim.GmPicked";
      await this.#whisper(
        game.i18n.format(key, { user: esc(user.name), character: esc(actor.name), player: esc(row.player.playerName) }),
        { userId: user.id, questId: link.questId }
      );
    }
    this.#siteSync.queueClaim(link, user, row.characterId);
  }

  /** Takes a character away from a player again. */
  async #release(user, actor, { setCharacter = true } = {}) {
    if (actor && (actor.ownership?.[user.id] ?? 0) > 0) await actor.update({ [`ownership.-=${user.id}`]: null });
    if (setCharacter && actor && user.character?.id === actor.id) await user.update({ character: null });
  }

  /**
   * A GM's change, run on the recorder: { op: "undo", userId, questId, messageId } from the
   * whisper's button, or { op: "assign", characterId, userId } from the roster (userId null:
   * nobody). The sender was checked to be a GM before this is reached (socket.mjs).
   */
  gmAction(payload) {
    return this.#serial(async () => {
      if (!isRecorder()) return { ok: false, reason: "retry" };
      if (payload?.op === "undo") return this.#undo(payload);
      if (payload?.op === "assign") return this.#assign(payload);
      return { ok: false, reason: "unknown" };
    }).catch((err) => {
      console.error(`${MODULE_ID} | A claim change failed`, err);
      ui.notifications.error(game.i18n.localize("CGSS.Claim.ChangeFailed"));
      return { ok: false, reason: "error" };
    });
  }

  async #undo({ userId, questId, messageId }) {
    const link = getLink();
    const user = game.users.get(userId);
    const message = messageId ? game.messages.get(messageId) : null;
    if (link && user && sameId(link.questId, questId)) {
      const claim = link.claims?.[userId];
      if (claim) await this.#release(user, game.actors.get(claim.actorId), { setCharacter: !!claim.setCharacter });
      await this.#siteSync.cancelClaim(link.questId, userId);
      // The new rev makes the player's client ask again, and this time they are asked, not
      // matched by name: the name is what just got it wrong.
      await updateLink((l) => {
        delete l.claims[userId];
        delete l.declined[userId];
        l.noAuto[userId] = true;
      });
    }
    if (message) await message.update({ [`flags.${MODULE_ID}.claim.undone`]: true });
    return { ok: true };
  }

  async #assign({ characterId, userId }) {
    const link = getLink();
    if (!link) return { ok: false, reason: "stale" };
    const rows = rosterRows(link);
    const row = rows.find((r) => sameId(r.characterId, characterId));
    if (!row?.actor) return { ok: false, reason: "missing" };
    const user = userId ? game.users.get(userId) : null;
    if (userId && (!user || user.isGM)) return { ok: false, reason: "unknown" };

    // Whoever had this character loses it, and the new owner lets go of any other character
    // on this quest: one player, one character.
    const released = [];
    for (const owner of row.owners) {
      if (owner.id === userId) continue;
      await this.#release(owner, row.actor);
      released.push(owner.id);
    }
    if (user) {
      for (const other of rows) {
        if (other === row || !other.ownerIds.includes(user.id)) continue;
        await this.#release(user, other.actor);
      }
    }
    for (const id of released) await this.#siteSync.cancelClaim(link.questId, id);
    await updateLink((l) => {
      for (const id of released) {
        delete l.claims[id];
        l.noAuto[id] = true; // or the next load would hand it straight back by name
      }
    });
    if (user && !row.ownerIds.includes(user.id)) await this.#apply(getLink() ?? link, user, row, { auto: false, quiet: true });
    return { ok: true };
  }

  #whisper(content, claim) {
    const whisper = game.users.filter((u) => u.isGM).map((u) => u.id);
    const button = `<button type="button" data-cgss-action="undoClaim"><i class="fa-solid fa-rotate-left"></i> ${esc(game.i18n.localize("CGSS.Claim.Undo"))}</button>`;
    return ChatMessage.create({
      speaker: { alias: MODULE_TITLE },
      whisper,
      content: `<div class="cgss-claim-card"><p>${content}</p>${button}</div>`,
      flags: { [MODULE_ID]: { claim } }
    }).catch((err) => console.error(`${MODULE_ID} | Could not whisper a claim to the GM`, err));
  }

  #bindUndo(message, html) {
    const claim = message?.flags?.[MODULE_ID]?.claim;
    const button = html?.querySelector?.('[data-cgss-action="undoClaim"]');
    if (!claim || !button) return;
    const link = getLink();
    // Nothing left to undo: already undone, or that quest is no longer the prepared one.
    if (claim.undone || !link || !sameId(link.questId, claim.questId)) {
      button.disabled = true;
      if (claim.undone) button.textContent = game.i18n.localize("CGSS.Claim.Undone");
      return;
    }
    button.addEventListener("click", async () => {
      button.disabled = true;
      await claimGm({ op: "undo", userId: claim.userId, questId: claim.questId, messageId: message.id });
    });
  }

  // --- Player side ---------------------------------------------------------------------

  #askSoon(delay) {
    clearTimeout(this.#askTimer);
    this.#askTimer = setTimeout(() => this.#ask(), delay);
  }

  async #ask() {
    if (this.#asking) {
      this.#askAgain = true;
      return;
    }
    this.#asking = true;
    try {
      if (!getLink()) {
        this.#needsRetry = false;
        return this.#closeDialog();
      }
      let answer;
      try {
        answer = await claimHello();
      } catch (err) {
        // No GM connected (or theirs is still loading): the timer and userConnected try again.
        debugLog("Nobody answered the claim request", err);
        this.#needsRetry = true;
        return;
      }
      this.#handle(answer);
    } finally {
      this.#asking = false;
      if (this.#askAgain) {
        this.#askAgain = false;
        this.#askSoon(250);
      }
    }
  }

  #handle(answer) {
    this.#needsRetry = answer?.status === "retry" || !answer;
    if (answer?.status === "offer") return this.#offer(answer);
    this.#closeDialog();
    if (answer?.status === "assigned") ui.notifications.info(game.i18n.format("CGSS.Claim.Assigned", { character: answer.character }));
  }

  #closeDialog() {
    const dialog = this.#dialog;
    this.#dialog = null;
    this.#shownKey = null;
    if (dialog) dialog.close().catch(() => {});
  }

  /** The popup. Left alone when it already shows this list; replaced when the list changed. */
  #offer(offer, notice = null) {
    const key = `${offer.questId}|${offer.options.map((o) => o.characterId).join(",")}`;
    if (this.#dialog && this.#shownKey === key && !notice) return;
    // Closed without an answer: not shown again for the same list until the next reload.
    if (!this.#dialog && this.#dismissedKey === key && !notice) return;
    this.#closeDialog();

    const rows = offer.options
      .map(
        (o) => `
        <label class="cgss-claim-option">
          <input type="radio" name="cgssClaim" value="${esc(o.characterId)}">
          <span>${esc(o.player)} &mdash; <strong>${esc(o.character)}</strong></span>
        </label>`
      )
      .join("");
    const content = `
      ${notice ? `<p class="cgss-claim-notice">${esc(notice)}</p>` : ""}
      <p>${game.i18n.format("CGSS.Claim.Body", { quest: esc(offer.questName) })}</p>
      <div class="cgss-claim-list">${rows}</div>`;

    let answered = false;
    const dialog = new foundry.applications.api.DialogV2({
      classes: ["cgss-claim"],
      window: { title: game.i18n.localize("CGSS.Claim.Title"), icon: "fa-solid fa-user-check" },
      position: { width: 420 },
      content,
      buttons: [
        {
          action: "claim",
          icon: "fa-solid fa-check",
          label: game.i18n.localize("CGSS.Claim.Confirm"),
          default: true,
          callback: (event, button) => `pick:${button.form?.querySelector("input[name=cgssClaim]:checked")?.value ?? ""}`
        },
        { action: "none", icon: "fa-solid fa-user-slash", label: game.i18n.localize("CGSS.Claim.NotListed") }
      ],
      submit: (result) => {
        answered = true;
        if (this.#dialog === dialog) {
          this.#dialog = null;
          this.#shownKey = null;
        }
        this.#answer(offer, result);
      }
    });
    dialog.addEventListener(
      "close",
      () => {
        if (this.#dialog !== dialog) return; // replaced or answered, not dismissed
        this.#dialog = null;
        this.#shownKey = null;
        if (!answered) this.#dismissedKey = key;
      },
      { once: true }
    );
    this.#dialog = dialog;
    this.#shownKey = key;
    dialog.render({ force: true });
  }

  async #answer(offer, result) {
    let characterId = null;
    if (typeof result === "string" && result.startsWith("pick:")) {
      characterId = result.slice(5);
      // "This is me" with no row ticked: ask again rather than guess.
      if (!characterId) return this.#offer(offer, game.i18n.localize("CGSS.Claim.PickOne"));
    } else if (result !== "none") return;

    let reply;
    try {
      reply = await claimPick(offer.questId, characterId);
    } catch (err) {
      debugLog("Nobody took the claim", err);
      ui.notifications.warn(game.i18n.localize("CGSS.Claim.NoGm"));
      this.#needsRetry = true;
      return;
    }
    if (reply?.ok) {
      if (reply.status === "assigned") ui.notifications.info(game.i18n.format("CGSS.Claim.Assigned", { character: reply.character }));
      return;
    }
    if (reply?.reason === "taken" && reply.offer?.status === "offer") return this.#offer(reply.offer, game.i18n.localize("CGSS.Claim.Taken"));
    if (reply?.offer) return this.#handle(reply.offer);
    this.#needsRetry = true;
  }
}

import { EVENT_TYPE, ROLL_CATEGORY, ROLL_TAG, isRecorder } from "./constants.mjs";
import { resolveAttributedActor } from "./actor-resolve.mjs";
import { relayAmendRoll } from "./socket.mjs";

/**
 * Listens for the d20 roll hooks confirmed against the installed dnd5e 5.3.3 / midi-qol
 * 13.0.64 source. Notably: ability checks and saving throws have no "V2" hook in this
 * build (only skill/tool do), and initiative has no dependable roll hook at all - it is
 * captured from the flagged chat message instead (see registerHooks).
 *
 * Death saves and concentration saves are NOT recorded separately. dnd5e implements both
 * by calling Actor5e#rollSavingThrow internally, so `dnd5e.rollSavingThrow` has already
 * fired for them by the time their own hooks run; recording both would count one roll
 * twice. Their hooks amend the existing record with a tag instead.
 */
export class RollCapture {
  constructor(store) {
    this.store = store;
  }

  registerHooks() {
    Hooks.on("midi-qol.AttackRollComplete", (workflow) => this.#onAttack(workflow));

    Hooks.on("dnd5e.rollSavingThrow", (rolls, data) => this.#onD20(rolls, data.subject, ROLL_CATEGORY.SAVE));
    Hooks.on("dnd5e.rollAbilityCheck", (rolls, data) => this.#onD20(rolls, data.subject, ROLL_CATEGORY.CHECK));
    Hooks.on("dnd5e.rollSkillV2", (rolls, data) => this.#onD20(rolls, data.subject, ROLL_CATEGORY.CHECK));
    Hooks.on("dnd5e.rollToolCheckV2", (rolls, data) => this.#onD20(rolls, data.subject, ROLL_CATEGORY.CHECK));

    // Tag-only: the roll itself was already captured by dnd5e.rollSavingThrow above.
    Hooks.on("dnd5e.postRollDeathSave", (rolls, data) => this.#tag(rolls, data.subject, ROLL_TAG.DEATH_SAVE));
    Hooks.on("dnd5e.rollConcentrationV2", (rolls, data) => this.#tag(rolls, data.subject, ROLL_TAG.CONCENTRATION));

    // Midi decides pass/fail itself and only afterwards; see #onSavesChecked.
    Hooks.on("midi-qol.postCheckSaves", (workflow) => this.#onSavesChecked(workflow));

    // Initiative has no usable dnd5e roll hook. Rolling from the combat tracker
    // (rollAll / rollNPC / a single combatant) goes Combat5e#rollInitiative -> core
    // Combat#rollInitiative -> Combatant5e#getInitiativeRoll, which never enters
    // Actor5e#rollInitiative and therefore never fires dnd5e.preRollInitiative - that hook
    // only covers the character-sheet path. Both paths do converge on core creating one
    // chat message flagged "core.initiativeRoll" with the evaluated roll attached, so that
    // message is the single capture point covering every path exactly once.
    // Chat messages sync to every client, so only the recorder reads them; running it on
    // every client would record the same roll several times.
    Hooks.on("createChatMessage", (message) => isRecorder() && this.#onInitiativeMessage(message));

    // Monk's TokenBar roll requests: see #onTokenBarCard. Recorder only for the same reason.
    Hooks.on("updateChatMessage", (message, changes) => isRecorder() && this.#onTokenBarCard(message, changes));
  }

  /**
   * Supplies pass/fail for rolls requested through Monk's TokenBar.
   *
   * Monk's calls dnd5e's own roll functions (so dnd5e.rollSavingThrow etc. above record the
   * roll) but never hands them the DC: it keeps the DC on its chat card and judges each
   * result itself, storing the verdict on that card as flags["monks-tokenbar"]["token<id>"]
   * .passed. Without this every requested roll would land in the GM's unresolved queue even
   * though the card already says who passed. Reading the card also picks up the GM ticking
   * pass/fail on it by hand, and contested rolls (won/lost).
   *
   * The roll is recorded on the roller's client and the card updated straight after, so the
   * amendment can arrive first; queueAmendment's retry covers that.
   */
  #tokenBarApplied = new Map(); // "<message id>.<token key>" -> verdict already sent

  #onTokenBarCard(message, changes) {
    if (!changes?.flags?.["monks-tokenbar"]) return;
    const flags = message.flags?.["monks-tokenbar"];
    if (flags?.what !== "savingthrow" && flags?.what !== "contestedroll") return;

    const dc = flags.what === "savingthrow" ? Number.parseInt(flags.dc, 10) : NaN;

    for (const [key, token] of Object.entries(flags)) {
      if (!key.startsWith("token") || !token?.roll) continue;
      const pass = tokenBarVerdict(token.passed);
      if (pass === null) continue;

      const appliedKey = `${message.id}.${key}`;
      if (this.#tokenBarApplied.get(appliedKey) === pass) continue;

      let roll;
      try {
        roll = token.roll instanceof Roll ? token.roll : Roll.fromData(token.roll);
      } catch {
        continue;
      }
      const faces = extractD20Faces(roll);
      if (!faces) continue; // a plain dice request, never recorded as a d20 roll

      // Monk's stores the token's uuid (or the actor's, for an actor with no token) and
      // rolls on that token's actor - the same actor the dnd5e hook saw.
      const found = token.uuid ? fromUuidSync(token.uuid) : null;
      const actor = found?.actor ?? found ?? game.actors.get(token.actorid);
      if (!actor) continue;

      this.#tokenBarApplied.set(appliedKey, pass);
      this.#amend({
        actorUuid: resolveAttributedActor(actor).uuid,
        faces: faces.faces,
        pass,
        dc: Number.isFinite(dc) ? dc : null,
        bonus: bonusOf(roll, faces),
        // A GM can tick the card well after the roll; the bonus keeps the match exact.
        within: 3600
      });
    }
  }

  #onAttack(workflow) {
    const actor = workflow.actor;
    const roll = workflow.attackRoll;
    if (!actor || !roll) return;
    const faces = extractD20Faces(roll);
    if (!faces) return; // fixed/no-d20 attack roll

    // Midi keeps hits in two sets - hitTargetsEC holds those that connected only under the
    // optional "challenge mode armor" rule - and treats the union as hit (its own
    // processDamageRoll does exactly this). Anything targeted but in neither set missed.
    const targets = [...(workflow.targets ?? [])];
    const hitUuids = new Set(
      [...(workflow.hitTargets ?? []), ...(workflow.hitTargetsEC ?? [])].map(tokenUuid).filter(Boolean)
    );

    let pass = null;
    if (hitUuids.size > 0) pass = true;
    else if (targets.length > 0) pass = false;

    const bonus = bonusOf(roll, faces);
    this.#push(actor, ROLL_CATEGORY.ATTACK, faces, pass, undefined, { bonus });

    // Advantage or disadvantage, so the website's expected hit chance uses the right odds.
    const mode = roll.hasAdvantage ? 1 : roll.hasDisadvantage ? -1 : 0;
    const attackerUuid = resolveAttributedActor(actor).uuid;

    // Hits as well as misses, so the defender's side has a denominator: "avoided 6" means
    // little without knowing whether they were attacked 8 times or 40.
    for (const token of targets) {
      const uuid = tokenUuid(token);
      if (!uuid) continue;
      const targetActor = token?.actor;
      if (!targetActor) continue;
      const type = hitUuids.has(uuid) ? EVENT_TYPE.HIT : EVENT_TYPE.MISS;
      const ac = targetActor.system?.attributes?.ac?.value;
      this.store.recordEvent(type, {
        targetUuid: resolveAttributedActor(targetActor).uuid,
        attackerUuid,
        bonus,
        ac: Number.isFinite(ac) ? ac : null,
        mode
      });
    }
  }

  #onD20(rolls, subject, category, tag) {
    const actor = subject?.actor ?? subject;
    const roll = rolls?.[0];
    if (!actor || !roll) return;
    const faces = extractD20Faces(roll);
    if (!faces) return;

    // Only meaningful when a DC actually reached the roll. Midi frequently withholds it
    // from the roller (see #onSavesChecked), in which case pass/fail arrives by amendment.
    const hasTarget = Number.isFinite(roll.options?.target);
    const pass = hasTarget ? roll.isSuccess ?? null : null;

    this.#push(actor, category, faces, pass, tag, {
      bonus: bonusOf(roll, faces),
      dc: hasTarget ? roll.options.target : null
    });
  }

  /** Marks an already-recorded roll as a death save or concentration save. */
  #tag(rolls, subject, tag) {
    const actor = subject?.actor ?? subject;
    const roll = rolls?.[0];
    if (!actor || !roll) return;
    const faces = extractD20Faces(roll);
    if (!faces) return;

    this.#amend({ actorUuid: resolveAttributedActor(actor).uuid, faces: faces.faces, tag });
  }

  /**
   * Supplies pass/fail for Midi-driven saves.
   *
   * Midi only forwards the DC to the roll when it is allowed to show it: `showTargetDC`
   * depends on dnd5e's `challengeVisibility` setting, so an NPC forcing a save on a
   * player-owned target hides the DC from the player rolling it. `roll.options.target`
   * then never gets set and dnd5e's `isSuccess` reports false for a pass and a fail alike.
   * Midi does not rely on that field either - it compares the total against its own DC -
   * so its verdict is read here instead and amended onto the roll already recorded.
   */
  #onSavesChecked(workflow) {
    const details = workflow?.targetSaveDetails;
    if (!details) return;

    const savedUuids = new Set([...(workflow.saves ?? [])].map(tokenUuid).filter(Boolean));
    // The DC Midi compared against, which the roll itself often never saw.
    const dc = [workflow.saveDC, workflow.activity?.save?.dc?.value].find(Number.isFinite) ?? null;

    for (const [uuid, detail] of Object.entries(details)) {
      const roll = detail?.saveRoll;
      if (!roll) continue;
      const faces = extractD20Faces(roll);
      if (!faces) continue;

      const actor = fromUuidSync(detail.actorUuid ?? "") ?? fromUuidSync(uuid)?.actor;
      if (!actor) continue;

      this.#amend({
        actorUuid: resolveAttributedActor(actor).uuid,
        faces: faces.faces,
        pass: savedUuids.has(uuid),
        dc,
        // Two saves by the same character with the same face (a DEX save, then concentration)
        // would otherwise both match; the bonus tells them apart.
        bonus: bonusOf(roll, faces)
      });
    }
  }

  #onInitiativeMessage(message) {
    if (message.getFlag("core", "initiativeRoll") !== true) return;
    const roll = message.rolls?.[0];
    if (!roll) return;

    // Resolves the token's actor first, so unlinked NPC combatants credit the token actor
    // rather than collapsing onto the base actor.
    const actor = message.constructor.getSpeakerActor(message.speaker);
    if (!actor) return;

    const faces = extractD20Faces(roll);
    if (!faces) return; // fixed-score initiative produces a BasicRoll with no d20 term
    this.#push(actor, ROLL_CATEGORY.INITIATIVE, faces, null);
  }

  #push(actor, category, faces, pass, tag, { bonus = null, dc = null } = {}) {
    const attributed = resolveAttributedActor(actor);
    this.store.recordEvent(EVENT_TYPE.ROLL, {
      actorUuid: attributed.uuid,
      category,
      faces: faces.faces,
      keptIndex: faces.keptIndex,
      pass,
      ...(tag ? { tag } : {}),
      ...(Number.isFinite(bonus) ? { bonus } : {}),
      ...(Number.isFinite(dc) ? { dc } : {})
    });
  }

  #amend(amendment) {
    if (isRecorder()) this.store.queueAmendment(amendment);
    else relayAmendRoll(amendment).catch((err) => console.error("cg-session-stats | Failed to relay amendment", err));
  }
}

/**
 * Monk's TokenBar's verdict on one token: true/"success" passed (success = by 10 or more),
 * false/"failed" failed, "won"/"tied"/"waiting" from contested rolls. Ties and anything
 * still waiting stay unresolved.
 */
function tokenBarVerdict(passed) {
  if (passed === true || passed === "success" || passed === "won") return true;
  if (passed === false || passed === "failed") return false;
  return null;
}

/**
 * Token sets on the workflow are rebuilt from UUIDs, so compare by UUID not identity.
 * Members are Tokens up to Midi 14.7 and TokenDocuments from 14.8; a document is used as it
 * is, since Midi logs a deprecation warning for reading `.document` off one.
 */
function tokenUuid(token) {
  if (token instanceof foundry.documents.BaseToken) return token.uuid ?? null;
  return token?.document?.uuid ?? token?.uuid ?? null;
}

/** Everything the roll added to the d20 that counted: its total minus that face. */
function bonusOf(roll, faces) {
  const total = roll?.total;
  const kept = faces?.faces?.[faces.keptIndex];
  return Number.isFinite(total) && Number.isFinite(kept) ? total - kept : null;
}

function extractD20Faces(roll) {
  const die = roll.d20 ?? roll.dice?.[0];
  if (!die?.results?.length) return null;
  const faces = die.results.map((r) => r.result);
  let keptIndex = die.results.findIndex((r) => r.active);
  if (keptIndex === -1) keptIndex = 0;
  return { faces, keptIndex };
}

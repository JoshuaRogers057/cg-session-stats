import { MODULE_ID, SOCKET_ACTION, debugLog } from "./constants.mjs";

let socket;

/**
 * @returns {boolean} true if the socket registered successfully. Fails if `"socket": true`
 * is missing from module.json - socketlib.registerModule() then returns undefined instead
 * of throwing, which would otherwise surface as a cryptic "Cannot read properties of
 * undefined" deep in socketlib's own code with no indication of the actual cause.
 */
export function registerSocket() {
  socket = globalThis.socketlib.registerModule(MODULE_ID);
  if (!socket) {
    console.error(
      `${MODULE_ID} | socketlib.registerModule() returned nothing - is "socket": true set in this module's module.json? ` +
        `(A world reload is required after adding it; a browser refresh alone is not enough.)`
    );
    return false;
  }
  socket.register(SOCKET_ACTION.RECORD_EVENT, _gmRecordEvent);
  socket.register(SOCKET_ACTION.AMEND_ROLL, _gmAmendRoll);
  socket.register(SOCKET_ACTION.GM_ACTION, _gmAction);
  socket.register(SOCKET_ACTION.CLAIM_HELLO, _gmClaimHello);
  socket.register(SOCKET_ACTION.CLAIM_PICK, _gmClaimPick);
  socket.register(SOCKET_ACTION.CLAIM_GM, _gmClaimGm);
  return true;
}

export function isSocketReady() {
  return !!socket;
}

/**
 * Runs a handler on the recording client (the active GM; see isRecorder). A player uses
 * executeAsGM, which socketlib delivers to the active GM. A GM can't: socketlib runs
 * executeAsGM locally whenever the caller is any GM, so a second GM must address the
 * active GM by id (executeAsUser runs locally when that is the caller itself).
 */
function toRecorder(action, ...args) {
  if (!socket) return Promise.resolve();
  if (!game.user.isGM) return socket.executeAsGM(action, ...args);
  const recorder = game.users.activeGM;
  if (!recorder) return Promise.resolve();
  return socket.executeAsUser(action, recorder.id, ...args);
}

/**
 * Send a captured event to the recorder. Only the recorder ever writes to storage; every
 * other client relays through here.
 */
export async function relayRecordEvent(eventData) {
  await toRecorder(SOCKET_ACTION.RECORD_EVENT, eventData);
}

/**
 * Amendments originate wherever the extra information appears - Midi's save verdict on the
 * client running the workflow, death/concentration tags on the roller's client - which is
 * often not the recorder. The recorder holds the only live copy of the data, so they must be
 * relayed.
 */
export async function relayAmendRoll(amendment) {
  await toRecorder(SOCKET_ACTION.AMEND_ROLL, amendment);
}

/**
 * A button a GM pressed that changes the session (end it, settle a queue entry, answer the
 * fight-outcome question), when that GM is not the recorder. Players never get here.
 */
export function relayGmAction(target, method, ...args) {
  if (!game.user.isGM) return;
  toRecorder(SOCKET_ACTION.GM_ACTION, { target, method, args }).catch((err) =>
    console.error(`${MODULE_ID} | Failed to relay ${target}.${method} to the recording GM`, err)
  );
}

// Run on the recorder. Each entry point re-checks isRecorder itself, so a message that
// arrives just after the recording GM changed is dropped rather than written twice.
function _gmRecordEvent(eventData) {
  const api = game.modules.get(MODULE_ID).api;
  if (!api?.store) return debugLog("Dropped event, store not ready", eventData);
  api.store.ingestEvent(eventData);
}

function _gmAmendRoll(amendment) {
  const api = game.modules.get(MODULE_ID).api;
  api?.store?.queueAmendment(amendment);
}

// Only these may be called from another client, and only by a GM: socketlib lets any
// client send any registered message, so the sender is checked here, not trusted.
const GM_ACTIONS = {
  store: ["startSession", "endSession", "discardSession", "markExported", "setFightOutcome"],
  attribution: ["resolve", "resolveRoll"]
};

function _gmAction({ target, method, args } = {}) {
  const sender = game.users.get(this?.socketdata?.userId);
  if (!sender?.isGM) return debugLog("Refused session change from a non-GM", sender?.name);
  if (!GM_ACTIONS[target]?.includes(method)) return debugLog("Refused unknown session change", target, method);
  const api = game.modules.get(MODULE_ID).api;
  const obj = api?.[target];
  if (typeof obj?.[method] !== "function") return;
  return obj[method](...(Array.isArray(args) ? args : []));
}

// --- Claiming a character (claims.mjs) ---------------------------------------------------

/**
 * A player asks the recording GM which quest character is theirs. Rejects when no GM is
 * connected (socketlib has nobody to deliver to); the caller tries again later.
 */
export function claimHello() {
  if (!socket) return Promise.reject(new Error("socket not ready"));
  return socket.executeAsGM(SOCKET_ACTION.CLAIM_HELLO);
}

/** A player's answer to the popup. `characterId` null: "I'm not on this list". */
export function claimPick(questId, characterId) {
  if (!socket) return Promise.reject(new Error("socket not ready"));
  return socket.executeAsGM(SOCKET_ACTION.CLAIM_PICK, { questId, characterId });
}

/**
 * A GM undoes a claim or sets an owner from the roster. Done by the recorder, like every
 * other claim change, so two changes can never cross. Resolves to the handler's answer.
 */
export function claimGm(payload) {
  const claims = game.modules.get(MODULE_ID).api?.claims;
  if (!game.user.isGM || !claims) return Promise.resolve(null);
  if (game.user.isActiveGM) return claims.gmAction(payload);
  return toRecorder(SOCKET_ACTION.CLAIM_GM, payload);
}

// The existing handlers above only ask "is the sender a GM?". These are sent by players, so
// each is given the sender's own id as socketlib reports it - never an id from the message -
// and claims.mjs checks the choice against the quest before anything changes.
function _gmClaimHello() {
  const claims = game.modules.get(MODULE_ID).api?.claims;
  const userId = this?.socketdata?.userId;
  if (!claims || !userId) return { status: "retry" };
  return claims.hello(userId);
}

function _gmClaimPick(payload) {
  const claims = game.modules.get(MODULE_ID).api?.claims;
  const userId = this?.socketdata?.userId;
  if (!claims || !userId) return { ok: false, reason: "retry" };
  return claims.pick(userId, payload);
}

function _gmClaimGm(payload) {
  const sender = game.users.get(this?.socketdata?.userId);
  if (!sender?.isGM) return debugLog("Refused a claim change from a non-GM", sender?.name);
  return game.modules.get(MODULE_ID).api?.claims?.gmAction(payload) ?? null;
}

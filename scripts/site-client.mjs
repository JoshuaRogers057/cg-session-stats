import { MODULE_ID, SETTING, HOOK, SITE_API_URL, debugLog } from "./constants.mjs";

const TIMEOUT_MS = 30000;

/**
 * Why a call to the website failed. `kind`:
 * - "not-connected"  no token on this browser
 * - "unauthorized"   401: the token was revoked on the website's connect page; reconnect
 * - "forbidden"      403: not this quest's DM
 * - "not-found"      404
 * - "busy"           429 or 5xx: worth trying again later
 * - "refused"        any other 4xx: the website will not take this call as it is
 * - "offline"        no answer at all (network down, blocked, timed out)
 * - "bad-response"   an answer that was not the JSON expected (a proxy's error page)
 */
export class SiteError extends Error {
  /**
   * @param {string} kind
   * @param {string} message   A sentence fit to show the GM (the website's own `message`).
   * @param {number} [status]
   * @param {string} [code]    The website's `error` code: too_early, not_connected,
   *   not_your_quest, quest_not_found, not_on_quest, not_approved, bad_code ...
   */
  constructor(kind, message, status = 0, code = null) {
    super(message || kind);
    this.name = "SiteError";
    this.kind = kind;
    this.status = status;
    this.code = code;
  }

  /** True when the same call may succeed later without anyone doing anything. */
  get temporary() {
    // too_early: a session started more than two hours before the quest. The website takes
    // the same call once that window opens.
    return this.kind === "offline" || this.kind === "busy" || this.kind === "bad-response" || this.code === "too_early";
  }
}

// Set when the website answers 401, cleared by connecting again. Per browser, like the token.
let revoked = false;

function token() {
  return game.settings.get(MODULE_ID, SETTING.SITE_TOKEN) || "";
}

function kindOf(status) {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not-found";
  if (status === 429 || status >= 500) return "busy";
  return "refused";
}

/**
 * One call. Resolves to the parsed JSON body, or throws a SiteError; nothing else escapes.
 * @param {string} method  "GET" or "POST"
 * @param {string} path    Under SITE_API_URL, starting with "/".
 * @param {object} [body]  Sent as JSON.
 * @param {object} [options]
 * @param {boolean} [options.auth]  False for `link`, the one call made without a token.
 */
async function request(method, path, body, { auth = true } = {}) {
  const headers = {};
  if (auth) {
    const t = token();
    if (!t) throw new SiteError("not-connected", "Not connected to the Champions Guild website.");
    headers.Authorization = `Bearer ${t}`;
  }
  if (body !== undefined) headers["Content-Type"] = "application/json";

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
  let response;
  try {
    response = await fetch(`${SITE_API_URL}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      // The token is the whole sign-in: no cookies are sent, as the website's CORS policy expects.
      credentials: "omit",
      cache: "no-store",
      signal: abort.signal
    });
  } catch (err) {
    debugLog("Site call got no answer", method, path, err);
    throw new SiteError("offline", "The Champions Guild website could not be reached.");
  } finally {
    clearTimeout(timer);
  }

  // Read as text first: an error page from a proxy is not JSON, and must not look like a crash.
  let text = "";
  try {
    text = await response.text();
  } catch (err) {
    debugLog("Site answer could not be read", method, path, err);
  }
  let data = null;
  let parsed = false;
  if (text) {
    try {
      data = JSON.parse(text);
      parsed = true;
    } catch {
      parsed = false;
    }
  }

  if (!response.ok) {
    const kind = kindOf(response.status);
    if (kind === "unauthorized" && auth) markRevoked();
    // The website's errors are { error: "<code>", message: "<sentence for the GM>" }.
    const body = parsed && data && typeof data === "object" ? data : {};
    const code = typeof body.error === "string" && body.error ? body.error : null;
    const said = [body.message, body.detail, body.title].find((s) => typeof s === "string" && s);
    throw new SiteError(kind, said || (code ? `The website answered ${response.status} (${code}).` : `The website answered ${response.status}.`), response.status, code);
  }
  if (text && !parsed) throw new SiteError("bad-response", "The website's answer could not be read.", response.status);
  return data;
}

function markRevoked() {
  if (revoked) return;
  revoked = true;
  Hooks.callAll(HOOK.SITE_CHANGED);
}

const id = (value) => encodeURIComponent(String(value));

/**
 * The Champions Guild website, as this module uses it (docs/quest-live-sessions.md, "Module
 * API"). Only a GM's browser ever holds a token, so only a GM's client can call anything here
 * but `connected`.
 */
export const site = {
  /** A token is stored on this browser. It may still have been revoked; see `revoked`. */
  get connected() {
    return !!token();
  },

  /** The website refused the stored token. The GM has to connect again. */
  get revoked() {
    return revoked;
  },

  /** Usable right now, as far as this client knows. */
  get ready() {
    return !!token() && !revoked;
  },

  get displayName() {
    return game.settings.get(MODULE_ID, SETTING.SITE_USER) || "";
  },

  /** Trades the one-time code from the website's connect page for this browser's token. */
  async link(code) {
    const result = await request("POST", "/link", { code: String(code ?? "").trim(), world: game.world.title }, { auth: false });
    if (!result?.token) throw new SiteError("bad-response", "The website did not send a token.");
    await game.settings.set(MODULE_ID, SETTING.SITE_TOKEN, String(result.token));
    await game.settings.set(MODULE_ID, SETTING.SITE_USER, String(result.displayName ?? ""));
    revoked = false;
    Hooks.callAll(HOOK.SITE_CHANGED);
    return { displayName: result.displayName ?? "" };
  },

  /**
   * Forgets the token on this browser. The link itself stays listed on the website's connect
   * page until it is revoked there.
   */
  async disconnect() {
    await game.settings.set(MODULE_ID, SETTING.SITE_TOKEN, "");
    await game.settings.set(MODULE_ID, SETTING.SITE_USER, "");
    revoked = false;
    Hooks.callAll(HOOK.SITE_CHANGED);
  },

  /** Checks the token and refreshes the name shown as "connected as". */
  async me() {
    const result = await request("GET", "/me");
    const name = String(result?.displayName ?? "");
    if (name && name !== this.displayName) await game.settings.set(MODULE_ID, SETTING.SITE_USER, name);
    if (revoked) {
      revoked = false;
      Hooks.callAll(HOOK.SITE_CHANGED);
    }
    return { displayName: name };
  },

  /** The DM's approved quests from 12 hours ago onward ({ quests: [...] }). Always an array. */
  async quests() {
    const result = await request("GET", "/quests");
    const list = Array.isArray(result?.quests) ? result.quests : result;
    return Array.isArray(list) ? list : [];
  },

  /** { quest, consumablesOpen, players[] } with accepted sign-ups only. */
  async quest(questId) {
    const result = await request("GET", `/quests/${id(questId)}`);
    if (!result || typeof result !== "object") throw new SiteError("bad-response", "The website's answer could not be read.");
    return {
      quest: result.quest ?? { questId },
      consumablesOpen: !!result.consumablesOpen,
      players: Array.isArray(result.players) ? result.players : []
    };
  },

  /** The Foundry actor JSON for that character on that quest. */
  async actor(questId, characterId) {
    const result = await request("GET", `/quests/${id(questId)}/characters/${id(characterId)}/actor`);
    if (!result || typeof result !== "object" || Array.isArray(result)) throw new SiteError("bad-response", "The website did not send a character file.");
    return result;
  },

  /** Just the consumable items, in the same shape as in the actor. Always an array. */
  async consumables(questId, characterId) {
    const result = await request("GET", `/quests/${id(questId)}/characters/${id(characterId)}/consumables`);
    if (!Array.isArray(result?.items)) throw new SiteError("bad-response", "The website did not send a list of consumables.");
    return result.items;
  },

  /** `characterId` null means the player said "I'm not on this list". */
  claim(questId, { foundryUserId, foundryUserName, characterId }) {
    return request("POST", `/quests/${id(questId)}/claims`, { foundryUserId, foundryUserName, characterId: characterId ?? null });
  },

  sessionStart(questId, foundrySessionId) {
    return request("POST", `/quests/${id(questId)}/session/start`, { foundrySessionId });
  },

  sessionEnd(questId, foundrySessionId) {
    return request("POST", `/quests/${id(questId)}/session/end`, { foundrySessionId });
  },

  /** { state: "none" | "live" | "ended", startedAtUtc, endedAtUtc, endedBy } */
  sessionState(questId) {
    return request("GET", `/quests/${id(questId)}/session`);
  }
};

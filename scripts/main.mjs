import { MODULE_ID, MODULE_TITLE } from "./constants.mjs";
import { registerSettings } from "./settings.mjs";
import { registerSocket, isSocketReady } from "./socket.mjs";
import { SessionStore } from "./session-store.mjs";
import { AttributionQueue } from "./attribution.mjs";
import { RollCapture } from "./roll-capture.mjs";
import { HPCapture } from "./hp-capture.mjs";
import { FightCapture } from "./fight-capture.mjs";
import { ConsumableCapture } from "./consumable-capture.mjs";
import { registerChatControls } from "./chat-controls.mjs";
import { registerJournalControls } from "./journal-controls.mjs";
import { SessionPrompt } from "./session-prompt.mjs";
import { IdleEnd } from "./idle-end.mjs";
import { StatsUploader } from "./upload.mjs";
import { FightOutcomePrompt } from "./outcome-prompt.mjs";
import { UnresolvedPrompt } from "./unresolved-prompt.mjs";
import { SiteSync } from "./site-sync.mjs";
import { Claims } from "./claims.mjs";

Hooks.once("init", () => {
  registerSettings();
});

Hooks.once("socketlib.ready", () => {
  registerSocket();
});

Hooks.once("ready", () => {
  if (!checkDependencies()) return;
  initializeModule();
});

function checkDependencies() {
  if (game.system.id !== "dnd5e") {
    console.error(`${MODULE_ID} | Refusing to initialize: requires the dnd5e system, found "${game.system.id}"`);
    return false;
  }

  const midi = game.modules.get("midi-qol");
  if (!midi?.active) {
    const message = `${MODULE_TITLE} requires Midi-QOL to be installed and enabled. Session stats will not be recorded.`;
    console.error(`${MODULE_ID} | ${message}`);
    if (game.user.isGM) ui.notifications.error(message);
    return false;
  }

  if (!globalThis.socketlib) {
    const message = `${MODULE_TITLE} requires socketlib to be installed and enabled. Session stats will not be recorded.`;
    console.error(`${MODULE_ID} | ${message}`);
    if (game.user.isGM) ui.notifications.error(message);
    return false;
  }

  // socketlib is active, but its per-module socket may still have failed to register (e.g.
  // a missing "socket": true in this module's manifest) - see socket.mjs for the console
  // error explaining why. Catch that here rather than limping along with player events
  // silently never reaching the GM.
  if (!isSocketReady()) {
    const message = `${MODULE_TITLE} failed to set up its network channel. Session stats will not be recorded. Check the console for details.`;
    console.error(`${MODULE_ID} | ${message}`);
    if (game.user.isGM) ui.notifications.error(message);
    return false;
  }

  return true;
}

function initializeModule() {
  const store = new SessionStore();
  const attribution = new AttributionQueue(store);
  const rollCapture = new RollCapture(store);
  const hpCapture = new HPCapture(store);
  const sessionPrompt = new SessionPrompt(store, attribution);

  store.initialize();
  rollCapture.registerHooks();
  hpCapture.registerHooks();
  new FightCapture(store).registerHooks();
  new ConsumableCapture(store).registerHooks();
  sessionPrompt.registerHooks();
  // After store.initialize(), so a fight is closed off before the GM is asked how it ended.
  new FightOutcomePrompt(store).registerHooks();
  new UnresolvedPrompt(store, attribution).registerHooks();

  // GM launches the report from the chat controls; players from the Journal tab. Each
  // registrar self-gates, so both are called unconditionally.
  registerChatControls(store, attribution);
  registerJournalControls(store, attribution);

  // Before IdleEnd, so a session that auto-ends at login is uploaded like any other.
  new StatsUploader(store).registerHooks();

  // Quest live sessions: tells the Champions Guild website when a linked session starts and
  // ends, and ends the local one when the website says so. After the uploader, so a session
  // ended from the website is uploaded like any other. Recording never waits for it.
  const siteSync = new SiteSync(store);
  siteSync.registerHooks();
  // Players claiming their quest character (the popup on their side, the checks on the GM's).
  const claims = new Claims(siteSync);

  // Last: it may end a session left running since a previous login, and the controls above
  // should already be listening for that.
  new IdleEnd(store).registerHooks();

  const mod = game.modules.get(MODULE_ID);
  mod.api = { store, attribution, hpCapture, siteSync, claims };
  // After the api is set: the socket handlers reach `claims` through it.
  claims.registerHooks();

  console.log(`${MODULE_ID} | Initialized`);
}

import { MODULE_ID, SETTING, HOOK, isRecorder } from "./constants.mjs";

export function registerSettings() {
  game.settings.register(MODULE_ID, SETTING.SESSION_DATA, {
    scope: "world",
    config: false,
    type: Object,
    default: null,
    // Fires on every client when the GM flushes. Players have no other route to the data.
    onChange: (value) => game.modules.get(MODULE_ID)?.api?.store?.syncFromSetting(value)
  });

  game.settings.register(MODULE_ID, SETTING.ALLOW_PLAYER_REPORT, {
    name: "CGSS.Settings.AllowPlayerReport.Name",
    hint: "CGSS.Settings.AllowPlayerReport.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    // On out of the box: the stats are the table's as much as the GM's. A GM who would rather
    // keep them private turns it off here. Worlds that already saved a value keep it.
    default: true,
    // Toggling this adds or removes the players' Open Report button immediately.
    onChange: () => Hooks.callAll(HOOK.STATE_CHANGED)
  });

  game.settings.register(MODULE_ID, SETTING.START_PROMPT_PLAYERS, {
    name: "CGSS.Settings.StartPrompt.Name",
    hint: "CGSS.Settings.StartPrompt.Hint",
    scope: "world",
    config: true,
    type: Number,
    range: { min: 0, max: 10, step: 1 },
    default: 2
  });

  game.settings.register(MODULE_ID, SETTING.AUTO_END_HOURS, {
    name: "CGSS.Settings.AutoEnd.Name",
    hint: "CGSS.Settings.AutoEnd.Hint",
    scope: "world",
    config: true,
    type: Number,
    range: { min: 0, max: 12, step: 1 },
    default: 3
  });

  game.settings.register(MODULE_ID, SETTING.SHARE_STATS, {
    name: "CGSS.Settings.ShareStats.Name",
    hint: "CGSS.Settings.ShareStats.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: true,
    // Turning sharing off also drops anything still waiting to be sent: "off" should mean
    // nothing more leaves this world, including sessions that ended while it was on.
    onChange: (value) => {
      if (!value && isRecorder()) game.settings.set(MODULE_ID, SETTING.UPLOAD_QUEUE, { items: [] });
    }
  });

  // Hidden bookkeeping for the upload (see upload.mjs).
  game.settings.register(MODULE_ID, SETTING.SHARE_NOTICE_SHOWN, {
    scope: "world",
    config: false,
    type: Boolean,
    default: false
  });

  // { items: payload[] } - wrapped in an object like sessionData, the shape Object settings
  // are known to store faithfully.
  game.settings.register(MODULE_ID, SETTING.UPLOAD_QUEUE, {
    scope: "world",
    config: false,
    type: Object,
    default: { items: [] }
  });

  // Per GM (client scope): one GM may want pop-ups while a co-GM doesn't. Off by default, so the
  // queues in the report window stay the only place unresolved entries show up.
  game.settings.register(MODULE_ID, SETTING.PROMPT_UNRESOLVED, {
    name: "CGSS.Settings.PromptUnresolved.Name",
    hint: "CGSS.Settings.PromptUnresolved.Hint",
    scope: "client",
    config: true,
    type: Boolean,
    default: false
  });

  // --- Quest live sessions (0.10) -------------------------------------------------------
  // The DM's website token. Client scope on purpose: a world setting is sent to every
  // player's browser. It never leaves this browser except as the Authorization header.
  game.settings.register(MODULE_ID, SETTING.SITE_TOKEN, {
    scope: "client",
    config: false,
    type: String,
    default: ""
  });

  game.settings.register(MODULE_ID, SETTING.SITE_USER, {
    scope: "client",
    config: false,
    type: String,
    default: ""
  });

  // The prepared quest: its id and name, the roster needed for the players' "which of these
  // is you?" popup, and who claimed what. Players read it; only GMs write it.
  game.settings.register(MODULE_ID, SETTING.QUEST_LINK, {
    scope: "world",
    config: false,
    type: Object,
    default: {},
    onChange: () => Hooks.callAll(HOOK.QUEST_CHANGED)
  });

  // { items: call[] } - session start / end and claims waiting to reach the website.
  game.settings.register(MODULE_ID, SETTING.SITE_QUEUE, {
    scope: "world",
    config: false,
    type: Object,
    default: { items: [] },
    onChange: () => Hooks.callAll(HOOK.SITE_QUEUE_CHANGED)
  });

  game.settings.register(MODULE_ID, SETTING.DEBUG, {
    name: "CGSS.Settings.Debug.Name",
    hint: "CGSS.Settings.Debug.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: false
  });
}

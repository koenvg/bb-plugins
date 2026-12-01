import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { mountStyles } from "./styles-lifecycle.js";
import { createVoiceKeyboardControls } from "./voice-keyboard.js";
import { SpeedBorderAppOverlay } from "./speed-effects.js";
import "./app.css";
import "./motion.css";
import "./speed.css";

export default definePluginApp((app) => {
  app.contentScripts.register({ id: "chat-styles", mount: mountStyles });
  app.slots.experimental_appOverlay({ component: SpeedBorderAppOverlay, id: "speed-borders" });
  const voice = createVoiceKeyboardControls();
  app.contentScripts.register({ id: "voice-keyboard", mount: voice.mount });
  app.commands.register({
    defaultShortcut: { control: true, key: "Space", shift: true },
    id: "start-voice-input",
    isAvailable: voice.canStart,
    run: voice.start,
    title: "Start voice input",
  });
});

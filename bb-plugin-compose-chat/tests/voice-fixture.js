// Synthetic native controls for the built-plugin check. No microphone, audio,
// network request, or real conversation is used here.
export const installVoiceFixture = function installVoiceFixture({
  form,
  input,
  commands,
  version = "0.44",
}) {
  const mic = form.querySelector('[aria-label="Start voice input"]');
  const command = commands.find((entry) => entry.id === "start-voice-input");
  const context = { openPanel: () => false, projectId: "fixture", threadId: "fixture" };
  let binding = command.defaultShortcut;
  let starts = 0;
  let confirms = 0;
  let cancels = 0;
  let voiceSends = 0;
  let controls;
  const state = () => {
    if (Object.hasOwn(form.dataset, "promptboxVoiceActive")) {
      if (controls.querySelectorAll("button")[1].disabled) {
        return "transcribing";
      }
      return "recording";
    }
    return "idle";
  };
  const finish = function finish(text = "") {
    delete form.dataset.promptboxVoiceActive;
    controls?.remove();
    controls = null;
    input.readOnly = false;
    input.removeAttribute("aria-readonly");
    mic.hidden = false;
    if (text) {
      input.value += ` ${text}`;
    }
  };
  const recording = function recording(transcribing = false, sending = false) {
    form.dataset.promptboxVoiceActive = "";
    input.readOnly = true;
    input.setAttribute("aria-readonly", "true");
    mic.hidden = true;
    controls ??= document.createElement("div");
    controls.dataset.promptboxVoiceControls = "";
    controls.dataset.voiceTransition = "active";
    const draftLabel =
      version === "0.45" ? "Stop and add to draft" : "Stop and transcribe recording";
    controls.innerHTML = `<button type="button" aria-label="${transcribing ? "Cancel transcription" : "Cancel recording"}">Cancel</button>
      <span>${transcribing ? "Transcribing" : "Synthetic recording"}</span>
      <button type="button" aria-label="${transcribing && !sending ? "Transcribing voice input" : draftLabel}" ${transcribing ? "disabled" : ""}>Confirm</button>
      ${version === "0.45" ? `<button type="button" aria-label="${sending ? "Transcribing and sending" : "Send voice input"}" ${transcribing ? "disabled" : ""}>Send voice</button>` : ""}`;
    form.querySelector("[data-promptbox-action-row]").append(controls);
    controls.querySelector("button").addEventListener("click", () => {
      cancels += 1;
      finish();
    });
    controls.querySelectorAll("button")[1].addEventListener("click", () => {
      confirms += 1;
      recording(true);
    });
    const send = controls.querySelector('[aria-label="Send voice input"]');
    if (send) {
      send.addEventListener("click", () => {
        voiceSends += 1;
        recording(true, true);
      });
    }
  };
  mic.addEventListener("click", () => {
    starts += 1;
    recording();
  });
  // This is a fixture host-command dispatcher, not plugin runtime code. Change
  // binding to exercise rebinding/disabled behavior without a hard-coded plugin listener.
  window.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.repeat || event.isComposing || !binding) {
      return;
    }
    const key = event.key === " " ? "Space" : event.key;
    if (
      key !== binding.key ||
      event.ctrlKey !== !!binding.control ||
      event.shiftKey !== !!binding.shift ||
      event.metaKey !== !!binding.meta ||
      event.altKey !== !!binding.alt
    ) {
      return;
    }
    if (!command.isAvailable(context)) {
      return;
    }
    event.preventDefault();
    command.run(context);
  });
  input.addEventListener("keydown", (event) => {
    if (
      event.key === "Enter" &&
      !event.defaultPrevented &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.isComposing
    ) {
      event.preventDefault();
      form.requestSubmit();
    }
  });
  // Simulate native cancellation. The plugin leaves this listener unchanged.
  window.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape" && state() !== "idle") {
        event.preventDefault();
        cancels += 1;
        finish();
      }
    },
    true,
  );
  input.value = "Keep my draft";
  input.focus();
  return {
    bind(next) {
      binding = next;
    },
    get cancels() {
      return cancels;
    },
    get confirms() {
      return confirms;
    },
    finish,
    get starts() {
      return starts;
    },
    get state() {
      return state();
    },
    get voiceSends() {
      return voiceSends;
    },
  };
};

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const SOUND_SECONDS = 0.6;

const audio = { currentTime: 0, started: 0 };

class FakeAudioContext {
  state = "running";
  destination = {};
  get currentTime() {
    return audio.currentTime;
  }
  resume() {
    return Promise.resolve();
  }
  decodeAudioData() {
    return Promise.resolve({ duration: SOUND_SECONDS });
  }
  createBufferSource() {
    return {
      buffer: null,
      connect() {},
      start() {
        audio.started += 1;
      },
    };
  }
}

async function loadUnlocked() {
  const notifications = await import("./threadNotifications");
  notifications.unlockNotificationAudio();
  return notifications;
}

beforeEach(() => {
  vi.resetModules();
  audio.currentTime = 0;
  audio.started = 0;
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ arrayBuffer: async () => new ArrayBuffer(0) })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("playNotificationSound", () => {
  it("preloads both sounds on unlock and reuses them for playback", async () => {
    const { unlockNotificationAudio, playNotificationSound } = await loadUnlocked();
    expect(fetch).toHaveBeenCalledTimes(2);
    unlockNotificationAudio();
    await playNotificationSound("completion", () => true);
    await playNotificationSound("input", () => true);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(audio.started).toBe(2);
  });
});

describe("playNotificationAlert", () => {
  it("speaks with, instead of, or not at all beside the sound, and never when sound is off", async () => {
    const spoken: Array<string> = [];
    vi.stubGlobal(
      "SpeechSynthesisUtterance",
      class {
        constructor(readonly text: string) {}
      },
    );
    vi.stubGlobal("speechSynthesis", {
      speak: (u: { text: string }) => spoken.push(u.text),
      getVoices: () => [],
    });
    vi.useFakeTimers();
    const { playNotificationAlert } = await loadUnlocked();

    playNotificationAlert("completion", "muted", () => ({
      notificationMode: "notifications",
      notificationSpeechMode: "instead-of-sound",
      notificationSpeechVoice: "",
    }));
    playNotificationAlert("input", "instead", () => ({
      notificationMode: "sound",
      notificationSpeechMode: "instead-of-sound",
      notificationSpeechVoice: "",
    }));
    await vi.runAllTimersAsync();
    expect(audio.started).toBe(0);
    expect(spoken).toEqual(["instead"]);

    playNotificationAlert("completion", "silent", () => ({
      notificationMode: "sound",
      notificationSpeechMode: "off",
      notificationSpeechVoice: "",
    }));
    await vi.runAllTimersAsync();
    expect(audio.started).toBe(1);
    expect(spoken).toEqual(["instead"]);

    audio.currentTime = SOUND_SECONDS;
    playNotificationAlert("completion", "after", () => ({
      notificationMode: "notifications-and-sound",
      notificationSpeechMode: "with-sound",
      notificationSpeechVoice: "",
    }));
    await vi.runAllTimersAsync();
    expect(audio.started).toBe(2);
    expect(spoken).toEqual(["instead", "after"]);
    vi.useRealTimers();
  });
});

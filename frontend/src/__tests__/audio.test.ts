/**
 * @jest-environment jsdom
 */

type AudioModule = typeof import('@/lib/audio');

const makeLocalStorageMock = () => {
  const store: Record<string, string> = {};
  return {
    getItem: jest.fn((key: string) => store[key] ?? null),
    setItem: jest.fn((key: string, value: string) => {
      store[key] = value;
    }),
    removeItem: jest.fn((key: string) => {
      delete store[key];
    }),
    clear: jest.fn(() => {
      Object.keys(store).forEach((key) => delete store[key]);
    }),
  };
};

type MockOscillator = {
  type: OscillatorType;
  frequency: { value: number };
  connect: jest.Mock;
  start: jest.Mock;
  stop: jest.Mock;
};

type MockGainNode = {
  disconnect: jest.Mock;
  gain: {
    value: number;
    setValueAtTime: jest.Mock;
    linearRampToValueAtTime: jest.Mock;
    exponentialRampToValueAtTime: jest.Mock;
  };
  connect: jest.Mock;
};

type MockBufferSource = {
  disconnect: jest.Mock;
  buffer: AudioBuffer | null;
  connect: jest.Mock;
  start: jest.Mock;
  stop: jest.Mock;
};

type MockAudioBuffer = {
  getChannelData: jest.Mock<Float32Array, [number]>;
};

type MockAudioCtx = {
  state: 'running' | 'suspended' | 'interrupted' | 'closed';
  currentTime: number;
  sampleRate: number;
  destination: Record<string, never>;
  resume: jest.Mock<Promise<void>>;
  decodeAudioData: jest.Mock<Promise<AudioBuffer>, [ArrayBuffer]>;
  createOscillator: jest.Mock<MockOscillator>;
  createGain: jest.Mock<MockGainNode>;
  createBuffer: jest.Mock<MockAudioBuffer, [number, number, number]>;
  createBufferSource: jest.Mock<MockBufferSource>;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const win = () => window as any;

function buildMockAudioContext(state: MockAudioCtx['state'] = 'running'): MockAudioCtx {
  const makeOscillator = (): MockOscillator => ({
    type: 'sine',
    frequency: { value: 0 },
    connect: jest.fn(),
    start: jest.fn(),
    stop: jest.fn(),
  });

  const makeGain = (): MockGainNode => ({
    disconnect: jest.fn(),
    gain: {
      value: 1,
      setValueAtTime: jest.fn(),
      linearRampToValueAtTime: jest.fn(),
      exponentialRampToValueAtTime: jest.fn(),
    },
    connect: jest.fn(),
  });

  const makeBufferSource = (): MockBufferSource => ({
    disconnect: jest.fn(),
    buffer: null,
    connect: jest.fn(),
    start: jest.fn(),
    stop: jest.fn(),
  });

  const makeAudioBuffer = (): MockAudioBuffer => ({
    getChannelData: jest.fn(() => new Float32Array(1)),
  });

  return {
    state,
    currentTime: 0,
    sampleRate: 44100,
    destination: {},
    resume: jest.fn().mockResolvedValue(undefined),
    decodeAudioData: jest.fn(async () => ({ decoded: true } as unknown as AudioBuffer)),
    createOscillator: jest.fn(makeOscillator),
    createGain: jest.fn(makeGain),
    createBuffer: jest.fn(makeAudioBuffer),
    createBufferSource: jest.fn(makeBufferSource),
  };
}

function installAudioContext(ctx: MockAudioCtx) {
  win().AudioContext = jest.fn(() => ctx);
  delete win().webkitAudioContext;
}

function installWebkitAudioContext(ctx: MockAudioCtx) {
  delete win().AudioContext;
  win().webkitAudioContext = jest.fn(() => ctx);
}

function removeAudioContext() {
  delete win().AudioContext;
  delete win().webkitAudioContext;
}

function loadAudioModule(): AudioModule {
  jest.resetModules();
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('@/lib/audio') as AudioModule;
}

async function flushAsyncWork(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

let localStorageMock: ReturnType<typeof makeLocalStorageMock>;

beforeEach(() => {
  localStorageMock = makeLocalStorageMock();
  Object.defineProperty(window, 'localStorage', {
    value: localStorageMock,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(window, 'navigator', {
    value: {
      ...window.navigator,
      userActivation: { hasBeenActive: true, isActive: true },
    },
    writable: true,
    configurable: true,
  });

  global.fetch = jest.fn(async () => ({
    ok: true,
    arrayBuffer: async () => new ArrayBuffer(8),
  })) as unknown as typeof fetch;

  jest.clearAllMocks();
});

afterEach(() => {
  jest.restoreAllMocks();
  removeAudioContext();
});

describe('audio.ts — mute helpers', () => {
  it('reads and writes the persisted mute preference', () => {
    const audio = loadAudioModule();

    expect(audio.isMuted()).toBe(false);

    audio.setMuted(true);
    expect(audio.isMuted()).toBe(true);

    expect(audio.toggleMuted()).toBe(false);
    expect(audio.isMuted()).toBe(false);
    expect(localStorageMock.setItem).toHaveBeenCalledWith(audio.MUTE_STORAGE_KEY, 'true');
    expect(localStorageMock.setItem).toHaveBeenCalledWith(audio.MUTE_STORAGE_KEY, 'false');
  });
});

describe('audio.ts — user activation and shared context', () => {
  it('plays the next turn and ask after a refresh when autoplay is allowed', async () => {
    const ctx = buildMockAudioContext();
    installAudioContext(ctx);
    win().navigator.userActivation = { hasBeenActive: false, isActive: false };
    const audio = loadAudioModule();

    audio.playTurnChime();
    audio.playAskSuccess();
    await flushAsyncWork();

    expect(audio.getTableAudioContext()).toBe(ctx);
    expect(ctx.createOscillator).toHaveBeenCalledTimes(2);
    expect(ctx.createBufferSource).toHaveBeenCalledTimes(1);
  });

  it('drops blocked cues and retries a pending unlock on the next gesture', async () => {
    const ctx = buildMockAudioContext('suspended');
    installAudioContext(ctx);
    ctx.resume.mockImplementationOnce(() => new Promise(() => {}));
    const audio = loadAudioModule();

    audio.unlockGameAudio();
    await flushAsyncWork();
    ctx.createBufferSource.mockClear();
    audio.playTurnChime();
    audio.playAskFail();

    expect(audio.getTableAudioContext()).toBeNull();
    expect(ctx.createOscillator).not.toHaveBeenCalled();
    expect(ctx.createBufferSource).not.toHaveBeenCalled();
    ctx.resume.mockImplementationOnce(async () => { ctx.state = 'running'; });
    audio.unlockGameAudio();
    expect(audio.getTableAudioContext()).toBe(ctx);
    expect(ctx.createBufferSource).not.toHaveBeenCalled();
    audio.playAskSuccess();
    expect(ctx.createBufferSource).toHaveBeenCalledTimes(1);
  });

  it('recovers an interrupted table on return and keeps listening for a gesture if still blocked', () => {
    const events = new EventTarget();
    const ctx = Object.assign(buildMockAudioContext(), { addEventListener: events.addEventListener.bind(events) });
    installAudioContext(ctx);
    const audio = loadAudioModule();
    const blocked = jest.fn();
    const stop = audio.watchGameAudio(blocked);
    expect(blocked).toHaveBeenLastCalledWith(false);

    ctx.state = 'interrupted';
    events.dispatchEvent(new Event('statechange'));
    expect(blocked).toHaveBeenLastCalledWith(true);
    const hidden = jest.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(ctx.resume).not.toHaveBeenCalled();

    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(ctx.resume).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event('focus'));
    expect(ctx.resume).toHaveBeenCalledTimes(2);
    window.dispatchEvent(new Event('pointerup'));
    window.dispatchEvent(new Event('keydown'));
    expect(ctx.resume).toHaveBeenCalledTimes(4);

    ctx.state = 'running';
    events.dispatchEvent(new Event('statechange'));
    expect(blocked).toHaveBeenLastCalledWith(false);
    stop?.();
    ctx.state = 'suspended';
    events.dispatchEvent(new Event('statechange'));
    window.dispatchEvent(new Event('pageshow'));
    window.dispatchEvent(new Event('pointerup'));
    expect(blocked).toHaveBeenLastCalledWith(false);
    expect(ctx.resume).toHaveBeenCalledTimes(4);
  });

  it('resumes interrupted audio for practice hands outside the game page', () => {
    const ctx = buildMockAudioContext();
    installAudioContext(ctx);
    const audio = loadAudioModule();
    audio.unlockGameAudio();
    ctx.state = 'interrupted';
    audio.playAskFail();
    expect(ctx.resume).toHaveBeenCalledTimes(1);
  });

  it('warms the shared context once and preloads the game sound files', async () => {
    const ctx = buildMockAudioContext('suspended');
    installAudioContext(ctx);
    const audio = loadAudioModule();

    audio.unlockGameAudio();
    await flushAsyncWork();

    expect(win().AudioContext).toHaveBeenCalledTimes(1);
    expect(ctx.resume).toHaveBeenCalledTimes(1);
    expect(ctx.createBuffer).toHaveBeenCalledWith(1, 1, ctx.sampleRate);
    expect(ctx.createBufferSource).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledTimes(8);
    expect(global.fetch).toHaveBeenNthCalledWith(1, '/sounds/askSuccess.mp3');
    expect(global.fetch).toHaveBeenNthCalledWith(2, '/sounds/woohoo.mp3');
    expect(global.fetch).toHaveBeenNthCalledWith(3, '/sounds/gunshot.mp3');
    expect(global.fetch).toHaveBeenNthCalledWith(4, '/sounds/askFail.mp3');
    expect(global.fetch).toHaveBeenNthCalledWith(5, '/sounds/uhohh.mp3');
    expect(global.fetch).toHaveBeenNthCalledWith(6, '/sounds/oh-no.mp3');
    expect(global.fetch).toHaveBeenNthCalledWith(7, '/sounds/declarationSuccess.mp3');
    expect(global.fetch).toHaveBeenNthCalledWith(8, '/sounds/declarationFail.mp3');
    expect(ctx.decodeAudioData).toHaveBeenCalledTimes(8);
  });

  it('reuses the unlocked shared context for synthesized sounds', async () => {
    const ctx = buildMockAudioContext();
    installAudioContext(ctx);
    const audio = loadAudioModule();

    audio.unlockGameAudio();
    await flushAsyncWork();
    expect(win().AudioContext).toHaveBeenCalledTimes(1);

    ctx.createOscillator.mockClear();
    ctx.createGain.mockClear();

    audio.playTurnChime();

    expect(win().AudioContext).toHaveBeenCalledTimes(1);
    expect(ctx.createOscillator).toHaveBeenCalledTimes(2);
    // One per tone, plus the shared game volume.
    expect(ctx.createGain).toHaveBeenCalledTimes(3);
  });

  it('falls back to webkitAudioContext when needed', async () => {
    const ctx = buildMockAudioContext();
    installWebkitAudioContext(ctx);
    const audio = loadAudioModule();

    audio.unlockGameAudio();
    await flushAsyncWork();
    audio.playTurnChime();

    expect(win().webkitAudioContext).toHaveBeenCalledTimes(1);
    expect(ctx.createOscillator).toHaveBeenCalledTimes(2);
  });
});

describe('audio.ts — synthesized gameplay sounds', () => {
  it('plays the deal cue through the shared context after unlock', async () => {
    const ctx = buildMockAudioContext();
    installAudioContext(ctx);
    const audio = loadAudioModule();

    audio.unlockGameAudio();
    await flushAsyncWork();
    ctx.createOscillator.mockClear();
    ctx.createGain.mockClear();

    audio.playDealSound();

    expect(ctx.createOscillator).toHaveBeenCalledTimes(10);
    expect(ctx.createGain).toHaveBeenCalledTimes(11);
  });

  it('is a no-op for synthesized sounds when muted', () => {
    const ctx = buildMockAudioContext();
    installAudioContext(ctx);
    localStorageMock.getItem.mockReturnValue('true');
    const audio = loadAudioModule();

    audio.playDealSound();
    audio.playTurnChime();

    expect(win().AudioContext).not.toHaveBeenCalled();
  });
});

describe('audio.ts — file-backed gameplay sounds', () => {
  it('plays from the preloaded buffer cache once unlocked', async () => {
    const ctx = buildMockAudioContext();
    installAudioContext(ctx);
    const audio = loadAudioModule();

    audio.unlockGameAudio();
    await flushAsyncWork();
    ctx.createBufferSource.mockClear();

    audio.playAskSuccess();

    expect(ctx.createBufferSource).toHaveBeenCalledTimes(1);
    const source = ctx.createBufferSource.mock.results[0].value as MockBufferSource;
    expect(source.start).toHaveBeenCalledWith(0);
  });

  it('lazy-loads a randomly selected success sound and plays it once decoding completes', async () => {
    const ctx = buildMockAudioContext();
    installAudioContext(ctx);
    const audio = loadAudioModule();
    const randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0.4);

    audio.playAskSuccess();
    await flushAsyncWork();

    expect(win().AudioContext).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledWith('/sounds/woohoo.mp3');
    expect(ctx.decodeAudioData).toHaveBeenCalledTimes(1);
    expect(ctx.createBufferSource).toHaveBeenCalledTimes(1);

    randomSpy.mockRestore();
  });

  it('lazy-loads a randomly selected fail sound and plays it once decoding completes', async () => {
    const ctx = buildMockAudioContext();
    installAudioContext(ctx);
    const audio = loadAudioModule();
    const randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0.9);

    audio.playAskFail();
    await flushAsyncWork();

    expect(win().AudioContext).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledWith('/sounds/oh-no.mp3');
    expect(ctx.decodeAudioData).toHaveBeenCalledTimes(1);
    expect(ctx.createBufferSource).toHaveBeenCalledTimes(1);

    randomSpy.mockRestore();
  });

  it('does not attempt file playback when muted', () => {
    const ctx = buildMockAudioContext();
    installAudioContext(ctx);
    localStorageMock.getItem.mockReturnValue('true');
    const audio = loadAudioModule();

    audio.playAskFail();
    audio.playDeclarationSuccess();
    audio.playDeclarationFail();

    expect(global.fetch).not.toHaveBeenCalled();
    expect(win().AudioContext).not.toHaveBeenCalled();
  });

  it('fails silently when fetch is unavailable during unlock', () => {
    const ctx = buildMockAudioContext();
    installAudioContext(ctx);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as any).fetch = undefined;
    const audio = loadAudioModule();

    expect(() => audio.unlockGameAudio()).not.toThrow();
  });

  it('fails silently when the AudioContext constructor throws', () => {
    win().AudioContext = jest.fn(() => {
      throw new Error('blocked');
    });
    const audio = loadAudioModule();

    expect(() => audio.unlockGameAudio()).not.toThrow();
    expect(() => audio.playAskSuccess()).not.toThrow();
    expect(() => audio.playTurnChime()).not.toThrow();
  });
});

describe('audio.ts — game volume', () => {
  it('sends every effect through one level that follows the setting, even mid-sound', async () => {
    localStorageMock.setItem('literati:volume', '0.2');
    const ctx = buildMockAudioContext('running');
    installAudioContext(ctx);
    const audio = loadAudioModule();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { soundManager } = require('@/lib/soundManager') as typeof import('@/lib/soundManager');
    audio.unlockGameAudio();
    await flushAsyncWork();
    ctx.createBufferSource.mockClear();

    audio.playAskSuccess();
    audio.playTurnChime();

    const gains = ctx.createGain.mock.results.map(result => result.value as MockGainNode);
    const output = gains.find(node => node.connect.mock.calls.some(([to]) => to === ctx.destination))!;
    expect(ctx.createBufferSource.mock.results[0].value.connect).toHaveBeenCalledWith(output);
    const tones = gains.filter(node => node !== output);
    expect(tones).toHaveLength(2);
    for (const tone of tones) expect(tone.connect).toHaveBeenCalledWith(output);

    expect(output.gain.value).toBe(0.2);
    soundManager.setVolume(0.5);
    expect(output.gain.value).toBe(0.5);
    audio.setMuted(true);
    expect(output.gain.value).toBe(0);
    audio.setMuted(false);
    expect(output.gain.value).toBe(0.5);
  });
});

describe('reward sounds', () => {
  it('drops a dismissed popup while decoding and plays the unwrap sound at the current volume', async () => {
    const ctx = buildMockAudioContext();
    installAudioContext(ctx);
    const audio = loadAudioModule();
    let level = 0.7;
    const volume = () => level;
    const closePopup = audio.playRewardSound('popup', volume);
    closePopup?.();
    audio.playRewardSound('unwrap', volume);
    await flushAsyncWork();

    expect(global.fetch).toHaveBeenCalledWith('/sounds/reward-popup.mp3');
    expect(global.fetch).toHaveBeenCalledWith('/sounds/reward-unwrap.mp3');
    expect(ctx.createBufferSource).toHaveBeenCalledTimes(1);
    const source = ctx.createBufferSource.mock.results[0].value;
    const gain = ctx.createGain.mock.results[1].value;
    expect(source.start).toHaveBeenCalledTimes(1);
    expect(gain.gain.value).toBe(0.7);
    level = 0.2;
    window.dispatchEvent(new Event(audio.AUDIO_SETTINGS_CHANGED));
    expect(gain.gain.value).toBe(0.2);
    audio.setMuted(true);
    expect(source.stop).toHaveBeenCalledTimes(1);
    audio.playRewardSound('popup', volume);
    await flushAsyncWork();
    expect(ctx.createBufferSource).toHaveBeenCalledTimes(1);
  });

  it('keeps a browser-blocked popup silent when unwrap unlocks playback', async () => {
    const ctx = buildMockAudioContext('suspended');
    installAudioContext(ctx);
    win().navigator.userActivation = { hasBeenActive: false, isActive: false };
    const audio = loadAudioModule();
    audio.playRewardSound('popup', () => 1);
    await flushAsyncWork();
    expect(ctx.createBufferSource).not.toHaveBeenCalled();
    ctx.resume.mockImplementation(async () => { ctx.state = 'running'; });
    const closeGift = audio.playRewardSound('unwrap', () => 1);
    await flushAsyncWork();
    expect(ctx.createBufferSource).toHaveBeenCalledTimes(1);
    closeGift?.();
    expect(ctx.createBufferSource.mock.results[0].value.stop).toHaveBeenCalledTimes(1);
  });
});

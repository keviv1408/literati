/**
 * Runs in each player's page, before the app does. Every 50 ms it notes how loud each player's tone is in what this
 * browser receives and in what the app plays. It also notes the browser's own numbers and what the call object says.
 */
export function meter(tones) {
  const SILENCE_DB = -200;
  const samples = [];
  const stats = [];
  const events = [];
  const tracks = new Map();
  /** Track ID to player ID. */
  const owners = new Map();
  const connections = [];
  const lastSeen = new Map();
  let context;
  let call;

  // The browser's noise filter takes a steady tone for noise.
  const { getUserMedia } = MediaDevices.prototype;
  MediaDevices.prototype.getUserMedia = function (constraints) {
    const audio = constraints?.audio && {
      ...(constraints.audio === true ? {} : constraints.audio), echoCancellation: false, noiseSuppression: false, autoGainControl: false,
    };
    return getUserMedia.call(this, { ...constraints, audio });
  };

  window.RTCPeerConnection = class extends window.RTCPeerConnection {
    constructor(...args) {
      super(...args);
      connections.push(this);
      this.addEventListener('track', ({ track }) => _listenTo(track));
    }
  };

  function _listenTo(track) {
    if (track.kind !== 'audio' || tracks.has(track.id)) return;
    context ??= new AudioContext();
    const stream = new MediaStream([track]);
    // Without an element that plays it, Chrome gives no sound of a received track.
    const element = new Audio();
    element.muted = true;
    element.srcObject = stream;
    element.play().catch(() => {});
    const analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0;
    context.createMediaStreamSource(stream).connect(analyser);
    tracks.set(track.id, { analyser, element, bins: new Float32Array(analyser.frequencyBinCount) });
  }

  /** The loudness of each tone in these received tracks. */
  function _loudness(ids) {
    return Object.fromEntries(Object.entries(tones).map(([player, hertz]) => {
      let loudest = SILENCE_DB;
      for (const id of ids) {
        const { analyser, bins } = tracks.get(id);
        const bin = Math.round(hertz * analyser.fftSize / context.sampleRate);
        loudest = Math.max(loudest, bins[bin - 1], bins[bin], bins[bin + 1]);
      }
      return [player, Math.max(Math.round(loudest), SILENCE_DB)];
    }));
  }

  /** The app's audio elements: what each one does, and the tracks that a player can hear. */
  function _elements() {
    const audio = {};
    const audible = [];
    for (const element of document.querySelectorAll('audio[data-player-id]')) {
      const live = element.srcObject?.getAudioTracks().filter(({ readyState, enabled }) => readyState === 'live' && enabled) ?? [];
      live.forEach(_listenTo);
      const isPlaying = !element.muted && element.volume > 0 && !element.paused && live.length > 0;
      audio[element.dataset.playerId] = isPlaying ? 'playing' : element.muted ? 'muted' : element.paused ? 'paused' : 'no live track';
      if (isPlaying) audible.push(...live.map(({ id }) => id));
    }
    return { audio, audible };
  }

  const _isAllowed = (limit) => limit !== false && limit?.audio !== false;
  const _reasons = (off) => Object.keys(off ?? {}).filter((reason) => off[reason]).sort();

  function _look() {
    const people = call.participants();
    const { local, ...others } = people;
    for (const { user_id: id, tracks: { audio: { persistentTrack } } } of Object.values(others)) {
      if (!persistentTrack) continue;
      _listenTo(persistentTrack);
      owners.set(persistentTrack.id, id);
    }
    return {
      mic: local?.tracks.audio.state,
      listed: Object.keys(people).length,
      counted: call.participantCounts().present,
      others: Object.fromEntries(Object.values(others).map(({ user_id: id, permissions, tracks: { audio } }) => [id, {
        audio: audio.state, off: _reasons(audio.off), hearsMe: _isAllowed(permissions?.canReceive?.byUserId?.[local.user_id]),
      }])),
      mayNotHear: Object.keys(local?.permissions?.canReceive?.byUserId ?? {}).sort(),
    };
  }

  function _note(kind, more) {
    events.push({ at: Date.now(), kind, ...more });
  }

  function _noteChange(kind, value) {
    const text = JSON.stringify(value ?? null);
    if (lastSeen.get(kind) === text) return;
    lastSeen.set(kind, text);
    _note(kind, { value: value ?? null });
  }

  let modules;
  function _findDaily() {
    // Webpack hands its loader to whoever adds a chunk.
    if (!modules) window.webpackChunk_N_E?.push([[Symbol('meter')], {}, (load) => { modules = load.c; }]);
    const id = Object.keys(modules ?? {}).find((name) => name.includes('/@daily-co/daily-js/'));
    return modules?.[id]?.exports.default;
  }

  let daily;
  function _watchCall() {
    daily ??= _findDaily();
    const current = daily?.getCallInstance();
    if (current === call) return;
    call = current;
    if (!call) return;
    _note('call object');
    for (const name of ['joining-meeting', 'joined-meeting', 'participant-joined', 'participant-left', 'participant-counts-updated']) {
      call.on(name, () => _note(name, _look()));
    }
    for (const name of ['left-meeting', 'error', 'nonfatal-error', 'camera-error']) {
      call.on(name, (event) => _note(name, { message: event?.errorMsg, type: event?.error?.type ?? event?.type }));
    }
    call.on('network-connection', ({ type, event, sfu_id: server }) => _note('network-connection', { type, event, server }));
    call.on('network-quality-change', ({ networkState: state, networkStateReasons: reasons }) => _note('network-quality-change', { state, reasons }));
    call.on('cpu-load-change', ({ cpuLoadState: state, cpuLoadStateReason: reason }) => _note('cpu-load-change', { state, reason }));
    call.on('active-speaker-change', ({ activeSpeaker }) => _note('speaker', {
      id: Object.values(call.participants()).find((person) => person.session_id === activeSpeaker?.peerId)?.user_id,
    }));
  }

  /** No address of anybody, only counts. */
  async function _count() {
    const row = { at: Date.now(), sent: 0, tracks: {}, links: [], out: [] };
    for (const connection of connections) {
      if (connection.connectionState === 'closed') continue;
      for (const stat of (await connection.getStats()).values()) {
        if (stat.type === 'candidate-pair' && stat.nominated) row.links.push({ bytes: stat.bytesReceived, rtt: stat.currentRoundTripTime });
        if (stat.kind !== 'audio') continue;
        if (stat.type === 'outbound-rtp') row.sent += stat.bytesSent;
        if (stat.type === 'remote-inbound-rtp') row.out.push({ lost: stat.packetsLost, rtt: stat.roundTripTime });
        const owner = stat.type === 'inbound-rtp' && owners.get(stat.trackIdentifier);
        if (!owner) continue;
        const sum = row.tracks[owner] ??= { packets: 0, bytes: 0, lost: 0, concealed: 0 };
        sum.packets += stat.packetsReceived;
        sum.bytes += stat.bytesReceived;
        sum.lost += stat.packetsLost;
        sum.concealed += stat.concealedSamples ?? 0;
      }
    }
    stats.push(row);
  }

  async function _watchTopology() {
    const { topology } = await call?.getNetworkTopology().catch(() => ({ topology: 'failed' })) ?? {};
    _noteChange('topology', topology);
  }

  setInterval(() => {
    const { audio, audible } = _elements();
    for (const { analyser, bins } of tracks.values()) analyser.getFloatFrequencyData(bins);
    samples.push({ at: Date.now(), got: _loudness([...tracks.keys()]), played: _loudness(audible), clock: context?.currentTime ?? null, audio });
    _watchCall();
    if (call) _noteChange('state', _look());
    _noteChange('message', document.querySelector('.header-voice-error')?.textContent);
  }, 50);
  void (async () => {
    for (;;) {
      // A connection can close meanwhile.
      await _count().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  })();
  setInterval(() => void _watchTopology(), 1_000);

  window.addEventListener('click', ({ target }) => {
    const button = target.closest?.('button');
    if (button) _note('click', { button: button.getAttribute('aria-label') ?? button.textContent });
  }, true);

  window.meter = {
    sessionId: () => call?.participants().local?.session_id,
    drain: () => ({ samples: samples.splice(0), stats: stats.splice(0), events: events.splice(0) }),
  };
}

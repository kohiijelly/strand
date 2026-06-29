// export.ts — renders the current GraphSpec to a 320 kbps MP3 via
// OfflineAudioContext + lamejs (in a Worker).
//
// What gets rendered:
//   - Every loaded deck, with its current playbackRate (sync state).
//   - Every stem's current effect chain, including the user's latest mix
//     routes and slider gains.
//   - Pending events (xfade, swap, transition) replayed from t=0 of the
//     offline render — so a 16-bar transition exported immediately after
//     `transition(...)` is hit becomes a 16-bar MP3 of that transition.
//
// What does NOT get rendered:
//   - Conditional ops (`every`, `sometimes`) are evaluated *once* per chain
//     build (the Web Audio render is deterministic from the spec) — same as
//     live playback in this milestone.
//
// Sample rate is 44.1 kHz; bitrate is 320 kbps. Channels are stereo.

import {
  barsToSeconds,
  audioEngine,
  type LoadedDeckSnapshot,
} from './engine';
import {
  buildChain,
  resolveMixRoutes,
  resolveSoloMix,
  type GraphSpec,
  type ScheduledEvent,
} from './graph';
import { DECK_KEYS, STEM_NAMES, type DeckKey, type StemName } from './stems';

import MP3Worker from './mp3Worker?worker';

const SAMPLE_RATE = 44100;
const KBPS = 320;
const MIXBUS_RAMP = 0.02;

export type ExportRange =
  | { kind: 'bars'; bars: number }
  | { kind: 'whole' };

export type ExportResult = {
  blob: Blob;
  filename: string;
  durationSec: number;
};

/** Build the offline rendering, encode it to MP3, and return a downloadable
 *  Blob. Caller is responsible for triggering the download (e.g. via
 *  URL.createObjectURL + an <a download> click). */
export async function exportToMp3(range: ExportRange): Promise<ExportResult> {
  const spec = audioEngine.getCurrentSpec();
  const snapshots = collectSnapshots();
  if (Object.values(snapshots).every((v) => v === null)) {
    throw new Error('no decks loaded — nothing to export');
  }

  const refBpm = snapshots.a?.bpm ?? snapshots.b?.bpm ?? 120;
  const durationSec = computeDurationSec(range, refBpm, snapshots);
  if (durationSec <= 0) {
    throw new Error('export duration is zero (deck is at end of track?)');
  }

  const buffer = await renderOffline(spec, snapshots, durationSec);

  const left = buffer.getChannelData(0);
  // Mono buffers: duplicate the channel into the right side. Almost no
  // browser delivers mono these days, but guarding is cheap.
  const right =
    buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : left;

  const blob = await encodeInWorker(left, right, buffer.sampleRate, KBPS);
  return {
    blob,
    filename: `strand-mix-${timestamp()}.mp3`,
    durationSec,
  };
}

// --------------------------------------------------------------------------
// Offline rendering
// --------------------------------------------------------------------------

function collectSnapshots(): Record<DeckKey, LoadedDeckSnapshot | null> {
  return {
    a: audioEngine.getDeckSnapshot('a'),
    b: audioEngine.getDeckSnapshot('b'),
  };
}

function computeDurationSec(
  range: ExportRange,
  refBpm: number,
  snapshots: Record<DeckKey, LoadedDeckSnapshot | null>,
): number {
  if (range.kind === 'bars') {
    return barsToSeconds(range.bars, refBpm);
  }
  // 'whole' = the remainder of the longest deck from its current position
  let max = 0;
  for (const d of DECK_KEYS) {
    const s = snapshots[d];
    if (!s) continue;
    // Take playbackRate into account: at 0.5× rate, the same audible time
    // covers half the media. We render in audible (wall-clock) time, so:
    const remaining = (s.duration - s.position) / s.playbackRate;
    if (remaining > max) max = remaining;
  }
  return max;
}

async function renderOffline(
  spec: GraphSpec,
  snapshots: Record<DeckKey, LoadedDeckSnapshot | null>,
  durationSec: number,
): Promise<AudioBuffer> {
  const frames = Math.ceil(durationSec * SAMPLE_RATE);
  const ctx = new OfflineAudioContext(2, frames, SAMPLE_RATE);
  const master = ctx.createGain();
  master.connect(ctx.destination);

  // Build the per-deck plumbing inside the offline context. Mirrors engine.ts.
  const deckMasters: Partial<Record<DeckKey, GainNode>> = {};
  const mixBusGains: Partial<
    Record<DeckKey, Record<StemName, GainNode>>
  > = {};
  const loaded = new Set<DeckKey>();

  for (const deckKey of DECK_KEYS) {
    const snap = snapshots[deckKey];
    if (!snap) continue;
    loaded.add(deckKey);

    const deckMaster = ctx.createGain();
    deckMaster.connect(master);
    deckMasters[deckKey] = deckMaster;

    const busGains = {} as Record<StemName, GainNode>;
    const chains = {} as ReturnType<typeof buildChain> extends infer C
      ? Record<StemName, C>
      : never;
    for (const stem of STEM_NAMES) {
      const slider = ctx.createGain();
      const { volume, muted } = snap.sliderGains[stem];
      slider.gain.value = muted ? 0 : volume;

      const bus = ctx.createGain();
      bus.gain.value = 1; // will be overridden by mix routing below

      const chain = buildChain(
        { ctx: ctx as unknown as AudioContext, bpm: snap.bpm },
        spec.decks[deckKey].stems[stem],
      );

      chain.output.connect(slider);
      slider.connect(bus);
      bus.connect(deckMaster);

      busGains[stem] = bus;
      (chains as Record<StemName, ReturnType<typeof buildChain>>)[stem] = chain;
    }
    mixBusGains[deckKey] = busGains;
    resolveSoloMix(
      ctx,
      chains as Record<StemName, ReturnType<typeof buildChain>>,
    );

    // Schedule the buffer sources to play from the deck's current position
    // for the entire export window, at the deck's playback rate.
    for (const stem of STEM_NAMES) {
      const src = ctx.createBufferSource();
      src.buffer = snap.buffers[stem];
      src.playbackRate.value = snap.playbackRate;
      const chain = (chains as Record<
        StemName,
        ReturnType<typeof buildChain>
      >)[stem];
      src.connect(chain.input);
      // start(when, offset) — offset is in the source's own time, before
      // playbackRate is applied. So a position of 30s plays second 30 of
      // the original at whatever rate is set.
      src.start(0, snap.position);
    }
  }

  // Mix-bus gains for routing.
  const resolved = resolveMixRoutes(spec, loaded);
  for (const d of DECK_KEYS) {
    const busGains = mixBusGains[d];
    if (!busGains) continue;
    for (const stem of STEM_NAMES) {
      busGains[stem].gain.setValueAtTime(resolved[d][stem], 0);
    }
  }

  // Replay scheduled events against the offline timeline.
  scheduleEventsOffline(spec.events, deckMasters, mixBusGains, snapshots);

  return await ctx.startRendering();
}

function scheduleEventsOffline(
  events: readonly ScheduledEvent[],
  deckMasters: Partial<Record<DeckKey, GainNode>>,
  mixBusGains: Partial<Record<DeckKey, Record<StemName, GainNode>>>,
  snapshots: Record<DeckKey, LoadedDeckSnapshot | null>,
): void {
  for (const ev of events) {
    const fromMaster = deckMasters[ev.from];
    const toMaster = deckMasters[ev.to];
    if (!fromMaster || !toMaster) continue;
    const fromBpm = snapshots[ev.from]?.bpm ?? 120;

    if (ev.type === 'xfade') {
      const dur = barsToSeconds(ev.bars, fromBpm);
      fromMaster.gain.setValueAtTime(1, 0);
      fromMaster.gain.linearRampToValueAtTime(0, dur);
      toMaster.gain.setValueAtTime(0, 0);
      toMaster.gain.linearRampToValueAtTime(1, dur);
    } else if (ev.type === 'swap') {
      const fromBus = mixBusGains[ev.from]?.[ev.stem];
      const toBus = mixBusGains[ev.to]?.[ev.stem];
      if (!fromBus || !toBus) continue;
      fromBus.gain.setValueAtTime(fromBus.gain.value, 0);
      fromBus.gain.linearRampToValueAtTime(0, MIXBUS_RAMP);
      toBus.gain.setValueAtTime(toBus.gain.value, 0);
      toBus.gain.linearRampToValueAtTime(1, MIXBUS_RAMP);
    } else {
      // transition
      const barSec = barsToSeconds(1, fromBpm);
      for (const at of ev.ats) {
        const t = at.atBars * barSec;
        const fromBus = mixBusGains[ev.from]?.[at.stem];
        const toBus = mixBusGains[ev.to]?.[at.stem];
        if (!fromBus || !toBus) continue;
        fromBus.gain.setValueAtTime(fromBus.gain.value, t);
        fromBus.gain.linearRampToValueAtTime(0, t + MIXBUS_RAMP);
        toBus.gain.setValueAtTime(toBus.gain.value, t);
        toBus.gain.linearRampToValueAtTime(1, t + MIXBUS_RAMP);
      }
    }
  }
}

// --------------------------------------------------------------------------
// Worker glue
// --------------------------------------------------------------------------

function encodeInWorker(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  kbps: number,
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const w = new MP3Worker();
    w.onmessage = (e: MessageEvent) => {
      const out = e.data as
        | { ok: true; blob: Blob }
        | { ok: false; error: string };
      w.terminate();
      if (out.ok) resolve(out.blob);
      else reject(new Error(out.error));
    };
    w.onerror = (err: ErrorEvent) => {
      w.terminate();
      reject(new Error(err.message || 'mp3 worker crashed'));
    };
    // Copy to a fresh buffer before transferring; the AudioBuffer's channel
    // data is owned by the offline ctx and might still be referenced.
    const l = new Float32Array(left);
    const r = new Float32Array(right);
    w.postMessage(
      { left: l, right: r, sampleRate, kbps },
      [l.buffer, r.buffer],
    );
  });
}

// --------------------------------------------------------------------------
// Helpers
// --------------------------------------------------------------------------

function timestamp(): string {
  const d = new Date();
  const pad = (n: number) => n.toString().padStart(2, '0');
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  );
}

/** Trigger a download for the given blob. Safe to call from any user
 *  gesture; browsers gate downloads behind that. */
export function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Free the object URL once the browser has had a moment to start the
  // download.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

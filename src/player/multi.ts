// Multi-screen playback: up to four live channels at once.
// Android / Fire TV: separate native players drawn over the app at each box (see MultiScreen.java).
// Elsewhere: a <video> element in each box (hls.js for HLS, mpegts.js for raw MPEG-TS).
import Hls from 'hls.js';
import mpegts from 'mpegts.js';
import { OrbitPlayer } from '../core/native';
import { NATIVE, PLATFORM, PLAYER_UA } from '../core/platform';
import { settings } from '../sources/library';

export type MultiState = 'loading' | 'buffering' | 'playing' | 'error' | 'idle' | 'ended';
export interface MultiBackend {
  /** How many screens this device can play at once. */
  capacity(): Promise<number>;
  load(slot: number, url: string, box: HTMLElement): void;
  layout(slot: number, box: HTMLElement): void;
  audio(slot: number): void;
  stop(slot?: number): void;
  visible(v: boolean): void;
  destroy(): void;
}

const nativeRect = (el: HTMLElement) => {
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height, vw: window.innerWidth, vh: window.innerHeight, dpr: window.devicePixelRatio || 1 };
};

class NativeMulti implements MultiBackend {
  private sub = OrbitPlayer.addListener('multiState', e => this.on(e.slot, e.state as MultiState, e.message));
  constructor(private on: (slot: number, s: MultiState, msg?: string) => void) {}
  capacity() { return OrbitPlayer.multiInfo().then(r => r.capacity || 2).catch(() => 2); }
  load(slot: number, url: string, box: HTMLElement) {
    if (!box.getBoundingClientRect().width) console.warn('[orbit] multi box has no width', slot);
    OrbitPlayer.multiLoad({ slot, url, headers: { 'User-Agent': PLAYER_UA }, rect: nativeRect(box) }).catch(() => this.on(slot, 'error', 'The stream could not be played.'));
  }
  layout(slot: number, box: HTMLElement) { OrbitPlayer.multiRect({ slot, rect: nativeRect(box) }).catch(() => {}); }
  audio(slot: number) { OrbitPlayer.multiAudio({ slot }).catch(() => {}); }
  stop(slot?: number) { OrbitPlayer.multiStop(slot == null ? {} : { slot }).catch(() => {}); }
  visible(v: boolean) { OrbitPlayer.multiVisible({ visible: v }).catch(() => {}); }
  destroy() { this.stop(); this.sub.then(h => h.remove()).catch(() => {}); }
}

interface WebSlot { v: HTMLVideoElement; hls?: Hls; ts?: mpegts.Player }

class WebMulti implements MultiBackend {
  private slots: (WebSlot | null)[] = [null, null, null, null];
  private heard = -1;
  constructor(private on: (slot: number, s: MultiState, msg?: string) => void) {}
  capacity() { return Promise.resolve(PLATFORM === 'ios' || PLATFORM === 'android' ? 2 : 4); }
  load(slot: number, url: string, box: HTMLElement) {
    this.stop(slot);
    const v = document.createElement('video');
    v.className = 'mv-el';
    v.setAttribute('playsinline', '');
    v.autoplay = true;
    v.muted = slot !== this.heard;
    box.appendChild(v);
    const s: WebSlot = { v };
    this.slots[slot] = s;
    v.addEventListener('playing', () => this.on(slot, 'playing'));
    v.addEventListener('waiting', () => this.on(slot, 'buffering'));
    const fail = () => this.on(slot, 'error', 'The stream could not be played.');
    const hlsUrl = /\.m3u8(\?|$)/i.test(url);
    if (hlsUrl && !v.canPlayType('application/vnd.apple.mpegurl') && Hls.isSupported()) {
      s.hls = new Hls({ lowLatencyMode: false, maxBufferLength: 10 });
      s.hls.on(Hls.Events.ERROR, (_e, d) => { if (d.fatal) fail(); });
      s.hls.loadSource(url);
      s.hls.attachMedia(v);
    } else if (!hlsUrl && mpegts.isSupported()) {
      s.ts = mpegts.createPlayer({ type: 'mpegts', isLive: true, url }, { enableStashBuffer: false, liveBufferLatencyChasing: true });
      s.ts.on(mpegts.Events.ERROR, fail);
      s.ts.attachMediaElement(v);
      s.ts.load();
    } else {
      v.src = url;
      v.addEventListener('error', fail);
    }
    v.play().catch(() => {});
    this.on(slot, 'loading');
  }
  layout() {}
  audio(slot: number) {
    this.heard = slot;
    this.slots.forEach((s, i) => { if (s) s.v.muted = i !== slot; });
  }
  stop(slot?: number) {
    if (slot == null) { this.slots.forEach((_, i) => this.stop(i)); return; }
    const s = this.slots[slot];
    if (!s) return;
    try { s.hls?.destroy(); } catch {}
    try { s.ts?.destroy(); } catch {}
    s.v.removeAttribute('src');
    s.v.load();
    s.v.remove();
    this.slots[slot] = null;
  }
  visible() {}
  destroy() { this.stop(); }
}

/** Android's own players unless the viewer picked the web player in Settings. */
export function createMulti(on: (slot: number, s: MultiState, msg?: string) => void): MultiBackend {
  return NATIVE && PLATFORM === 'android' && settings.value.engine !== 'web' ? new NativeMulti(on) : new WebMulti(on);
}

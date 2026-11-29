// In-app updates (Android: Fire TV, Android TV, phones). Every published build comes with a small
// version.json next to the APK. When the app starts, and once a day after that, it compares that
// build number with its own (at every start, then every half hour and on returning to the app); if a
// newer one is out, Home shows a message with Update now / Later.
// Update now downloads the APK into the app's cache and opens Android's installer: the viewer
// presses Install and keeps their playlists and settings.
import { signal } from '@preact/signals';
import { OrbitPlayer } from './native';
import { PLATFORM } from './platform';
import { store } from './storage';
import { getText } from './http';

const BASE = 'https://github.com/hussainaaqib6/orbit-tv/releases/download/latest/';
export const UPDATE_LINK = 'is.gd/CKdeTx';
const DAY = 24 * 3600 * 1000;

export interface UpdateInfo { versionCode: number; versionName?: string; notes?: string }
/** A newer build than this one, once found. */
export const updateAvailable = signal<UpdateInfo | null>(null);
/** While downloading or installing: what to show in the message. */
export const updateStatus = signal<string>('');

export const updatesSupported = PLATFORM === 'android';

const RECHECK = 10 * 60 * 1000;
/** This build's number, for Settings → About. */
export const myVersion = signal<{ versionName: string; versionCode: number } | null>(null);

/**
 * Looks for a newer build (the file is tiny, so this is cheap; repeated calls within ten minutes
 * reuse the last answer unless `fresh`). `asked`: the viewer pressed Check for updates, so a build
 * put off with Later shows too. Never throws. Returns true when a newer build is out.
 */
export async function checkForUpdate(fresh = false, asked = false): Promise<boolean> {
  if (!updatesSupported) return false;
  const now = Date.now();
  if (!fresh && now - store.get<number>('updateCheckedAt', 0) < RECHECK) {
    const known = store.get<UpdateInfo | null>('updateKnown', null);
    return known ? offer(known, asked) : false;
  }
  try {
    // A different address each time, so no cache in between hands back an old answer.
    const info = JSON.parse(await getText(`${BASE}version.json?t=${now}`, { timeoutMs: 15000 })) as UpdateInfo;
    store.set('updateCheckedAt', now);
    if (!info || typeof info.versionCode !== 'number') return false;
    store.set('updateKnown', info);
    return offer(info, asked);
  } catch (e) {
    console.info('[orbit] update check failed', e instanceof Error ? e.message : e);
    return false;
  }
}

async function offer(info: UpdateInfo, asked: boolean): Promise<boolean> {
  const mine = await OrbitPlayer.appInfo().catch(() => null);
  if (mine) myVersion.value = mine;
  if (!mine || info.versionCode <= mine.versionCode) { updateAvailable.value = null; return false; }
  // Later puts off this build for a day; a newer build than the one put off shows straight away.
  const later = store.get<{ until: number; code: number } | null>('updateLater', null);
  if (!asked && later && Date.now() < later.until && info.versionCode <= later.code) return true;
  updateAvailable.value = info;
  return true;
}

/** Later: hide the message for a day (or until an even newer build comes out). */
export function remindLater() {
  store.set('updateLater', { until: Date.now() + DAY, code: updateAvailable.value?.versionCode ?? 0 });
  updateAvailable.value = null;
}

let progressHooked = false;
/** Downloads the new build and opens the installer. */
export async function installUpdate(): Promise<void> {
  if (!updatesSupported || updateStatus.value.startsWith('Downloading')) return;
  if (!progressHooked) {
    progressHooked = true;
    OrbitPlayer.addListener('progress', e => {
      if (e.id !== 'update' || !e.total) return;
      updateStatus.value = `Downloading… ${Math.min(100, Math.round((e.bytes / e.total) * 100))}%`;
    });
  }
  updateStatus.value = 'Downloading…';
  try {
    const r = await OrbitPlayer.download({ url: `${BASE}OrbitTV.apk`, name: 'update_apk', timeoutMs: 300000, progressId: 'update' });
    if (r.status >= 400 || r.size < 1_000_000) throw new Error(`download failed (${r.status})`);
    const res = await OrbitPlayer.installUpdate({ path: r.path });
    if (res.needsPermission) {
      updateStatus.value = res.settingsOpened
        ? 'Allow Matrix 8K Player to install apps on the screen that opened, then press Update now again.'
        : 'Turn on installing apps for Matrix 8K Player (Settings → My Fire TV → Developer options → Install unknown apps), then press Update now again.';
    } else {
      updateStatus.value = 'Press Install on the next screen.';
    }
  } catch (e) {
    updateStatus.value = `The update couldn't be downloaded. Try again, or install it from ${UPDATE_LINK} in Downloader.`;
    console.info('[orbit] update download failed', e instanceof Error ? e.message : e);
  }
}

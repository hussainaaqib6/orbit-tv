// In-app updates (Android: Fire TV, Android TV, phones). Every published build comes with a small
// version.json next to the APK. When the app starts, and once a day after that, it compares that
// build number with its own; if a newer one is out, Home shows a message with Update now / Later.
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

/** Looks for a newer build (at most once a day unless `force`). Never throws. */
export async function checkForUpdate(force = false): Promise<void> {
  if (!updatesSupported) return;
  const now = Date.now();
  if (!force && now - store.get<number>('updateCheckedAt', 0) < DAY) {
    // Checked recently: still show what was found last time (unless put off with Later).
    const known = store.get<UpdateInfo | null>('updateKnown', null);
    if (known) await offer(known);
    return;
  }
  try {
    const info = JSON.parse(await getText(`${BASE}version.json`, { timeoutMs: 15000 })) as UpdateInfo;
    store.set('updateCheckedAt', now);
    if (!info || typeof info.versionCode !== 'number') return;
    store.set('updateKnown', info);
    await offer(info);
  } catch (e) {
    console.info('[orbit] update check failed', e instanceof Error ? e.message : e);
  }
}

async function offer(info: UpdateInfo) {
  const mine = await OrbitPlayer.appInfo().catch(() => null);
  if (!mine || info.versionCode <= mine.versionCode) { updateAvailable.value = null; return; }
  if (Date.now() < store.get<number>('updateLaterUntil', 0)) return;
  updateAvailable.value = info;
}

/** Later: hide the message for a day. */
export function remindLater() {
  store.set('updateLaterUntil', Date.now() + DAY);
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

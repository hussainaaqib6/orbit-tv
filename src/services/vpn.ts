// The app's own VPN (Android / Fire TV): a WireGuard tunnel for this app's traffic only.
// The provider turns it on for a TV from the admin page, which sends that TV its WireGuard settings
// (see remoteSetup.ts). The viewer can switch it off in Settings → Playlists.
// If the VPN server can't be reached the app uses the normal connection and tries again every few
// minutes, so a VPN problem never stops the TV from playing.
import { signal } from '@preact/signals';
import { OrbitPlayer, type VpnInfo } from '../core/native';
import { NATIVE, PLATFORM } from '../core/platform';
import { settings, updateSettings } from '../sources/library';

export const vpnSupported = NATIVE && PLATFORM === 'android';
export const vpnInfo = signal<VpnInfo>({ state: 'off' });

const RETRY_MS = 5 * 60 * 1000;
let retry = 0;
let busy: Promise<VpnInfo> | null = null;

if (vpnSupported) {
  OrbitPlayer.addListener('vpnState', e => { vpnInfo.value = e; }).catch(() => {});
}

/** Brings the VPN up or down to match the settings. Never throws. */
export function syncVpn(): Promise<VpnInfo> {
  if (!vpnSupported) return Promise.resolve(vpnInfo.value);
  if (busy) return busy;
  busy = (async () => {
    clearTimeout(retry);
    const { vpnConfig, vpnOn } = settings.value;
    try {
      if (!vpnConfig || !vpnOn) {
        vpnInfo.value = await OrbitPlayer.vpnDown();
        return vpnInfo.value;
      }
      const perm = await OrbitPlayer.vpnPrepare();
      if (!perm.granted) { vpnInfo.value = { state: 'denied', error: 'Permission to set up the VPN was not given.' }; return vpnInfo.value; }
      vpnInfo.value = await OrbitPlayer.vpnUp({ config: vpnConfig });
    } catch (e) {
      vpnInfo.value = { state: 'error', error: e instanceof Error ? e.message : String(e) };
    }
    // Couldn't reach the server: carry on without it and try again later.
    if (['unreachable', 'lost', 'error'].includes(vpnInfo.value.state)) retry = window.setTimeout(() => syncVpn(), RETRY_MS);
    return vpnInfo.value;
  })().finally(() => { busy = null; });
  return busy;
}

// The server stopped answering while connected: try again later.
vpnInfo.subscribe(v => {
  if (v.state === 'lost' && settings.value.vpnOn && settings.value.vpnConfig) {
    clearTimeout(retry);
    retry = window.setTimeout(() => syncVpn(), RETRY_MS);
  }
});

/** At start: connect first (for up to a few seconds) so the playlist loads through the VPN. */
export async function startVpn(): Promise<void> {
  if (!vpnSupported || !settings.value.vpnConfig || !settings.value.vpnOn) return;
  await Promise.race([syncVpn(), new Promise(r => setTimeout(r, 11000))]);
}

/** New settings from the provider (null config: VPN removed). */
export async function setVpnFromProvider(config: string | null, on: boolean): Promise<VpnInfo> {
  updateSettings({ vpnConfig: config ?? '', vpnOn: on });
  return syncVpn();
}

export function setVpnOn(on: boolean) {
  updateSettings({ vpnOn: on });
  return syncVpn();
}

export const vpnLabel = (s: string) => ({
  off: 'Off', connecting: 'Connecting…', connected: 'Connected', unreachable: 'Server not answering: using the normal connection',
  lost: 'Server stopped answering: using the normal connection', error: 'Couldn’t start', denied: 'Not allowed on this TV',
} as Record<string, string>)[s] ?? s;

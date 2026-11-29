// This TV's code for remote set-up (see services/remoteSetup.ts). While it is on screen the app checks
// for a login from the provider every few seconds.
import { useEffect } from 'preact/hooks';
import { tvCode, showCode, fastCheck } from '../services/remoteSetup';
import { Icon } from './icons';

export function TvCode({ compact }: { compact?: boolean }) {
  useEffect(() => { fastCheck.value++; return () => { fastCheck.value--; }; }, []);
  return (
    <div class={`tvcode${compact ? ' compact' : ''}`}>
      <Icon name="remote" />
      <div>
        <div class="tvcode-label">Your TV code</div>
        <div class="tvcode-value tnum">{showCode(tvCode.value)}</div>
      </div>
      <p class="tvcode-how">Send this code to your provider and they can set up this TV for you. It loads here by itself.</p>
    </div>
  );
}

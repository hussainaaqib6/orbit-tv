// The player's side sheets: subtitles (with timing), audio, picture, speed, episodes and options.
import { useEffect, useRef, useState } from 'preact/hooks';
import { openSheet, replaceSheet, closeSheet, closeAllSheets, SheetItem, toast } from '../ui/overlays';
import { Icon } from '../ui/icons';
import * as P from './controller';
import { settings, updateSettings, isFavourite, toggleFavourite, itemIndex } from '../sources/library';
import { RATE_PRESETS } from '../services/subtitles';
import { osAvailable, searchSubtitles, downloadSubtitle, hashRemote, type SubtitleResult } from '../services/opensubtitles';
import { tmdbLookup } from '../services/tmdb';
import { cleanTitle } from '../core/names';
import { friendlyError } from '../core/http';
import { PLATFORM } from '../core/platform';
import { episodeList, episodePlayable } from './playables';
import type { Aspect } from '../sources/library';
import type { Movie } from '../sources/types';
import { versionsOf } from '../sources/alternatives';
import { OrbitPlayer } from '../core/native';
import { connectionsLabel, refreshConnections } from '../services/connections';
import { sourceById } from '../sources/library';

const ASPECT_LABEL: Record<Aspect, string> = { fit: 'Fit', fill: 'Fill (crop)', stretch: 'Stretch', '16:9': '16:9', '4:3': '4:3' };
const fmtDelay = (s: number) => (s === 0 ? '0.0 s' : `${s > 0 ? '+' : '−'}${Math.abs(s).toFixed(1)} s`);

/* ------------------------------ subtitles ------------------------------ */

export function openSubtitles() {
  openSheet('Subtitles', () => <SubtitlesBody />);
}

function SubtitlesBody() {
  const text = P.tracks.value.filter(t => t.type === 'text');
  const ext = P.external.value;
  const anyOn = !!ext || text.some(t => t.selected);
  const cur = P.current.value;
  const vod = cur && cur.kind !== 'live';
  const s = settings.value;
  return (
    <>
      <SheetItem label="Off" checked={!anyOn} onClick={() => { P.subtitlesOff(); }} autofocus />
      {text.length > 0 && <div class="sheet-label">In this {cur?.kind === 'episode' ? 'episode' : cur?.kind === 'live' ? 'channel' : 'film'}</div>}
      {text.map(t => <SheetItem key={t.id} label={t.label} checked={t.selected && !ext} onClick={() => P.selectEmbeddedSubtitles(t.id)} />)}
      {vod && <div class="sheet-label">{text.length ? 'Or find others' : 'This video has no subtitles of its own'}</div>}
      {!vod && !text.length && <div class="sheet-label">This channel isn't sending subtitles right now. Live subtitles appear here when the broadcaster includes them in the stream (DVB subtitles or closed captions).</div>}
      {!vod && (
        <SheetItem label="Turn on live subtitles automatically" sub="Whenever a channel sends them" checked={s.liveSubtitles}
          onClick={() => updateSettings({ liveSubtitles: !s.liveSubtitles })} />
      )}
      {ext && <SheetItem label={ext.label} sub="Loaded file" checked onClick={() => {}} />}
      {vod && osAvailable() && <SheetItem icon={<Icon name="search" />} label="Find on OpenSubtitles" sub={`Language: ${s.subLang}`} onClick={() => openSheet('OpenSubtitles', () => <OpenSubtitlesBody />)} />}
      {vod && !osAvailable() && <SheetItem icon={<Icon name="search" />} label="Find on OpenSubtitles" sub="Add a free API key in Settings → Subtitles first" onClick={() => toast('Add an OpenSubtitles API key in Settings → Subtitles.')} />}
      {PLATFORM !== 'android' && <SheetItem icon={<Icon name="file" />} label="Open a subtitle file" sub=".srt or .vtt" onClick={pickFile} />}

      {anyOn && (ext || !P.embeddedDrawnNatively()) && (
        <>
          <div class="sheet-label">Timing: if words appear before they are spoken, press +</div>
          <div class="stepper">
            <button class="btn icon" aria-label="Show subtitles earlier" onClick={() => P.nudgeSubtitles(-0.1)}><Icon name="minus" /></button>
            <output aria-live="polite">{fmtDelay(P.subDelay.value)}</output>
            <button class="btn icon" aria-label="Show subtitles later" onClick={() => P.nudgeSubtitles(0.1)}><Icon name="plus" /></button>
          </div>
          <div class="row" style={{ padding: '0.3rem 0.9rem', gap: '0.5rem' }}>
            <button class="chip" onClick={() => P.nudgeSubtitles(-1)}>−1 s</button>
            <button class="chip" onClick={() => P.nudgeSubtitles(1)}>+1 s</button>
            <button class="chip" onClick={() => { P.subDelay.value = 0; }}>Reset</button>
          </div>
          {ext && P.canAutoSync() && (
            <>
              <div class="sheet-label">Auto-sync</div>
              <SheetItem
                icon={<Icon name="refresh" />}
                label={P.autoSyncing.value ? 'Auto-syncing to the audio…' : 'Auto-sync to audio'}
                sub={P.autoSyncing.value ? 'Can take up to a minute' : 'Lines subtitles up automatically'}
                onClick={() => {
                  if (P.autoSyncing.value) return;
                  toast('Auto-syncing to the audio — this can take up to a minute…');
                  P.autoSyncSubtitles().then(msg => { toast(msg); if (/auto-synced/.test(msg)) closeSheet(); });
                }} />
            </>
          )}
          {ext && (
            <>
              <div class="sheet-label">Still drifting out as it plays? Line it up from two points</div>
              <SheetItem
                icon={<Icon name="clock" />}
                label={P.syncPoints.value.length === 0 ? 'Set first point (on a line now)' : 'Set second point (on a later line)'}
                sub={P.syncPoints.value.length === 0 ? 'Play to a line, then tap' : 'Play near the end to a line, then tap'}
                onClick={() => { const msg = P.addSyncPoint(); toast(msg); if (/lined up/.test(msg)) closeSheet(); }} />
              {P.syncPoints.value.length > 0 && <button class="chip" style={{ margin: '0 0.9rem' }} onClick={() => P.clearSyncPoints()}>Cancel sync</button>}
              <div class="sheet-label">Or correct a known frame-rate mismatch</div>
              {RATE_PRESETS.map(r => <SheetItem key={r.label} label={r.label} checked={Math.abs(P.subRate.value - r.rate) < 1e-6} onClick={() => { P.subRate.value = r.rate; }} />)}
            </>
          )}
        </>
      )}
      <div class="sheet-label">Size</div>
      <div class="choice" style={{ padding: '0 0.9rem' }}>
        {[80, 100, 125, 150].map(n => <button key={n} class={`chip${s.subSize === n ? ' on' : ''}`} onClick={() => updateSettings({ subSize: n })}>{n}%</button>)}
      </div>
      <SheetItem label="Dark box behind subtitles" value={s.subBackground ? 'On' : 'Off'} onClick={() => updateSettings({ subBackground: !s.subBackground })} />
    </>
  );
}

function pickFile() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.srt,.vtt,text/vtt,application/x-subrip';
  input.onchange = async () => {
    const f = input.files?.[0];
    if (!f) return;
    try {
      const n = P.loadExternalSubtitles(await f.text(), f.name.replace(/\.\w+$/, ''));
      toast(`Subtitles loaded (${n} lines)`);
      closeSheet();
    } catch (e) { toast(friendlyError(e), true); }
  };
  input.click();
}

const LANGS = ['en', 'es', 'fr', 'de', 'it', 'pt', 'nl', 'pl', 'ar', 'tr', 'ro', 'sv', 'el', 'hi', 'ur'];

function OpenSubtitlesBody() {
  const cur = P.current.value!;
  const isEp = !!(cur.kind === 'episode' && cur.series && cur.episode);
  const autoName = cleanTitle(isEp ? cur.series!.name : cur.title).title;
  const [lang, setLang] = useState(settings.value.subLang);
  // What the person typed; `asked` is the search actually run (null = the automatic one).
  const [query, setQuery] = useState(autoName);
  const [asked, setAsked] = useState<string | null>(null);
  const [state, setState] = useState<{ busy: string; results: SubtitleResult[]; error: string }>({ busy: 'Checking the video…', results: [], error: '' });
  const file = useRef<{ url: string; hash: string } | null>(null);

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        if (!file.current) {
          setState(s => ({ ...s, busy: 'Checking the video…' }));
          const url = cur.resolve ? await cur.resolve() : cur.url;
          setState(s => ({ ...s, busy: 'Matching subtitles to this file…' }));
          let hash = '';
          try { hash = await hashRemote(url); } catch {}
          file.current = { url, hash };
        }
        const { url, hash } = file.current;
        const fileName = decodeURIComponent(url.split('?')[0].split('/').pop() ?? '');
        let results: SubtitleResult[];
        if (asked === null) {
          let tmdbId: number | undefined;
          try { tmdbId = (await tmdbLookup(isEp ? 'series' : 'movie', autoName, (itemIndex.value.get(cur.key) as Movie | undefined)?.year ?? 0))?.id; } catch {}
          setState(s => ({ ...s, busy: 'Searching OpenSubtitles…' }));
          results = await searchSubtitles({ query: autoName, language: lang, hash: hash || undefined, tmdbId, season: isEp ? cur.episode!.season : undefined, episode: isEp ? cur.episode!.episode : undefined }, `${autoName} ${fileName}`);
        } else {
          // A typed name: search by that name only. "S02E05" in the text picks that episode.
          setState(s => ({ ...s, busy: `Searching for “${asked}”…` }));
          const se = /\bs(\d{1,2})\s*e(\d{1,3})\b/i.exec(asked);
          const text = se ? asked.replace(se[0], ' ').replace(/\s+/g, ' ').trim() : asked;
          const season = se ? +se[1] : isEp ? cur.episode!.season : undefined;
          const episode = se ? +se[2] : isEp ? cur.episode!.episode : undefined;
          results = await searchSubtitles({ query: text, language: lang, season, episode }, `${text} ${fileName}`);
        }
        if (live) setState({ busy: '', results, error: results.length ? '' : 'No subtitles found. Try typing the name differently.' });
      } catch (e) {
        if (live) setState({ busy: '', results: [], error: friendlyError(e) });
      }
    })();
    return () => { live = false; };
  }, [lang, asked]);

  const runSearch = () => {
    const q = query.trim();
    if (!q || q === asked) return;
    setState({ busy: `Searching for “${q}”…`, results: [], error: '' });
    setAsked(q);
  };

  const pick = async (r: SubtitleResult) => {
    toast('Downloading subtitles…');
    try {
      const text = await downloadSubtitle(r.fileId);
      P.loadExternalSubtitles(text, r.release);
      toast(r.hashMatch ? 'Subtitles made for this exact file' : 'Subtitles loaded. Adjust the timing in Subtitles if needed.');
      closeAllSheets();
      openSubtitles();
    } catch (e) { toast(friendlyError(e), true); }
  };

  return (
    <>
      <form class="os-search" onSubmit={e => { e.preventDefault(); (document.activeElement as HTMLElement | null)?.blur?.(); runSearch(); }}>
        <label class="sec-search">
          <Icon name="search" />
          <input class="input" value={query} placeholder="Type the film or show name" aria-label="Name to search for subtitles"
            spellcheck={false} autocomplete="off" enterkeyhint="search" onInput={e => setQuery((e.target as HTMLInputElement).value)} />
        </label>
        <button type="submit" class="btn">Search</button>
      </form>
      <p class="hint" style={{ padding: '0 0.9rem 0.5rem' }}>{isEp ? 'Wrong results? Type the show name and search. Add S01E02 for a different episode.' : 'Wrong results? Type the film name and search.'}</p>
      <div class="choice" style={{ padding: '0 0.9rem 0.6rem' }}>
        {LANGS.map(l => <button key={l} class={`chip${l === lang ? ' on' : ''}`} onClick={() => setLang(l)} data-autofocus={l === lang || undefined}>{l}</button>)}
      </div>
      {state.busy && <div class="sheet-item"><span class="spinner" />{state.busy}</div>}
      {state.error && <p class="hint" style={{ padding: '0.5rem 0.9rem' }}>{state.error}</p>}
      {state.results.slice(0, 40).map((r, i) => (
        <SheetItem key={r.fileId} autofocus={i === 0} onClick={() => pick(r)}
          label={<span class="clamp2">{r.release}</span>}
          sub={[r.hashMatch ? '✓ Made for this file' : '', `${r.downloads.toLocaleString()} downloads`, r.hearingImpaired ? 'SDH' : '', r.fps ? `${r.fps} fps` : ''].filter(Boolean).join('   ')} />
      ))}
    </>
  );
}

/* ------------------------------ audio, picture, speed ------------------------------ */

export function openAudio() {
  openSheet('Audio', () => {
    const list = P.tracks.value.filter(t => t.type === 'audio');
    return (
      <>
        {!list.length && <p class="hint" style={{ padding: '0 0.9rem' }}>This stream has one audio track.</p>}
        {list.map((t, i) => <SheetItem key={t.id} label={t.label} checked={t.selected} autofocus={t.selected || i === 0} onClick={() => P.selectAudio(t.id)} />)}
        <SheetItem icon={<Icon name={P.muted.value ? 'mute' : 'audio'} />} label={P.muted.value ? 'Turn sound on' : 'Mute'} onClick={P.toggleMute} />
      </>
    );
  });
}

export function openPicture() {
  openSheet('Picture', () => (
    <>
      {P.ASPECTS.map(a => <SheetItem key={a} label={ASPECT_LABEL[a]} checked={P.aspect.value === a} autofocus={P.aspect.value === a} onClick={() => P.setAspect(a)} />)}
      <div class="sheet-label">Zoom</div>
      <div class="stepper">
        <button class="btn icon" aria-label="Zoom out" onClick={() => P.setZoom(P.zoom.value - 0.05)}><Icon name="minus" /></button>
        <output>{Math.round(P.zoom.value * 100)}%</output>
        <button class="btn icon" aria-label="Zoom in" onClick={() => P.setZoom(P.zoom.value + 0.05)}><Icon name="plus" /></button>
      </div>
      <SheetItem label={`Use ${ASPECT_LABEL[P.aspect.value]} for all ${P.isLive.value ? 'channels' : 'films and episodes'}`} onClick={() => {
        updateSettings(P.isLive.value ? { aspectLive: P.aspect.value } : { aspectVod: P.aspect.value });
        toast('Saved');
      }} />
    </>
  ));
}

export function openSpeed() {
  openSheet('Playback speed', () => (
    <>{[0.5, 0.75, 1, 1.25, 1.5, 2].map(s => <SheetItem key={s} label={s === 1 ? 'Normal' : `${s}×`} checked={P.speed.value === s} autofocus={P.speed.value === s} onClick={() => { P.setSpeed(s); closeSheet(); }} />)}</>
  ));
}

export function openEpisodes() {
  const cur = P.current.value;
  if (!cur?.series) return;
  const list = episodeList(cur.series);
  openSheet(cur.series.name, () => (
    <>{list.map(e => (
      <SheetItem key={e.key} label={`S${e.season} E${e.episode} · ${e.title}`} checked={e.key === cur.episode?.key} autofocus={e.key === cur.episode?.key}
        onClick={() => { closeAllSheets(); P.play(episodePlayable(cur.series!, e)); }} />
    ))}</>
  ));
}

/* ------------------------------ options ------------------------------ */

export function openOptions() {
  openSheet('Options', () => {
    const cur = P.current.value;
    if (!cur) return null;
    const live = cur.kind === 'live';
    const favKey = cur.channel?.key ?? (cur.series?.key || cur.key);
    const audio = P.tracks.value.filter(t => t.type === 'audio');
    const sel = audio.find(t => t.selected);
    return (
      <>
        <SheetItem icon={<Icon name="cc" />} label="Subtitles" value={P.external.value ? 'File' : P.tracks.value.some(t => t.type === 'text' && t.selected) ? 'On' : 'Off'} onClick={() => replaceSheet('Subtitles', () => <SubtitlesBody />)} autofocus />
        <SheetItem icon={<Icon name="audio" />} label="Audio" value={sel?.label ?? ''} onClick={() => { closeSheet(); openAudio(); }} />
        <SheetItem icon={<Icon name="aspect" />} label="Picture" value={ASPECT_LABEL[P.aspect.value]} onClick={() => { closeSheet(); openPicture(); }} />
        {!live && <SheetItem icon={<Icon name="speed" />} label="Playback speed" value={P.speed.value === 1 ? 'Normal' : `${P.speed.value}×`} onClick={() => { closeSheet(); openSpeed(); }} />}
        {cur.series && <SheetItem icon={<Icon name="episodes" />} label="Episodes" onClick={() => { closeSheet(); openEpisodes(); }} />}
        {live && cur.channel && versionsOf(cur.channel).length > 0 && (
          <SheetItem icon={<Icon name="list" />} label="Other versions of this channel" value={String(versionsOf(cur.channel).length)} onClick={() => replaceSheet('Other versions', () => <Versions />)} />
        )}
        {live && <SheetItem icon={<Icon name="last" />} label="Last channel" sub={P.lastChannelTarget()?.name ?? 'None yet'} onClick={() => { closeSheet(); P.lastChannel(); }} />}
        {!live && <SheetItem icon={<Icon name="restart" />} label="Play from the start" onClick={() => { closeSheet(); P.seekTo(0); }} />}
        <SheetItem icon={<Icon name="heart" />} label={isFavourite(favKey) ? 'Remove from favourites' : 'Add to favourites'} onClick={() => { toast(toggleFavourite(favKey) ? 'Added to favourites' : 'Removed from favourites'); }} />
        {PLATFORM === 'android' && (
          <SheetItem icon={<Icon name="tv" />} label="Player engine" sub={settings.value.engine === 'native' ? 'ExoPlayer (recommended)' : 'Web player'} value="Switch"
            onClick={() => { updateSettings({ engine: settings.value.engine === 'native' ? 'web' : 'native' }); closeSheet(); P.retry(); }} />
        )}
        <SheetItem icon={<Icon name="info" />} label="Stream info" onClick={() => replaceSheet('Stream info', () => <StreamInfo />)} />
        <SheetItem icon={<Icon name="close" />} label="Stop watching" onClick={() => { closeAllSheets(); P.exitFull(); }} />
      </>
    );
  });
}

/** HD/FHD/backup versions of the playing channel, from every playlist. */
function Versions() {
  const c = P.current.value?.channel;
  if (!c) return null;
  const list = versionsOf(c);
  return (
    <>{list.map((v, i) => {
      const src = sourceById(v.sourceId);
      return <SheetItem key={v.key} autofocus={i === 0} label={v.name} sub={[src?.name, src ? connectionsLabel(src) : ''].filter(Boolean).join(' · ')}
        onClick={() => { closeAllSheets(); P.playChannel(v, { channels: P.channelList.value }); }} />;
    })}</>
  );
}

function StreamInfo() {
  const cur = P.current.value;
  const src = cur?.channel ? sourceById(cur.channel.sourceId) : undefined;
  useEffect(() => { if (src) refreshConnections(src); }, []);
  const [diag, setDiag] = useState<Record<string, string>>({});
  useEffect(() => { if (P.engineName.value === 'native') OrbitPlayer.diagnostics().then(setDiag).catch(() => {}); }, []);
  const rows: [string, string][] = [
    ['Engine', P.engineName.value === 'native' ? 'ExoPlayer' : 'Web player'],
    ['Format', P.streamFormat.value || 'Unknown'],
    ...(src?.type === 'xtream' ? [['Provider', connectionsLabel(src)] as [string, string]] : []),
    ['State', P.state.value],
    ...P.tracks.value.map(t => [t.type === 'audio' ? 'Audio' : 'Subtitles', `${t.label}${t.selected ? ' (on)' : ''}`] as [string, string]),
  ];
  // Where the picture was placed: a photo of this helps fix the preview box on a particular TV.
  const tech = Object.entries(diag).filter(([, v]) => v);
  return (
    <>
      {rows.map(([k, v], i) => <SheetItem key={i} label={k} value={v} onClick={() => {}} autofocus={i === 0} />)}
      {tech.length > 0 && <div class="sheet-label">Technical details</div>}
      {tech.map(([k, v]) => <SheetItem key={k} label={k} sub={v} onClick={() => {}} />)}
    </>
  );
}

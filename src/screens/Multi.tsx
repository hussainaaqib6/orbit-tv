// Multi-Screen: watch two, three or four live channels at once. The highlighted screen is the one you
// hear. OK on an empty screen picks a channel; OK on a playing one offers full screen, another channel
// or removing it. Channel up/down changes the highlighted screen's channel within its category.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { catalog, groupsOf, itemIndex, settings, updateSettings, programmesFor } from '../sources/library';
import type { Channel } from '../sources/types';
import { createMulti, type MultiBackend, type MultiState } from '../player/multi';
import { channelPlayable } from '../player/playables';
import * as P from '../player/controller';
import { overlayOpen, openSheet, closeAllSheets, SheetItem, toast } from '../ui/overlays';
import { VirtualList, rowProps } from '../ui/VirtualList';
import { Img } from '../ui/Img';
import { Icon } from '../ui/icons';
import { Wordmark } from '../ui/brand';
import { onAction } from '../nav/keys';
import { focusEl } from '../nav/focus';
import { cleanChannelName, isDivider } from '../core/names';
import { nowNext } from '../sources/epg';
import { friendlyError } from '../core/http';
import { useSectionSearch, SearchBox } from '../ui/sectionSearch';

const SLOTS = 4;
const LAYOUTS = [2, 3, 4] as const;
const chName = (c: Channel) => cleanChannelName(c.name).name;

export function Multi() {
  const idx = itemIndex.value;
  const [cap, setCap] = useState(2);
  const want = LAYOUTS.includes(settings.value.multiLayout as 2 | 3 | 4) ? settings.value.multiLayout : 2;
  const layout = Math.min(want, cap);
  const [slots, setChans] = useState<(Channel | null)[]>(() =>
    Array.from({ length: SLOTS }, (_, i) => { const c = idx.get(settings.value.multiChannels[i] ?? ''); return c?.kind === 'live' ? c : null; }));
  const [status, setStatus] = useState<{ state: MultiState; msg?: string }[]>(() => Array.from({ length: SLOTS }, () => ({ state: 'idle' })));
  const [heard, setHeard] = useState(0);
  const [picker, setPicker] = useState<number | null>(null);
  const boxes = useRef<(HTMLDivElement | null)[]>([]);
  const chans = useRef(slots);
  chans.current = slots;
  const backend = useRef<MultiBackend | null>(null);
  const loaded = useRef<string[]>(['', '', '', '']);
  const screen = useRef<HTMLDivElement>(null);
  // The main player takes over the screen (full screen from a box, or anything else): pause the boxes.
  const away = P.mode.value !== 'off';

  const save = (next: (Channel | null)[]) => { setChans(next); updateSettings({ multiChannels: next.map(c => c?.key ?? '') }); };

  if (!backend.current) {
    P.close();
    backend.current = createMulti((slot, state, msg) => setStatus(s => s.map((x, i) => (i === slot ? { state, msg } : x))));
  }
  useEffect(() => {
    backend.current?.capacity().then(n => setCap(Math.max(2, Math.min(4, n))));
    return () => { backend.current?.destroy(); backend.current = null; clearTimeout(queueTimer.current); };
  }, []);

  // Start, change or stop each box to match its channel. Boxes start one after another (each once
  // the one before is playing, or after a few seconds), so the device isn't opening every stream and
  // decoder at the same moment.
  const queue = useRef<number[]>([]);
  const queueTimer = useRef(0);
  const starting = useRef(-1);
  const startNext = () => {
    clearTimeout(queueTimer.current);
    starting.current = -1;
    const b = backend.current;
    while (queue.current.length && b) {
      const i = queue.current.shift()!;
      const c = chans.current[i];
      const box = boxes.current[i];
      if (!c || !box || loaded.current[i] !== c.key) continue;
      starting.current = i;
      const p = channelPlayable(c);
      (p.resolve ? p.resolve() : Promise.resolve(p.url))
        .then(url => { if (loaded.current[i] === c.key) b.load(i, url, box); else startNext(); })
        .catch(e => { setStatus(s => s.map((x, k) => (k === i ? { state: 'error', msg: friendlyError(e) } : x))); startNext(); });
      queueTimer.current = window.setTimeout(startNext, 4000);
      return;
    }
  };
  useEffect(() => { if (starting.current >= 0 && status[starting.current].state !== 'loading') startNext(); }, [status]);

  useLayoutEffect(() => {
    const b = backend.current;
    if (!b) return;
    for (let i = 0; i < SLOTS; i++) {
      const c = i < layout && !away ? slots[i] : null;
      const want = c?.key ?? '';
      if (loaded.current[i] === want) continue;
      loaded.current[i] = want;
      queue.current = queue.current.filter(x => x !== i);
      b.stop(i);
      setStatus(s => s.map((x, k) => (k === i ? { state: c ? 'loading' : 'idle' } : x)));
      if (c) queue.current.push(i);
    }
    // The screen you're on starts first.
    queue.current.sort((x, y) => (x === heard ? -1 : y === heard ? 1 : x - y));
    if (starting.current < 0) startNext();
  }, [slots, layout, away]);

  // Keep the pictures on their boxes when the layout or window changes.
  useLayoutEffect(() => {
    const send = () => boxes.current.forEach((el, i) => { if (el && loaded.current[i]) backend.current?.layout(i, el); });
    requestAnimationFrame(send);
    const ro = new ResizeObserver(send);
    boxes.current.forEach(el => el && ro.observe(el));
    return () => ro.disconnect();
  }, [layout, picker]);

  // A failed box has no picture: take it away so the message shows.
  useEffect(() => { status.forEach((s, i) => { if (s.state === 'error') backend.current?.stop(i); }); }, [status]);

  // Sound follows the highlighted box.
  useEffect(() => { backend.current?.audio(slots[heard] ? heard : -1); }, [heard, slots]);
  // Menus and the channel picker cover the boxes: hide the pictures meanwhile (sound carries on).
  useEffect(() => { backend.current?.visible(!overlayOpen.value && picker === null); }, [overlayOpen.value, picker]);

  const focusSlot = (i: number) => requestAnimationFrame(() => requestAnimationFrame(() => focusEl(screen.current?.querySelector<HTMLElement>(`.mv-tile[data-slot="${i}"]`))));

  const setChannel = (slot: number, c: Channel | null) => {
    const next = [...slots];
    // The same channel twice would use two connections for nothing: move it instead.
    const dup = c ? next.findIndex(x => x?.key === c.key) : -1;
    if (dup >= 0 && dup !== slot) next[dup] = null;
    next[slot] = c;
    save(next);
  };

  const zapSlot = (slot: number, d: number) => {
    const c = slots[slot];
    if (!c) return;
    const list = catalog.value.live.filter(x => x.group === c.group && !isDivider(x.name));
    const i = list.findIndex(x => x.key === c.key);
    const n = list[(i + d + list.length) % list.length];
    if (n) setChannel(slot, n);
  };

  const tileMenu = (slot: number) => {
    const c = slots[slot];
    if (!c) { setPicker(slot); return; }
    openSheet(chName(c), () => (
      <>
        <SheetItem icon={<Icon name="tv" />} label="Watch full screen" autofocus onClick={() => { closeAllSheets(); P.playChannel(c); }} />
        <SheetItem icon={<Icon name="list" />} label="Change channel" onClick={() => { closeAllSheets(); setPicker(slot); }} />
        <SheetItem icon={<Icon name="close" />} label="Remove from this screen" onClick={() => { closeAllSheets(); setChannel(slot, null); focusSlot(slot); }} />
      </>
    ));
  };

  // Channel up/down: the next channel in the same category, in the highlighted box.
  useEffect(() => screen.current ? onAction(screen.current, a => {
    if (picker !== null) return;
    const el = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('.mv-tile');
    if (!el) return;
    const slot = +el.dataset.slot!;
    if (a === 'chup' || a === 'pageup') { zapSlot(slot, -1); return true; }
    if (a === 'chdown' || a === 'pagedown') { zapSlot(slot, 1); return true; }
    if (a === 'menu' || a === 'hold-ok' || a === 'info') { tileMenu(slot); return true; }
  }) : undefined, [slots, picker]);

  const filled = slots.slice(0, layout).filter(Boolean).length;
  return (
    <div class="screen" ref={screen}>
      {picker !== null && (
        <div class="mv-picker">
          <ChannelPicker slot={picker} current={slots[picker]} onPick={c => { const s = picker; setChannel(s, c); setPicker(null); setHeard(s); focusSlot(s); }}
            onClose={() => { const s = picker; setPicker(null); focusSlot(s); }} />
        </div>
      )}
      <div class="multi" inert={picker !== null || undefined}>
        <header class="mv-bar">
          <div class="mv-title"><Icon name="multi" /><b>Multi-Screen</b></div>
          <Wordmark class="gx-logo" player={false} />
          <div class="mv-layouts" data-nav-group>
            {LAYOUTS.filter(n => n <= cap).map(n => (
              <button key={n} class={`chip small${layout === n ? ' on' : ''}`} onClick={() => updateSettings({ multiLayout: n })} aria-label={`${n} screens`}>
                <span class={`mv-icon l${n}`}>{Array.from({ length: n }, (_, k) => <i key={k} />)}</span>{n}
              </button>
            ))}
          </div>
        </header>
        <div class={`mv-grid l${layout}`} data-nav-group="tiles">
          {Array.from({ length: layout }, (_, i) => {
            const c = slots[i], st = status[i];
            return (
              <button key={i} class={`mv-tile${heard === i && c ? ' heard' : ''}`} data-slot={i} data-autofocus={i === heard || undefined}
                onFocus={() => setHeard(i)} onClick={() => tileMenu(i)}>
                <div class="mv-video" ref={el => { boxes.current[i] = el; }}>
                  {!c && <div class="mv-empty"><Icon name="plus" /><span>Add a channel</span></div>}
                  {c && st.state === 'error' && <div class="mv-msg"><b>Can't play this channel</b><span>{st.msg}</span></div>}
                  {c && (st.state === 'loading' || (st.state === 'idle' && !away)) && <div class="mv-msg"><span class="spinner" /></div>}
                </div>
                <div class="mv-label">
                  {c ? <TileLabel c={c} /> : <span class="muted">Screen {i + 1}</span>}
                  {c && heard === i && <Icon name="sound" class="mv-sound" />}
                </div>
              </button>
            );
          })}
        </div>
        <p class="mv-hint">
          {filled ? 'The highlighted screen plays the sound. OK for options · Channel +/− changes the channel.' : 'Press OK on a screen to add a channel.'}
          {' '}Each screen uses one connection to your provider.{cap < 4 ? ` This device plays up to ${cap} screens smoothly.` : ''}
        </p>
      </div>
    </div>
  );
}

function TileLabel({ c }: { c: Channel }) {
  const now = nowNext(programmesFor(c)).now;
  return (
    <span class="mv-name">
      <span class="mv-logo"><Img src={c.logo} alt="" fit="contain" defer /></span>
      <b class="clip">{chName(c)}</b>
      {now && <span class="clip muted">{now.title}</span>}
    </span>
  );
}

/* ------------------------------ choosing a channel for a screen ------------------------------ */

const ALL = '\u0001all';

function ChannelPicker({ slot, current, onPick, onClose }: { slot: number; current: Channel | null; onPick: (c: Channel) => void; onClose: () => void }) {
  const all = useMemo(() => catalog.value.live.filter(c => !isDivider(c.name)), [catalog.value.live]);
  const groups = useMemo(() => groupsOf(all, 'live'), [all, settings.value.groupOrder]);
  const [group, setGroup] = useState<string>(current?.group ?? groups[0]?.name ?? ALL);
  const search = useSectionSearch(all, chName);
  const list = useMemo(() => search.results ?? (group === ALL ? all : all.filter(c => c.group === group)), [all, group, search.results]);
  const [jump, setJump] = useState<{ index: number; id: number } | undefined>();
  const cats = useRef<HTMLElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const timer = useRef(0);
  useEffect(() => () => clearTimeout(timer.current), []);
  const start = Math.max(0, list.findIndex(c => c.key === current?.key));
  // Opening: on the screen's channel if it has one, otherwise the categories.
  useEffect(() => {
    requestAnimationFrame(() => {
      if (current && list.some(c => c.key === current.key)) setJump({ index: start, id: Date.now() });
      else focusEl(cats.current?.querySelector<HTMLElement>('.cat.on') ?? cats.current?.querySelector<HTMLElement>('.cat'));
    });
  }, []);

  useEffect(() => onAction(root.current!, a => {
    const inCats = !!(document.activeElement as HTMLElement | null)?.closest('.cats');
    if (a === 'back' && (inCats || !list.length)) { onClose(); return true; }
    if (a === 'right' && inCats) { const k = (document.activeElement as HTMLElement).dataset.cat; if (k) { clearTimeout(timer.current); setGroup(k); } requestAnimationFrame(() => setJump({ index: 0, id: Date.now() })); return true; }
  }), [list.length, onClose]);

  const cat = (key: string, label: string, n: number) => (
    <button key={key} data-cat={key} data-autofocus={group === key || undefined} class={`cat${group === key && !search.results ? ' on' : ''}`}
      onFocus={() => { clearTimeout(timer.current); if (!search.results) timer.current = window.setTimeout(() => setGroup(key), 250); }}
      onClick={() => { search.clear(); setGroup(key); requestAnimationFrame(() => setJump({ index: 0, id: Date.now() })); }}>
      <span class="clip">{label}</span><span class="n">{n}</span>
    </button>
  );
  return (
    <div class="live-browse" ref={root}>
      <header class="lb-bar">
        <div class="mv-title"><Icon name="multi" /><b>Screen {slot + 1}: choose a channel</b></div>
        <Wordmark class="gx-logo" player={false} />
        <div class="lb-bar-right"><SearchBox text={search.text} onText={search.setText} placeholder="Search channels" /></div>
      </header>
      <div class="lb-body">
        <aside class="cats" data-nav-group="cats" data-nav-scope="right up" ref={cats}>
          <div class="cats-list">
            {cat(ALL, 'All channels', all.length)}
            {groups.map(g => cat(g.name, g.name, g.count))}
          </div>
        </aside>
        <section class="lb-main">
          <div class="lb-title"><b class="clip">{search.results ? `Results for “${search.text.trim()}”` : group === ALL ? 'All channels' : group}</b><span class="tnum">{list.length.toLocaleString()} channels</span></div>
          {list.length ? (
            <VirtualList items={list} rowRem={3.4} keyOf={c => c.key} startIndex={start} jump={jump} navGroup="mv-channels" class="mv-pick-list"
              onRowAction={a => {
                if (a === 'back' || a === 'left') { focusEl(cats.current?.querySelector<HTMLElement>('.cat.on') ?? cats.current?.querySelector<HTMLElement>('.cat')); return true; }
              }}
              render={(c, i) => (
                <button key={c.key} class={`chrow cu-ch${c.key === current?.key ? ' playing' : ''}`} {...rowProps(i)} onClick={() => onPick(c)}>
                  <span class="cu-logo"><Img src={c.logo} alt="" fit="contain" defer /></span>
                  <span class="name clip">{chName(c)}</span>
                </button>
              )} />
          ) : <div class="empty"><p>{search.results ? 'No channels match your search.' : 'No channels here.'}</p></div>}
        </section>
      </div>
    </div>
  );
}

/** From a channel's menu: put it in the first free screen and open Multi-Screen. */
export function addToMulti(c: Channel): number {
  const keys = [...settings.value.multiChannels];
  while (keys.length < SLOTS) keys.push('');
  const layout = settings.value.multiLayout || 4;
  let i = keys.indexOf(c.key);
  if (i < 0) i = keys.findIndex((k, n) => !k && n < layout);
  if (i < 0) i = keys.findIndex(k => !k);
  if (i < 0) i = SLOTS - 1;
  keys[i] = c.key;
  updateSettings({ multiChannels: keys, multiLayout: Math.max(layout, i < 2 ? 2 : i < 3 ? 3 : 4) });
  toast(`${chName(c)} added to screen ${i + 1}`);
  return i;
}

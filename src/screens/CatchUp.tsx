// Catch Up: watch programmes that have already been on, from channels whose provider keeps recordings.
// Three columns, left to right: categories, the channels with catch-up in that category, and the
// highlighted channel's past programmes by day. OK on a programme plays it from the start.
// Right moves a column on, Left and Back a column back.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { memo } from 'preact/compat';
import type { ComponentChildren } from 'preact';
import { catalog, groupsOf, programmesFor, settings, sourceById } from '../sources/library';
import { catchupProgrammes } from '../sources/catchup';
import type { Channel, Programme } from '../sources/types';
import { VirtualList, rowProps } from '../ui/VirtualList';
import { Img } from '../ui/Img';
import { Wordmark } from '../ui/brand';
import { Icon } from '../ui/icons';
import { onAction } from '../nav/keys';
import { focusEl } from '../nav/focus';
import { pop } from '../nav/router';
import { cleanChannelName, isDivider } from '../core/names';
import { clock, dayLabel } from '../core/format';
import { catchupPlayable } from '../player/playables';
import * as P from '../player/controller';
import { toast } from '../ui/overlays';
import { useSectionSearch, SearchBox } from '../ui/sectionSearch';

const ALL = '\u0001all';
const dayKey = (t: number) => new Date(t).toDateString();
const chName = (c: Channel) => cleanChannelName(c.name).name;

export function CatchUp() {
  const all = useMemo(() => catalog.value.live.filter(c => c.catchup && c.catchup.days > 0 && !isDivider(c.name)), [catalog.value.live]);
  const groups = useMemo(() => groupsOf(all, 'live'), [all, settings.value.groupOrder]);
  const [group, setGroup] = useState<string>(ALL);
  const search = useSectionSearch(all, chName);
  const channels = useMemo(() => search.results ?? (group === ALL ? all : all.filter(c => c.group === group)), [all, group, search.results]);

  const [channel, setChannel] = useState<Channel | null>(null);
  const [progs, setProgs] = useState<{ key: string; list: Programme[] | null; error?: string }>({ key: '', list: null });
  const [day, setDay] = useState('');
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30000); return () => clearInterval(t); }, []);

  const cats = useRef<HTMLElement>(null);
  const chCol = useRef<HTMLElement>(null);
  const prCol = useRef<HTMLElement>(null);
  const catTimer = useRef(0), chTimer = useRef(0);
  const [chJump, setChJump] = useState<{ index: number; id: number } | undefined>();
  const [prJump, setPrJump] = useState<{ index: number; id: number } | undefined>();
  useEffect(() => () => { clearTimeout(catTimer.current); clearTimeout(chTimer.current); }, []);

  // The highlighted channel's programmes, fetched a moment after it is highlighted.
  useEffect(() => {
    if (!channel) return;
    let live = true;
    setProgs({ key: channel.key, list: null });
    catchupProgrammes(channel, sourceById(channel.sourceId), () => programmesFor(channel))
      .then(list => {
        if (!live) return;
        setProgs({ key: channel.key, list });
        // Open on the latest day with programmes (today, unless nothing has been on yet).
        setDay(list.length ? dayKey(list[list.length - 1].start) : '');
      })
      .catch(() => live && setProgs({ key: channel.key, list: [], error: 'Could not load the programmes for this channel.' }));
    return () => { live = false; };
  }, [channel?.key]);

  // Days with programmes, newest first; and the chosen day's programmes, oldest first.
  const days = useMemo(() => {
    const seen: string[] = [];
    for (const p of progs.list ?? []) { const k = dayKey(p.start); if (!seen.includes(k)) seen.push(k); }
    return seen.reverse().map(k => ({ key: k, label: dayLabel(new Date(k).getTime()) }));
  }, [progs.list]);
  const dayList = useMemo(() => (progs.list ?? []).filter(p => dayKey(p.start) === day), [progs.list, day]);
  // Where the programme list opens: the latest one already finished (or the one on now).
  const progStart = useMemo(() => {
    let i = dayList.length - 1;
    while (i > 0 && dayList[i].stop > now) i--;
    return Math.max(0, i);
  }, [dayList]);

  const pickGroup = (key: string, delay: boolean) => {
    clearTimeout(catTimer.current);
    if (search.results) { if (delay) return; search.clear(); }
    if (delay) catTimer.current = window.setTimeout(() => setGroup(key), 250);
    else setGroup(key);
  };
  const highlight = (c: Channel) => {
    clearTimeout(chTimer.current);
    chTimer.current = window.setTimeout(() => setChannel(c), 300);
  };

  const toChannels = () => {
    const i = Math.max(0, channels.findIndex(c => c.key === channel?.key));
    if (!channels.length) return;
    requestAnimationFrame(() => setChJump({ index: i, id: Date.now() }));
  };
  const toProgrammes = (c?: Channel) => {
    if (c && c.key !== channel?.key) { clearTimeout(chTimer.current); setChannel(c); }
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (prCol.current?.querySelector('.cu-prog')) setPrJump({ index: progStart, id: Date.now() });
      else focusEl(prCol.current?.querySelector<HTMLElement>('.chip.on') ?? prCol.current?.querySelector<HTMLElement>('button'));
    }));
  };
  const toCats = () => requestAnimationFrame(() => focusEl(cats.current?.querySelector<HTMLElement>('.cat.on') ?? cats.current?.querySelector<HTMLElement>('.cat')));

  // Opening a channel's programmes once they arrive after Right/OK.
  const wantProgs = useRef(false);
  useEffect(() => {
    if (wantProgs.current && progs.list && progs.key === channel?.key) { wantProgs.current = false; toProgrammes(); }
  }, [progs.list, dayList]);

  // Categories: Right goes into the channels.
  useEffect(() => onAction(cats.current!, a => {
    if (a !== 'right') return;
    const k = (document.activeElement as HTMLElement | null)?.dataset.cat;
    if (k) pickGroup(k, false);
    requestAnimationFrame(() => setChJump({ index: 0, id: Date.now() }));
    return true;
  }), [search.results]);
  // Day chips: Left from the first day, and Back, return to the channels.
  useEffect(() => onAction(prCol.current!, a => {
    const el = document.activeElement as HTMLElement | null;
    if (!el?.classList.contains('chip')) return;
    if (a === 'back' || (a === 'left' && !el.previousElementSibling)) { toChannels(); return true; }
    if (a === 'down') { setPrJump({ index: progStart, id: Date.now() }); return true; }
  }), [channels, channel, progStart]);

  const play = (p: Programme) => {
    if (!channel) return;
    const x = catchupPlayable(channel, p);
    if (!x) return toast('Catch-up is not available for this channel.', true);
    P.play(x);
  };

  const groupLabel = search.results ? `Results for “${search.text.trim()}”` : group === ALL ? 'All channels' : group;

  if (!all.length) {
    return (
      <div class="screen">
        <div class="live-browse">
          <Bar now={now} search={null} />
          <div class="empty">
            <Icon name="history" />
            <p>None of your channels have catch-up.</p>
            <p class="hint">Your provider decides which channels keep recordings. When they do, those channels appear here.</p>
            <button class="btn" data-autofocus onClick={() => pop()}>Back</button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div class="screen">
      <div class="live-browse">
        <Bar now={now} search={<SearchBox text={search.text} onText={search.setText} placeholder="Search catch-up channels" />} />
        <div class="cu-body">
          <aside class="cats" data-nav-group="cats" data-nav-scope="right up" ref={cats}>
            <div class="cats-list">
              {[{ name: ALL, label: 'All channels', count: all.length }, ...groups.map(g => ({ name: g.name, label: g.name, count: g.count }))].map(g => (
                <button key={g.name} data-cat={g.name} data-autofocus={group === g.name || undefined} class={`cat${group === g.name && !search.results ? ' on' : ''}`}
                  onFocus={() => pickGroup(g.name, true)} onClick={() => { pickGroup(g.name, false); requestAnimationFrame(() => setChJump({ index: 0, id: Date.now() })); }}>
                  <span class="clip">{g.label}</span><span class="n">{g.count}</span>
                </button>
              ))}
            </div>
          </aside>

          <section class="cu-col cu-channels" ref={chCol}>
            <div class="lb-title"><b class="clip">{groupLabel}</b><span class="tnum">{channels.length.toLocaleString()}</span></div>
            {channels.length ? (
              <VirtualList items={channels} rowRem={3.4} keyOf={c => c.key} jump={chJump} navGroup="cu-channels"
                onFocusIndex={i => highlight(channels[i])}
                onRowAction={(a, i) => {
                  if (a === 'back' || a === 'left') { toCats(); return true; }
                  if (a === 'right') { wantProgs.current = channels[i].key !== channel?.key || !progs.list; if (!wantProgs.current) toProgrammes(); else { clearTimeout(chTimer.current); setChannel(channels[i]); } return true; }
                }}
                render={(c, i) => <CuChannelRow key={c.key} c={c} i={i} on={c.key === channel?.key}
                  onPick={() => { wantProgs.current = c.key !== channel?.key || !progs.list; clearTimeout(chTimer.current); setChannel(c); if (!wantProgs.current) toProgrammes(); }} />} />
            ) : <div class="empty"><p>{search.results ? 'No catch-up channels match your search.' : 'No catch-up channels here.'}</p></div>}
          </section>

          <section class="cu-col cu-programmes" ref={prCol}>
            {!channel ? (
              <div class="cu-hint"><Icon name="history" /><p>Pick a channel to see what you can watch again.</p></div>
            ) : (
              <>
                <div class="lb-title">
                  <b class="clip">{chName(channel)}</b>
                  <span>{channel.catchup ? `Last ${channel.catchup.days} day${channel.catchup.days === 1 ? '' : 's'}` : ''}</span>
                </div>
                {progs.list === null || progs.key !== channel.key ? (
                  <div class="sheet-item"><span class="spinner" />Loading programmes…</div>
                ) : !progs.list.length ? (
                  <p class="hint cu-none">{progs.error ?? 'No recorded programmes for this channel yet. The provider may not have a guide for it.'}</p>
                ) : (
                  <>
                    <div class="cu-days" data-nav-group="cu-days">
                      {days.map(d => <button key={d.key} class={`chip small${d.key === day ? ' on' : ''}`} onClick={() => setDay(d.key)} onFocus={() => setDay(d.key)}>{d.label}</button>)}
                    </div>
                    <VirtualList items={dayList} rowRem={4.4} keyOf={p => String(p.start)} startIndex={progStart} jump={prJump} navGroup="cu-progs" class="cu-plist"
                      onRowAction={(a, i) => {
                        if (a === 'back' || a === 'left') { toChannels(); return true; }
                        if (a === 'up' && i === 0) { focusEl(prCol.current?.querySelector<HTMLElement>('.cu-days .chip.on')); return true; }
                        if (a === 'right') return true;
                      }}
                      render={(p, i) => <CuProgRow key={p.start} p={p} i={i} now={now} onPlay={play} />} />
                  </>
                )}
              </>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

function Bar({ now, search }: { now: number; search: ComponentChildren }) {
  return (
    <header class="lb-bar">
      <div class="gx-clock"><b class="tnum">{clock(now)}</b><span>Catch Up</span></div>
      <Wordmark class="gx-logo" player={false} />
      <div class="lb-bar-right">{search}</div>
    </header>
  );
}

const CuChannelRow = memo(function CuChannelRow({ c, i, on, onPick }: { c: Channel; i: number; on: boolean; onPick: () => void }) {
  const name = chName(c);
  return (
    <button class={`chrow cu-ch${on ? ' playing' : ''}`} {...rowProps(i)} onClick={onPick}>
      <span class="cu-logo"><Img src={c.logo} alt={name} fit="contain" defer /></span>
      <span class="name clip">{name}</span>
      <span class="tag">{c.catchup?.days}d</span>
    </button>
  );
});

const CuProgRow = memo(function CuProgRow({ p, i, now, onPlay }: { p: Programme; i: number; now: number; onPlay: (p: Programme) => void }) {
  const onNow = p.stop > now;
  return (
    <button class={`cu-prog${onNow ? ' now' : ''}`} {...rowProps(i)} onClick={() => onPlay(p)}>
      <span class="cu-time tnum">{clock(p.start)}<small>{onNow ? 'On now' : clock(p.stop)}</small></span>
      <span class="cu-what">
        <b class="clip">{p.title}</b>
        <span class="clip">{onNow ? 'Watch from the start' : p.desc || `${Math.round((p.stop - p.start) / 60000)} min`}</span>
      </span>
      <Icon name="play" />
    </button>
  );
});

/**
 * bunri DAW — 「弾く」画面（鍵盤で弾く）。どの画面からでも開ける、全体を覆う演奏の画面。
 *
 * トラックやピアノロールを気にせずに、電子キーボードのように弾く。よかったフレーズは録って、新しいトラックの
 * ノートにできる（lib/play-take.ts）。
 *
 * - 開くと再生を止める（一時停止。再生位置は保つ）。一緒に鳴らすものはない
 * - 開いているあいだ、MIDI 鍵盤はこの画面だけが受け取る（ステップ入力やリアルタイム録音は裏で動かない）。
 *   鍵盤をまだつないでいなければ、開いたときにつなぐ
 * - デスクトップ版では、MIDI 鍵盤を音のエンジンへ直接つなぐ（画面との往復を待たずに鳴る。`engine.liveThru`）。
 *   この画面は、鍵盤を光らせる・録るのに使い、MIDI 鍵盤の音を自分では鳴らさない
 * - パソコンのキー（lib/pc-keyboard.ts）と画面の鍵盤でも弾ける。開いているあいだのショートカットは、
 *   Esc（閉じる）と ⌘S / Ctrl+S（保存）だけ
 * - 設定（音色・効き方・ペダルの向き・音量・音の遅れ）は、開いた人ごとに覚える（lib/play-mode.ts）
 */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import engine, { type LiveNoteHandle } from '../lib/engine';
import { useDaw } from '../lib/store';
import { describeError, isDesktop } from '../lib/api';
import { recordActivity } from '../lib/activity';
import { isTextEntry } from '../lib/keys';
import { DEFAULT_INSTRUMENT_ID, fetchInstruments, instrumentGroups, markPackInstalled, type InstrumentStatus } from '../lib/instruments';
import { DRUM_KIT_INSTRUMENTS, GM_DRUM_LABELS, isDrumTrack } from '../lib/drums';
import { pitchToNote, type NoteEvent } from '../lib/midi-input';
import type { MidiInputController } from '../lib/useMidiInput';
import { chordNameOf } from '../lib/pitch-hints';
import { secToStep } from '../lib/grid';
import { applyVelocityCurve, VELOCITY_CURVE_LABEL, type VelocityCurve } from '../lib/velocity-curve';
import {
    PC_BASE_DEFAULT, PC_VELOCITY_DEFAULT, pcKeyAction, pcKeyLabel, shiftPcBase, shiftPcVelocity,
} from '../lib/pc-keyboard';
import {
    claimPlayViewOpening, closePlayView, isPlayViewOpen, LATENCY_MODE_LABEL, PLAY_VOLUME_MAX, readPlaySettings, writePlaySetting, type LatencyMode, type PlaySettings,
} from '../lib/play-mode';
import { PlayTake, addTakeTrack, takeToNotes } from '../lib/play-take';
import { DEFAULT_KEY_COUNT, KEY_COUNTS, followPitch, guessKeyCount, rangeOf, type KeyCount, type KeyRange } from '../lib/keyboard-range';
import { JobBusyError, JobCancelledError, jobErrorMessage } from '../lib/jobs';
import { useJob } from '../lib/useJob';
import { useShowJob } from '../lib/job-focus';
import { blockedBy } from '../lib/notice';
import { tip } from '../lib/tooltip';
import JobCard from './JobCard';

const BLACK = new Set([1, 3, 6, 8, 10]);

/** 押している音の出どころ。 */
type Source = 'midi' | 'pc' | 'mouse';

/** 録音の状態。 */
type TakeState = 'idle' | 'armed' | 'recording';

/** 鍵盤の名前（C4 など）。 */
function pitchName(pitch: number): string {
    const { note, octave } = pitchToNote(pitch);
    return `${note}${octave}`;
}

export default function PlayView({ midi }: { midi: MidiInputController }) {
    const { setStatus, pianoRollRef, record, bumpTracks, showUndoToast, pause } = useDaw();
    const showJob = useShowJob();
    const titleId = useId();
    const desktop = isDesktop();
    const ref = useRef<HTMLDivElement>(null);

    const [settings, setSettings] = useState<PlaySettings>(readPlaySettings);
    const update = useCallback(<K extends keyof PlaySettings>(key: K, value: PlaySettings[K]) => {
        writePlaySetting(key, value);
        setSettings((current) => ({ ...current, [key]: value }));
    }, []);

    // ---- 音色 ----
    const [catalog, setCatalog] = useState<InstrumentStatus[] | null>(null);
    const [query, setQuery] = useState('');
    const [instrumentError, setInstrumentError] = useState('');
    useEffect(() => {
        let active = true;
        void fetchInstruments().then((items) => { if (active) setCatalog(items); })
            .catch((reason) => { if (active) setInstrumentError(describeError(reason)); });
        return () => { active = false; };
    }, []);
    // 開いたときに選んでいたトラック (「このトラックの音色にする」の相手)
    const [trackId] = useState<number | null>(() => pianoRollRef.current?.getActiveTrackId?.() ?? null);
    const track = trackId !== null ? engine.getTrack(trackId) ?? null : null;
    const followTrack = settings.followTrack && track !== null;
    /** 従来のドラムのトラック (楽器を持たない) の音色で鳴らすか */
    const legacyDrums = followTrack && !track?.instrumentId && isDrumTrack(track, (id) => engine.getTrack(id));
    const instrumentId = followTrack ? track?.instrumentId ?? (legacyDrums ? null : DEFAULT_INSTRUMENT_ID) : settings.instrumentId;
    const selected = catalog?.find((item) => item.id === instrumentId) ?? null;
    const drumKit = instrumentId !== null && DRUM_KIT_INSTRUMENTS.has(instrumentId);
    const drums = drumKit || legacyDrums;
    const needsInstall = desktop && !!selected && !selected.installed;
    const soundName = legacyDrums ? 'ドラム（従来の合成音）' : selected?.name ?? (catalog ? `見つからない音色（${instrumentId}）` : '音色を確認中…');

    const reportInstrumentError = useCallback((reason: unknown) => {
        const message = describeError(reason);
        setInstrumentError(message);
        setStatus('音色を用意できませんでした（' + message + '）', 'error');
    }, [setStatus]);
    const { job, busyJob, heavyBusy, active: activeJob, run, cancel } = useJob('play-instrument', (finished) => {
        if (finished.state === 'error') reportInstrumentError(new Error(jobErrorMessage(finished)));
        else if (finished.state === 'cancelled') setStatus('音色の準備を中止しました');
    });
    const [installing, setInstalling] = useState(false);
    const install = async () => {
        if (!selected) return;
        setInstalling(true);
        try {
            const installed = await run<InstrumentStatus>(`/api/instruments/${encodeURIComponent(selected.id)}/install`, new FormData());
            setCatalog((previous) => previous ? markPackInstalled(previous, installed) : previous);
            if (!await engine.prepareInstrument(installed.id)) throw new Error('素材を読み込めませんでした。もう一度、音色を選び直してください');
            setInstrumentError('');
            setStatus(`「${installed.name}」を用意しました。弾くと、この音色で鳴ります`);
            recordActivity('play', `音色を用意した（${installed.name}）`);
        } catch (reason) {
            if (reason instanceof JobCancelledError) setStatus('音色の準備を中止しました');
            else if (reason instanceof JobBusyError) setStatus(reason.message, 'hint');
            else reportInstrumentError(reason);
        } finally { setInstalling(false); }
    };
    const chooseInstrument = (id: string) => {
        update('instrumentId', id);
        update('followTrack', false);
        setInstrumentError('');
        const name = catalog?.find((item) => item.id === id)?.name ?? id;
        recordActivity('play', `音色を「${name}」にした`);
        const item = catalog?.find((entry) => entry.id === id);
        if (desktop && item && !item.installed) {
            setStatus(`「${name}」は、素材の準備が要ります。「${item.downloadBytes > 0 ? '音源をダウンロード' : '音色を用意する'}」を押してください`, 'hint');
        }
    };
    // デスクトップ版: 選んだ音色を先に読んでおく (最初の 1 音が遅れないように)
    useEffect(() => {
        if (!desktop || !instrumentId || needsInstall) return;
        let active = true;
        void engine.prepareInstrument(instrumentId).catch((reason) => { if (active) reportInstrumentError(reason); });
        return () => { active = false; };
    }, [desktop, instrumentId, needsInstall, reportInstrumentError]);

    // ---- 押している音 ----
    const [pressed, setPressed] = useState<ReadonlyMap<number, Source>>(new Map());
    // 画面の鍵盤の範囲。つないでいる鍵盤の名前 (か、選んだ数) で決め、範囲の外を弾いたらオクターブ単位でずらす
    const guessed = guessKeyCount(midi.devices);
    const keyCount: KeyCount = settings.keyCount === 'auto' ? guessed ?? DEFAULT_KEY_COUNT : settings.keyCount;
    const [range, setRange] = useState<KeyRange>(() => rangeOf(keyCount));
    useEffect(() => { setRange(rangeOf(keyCount)); }, [keyCount]);
    const handles = useRef(new Map<number, LiveNoteHandle>());
    const playedCount = useRef(0);
    const take = useRef<PlayTake | null>(null);
    const [takeState, setTakeState] = useState<TakeState>('idle');
    const [takeCount, setTakeCount] = useState(0);
    /** MIDI 鍵盤を音のエンジンへ直接つないでいるか (つないでいれば、MIDI 鍵盤の音はここで鳴らさない) */
    const thruRef = useRef(false);
    /** 「素材がないので鳴らない」を知らせた音色 */
    const hintedRef = useRef<string | null>(null);
    const [thru, setThru] = useState(false);

    // 押した・離したで使う値は、イベントの受け口から最新を読む
    const latest = useRef({ instrumentId, drums, needsInstall, curve: settings.velocityCurve, inverted: settings.pedalInverted });
    useLayoutEffect(() => {
        latest.current = { instrumentId, drums, needsInstall, curve: settings.velocityCurve, inverted: settings.pedalInverted };
    }, [instrumentId, drums, needsInstall, settings.velocityCurve, settings.pedalInverted]);

    const noteOn = useCallback((pitch: number, velocity: number, source: Source) => {
        const now = latest.current;
        playedCount.current += 1;
        if (take.current) {
            take.current.noteOn(pitch, velocity, performance.now());
            setTakeState('recording');
            setTakeCount(take.current.count);
        }
        setPressed((current) => new Map(current).set(pitch, source));
        setRange((current) => followPitch(current, pitch));
        // 直接つないだ MIDI 鍵盤は、Rust が鳴らしている
        if (source === 'midi' && thruRef.current) return;
        if (now.needsInstall) {
            // 何も鳴らない理由を、音色ごとに 1 回だけ知らせる
            if (hintedRef.current !== now.instrumentId) {
                hintedRef.current = now.instrumentId;
                setStatus('この音色は、まだ素材がないので鳴りません。「音源をダウンロード」を押すか、ほかの音色を選んでください', 'hint');
            }
            return;
        }
        handles.current.set(pitch, engine.liveNoteOn(pitch, velocity, { instrumentId: now.instrumentId, drums: now.drums }));
    }, [setStatus]);
    const noteOff = useCallback((pitch: number, source: Source) => {
        take.current?.noteOff(pitch, performance.now());
        setPressed((current) => {
            if (current.get(pitch) !== source) return current;
            const next = new Map(current);
            next.delete(pitch);
            return next;
        });
        if (source === 'midi' && thruRef.current) return;
        engine.liveNoteOff(pitch, handles.current.get(pitch));
        handles.current.delete(pitch);
    }, []);

    // ---- MIDI 鍵盤 ----
    const { connect, connected, available, setPlayHandler } = midi;
    useEffect(() => {
        setPlayHandler({
            note: (event: NoteEvent) => {
                if (event.type === 'on') noteOn(event.pitch, applyVelocityCurve(event.velocity, latest.current.curve), 'midi');
                else noteOff(event.pitch, 'midi');
            },
            pedal: (down) => {
                if (!thruRef.current) engine.livePedal(down !== latest.current.inverted);
            },
        });
        return () => setPlayHandler(null);
    }, [setPlayHandler, noteOn, noteOff]);
    // 鍵盤をまだつないでいなければ、開いたときにつなぐ
    useEffect(() => {
        if (available && !connected) void connect();
    }, []); // eslint-disable-line react-hooks/exhaustive-deps

    // デスクトップ版: MIDI 鍵盤を、音のエンジンへ直接つなぐ
    useEffect(() => {
        if (!connected || !engine.usesNativeAudio() || needsInstall || legacyDrums) {
            thruRef.current = false;
            setThru(false);
            void engine.liveThru(null).catch(() => {});
            return;
        }
        let active = true;
        void engine.liveThru({ instrumentId, velocityCurve: settings.velocityCurve, pedalInverted: settings.pedalInverted })
            .then((on) => {
                if (!active) return;
                thruRef.current = on;
                setThru(on);
                if (on) recordActivity('play', `鍵盤を音のエンジンへ直接つないだ（${instrumentId ?? '仮の音'}）`);
            })
            .catch((reason) => {
                if (!active) return;
                thruRef.current = false;
                setThru(false);
                recordActivity('play', `鍵盤を音のエンジンへ直接つなげなかった（${describeError(reason)}）`);
            });
        return () => { active = false; };
    }, [connected, needsInstall, legacyDrums, instrumentId, settings.velocityCurve, settings.pedalInverted]);

    // ---- 音量 ----
    useEffect(() => { engine.setLiveGain(settings.volume); }, [settings.volume]);

    // ---- 音の遅れ (デスクトップ版) ----
    const [latencyMs, setLatencyMs] = useState<number | null>(null);
    const readLatency = useCallback(() => {
        const sec = engine.outputLatencySec();
        setLatencyMs(engine.usesNativeAudio() && sec > 0 ? Math.round(sec * 1000) : null);
    }, []);
    useEffect(() => {
        engine.init();
        readLatency();
        if (engine.usesNativeAudio()) void engine.audioReady().then(readLatency);
    }, [readLatency]);
    const [latencyBusy, setLatencyBusy] = useState(false);
    const chooseLatency = async (mode: LatencyMode) => {
        update('latency', mode);
        setLatencyBusy(true);
        try {
            const sec = await engine.setLatencyMode(mode);
            readLatency();
            const ms = sec !== null && sec > 0 ? `（いまの見積もり 約 ${Math.round(sec * 1000)} ms）` : '';
            setStatus(`音の遅れを「${LATENCY_MODE_LABEL[mode]}」にしました${ms}。音が途切れるときは「安定」にしてください`);
            recordActivity('play', `音の遅れを「${LATENCY_MODE_LABEL[mode]}」にした${ms}`);
            // 開き直した出力に、鍵盤を直接つなぎ直す
            if (thruRef.current) {
                await engine.liveThru({ instrumentId, velocityCurve: settings.velocityCurve, pedalInverted: settings.pedalInverted });
            }
        } catch (reason) {
            setStatus('音の遅れを変えられませんでした（' + describeError(reason) + '）', 'error');
        } finally { setLatencyBusy(false); }
    };

    // ---- パソコンのキー ----
    const [pcBase, setPcBase] = useState(PC_BASE_DEFAULT);
    const [pcVelocity, setPcVelocity] = useState(PC_VELOCITY_DEFAULT);
    const pcRef = useRef({ base: pcBase, velocity: pcVelocity });
    useLayoutEffect(() => { pcRef.current = { base: pcBase, velocity: pcVelocity }; }, [pcBase, pcVelocity]);
    /** 押しているキー → 鳴らした高さ (オクターブを動かしても、離したときに同じ高さを止める) */
    const pcHeld = useRef(new Map<string, number>());

    // ---- 録音 ----
    const finishTake = useCallback(() => {
        const current = take.current;
        if (!current) return;
        take.current = null;
        setTakeState('idle');
        setTakeCount(0);
        const recorded = current.finish(performance.now());
        if (recorded.length === 0) {
            setStatus('1 音も弾かなかったので、トラックは作りませんでした。録音を押してから、鍵盤を弾いてください', 'hint');
            recordActivity('play', '録音を止めた（1 音も弾かなかったので、トラックは作らない）');
            return;
        }
        const now = latest.current;
        const fromStep = Math.max(0, secToStep(engine.getCurrentTime(), engine.grid));
        const notes = takeToNotes(recorded, engine.bpm, fromStep);
        const created = record('「弾く」で録音', () => addTakeTrack(engine, notes, {
            instrumentId: now.instrumentId ?? undefined, drums: now.drums,
        }));
        bumpTracks();
        const message = `「${created.name}」に ${notes.length} 音入れました`;
        setStatus(message);
        showUndoToast(message);
        recordActivity('play', `録音を止めた。${message}`);
    }, [record, bumpTracks, setStatus, showUndoToast]);
    const toggleTake = () => {
        if (take.current) { finishTake(); return; }
        take.current = new PlayTake();
        setTakeState('armed');
        setTakeCount(0);
        recordActivity('play', '録音を始めた（最初の鍵を押すと録り始める）');
    };

    // ---- 開く・閉じる ----
    const close = useCallback(() => { closePlayView(); }, []);
    useEffect(() => {
        // 開くと再生を止める (一時停止。再生位置は、録ったフレーズを置く位置になる)
        if (engine.isPlaying) pause();
        if (claimPlayViewOpening()) recordActivity('play', '「弾く」画面を開いた');
        // 閉じたら、開く前に居た場所へフォーカスを戻す
        const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        ref.current?.focus();
        const held = handles.current;
        return () => {
            // 開発時の StrictMode が試しに外して付け直すときは、閉じたときの片付けをしない (本当に閉じたときだけ)
            if (isPlayViewOpen()) return;
            finishTakeRef.current();
            for (const [pitch, handle] of held) engine.liveNoteOff(pitch, handle);
            held.clear();
            engine.liveAllNotesOff();
            engine.livePedal(false);
            engine.setLiveGain(1);
            void engine.liveThru(null).catch(() => {});
            recordActivity('play', `「弾く」画面を閉じた（${playedCount.current} 音弾いた）`);
            if (previous && document.contains(previous)) previous.focus();
        };
    }, []); // eslint-disable-line react-hooks/exhaustive-deps
    const finishTakeRef = useRef(finishTake);
    useLayoutEffect(() => { finishTakeRef.current = finishTake; }, [finishTake]);

    // キーの操作: 開いているあいだは、ここで受けて、アプリのほかのショートカットへは渡さない
    useEffect(() => {
        const releaseAllPc = () => {
            for (const pitch of pcHeld.current.values()) noteOff(pitch, 'pc');
            pcHeld.current.clear();
        };
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                close();
                return;
            }
            // 保存 (⌘S / Ctrl+S) と、窓の中を移る Tab だけは、そのまま通す
            const save = (e.metaKey || e.ctrlKey) && !e.altKey && ((e.key || '').toLowerCase() === 's' || e.code === 'KeyS');
            if (save || e.key === 'Tab') return;
            e.stopPropagation();
            // 文字を打ち込む欄 (音色を探す) では、キーを鍵盤にしない
            if (isTextEntry(e.target)) return;
            const action = pcKeyAction(e);
            if (!action) return;
            // 選んだ欄の上で打っても、欄の中身を文字で選び直さない
            e.preventDefault();
            if (e.repeat) return;
            if (action.type === 'note') {
                const pitch = pcRef.current.base + action.offset;
                if (pitch > 127 || pcHeld.current.has(e.code)) return;
                pcHeld.current.set(e.code, pitch);
                noteOn(pitch, pcRef.current.velocity, 'pc');
            } else if (action.type === 'octave') {
                const next = shiftPcBase(pcRef.current.base, action.delta);
                if (next === pcRef.current.base) setStatus(action.delta > 0 ? 'これより高くは動かせません' : 'これより低くは動かせません', 'hint');
                setPcBase(next);
            } else {
                setPcVelocity(shiftPcVelocity(pcRef.current.velocity, action.delta));
            }
        };
        const onKeyUp = (e: KeyboardEvent) => {
            if (e.key === 'Tab' || e.key === 'Escape') return;
            e.stopPropagation();
            const pitch = pcHeld.current.get(e.code);
            if (pitch === undefined) return;
            pcHeld.current.delete(e.code);
            noteOff(pitch, 'pc');
        };
        // 窓から離れたら、押したままのキーを離す (離したことが届かないため)
        window.addEventListener('blur', releaseAllPc);
        window.addEventListener('keydown', onKeyDown, true);
        window.addEventListener('keyup', onKeyUp, true);
        return () => {
            window.removeEventListener('blur', releaseAllPc);
            window.removeEventListener('keydown', onKeyDown, true);
            window.removeEventListener('keyup', onKeyUp, true);
            releaseAllPc();
        };
    }, [close, noteOn, noteOff, setStatus]);

    // ---- 画面の鍵盤 (マウス・トラックパッド) ----
    const mouseDown = useRef<number | null>(null);
    const pressMouse = (pitch: number) => {
        if (mouseDown.current === pitch) return;
        if (mouseDown.current !== null) noteOff(mouseDown.current, 'mouse');
        mouseDown.current = pitch;
        noteOn(pitch, pcRef.current.velocity, 'mouse');
    };
    const releaseMouse = () => {
        if (mouseDown.current === null) return;
        noteOff(mouseDown.current, 'mouse');
        mouseDown.current = null;
    };
    useEffect(() => {
        const up = () => releaseMouse();
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', up);
        return () => { window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up); };
    }); // 毎回付け直す (releaseMouse は、そのときの noteOff を使う)

    // ---- 手がかり ----
    const pitches = useMemo(() => [...pressed.keys()].sort((a, b) => a - b), [pressed]);
    const chord = drums ? null : chordNameOf(pitches);
    const names = pitches.map((p) => (drums ? GM_DRUM_LABELS[p] ?? pitchName(p) : pitchName(p)));

    const keys: number[] = [];
    for (let pitch = range.lowest; pitch <= range.highest; pitch++) keys.push(pitch);
    const whiteCount = keys.filter((p) => !BLACK.has(p % 12)).length;

    const groups = instrumentGroups(catalog ?? [], query, instrumentId ?? '');
    const busyReason = heavyBusy ? `「${activeJob?.title || 'ほかの処理'}」が終わるか、中止してから用意してください` : null;
    const midiText = !available ? 'MIDI 鍵盤: この環境では使えません。パソコンのキーか、画面の鍵盤で弾けます'
        : !connected ? 'MIDI 鍵盤: つないでいます…'
            : midi.devices.length === 0 ? 'MIDI 鍵盤: 見つかりません（つないで電源を入れると、弾けるようになります）'
                : `MIDI 鍵盤: ${midi.devices.join(' / ')}`;

    return (
        <div className="play-overlay">
            <div className="play-view" ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} data-allows-save="">
                <div className="play-head">
                    <h2 id={titleId}>鍵盤で弾く</h2>
                    <span className="play-midi" aria-live="polite">{midiText}{thru ? '（音のエンジンへ直接つないでいます）' : ''}</span>
                    {available && connected && <button type="button" aria-label="MIDI 鍵盤を再検出" onClick={() => { recordActivity('play', 'MIDI 鍵盤を探し直した'); void connect(); }}
                        {...tip('あとからつないだ MIDI 鍵盤を探し直します')}>再検出</button>}
                    <button type="button" className="play-close" onClick={close} aria-label="閉じる"
                        {...tip('「弾く」画面を閉じて、元の画面に戻ります', { key: 'Esc' })}>閉じる</button>
                </div>

                <div className="play-controls">
                    <div className="play-field">
                        <label>音色を探す<input type="search" aria-label="音色を探す" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="ピアノ、ベース、ドラム…" /></label>
                        <label>音色
                            <select aria-label="音色" value={followTrack ? '' : instrumentId ?? ''} data-autofocus=""
                                onChange={(e) => (e.target.value === '' ? update('followTrack', true) : chooseInstrument(e.target.value))}>
                                {track && <option value="">このトラックの音色（{track.name}）</option>}
                                {!followTrack && instrumentId && !selected && <option value={instrumentId}>{catalog ? `見つからない音色（${instrumentId}）` : '音色を確認中…'}</option>}
                                {[...groups].map(([category, items]) => <optgroup key={category} label={category}>
                                    {items.map((item) => <option key={item.id} value={item.id}>{item.name}{desktop && !item.installed ? '（素材が必要）' : ''}</option>)}
                                </optgroup>)}
                            </select>
                        </label>
                        {track && !followTrack && <button type="button" onClick={() => { update('followTrack', true); recordActivity('play', `音色を「${track.name}」の音色にした`); }}
                            {...tip(`いま選んでいるトラック「${track.name}」の音色で鳴らします`)}>このトラックの音色にする</button>}
                        {needsInstall && selected && <button type="button" disabled={installing || heavyBusy}
                            {...blockedBy(busyReason || (installing && '音色を用意しています。終わるまでお待ちください'))}
                            {...tip('この音色が使う素材だけを用意します')} onClick={() => void install()}>
                            {selected.downloadBytes > 0 ? `音源をダウンロード（約 ${Math.ceil(selected.downloadBytes / 1_000_000)} MB）` : '音色を用意する'}
                        </button>}
                    </div>
                    <div className="play-field">
                        <label>強さの効き方
                            <select aria-label="強さの効き方" value={settings.velocityCurve} onChange={(e) => { const v = e.target.value as VelocityCurve; update('velocityCurve', v); recordActivity('play', `強さの効き方を「${VELOCITY_CURVE_LABEL[v]}」にした`); }}
                                {...tip('MIDI 鍵盤を弾いた強さが、音の大きさにどう効くか。パソコンのキーと画面の鍵盤は、決まった強さで鳴ります')}>
                                {(Object.keys(VELOCITY_CURVE_LABEL) as VelocityCurve[]).map((v) => <option key={v} value={v}>{VELOCITY_CURVE_LABEL[v]}</option>)}
                            </select>
                        </label>
                        <label className="play-check">
                            <input type="checkbox" checked={settings.pedalInverted}
                                onChange={(e) => { update('pedalInverted', e.target.checked); recordActivity('play', e.target.checked ? 'ペダルの向きを逆にした' : 'ペダルの向きを元に戻した'); }} />
                            ペダルの向きを逆にする
                        </label>
                        <label>鍵盤の数
                            <select aria-label="鍵盤の数" value={String(settings.keyCount)}
                                onChange={(e) => { const v = e.target.value === 'auto' ? 'auto' : Number(e.target.value) as KeyCount; update('keyCount', v); recordActivity('play', `画面の鍵盤の数を「${v === 'auto' ? '自動' : `${v} 鍵`}」にした`); }}
                                {...tip('画面の鍵盤の数。「自動」は、つないでいる MIDI 鍵盤の名前から決めます（MIDI 鍵盤は、鍵盤の数を知らせてこないため）。範囲の外を弾くと、オクターブずつずれて追いかけます')}>
                                <option value="auto">自動{settings.keyCount === 'auto' ? `（${keyCount} 鍵${guessed ? '' : '。名前で分からないとき'}）` : ''}</option>
                                {KEY_COUNTS.map((n) => <option key={n} value={n}>{n} 鍵</option>)}
                            </select>
                        </label>
                        <label>音量
                            <input type="range" aria-label="音量" min={0} max={PLAY_VOLUME_MAX} step={0.05} value={settings.volume}
                                onChange={(e) => update('volume', Number(e.target.value))} aria-valuetext={`${Math.round(settings.volume * 100)}%`} />
                        </label>
                        {engine.usesNativeAudio() && <label>音の遅れ
                            <select aria-label="音の遅れ" value={settings.latency} disabled={latencyBusy} onChange={(e) => void chooseLatency(e.target.value as LatencyMode)}
                                {...tip('短いほど、弾いてから音が出るまでが短くなります。音が途切れるときは「安定」にします')}>
                                {(Object.keys(LATENCY_MODE_LABEL) as LatencyMode[]).map((m) => <option key={m} value={m}>{LATENCY_MODE_LABEL[m]}</option>)}
                            </select>
                            {latencyMs !== null && <span className="play-note">見積もり 約 {latencyMs} ms</span>}
                        </label>}
                    </div>
                    <div className="play-field">
                        <button type="button" className={'play-record' + (takeState !== 'idle' ? ' on' : '')} aria-pressed={takeState !== 'idle'} onClick={toggleTake}
                            {...tip(takeState === 'idle' ? '押してから最初の鍵を弾いたところから、もう一度押すまでを録ります。録ったものは新しいトラックになります' : '録音を止めて、録ったものを新しいトラックに入れます')}>
                            {takeState === 'idle' ? '● 録音' : '■ 録音を止める'}
                        </button>
                        <span className="play-note" aria-live="polite">
                            {takeState === 'armed' ? '最初の鍵を押すと、録り始めます' : takeState === 'recording' ? `録音中（${takeCount} 音）` : '録ったフレーズは、再生位置から新しいトラックに入ります'}
                        </span>
                    </div>
                </div>
                {instrumentError && <p role="alert" className="play-error">{instrumentError}</p>}
                {!desktop && <p className="play-note">開発用のブラウザでは、電子音で鳴らします。</p>}

                <div className="play-display" aria-live="polite">
                    <div className="play-sound">{soundName}</div>
                    <div className="play-chord">{chord ?? (names.length > 0 ? '' : '—')}</div>
                    <div className="play-names">{names.join('  ')}</div>
                </div>

                <div className="play-pc">
                    パソコンのキー: A〜' が白鍵、W E T Y U O P が黒鍵。Z / X でオクターブ（いま {pitchName(pcBase)} から）、
                    C / V で強さ（いま {pcVelocity}）
                </div>

                <div className="play-keys" role="group" aria-label="画面の鍵盤（押すと鳴ります）" style={{ ['--white-count' as string]: whiteCount }}
                    onPointerLeave={releaseMouse}>
                    {keys.map((pitch) => {
                        const black = BLACK.has(pitch % 12);
                        const label = pcKeyLabel(pitch, pcBase);
                        const drumLabel = drums ? GM_DRUM_LABELS[pitch] : undefined;
                        const whiteIndex = keys.filter((p) => p < pitch && !BLACK.has(p % 12)).length;
                        return (
                            <button key={pitch} type="button" tabIndex={-1}
                                className={'play-key' + (black ? ' black' : ' white') + (pressed.has(pitch) ? ' down' : '') + (label ? ' in-pc' : '')}
                                style={black ? { left: `calc(${whiteIndex} * (100% / var(--white-count)) - (100% / var(--white-count)) * 0.3)` } : undefined}
                                aria-label={drumLabel ? `${pitchName(pitch)}（${drumLabel}）` : pitchName(pitch)}
                                data-pitch={pitch}
                                onPointerDown={(e) => { e.preventDefault(); pressMouse(pitch); }}
                                onPointerEnter={(e) => { if (e.buttons === 1) pressMouse(pitch); }}>
                                {drumLabel && <span className="play-drum">{drumLabel}</span>}
                                {label && <span className="play-pc-label">{label}</span>}
                                {!black && pitch % 12 === 0 && <span className="play-octave">{pitchName(pitch)}</span>}
                            </button>
                        );
                    })}
                </div>
                <JobCard slot="play-instrument" job={job} busyJob={busyJob}
                    onCancel={() => void cancel().catch(reportInstrumentError)} onShowBusy={showJob} />
            </div>
        </div>
    );
}

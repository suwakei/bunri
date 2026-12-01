/**
 * bunri DAW — 「弾く」画面（鍵盤で弾く）の開閉と、開いた人ごとに覚えておく設定。
 *
 * 画面は components/PlayView.tsx。開く入口はヘッダーの「弾く」ボタンとショートカット（⌘K / Ctrl+K）。
 * 開いているかは、どの部品からでも読めるよう、ここで 1 つだけ持つ（useSyncExternalStore で読む）。
 *
 * 設定は、プロジェクトには保存せず、この画面を開いた人ごとの覚え書き（lib/storage.ts）に置く。
 * どのプロジェクトを開いても、前回と同じ音色・効き方で始まる。
 */
import { useSyncExternalStore } from 'react';
import { readStored, writeStored } from './storage';
import { DEFAULT_INSTRUMENT_ID } from './instruments';
import { isVelocityCurve, type VelocityCurve } from './velocity-curve';
import { isKeyCount, type KeyCount } from './keyboard-range';

// ---- 開閉 ----

let open = false;
const listeners = new Set<() => void>();

function emit(): void {
    for (const listener of listeners) listener();
}

/** 開いたことを、まだ画面が受け取っていないか（1 回開くごとに 1 回だけ true を返すため）。 */
let openingPending = false;

/** 「弾く」画面を開く。 */
export function openPlayView(): void {
    if (open) return;
    open = true;
    openingPending = true;
    emit();
}

/**
 * 開いたときにだけ行うこと（記録など）を、いま行ってよいか。1 回開くごとに、最初の 1 回だけ true。
 * 開発時の StrictMode は、画面の effect を 2 回動かすので、それで 2 回記録しないために使う。
 */
export function claimPlayViewOpening(): boolean {
    const pending = openingPending;
    openingPending = false;
    return pending;
}

/** 「弾く」画面を閉じる。 */
export function closePlayView(): void {
    if (!open) return;
    open = false;
    emit();
}

/** 「弾く」画面が開いているか（部品の外から読む）。 */
export function isPlayViewOpen(): boolean {
    return open;
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

/** 「弾く」画面が開いているか（部品から読む）。 */
export function usePlayViewOpen(): boolean {
    return useSyncExternalStore(subscribe, isPlayViewOpen, isPlayViewOpen);
}

/** ショートカット（⌘K / Ctrl+K）か。 */
export function isPlayViewShortcut(e: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>): boolean {
    if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return false;
    return (e.key || '').toLowerCase() === 'k' || e.code === 'KeyK';
}

// ---- 覚えておく設定 ----

/** 音の遅れの設定（デスクトップ版。頼むバッファの長さを決める）。 */
export type LatencyMode = 'short' | 'normal' | 'stable';

/** 画面に出す名前（docs/ui-terms.md）。 */
export const LATENCY_MODE_LABEL: Readonly<Record<LatencyMode, string>> = { short: '短い', normal: 'ふつう', stable: '安定' };

export function isLatencyMode(value: unknown): value is LatencyMode {
    return value === 'short' || value === 'normal' || value === 'stable';
}

/** 「弾く」画面の設定。 */
export interface PlaySettings {
    /** 選んだ音色（台帳の ID） */
    instrumentId: string;
    /** 選んでいるトラックの音色で鳴らすか（true なら `instrumentId` は使わない） */
    followTrack: boolean;
    velocityCurve: VelocityCurve;
    /** ペダルの向きを逆にする（踏むと 0 を送ってくる機種）。ふだんの MIDI 入力にも効く */
    pedalInverted: boolean;
    /** 音量（0〜1.5。1 が既定） */
    volume: number;
    /** 音の遅れ（デスクトップ版） */
    latency: LatencyMode;
    /** 画面の鍵盤の数（`auto` なら、つないでいる鍵盤の名前から推し量る。lib/keyboard-range.ts） */
    keyCount: 'auto' | KeyCount;
}

const KEYS = {
    instrumentId: 'bunri-play-instrument',
    followTrack: 'bunri-play-follow-track',
    velocityCurve: 'bunri-play-velocity-curve',
    pedalInverted: 'bunri-pedal-inverted',
    volume: 'bunri-play-volume',
    latency: 'bunri-audio-latency',
    keyCount: 'bunri-play-key-count',
} as const;

export const PLAY_VOLUME_MAX = 1.5;

/** 覚えている設定を読む（覚えていないもの・読めない値は既定にする）。 */
export function readPlaySettings(): PlaySettings {
    const curve = readStored(KEYS.velocityCurve);
    const latency = readStored(KEYS.latency);
    const volume = Number(readStored(KEYS.volume));
    return {
        instrumentId: readStored(KEYS.instrumentId) || DEFAULT_INSTRUMENT_ID,
        followTrack: readStored(KEYS.followTrack) === '1',
        velocityCurve: isVelocityCurve(curve) ? curve : 'normal',
        pedalInverted: readStored(KEYS.pedalInverted) === '1',
        volume: readStored(KEYS.volume) !== null && Number.isFinite(volume) ? Math.max(0, Math.min(PLAY_VOLUME_MAX, volume)) : 1,
        latency: isLatencyMode(latency) ? latency : 'normal',
        keyCount: isKeyCount(Number(readStored(KEYS.keyCount))) ? Number(readStored(KEYS.keyCount)) as KeyCount : 'auto',
    };
}

/** 設定を 1 つ覚える。 */
export function writePlaySetting<K extends keyof PlaySettings>(key: K, value: PlaySettings[K]): void {
    const text = typeof value === 'boolean' ? (value ? '1' : '0') : String(value);
    writeStored(KEYS[key], text);
}

/** 覚えている音の遅れ（デスクトップ版で、出力を開くときに使う）。 */
export function readLatencyMode(): LatencyMode {
    const latency = readStored(KEYS.latency);
    return isLatencyMode(latency) ? latency : 'normal';
}

/** ペダルの向きを逆にするか（ふだんの MIDI 入力も読む）。 */
export function readPedalInverted(): boolean {
    return readStored(KEYS.pedalInverted) === '1';
}

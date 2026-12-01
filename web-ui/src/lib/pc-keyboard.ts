/**
 * bunri DAW — パソコンのキーボードを鍵盤として使うときの割り当て（「弾く」画面）。
 *
 * ほかの音楽ソフトでよく見る並び。下の段（A S D F G H J K L ; '）を白鍵、上の段（W E T Y U O P）を黒鍵にする。
 * Z / X でオクターブを下げる・上げる、C / V で強さを下げる・上げる。
 *
 * キーの場所（`KeyboardEvent.code`）で引く。日本語入力や配列の違いで、打った文字が変わっても同じ鍵盤になる。
 */
import { DEFAULT_VELOCITY } from './engine';

/** キーの場所 → いちばん左の C からの半音の数。 */
const OFFSET_OF_CODE: Readonly<Record<string, number>> = {
    KeyA: 0, KeyW: 1, KeyS: 2, KeyE: 3, KeyD: 4, KeyF: 5, KeyT: 6, KeyG: 7, KeyY: 8, KeyH: 9, KeyU: 10, KeyJ: 11,
    KeyK: 12, KeyO: 13, KeyL: 14, KeyP: 15, Semicolon: 16, Quote: 17,
};

/** 画面の鍵盤に書く、キーの文字（半音の数 → 文字）。 */
const LABEL_OF_OFFSET: readonly string[] = ['A', 'W', 'S', 'E', 'D', 'F', 'T', 'G', 'Y', 'H', 'U', 'J', 'K', 'O', 'L', 'P', ';', "'"];

/** パソコンのキーで鳴らせる範囲の幅（半音。いちばん左の C から、いちばん右のキーまで）。 */
export const PC_KEY_SPAN = LABEL_OF_OFFSET.length;

/** いちばん左の C の高さの既定（C4 = 60）と、動かせる範囲（C1〜C7）。 */
export const PC_BASE_DEFAULT = 60;
export const PC_BASE_MIN = 24;
export const PC_BASE_MAX = 96;

/** 強さの既定と、C / V で変える幅・範囲。 */
export const PC_VELOCITY_DEFAULT = DEFAULT_VELOCITY;
export const PC_VELOCITY_STEP = 16;
export const PC_VELOCITY_MIN = 16;
export const PC_VELOCITY_MAX = 127;

/** キーを押したときにすること。 */
export type PcKeyAction =
    | { type: 'note'; offset: number }
    | { type: 'octave'; delta: -1 | 1 }
    | { type: 'velocity'; delta: -1 | 1 };

/**
 * キーの場所から、すること を引く。修飾キー（Cmd・Ctrl・Option）を押しているときは、何もしない（ショートカットに残す）。
 * @param e - キーの場所と修飾キー
 * @returns すること。割り当てていないキーなら null
 */
export function pcKeyAction(e: Pick<KeyboardEvent, 'code' | 'metaKey' | 'ctrlKey' | 'altKey'>): PcKeyAction | null {
    if (e.metaKey || e.ctrlKey || e.altKey) return null;
    const offset = Object.prototype.hasOwnProperty.call(OFFSET_OF_CODE, e.code) ? OFFSET_OF_CODE[e.code] : undefined;
    if (offset !== undefined) return { type: 'note', offset };
    if (e.code === 'KeyZ') return { type: 'octave', delta: -1 };
    if (e.code === 'KeyX') return { type: 'octave', delta: 1 };
    if (e.code === 'KeyC') return { type: 'velocity', delta: -1 };
    if (e.code === 'KeyV') return { type: 'velocity', delta: 1 };
    return null;
}

/** オクターブを動かした後の、いちばん左の C の高さ（範囲の中に収める）。 */
export function shiftPcBase(base: number, delta: number): number {
    return Math.max(PC_BASE_MIN, Math.min(PC_BASE_MAX, base + delta * 12));
}

/** 強さを変えた後の値（範囲の中に収める）。 */
export function shiftPcVelocity(velocity: number, delta: number): number {
    return Math.max(PC_VELOCITY_MIN, Math.min(PC_VELOCITY_MAX, velocity + delta * PC_VELOCITY_STEP));
}

/**
 * 画面の鍵盤の高さ `pitch` に割り当たっているキーの文字。割り当たっていなければ null。
 * @param pitch - MIDI ノート番号
 * @param base - いちばん左の C の高さ
 */
export function pcKeyLabel(pitch: number, base: number): string | null {
    const offset = pitch - base;
    return offset >= 0 && offset < PC_KEY_SPAN ? LABEL_OF_OFFSET[offset] : null;
}

/**
 * bunri DAW — 弾いた強さの効き方（「弾く」画面の「軽く弾いても鳴る / ふつう / 強く弾かないと鳴らない」）。
 *
 * MIDI 鍵盤の強さ（1〜127）を、鳴らす強さ（1〜127）にする。式は `127 × (強さ / 127) ^ 指数`。
 * デスクトップ版で鍵盤を音のエンジンへ直接つなぐときは、Rust の側（`src-tauri/src/audio.rs` の `VelocityCurve`）が
 * 同じ式で鳴らす。変えるときは両方を一緒に変える（どちらのテストも同じ値を確かめている）。
 */

/** 効き方の種類。 */
export type VelocityCurve = 'light' | 'normal' | 'heavy';

/** 種類ごとの指数（1 より小さいと、軽く弾いても大きく鳴る）。 */
const EXPONENT: Readonly<Record<VelocityCurve, number>> = { light: 0.6, normal: 1, heavy: 1.6 };

/** 画面に出す名前（docs/ui-terms.md）。 */
export const VELOCITY_CURVE_LABEL: Readonly<Record<VelocityCurve, string>> = {
    light: '軽く弾いても鳴る',
    normal: 'ふつう',
    heavy: '強く弾かないと鳴らない',
};

/** 知っている種類か。 */
export function isVelocityCurve(value: unknown): value is VelocityCurve {
    return value === 'light' || value === 'normal' || value === 'heavy';
}

/**
 * 鍵盤の強さを、効き方に合わせた強さにする。
 * @param velocity - 鍵盤の強さ（1〜127。範囲の外は丸める）
 * @param curve - 効き方
 * @returns 鳴らす強さ（1〜127 の整数）
 */
export function applyVelocityCurve(velocity: number, curve: VelocityCurve): number {
    const v = Math.max(1, Math.min(127, Math.round(Number(velocity) || 1)));
    if (curve === 'normal') return v;
    return Math.max(1, Math.min(127, Math.round(127 * Math.pow(v / 127, EXPONENT[curve]))));
}

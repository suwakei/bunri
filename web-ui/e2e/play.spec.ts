/**
 * 「弾く」画面（鍵盤で弾く）: 開く・閉じる、パソコンのキーと画面の鍵盤で鳴らす、和音の名前、MIDI 鍵盤を
 * この画面だけが受け取ること、録ったフレーズが新しいトラックになること。
 *
 * MIDI 鍵盤は、ブラウザの Web MIDI API を偽の機器に差し替えて弾く（`__midiSend`）。デスクトップ版で鍵盤を
 * 音のエンジンへ直接つなぐところと、本物の鍵盤は、ここでは確かめられない。
 */
import { expect, test, type Page } from '@playwright/test';
import { openDaw, recordOscillators, soundedFrequencies, startFree, trackSummary } from './helpers';

/** 偽の MIDI 鍵盤を 1 台つなぐ。画面を開く前に呼ぶ。 */
async function fakeKeyboard(page: Page) {
    await page.addInitScript(() => {
        const input: { name: string; state: string; onmidimessage: null | ((e: { data: Uint8Array; timeStamp: number }) => void) } =
            { name: 'E2E Keys', state: 'connected', onmidimessage: null };
        (window as unknown as { __midiSend: (bytes: number[]) => void }).__midiSend =
            (bytes) => input.onmidimessage?.({ data: new Uint8Array(bytes), timeStamp: performance.now() });
        (navigator as unknown as { requestMIDIAccess: unknown }).requestMIDIAccess =
            async () => ({ inputs: { forEach: (fn: (i: typeof input) => void) => fn(input) }, onstatechange: null });
    });
}
const send = (page: Page, bytes: number[]) => page.evaluate((b) => (window as unknown as { __midiSend: (bytes: number[]) => void }).__midiSend(b), bytes);

const view = (page: Page) => page.getByRole('dialog', { name: '鍵盤で弾く' });
const key = (page: Page, pitch: number) => view(page).locator(`.play-key[data-pitch="${pitch}"]`);

/** 周波数 (Hz。小数 2 桁) */
const hz = (pitch: number) => Math.round(440 * Math.pow(2, (pitch - 69) / 12) * 100) / 100;

test('ヘッダーの「弾く」と ⌘K で開き、パソコンのキーで鳴らして和音の名前を出し、Esc で閉じる', async ({ page }) => {
    await recordOscillators(page);
    await openDaw(page);
    await page.getByRole('button', { name: '弾く', exact: true }).click();
    await expect(view(page)).toBeVisible();
    await expect(view(page).locator('.play-pc')).toContainText('いま C4 から');

    // A = C4、D = E4、G = G4 を押したままにすると、和音の名前が出る
    await page.keyboard.down('a');
    await expect(key(page, 60)).toHaveClass(/down/);
    await page.keyboard.down('d');
    await page.keyboard.down('g');
    await expect(view(page).locator('.play-chord')).toHaveText('C');
    await expect(view(page).locator('.play-names')).toContainText('C4');
    await page.keyboard.up('a'); await page.keyboard.up('d'); await page.keyboard.up('g');
    await expect(key(page, 60)).not.toHaveClass(/down/);
    expect(await soundedFrequencies(page)).toEqual(expect.arrayContaining([hz(60), hz(64), hz(67)]));

    // X でオクターブを上げる: A は C5
    await page.keyboard.press('x');
    await expect(view(page).locator('.play-pc')).toContainText('いま C5 から');
    await page.keyboard.down('a');
    await expect(key(page, 72)).toHaveClass(/down/);
    await page.keyboard.up('a');

    // 開いているあいだ、Space で再生は始まらない
    await page.keyboard.press('Space');
    await expect(page.locator('#btn-play')).toHaveAttribute('aria-label', '再生');

    // 画面の鍵盤をマウスで押しても鳴る
    await key(page, 69).dispatchEvent('pointerdown', { buttons: 1 });
    await expect(key(page, 69)).toHaveClass(/down/);
    await page.mouse.up();
    await expect(key(page, 69)).not.toHaveClass(/down/);
    expect(await soundedFrequencies(page)).toContain(hz(69));

    await page.keyboard.press('Escape');
    await expect(view(page)).toBeHidden();
    await page.keyboard.press('ControlOrMeta+k');
    await expect(view(page)).toBeVisible();
    await view(page).getByRole('button', { name: '閉じる' }).click();
    await expect(view(page)).toBeHidden();
});

test('MIDI 鍵盤は開いたときにつながり、この画面だけが受け取る（ステップ入力でノートを置かない）', async ({ page }) => {
    await fakeKeyboard(page);
    await recordOscillators(page);
    await openDaw(page);
    await startFree(page, 1);
    await page.locator('#tracks-container .track-name').first().click();
    await page.getByRole('button', { name: '弾く', exact: true }).click();
    await expect(view(page).locator('.play-midi')).toContainText('E2E Keys');

    // ペダルを踏んで弾いて離す (光るのは押しているあいだだけ。音はペダルで残る)
    await send(page, [0xb0, 64, 127]);
    await send(page, [0x90, 62, 100]);
    await expect(key(page, 62)).toHaveClass(/down/);
    await send(page, [0x80, 62, 0]);
    await expect(key(page, 62)).not.toHaveClass(/down/);
    await send(page, [0xb0, 64, 0]);
    expect(await soundedFrequencies(page)).toContain(hz(62));

    // 鍵盤の数: 名前 (E2E Keys) で分からないので 61 鍵。25 鍵を選ぶと 25 個になり、範囲の外を弾くとオクターブずつ追いかける
    await expect(view(page).locator('.play-key')).toHaveCount(61);
    await view(page).getByLabel('鍵盤の数').selectOption('25');
    await expect(view(page).locator('.play-key')).toHaveCount(25);
    await expect(key(page, 48)).toBeVisible();
    await send(page, [0x90, 84, 100]);
    await expect(key(page, 84)).toHaveClass(/down/);
    await expect(key(page, 48)).toHaveCount(0);
    await send(page, [0x80, 84, 0]);
    await view(page).getByLabel('鍵盤の数').selectOption('auto');

    await page.keyboard.press('Escape');
    // ピアノロールには何も置かれていない
    await expect(page.locator('#note-layer .note-block')).toHaveCount(0);
    // 閉じたあとは、ふだんの MIDI 入力 (ステップ入力) に戻る
    await send(page, [0x90, 60, 100]);
    await send(page, [0x80, 60, 0]);
    await expect(page.locator('#note-layer .note-block')).toHaveCount(1);
});

test('録音を押して弾いたフレーズが「演奏 1」のトラックになり、元に戻すで消える。ドラムの音色はドラムのトラックになる', async ({ page }) => {
    await openDaw(page);
    await page.getByRole('button', { name: '弾く', exact: true }).click();
    const record = view(page).getByRole('button', { name: '● 録音' });

    // 1 音も弾かずに止めたら、トラックは作らない
    await record.click();
    await expect(view(page)).toContainText('最初の鍵を押すと、録り始めます');
    await view(page).getByRole('button', { name: '■ 録音を止める' }).click();
    await expect(page.locator('#status-text')).toContainText('1 音も弾かなかったので');

    await record.click();
    for (const k of ['a', 's', 'd']) {
        await page.keyboard.down(k);
        await page.waitForTimeout(80);
        await page.keyboard.up(k);
    }
    await expect(view(page)).toContainText('録音中（3 音）');
    await view(page).getByRole('button', { name: '■ 録音を止める' }).click();
    await expect(page.locator('#status-text')).toContainText('「演奏 1」に 3 音入れました');

    // ドラムの音色: 鍵盤の上にドラムの名前が出て、録るとドラムのトラックになる
    await view(page).locator('select').first().selectOption('drum-kit');
    await expect(key(page, 36)).toContainText('キック');
    await record.click();
    await page.keyboard.press('ControlOrMeta+k'); // 開いているあいだは、ショートカットで何も起きない
    await key(page, 36).dispatchEvent('pointerdown', { buttons: 1 });
    await page.mouse.up();
    await view(page).getByRole('button', { name: '■ 録音を止める' }).click();
    await expect(page.locator('#status-text')).toContainText('「演奏 2」に 1 音入れました');
    await page.keyboard.press('Escape');

    expect((await trackSummary(page)).map((t) => t.name)).toEqual(['演奏 1', '演奏 2']);
    await page.locator('#tracks-container .track-name', { hasText: '演奏 1' }).click();
    await expect(page.locator('#note-layer .note-block')).toHaveCount(3);
    await page.locator('#tracks-container .track-name', { hasText: '演奏 2' }).click();
    await expect(page.locator('#piano-keys')).toContainText('キック');

    // 元に戻すと、録ったトラックが 1 回で消える
    await page.locator('#btn-undo').click();
    expect((await trackSummary(page)).map((t) => t.name)).toEqual(['演奏 1']);
});

"""同じ音源で分離モデルと実行基盤を比較する。アプリ本体の依存は変更しない。"""
from __future__ import annotations

import argparse
import hashlib
import html
import json
import math
import os
from pathlib import Path
import signal
import subprocess
import sys
import threading
import time

STEMS = ("vocals", "drums", "bass", "other")
METRIC_VERSION = 3


def file_hash(path):
    """入力やモデルの同一性を確認するSHA-256。中身をログには出さない。"""
    digest = hashlib.sha256()
    with open(path, "rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def read_audio(path, sample_rate=None):
    """左右と振幅を保って読み、必要な場合だけ評価用のレートへ変換する。"""
    import numpy as np
    import soundfile as sf

    audio, rate = sf.read(path, always_2d=True, dtype="float64")
    if not len(audio) or not np.isfinite(audio).all():
        raise ValueError(f"空または非有限の音声: {Path(path).name}")
    if sample_rate is not None and rate != sample_rate:
        from scipy.signal import resample_poly
        divisor = math.gcd(rate, sample_rate)
        audio = resample_poly(audio, sample_rate // divisor, rate // divisor, axis=0)
        rate = sample_rate
    return audio, rate


def ratio_db(numerator, denominator):
    """無音や完全一致でもJSONにInfinityを出さない有限のdB値。"""
    return float(10 * math.log10(max(float(numerator), 1e-20) / max(float(denominator), 1e-20)))


def reference_metrics(reference, estimate):
    """音量を合わせず誤差を測る。SI-SDRは補助とし音量誤差を別に残す。"""
    import numpy as np

    ref = np.asarray(reference, dtype=np.float64)
    est = np.asarray(estimate, dtype=np.float64)
    if ref.shape != est.shape:
        raise ValueError("参照と推定の長さ・チャンネルが一致しません")
    energy = float(np.sum(ref * ref))
    if energy < 1e-15:
        return {"reference_silent": True, "estimate_rms_dbfs": ratio_db(np.mean(est * est), 1)}
    gain = float(np.sum(ref * est) / energy)
    projection = gain * ref
    silent = float(np.sum(est * est)) < 1e-20
    return {
        "reference_silent": False,
        "estimate_silent": silent,
        "waveform_sdr_db": ratio_db(energy, np.sum((ref - est) ** 2)),
        "si_sdr_db": None if silent else ratio_db(np.sum(projection ** 2), np.sum((est - projection) ** 2)),
        "rms_level_error_db": ratio_db(np.sum(est ** 2), energy),
        "projection_gain_db": 20 * math.log10(max(abs(gain), 1e-10)),
        "polarity_inverted": gain < 0,
    }


def output_names(output_dir):
    """方式が出したパートの名前。聴き比べ用に合算した音声（comparison-）は含めない。"""
    return sorted(path.stem for path in Path(output_dir).glob("*.wav") if not path.stem.startswith("comparison-"))


def _aligned(path, rate, mixture, label):
    """入力のレートで読み、リサンプル丸めの1サンプルだけ末尾をそろえる。時間ずれは補正しない。"""
    import numpy as np

    audio, _ = read_audio(path, rate)
    if audio.shape[1] != mixture.shape[1] or abs(len(audio) - len(mixture)) > 1:
        raise ValueError(f"{label}の長さ・左右が入力と一致しません: {Path(path).stem}")
    if len(audio) < len(mixture):
        audio = np.pad(audio, ((0, 1), (0, 0)))
    return audio[:len(mixture)]


def evaluate(input_path, output_dir, references=None):
    """4パートへ統一して評価する。6パート版のギター・ピアノや、二段目の出力（other_*）はその他へ足す。"""
    import numpy as np

    mixture, rate = read_audio(input_path)
    extras = [name for name in output_names(output_dir) if name not in STEMS]
    outputs = {}
    for name in STEMS:
        path = Path(output_dir) / f"{name}.wav"
        # 二段で分けた方式は「その他」を分け直した出力だけを持つ。そのときは分け直した音の和をその他とする。
        if name == "other" and not path.exists() and extras:
            outputs[name] = np.zeros_like(mixture)
            continue
        outputs[name] = _aligned(path, rate, mixture, "出力")
    merged = []
    for name in extras:
        outputs["other"] += _aligned(Path(output_dir) / f"{name}.wav", rate, mixture, "追加パート")
        merged.append(name)
    summed = sum(outputs.values())
    per_stem = {}
    for name, audio in outputs.items():
        values = {
            "rms_dbfs": ratio_db(np.mean(audio * audio), 1),
            "peak": float(np.max(np.abs(audio))),
        }
        if references:
            ref, _ = read_audio(Path(references) / f"{name}.wav", rate)
            if ref.shape != audio.shape:
                raise ValueError(f"正解音声の長さ・左右が一致しません: {name}")
            values["reference"] = reference_metrics(ref, audio)
        per_stem[name] = values
    return {
        "metric_version": METRIC_VERSION,
        "sample_rate": rate,
        "duration_seconds": len(mixture) / rate,
        "channels": mixture.shape[1],
        "merged_into_other": merged,
        "reconstruction_error_db": ratio_db(np.sum((summed - mixture) ** 2), np.sum(mixture * mixture)),
        "reconstruction_level_error_db": ratio_db(np.sum(summed ** 2), np.sum(mixture ** 2)),
        "has_references": bool(references),
        "stems": per_stem,
    }


# 「こもる」を見る高域の下限（Hz）
HIGH_BAND_HZ = 4000


def _decompose(references, output):
    """出力を、正解の楽器の定数倍の和と残りに分ける（最小二乗）。係数と各成分のエネルギーを返す。

    倍率は曲全体で1つ。区間ごとの混ざり方の違いは平均される。楽器の正解どうしは完全には直交しないので、
    成分のエネルギーの和は出力のエネルギーと一致しない。混入の目安として使う。
    """
    import numpy as np

    gram = references @ references.T
    coefficients = np.linalg.solve(gram + np.eye(len(gram)) * 1e-12 * np.trace(gram), references @ output)
    energies = coefficients ** 2 * np.diag(gram)
    residual = output - coefficients @ references
    return coefficients, energies, float(residual @ residual)


def evaluate_instruments(input_path, output_dir, references, instruments):
    """楽器ごとの正解で、どの出力に、どの楽器が、どれだけ入ったかを測る。

    方式の出力の名前（4パート・6パート・二段の other_* など）は問わない。楽器ごとに、その楽器を
    いちばん多く含んだ出力を「取り出した音」とし、次を残す。

    - waveform_sdr_db: 取り出した音と正解の波形SDR（音量を合わせない）。4パートの方式では「その他」と比べるので低い
    - captured_share: その楽器のうち、取り出した音に入った割合（ほかの出力へ散った分を除く）
    - leakage_share: 取り出した音のうち、ほかの楽器の割合（混ざる）
    - artifact_share: 取り出した音のうち、どの楽器の正解でも説明できない残りの割合（崩れ）
    - high_band_gain_db: 4 kHz より上だけで測った倍率と、全帯域の倍率の比。負ならその楽器の高域が削れている（こもる）
    """
    import numpy as np
    from scipy.signal import butter, sosfiltfilt

    mixture, rate = read_audio(input_path)
    names = output_names(output_dir)
    if not names:
        raise ValueError("出力の音声がありません")
    refs = []
    for name in instruments:
        ref, _ = read_audio(Path(references) / f"{name}.wav", rate)
        if ref.shape != mixture.shape:
            raise ValueError(f"正解音声の長さ・左右が一致しません: {name}")
        refs.append(ref)
    sos = butter(4, HIGH_BAND_HZ, "highpass", fs=rate, output="sos")
    full = np.stack([ref.reshape(-1) for ref in refs])
    high = np.stack([sosfiltfilt(sos, ref, axis=0).reshape(-1) for ref in refs])
    ref_energy = np.sum(full ** 2, axis=1)
    high_energy = np.sum(high ** 2, axis=1)
    outputs, energy, coefficients, high_coefficients, residuals, summed = {}, {}, {}, {}, {}, 0
    for name in names:
        audio = _aligned(Path(output_dir) / f"{name}.wav", rate, mixture, "出力")
        summed = summed + audio
        flat = audio.reshape(-1)
        outputs[name] = flat
        coefficients[name], energy[name], residuals[name] = _decompose(full, flat)
        high_coefficients[name] = _decompose(high, sosfiltfilt(sos, audio, axis=0).reshape(-1))[0]
    composition = {}
    for name, flat in outputs.items():
        total = max(float(flat @ flat), 1e-20)
        composition[name] = {"rms_dbfs": ratio_db(total / len(flat), 1),
                             "shares": {inst: float(energy[name][i] / total) for i, inst in enumerate(instruments)},
                             "residual_share": residuals[name] / total}
    per_instrument = {}
    for i, inst in enumerate(instruments):
        spread = {name: float(energy[name][i]) for name in names}
        found = sum(spread.values())
        best = max(names, key=lambda name: spread[name])
        flat = outputs[best]
        total = max(float(flat @ flat), 1e-20)
        others = sum(float(energy[best][k]) for k in range(len(instruments)) if k != i)
        gain = abs(float(coefficients[best][i]))
        high_gain = abs(float(high_coefficients[best][i]))
        high_band = None
        if high_energy[i] > 1e-4 * ref_energy[i] and gain > 1e-6:
            high_band = 20 * math.log10(max(high_gain, 1e-10) / gain)
        per_instrument[inst] = {
            "best_output": best,
            "waveform_sdr_db": ratio_db(ref_energy[i], np.sum((full[i] - flat) ** 2)),
            "captured_share": spread[best] / found if found > 0 else 0.0,
            "distribution": {name: value / found if found > 0 else 0.0 for name, value in spread.items()},
            "target_share": float(energy[best][i]) / total,
            "leakage_share": others / total,
            "artifact_share": residuals[best] / total,
            "projection_gain_db": 20 * math.log10(max(gain, 1e-10)),
            "high_band_gain_db": high_band,
        }
    return {
        "metric_version": METRIC_VERSION,
        "kind": "instruments",
        "sample_rate": rate,
        "duration_seconds": len(mixture) / rate,
        "channels": mixture.shape[1],
        "outputs": names,
        "reconstruction_error_db": ratio_db(np.sum((summed - mixture) ** 2), np.sum(mixture * mixture)),
        "has_references": True,
        "instruments": per_instrument,
        "composition": composition,
    }


def reference_names(case):
    """ケースの正解の名前。楽器ごとの正解を持つケースはその楽器、無ければ4パート。"""
    return tuple(case.get("instruments") or STEMS)


def evaluate_case(case, input_path, output_dir):
    """ケースの正解の種類に合わせて評価する。"""
    references = case.get("references")
    if case.get("instruments"):
        if not references:
            raise ValueError("楽器ごとの正解のディレクトリがありません")
        return evaluate_instruments(input_path, output_dir, references, case["instruments"])
    return evaluate(input_path, output_dir, references)


def measured_run(command, log_path, timeout):
    """モデルを一つずつ別プロセスで動かし、経過時間とプロセスの最大RSSを測る。"""
    started = time.perf_counter()
    timed_out = threading.Event()
    with open(log_path, "wb") as log:
        process = subprocess.Popen(command, stdout=log, stderr=subprocess.STDOUT, start_new_session=os.name == "posix")

        def stop():
            timed_out.set()
            try:
                if os.name == "posix":
                    os.killpg(process.pid, signal.SIGKILL)
                else:
                    process.kill()
            except ProcessLookupError:
                pass

        timer = threading.Timer(timeout, stop)
        timer.start()
        try:
            if hasattr(os, "wait4"):
                _, status, usage = os.wait4(process.pid, 0)
                process.returncode = os.waitstatus_to_exitcode(status)
                rss = usage.ru_maxrss / (1024 ** 2 if sys.platform == "darwin" else 1024)
            else:
                process.wait()
                rss = None
        finally:
            timer.cancel()
    return {
        "elapsed_seconds": time.perf_counter() - started,
        "peak_rss_mib": rss,
        "returncode": process.returncode,
        "timed_out": timed_out.is_set(),
    }


def run_manifest(manifest_path, destination, timeout=1800, resume=False):
    """宣言したコマンドへ同じWAVを渡す。shellは使わず、失敗も記録して次へ進む。"""
    from audio_utils import safe_join

    manifest_path = Path(manifest_path).resolve()
    manifest = json.loads(manifest_path.read_text())
    destination = Path(destination).resolve()
    destination.mkdir(parents=True, exist_ok=True)
    records = []
    for case in manifest["cases"]:
        input_path = Path(case["input"]).resolve()
        references = case.get("references")
        case_dir = safe_join(destination, case["id"])
        case_dir.mkdir(exist_ok=True)
        case_records = {}
        for candidate in manifest["candidates"]:
            output_dir = safe_join(case_dir, candidate["id"])
            output_dir.mkdir(exist_ok=True)
            command = [arg.replace("{input}", str(input_path)).replace("{output_dir}", str(output_dir))
                       .replace("{case_dir}", str(case_dir)) for arg in candidate["command"]]
            # 他の方式の出力を使う方式（二段・平均）は、使った出力が変わったら再実行する
            missing = [source for source in candidate.get("depends_on", [])
                       if case_records.get(source, {}).get("status") != "done"]
            depends = {source: case_records[source]["output_sha256"]
                       for source in candidate.get("depends_on", []) if source not in missing}
            fingerprint = {"input_sha256": file_hash(input_path), "command": command,
                           "metric_version": METRIC_VERSION, "candidate": candidate,
                           "runner_sha256": {arg: file_hash(arg) for arg in command if arg.endswith(".py") and Path(arg).is_file()},
                           "references": {name: file_hash(Path(references) / f"{name}.wav") for name in reference_names(case)}
                           if references else None}
            if depends:
                fingerprint["depends_on"] = depends
            record_path = output_dir / "benchmark.json"
            if resume and record_path.exists():
                cached = json.loads(record_path.read_text())
                hashes = cached.get("output_sha256", {})
                intact = bool(hashes) and all((output_dir / name).is_file() and file_hash(output_dir / name) == digest
                                              for name, digest in hashes.items())
                if cached.get("fingerprint") == fingerprint and cached.get("status") == "done" and intact:
                    records.append(cached)
                    case_records[candidate["id"]] = cached
                    continue
            record = {"case": case["id"], "candidate": candidate["id"], "fingerprint": fingerprint,
                      "device": candidate.get("device"), "output_dir": str(output_dir)}
            print(f"比較中: {case['id']} / {candidate['id']}", flush=True)
            try:
                if missing:
                    raise RuntimeError(f"先に成功している必要がある方式が失敗しています: {', '.join(missing)}")
                # 前回の6パート結果を4パートの再実行へ混ぜない。自分の出力だけを消す。
                for path in output_dir.glob("*.wav"):
                    path.unlink()
                (output_dir / "metadata.json").unlink(missing_ok=True)
                record["process"] = measured_run(command, output_dir / "process.log", timeout)
                if record["process"]["returncode"]:
                    raise RuntimeError("分離プロセスが失敗しました。process.logを確認してください")
                record["metrics"] = evaluate_case(case, input_path, output_dir)
                metadata_path = output_dir / "metadata.json"
                record["metadata"] = json.loads(metadata_path.read_text()) if metadata_path.exists() else {}
                record["output_sha256"] = {f"{name}.wav": file_hash(output_dir / f"{name}.wav") for name in output_names(output_dir)}
                record["status"] = "done"
            except Exception as error:
                record["status"] = "error"
                record["error"] = str(error)
            record_path.write_text(json.dumps(record, ensure_ascii=False, indent=2, allow_nan=False) + "\n")
            records.append(record)
            case_records[candidate["id"]] = record
            (destination / "report.json").write_text(json.dumps(records, ensure_ascii=False, indent=2, allow_nan=False) + "\n")
    (destination / "report.json").write_text(json.dumps(records, ensure_ascii=False, indent=2, allow_nan=False) + "\n")
    write_report(records, manifest, destination)
    return records


def write_report(records, manifest, destination):
    """実音源を埋め込まず、ローカルの比較音声と指標を開けるHTMLを作る。"""
    from urllib.parse import quote
    destination = Path(destination)
    summary = summarize(records)
    (destination / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2, allow_nan=False) + "\n")

    def player(path, label):
        relative = os.path.relpath(path, destination)
        return f'<p>{html.escape(label)}<br><audio controls preload="none" src="{quote(relative)}"></audio></p>'

    fragments = ['<!doctype html><meta charset="utf-8"><title>bunri 分離比較</title>',
                 '<style>body{font:16px sans-serif;max-width:1100px;margin:32px auto;padding:16px;background:#181a1d;color:#eee} '
                 'table{border-collapse:collapse}td,th{padding:8px;border:1px solid #555}audio{width:300px} '
                 'section{border-top:1px solid #555;margin-top:32px} .players{display:flex;flex-wrap:wrap;gap:20px}</style>',
                 '<h1>bunri 分離比較</h1><p>音量はそろえていません。原曲・正解・各方式を同じ再生音量で比較してください。'
                 '再構成誤差が小さくても、各楽器へ正しく分かれた証明にはなりません。'
                 '波形SDRは独自の単純誤差で、論文のBSS Evalと同一ではありません。値は大きいほど誤差が少なく、'
                 '音量差は0 dBに近いほど正解と同じ大きさです。</p>',
                 '<label>共通再生音量（全音声へ同じ倍率） <input id="volume" type="range" min="0" max="1" step="0.01" value="0.5"></label>']
    fragments.append('<table><tr><th>方式</th><th>成功/実行</th><th>合計秒</th><th>正解付き件数</th>'
                     '<th>平均波形SDR dB</th><th>平均絶対音量差 dB</th></tr>')
    for row in summary:
        score = '—' if row['mean_waveform_sdr_db'] is None else f'{row["mean_waveform_sdr_db"]:.2f}'
        level = '—' if row['mean_absolute_level_error_db'] is None else f'{row["mean_absolute_level_error_db"]:.2f}'
        fragments.append(f'<tr><td>{html.escape(row["candidate"])}</td><td>{row["completed"]}/{row["attempted"]}</td>'
                         f'<td>{row["elapsed_seconds_total"]:.2f}</td><td>{row["reference_cases"]}</td><td>{score}</td><td>{level}</td></tr>')
    fragments.append('</table><p>最大RSSはCPUプロセスの値で、GPUや別サービスを含む総メモリではありません。'
                     'ケースを一回ずつ固定順に実行した結果です。合計秒には、二段・平均の方式が使った方式の時間も含めます。</p>')
    if any(row["per_instrument"] for row in summary):
        fragments.append('<h2>楽器ごとの正解での集計（ケースの平均）</h2>' + INSTRUMENT_LEGEND +
                         '<table><tr><th>方式</th><th>楽器</th><th>件数</th><th>取り出した出力</th><th>波形SDR dB</th>'
                         '<th>取り出せた割合</th><th>混入</th><th>崩れ</th><th>高域 dB</th></tr>')
        for row in summary:
            for inst, values in row["per_instrument"].items():
                fragments.append(f'<tr><td>{html.escape(row["candidate"])}</td><td>{html.escape(inst)}</td>'
                                 f'<td>{values["cases"]}</td><td>{html.escape(", ".join(values["best_outputs"]))}</td>'
                                 + _instrument_cells(values) + '</tr>')
        fragments.append('</table>')
    for case in manifest["cases"]:
        fragments.append(f'<section><h2>{html.escape(case["id"])}</h2>')
        fragments.append(player(case["input"], "原曲"))
        if case.get("references"):
            fragments.append('<details><summary>正解の各パート</summary><div class="players">')
            for stem in reference_names(case):
                fragments.append(player(Path(case["references"]) / f"{stem}.wav", stem))
            fragments.append('</div></details>')
        for record in (r for r in records if r["case"] == case["id"]):
            fragments.append(f'<h3>{html.escape(record["candidate"])}</h3>')
            if record["status"] != "done":
                fragments.append(f'<p>失敗: {html.escape(record.get("error", ""))}</p>')
                continue
            process = record["process"]
            rss = process["peak_rss_mib"]
            fragments.append(f'<p>処理全体 {process["elapsed_seconds"]:.2f}秒 / 最大RSS {rss:.0f} MiB</p>' if rss is not None
                             else f'<p>処理全体 {process["elapsed_seconds"]:.2f}秒 / RSS未計測</p>')
            reused = (record.get("metadata") or {}).get("reused_elapsed_seconds")
            if reused:
                fragments.append(f'<p>使った方式の時間 {reused:.2f}秒を含めた合計 {process["elapsed_seconds"] + reused:.2f}秒</p>')
            fragments.append('<div class="players">')
            if record["metrics"].get("kind") == "instruments":
                for name in record["metrics"]["outputs"]:
                    fragments.append(player(Path(record["output_dir"]) / f"{name}.wav", name))
                fragments.append('</div><table><tr><th>楽器</th><th>取り出した出力</th><th>波形SDR dB</th>'
                                 '<th>取り出せた割合</th><th>混入</th><th>崩れ</th><th>高域 dB</th></tr>')
                for inst, values in record["metrics"]["instruments"].items():
                    fragments.append(f'<tr><td>{html.escape(inst)}</td><td>{html.escape(values["best_output"])}</td>'
                                     + _instrument_cells(values) + '</tr>')
                fragments.append('</table>')
                continue
            merged = record["metrics"]["merged_into_other"]
            if merged:
                import numpy as np
                import soundfile as sf
                other = Path(record["output_dir"]) / "other.wav"
                rate = read_audio(Path(record["output_dir"]) / f"{merged[0]}.wav")[1]
                combined = read_audio(other, rate)[0] if other.exists() else 0
                for name in merged:
                    addition, _ = read_audio(Path(record["output_dir"]) / f"{name}.wav", rate)
                    combined += addition
                sf.write(Path(record["output_dir"]) / "comparison-other.wav", np.asarray(combined), rate, subtype="FLOAT")
            for stem in STEMS:
                filename = "comparison-other.wav" if stem == "other" and merged else f"{stem}.wav"
                fragments.append(player(Path(record["output_dir"]) / filename,
                                        stem + ("（追加パート合算）" if stem == "other" and merged else "")))
            for stem in record["metrics"]["merged_into_other"]:
                fragments.append(player(Path(record["output_dir"]) / f"{stem}.wav", stem))
            fragments.append('</div>')
            if record["metrics"]["has_references"]:
                fragments.append('<table><tr><th>パート</th><th>波形SDR dB</th><th>SI-SDR dB</th><th>音量差 dB</th></tr>')
                for stem, values in record["metrics"]["stems"].items():
                    ref = values["reference"]
                    if ref["reference_silent"]:
                        fragments.append(f'<tr><td>{stem}</td><td colspan="3">正解は無音</td></tr>')
                    else:
                        si_sdr = "無音（未定義）" if ref["si_sdr_db"] is None else f'{ref["si_sdr_db"]:.2f}'
                        fragments.append(f'<tr><td>{stem}</td><td>{ref["waveform_sdr_db"]:.2f}</td>'
                                         f'<td>{si_sdr}</td><td>{ref["rms_level_error_db"]:+.2f}</td></tr>')
                fragments.append('</table>')
            else:
                fragments.append('<p>各パートの正解なし：混入・欠落の正確な定量評価はしていません。</p>')
        fragments.append('</section>')
    fragments.append('<script>const players=[...document.querySelectorAll("audio")];players.forEach(a=>a.volume=0.5);'
                     'document.querySelector("#volume").addEventListener("input",e=>players.forEach(a=>a.volume=Number(e.target.value)));'
                     'document.addEventListener("play",e=>{if(e.target.tagName==="AUDIO")'
                     'players.forEach(a=>{if(a!==e.target)a.pause()})},true)</script>')
    (destination / "report.html").write_text("\n".join(fragments))


def summarize(records):
    """同じケース群の集計を残す。正解の無いケースから精度の数字は作らない。"""
    import statistics

    summary = []
    for name in dict.fromkeys(record["candidate"] for record in records):
        attempted = [r for r in records if r["candidate"] == name]
        done = [r for r in attempted if r["status"] == "done"]
        instrument_cases = [r for r in done if r["metrics"].get("kind") == "instruments"]
        reference_cases = [r for r in done if r["metrics"]["has_references"] and "stems" in r["metrics"]]
        values = [v["reference"] for r in reference_cases for v in r["metrics"]["stems"].values()
                  if not v["reference"]["reference_silent"]]
        summary.append({
            "candidate": name, "attempted": len(attempted), "completed": len(done),
            "reference_cases": len(reference_cases) + len(instrument_cases),
            "elapsed_seconds_total": sum(r["process"]["elapsed_seconds"] + (r.get("metadata") or {}).get("reused_elapsed_seconds", 0)
                                         for r in done),
            "per_instrument": summarize_instruments(instrument_cases),
            "mean_waveform_sdr_db": statistics.mean(v["waveform_sdr_db"] for v in values) if values else None,
            "mean_absolute_level_error_db": statistics.mean(abs(v["rms_level_error_db"]) for v in values) if values else None,
            "per_stem_waveform_sdr_db": {
                stem: statistics.mean(r["metrics"]["stems"][stem]["reference"]["waveform_sdr_db"]
                                      for r in reference_cases if not r["metrics"]["stems"][stem]["reference"]["reference_silent"])
                for stem in STEMS if any(not r["metrics"]["stems"][stem]["reference"]["reference_silent"] for r in reference_cases)
            },
        })
    return summary


INSTRUMENT_METRICS = ("waveform_sdr_db", "captured_share", "leakage_share", "artifact_share", "high_band_gain_db")
INSTRUMENT_LEGEND = ('<p>取り出した出力は、その楽器をいちばん多く含んだ出力。波形SDRは大きいほど良い（4パートの方式は「その他」と比べるので低い）。'
                     '取り出せた割合は、その楽器のうち取り出した出力に入った割合（高いほど散らばらない）。'
                     '混入は取り出した出力のうちほかの楽器の割合、崩れはどの楽器でも説明できない残りの割合（どちらも低いほど良い）。'
                     '高域は4 kHzより上の倍率と全帯域の倍率の差（負なら高域が削れている＝こもる）。'
                     '足し合わせて作った試験曲での値で、生成AIの曲での分かれ方の証明ではありません。</p>')


def _instrument_cells(values):
    """楽器ごとの指標を表のセルにする。"""
    def percent(value):
        return "—" if value is None else f"{value * 100:.0f}%"

    high = values["high_band_gain_db"]
    return (f'<td>{values["waveform_sdr_db"]:.2f}</td><td>{percent(values["captured_share"])}</td>'
            f'<td>{percent(values["leakage_share"])}</td><td>{percent(values["artifact_share"])}</td>'
            f'<td>{"—" if high is None else f"{high:+.1f}"}</td>')


def summarize_instruments(records):
    """楽器ごとの指標を、ケースをまたいで平均する。高域は測れたケースだけで平均する。"""
    import statistics

    result = {}
    for inst in dict.fromkeys(inst for r in records for inst in r["metrics"]["instruments"]):
        rows = [r["metrics"]["instruments"][inst] for r in records if inst in r["metrics"]["instruments"]]
        values = {"cases": len(rows), "best_outputs": sorted({row["best_output"] for row in rows})}
        for key in INSTRUMENT_METRICS:
            numbers = [row[key] for row in rows if row[key] is not None]
            values[key] = statistics.mean(numbers) if numbers else None
        result[inst] = values
    return result


def refresh_report(manifest_path, destination):
    """保存済みの出力を照合して再評価する。モデルを動かしたときの指紋は書き換えない。"""
    from audio_utils import safe_join

    manifest = json.loads(Path(manifest_path).read_text())
    destination = Path(destination).resolve()
    records = []
    for case in manifest["cases"]:
        for candidate in manifest["candidates"]:
            output_dir = safe_join(safe_join(destination, case["id"]), candidate["id"])
            record_path = output_dir / "benchmark.json"
            if not record_path.exists():
                records.append({"case": case["id"], "candidate": candidate["id"], "status": "not_run", "error": "未実行"})
                continue
            record = json.loads(record_path.read_text())
            if record["status"] == "done":
                if file_hash(case["input"]) != record["fingerprint"]["input_sha256"]:
                    raise ValueError("計測後に入力音声が変わっています")
                for name, digest in record["output_sha256"].items():
                    if file_hash(safe_join(output_dir, name)) != digest:
                        raise ValueError("計測後に出力音声が変わっています")
                refs = case.get("references")
                hashes = {name: file_hash(Path(refs) / f"{name}.wav") for name in reference_names(case)} if refs else None
                if hashes != record["fingerprint"]["references"]:
                    raise ValueError("計測後に正解音声が変わっています")
                record["metrics"] = evaluate_case(case, case["input"], output_dir)
                record["evaluation_code_sha256"] = file_hash(__file__)
                record_path.write_text(json.dumps(record, ensure_ascii=False, indent=2, allow_nan=False) + "\n")
            records.append(record)
    (destination / "report.json").write_text(json.dumps(records, ensure_ascii=False, indent=2, allow_nan=False) + "\n")
    write_report(records, manifest, destination)
    return records


def _run_demucs(input_path, raw_dir, model):
    """既存と同じDemucsを固定seed・CPU・1ジョブで動かし、出力のディレクトリと実行条件を返す。"""
    import importlib.metadata
    import random
    import runpy
    import numpy as np
    import torch

    torch.set_num_threads(4)
    torch.manual_seed(0)
    random.seed(0)
    np.random.seed(0)
    runner = Path(__file__).with_name("_demucs_runner.py")
    sys.argv = [str(runner), "-n", model, "--device", "cpu", "--segment", "7", "--jobs", "1", "--shifts", "1",
                "--float32", "--clip-mode", "none", "--out", str(raw_dir), str(input_path)]
    runpy.run_path(str(runner), run_name="__main__")
    return Path(raw_dir) / model / Path(input_path).stem, {
        "model": model, "package": importlib.metadata.version("demucs"), "device": "cpu",
        "runner_sha256": file_hash(runner), "seed": 0, "threads": 4, "torch_version": torch.__version__}


def demucs_worker(input_path, output_dir, model):
    """既存と同じDemucsを固定seed・CPU・1ジョブで比較する。"""
    import shutil

    output_dir = Path(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    started = time.perf_counter()
    produced, metadata = _run_demucs(input_path, output_dir / "raw", model)
    for path in produced.glob("*.wav"):
        shutil.copy2(path, output_dir / path.name)
    metadata["separation_including_load_seconds"] = time.perf_counter() - started
    (output_dir / "metadata.json").write_text(json.dumps(metadata, ensure_ascii=False, indent=2) + "\n")


def _reused_seconds(source_dir):
    """使った方式の記録から、その方式にかかった時間（さらに使った方式の分も含む）を読む。"""
    record_path = Path(source_dir) / "benchmark.json"
    if not record_path.exists():
        return None
    record = json.loads(record_path.read_text())
    if record.get("status") != "done":
        raise ValueError(f"使う方式が成功していません: {Path(source_dir).name}")
    return record["process"]["elapsed_seconds"] + (record.get("metadata") or {}).get("reused_elapsed_seconds", 0)


def cascade_worker(input_path, output_dir, first_from, model="htdemucs_6s"):
    """一段目の4パートの「その他」だけを、もう1つのモデルで分け直す（アプリの deep_separate の再分離と同じ形）。

    一段目は別の方式の出力をそのまま使い、ここでは二段目だけを動かして時間を測る。
    ボーカル・ドラム・ベースは一段目のまま、その他を分けた音は ``other_<パート>.wav`` として出す。
    """
    import shutil

    first = Path(first_from)
    missing = [name for name in STEMS if not (first / f"{name}.wav").is_file()]
    if missing:
        raise FileNotFoundError(f"一段目の出力がありません: {', '.join(missing)}")
    output_dir = Path(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    for name in ("vocals", "drums", "bass"):
        shutil.copy2(first / f"{name}.wav", output_dir / f"{name}.wav")
    started = time.perf_counter()
    produced, metadata = _run_demucs(first / "other.wav", output_dir / "raw", model)
    for path in produced.glob("*.wav"):
        shutil.copy2(path, output_dir / f"other_{path.stem}.wav")
    metadata.update({"second_stage_seconds": time.perf_counter() - started, "first_from": first.name,
                     "first_stage_sha256": {f"{name}.wav": file_hash(first / f"{name}.wav") for name in STEMS},
                     "reused_elapsed_seconds": _reused_seconds(first) or 0})
    (output_dir / "metadata.json").write_text(json.dumps(metadata, ensure_ascii=False, indent=2) + "\n")


def ensemble_worker(input_path, output_dir, sources, weights=None):
    """複数の方式の4パートを、入力のレートで重みつき平均する。モデルは動かさない。"""
    import numpy as np
    import soundfile as sf

    sources = [Path(source) for source in sources]
    weights = list(weights or [1.0] * len(sources))
    if len(weights) != len(sources) or len(sources) < 2 or min(weights) < 0 or sum(weights) <= 0:
        raise ValueError("平均する方式は2つ以上、重みは方式と同じ数の0以上の数にしてください")
    mixture, rate = read_audio(input_path)
    output_dir = Path(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    for name in STEMS:
        total = sum(weight * _aligned(source / f"{name}.wav", rate, mixture, "平均する出力")
                    for source, weight in zip(sources, weights))
        sf.write(output_dir / f"{name}.wav", (total / sum(weights)).astype(np.float32), rate, subtype="FLOAT")
    reused = [_reused_seconds(source) for source in sources]
    metadata = {"sources": [source.name for source in sources], "weights": weights,
                "source_sha256": {source.name: {f"{name}.wav": file_hash(source / f"{name}.wav") for name in STEMS}
                                  for source in sources},
                "reused_elapsed_seconds": sum(value or 0 for value in reused)}
    (output_dir / "metadata.json").write_text(json.dumps(metadata, ensure_ascii=False, indent=2) + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="mode", required=True)
    run = commands.add_parser("run")
    run.add_argument("--manifest", required=True)
    run.add_argument("--output-dir")
    run.add_argument("--timeout", type=float, default=1800)
    run.add_argument("--resume", action="store_true")
    report = commands.add_parser("report")
    report.add_argument("--manifest", required=True)
    report.add_argument("--output-dir", required=True)
    demucs = commands.add_parser("demucs")
    demucs.add_argument("--input", required=True)
    demucs.add_argument("--output-dir", required=True)
    demucs.add_argument("--model", choices=("htdemucs_ft", "htdemucs", "htdemucs_6s"), default="htdemucs_ft")
    cascade = commands.add_parser("cascade")
    cascade.add_argument("--input", required=True)
    cascade.add_argument("--output-dir", required=True)
    cascade.add_argument("--first-from", required=True)
    cascade.add_argument("--model", choices=("htdemucs_6s",), default="htdemucs_6s")
    ensemble = commands.add_parser("ensemble")
    ensemble.add_argument("--input", required=True)
    ensemble.add_argument("--output-dir", required=True)
    ensemble.add_argument("--sources", nargs="+", required=True)
    ensemble.add_argument("--weights", nargs="+", type=float)
    args = parser.parse_args()
    if args.mode == "demucs":
        demucs_worker(args.input, args.output_dir, args.model)
    elif args.mode == "cascade":
        cascade_worker(args.input, args.output_dir, args.first_from, args.model)
    elif args.mode == "ensemble":
        ensemble_worker(args.input, args.output_dir, args.sources, args.weights)
    elif args.mode == "report":
        refresh_report(args.manifest, args.output_dir)
    else:
        from audio_utils import results_dir
        records = run_manifest(args.manifest, args.output_dir or results_dir("separation-bench"), args.timeout, args.resume)
        if any(record["status"] == "error" for record in records):
            raise SystemExit(1)


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""
GitHub Actions Runner Bandwidth & Download Speed Benchmark
Evaluates and benchmarks GitHub-hosted free runner runtimes:
- Hardware, OS, Datacenter Region (IP/Geo/ISP)
- Disk I/O Write Speed (sequential)
- Aria2c 16-connection multi-stream download speed (1 GiB Cloudflare CDN)
- Hugging Face CLI ('hf buckets cp') download speed on real bucket file (2.43 GB)
"""

import os
import sys
import time
import json
import shutil
import platform
import subprocess
import urllib.request
import sysconfig
from pathlib import Path

# Force UTF-8 stdout/stderr on all platforms (including Windows cp1252)
if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
if hasattr(sys.stderr, "reconfigure"):
    try:
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

def get_system_info():
    info = {
        "os": platform.system(),
        "os_release": platform.release(),
        "os_version": platform.version(),
        "architecture": platform.machine(),
        "cpu_count": os.cpu_count() or 1,
        "python_version": platform.python_version(),
    }

    # Datacenter / ISP Lookup via ipinfo.io
    try:
        req = urllib.request.Request("https://ipinfo.io/json", headers={"User-Agent": "curl/7.88.0"})
        with urllib.request.urlopen(req, timeout=8) as resp:
            data = json.loads(resp.read().decode())
            info["ip"] = data.get("ip", "unknown")
            info["org"] = data.get("org", "unknown")
            info["city"] = data.get("city", "unknown")
            info["region"] = data.get("region", "unknown")
            info["country"] = data.get("country", "unknown")
    except Exception as e:
        info["geo_error"] = str(e)

    # Disk Space
    try:
        total, used, free = shutil.disk_usage(".")
        info["disk_total_gb"] = round(total / (1024**3), 2)
        info["disk_free_gb"] = round(free / (1024**3), 2)
    except Exception:
        pass

    return info

def benchmark_disk_write(test_dir: Path, size_bytes: int = 512 * 1024 * 1024):
    target_file = test_dir / "disk_bench.tmp"
    chunk = b"X" * (16 * 1024 * 1024)  # 16 MB
    chunks_to_write = size_bytes // len(chunk)
    print(f"\n[BENCHMARK] Testing Sequential Disk Write Speed ({size_bytes / (1024**2):.0f} MB)...", flush=True)
    start = time.perf_counter()
    try:
        with open(target_file, "wb") as f:
            for _ in range(chunks_to_write):
                f.write(chunk)
            f.flush()
            try:
                os.fsync(f.fileno())
            except Exception:
                pass
        elapsed = max(time.perf_counter() - start, 0.001)
        mb_per_sec = (size_bytes / (1024 * 1024)) / elapsed
        print(f"  ✓ Written in {elapsed:.2f}s ({mb_per_sec:.2f} MB/s)", flush=True)
        return {
            "size_mb": round(size_bytes / (1024*1024), 2),
            "elapsed_sec": round(elapsed, 2),
            "speed_mb_s": round(mb_per_sec, 2),
        }
    except Exception as e:
        print(f"  [WARN] Disk test error: {e}", flush=True)
        return {"error": str(e)}
    finally:
        if target_file.exists():
            try:
                target_file.unlink()
            except Exception:
                pass

def find_binary(name: str):
    p = shutil.which(name)
    if p:
        return p
    if platform.system() == "Windows":
        p = shutil.which(f"{name}.exe")
        if p:
            return p
        choco_paths = [
            Path(r"C:\ProgramData\chocolatey\bin") / f"{name}.exe",
            Path(r"C:\Program Files\aria2") / f"{name}.exe",
            Path(r"C:\aria2") / f"{name}.exe",
        ]
        for cp in choco_paths:
            if cp.exists():
                return str(cp)

    # Search Python scripts directory
    try:
        scripts_dir = Path(sysconfig.get_path("scripts"))
        candidates = [scripts_dir / name, scripts_dir / f"{name}.exe"]
        for c in candidates:
            if c.exists():
                return str(c)
    except Exception:
        pass

    # Search common Unix paths
    for cand in [Path.home() / ".local/bin" / name, Path("/opt/homebrew/bin") / name, Path("/usr/local/bin") / name]:
        if cand.exists():
            return str(cand)

    return None

def benchmark_aria2c(test_dir: Path, url: str, target_name: str = "aria_speedtest.bin"):
    aria2_bin = find_binary("aria2c")
    if not aria2_bin:
        print("[ERROR] aria2c binary not found in PATH", flush=True)
        return {"error": "aria2c not found"}

    target_file = test_dir / target_name
    ctrl_file = test_dir / f"{target_name}.aria2"
    if target_file.exists():
        target_file.unlink(missing_ok=True)
    if ctrl_file.exists():
        ctrl_file.unlink(missing_ok=True)

    cmd = [
        aria2_bin,
        "-x", "16",
        "-s", "16",
        "-j", "16",
        "-k", "5M",
        "--min-split-size=5M",
        "--max-connection-per-server=16",
        "--file-allocation=none",
        "--summary-interval=1",
        "--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "--header=Referer: https://speed.cloudflare.com/",
        "--header=Accept: */*",
        "--dir", str(test_dir),
        "--out", target_name,
        url
    ]

    print(f"\n[BENCHMARK] Testing Aria2c (16 parallel connections)...", flush=True)
    print(f"  Binary: {aria2_bin}", flush=True)
    print(f"  Target: {url}", flush=True)
    start = time.perf_counter()
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True)
        elapsed = max(time.perf_counter() - start, 0.001)
        if proc.returncode != 0:
            print(f"[ERROR] aria2c failed (code {proc.returncode}):\n{proc.stderr}\n{proc.stdout}", flush=True)
            return {"error": f"aria2c code {proc.returncode}", "stderr": proc.stderr[:300]}

        if not target_file.exists():
            return {"error": "output file missing"}

        size = target_file.stat().st_size
        mb_per_sec = (size / (1024 * 1024)) / elapsed
        gbps = (size * 8 / 1_000_000_000) / elapsed

        print(f"  ✓ Downloaded {size / (1024*1024):.1f} MB in {elapsed:.2f}s", flush=True)
        print(f"  ⚡ Average Speed: {mb_per_sec:.2f} MB/s ({gbps:.2f} Gbps)", flush=True)
        return {
            "size_bytes": size,
            "size_mb": round(size / (1024*1024), 2),
            "elapsed_sec": round(elapsed, 2),
            "speed_mb_s": round(mb_per_sec, 2),
            "speed_gbps": round(gbps, 3)
        }
    except Exception as e:
        print(f"[ERROR] aria2c execution exception: {e}", flush=True)
        return {"error": str(e)}
    finally:
        if target_file.exists():
            try:
                target_file.unlink()
            except Exception:
                pass
        if ctrl_file.exists():
            try:
                ctrl_file.unlink()
            except Exception:
                pass

def benchmark_hf_cli(test_dir: Path, bucket: str, remote_file: str, token: str):
    hf_bin = find_binary("hf")
    if not hf_bin:
        print("[ERROR] hf binary not found in PATH", flush=True)
        return {"error": "hf CLI not found"}

    target_file = test_dir / "hf_bench_video.mkv"
    if target_file.exists():
        target_file.unlink(missing_ok=True)

    src_uri = f"hf://buckets/{bucket}/{remote_file}"
    cmd = [hf_bin, "buckets", "cp", src_uri, str(target_file)]
    env = os.environ.copy()
    if token:
        env["HF_TOKEN"] = token

    print(f"\n[BENCHMARK] Testing Hugging Face CLI ('hf buckets cp')...", flush=True)
    print(f"  Binary: {hf_bin}", flush=True)
    print(f"  Source: {src_uri}", flush=True)
    start = time.perf_counter()
    try:
        proc = subprocess.run(cmd, env=env, capture_output=True, text=True)
        elapsed = max(time.perf_counter() - start, 0.001)
        if proc.returncode != 0:
            print(f"[ERROR] hf buckets cp failed (code {proc.returncode}):\n{proc.stderr}\n{proc.stdout}", flush=True)
            return {"error": f"hf code {proc.returncode}", "stderr": proc.stderr[:300]}

        if not target_file.exists():
            return {"error": "output file missing"}

        size = target_file.stat().st_size
        mb_per_sec = (size / (1024 * 1024)) / elapsed
        gbps = (size * 8 / 1_000_000_000) / elapsed

        print(f"  ✓ Downloaded {size / (1024*1024):.1f} MB in {elapsed:.2f}s", flush=True)
        print(f"  ⚡ Average Speed: {mb_per_sec:.2f} MB/s ({gbps:.2f} Gbps)", flush=True)
        return {
            "size_bytes": size,
            "size_mb": round(size / (1024*1024), 2),
            "elapsed_sec": round(elapsed, 2),
            "speed_mb_s": round(mb_per_sec, 2),
            "speed_gbps": round(gbps, 3)
        }
    except Exception as e:
        print(f"[ERROR] hf CLI execution exception: {e}", flush=True)
        return {"error": str(e)}
    finally:
        if target_file.exists():
            try:
                target_file.unlink()
            except Exception:
                pass

def main():
    runner_os = os.environ.get("RUNNER_OS_NAME", platform.system())
    bucket = os.environ.get("HF_BUCKET", "sacreblue/tenbit-bkp")
    remote_file = os.environ.get("HF_TEST_FILE", "Drishyam.2.Hindi.2022.1080p.AMZN.WEB-DL.DDP5.1.H.265-XDMovies.mkv")
    hf_token = os.environ.get("HF_TOKEN", "")
    cf_url = os.environ.get("ARIA_TEST_URL", "https://speed.cloudflare.com/__down?bytes=1073741824")

    work_dir = Path("./benchmark_tmp")
    work_dir.mkdir(parents=True, exist_ok=True)

    print("=" * 60)
    print(f" GitHub Actions Bandwidth Benchmark: {runner_os}")
    print("=" * 60)

    # 1. System & Geo info
    sys_info = get_system_info()
    print(f"OS: {sys_info.get('os')} ({sys_info.get('os_release')}) | Arch: {sys_info.get('architecture')}")
    print(f"CPUs: {sys_info.get('cpu_count')} | Disk Free: {sys_info.get('disk_free_gb')} GB")
    print(f"Datacenter: {sys_info.get('org', 'unknown')} | Location: {sys_info.get('city')}, {sys_info.get('region')}, {sys_info.get('country')}")

    # 2. Disk Write
    disk_result = benchmark_disk_write(work_dir)

    # 3. Aria2c Multi-connection Download
    aria_result = benchmark_aria2c(work_dir, cf_url)

    # 4. Hugging Face CLI Download
    hf_result = benchmark_hf_cli(work_dir, bucket, remote_file, hf_token)

    results = {
        "runner_label": runner_os,
        "system": sys_info,
        "disk": disk_result,
        "aria2c": aria_result,
        "hf_cli": hf_result,
        "timestamp": time.time(),
    }

    # Save to JSON
    out_file = Path("benchmark_result.json")
    with open(out_file, "w") as f:
        json.dump(results, f, indent=2)

    print("\n" + "=" * 60)
    print(f" RESULTS SUMMARY: {runner_os}")
    print("=" * 60)
    if "speed_mb_s" in disk_result:
        print(f"💾 Disk Write Speed:    {disk_result['speed_mb_s']:>8.2f} MB/s")
    if "speed_mb_s" in aria_result:
        print(f"🌐 Aria2c (16-conn CDN): {aria_result['speed_mb_s']:>8.2f} MB/s  ({aria_result.get('speed_gbps', 0):.2f} Gbps)")
    else:
        print(f"🌐 Aria2c: Error - {aria_result.get('error')}")

    if "speed_mb_s" in hf_result:
        print(f"🤗 HF CLI (Bucket):     {hf_result['speed_mb_s']:>8.2f} MB/s  ({hf_result.get('speed_gbps', 0):.2f} Gbps)")
    else:
        print(f"🤗 HF CLI: Error - {hf_result.get('error')}")
    print("=" * 60)

    # Clean up work dir
    try:
        shutil.rmtree(work_dir, ignore_errors=True)
    except Exception:
        pass

if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""
Aggregates benchmark results from all GitHub Actions runner runtimes
and generates a comparison leaderboard markdown table for GITHUB_STEP_SUMMARY.
"""

import os
import sys
import json
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

def format_val(val, unit="MB/s"):
    if val is None or not isinstance(val, (int, float)):
        return "N/A"
    return f"{val:.1f} {unit}"

def main():
    results_dir = Path(sys.argv[1] if len(sys.argv) > 1 else "./artifacts")
    all_results = []

    for p in results_dir.glob("**/benchmark_result.json"):
        try:
            with open(p) as f:
                data = json.load(f)
                all_results.append(data)
        except Exception as e:
            print(f"Error reading {p}: {e}")

    if not all_results:
        print("No benchmark results found!")
        return

    # Sort by Hugging Face download speed descending, then aria2c speed
    all_results.sort(
        key=lambda r: (
            r.get("hf_cli", {}).get("speed_mb_s") or 0,
            r.get("aria2c", {}).get("speed_mb_s") or 0
        ),
        reverse=True
    )

    lines = []
    lines.append("# 🚀 GitHub Actions Runner Bandwidth & Speed Leaderboard\n")
    lines.append("Benchmark evaluating free GitHub Actions runner runtimes on raw network bandwidth (Aria2c 16-conn) and Hugging Face Cloud Storage Bucket transfer (`hf buckets cp`).\n")
    
    lines.append("| Rank | Runner OS / Target | Arch | Datacenter / Region | Disk Write | Aria2c (16-conn) | HF CLI (Bucket 2.4GB) | Bandwidth (Gbps) |")
    lines.append("| :--- | :--- | :--- | :--- | :---: | :---: | :---: | :---: |")

    medals = ["🥇", "🥈", "🥉", "4️⃣", "5️⃣", "6️⃣"]

    for idx, r in enumerate(all_results):
        medal = medals[idx] if idx < len(medals) else f"{idx+1}"
        runner = r.get("runner_label", "Unknown")
        sys_info = r.get("system", {})
        arch = sys_info.get("architecture", "")
        org = sys_info.get("org", "").split(" ", 1)[-1] if " " in sys_info.get("org", "") else sys_info.get("org", "")
        city = sys_info.get("city", "")
        region = sys_info.get("region", "")
        location = f"{city}, {region}" if city and region else org

        disk = r.get("disk", {})
        disk_s = f"{disk.get('speed_mb_s', 0):.0f} MB/s" if "speed_mb_s" in disk else "N/A"

        aria = r.get("aria2c", {})
        aria_mb = aria.get("speed_mb_s", 0)
        aria_gbps = aria.get("speed_gbps", 0)
        aria_str = f"**{aria_mb:.1f} MB/s**" if aria_mb else "❌ Failed"

        hf = r.get("hf_cli", {})
        hf_mb = hf.get("speed_mb_s", 0)
        hf_gbps = hf.get("speed_gbps", 0)
        hf_str = f"**{hf_mb:.1f} MB/s**" if hf_mb else "❌ Failed"

        max_gbps = max(aria_gbps, hf_gbps)
        gbps_str = f"{max_gbps:.2f} Gbps" if max_gbps > 0 else "N/A"

        lines.append(f"| {medal} | **`{runner}`** | `{arch}` | {location} | {disk_s} | {aria_str} | {hf_str} | **{gbps_str}** |")

    lines.append("\n## Detailed Runner Profiles\n")
    for r in all_results:
        runner = r.get("runner_label", "Unknown")
        sys_info = r.get("system", {})
        aria = r.get("aria2c", {})
        hf = r.get("hf_cli", {})
        disk = r.get("disk", {})

        lines.append(f"### `{runner}` ({sys_info.get('architecture', '')})")
        lines.append(f"- **OS Details**: {sys_info.get('os')} {sys_info.get('os_release')} ({sys_info.get('os_version', '')})")
        lines.append(f"- **Hardware**: {sys_info.get('cpu_count', '')} vCPUs, {sys_info.get('disk_free_gb', '')} GB SSD free")
        lines.append(f"- **Datacenter / ISP**: {sys_info.get('org', '')} ({sys_info.get('city', '')}, {sys_info.get('region', '')}, {sys_info.get('country', '')})")
        lines.append(f"- **Sequential Disk Write**: {disk.get('speed_mb_s', 0):.1f} MB/s in {disk.get('elapsed_sec', 0):.2f}s")
        lines.append(f"- **Aria2c 16-Connection Throughput**: {aria.get('speed_mb_s', 0):.1f} MB/s ({aria.get('speed_gbps', 0):.2f} Gbps) - {aria.get('size_mb', 0):.0f} MB in {aria.get('elapsed_sec', 0):.2f}s")
        lines.append(f"- **HF CLI (Bucket Transfer)**: {hf.get('speed_mb_s', 0):.1f} MB/s ({hf.get('speed_gbps', 0):.2f} Gbps) - {hf.get('size_mb', 0):.0f} MB in {hf.get('elapsed_sec', 0):.2f}s")
        lines.append("")

    summary_md = "\n".join(lines)
    print(summary_md)

    # Write to GitHub step summary if env set
    step_summary_path = os.environ.get("GITHUB_STEP_SUMMARY")
    if step_summary_path:
        with open(step_summary_path, "a") as f:
            f.write(summary_md + "\n")

    # Also save to leaderboard.md
    with open("benchmark_leaderboard.md", "w") as f:
        f.write(summary_md + "\n")

if __name__ == "__main__":
    main()

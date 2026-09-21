# Tenbit Agent Guidelines

## 1. Automatic GitHub Updates
- **Always update the GitHub repository (`origin/main`) every time changes are made.**
- Before ending a turn or after finishing a feature/fix, stage relevant files, commit with a concise, meaningful message, and push to `origin/main`.
- Never commit credentials, session tokens, or temporary scratch files (ensure `.gitignore` rules are respected).

## 2. Compilation & VPS Deployment
- **NEVER** build cargo/rust on the VPS directly (the VPS has limited RAM and CPU and will OOM/hang).
- **Automated CI/CD (Recommended)**:
  - Pushing to `origin/main` automatically triggers `.github/workflows/deploy.yml` on a GitHub Actions runner.
  - It cross-compiles the MUSL binary with cargo caching, transfers it to the VPS via SSH, and restarts `tenbit.service`.
- **Manual Fallback (from macOS)**:
  ```bash
  cargo zigbuild --target x86_64-unknown-linux-musl --release
  scp -i ~/.ssh/tenbit-vps apps/tenbit-cli/target/x86_64-unknown-linux-musl/release/tenbit ubuntu@140.245.223.105:/tmp/tenbit-new
  ssh -i ~/.ssh/tenbit-vps ubuntu@140.245.223.105 "sudo mv /tmp/tenbit-new /opt/tenbit/tenbit && sudo chmod +x /opt/tenbit/tenbit && sudo systemctl restart tenbit.service"
  ```

## 3. Video Upload Limits & Providers
- **File Size Limit**: Files queued for Byse or Vidara encodes must not exceed **15 GB**.
- **Providers**:
  - **Vidara** (`vidara.to`): Supports multi-audio tracks and subtitles.
  - **Byse** (`byse.sx`): Clean playback, faster, no native subtitles/multi-audio tracks.

## 4. Automated Media Ingest (aria2c + Stream-Unzip)
- Use `.github/workflows/remote-ingest.yml` (`workflow_dispatch`) to download direct links via `aria2c` and upload to Hugging Face bucket.
- For large TV show archives (~60 GB `.zip`), the workflow extracts episode-by-episode over HTTP Range requests, keeping peak disk usage under ~5 GB.
- Automatically triggers `tenbit sync` on the VPS after upload so new titles appear in the library immediately.


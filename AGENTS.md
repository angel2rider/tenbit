# Tenbit Agent Guidelines

## 1. Automatic GitHub Updates
- **Always update the GitHub repository (`origin/main`) every time changes are made.**
- Before ending a turn or after finishing a feature/fix, stage relevant files, commit with a concise, meaningful message, and push to `origin/main`.
- Never commit credentials, session tokens, or temporary scratch files (ensure `.gitignore` rules are respected).

## 2. Compilation & VPS Deployment
- **NEVER** build cargo/rust on the VPS directly (the VPS has limited RAM and CPU and will OOM/hang).
- **Always cross-compile locally** from macOS using:
  ```bash
  cargo zigbuild --target x86_64-unknown-linux-musl --release
  ```
- Deploy to VPS:
  ```bash
  scp -i ~/.ssh/tenbit-vps target/x86_64-unknown-linux-musl/release/tenbit ubuntu@140.245.223.105:/tmp/tenbit-new
  ssh -i ~/.ssh/tenbit-vps ubuntu@140.245.223.105 "sudo mv /tmp/tenbit-new /opt/tenbit/tenbit && sudo chmod +x /opt/tenbit/tenbit && sudo systemctl restart tenbit.service"
  ```

## 3. Video Upload Limits & Providers
- **File Size Limit**: Files queued for Byse or Vidara encodes must not exceed **15 GB**.
- **Providers**:
  - **Vidara** (`vidara.to`): Supports multi-audio tracks and subtitles.
  - **Byse** (`byse.sx`): Clean playback, faster, no native subtitles/multi-audio tracks.

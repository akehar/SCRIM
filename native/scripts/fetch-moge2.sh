#!/usr/bin/env bash
# Download and unpack MoGe-2 ViT-B Normal (504) for a local Xcode bundle.
# The 184 MB weights stay out of git. Copy the resulting .mlpackage into the
# iOS app target if you want HD normals without the first-run download.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="${1:-$ROOT/moge2_models}"
ZIP="$DEST/MoGe2_ViTB_Normal_504.mlpackage.zip"
URLS=(
  "https://huggingface.co/mlboydaisuke/MoGe-2-ViT-B-CoreML/resolve/main/MoGe2_ViTB_Normal_504.mlpackage.zip"
  "https://huggingface.co/mlboydaisuke/coreml-zoo/resolve/main/moge2/MoGe2_ViTB_Normal_504.mlpackage.zip"
)

mkdir -p "$DEST"
ok=0
for url in "${URLS[@]}"; do
  echo "Trying $url"
  if curl -L --fail --retry 3 -o "$ZIP" "$url"; then
    ok=1
    break
  fi
done
if [[ "$ok" -ne 1 ]]; then
  echo "Could not download MoGe2_ViTB_Normal_504.mlpackage.zip" >&2
  exit 1
fi

rm -rf "$DEST/MoGe2_ViTB_Normal_504.mlpackage"
unzip -o "$ZIP" -d "$DEST"
echo "Unpacked into $DEST"
echo "Add MoGe2_ViTB_Normal_504.mlpackage to the Xcode app target to bundle it."
echo "Otherwise the iPhone app downloads it on first Lock Frame & Relight and caches it in Library/Application Support/ScrimModels/."

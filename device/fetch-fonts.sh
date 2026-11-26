#!/bin/bash
# Makes the Chinese font that `rmscreen-device install` copies to the tablet:
#   ~/.cache/rmscreen/fonts/NotoSansCJKsc-RegularMediumBold.ttc
# Downloads Noto Sans CJK SC Regular, Medium and Bold (official OTFs, tag Sans2.004), checks their
# sha256, and packs the three into one TTC with fontTools, without changing any table. Needs uv
# (https://docs.astral.sh/uv/), which fetches Python 3.12 and fontTools by itself. About 50 MB of
# downloads.
# Running it again reuses the downloaded files and rebuilds the TTC.
set -euo pipefail
dir="$HOME/.cache/rmscreen/fonts"
base=https://raw.githubusercontent.com/notofonts/noto-cjk/Sans2.004/Sans/OTF/SimplifiedChinese
command -v uv >/dev/null || { echo "fetch-fonts: uv is needed to run fontTools: https://docs.astral.sh/uv/getting-started/installation/" >&2; exit 1; }
mkdir -p "$dir"
for entry in Regular:2c76254f6fc379fddfce0a7e84fb5385bb135d3e399294f6eeb6680d0365b74b \
             Medium:ca094f6b0001fb048ca39ddd797a0cdb0179e1e55c6561e111c49c3e6a61d7b7 \
             Bold:b5f0d1a190a7f9b43c310a8850630af12553df32c4c050543f9059732d9b4c0a; do
  file="$dir/NotoSansCJKsc-${entry%%:*}.otf"
  if [ ! -f "$file" ]; then
    echo "downloading $(basename "$file")"
    curl -fL --progress-bar -o "$file.part" "$base/$(basename "$file")"
    mv "$file.part" "$file"
  fi
  actual=$(shasum -a 256 "$file" | cut -d' ' -f1)
  [ "$actual" = "${entry#*:}" ] || { echo "fetch-fonts: $file has sha256 $actual, expected ${entry#*:}; delete it and run again" >&2; exit 1; }
done
out="$dir/NotoSansCJKsc-RegularMediumBold.ttc"
# -I: run Python isolated, so nothing from the current directory is imported.
uv run --quiet --no-project --python 3.12 --with fonttools==4.65.0 python -I - "$out.part" "$dir"/NotoSansCJKsc-{Regular,Medium,Bold}.otf <<'PY'
import sys
from fontTools.ttLib import TTCollection, TTFont

collection = TTCollection()
collection.fonts = [TTFont(path, lazy=True, recalcTimestamp=False) for path in sys.argv[2:]]
collection.save(sys.argv[1], shareTables=True)
PY
mv "$out.part" "$out"
ls -l "$out"

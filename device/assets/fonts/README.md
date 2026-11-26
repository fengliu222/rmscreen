# Fonts in this directory

These four fonts are not ours. Each one says in its own `name` table that it is licensed under the SIL Open Font License, Version 1.1. The full license text is in `OFL.txt`, copied unchanged from the `LICENSE` file of the `notofonts/noto-fonts` repository at commit `ffebf8c1ee449e544955a7e813c54f9b73848eac`.

| File | Version | Copyright (from the font) | Where it came from |
| --- | --- | --- | --- |
| `NotoSans-Regular.ttf` | 1.06 | Copyright 2012 Google Inc. All Rights Reserved. | System font of an older reMarkable firmware |
| `NotoSans-Bold.ttf` | 1.06 | Copyright 2012 Google Inc. All Rights Reserved. | System font of an older reMarkable firmware |
| `NotoMono-Regular.ttf` | 1.00 | Copyright 2007 Google Inc. All Rights Reserved. | System font of an older reMarkable firmware |
| `NotoSans-Medium.ttf` | 2.008 | Copyright 2015-2021 Google LLC. All Rights Reserved. | `hinted/ttf/NotoSans/NotoSans-Medium.ttf` in `notofonts/noto-fonts`, commit `ffebf8c1ee449e544955a7e813c54f9b73848eac` |

The fonts' `name` tables also say: "Noto is a trademark of Google Inc." (Google LLC in the Medium font).

`device/bin/rmscreen-device install` copies everything in this directory, including this file and `OFL.txt`, to the tablet.

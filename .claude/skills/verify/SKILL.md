---
name: verify
description: Run all MCAT Ascend checks before committing.
---
1. `npm test`
2. `npm run e2e` and inspect screenshots/ for layout breaks in light, dark, and mobile.
3. `npm run e2e:ext` (extension suite; it silently rotted once because nobody ran it).
3. Update PROGRESS.md with results.

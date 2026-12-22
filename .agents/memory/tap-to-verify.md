---
name: Tap to Verify (movement proofs)
description: Green-circle signed telemetry on web, its honest limits, privacy rule and test tricks
---
Signed checks prove a browser key signed consistent GPS/motion data, never that a location is real. VERIFIED requires a motion sensor reading, so desktops always read "not verified".
**Why:** project honest-claims rule; a custom client can feed invented sensor values.
**How to apply:** never word it as proof of location or anti-spoof guarantee. Strangers only get grid-cell positions (within 500 m) and hashes; exact points only to the owner and same-ride participants.

In T Ride / T Driver the screen is a WebView of /tap-verify-app on the published server, so it needs Publish; Android auto-starts, iPhone needs a tap for motion. Newer Chromium also has DeviceMotionEvent.requestPermission, so do not use it to detect iPhone.

Testing: headless Chromium (/repl/tools/bin/chromium + puppeteer-core) needs accelerometer permission granted and synthetic devicemotion events; worker offline emulation is unsupported, so abort /api/verify-pulse by request interception. Shorten the jitter in the built worker file, then rebuild. A killed script skips cleanup: delete the test user's rows.

Background checks: only the installed Android apps can run them; a browser cannot. expo-sensors unregisters its listeners when the app leaves the screen (and ships prebuilt, so patching does nothing), hence the local motion module.
**Why:** owner asked for background running with emailed results.
**How to apply:** in background code never rely on JS timers or fetch without a native time limit; location wake-ups are the clock. Never claim web background support.

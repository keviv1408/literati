# Prevent the language flash on refresh

1. Reproduce both paths in Chrome. Delay the page scripts for a guest with Spanish selected. Delay the profile lookup for an English account on a device set to Spanish.
2. Keep the static English page visible to new guests. For a saved translation or a signed-in session, show the Literati diamond until the page has rendered in the selected language. Use the account default when available and the device preference otherwise.
3. Check the visible join label on every animation frame across refresh. Cover delayed scripts, conflicting preferences, a missing or unavailable profile language, and English with JavaScript disabled.

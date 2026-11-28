---
name: ux
description: Use when building or changing a user interface in a repo that uses the strand plugin - buttons and labels, icons, forms and validation, password fields, and navigation between screens.
---

# UX practices

These hold for every screen, web or native. A bead that changes a screen checks them with its own browser check (see "Browser checks" in the strand-work skill's `verify.md`).

- **Labels are sentence case**, never all capitals or title case: `Sign in`, `Create account`, `Save changes`.
- **One icon set**, from a library the app already uses. Never stand in a typed character (`×`, `→`, `✓`) or an emoji for an icon.
- **Forms validate per field, with the app's own rules.** Each field shows its own message next to it, in plain words that say what to fix. A few short validation functions are enough; a form library is not needed for that.
- **A password field can be unmasked** with a control beside it, and the control's label says what it does (`Show password` / `Hide password`).
- **One in-app way back per screen.** Do not duplicate the platform's own back control (the browser or phone back button) with a second one that does the same thing. Where the app adds its own, there is exactly one, in the same place on every screen.

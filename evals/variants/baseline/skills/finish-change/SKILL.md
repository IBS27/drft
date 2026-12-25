---
name: finish-change
description: Review implementation and verify the changed behavior end to end before handoff. Use computer use for app and UI changes, including small interaction fixes. Skip review-only requests and edits with no executable behavior.
---

# Finish a change

- Compare the delivered behavior with the request and accepted decisions.
- Check the diff for duplicate logic, unused additions, pass-through wrappers, speculative options and tests that only restate the implementation. Do not optimize for line count.
- Before removing anything, inspect callers and documented requirements. Preserve external contracts, future behavior explicitly required by the user and meaningful regression tests.
- Validate suspected bugs with a concrete trigger and consequence. Do not promote a preference or unproven concern to a confirmed finding.
- Make clearly safe cleanup within the authorized scope. Name any behavior loss before proposing it.
- Run the project's relevant checks; repeat after fixes or when failures justify it.
- For app or UI changes, use computer use to test the affected user flow end to end in the correct checkout. Perform the actual interaction and confirm its visible result, including persistence or reload when relevant. A screenshot, page load or passing typecheck alone is not end-to-end verification. For non-UI changes, exercise the corresponding command or API instead.
- Use an available browser or desktop integration on the host; use remote-preview for Fedora links. Reuse the existing signed-in session when possible. Follow the machine's server and build rules.
- If sign-in, approval, unavailable tools or another issue blocks testing, flag it promptly. State what you tested, what remains unverified, and the exact action needed from the user, with the relevant URL. Do not mark the change verified or repeatedly retry a blocked sign-in.
- Fix issues found within the requested scope and rerun the affected flow. After the user unblocks access, resume from that point. Finish with a concise result, verification performed and any remaining blockers.

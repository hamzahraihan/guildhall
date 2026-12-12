---
name: debug
description: Reproduce a bug before fixing it, isolate the cause, fix minimally, then re-verify.
---

# Debug

Reproduce first; fix second. A guessed fix for an unseen failure teaches you nothing.

1. Capture the failure exactly: the command or input, the output or error, and the expected behaviour.
2. Shrink it to the smallest reproduction that still fails: one test, one script, one input at a time. Change one variable per attempt.
3. Form one hypothesis from the evidence, then test it with the smallest probe that can prove it wrong. Read the code on the failing path before changing it.
4. Fix the cause with the smallest diff that addresses it. Keep the reproduction as a regression test when the area has a harness.
5. Re-run the reproduction (now passing) and the surrounding tests. If you could not reproduce it, say that plainly, report what you ruled out, and do not ship a speculative fix.

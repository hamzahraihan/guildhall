---
name: tdd
description: Build features test-first in vertical slices, failing test first then minimal code to green.
---

# TDD

Work in vertical slices: one behaviour at a time, test first.

1. Pick the smallest behaviour that proves progress, stated at the public seam a caller uses.
2. Write one failing test for it. Run it and confirm it fails for the missing behaviour, not for a typo or a broken harness.
3. Write the smallest change that makes it pass. No speculative features, no handling for cases the test does not cover yet.
4. Run the test green, then refactor while it stays green.
5. Repeat with the next slice. Do not write all the tests up front: each slice chooses what the next one needs.

Keep the diff surgical and the type strict. If there is no test harness for the area, say so and name the narrowest check you ran instead; do not claim a red-green cycle that never happened.

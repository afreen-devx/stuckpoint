# Diagnosis evaluation

Run on 2026-12-04 with `google/gemini-3.5-flash-lite` (fallback `gemini-3.8-flash`), 41 of 41 labelled reasons scored, in 29 s.

The reasons in `eval/diagnosis-set.jsonl` were written by the team to cover each misconception in English,
Telugu and Hindi (script and English letters), plus correct reasoning, vague reasons and arithmetic slips.
They are not from real students. A code counts only at confidence 0.6 or more, the same rule as the app.

| Measure | Result |
| --- | --- |
| All reasons, exact code | 38 of 41 (93%) |
| Misconception found (the right one of 10) | 30 of 30 (100%) |
| Correct or vague reasoning left alone ("none") | 8 of 9 (89%) |
| False alarms (a misconception where there is none) | 1 of 9 |
| Arithmetic slips read as slips (C0) | 0 of 2 (0%) |

By language:

| Language | Exact code |
| --- | --- |
| en | 14 of 17 (82%) |
| te-mix | 10 of 10 (100%) |
| hi | 3 of 3 (100%) |
| hinglish | 9 of 9 (100%) |
| te | 2 of 2 (100%) |

Misses:

| Item | Language | Expected | Got | Confidence | Reason |
| --- | --- | --- | --- | --- | --- |
| E39 | en | none | M10 | 0.8 | I pictured the motion |
| E40 | en | C0 | none | 1 | it goes back 20 m and I divided by 5 s |
| E41 | en | C0 | M7 | 0.95 | I added the two speeds to get the total |

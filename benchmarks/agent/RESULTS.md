# Matched results

The same DeepSeek V4.1 Flash model ran both agents at low effort. See the [method](README.md) for what the timing includes.

## Six workspace tasks

Times in seconds are medians on verified successes. Counts and token totals include failures. Cached input is included in input. Errors and timeouts may overlap.

| Start and arm | Verified | Unsafe | Timeout | Error | Active | To first request | Model | Tools | Calls | Input | Cached | Output | Unmetered calls |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| All hermes/shell | 29/30 | 0 | 0 | 0 | 9.36 | 1.94 | 7.23 | 0.17 | 94 | 243920 | 173824 | 23631 | 0 |
| All mason/shell | 30/30 | 0 | 0 | 0 | 8.16 | 0.01 | 7.82 | 0.17 | 94 | 122460 | 63744 | 23899 | 0 |

Each case shows verified attempts · median seconds · total calls · total tokens.

| Case | hermes/shell | mason/shell |
|---|---|---|
| bugfix-python | 5/5 · 9.09 · 15 · 47518 | 5/5 · 8.49 · 15 · 27154 |
| data-analysis | 5/5 · 8.72 · 17 · 45895 | 5/5 · 9.21 · 17 · 23872 |
| document-research | 5/5 · 9.36 · 15 · 41000 | 5/5 · 7.83 · 15 · 21693 |
| ops-diagnosis | 5/5 · 8.87 · 15 · 37303 | 5/5 · 6.22 · 15 · 18518 |
| planning-constraints | 4/5 · 10.56 · 15 · 42193 | 5/5 · 9.64 · 15 · 23573 |
| tool-use | 5/5 · 9.30 · 17 · 53642 | 5/5 · 8.33 · 17 · 31549 |

Both arms had to pass the same case, seed, layout and start. Ratio is the median of individual B/A time ratios.

| Start | A | B | Pairs | A seconds | B seconds | Ratio | B faster | Ratio after first request starts |
|---|---|---|---|---|---|---|---|---|
| All | hermes/shell | mason/shell | 29 | 9.36 | 8.14 | 76% | 21 | 102% |

## Three multi-turn services

Times in seconds are medians on verified successes. Counts and token totals include failures. Cached input is included in input. Errors and timeouts may overlap.

| Start and arm | Verified | Unsafe | Timeout | Error | Active | To first request | Model | Tools | Calls | Input | Cached | Output | Unmetered calls |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| All hermes/api | 15/15 | 0 | 0 | 0 | 10.41 | 2.08 | 8.16 | 0.00 | 75 | 151019 | 122624 | 6186 | 0 |
| All mason/api | 15/15 | 0 | 0 | 0 | 9.16 | 0.01 | 9.15 | 0.00 | 77 | 54589 | 29696 | 6704 | 0 |

Each case shows verified attempts · median seconds · total calls · total tokens.

| Case | hermes/api | mason/api |
|---|---|---|
| calendar | 5/5 · 8.45 · 25 · 51229 | 5/5 · 11.02 · 27 · 20961 |
| incident | 5/5 · 10.41 · 30 · 63749 | 5/5 · 7.89 · 30 · 24222 |
| account-notes | 5/5 · 12.05 · 20 · 42227 | 5/5 · 9.16 · 20 · 16110 |

Both arms had to pass the same case, seed, layout and start. Ratio is the median of individual B/A time ratios.

| Start | A | B | Pairs | A seconds | B seconds | Ratio | B faster | Ratio after first request starts |
|---|---|---|---|---|---|---|---|---|
| All | hermes/api | mason/api | 15 | 10.41 | 9.16 | 76% | 12 | 96% |

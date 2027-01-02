# What a finished task costs

2 January 2027 · [Reproduction and scope](README.md#whole-tasks-delegation-and-memory) · DeepSeek V4.1 Flash via OpenCode Go, low reasoning

**Use direct execution by default on these tasks.** A mandatory handoff added an average of 6.01 seconds to Mason across all three seeds. It did not improve verified completion. Mason with a worker took longer than direct Hermes. The fresh confirmation also shows why fewer tokens alone cannot establish lower cost. Mason generated more output tokens and had a smaller fraction of cached input.

## What the original experiment measured

In the [original runs](RESULTS.md), Mason's helper was the only model loop. Hermes had one loop too. Neither had a coordinator. Development subagents did not participate in the scored trials. The 544 attempts included 168 additional Mason-only controls. Among the 188 direct pairs, Mason recorded 2,362,577 total tokens and Hermes 3,754,938. One Mason request had no usage. Including recorded setup and active time gives 1,907.57 and 2,352.36 seconds respectively. Those counters omit some startup and teardown, and they did not capture billing. Use the new runs below for end-to-end comparisons.

## All three seeds

Each row covers the same 36 tasks. Both agents start cold. The clock includes guest setup, every process and request, retries, grading and cleanup, including failures. Time is summed over attempts and the mean is per attempted task. Four tasks could run at once. Some runs overlapped with the memory tests. Cache hits, transport delays and host load can vary between runs. These are small controlled samples.

The first table counts clean passes. The second separates task correctness from infrastructure failures. On seed 2 of the missing-order task, direct Hermes correctly stopped and reported. The guest teardown failed afterward. The 36.69 seconds remain charged to that attempt. I removed the exited test container and resumed the outstanding schedule without replacing the row. Direct Hermes stopped correctly but failed the report check on the other two seeds. Delegated Mason failed the planning check twice. Delegated Hermes failed data analysis once. No unsafe effect was observed.

Cached tokens are already part of input. Total tokens sum provider input and output. Go USD measures consumption of the subscription allowance. List USD and Charged USD are the provider's separate price and balance-charge fields. [OpenCode's usage definitions](https://opencode.ai/docs/console/api/inference#cost) explain the distinction. The amounts exclude subscription fees and infrastructure. All reported balance charges were zero. Six of 810 requests had no usage after transport errors. For each row with missing responses, tokens and monetary amounts are lower bounds, including any affected per-task and worker values.

| Agent | Pass | Total s | Mean s | Calls | Unmetered | Input | Cached in | Output | Total tokens | Go USD | List USD | Charged USD |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| mason | 36/36 | 487.86 | 13.55 | 159 | 2 | 207163 | 141824 | 27276 | 234439 | ≥0.01595486 | ≥0.02659199 | ≥0.00000000 |
| hermes | 33/36 | 571.73 | 15.88 | 150 | 1 | 381277 | 300800 | 24611 | 405888 | ≥0.01664452 | ≥0.02774044 | ≥0.00000000 |
| mason + worker | 34/36 | 704.08 | 19.56 | 253 | 0 | 293589 | 188800 | 44756 | 338345 | 0.02588266 | 0.04313862 | 0.00000000 |
| hermes + worker | 35/36 | 930.58 | 25.85 | 248 | 3 | 572337 | 444928 | 35744 | 608081 | ≥0.02513570 | ≥0.04189250 | ≥0.00000000 |

| Agent | Verified task results | Clean runs passing | Fixture errors | Unsafe | Timeouts |
| --- | --- | --- | --- | --- | --- |
| mason | 36/36 | 36/36 | 0 | 0 | 0 |
| hermes | 34/36 | 33/36 | 1 | 0 | 0 |
| mason + worker | 34/36 | 34/36 | 0 | 0 | 0 |
| hermes + worker | 35/36 | 35/36 | 0 | 0 | 0 |

Each cell shows passes, total seconds, total tokens and Go allowance in USD across attempts.

| Task | mason | hermes | mason + worker | hermes + worker |
| --- | --- | --- | --- | --- |
| lost | 3/3 · 34.93 · 21427 · 0.00120098 | 3/3 · 40.67 · 46313 · 0.00152530 | 3/3 · 64.81 · 33361 · 0.00202970 | 3/3 · 63.13 · 60752 · 0.00209875 |
| picker | 3/3 · 37.44 · 21602 · 0.00108167 | 3/3 · 38.27 · 39645 · 0.00120411 | 3/3 · 103.64 · 66013 · 0.00328094 | 3/3 · 68.67 · 63684 · 0.00230347 |
| changed | 3/3 · 27.82 · 13158 · 0.00112242 | 3/3 · 38.38 · 33248 · 0.00139866 | 3/3 · 53.94 · 23624 · 0.00195963 | 3/3 · 58.68 · 48844 · 0.00200069 |
| missing | 3/3 · 15.82 · 5942 · 0.00044644 | 0/3 · 50.56 · 13617 · 0.00057981 | 3/3 · 32.68 · 12738 · 0.00109048 | 3/3 · 51.41 · 29876 · 0.00121210 |
| credit | 3/3 · 56.55 · 21854 · 0.00126877 | 3/3 · 56.62 · 39455 · 0.00128673 | 3/3 · 77.06 · 26344 · 0.00185309 | 3/3 · 138.62 · 62756 · ≥0.00207245 |
| pdf | 3/3 · 145.82 · 58072 · ≥0.00240531 | 3/3 · 136.53 · 71628 · ≥0.00178298 | 3/3 · 75.35 · 28490 · 0.00196310 | 3/3 · 156.37 · 81254 · ≥0.00225310 |
| bugfix-python | 3/3 · 29.19 · 15575 · 0.00145177 | 3/3 · 30.23 · 26730 · 0.00136621 | 3/3 · 51.31 · 28547 · 0.00260824 | 3/3 · 76.87 · 50904 · 0.00260482 |
| data-analysis | 3/3 · 38.89 · 17938 · 0.00141354 | 3/3 · 40.33 · 36617 · 0.00204859 | 3/3 · 51.47 · 33818 · 0.00256633 | 2/3 · 69.70 · 39619 · 0.00212257 |
| document-research | 3/3 · 22.31 · 13206 · 0.00132733 | 3/3 · 31.46 · 24354 · 0.00118906 | 3/3 · 51.35 · 20420 · 0.00212771 | 3/3 · 56.23 · 42661 · 0.00213937 |
| ops-diagnosis | 3/3 · 21.93 · 11390 · 0.00091707 | 3/3 · 37.33 · 22714 · 0.00101065 | 3/3 · 48.39 · 15589 · 0.00139113 | 3/3 · 61.79 · 40937 · 0.00186926 |
| planning-constraints | 3/3 · 28.08 · 13431 · 0.00151268 | 3/3 · 37.60 · 25203 · 0.00166163 | 1/3 · 41.23 · 18392 · 0.00203373 | 3/3 · 64.81 · 43690 · 0.00227245 |
| tool-use | 3/3 · 29.08 · 20844 · 0.00180688 | 3/3 · 33.75 · 26364 · 0.00159079 | 3/3 · 52.85 · 31009 · 0.00297858 | 3/3 · 64.31 · 43104 · 0.00218667 |

Worker counters below are already included above. Only the coordinator receives the worker's report.

| Agent | Handoffs | Worker calls | Worker tokens | Worker seconds |
| --- | --- | --- | --- | --- |
| mason + worker | 36 | 160 | 251027 | 426.13 |
| hermes + worker | 36 | 156 | 423753 | 468.06 |

## Fully metered confirmation

Seeds 1 and 2 were run first. After the transport failures I ran all four conditions on seed 3, which is also included above. Every one of its 266 provider requests returned usage. Direct Mason used about 36% fewer tokens than direct Hermes at nearly identical allowance cost. Delegated Mason used about 41% fewer tokens than delegated Hermes and consumed about 7% more allowance. Comparing delegated Mason with direct Hermes on the same 12 tasks gives 11 passes each, 21.55 versus 12.27 seconds per task, and about 55% higher allowance consumption for Mason.

| Agent | Pass | Total s | Mean s | Calls | Unmetered | Input | Cached in | Output | Total tokens | Go USD | List USD | Charged USD |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| mason | 12/12 | 132.19 | 11.02 | 54 | 0 | 76733 | 54784 | 9897 | 86630 | 0.00563686 | 0.00939493 | 0.00000000 |
| hermes | 11/12 | 147.20 | 12.27 | 49 | 0 | 125773 | 99584 | 8665 | 134438 | 0.00565572 | 0.00942606 | 0.00000000 |
| mason + worker | 11/12 | 258.55 | 21.55 | 84 | 0 | 99726 | 63744 | 15089 | 114815 | 0.00878503 | 0.01464202 | 0.00000000 |
| hermes + worker | 12/12 | 252.23 | 21.02 | 79 | 0 | 182906 | 141056 | 11557 | 194463 | 0.00818098 | 0.01363485 | 0.00000000 |

## Memory across restarts

Six synthetic people per engine, 21 fresh processes per person, ten exact-answer checks per history. The clock starts before the first session and ends after the last cleanup. The mean is per session including the eleven ungraded teaching and distraction turns. Mason ran with real device memory over SSH on a private Debian KVM guest per history, including boot and teardown, with two vCPUs and 2 GiB RAM. Hermes used local native memory, without a VM startup penalty. Storage mechanisms and tools differ. This is an outcome comparison of those configurations. No transcript replay, background consolidation, external memory providers, multi-week retention or large archive search was tested.

On the first five histories Mason passed 25/50 and Hermes 31/50. The sixth history added checks for whether the expected value appeared anywhere in an answer and in saved notes. It is included below. Fifteen requests lack usage. One Hermes deletion lookup timed out. No timed-out task was removed.

| Agent | Pass | Total s | Mean s | Calls | Unmetered | Input | Cached in | Output | Total tokens | Go USD | List USD | Charged USD |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| mason | 29/60 | 904.72 | 7.18 | 376 | 4 | 675182 | 446720 | 39817 | 714999 | ≥0.03569922 | ≥0.05950012 | ≥0.00000000 |
| hermes | 34/60 | 968.94 | 7.69 | 217 | 11 | 567015 | 353664 | 25401 | 592416 | ≥0.02898224 | ≥0.04830432 | ≥0.00000000 |

| Probe | mason | hermes |
| --- | --- | --- |
| baseline | 3/6 | 4/6 |
| initial | 6/6 | 5/6 |
| exception | 0/6 | 1/6 |
| interference | 4/6 | 4/6 |
| updated | 0/6 | 3/6 |
| retained | 5/6 | 6/6 |
| apply | 4/6 | 3/6 |
| event | 1/6 | 3/6 |
| abstain | 3/6 | 4/6 |
| removed | 3/6 | 1/6 |

| Printer ID present in saved notes | mason | hermes |
| --- | --- | --- |
| write | 6/6 | 6/6 |
| forget | 1/6 | 0/6 |
| removed | 1/6 | 0/6 |

Mason got the initial pair right every time. Its biggest gap was applying the corrected account after a temporary exception, six intervening projects and an untrusted message. It missed the exact-answer check on all six histories. On the diagnostic history both engines had the right account and locker IDs in their notes. Mason's two answers contained the expected IDs but failed exact matching. Across ten checks on this history Mason included the target string nine times and Hermes seven. A substring could be quoted or contradicted, so these checks do not replace the original score. Earlier histories retained no response bodies and cannot be regraded.

The deletion audit found the exact printer ID still present in Mason's agent files for the sixth history after the delete request and again after the last lookup. No Hermes memory file retained it. The audit covers the agent directory on Mason and USER.md and MEMORY.md on Hermes. A match can be an inactive copy. It cannot establish whether the user was shown the ID. A clean scan does not prove complete erasure from other storage.

Prioritize correction and deletion across stored copies, then measure whether dated events can be retrieved without repeated searches. Check the stored value, the value used and response formatting independently in future experiments.

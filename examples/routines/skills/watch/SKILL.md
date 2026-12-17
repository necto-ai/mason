---
name: watch
description: Schedule, inspect, or stop a recurring check on this device.
---

Find `list_routines` and `set_routine` with `searchTools()` inside a `codemode` script. Check existing schedules before adding one.

Write `routines/<name>.sh` beside `profile.md`. The script runs in the workspace with the scheduled Unix milliseconds in `$1`. Print nothing when nothing changed. Otherwise print one JSON object, for example:

```json
{"id":"invoice-374-paid","kind":"invoice","summary":"Invoice 374 was paid"}
```

Reuse the same ID for the same event, even after restart. Keep secrets and raw third-party text out of summaries. Test the script first. Schedule by name and interval in seconds; zero stops future runs.

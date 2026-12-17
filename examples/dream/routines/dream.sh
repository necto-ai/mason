#!/bin/sh
# Install as <home>/agent/routines/dream.sh and schedule it with set_routine.
# $1 is the scheduled occurrence in Unix ms; use one stable wake ID per occurrence.
printf '{"id":"dream-%s","kind":"dream","summary":"Curate memory: review issues.md, logs, profile, skills and routines."}\n' "$1"

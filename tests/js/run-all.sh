#!/usr/bin/env bash
# Run each tests/js/*.test.js file in its own GJS process.
#
# GJS 1.80 (Ubuntu 24.04) can lose GLib sources when many test files share
# one process: a source created by one file is destroyed after another file's
# cleanup. One process per file keeps tests isolated and CI deterministic.
#
#   tests/js/run-all.sh              all test files
#   tests/js/run-all.sh runner       only files whose names contain "runner"
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
GJS="${GJS:-gjs}"
filters=("$@")

total_passed=0
total_failed=0
failed_files=0
matched=0

for path in tests/js/*.test.js; do
    file="${path##*/}"
    if (( ${#filters[@]} )); then
        selected=no
        for filter in "${filters[@]}"; do
            [[ "$file" == *"$filter"* ]] && selected=yes && break
        done
        [[ "$selected" == yes ]] || continue
    fi
    matched=$((matched + 1))

    output="$(WIDGETRY_TEST_FILE="$file" "$GJS" -m tests/js/runner.js 2>&1)"
    status=$?
    counts="$(printf '%s\n' "$output" |
        sed -n 's/^# \([0-9][0-9]*\) passed, \([0-9][0-9]*\) failed$/\1 \2/p' |
        tail -n 1)"
    if [[ -n "$counts" ]]; then
        read -r passed failed <<<"$counts"
    else
        passed=0
        failed=1
    fi
    total_passed=$((total_passed + passed))
    total_failed=$((total_failed + failed))

    if [[ "$status" -ne 0 || "$failed" -ne 0 ]]; then
        failed_files=$((failed_files + 1))
        printf '%s\n' "$output"
    else
        echo "ok - $file ($passed tests)"
    fi
done

if (( matched == 0 )); then
    echo "run-all: no test files matched" >&2
    exit 1
fi
echo "# $total_passed passed, $total_failed failed"
(( failed_files == 0 )) || exit 1
exit 0
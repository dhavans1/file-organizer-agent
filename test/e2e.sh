#!/usr/bin/env bash
# End-to-end check with the scripted fake model (no API key needed):
# builds a messy folder, organizes it through the real server + harness, then
# reverts and verifies the folder is byte-for-byte back to its original tree.
set -u
cd "$(dirname "$0")/.."
T=$(mktemp -d)
bash test/make-fixture.sh "$T/Downloads"
(cd "$T/Downloads" && find . | sort) > "$T/before.txt"
export FAKE_ROOT="$T/Downloads" FAKE_RECEIVED="$T/model-received.log"
node test/fake-model.mjs > "$T/fake.log" 2>&1 & FAKE=$!
MODEL_PROVIDER=local MODEL_BASE_URL=http://127.0.0.1:18999/v1 MODEL_ID=fake FILE_ORGANIZER_HOME="$T/home" DEFAULT_DIRECTORY="$T/Downloads" PORT=4399 node server.mjs > "$T/server.log" 2>&1 & SRV=$!
trap 'kill $SRV $FAKE 2>/dev/null' EXIT
sleep 3
H='-H Host:127.0.0.1:4399'
follow() { timeout 120 curl -sN $H "127.0.0.1:4399/api/jobs/$1/events" | grep --line-buffered '^data' | sed 's/^data: //' | tee "$2" | grep -m1 '"type":"closed"' > /dev/null; }
id() { node -pe 'JSON.parse(require("fs").readFileSync(0)).id'; }
APPROVE=${APPROVE:-false}
ID=$(curl -s $H -H 'content-type: application/json' -d "{\"approveChanges\":$APPROVE}" 127.0.0.1:4399/api/organize | id)
# Moves of confidential files always ask for approval, so a "person" answers cards in both modes.
if [ "$APPROVE" = true ]; then DENY=first; else DENY=none; fi
DENY=$DENY timeout 180 node test/approve-all.mjs 4399 "$ID" "$T/organize.jsonl"
CARDS=$(grep -c '"type":"approval"' "$T/organize.jsonl"); CONF_CARDS=$(grep '"type":"approval"' "$T/organize.jsonl" | grep -c '"confidential":true')
echo "approval cards: $CARDS (confidential: $CONF_CARDS), denied: $(grep -c '"decision":"deny"' "$T/organize.jsonl")"
[ "$CONF_CARDS" = 4 ] || { echo "FAIL: expected 4 confidential-move cards"; exit 1; }
[ "$APPROVE" = true ] || [ "$CARDS" = 4 ] || { echo "FAIL: only confidential moves should ask when approvals are off"; exit 1; }
grep -o '"type":"guardrail"[^}]*' "$T/organize.jsonl" | head -3
grep -q '"type":"done"' "$T/organize.jsonl" || { echo "FAIL: organize did not finish"; exit 1; }
# Memory: the agent offered folder-name options, the "person" picked Photos, and it was saved.
grep -q '"type":"question"' "$T/organize.jsonl" && [ -f "$T/Downloads/Photos/beach.png" ] && grep -q '"tool":"memory_remember"' "$T/organize.jsonl" \
  && echo "PASS: folder-name options offered, choice used (Photos) and remembered" || { echo "FAIL: folder-name question/memory"; grep -E '"question"|memory_' "$T/organize.jsonl" | head; exit 1; }
# Confidential-file guardrails
CONF=$(cd "$T/Downloads" && ls -A Confidential 2>/dev/null | sort | tr '\n' ' ')
[ "$CONF" = ".env config.yaml customer.txt my_api_keys.txt " ] && echo "PASS: confidential files moved: $CONF" || { echo "FAIL: Confidential folder has: $CONF"; exit 1; }
if grep -E 'sk-proj-THIS|sk-ant-api03|123-45-6789|Jane Example|000123456789|token list' "$T/model-received.log"; then echo "FAIL: secret or PII reached the model"; exit 1; fi
grep -q 'REDACTED' "$T/model-received.log" && grep -q 'contentWithheld' "$T/model-received.log" && echo "PASS: model saw only redacted/withheld content" || { echo "FAIL: redaction not visible"; exit 1; }
grep -q 'is confidential. Move it to' "$T/organize.jsonl" && echo "PASS: guardrail blocked moving a confidential file elsewhere" || { echo "FAIL: no confidential guardrail block"; exit 1; }
SNAP=$(curl -s $H "127.0.0.1:4399/api/snapshots?directory=$T/Downloads" | node -pe 'JSON.parse(require("fs").readFileSync(0)).snapshots[0].file')
RID=$(curl -s $H -H 'content-type: application/json' -d "{\"snapshotFile\":\"$SNAP\"}" 127.0.0.1:4399/api/revert | id)
follow "$RID" "$T/revert.jsonl"
(cd "$T/Downloads" && find . | sort) > "$T/reverted.txt"
if diff "$T/before.txt" "$T/reverted.txt"; then echo "PASS: organize + revert restored the original tree ($T)"; else echo "FAIL: tree differs after revert"; exit 1; fi
# Second Organize on the same running server: tools are registered once per
# harness handle, so a repeat run must reuse them (regression test).
# Restart the server (memory must survive a restart), then organize again.
kill $SRV; wait $SRV 2>/dev/null
MODEL_PROVIDER=local MODEL_BASE_URL=http://127.0.0.1:18999/v1 MODEL_ID=fake FILE_ORGANIZER_HOME="$T/home" DEFAULT_DIRECTORY="$T/Downloads" PORT=4399 node server.mjs > "$T/server2.log" 2>&1 & SRV=$!
sleep 3
# This run also denies one confidential move: that file must stay where it is.
ID2=$(curl -s $H -H 'content-type: application/json' -d '{}' 127.0.0.1:4399/api/organize | id)
DENY=confidential timeout 180 node test/approve-all.mjs 4399 "$ID2" "$T/organize2.jsonl"
if grep -q '"type":"done"' "$T/organize2.jsonl"; then echo "PASS: organize after a server restart finished"; else echo "FAIL: organize after restart"; grep '"type":"error"' "$T/organize2.jsonl"; exit 1; fi
LEFT=$(cd "$T/Downloads" && ls -A | grep -v -E '^(Applications|Archives|Confidential|Documents|Images|Photos|Installers|Spreadsheets|Other|movie.mp4.crdownload|\.DS_Store)$' | tr '\n' ' ')
echo "left at top after denying a confidential move: $LEFT"
! grep -q '"type":"question"' "$T/organize2.jsonl" && [ -f "$T/Downloads/Photos/beach.png" ] && grep -q '"tool":"memory_search"' "$T/organize2.jsonl" \
  && echo "PASS: after restart, saved preference used without asking (Photos)" || { echo "FAIL: preference not reused"; exit 1; }
[ "$(cd "$T/Downloads" && ls -A Confidential | wc -l)" = 3 ] && [ -n "$LEFT" ] && echo "PASS: denied confidential file stayed put, others moved" || { echo "FAIL: denied confidential handling"; exit 1; }

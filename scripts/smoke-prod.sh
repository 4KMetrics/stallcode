#!/usr/bin/env bash
# Prod smoke: read-only checks against the LIVE site. Run after every deploy:
#   npm run smoke:prod
# Red output = prod is actually unhealthy (known-open issues stay red on purpose
# until fixed — this script reports reality, not aspiration).
set -u
SITE="https://stallco.de"
pass=0; fail=0

check() { # name expected actual [detail]
  local name="$1" expected="$2" actual="$3" detail="${4:-}"
  if [ "$expected" = "$actual" ]; then
    echo "  ok   $name"
    pass=$((pass+1))
  else
    echo "  FAIL $name — expected $expected, got $actual $detail"
    fail=$((fail+1))
  fi
}

code() { curl -so /dev/null -w '%{http_code}' --max-time 20 "$@"; }

echo "== pages serve"
check "landing /"            200 "$(code "$SITE/")"
check "builder /new"         200 "$(code "$SITE/new")"
check "demo /example"        200 "$(code "$SITE/example")"

echo "== content sanity"
hero=$(curl -s --max-time 20 "$SITE/" | grep -q "Never reprint." && echo present || echo missing)
check "hero copy present" present "$hero"
dead=$(curl -s --max-time 20 "$SITE/example" | grep -c "example\.com" || true)
check "demo has no example.com links" 0 "$dead"

echo "== QR generation"
check "QR PNG" "200 image/png"        "$(curl -so /dev/null -w '%{http_code} %{content_type}' --max-time 20 "$SITE/api/qr?slug=example&format=png&size=4")"
check "QR PDF" "200 application/pdf"  "$(curl -so /dev/null -w '%{http_code} %{content_type}' --max-time 20 "$SITE/api/qr?slug=example&format=pdf&size=4&label=framed")"

echo "== auth boundaries hold"
check "webhook rejects unsigned"   400 "$(code -X POST -H 'content-type: application/json' -d '{}' "$SITE/api/webhooks/stripe")"
check "cron rejects wrong secret"  401 "$(code -X POST -H 'content-type: application/json' -H 'Authorization: Bearer wrong' "$SITE/api/cron/cleanup")"
check "admin rejects wrong secret" 401 "$(code -X POST -H 'content-type: application/json' -H 'Authorization: Bearer wrong' -d '{}' "$SITE/api/admin/delete-user")"

echo "== sign-in"
check "OTP send responds" 200 "$(code -X POST -H 'content-type: application/json' -d '{"email":"smoke@example.com"}' "$SITE/api/auth/otp/send")"

echo
echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]

#!/usr/bin/env bash
# Copied into the repo 2026-12-13 so CI (live-smoke.yml) and quantum-wrapped-deploy.sh use the same checks.
# smoke.sh <base-url> <docs-dir> : checks a quantum-wrapped deployment; exits non-zero on any failure.
set -u
B=${1%/}; D=${2:-docs}; fail=0
ok(){ echo "  ok   $*"; }; bad(){ echo "  FAIL $*"; fail=1; }
code(){ curl -sS -o /dev/null -w '%{http_code}' "$B$1"; }

c=$(code /no-such-page-$RANDOM); [ "$c" = 404 ] && ok "unknown path -> 404" || bad "unknown path -> $c (want 404)"
t=$(grep -o '<title>[^<]*' "$D/404.html" | head -1)
curl -sS "$B/no-such-page-$RANDOM" | grep -qF "$t" && ok "unknown path serves 404.html ($t)" || bad "unknown path body is not 404.html"
c=$(code /404.html); case $c in 200|308) ok "/404.html -> $c";; *) bad "/404.html -> $c";; esac

# recap page + every module/stylesheet it references (with its ?v=)
for page in / /quantum; do
  html=$(curl -sS -w '\n%{http_code}' "$B$page"); c=${html##*$'\n'}; html=${html%$'\n'*}
  [ "$c" = 200 ] && ok "$page -> 200" || bad "$page -> $c"
  printf '%s' "$html" | grep -q '<title>' || bad "$page has no <title>"
done
refs=$(cat "$D"/*.html | grep -oE '(src|href)="(js|css)/[^"]+"' | sed -E 's/^(src|href)="//; s/"$//' | sort -u)
refs="$refs $(grep -ohE "from '\./[^']+'" "$D"/js/*.js | sed -E "s#from '\./#js/#; s/'$//" | sort -u)"
for r in $refs; do
  h=$(curl -sS -D - -o /dev/null "$B/$r"); c=$(printf '%s' "$h" | head -1 | awk '{print $2}')
  [ "$c" = 200 ] || { bad "/$r -> $c"; continue; }
  ct=$(printf '%s' "$h" | grep -i '^content-type:' | tr -d '\r'); cc=$(printf '%s' "$h" | grep -i '^cache-control:' | tr -d '\r')
  case $r in js/*) printf '%s' "$ct" | grep -qi javascript || bad "/$r wrong $ct";; esac
  printf '%s' "$cc" | grep -q 'max-age=3600' && ok "/$r 200, $cc" || bad "/$r missing _headers cache ($cc)"
done
# served bytes match docs/ for every module
for f in "$D"/js/*.js "$D"/css/*.css "$D"/quantum.html; do
  p=${f#$D}; [ "$p" = /quantum.html ] && p=/quantum
  cmp -s "$f" <(curl -sS "$B$p") && ok "$p matches docs" || bad "$p differs from docs"
done
c=$(curl -sS -D - -o /dev/null "$B/img/banner.png" | grep -i '^cache-control' | tr -d '\r')
printf '%s' "$c" | grep -q 'max-age=86400' && ok "/img/banner.png $c" || bad "/img/banner.png cache ($c)"
exit $fail

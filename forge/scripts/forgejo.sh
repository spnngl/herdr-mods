#!/bin/sh
# Starts a throwaway Forgejo on http://localhost:3300 and seeds it, for
# checking the Forgejo adapter, writes included, without a real forge.
# Run it with `just forge forgejo`; it replaces the container each time.
# Stop it with `docker rm -f forge-forgejo`.
#
# Users `me` (admin) and `you`; their tokens land in .dev/forgejo-token-me
# and .dev/forgejo-token-you, and .dev/forgejo-token is `me`'s. Seeded:
#   me/app#1   mine, review asked of you, CI pending
#   me/app#2   mine, CI failed, changes requested with a line comment
#   me/app#3   from you's fork, you:fix-d
#   me/app#4-6 a stack: stack-1 on main, stack-2 on stack-1, stack-3 on stack-2
#   you/lib#1  yours, asks my review, assigns me, mentions me
set -eu

NAME=forge-forgejo
B=http://localhost:3300/api/v1
DEV=$(cd "$(dirname "$0")/.." && pwd)/.dev

docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" -p 3300:3000 \
  -e FORGEJO__security__INSTALL_LOCK=true \
  -e FORGEJO__server__ROOT_URL=http://localhost:3300/ \
  -e FORGEJO__database__DB_TYPE=sqlite3 \
  -e FORGEJO__service__DISABLE_REGISTRATION=true \
  codeberg.org/forgejo/forgejo:16 >/dev/null

tries=0
until curl -sf "$B/version" >/dev/null; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || { echo "Forgejo did not start" >&2; exit 1; }
  sleep 1
done

mkdir -p "$DEV"
user() { # name password [--admin]
  docker exec -u git "$NAME" forgejo admin user create --username "$1" --password "$2" \
    --email "$1@example.com" --must-change-password=false ${3:-} >/dev/null
  docker exec -u git "$NAME" forgejo admin user generate-access-token --username "$1" \
    --token-name forge --scopes all --raw > "$DEV/forgejo-token-$1"
}
user me forge-dev-pass-1 --admin
user you forge-dev-pass-2
cp "$DEV/forgejo-token-me" "$DEV/forgejo-token"
ME=$(cat "$DEV/forgejo-token-me")
YOU=$(cat "$DEV/forgejo-token-you")

api() { # token method path [json]
  t=$1 m=$2 p=$3
  shift 3
  curl -sf -X "$m" -H "Authorization: token $t" -H "Content-Type: application/json" \
    "$B$p" ${1:+-d "$1"}
}
file() { # token owner repo path branch new-branch content
  content=$(printf %s "$7" | base64)
  api "$1" POST "/repos/$2/$3/contents/$4" \
    "{\"content\":\"$content\",\"branch\":\"$5\",\"new_branch\":\"$6\",\"message\":\"add $4\"}" >/dev/null
}
sha() { # token owner repo branch
  api "$1" GET "/repos/$2/$3/branches/$4" | sed -n 's/.*"commit":{"id":"\([0-9a-f]*\)".*/\1/p'
}
status() { # token owner repo sha state context
  api "$1" POST "/repos/$2/$3/statuses/$4" \
    "{\"state\":\"$5\",\"context\":\"$6\",\"target_url\":\"http://localhost:3300/$2/$3/actions\",\"description\":\"$6 $5\"}" >/dev/null
}

api "$ME" POST /user/repos '{"name":"app","auto_init":true,"default_branch":"main"}' >/dev/null
api "$YOU" POST /user/repos '{"name":"lib","auto_init":true,"default_branch":"main"}' >/dev/null
api "$ME" PUT /repos/me/app/collaborators/you '{"permission":"write"}' >/dev/null
api "$YOU" PUT /repos/you/lib/collaborators/me '{"permission":"write"}' >/dev/null

file "$ME" me app a.txt main feat-a "line 1
line 2
line 3"
api "$ME" POST /repos/me/app/pulls '{"title":"Add a","head":"feat-a","base":"main","body":"Adds **a**."}' >/dev/null
api "$ME" POST /repos/me/app/pulls/1/requested_reviewers '{"reviewers":["you"]}' >/dev/null

file "$ME" me app b.txt main feat-b "b"
api "$ME" POST /repos/me/app/pulls '{"title":"Add b","head":"feat-b","base":"main","body":"Adds b."}' >/dev/null

file "$YOU" you lib c.txt main feat-c "c"
api "$YOU" POST /repos/you/lib/pulls \
  '{"title":"Add c","head":"feat-c","base":"main","body":"Please look, @me.","assignees":["me"]}' >/dev/null
api "$YOU" POST /repos/you/lib/pulls/1/requested_reviewers '{"reviewers":["me"]}' >/dev/null

api "$YOU" POST /repos/me/app/forks '{}' >/dev/null
sleep 1
file "$YOU" you app d.txt main fix-d "d"
api "$YOU" POST /repos/me/app/pulls \
  '{"title":"Fix d from a fork","head":"you:fix-d","base":"main","body":"From my fork."}' >/dev/null

base=main
for n in 1 2 3; do
  file "$ME" me app "s$n.txt" "$base" "stack-$n" "s$n"
  api "$ME" POST /repos/me/app/pulls \
    "{\"title\":\"Stack $n\",\"head\":\"stack-$n\",\"base\":\"$base\",\"body\":\"Part $n of 3.\"}" >/dev/null
  base=stack-$n
done

A=$(sha "$ME" me app feat-a)
BEE=$(sha "$ME" me app feat-b)
C=$(sha "$YOU" you lib feat-c)
MAIN=$(sha "$ME" me app main)
status "$ME" me app "$A" pending "ci / build"
status "$ME" me app "$A" success "ci / lint"
status "$ME" me app "$BEE" failure "ci / build"
status "$ME" me app "$BEE" success "ci / lint"
status "$YOU" you lib "$C" success "ci / build"
status "$ME" me app "$MAIN" success "ci / build"

api "$YOU" POST /repos/me/app/pulls/2/reviews \
  "{\"event\":\"REQUEST_CHANGES\",\"body\":\"Not yet.\",\"commit_id\":\"$BEE\",\"comments\":[{\"path\":\"b.txt\",\"new_position\":1,\"body\":\"Why b?\"}]}" >/dev/null
api "$YOU" POST /repos/me/app/issues/2/comments '{"body":"A plain comment."}' >/dev/null
api "$ME" POST /repos/me/app/issues/1/comments '{"body":"Ping @you"}' >/dev/null

echo "Forgejo on http://localhost:3300 (me / forge-dev-pass-1), seeded."

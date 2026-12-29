#!/bin/sh
# Exercise only isolated fixtures with fake network commands. No real secrets or remote host.
set -eu
dir=$(mktemp -d "${TMPDIR:-/tmp}/pin-check.XXXXXX")
trap 'rm -rf "$dir"' EXIT
mkdir "$dir/deploy" "$dir/bin"
cp deploy/host-run.sh deploy/deploy-private.sh deploy/backup.sh deploy/restore-check.sh deploy/escrow-kek.sh "$dir/deploy"
cd "$dir"
touch deploy/compose.yml
export PATH="$PWD/bin:$PATH"
printf '%s\n' '#!/bin/sh' 'echo "$@" >> calls' 'exit 1' > bin/ssh
chmod +x bin/ssh
cp bin/ssh bin/rsync
unset PIN_ON_HOST PIN_SSH_TARGET
for target in '' '-oProxyCommand=foo' 'two hosts' 'host:path' 'user@host' 'name/dir'; do
  for script in backup restore-check deploy-private escrow-kek; do
    if PIN_SSH_TARGET="$target" sh "deploy/$script.sh" latest 2>error; then exit 1; fi
    grep -q PIN_SSH_TARGET error
    test ! -f calls && test ! -d secrets && test ! -d var || exit 1
  done
done
. deploy/host-run.sh
export PIN_SSH_TARGET=pin-test.example
PIN_ON_HOST=0 host_run 'echo remote' && exit 1
grep -qx 'pin-test.example echo remote' calls
test "$(PIN_ON_HOST=1 host_run 'printf local')" = local
if PIN_ON_HOST=false host_run 'echo invalid' 2>error; then exit 1; fi
grep -q PIN_ON_HOST error
test "$(wc -l < calls)" -eq 1
# Exercise the entire deployment with stubs, including the final remote shell script.
mkdir apps
touch apps/example
printf '%s\n' '#!/bin/sh' 'test "$1" = "$PIN_SSH_TARGET" || exit 1' 'printf "%s\\n" "$2" >> remote' 'sh -n -c "$2"' > bin/ssh
printf '%s\n' '#!/bin/sh' 'case "$*" in *" $PIN_SSH_TARGET:/opt/pin-private/"*) echo rsync >> transfers ;; *) exit 1 ;; esac' > bin/rsync
printf '%s\n' '#!/bin/sh' 'case "$1" in --files) echo apps/example ;; *) cat ;; esac' > bin/rg
chmod +x bin/rg
sh deploy/deploy-private.sh
test "$(wc -l < transfers)" -eq 2
grep -q 'egress-check.sh' remote
if grep -q 'require_ssh_target' remote; then exit 1; fi
echo 'Deployment target checks passed'

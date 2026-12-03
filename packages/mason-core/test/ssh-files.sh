#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
fixture=$(mktemp -d)
server=''
trap 'if [[ -n "$server" ]]; then kill "$server" 2>/dev/null || true; wait "$server" 2>/dev/null || true; fi; rm -rf "$fixture"' EXIT
ssh-keygen -q -t ed25519 -N '' -f "$fixture/host"
ssh-keygen -q -t ed25519 -N '' -f "$fixture/client"
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
printf 'mason-fixture,[127.0.0.1]:%s %s\n' "$port" "$(ssh-keygen -y -f "$fixture/host")" > "$fixture/known_hosts"
printf 'mason-fixture %s\n' "$(ssh-keygen -y -f "$fixture/client")" > "$fixture/changed_known_hosts"
mkdir "$fixture/device-home" "$fixture/workspace"
printf 'environment="HOME=%s" %s\n' "$fixture/device-home" "$(ssh-keygen -y -f "$fixture/client")" > "$fixture/authorized_keys"
{
  printf 'Port %s\nListenAddress 127.0.0.1\nHostKey %s\nAuthorizedKeysFile %s\n' "$port" "$fixture/host" "$fixture/authorized_keys"
  printf 'StrictModes no\nPubkeyAuthentication yes\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nUsePAM no\nPermitUserEnvironment HOME\nPermitUserRC no\nAcceptEnv MASON_SSH_TEST_DUMMY\n'
} > "$fixture/sshd_config"
{
  printf 'Host mason-fixture\n  HostName 127.0.0.1\n  Port %s\n  User %s\n' "$port" "$(id -un)"
  printf '  IdentityFile %s\n  UserKnownHostsFile %s\n' "$fixture/client" "$fixture/known_hosts"
  printf '  StrictHostKeyChecking yes\n  BatchMode yes\n  IdentitiesOnly yes\n  ConnectTimeout 2\n'
} > "$fixture/ssh_config"
# Assert the client policy without reading or changing the operator's OpenSSH configuration.
mkdir "$fixture/bin"
printf '%s\n' '#!/usr/bin/env bash' '[[ $1 == -F && $2 == /dev/null ]] || exit 99' \
  'exec "$MASON_FIXTURE_OPENSSH" "$@"' > "$fixture/bin/ssh"
chmod +x "$fixture/bin/ssh"
"$(command -v sshd)" -D -e -f "$fixture/sshd_config" > "$fixture/sshd.log" 2>&1 &
server=$!
for (( i=0; i<30; i++ )); do
  if ssh -F "$fixture/ssh_config" mason-fixture true 2>/dev/null; then
    # The deploy probe must not install or prune binaries in the operator's real home.
    [[ $(ssh -F "$fixture/ssh_config" mason-fixture 'printf "%s" "$HOME"') == "$fixture/device-home" ]]
    node ssh-files.mts "$fixture/ssh_config" mason-fixture
    MASON_FIXTURE_OPENSSH="$(command -v ssh)" MASON_SSH_TEST_DUMMY=host-only-fixture-value \
      PATH="$fixture/bin:$PATH" node ssh-device.mts "$fixture" "$port" "$(id -un)"
    if (( $# )); then "$@" "$fixture"; fi
    exit
  fi
  if ! kill -0 "$server" 2>/dev/null; then break; fi
  sleep .1
done
printf 'Loopback sshd did not accept the fixture key.\n' >&2
tee < "$fixture/sshd.log" >&2
exit 1

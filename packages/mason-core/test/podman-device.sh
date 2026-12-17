#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"

die() {
	printf '%s\n' "$*" >&2
	exit 1
}

command -v podman >/dev/null || die "Rootless Podman is required; install podman and run this as your own user."
command -v ssh >/dev/null && command -v ssh-keygen >/dev/null || die "OpenSSH client and ssh-keygen are required."
[[ $(node -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || echo 0) -ge 26 ]] ||
	die "Node 26 or newer is required to run the fixtures; found $(node --version 2>/dev/null || echo none)."

[[ $(podman info --format '{{.Host.Security.Rootless}}' 2>/dev/null) == true ]] ||
	die "Podman must run rootless: this fixture never needs root on the host."

image='localhost/mason-device:ubuntu-24.04'
fixture=$(mktemp -d)
name="mason-device-$$-$RANDOM"
cleanup() {
	if podman container exists "$name" >/dev/null 2>&1; then
		podman rm --force --time 1 "$name" >/dev/null 2>&1 || true
		if podman container exists "$name" >/dev/null 2>&1; then
			printf 'warning: container %s is still present; remove it with: podman rm -f %s\n' "$name" "$name" >&2
		fi
	fi
	rm -rf "$fixture"
}
trap cleanup EXIT

mkdir -p "$fixture/device" "$fixture/workspace/agent" "$fixture/host/agent" "$fixture/files/inbox"
ssh-keygen -q -t ed25519 -N '' -f "$fixture/host_key"
ssh-keygen -q -t ed25519 -N '' -f "$fixture/client"
cp "$fixture/client.pub" "$fixture/device/authorized_keys"
cp "$fixture/host_key" "$fixture/device/host_key"
cp podman-device/sshd_config "$fixture/device/sshd_config"
printf 'mason-podman %s\n' "$(ssh-keygen -y -f "$fixture/host_key")" > "$fixture/known_hosts"

podman build --quiet --tag "$image" podman-device >/dev/null || die "Could not build $image."
container=$(podman run --detach --name "$name" \
	--publish 127.0.0.1::2222 \
	--volume "$fixture/device:/fixture:ro" \
	--volume "$fixture/workspace:/workspace" \
	--volume "$fixture/host/agent:/workspace/agent" \
	--volume "$fixture/files:/files" \
	"$image") || die "Could not start the device container."
[[ -n "$container" ]] || die "Podman started no container for the device."
port=$(podman port "$name" 2222)
port=${port##*:}
[[ -n "$port" ]] || die "The device container published no loopback port."

{
	printf 'Host mason-podman\n  HostName 127.0.0.1\n  Port %s\n  User root\n' "$port"
	printf '  IdentityFile %s\n  UserKnownHostsFile %s\n  HostKeyAlias mason-podman\n' "$fixture/client" "$fixture/known_hosts"
	printf '  StrictHostKeyChecking yes\n  BatchMode yes\n  IdentitiesOnly yes\n  ConnectTimeout 5\n'
} > "$fixture/ssh_config"

for (( i = 0; i < 150; i++ )); do
	if ssh -F "$fixture/ssh_config" mason-podman true 2>/dev/null; then
		if [[ ${1:-} != --serve ]]; then
			node podman-device.mts "$fixture" "$port" "$name"
			exit
		fi
		mkdir -p "$fixture/host/service"
		printf '{\n\t"ssh": {\n\t\t"host": "127.0.0.1",\n\t\t"port": %s,\n\t\t"user": "root",\n\t\t"identityFile": "%s",\n\t\t"knownHostsFile": "%s",\n\t\t"hostKeyAlias": "mason-podman",\n\t\t"workspaceDir": "/workspace"\n\t}\n}\n' \
			"$port" "$fixture/client" "$fixture/known_hosts" > "$fixture/host/service/settings.json"
		printf 'Device ready on 127.0.0.1:%s, workspace %s\n' "$port" "$fixture/workspace" >&2
		printf 'Run: MASON_HOME=%s npm run tui --prefix packages/mason-core\n' "$fixture/host" >&2
		printf 'Press ctrl+c to remove the container and the keys.\n' >&2
		podman wait "$name" >/dev/null
		exit
	fi
	if [[ $(podman inspect --format '{{.State.Running}}' "$name" 2>/dev/null) != true ]]; then break; fi
	sleep 0.2
done
podman logs "$name" 2>&1 | tail -20 >&2 || true
die "The device container never accepted the fixture key on 127.0.0.1:$port."

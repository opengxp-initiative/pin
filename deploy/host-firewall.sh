#!/bin/sh
# Host-side part of the FR-37 network rule, for what Docker does not filter. Idempotent; run as root ON THE VPS
# (installed as pin-host-firewall.service by deploy/install-timers.sh, which re-applies it at boot).
#
# Why INPUT and not DOCKER-USER: DOCKER-USER hangs off the FORWARD chain, which sees only traffic routed *through* the
# host. A connection from a container to an address *of* the host (the docker0 address 172.17.0.1, the `egress`
# bridge address, any host interface) is delivered locally and passes INPUT instead, where Docker installs no rules.
# The app needs no rule here: its networks are internal and isolated, so it has no route to any host address. These
# rules close the two remaining paths:
#   - the DGX relay port is accepted only from the gateway's `egress` bridge (and from loopback, where the SSH relay
#     itself listens); every other interface, including other Docker bridges, is dropped;
#   - the `ingress` forwarder's `edge` bridge may not open connections to the host at all (replies to the loopback
#     publishes are established connections and still pass).
# Settings (environment or /etc/pin/relay.env): PIN_RELAY_ADDRESS (default 10.213.240.1, the `egress` bridge address
# in deploy/compose.yml), PIN_RELAY_PORT (default 14000). IPv4 only: the compose networks have no IPv6.
#   sh deploy/host-firewall.sh            install or refresh the rules
#   sh deploy/host-firewall.sh --check    exit 0 only if the rules are in place (no change)
set -eu
[ "$(id -u)" = 0 ] || { echo 'Run as root on the VPS' >&2; exit 1; }
[ -f /etc/pin/relay.env ] && . /etc/pin/relay.env
relay=${PIN_RELAY_ADDRESS:-10.213.240.1}
port=${PIN_RELAY_PORT:-14000}
chain=PIN-HOST-INPUT

rules() {
  echo "-m conntrack --ctstate ESTABLISHED,RELATED -j RETURN"
  echo "-i lo -p tcp --dport $port -j RETURN"
  echo "-i pin-egress -d $relay -p tcp --dport $port -j RETURN"
  echo "-p tcp --dport $port -j DROP"
  echo "-i pin-edge -j DROP"
}

if [ "${1:-}" = --check ]; then
  iptables -C INPUT -j "$chain" 2>/dev/null || { echo "FAIL  INPUT does not jump to $chain"; exit 1; }
  # shellcheck disable=SC2086 # each line is one rule's arguments
  rules | while read -r rule; do iptables -C "$chain" $rule || { echo "FAIL  missing: $rule"; exit 1; }; done
  echo "ok    $chain in place (relay $relay:$port from pin-egress only; no new connections from pin-edge)"
  exit 0
fi

iptables -N "$chain" 2>/dev/null || true
iptables -F "$chain"
# shellcheck disable=SC2086 # each line is one rule's arguments
rules | while read -r rule; do iptables -A "$chain" $rule; done
iptables -C INPUT -j "$chain" 2>/dev/null || iptables -I INPUT 1 -j "$chain"
iptables -S "$chain"

#!/usr/bin/env bash
# Prepares (or removes) the egress boundary on a disposable machine. Needs root.
#
# usage: sudo setup.sh up|down
#
# up:   creates the user devd-egress with linger on (so its user manager, tmux server,
#       every session unit and both poll units run under its uid), adds nftables rules
#       keyed on that uid, adds the auditd connect rule for that uid, and points
#       /etc/resolv.conf at the logging resolver (the old file is kept for `down`).
#       The nft rules: DNS only to the local resolver (127.0.0.54); a DNS query to any
#       other server, and DoT, is dropped and logged; every other new outbound
#       connection is allowed and logged once (the first packet of the flow, by conntrack).
# The setup fails when systemd-resolved, nscd or a local caching resolver is active, or when
#       nsswitch.conf sends host lookups to systemd-resolved: any of them could answer from a cache.
# The audit rules log connect and process creation: the creations give the lineage at connect time.
# down: removes the rules and restores resolv.conf. The user stays; remove it by hand.
set -euo pipefail

user=devd-egress
resolver=127.0.0.54
keep=/var/lib/devd-egress

[[ $EUID -eq 0 ]] || {
  echo "setup.sh: run as root" >&2
  exit 2
}

case "${1:-}" in
  up)
    # No resolver cache may sit between the test user and the logging resolver.
    if grep -Eq '^hosts:.*(resolve|nscd)' /etc/nsswitch.conf; then
      echo "setup.sh: nsswitch.conf hosts line uses resolve; remove it, it bypasses resolv.conf" >&2
      exit 1
    fi
    for svc in systemd-resolved nscd unscd dnsmasq; do
      if systemctl is-active --quiet "$svc" 2>/dev/null; then
        echo "setup.sh: $svc is active and caches lookups; stop it first" >&2
        exit 1
      fi
    done
    id "$user" >/dev/null 2>&1 || useradd --create-home --shell /bin/bash "$user"
    loginctl enable-linger "$user"
    uid=$(id -u "$user")
    mkdir -p "$keep"
    ip addr show dev lo | grep -q "$resolver" || ip addr add "$resolver/32" dev lo
    ip link show devd-dummy >/dev/null 2>&1 || ip link add devd-dummy type dummy
    ip link set devd-dummy up
    for a in 192.0.2.10 192.0.2.11 192.0.2.12 192.0.2.13; do
      ip addr show dev devd-dummy | grep -q "$a" || ip addr add "$a/32" dev devd-dummy
    done
    nft -f - <<NFT
table inet devd_egress
delete table inet devd_egress
table inet devd_egress {
  chain out {
    type filter hook output priority 0; policy accept;
    meta skuid $uid ip daddr $resolver udp dport 53 accept
    meta skuid $uid udp dport { 53, 853 } log prefix "devd-egress-dns-drop " drop
    meta skuid $uid tcp dport { 53, 853 } log prefix "devd-egress-dns-drop " drop
    # Every new UDP packet is logged, loopback included, before the loopback accept: the
    # checker fails the run on any of them. DNS to the resolver was accepted above.
    meta skuid $uid ct state new meta l4proto udp log prefix "devd-egress-new " accept
    meta skuid $uid ip daddr 127.0.0.0/8 accept
    meta skuid $uid ip6 daddr ::1 accept
    # Log the first packet of a flow only. At this hook the flow is not yet confirmed; a
    # retransmitted SYN finds the confirmed flow and is accepted without a second log line.
    meta skuid $uid ct state new ct status & confirmed == 0 log prefix "devd-egress-new " accept
    meta skuid $uid ct state new accept
  }
}
NFT
    auditctl -D -k devd-egress >/dev/null 2>&1 || true
    # Two rules for connect, uid and euid, so no login uid or sudo case escapes, and one rule
    # for process creation with the same filters: pid and ppid of every process, short-lived
    # ones too, so the parent chain comes from these records and not from /proc.
    for f in uid euid; do
      auditctl -a always,exit -F arch=b64 -S connect -F "$f=$uid" -k devd-egress
      auditctl -a always,exit -F arch=b64 -S execve,execveat,clone,clone3,fork,vfork -F "$f=$uid" -k devd-egress
    done
    [[ -e $keep/resolv.conf.orig ]] || cp -P /etc/resolv.conf "$keep/resolv.conf.orig"
    upstream=$(awk -v r="$resolver" '/^nameserver/ && $2 != r {print $2; exit}' "$keep/resolv.conf.orig")
    echo "${upstream:-8.8.8.8}" >"$keep/upstream"
    rm -f /etc/resolv.conf
    printf 'nameserver %s\n' "$resolver" >/etc/resolv.conf
    echo "up: user $user uid $uid; resolver $resolver; upstream $(cat "$keep/upstream")"
    ;;
  down)
    nft delete table inet devd_egress 2>/dev/null || true
    auditctl -D -k devd-egress >/dev/null 2>&1 || true
    if [[ -e $keep/resolv.conf.orig ]]; then
      rm -f /etc/resolv.conf
      cp -P "$keep/resolv.conf.orig" /etc/resolv.conf
      rm -f "${keep:?}/resolv.conf.orig"
    fi
    echo "down: rules removed, resolv.conf restored"
    ;;
  *)
    echo "usage: sudo setup.sh up|down" >&2
    exit 2
    ;;
esac
